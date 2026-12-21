# SPDX-License-Identifier: GPL-3.0-or-later
"""Package only the files reachable from one version 3 scene manifest."""

import argparse
import hashlib
import json
import re
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

if __package__:
    from .scene_assets import flight_day_reference, read_flight_day
else:
    from scene_assets import flight_day_reference, read_flight_day

LIMIT = 25 * 1024**2  # Cloudflare asset size limit


def scene_manifest(source, *, transit_crossings=None, transit_bays=None, transit_joins=None):
    if (source / "scene.json").is_symlink():
        raise ValueError("Refusing linked scene manifest")
    manifest = (source / "scene.json").read_bytes()
    scene = json.loads(manifest)
    if scene["version"] != 3 or scene["kind"] != "city-tiles" or not scene["tiles"]:
        raise ValueError("Expected a version 3 tiled city")
    if (transit_bays or transit_joins) and not transit_crossings:
        raise ValueError("Transit additions require a crossing file bound to this scene")
    if transit_crossings is not None:
        rules = json.loads(Path(transit_crossings).read_bytes())
        if rules.get("version") != 1 or not isinstance(rules.get("crossingYields"), list):
            raise ValueError("Invalid transit crossing rules")
        for key in ("liveTransit", "trafficNetwork"):
            if not scene.get(key) or rules.get("inputs", {}).get(key) != scene[key].get("sha256") or not scene[key].get("sha256"):
                raise ValueError(f"Stale transit crossing rules for {key}")
            name = scene[key]["file"]
            if not re.fullmatch(r"[a-z0-9-]+-[a-f0-9]{16}\.json", name) or hashlib.sha256(
                    (source / name).read_bytes()).hexdigest() != scene[key]["sha256"]:
                raise ValueError(f"Stale transit data for {key}")
        for key, path in (("terminalBays", transit_bays), ("joins", transit_joins)):
            if path is None:
                continue
            extra = json.loads(Path(path).read_bytes())
            if extra.get("transitSha256") != scene["liveTransit"]["sha256"] or not isinstance(extra.get(key), dict):
                raise ValueError(f"Stale or invalid transit {key}")
            rules[key] = extra[key]
            if key == "terminalBays":
                if "terminalSpaces" in extra and (extra.get("sceneSha256") != hashlib.sha256(manifest).hexdigest()
                        or not isinstance(extra["terminalSpaces"], dict)
                        or not isinstance(extra["terminalSpaces"].get("approaches"), dict)):
                    raise ValueError("Stale or invalid terminal spaces for this scene")
                for field in ("laneOffsets", "terminalSpaces"):
                    if field in extra:
                        rules[field] = extra[field]
        scene["liveTransit"]["crossings"] = rules
        manifest = (json.dumps(scene, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
                    + "\n").encode()
    return scene, manifest


def pack_scene(source, target, *, transit_crossings=None, transit_bays=None, transit_joins=None):
    scene, manifest = scene_manifest(source, transit_crossings=transit_crossings,
                                     transit_bays=transit_bays, transit_joins=transit_joins)
    names = {tile[key] for tile in scene["tiles"] for key in ("file", "props")}
    flight_ref = flight_day_reference(scene)
    flight_data = read_flight_day(source, scene)
    if flight_ref:
        names.add(flight_ref["file"])
    for key in ("trafficNetwork", "liveTransit", "transitJunctions", "transitSetbacks", "unplaced", "base"):
        if scene.get(key):
            names.add(scene[key]["file"])
    if any(Path(name).name != name or (source / name).is_symlink() for name in names):
        raise ValueError("Invalid or linked scene asset")
    if scene.get("transitJunctions"):
        ref = scene["transitJunctions"]
        digest = hashlib.sha256((source / ref["file"]).read_bytes()).hexdigest()
        if ref["file"] != f"transit-lanes-{digest[:16]}.json" or ref.get("sha256", digest) != digest:
            raise ValueError("Invalid transit junction reference")
    traffic = {}
    if layer := scene.get("farTraffic"):
        for key, prefix in (("table", "far-traffic"), ("lines", "far-traffic-lines")):
            item = layer.get(key, {})
            digest = item.get("sha256", "")
            if not re.fullmatch(r"[a-f0-9]{64}", digest) or item.get("file") != f"{prefix}-{digest[:16]}.bin":
                raise ValueError(f"Unexpected far-traffic {key} reference")
            traffic[item["file"]] = (digest, item.get("bytes"))
        names.update(traffic)
    imagery = scene.get("base", {}).get("ground_imagery")
    images = {}
    if imagery:
        for entry in [imagery["overview"], *imagery["tiles"]]:
            checksum = entry["sha256"]
            allowed = {f"ground-{checksum[:16]}.{ext}" for ext in ("jpg", "png", "webp")}
            if not re.fullmatch(r"[a-f0-9]{64}", checksum) or entry["file"] not in allowed:
                raise ValueError(f"Unexpected ground image reference: {entry['file']}")
            images[entry["file"]] = checksum
        names.update(images)
    # Baked HLOD parents (docs/DEPLOY.md 2.7), named by their inputs and checked against the manifest's
    # sha256. One over the asset limit is left out of the packaged manifest: the viewer builds it at runtime.
    baked = {}
    if scene.get("hlod"):
        parents = scene["hlod"]["parents"]
        for key, entry in list(parents.items()):
            if entry["bytes"] > LIMIT:
                del parents[key]
            else:
                if Path(entry["file"]).name != entry["file"]:
                    raise ValueError("Invalid baked parent path")
                baked[entry["file"]] = entry["sha256"]
        dropped = len(json.loads(manifest)["hlod"]["parents"]) - len(parents)
        if dropped:
            manifest = (json.dumps(scene, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
                        + "\n").encode()
            print(f"Left out {dropped} baked HLOD parents over the asset limit; the viewer builds them at runtime")
        names |= set(baked)

    # The facts bundle (docs/DEPLOY.md) lives beside the tiles in generated/; the deploy unpacks the zip into
    # generated/<id>-tiles/, so it travels inside as facts/ and the packaged pointer is rewritten to match.
    facts = {}
    if pointer := scene.get("facts"):
        index_file = source / pointer["file"]
        directory = index_file.resolve().parent
        if not directory.is_relative_to(source.parent.resolve()) or index_file.name != "manifest.json":
            raise ValueError("Facts must be in the local build")
        if index_file.is_symlink() or index_file.parent.is_symlink():
            raise ValueError("Refusing linked facts")
        facts_manifest = (directory / "manifest.json").read_bytes()
        if hashlib.sha256(facts_manifest).hexdigest() != pointer["sha256"]:
            raise ValueError("The scene's facts pointer is stale: rebuild the facts (./city facts) before packing")
        listed = json.loads(facts_manifest)
        entries = [*listed["tiles"].values(), *(listed[k] for k in ("city", "routes", "sources"))]
        if any(Path(e["file"]).name != e["file"] or (directory / e["file"]).is_symlink() for e in entries):
            raise ValueError("Invalid or linked fact path")
        facts = {f"facts/{e['file']}": (directory / e["file"], e["sha256"]) for e in entries}
        facts["facts/manifest.json"] = (directory / "manifest.json", pointer["sha256"])
        scene["facts"] = dict(pointer, file="facts/manifest.json")
        manifest = (json.dumps(scene, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
                    + "\n").encode()
        names |= set(facts)

    # Near-ground class maps (docs/DEPLOY.md) are not named by the manifest: the game reads
    # near-ground/index.json beside it. They travel when the index was built from this scene's base and tiles; the
    # packaged index keeps only what the game reads per tile (file, sha256, bytes), not the build statistics.
    near = {}
    if (index_path := source / "near-ground" / "index.json").exists():
        if index_path.is_symlink() or index_path.parent.is_symlink():
            raise ValueError("Refusing linked near-ground index")
        index = json.loads(index_path.read_bytes())
        tile_files = {tile["file"] for tile in scene["tiles"]}
        if index.get("built_from", {}).get("manifest_base") != scene.get("base", {}).get("file"):
            raise ValueError("The near-ground maps were built from another base layer: rebuild them before packing")
        slim = {}
        for key, entry in sorted(index["tiles"].items()):
            if entry["tile"] not in tile_files:
                raise ValueError(f"The near-ground map of {key} names a tile the scene does not have: {entry['tile']}")
            checksum = entry["sha256"]
            if not re.fullmatch(r"[a-f0-9]{64}", checksum) or not re.fullmatch(rf"ng-[0-9_-]+-{checksum[:16]}\.bin", entry["file"]):
                raise ValueError(f"Unexpected near-ground filename: {entry['file']}")
            near[f"near-ground/{entry['file']}"] = (source / "near-ground" / entry["file"], checksum)
            slim[key] = {k: entry[k] for k in ("file", "sha256", "bytes", "tile")}
        packed_index = {k: v for k, v in index.items() if k not in ("tiles", "command")}
        packed_index["tiles"] = slim
        near_index = (json.dumps(packed_index, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":"))
                      + "\n").encode()
        names |= set(near) | {"near-ground/index.json"}

    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as temp:
        candidate = Path(temp) / "scene.zip"
        with ZipFile(candidate, "w") as archive:
            for name in ["scene.json", *sorted(names)]:
                if (source / name).is_symlink():
                    raise ValueError(f"Refusing a linked asset: {name}")
                if name == "scene.json":
                    data = manifest
                elif flight_ref and name == flight_ref["file"]:
                    data = flight_data
                elif name == "near-ground/index.json":
                    data = near_index
                elif name in facts or name in near:
                    path, checksum = facts.get(name) or near[name]
                    data = path.read_bytes()
                    if hashlib.sha256(data).hexdigest() != checksum:
                        raise ValueError(f"Content hash mismatch: {name}")
                elif name in traffic:
                    data = (source / name).read_bytes()
                    digest, size = traffic[name]
                    if len(data) != size or hashlib.sha256(data).hexdigest() != digest:
                        raise ValueError(f"Far-traffic size or hash mismatch: {name}")
                elif name in baked or name in images:
                    data = (source / name).read_bytes()
                    if hashlib.sha256(data).hexdigest() != (images.get(name) or baked[name]):
                        raise ValueError(f"Content hash mismatch: {name}")
                else:
                    match = re.fullmatch(r"[a-z0-9-]+-([a-f0-9]{16})\.json", name)
                    if not match:
                        raise ValueError(f"Unexpected scene filename: {name}")
                    data = (source / name).read_bytes()
                    if not hashlib.sha256(data).hexdigest().startswith(match[1]):
                        raise ValueError(f"Content hash mismatch: {name}")
                if len(data) > LIMIT:
                    raise ValueError(f"Asset exceeds the Cloudflare 25 MiB limit: {name}")
                entry = ZipInfo(name)
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, data, compress_type=ZIP_DEFLATED, compresslevel=6)
        candidate.replace(target)
    print(f"Packaged {len(names) + 1} scene files into {target}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("target", type=Path)
    parser.add_argument("--lock", type=Path, help="record the archive in this scene lock (deploy/scene.lock.json)")
    parser.add_argument("--lock-target", default=None, help="folder of game/dist it unpacks into")
    parser.add_argument("--release", help="release that will carry the archive")
    parser.add_argument("--transit-crossings", type=Path, help="derived at-grade transit conflicts for this network and timetable")
    parser.add_argument("--transit-bays", type=Path, help="certified side stands derived from road widths")
    parser.add_argument("--transit-joins", type=Path, help="estimated routes between consecutive trips")
    args = parser.parse_args()
    pack_scene(args.source, args.target, transit_crossings=args.transit_crossings,
               transit_bays=args.transit_bays, transit_joins=args.transit_joins)
    if args.lock:
        from scene_assets import lock_archive
        entry, named = lock_archive(args.target, args.lock_target or f"generated/{args.source.name}", args.release, args.lock)
        print(f"Locked {named.name} ({entry['bytes']} bytes, sha256 {entry['sha256'][:16]}…) for {entry['target']}")
