# SPDX-License-Identifier: GPL-3.0-or-later
"""Apply a city's reviewed bus paths to a built atlas and tiles before compiling facts."""

import json
import math
import sys
from pathlib import Path

from .atlas_io import read_detail
from .context import digest, write_json
from .geo import NorthFrame
from .street_atlas import store
from .transit_match import match_calls_hinted, mid_route_folds, replace_shapes, retraces
from .transit_setbacks import derive


def read(path):
    return json.loads(path.read_bytes())


def corridor(ways, spec):
    """Trace one connected, directed chain of existing road vertices."""
    chain = spec["ways"]
    if spec.get("turn"):
        # A small widening can have a single road centre line and no mapped turning arc.
        from shapely.geometry import LineString, Point

        if len(chain) != 1 or ways[chain[0]]["properties"].get("oneway") not in (None, "no"):
            raise ValueError("A local turn needs a single two-way street")
        frame = NorthFrame(*spec["start"])
        road = LineString([frame.to(p) for p in ways[chain[0]]["geometry"]["coordinates"]])
        points = [spec["start"], *spec["turn"], spec["end"]]
        if (
            any(road.distance(Point(frame.to(p))) > 12 for p in points)
            or LineString([frame.to(p) for p in points]).length > 200
        ):
            raise ValueError("Turn outside the local street envelope")
        return points
    result = []
    for i, signed_id in enumerate(chain):
        road = ways[abs(signed_id)]
        direction = road["properties"].get("oneway")
        line = road["geometry"]["coordinates"]
        if signed_id < 0:
            if direction not in (None, "no", "-1"):
                raise ValueError(f"Reverse traversal of one-way road {signed_id}")
            line = line[::-1]
        elif direction == "-1":
            raise ValueError(f"Wrong direction for road {signed_id}")
        first = result[-1] if result else spec["start"]
        if i + 1 < len(chain):
            following = ways[abs(chain[i + 1])]["geometry"]["coordinates"]
            shared = [list(p) for p in dict.fromkeys(tuple(c) for c in line if c in following)]
            if len(shared) != 1:
                raise ValueError(f"Expected one junction after way {signed_id}")
            last = shared[0]
        else:
            last = spec["end"]
        left = line.index(first)
        # A closed one-way loop may enter and leave at its repeated endpoint.
        right = line.index(last, left + 1)
        result.extend(line[left + (1 if result else 0) : right + 1])
    return result


def splice(frame, source, spec, path):
    """Replace only the anchored stretch and measure chainage again from the first point."""
    starts = [i for i, p in enumerate(source) if p[:2] == spec["start"]]
    if len(starts) == 2 and (spec["start"] == spec["end"] or spec.get("entry") == 1):
        starts = starts[:1]
    if len(starts) != 1:
        raise ValueError(f"Expected one entry to {spec['name']}")
    first = starts[0]
    target = frame.to(spec["end"])
    tolerance = spec.get("rejoin_m", 0.001)
    last = next(
        (i for i in range(first + 2, len(source)) if math.dist(frame.to(source[i][:2]), target) <= tolerance),
        None,
    )
    if last is None:
        raise ValueError(f"Missing rejoin for {spec['name']}")
    points = [p[:2] for p in source[:first]] + path + [p[:2] for p in source[last + 1 :]]
    local = [frame.to(p) for p in points]
    if retraces(local) or mid_route_folds(local):
        raise ValueError(f"Route turns back in {spec['name']}")
    distance, geometry = 0, []
    for i, p in enumerate(points):
        if i:
            distance += math.dist(local[i - 1], local[i])
        geometry.append([*p, round(distance, 1)])
    return geometry, dict(
        from_m=source[first][2],
        to_m=source[last][2],
        delta_m=round(distance - source[-1][2], 1),
        ways=spec["ways"],
    )


def check_service(original, service, changed, frame):
    if (
        original["stops"] != service["stops"]
        or original["trips"] != service["trips"]
        or original["shapes"].keys() != service["shapes"].keys()
    ):
        raise ValueError("Scheduled service changed during corridor alignment")
    calls = 0
    for old, new in zip(original["patterns"], service["patterns"], strict=True):
        key = new["shape"]
        if key != old["shape"] or new["stops"] != old["stops"]:
            raise ValueError(f"Changed stop sequence for {key}")
        if key not in changed:
            if old != new:
                raise ValueError(f"Unexpected change to {key}")
            continue
        previous = -1
        for _, b in zip(old["matches"], new["matches"], strict=True):
            if not b or not previous <= b[0] <= service["shapes"][key][-1][2] or not 0 <= b[1] <= 4:
                raise ValueError(f"Missing or out-of-order call for {key}")
            previous = b[0]
            calls += 1
        path = [frame.to(p[:2]) for p in service["shapes"][key]]
        if retraces(path) or mid_route_folds(path):
            raise ValueError(f"Turn back in simplified shape {key}")
    return calls


def resolve_calls(service, hints):
    """Select the reviewed pass of a repeated stop, still using the normal distance and order checks."""
    for key, calls in hints.items():
        (pattern,) = [p for p in service["patterns"] if p["shape"] == key]
        positions = [service["stops"][s] for s in pattern["stops"]]
        anchors = [m[0] if m else None for m in pattern["matches"]]
        for index, name, metres in calls:
            if positions[index][0] != name:
                raise ValueError(f"Unexpected stop at {key} call {index}")
            anchors[index] = metres
        pattern["matches"] = match_calls_hinted(service["shapes"][key], [p[1:] for p in positions], anchors)


def apply(root, city, profile_path):
    profile = read(profile_path)
    atlas, tiles = root / city, root / f"{city}-tiles"
    match = root / f"{city}-transit-match"
    report = read(match / "report.json")
    match_file = match / report["file"]
    views = {p: read(p / "scene.json") for p in (atlas, tiles)}
    if profile["version"] != 1 or digest(match_file) != profile["match_sha256"]:
        raise ValueError("The route match has changed. Review the configured way chains for this snapshot.")
    manifest = read(atlas / "sources.json")
    if manifest["scene_sha256"] != digest(atlas / "scene.json") or "facts" in views[tiles]:
        raise ValueError("Expected a fresh, consistent city build before the facts stage")
    originals = {}
    for folder, view in views.items():
        originals[folder] = [view[k]["file"] for k in ("liveTransit", "transitSetbacks") if k in view]
        ref = view["liveTransit"]
        if ref["sha256"] != profile["service_sha256"] or digest(folder / ref["file"]) != ref["sha256"]:
            raise ValueError("Timetable differs from the reviewed snapshot")
    old = read(tiles / views[tiles]["liveTransit"]["file"])
    raw = read(match_file)["shapes"]
    specs = profile["corridors"]
    wanted = {f"osm-way-{abs(n)}-road-0": abs(n) for row in specs for n in row["ways"]}
    ways = {}
    for tile in views[atlas]["tiles"]:
        for feature in read(atlas / tile["file"]):
            if feature["id"] in wanted:
                ways[wanted[feature["id"]]] = feature
    details = {d["id"]: d for d in views[atlas]["details"]}
    frame = NorthFrame(*profile["origin"])
    edits, log = {}, {}
    for spec in specs:
        roads = ways
        if local := spec.get("detail"):
            # City streets may be clipped at a base tile edge through the middle of a ramp.
            features = read_detail(atlas, details[local])["geography"]["features"]
            roads = {wanted[f["id"]]: f for f in features if f["id"] in wanted}
        path = corridor(roads, spec)
        for key in spec["shapes"]:
            previous = edits.get(key)
            if previous and spec.get("after", {}).get(key) != previous["corridor"]:
                raise ValueError(f"Unexpected second edit for {key}")
            geometry, audit = splice(frame, (previous or raw[key])["geometry"], spec, path)
            if previous:
                audit["previous"] = log[key]
            log[key] = audit
            edits[key] = dict(
                geometry=geometry,
                evidence="Estimated" if spec.get("turn") else "Derived",
                corridor=spec["name"],
                ways=(previous or {}).get("ways", []) + list(map(abs, spec["ways"])),
            )
    service = replace_shapes(old, edits)
    resolve_calls(service, profile.get("call_hints", {}))
    calls = check_service(old, service, edits, frame)
    # Keep the raw match intact. The gate must measure the very same corrected lines.
    shapes = {k: dict(geometry=v["geometry"]) for k, v in raw.items()}
    shapes.update(edits)
    reviewed = match / "reviewed"
    reviewed.mkdir(exist_ok=True)
    ref = store(reviewed, "transit-match", dict(shapes=shapes, source=match_file.name))
    if list(reviewed.glob("transit-match-*.json")) != [reviewed / ref["file"]]:
        raise ValueError("Ambiguous reviewed match in the output directory")
    # Keep the evidence keys of the validated district study for byte-identical timetables.
    evidence = dict(old["shapeEvidence"], corridor_trial=log, original=views[tiles]["liveTransit"]["file"])
    evidence["original_match_key"] = evidence.pop("match_key", None)
    evidence["method"] += " with local reviewed centre lines"
    evidence["corridor_sha256"] = ref["sha256"]
    service["shapeEvidence"] = evidence
    for folder, view in views.items():
        view["liveTransit"] = dict(view["liveTransit"], **store(folder, "transit", service))
        view["transitSetbacks"] = derive(folder, view)
        if (
            not view["transitSetbacks"]
            or view["transitSetbacks"]["inputs"]["liveTransit"] != view["liveTransit"]["sha256"]
        ):
            raise ValueError("Could not regenerate transit setbacks")
    for folder, view in views.items():
        write_json(folder / "scene.json", view)
    manifest.update(
        prior_scene_sha256=manifest["scene_sha256"],
        scene_sha256=digest(atlas / "scene.json"),
        corridor_trial=ref,
    )
    write_json(atlas / "sources.json", manifest)
    write_json(
        reviewed / "report.json",
        dict(
            **ref,
            profile_sha256=digest(profile_path),
            changes=log,
            calls=calls,
            timetable=views[tiles]["liveTransit"]["sha256"],
        ),
    )
    # Only the current content-addressed sidecars belong in the playable directories.
    # Preserve the input bytes in the build's provenance folder for future comparison.
    for folder, names in originals.items():
        archive = match / "original" / folder.name
        archive.mkdir(parents=True, exist_ok=True)
        for name in names:
            if name not in {views[folder][k]["file"] for k in ("liveTransit", "transitSetbacks")}:
                if Path(name).name != name or not name.startswith(("transit-", "transit-setbacks-")):
                    raise ValueError(f"Unexpected transit filename {name}")
                (folder / name).rename(archive / name)
    print(f"Reviewed {len(edits)} alignments, retained {calls} scheduled calls")


if __name__ == "__main__":
    apply(Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3]))
