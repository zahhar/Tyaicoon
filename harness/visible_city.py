# SPDX-License-Identifier: GPL-3.0-or-later
"""Reapply reviewed facade, building and public-art passes to a joined atlas.

The input must be an unmodified atlas and its companion render bundle. The
output is a new directory. All mutable indices are private to the new build.
Unchanged assets are copied so editing the new build cannot mutate the baseline.
"""
import argparse
import gzip
import json
from collections import Counter
from hashlib import sha256
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from .atlas_io import read_detail
from .context import write_json
from .scene_tiles import (Frame, encode, layer_index, merge_feature, spec_bounds,
                          split_feature, split_spec, store, union)


def read(path):
    return json.loads(path.read_bytes())


def component(value):
    if not value or Path(value).name != value or value in {".", ".."} or "\\" in value:
        raise ValueError(f"Expected a single filename component: {value!r}")
    return value


def process(scene, key, profile, passes, facts=None, fabric=None):
    """`fabric` holds the options of the fabric pass: `derive_context` and `notable` (see visible_fabric.apply)."""
    logs = {}
    # Fabric first: the reviewed passes below read and overlay the family it decides.
    if "fabric" in passes:
        from .visible_fabric import apply
        logs["fabric"] = apply(scene, profile["fabric"], window=key, facts=facts, **(fabric or {}))
    if "sites" in passes:
        from .visible_sites import apply
        logs["sites"] = apply(scene, profile["sites"])
    if "heritage" in passes:
        from .visible_heritage import apply
        logs["heritage"] = apply(scene, profile["heritage"], window=key)
    if "ruins" in passes:
        from .visible_ruins import apply
        logs["ruins"] = apply(scene, profile["ruins"])
    if "paint" in passes:
        from .street_art import apply
        logs["paint"] = apply(scene, profile["paint"])
    if "monuments" in passes:
        from .visible_monuments import apply
        logs["monuments"] = [s["target"] for s in apply(scene, profile["monuments"], window=key)]
    if "power" in passes:
        from .visible_power import apply
        logs["power"] = apply(scene, profile["power"], window=key)
    return logs


def use_property(settings):
    """The place a supplied use is kept in scenes built before `fabric.use` existed (see building_fabric.UseProperty):
    `fabric_use_property`, a dotted path into the building's properties, and optionally `fabric_use_map`, an object
    from the values found there to the uses the rules read. None when the settings name no property."""
    from .building_fabric import UseProperty
    from .osm_activity import USES

    path, values = settings.get("fabric_use_property"), settings.get("fabric_use_map")
    if path is None:
        if values is not None:
            raise ValueError("fabric_use_map needs fabric_use_property")
        return None
    if not isinstance(path, str) or not path or "" in path.split("."):
        raise ValueError("fabric_use_property must be the dotted name of a building property, such as 'register.use'")
    if values is not None:
        if not isinstance(values, dict) or not values or not all(
            isinstance(k, str) and v in USES for k, v in values.items()
        ):
            raise ValueError(f"fabric_use_map must map values to uses ({', '.join(USES)})")
    return UseProperty(path, values)


def fabric_options(settings, config, base, city):
    """The fabric pass keeps the contexts a joined atlas already carries and the notable buildings, unless the settings
    say `"fabric_context": "derive"` or `"fabric_notable": "derive"`. The notable buildings come from the city facts
    bundle: `notable_facts` (relative to the settings file), else `BASE/<city>-facts` when it exists."""
    modes = {}
    for name in ("fabric_context", "fabric_notable"):
        modes[name] = settings.get(name, "keep")
        if modes[name] not in ("keep", "derive"):
            raise ValueError(f"{name} must be 'keep' or 'derive'")
    options = dict(derive_context=modes["fabric_context"] == "derive", notable=set())
    if (where := use_property(settings)) is not None:
        options["use_property"] = where
    if modes["fabric_notable"] == "keep":
        folder = facts_folder(settings, config, base, city)
        if settings.get("notable_facts") and not folder.is_dir():
            raise ValueError(f"notable_facts: no facts bundle at {folder}")
        if folder.is_dir():
            from .visible_fabric import load_notable
            options["notable"] = load_notable(folder)
            print("Notable buildings kept:", len(options["notable"]), "from", folder, flush=True)
        else:
            print("No facts bundle at", folder, "- notable buildings are not protected", flush=True)
    return options


def facts_folder(settings, config, base, city):
    """The city facts bundle of the run: `notable_facts` (relative to the settings file), else `BASE/<city>-facts`."""
    return config.parent / settings["notable_facts"] if settings.get("notable_facts") else base / (city + "-facts")


def guard_options(settings, config, base, city, options):
    """The guards of the fabric pass, read and checked before any district is: the change table (`trace`), the allowed
    transitions, the sample sheet settings and the reference places (`fabric_reference`, a file relative to the
    settings file). Adds `trace` and `reference` to the options of the pass and returns the rest."""
    from .fabric_changes import Changes, load_samples, load_transitions
    from .fabric_reference import Check, bundle_streets, load_file, street_names

    allowed = load_transitions(settings.get("fabric_transitions"))
    samples = load_samples(settings.get("fabric_samples"))
    reference = None
    if settings.get("fabric_reference"):
        path = config.parent / settings["fabric_reference"]
        if not path.is_file():
            raise ValueError(f"fabric_reference: no file at {path}")
        loaded = load_file(path)
        streets = {}
        folder = facts_folder(settings, config, base, city)
        if loaded["streets"] and folder.is_dir():
            streets = bundle_streets(folder, street_names(loaded))
        reference = Check(loaded, streets)
    options.update(trace=Changes(), reference=reference)
    return dict(allowed=allowed, samples=samples, reference=reference)


def write_files(folder, files):
    """Write the guard artefacts ({name: text or document}) into a folder."""
    folder.mkdir(parents=True, exist_ok=True)
    for name, content in files.items():
        if isinstance(content, str):
            (folder/name).write_text(content, encoding="utf-8")
        else:
            write_json(folder/name, content)


def gate(options, guards, strict, report=None):
    """The change table and the reference check, printed before anything else of the pass. Returns the files to write
    beside evidence.json, as {name: text or document}; with a `report` folder they are written there at once, so a run
    that changes nothing or fails the gate still leaves them. In strict mode a transition the settings do not allow, or a
    reference mismatch or unmatched entry, stops the run with the offending rows."""
    from . import fabric_reference
    from .fabric_changes import document, judge, render, samples, samples_markdown

    changes = options["trace"]
    rows, failures = judge(changes.all_rows(), guards["allowed"], changes.reviewed)
    print(render(changes, rows, failures, guards["allowed"]), flush=True)
    files = {"fabric-changes.json": document(changes, rows, failures, guards["allowed"])}
    sheet = samples(changes, guards["samples"])
    if sheet["transitions"]:
        files["fabric-samples.json"] = sheet
        files["fabric-samples.md"] = samples_markdown(sheet)
        print(f"Sample sheet: {len(sheet['transitions'])} transitions of at least {sheet['min']} buildings "
              f"(fabric-samples.md)", flush=True)
    else:
        print(f"No transition reached {sheet['min']} buildings: no sample sheet.", flush=True)
    problems = []
    if failures:
        problems.append(f"{sum(f['count'] for f in failures)} buildings change in a way fabric_transitions does not allow")
    if guards["reference"] is not None:
        mismatches, unmatched = guards["reference"].result()
        not_decided = guards["reference"].not_rule_decided()
        print(fabric_reference.render(mismatches, unmatched, strict, not_decided), flush=True)
        if fabric_reference.failed(mismatches, unmatched, True):
            problems.append(f"{len(mismatches)} reference mismatches and {len(unmatched)} unmatched reference entries")
        files["fabric-reference.json"] = dict(mismatches=mismatches, unmatched=unmatched, not_rule_decided=not_decided)
    if report is not None:
        write_files(report, files)
        print(f"Guard files written to {report}", flush=True)
    if strict and problems:
        raise ValueError("Strict fabric check failed: " + "; ".join(problems) + ". Nothing was written.")
    return files


def geometry_option(settings, config):
    """The optional `geometry` key of the settings: the viewer geometry settings the refined manifest carries.

    The key is either an object (the block itself) or a filename relative to the settings file naming a city
    configuration whose `geometry` block is read, as the tile export reads it. Both go through the export's
    validation (`scene_tiles.geometry_settings`), so the manifest gets exactly the block a build would write: sorted,
    and absent when the block is empty. Without the key the manifest keeps whatever block it has. Returns None, or
    `dict(source=<what the settings name>, block=<validated block or None>)`."""
    if "geometry" not in settings:
        return None
    from .scene_tiles import geometry_settings
    value = settings["geometry"]
    if isinstance(value, str):
        path = config.parent / value
        if not path.is_file():
            raise ValueError(f"geometry: no city configuration at {path}")
        document = read(path)
        if not isinstance(document, dict) or "geometry" not in document:
            raise ValueError(f"geometry: {path} has no geometry block")
        return dict(source=value, block=geometry_settings(document["geometry"]))
    if not isinstance(value, dict):
        raise ValueError("geometry must be an object or the name of a city configuration")
    return dict(source="settings", block=geometry_settings(value))


def validate_targets(profile, passes, owners, models):
    """Fail closed if a newer baseline loses a reviewed host or model."""
    for name in passes:
        data = read(profile[name])
        hosts, shapes = set(), set()
        if name == "sites":
            for row in data["sites"]:
                if row["disposition"] == "model":
                    shapes.update(row["targets"])
                elif row["disposition"] == "status":
                    hosts.update(row["targets"])
        elif name == "heritage":
            hosts.update(data["buildings"])
        elif name == "paint":
            hosts.update(row["target"] for row in data["works"])
        elif name == "monuments":
            shapes.update(row["target"] for row in data)
        elif name == "power":
            shapes.update(row["target"] for row in data["stacks"])
        elif name == "ruins":
            shapes.update(k for k, row in data["sites"].items()
                          if row["treatment"] == "roof_damage")
        missing = (hosts - owners.keys()) | (shapes - models.keys())
        if missing:
            raise ValueError(f"Unresolved {name} targets: {sorted(missing)}")


def assemble(config, base, out, passes=None, strict=False, report=None):
    """`strict` stops a fabric pass whose change table has a transition `fabric_transitions` does not allow, or whose
    reference places do not match (see fabric_changes.py and fabric_reference.py). `report` is a folder that receives
    the guard files (the change table, the reference result, the sample sheet) in every run, also one that changes
    nothing or fails the gate and so writes no output."""
    if out.exists() or base.resolve() in out.resolve().parents:
        raise ValueError("Choose a fresh output directory outside the baseline")
    out.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=out.parent) as temp:
        stage = Path(temp) / "build"
        _assemble(config, base, stage, passes, strict, report)
        stage.rename(out)
    return out


def _assemble(config, base, out, passes, strict=False, report=None):
    settings = read(config)
    city = component(settings["city"])
    profile = {k:config.parent / v for k,v in settings["profiles"].items()}
    geometry = geometry_option(settings, config)
    passes = passes or list(profile)
    # No pass at all is a run that only carries the geometry settings (`"profiles": {}` and a `geometry` key).
    if (not passes and geometry is None) or set(passes) - profile.keys() or set(passes) - PASSES:
        raise ValueError("Unknown building pass")
    facts = None
    if "fabric" in passes and settings.get("building_facts"):
        from .visible_fabric import load_facts
        facts = load_facts(config.parent / settings["building_facts"])
    options = fabric_options(settings, config, base, city) if "fabric" in passes else None
    guards = guard_options(settings, config, base, city, options) if options is not None else None
    old, src = base/city, base/(city+"-tiles")
    atlas, dest = out/old.name, out/src.name
    joined, manifest = read(old/"scene.json"), read(src/"scene.json")
    if joined.get("kind") != "street-atlas" or joined["version"] != 2 or manifest["version"] != 3:
        raise ValueError("Expected a joined atlas and its v3 tiles")
    frame = Frame(manifest["origin"])
    block = None
    if geometry is not None:
        block = dict(source=geometry["source"], before=manifest.get("geometry"), after=geometry["block"])
        block["changed"] = block["before"] != block["after"]
    details = {d["id"]:d for d in manifest["details"]}
    if len(details) != len(manifest["details"]) or len(details) != len(joined["details"]):
        raise ValueError("Mismatched or duplicate district IDs")
    if {d["id"]:d["sha256"] for d in joined["details"]} != {k:d["sha256"] for k,d in details.items()}:
        raise ValueError("The bundled district list and atlas differ")
    atlas.mkdir(parents=True)
    dest.mkdir()
    changed, models, owners, added, views, logs = {}, {}, {}, {}, {}, {}
    sources = []
    if facts:
        sources.extend(facts.credits(set(facts.sources)))
    cleared = set()
    if "power" in passes:
        data = read(profile["power"])
        sources.append(dict(name=settings.get("industrialSource", "Industrial heights"),url=data["source"],license=data["terms"]))
        for link in (link for row in data["stacks"] for link in row["sources"][1:]):
            source = {"license": "Dimensions and colour reference only.", **link}
            if source not in sources:
                sources.append(source)
    if "monuments" in passes:
        for record in read(profile["monuments"]):
            for source in record["sources"]:
                if isinstance(source, dict) and source.get("url"):
                    sources.append(dict(name=record["name"],url=source["url"],license="Form and dimensions reference."))
    before_counts = manifest["totals"].copy()
    for d in (joined["details"] if passes else ()):
        key = component(d["id"])
        scene = read_detail(old,d)
        if not d["scene"].endswith(".gz") and sha256((old/d["scene"]).read_bytes()).hexdigest() != d["sha256"]:
            raise ValueError(f"Bad district checksum: {key}")
        bs = scene["buildings"]["features"]
        original = {f["id"]:encode(f) for f in bs}
        current = {m["target"]:encode(m) for m in scene.get("architecture",[])}
        geo = scene["geography"]["features"]
        n = len(geo)
        old_views = {v["id"]:encode(v) for v in scene.get("monument_views",[])}
        trees = scene.get("vegetation", {}).get("features", [])
        prior_trees = {f["id"] for f in trees}
        result = process(scene,key,profile,passes,facts,options)
        cleared.update(prior_trees.difference(f["id"] for f in trees))
        dirty = set()
        for f in bs:
            ident = f["id"]
            if ident not in original:
                if ident not in result.get("power",[]):
                    raise ValueError(f"Unexpected new footprint {ident}")
                added[ident] = f
                dirty.add(ident)
                continue
            if original[ident] == encode(f):
                continue
            prev = json.loads(original[ident])
            if f["geometry"] != prev["geometry"] or (prev["properties"].get("roof_plan") and
                    not f["properties"].get("roof_plan")):
                raise ValueError(f"Lost geometry or roof on {ident}")
            changed[ident] = f
            dirty.add(ident)
            if info := f["properties"].get("wall_art_record"):
                sources.append(dict(name=info["name"]+" · "+info["artist"],url=info["sources"][-1],
                                    license="Location and palette reference. Original schematic artwork in the game."))
        for model in scene.get("architecture",[]):
            ident = model["target"]
            if current.get(ident) != encode(model):
                if ident in models:
                    raise ValueError(f"Duplicate architectural change {ident}")
                models[ident] = model
                dirty.add(ident)
        for f in geo[n:]:
            ident = f["id"]
            if ident in added or ident not in models:
                raise ValueError(f"Duplicate or unmodelled geography {ident}")
            added[ident] = f
        for v in scene.get("monument_views",[]):
            if old_views.get(v["id"]) != encode(v):
                views[v["id"]] = v
        if not dirty:
            continue
        if dirty.intersection(owners):
            raise ValueError(f"Duplicate owners in {key}: {dirty.intersection(owners)}")
        owners.update(dict.fromkeys(dirty,key))
        logs[key] = result
        data = encode(scene)
        digest = sha256(data).hexdigest()
        filename = f"detail-{key}-{digest[:16]}.json.gz"
        (atlas/filename).write_bytes(gzip.compress(data,compresslevel=2,mtime=0))
        d.update(scene=filename,sha256=digest)
        details[key]["sha256"] = digest
        read_detail(atlas,d)
    guarded = gate(options, guards, strict, report) if guards else {}
    print("Details patched",len(logs),"targets",len(owners),flush=True)
    if not owners:
        if not (block and block["changed"]):
            raise ValueError("Nothing changed: the baseline already holds the result of these passes"
                             + (" and these geometry settings" if block else ""))
        logs["_geometry"] = block
        return geometry_only(out, old, src, atlas, dest, manifest, block, logs)
    copy_unchanged(old, atlas, src, dest)
    validate_targets(profile, passes, owners, models)
    for doc in (joined,manifest):
        group = doc.setdefault("monument_views",[])
        group[:] = [views.get(v["id"],v) for v in group]
        have = {v["id"] for v in group}
        group.extend(v for k,v in views.items() if k not in have)
        credited = doc.setdefault("sources",[])
        credited.extend(s for s in sources if s not in credited)
    write_json(atlas/"scene.json",joined)
    write_json(out/"changes.json",owners)
    if block:
        logs["_geometry"] = block
        set_geometry(manifest, block["after"])
    write_json(out/"evidence.json",logs)
    write_files(out, guarded)
    update_tiles(out,src,dest,manifest,frame,changed,models,added,owners,before_counts,cleared)
    return out


def set_geometry(manifest, settings):
    """The manifest's `geometry` block as the export writes it: the settings, or no block when there are none."""
    if settings:
        manifest["geometry"] = settings
    else:
        manifest.pop("geometry", None)


def copy_unchanged(old, atlas, src, dest):
    """Every file of the baseline the run did not write, except the two manifests."""
    for folder,target in ((old,atlas),(src,dest)):
        for path in folder.iterdir():
            if path.name == "scene.json" or not path.is_file():
                continue
            if not (target/path.name).exists():
                shutil.copyfile(path,target/path.name)


def geometry_only(out, old, src, atlas, dest, manifest, block, logs):
    """A run whose only effect is the manifest's `geometry` block: no leaf, detail or atlas file changes.

    The settings change the leaf geometry the viewer builds, so what measured it goes: `metrics.tile_geometry`, and
    the facts pointer, because the facts record the digest of the manifest they were built from. Baked HLOD parents
    stay: their key leaves out the leaf-only settings (`hlod.parentInfo`), so `hlod` and the baked files are valid
    as they are."""
    set_geometry(manifest, block["after"])
    manifest.get("metrics", {}).pop("tile_geometry", None)
    manifest.pop("facts", None)
    manifest["layers"] = layer_index(manifest)
    copy_unchanged(old, atlas, src, dest)
    shutil.copyfile(old/"scene.json", atlas/"scene.json")
    if (src/"near-ground").exists():
        shutil.copytree(src/"near-ground", dest/"near-ground")
    write_json(dest/"scene.json", manifest)
    write_json(out/"changes.json", {})
    write_json(out/"evidence.json", logs)
    write_json(out/"audit.json", dict(changed=[], removed_trees=[], models=[], buildings=[], new_features=[],
            previous=manifest["totals"], totals=manifest["totals"]))
    print("Geometry settings only:", block["after"], flush=True)
    return out


def update_tiles(out, src, dest, manifest, frame, changes, models, additions, owners, before_counts, cleared):
    removed = set()
    touched, seen_hosts, seen_models = [],set(),set()
    def cell(f):
        return frame.cell(*models[f["id"]]["origin"])
    cells = Counter(cell(f) for f in additions.values())
    next_order = before_counts["geography"] + 1
    needles = [key.encode() for key in owners.keys() | cleared]
    import re
    pattern = re.compile(b'"(?:' + b'|'.join(map(re.escape,needles)) + b')"')
    for t in manifest["tiles"]:
        x,z = t["column"], t["row"]
        raw = (src/component(t["file"])).read_bytes()
        if (x,z) not in cells and not pattern.search(raw):
            continue
        tile = json.loads(raw)
        bs = {f["id"]:i for i,f in enumerate(tile["buildings"])}
        geo = {f["id"] for f in tile["geography"]}
        new = [f for f in additions.values() if cell(f)==(x,z)]
        ids = (bs.keys() | geo) & owners.keys()
        trees = cleared.intersection(tree["id"] for tree in tile["vegetation"])
        if not ids and not new and not trees:
            continue
        props = read(src/component(t["props"]))
        if trees:
            tile["vegetation"] = [v for v in tile["vegetation"] if v["id"] not in trees]
            for key in trees:
                props["vegetation"].pop(key, None)
            removed.update(trees)
        for f in new:
            ident = f["id"]
            if ident in geo:
                raise ValueError(f"Geometry already exists {ident}")
            section = "geography" if f["geometry"]["type"]=="Point" else "buildings"
            render,rest = split_feature(section,f)
            render["order"] = next_order
            next_order += 1
            tile[section].append(render)
            props[section][ident] = rest
            ids.add(ident)
        bounds = frame.metric(tile["content_bounds"])
        for ident in sorted(ids & changes.keys()):
            old = tile["buildings"][bs[ident]]
            render,rest = split_feature("buildings",changes[ident])
            render["order"] = old["order"]
            if old["geometry"] != render["geometry"] or merge_feature(render,rest) != changes[ident]:
                raise ValueError(f"Unmatched tile {ident}")
            if ident in seen_hosts:
                raise ValueError(f"Duplicate tile owner {ident}")
            seen_hosts.add(ident)
            tile["buildings"][bs[ident]] = render
            props["buildings"][ident] = rest
        prev = {spec["target"]:i for i,spec in enumerate(tile["architecture"])}
        for ident in sorted(ids & models.keys()):
            model = models[ident]
            spec,rest = split_spec(model)
            if ident in prev:
                tile["architecture"][prev[ident]] = spec
            else:
                tile["architecture"].append(spec)
            props.setdefault("architecture",{})[ident] = rest
            if ident in seen_models:
                raise ValueError(f"Duplicate model {ident}")
            seen_models.add(ident)
            bounds = union(bounds,spec_bounds(frame,model))
        content = frame.geographic(bounds)
        if any(abs(a-b)>1e-10 for a,b in zip(content,tile["content_bounds"])):
            t["content_bounds"] = tile["content_bounds"] = content
        for category in ("geography","architecture","buildings","vegetation"):
            manifest["totals"][category] += len(tile[category])-t["counts"][category]
            t["counts"][category] = len(tile[category])
        t["file"],t["bytes"],t["gzip_bytes"],_ = store(dest,f"tile-{x}-{z}",tile)
        t["props"],t["props_bytes"],t["props_gzip_bytes"],_ = store(dest,f"props-{x}-{z}",props)
        touched.append(f"{x},{z}")
    if cleared != removed:
        raise ValueError(f"Unmatched vegetation: {cleared - removed}")
    if not touched or seen_hosts != changes.keys() or seen_models != models.keys():
        raise ValueError(f"Missing owner tiles {changes.keys()-seen_hosts}, models {models.keys()-seen_models}")
    if (src/"near-ground").exists():
        shutil.copytree(src/"near-ground",dest/"near-ground")
    manifest["metrics"].pop("tile_geometry",None)
    manifest.pop("facts",None)
    manifest.pop("hlod",None)
    manifest["has_architecture"] = bool(manifest["totals"]["architecture"])
    manifest["layers"] = layer_index(manifest)
    write_json(dest/"scene.json",manifest)
    write_json(out/"audit.json",dict(changed=touched,removed_trees=sorted(removed),models=sorted(models),buildings=sorted(changes),
            new_features=sorted(additions),previous=before_counts,totals=manifest["totals"]))
    print("Changed leaves",len(touched),manifest["totals"],flush=True)


PASSES = {"sites", "heritage", "ruins", "fabric", "paint", "monuments", "power"}


def register(parser):
    parser.add_argument("profile", type=Path)
    parser.add_argument("base", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--passes", nargs="+", choices=sorted(PASSES))
    parser.add_argument("--strict", action="store_true",
                        help="Fail the fabric pass on a transition the settings do not allow or a reference mismatch.")
    parser.add_argument("--report", type=Path, metavar="DIR",
                        help="Write the change table, reference result and sample sheet of the fabric pass here, "
                             "also when the run changes nothing or fails and writes no output.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    register(parser)
    args = parser.parse_args()
    assemble(args.profile, args.base, args.output, args.passes, args.strict, args.report)
