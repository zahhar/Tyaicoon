# SPDX-License-Identifier: GPL-3.0-or-later
"""Check the junction geometry, transit windows, stop lines and wire reach in a tiled scene."""

import gzip
import hashlib
import json
from collections import defaultdict
from pathlib import Path

from shapely.geometry import LineString, Point, Polygon, box

from .geo import NorthFrame as Frame
from .transit_junctions import (
    DEFAULTS,
    GAME_BODIES,
    STAGE_NODES,
    GamePath,
    _tile_features,
    _wire_tracks,
    apply_windows,
    finish,
    game_footprints,
    lane_centre,
    outside_area_report,
    shape_hash,
    stage_file,
    trolleybus_shapes,
    write,
)


def check(bundle, data, match_path=None, footprints=None, log=print):
    """Report each stage-one requirement and return (passed, figures)."""
    bundle = Path(bundle)
    scene = json.loads((bundle / "scene.json").read_text())
    junction = data["junctions"][0]
    nodes = set(junction["nodes"])
    ring_ll = junction["area"]["ring"]
    frame = Frame(*ring_ll[0])
    network = json.loads((bundle / data["network"]).read_text())
    lanes = {l["id"]: l for l in network["lanes"]}
    figures, passed = {}, True

    if not data["connectors"] or not data["sequences"] or not all(data["sequences"].values()):
        log("stage 1 harness check: FAIL (no connectors or windows to review)")
        return False, figures

    # c.1 connectors by status
    status = defaultdict(list)
    for c in data["connectors"]:
        status[c["status"]].append(c)
    at_nodes = [c for c in data["connectors"] if lanes[c["from"]]["to"] in nodes]
    log(
        f"c.1 connectors: {len(data['connectors'])} in the windows, {len(at_nodes)} at the junction's nodes; "
        f"ok {len(status['ok'])}, tight {len(status['tight'])}, blocked {len(status['blocked'])}"
    )
    bad_ok = [c for c in status["ok"] if c.get("kerbSpaceM2", 0) > 0.5]
    for c in status["tight"]:
        log(
            f"    tight {c['from']} -> {c['to']}: radius {c['radiusM']} m, kerb space {c.get('kerbSpaceM2', 0)} m2"
            f"{' (at the junction)' if c in at_nodes else ''}"
        )
    for c in status["blocked"]:
        log(f"    BLOCKED {c['from']} -> {c['to']}: needs {c.get('needM2')} m2")
    c1 = not status["blocked"] and not bad_ok
    log(
        f"  c.1 {'PASS' if c1 else 'FAIL'}: {len(status['blocked'])} blocked; every ok keeps both bodies (the game's rig) on the paved "
        f"model while on the connector ({len(bad_ok)} do not); radius as driven {min((c['radiusM'] or 99) for c in status['ok']) if status['ok'] else '-'} m or more on ok"
    )
    passed &= c1

    # c.2 envelope self-test with the game's rig (ported from transit-footprints.js): every footprint corner, every
    # 0.25 m from half a body before the connector to a full body past it, inside the written ring
    outside = 0
    for c in data["connectors"]:
        local = Frame(*c["points"][0][:2])
        pts = [local.to(p[:2]) for p in c["points"]]
        for name, spec in GAME_BODIES.items():
            ring = Polygon([local.to(q) for q in c["envelope"][name]]).buffer(0.02)
            path = GamePath(pts)
            for _, parts in game_footprints(path, spec, -spec["length"] / 2, path.length + spec["length"]):
                outside += sum(1 for part in parts for q in part if not ring.contains(Point(q)))
    log(
        f"  c.2 {'PASS' if outside == 0 else 'FAIL'}: {outside} body corner samples (game rig, 0.25 m) outside the "
        f"written rings"
    )
    passed &= outside == 0
    if footprints:
        # the shared test: the game's own exported footprints inside the same rings
        game = json.loads(Path(footprints).read_text())
        worst, missing = 0.0, 0
        for c in data["connectors"]:
            got = game["connectors"].get(c["id"])
            if not got:
                missing += 1
                continue
            local = Frame(*c["points"][0][:2])
            for name in GAME_BODIES:
                ring = Polygon([local.to(q) for q in c["envelope"][name]])
                for row in got[name]:
                    for part in row["parts"]:
                        for q in part:
                            worst = max(
                                worst,
                                ring.exterior.distance(Point(local.to(q)))
                                if not ring.contains(Point(local.to(q)))
                                else 0.0,
                            )
        log(
            f"  shared test: the game's exported footprints ({Path(footprints).name}) lie inside the rings, worst "
            f"{worst:.3f} m outside (tolerance 0.02 m); {missing} connectors not in the export"
        )
        passed &= worst <= 0.02 and missing == 0  # tolerance: the export's 7-decimal corners (about 1 cm)

    # c.3 sequences
    windows = data["sequences"]
    nulls = sum(1 for seq in windows.values() for p in seq if p[0] is None)
    order_bad, length_bad = [], []
    matched = {}
    if match_path:
        opener = gzip.open if str(match_path).endswith(".gz") else open
        matched = json.load(opener(match_path, "rt"))["shapes"]
    transit = json.loads((bundle / scene["liveTransit"]["file"]).read_text())
    if not windows.keys() <= transit["shapes"].keys():
        log("stage 1 harness check: FAIL (transit window missing from timetable)")
        return False, figures
    for key, seq in windows.items():
        ways = [p[0] for p in seq if p[0] is not None]
        order = [w for w in (matched.get(key, {}).get("ways") or [])]
        it = iter(order)
        if order and not all(any(w == x for x in it) for w in dict.fromkeys(ways)):
            order_bad.append(key)
        span = seq[-1][-1] - seq[0][-2]
        pieces_m = sum(p[-1] - p[-2] for p in seq)
        if span <= 0 or abs(pieces_m - span) / span > 0.02:
            length_bad.append(key)
    hashes_ok = sum(
        1
        for k, h in data["shapeHashes"].items()
        if k in transit["shapes"] and shape_hash(transit["shapes"][k]) == h
    )
    c3 = (
        not (nulls or order_bad or length_bad)
        and hashes_ok == len(data["shapeHashes"])
        and windows.keys() <= data["shapeHashes"].keys()
    )
    log(
        f"  c.3 {'PASS' if c3 else 'FAIL'}: {len(windows)} windows "
        f"({len(windows)} shapes through the nodes), {nulls} null pieces, {len(order_bad)} out of the matched ways' "
        f"order, {len(length_bad)} whose pieces differ from the window by 2 % or more; shape hashes {hashes_ok}/"
        f"{len(data['shapeHashes'])}"
    )
    passed &= c3

    # c.4 stop lines
    approach_lanes = {c["from"] for c in data["connectors"] if lanes[c["from"]]["to"] in nodes}
    have = {a["lane"]: a for a in junction["approaches"]}
    missing = sorted(approach_lanes - set(have))
    sources = defaultdict(int)
    for a in junction["approaches"]:
        sources[a["source"]] += 1
    log(
        f"  c.4 {'PASS' if not missing else 'FAIL'}: {len(have)} approach lanes with a stop line "
        f"({dict(sources)}), {len(missing)} without"
    )
    passed &= not missing

    # c.5 trolleybus wires
    wired_shapes = trolleybus_shapes(transit)
    ll = [p[:2] for c in data["connectors"] for p in c["points"]]
    for key, seq in windows.items():
        if key in wired_shapes:
            ll += [p[:2] for p in transit["shapes"][key] if seq[0][-2] - 50 <= p[2] <= seq[-1][-1] + 50]
    bbox = (
        min(p[0] for p in ll) - 0.001,
        min(p[1] for p in ll) - 0.001,
        max(p[0] for p in ll) + 0.001,
        max(p[1] for p in ll) + 0.001,
    )
    roads, _ = _tile_features(bundle, scene, bbox)
    wired = defaultdict(set)
    for f in roads:
        wired[f["properties"]["osmId"]].update(f["properties"].get("trolleyWireDirections") or [])
    tracks = _wire_tracks(roads, frame)
    wire_connectors = {(c["from"], c["to"]) for c in data["connectors"] if c.get("trolleyWire")}
    # (a) every trolleybus joint at the junction's nodes has a connector carrying the pair (on its own line, 0 m)
    joints_missing = []
    pieces_unwired, reach = set(), defaultdict(set)
    for key, seq in windows.items():
        if key not in wired_shapes:
            continue
        ways = [(p[0], p[1]) for p in seq if p[0] is not None]
        for (wa, da), (wb, db) in zip(ways, ways[1:]):
            here = [
                c
                for c in data["connectors"]
                if int(c["from"].split(":")[0]) == wa
                and int(c["to"].split(":")[0]) == wb
                and lanes[c["from"]]["to"] in nodes
            ]
            if (
                wa != wb
                and any(lanes[c["from"]]["to"] in nodes for c in here)
                and not any(c.get("trolleyWire") for c in here)
            ):
                joints_missing.append((key, wa, wb))
        for w, d in ways:
            if d not in wired.get(w, set()):
                pieces_unwired.add((w, d))
                continue
            for l in lanes.values():
                if (
                    l["way"] == w
                    and l["direction"] == d
                    and LineString(lane_centre(l, frame)).intersects(
                        box(*frame.to(bbox[:2]), *frame.to(bbox[2:]))
                    )
                ):
                    centre = LineString(lane_centre(l, frame))
                    mid = centre.interpolate(0.5, normalized=True)
                    if tracks.distance(mid) <= DEFAULTS["pole_reach_m"]:
                        reach[(w, d)].add(l["order"])
    no_lane = sorted(
        k
        for k in {(p[0], p[1]) for key, seq in windows.items() if key in wired_shapes for p in seq if p[0]}
        if k not in pieces_unwired and not reach.get(k)
    )
    # (b) the bundle's wire data are not rewritten: the tiles are the files built by the bundle run
    tiles_same = True
    sums = Path(bundle) / "before-junctions.sha"
    if sums.exists():
        for line in sums.read_text().splitlines():
            digest, path = line.split(maxsplit=1)
            if "tile-" in path and hashlib.sha256(Path(path).read_bytes()).hexdigest() != digest:
                tiles_same = False
    c5 = not joints_missing and not no_lane and tiles_same
    log(
        f"  c.5 {'PASS' if c5 else 'FAIL'}: {len(wire_connectors)} connectors carry the wire pair on their own line "
        f"(0 m off); {len(joints_missing)} trolleybus joints at the junction without one; way directions with a lane "
        f"within {DEFAULTS['pole_reach_m']} m of the road's wire pair: "
        + ", ".join(f"{w} {d[0]}: lanes {sorted(o)}" for (w, d), o in sorted(reach.items()))
        + f"; tiles' wire data unchanged: {tiles_same}"
    )
    log(
        "  c.5 NOT CHECKED: the junction's tolerated wire gap with the flag off; the ways without road wire data "
        "(check any separately modelled wires): " + ", ".join(f"{w} {d}" for w, d in sorted(pieces_unwired))
    )
    passed &= c5
    # c.6 the area covers the slice: every window's path (the shipped shape inside the window, every 2 m) lies within
    # half a body's width of the area ring. A file whose ring is only the junction region cannot pass (2026-12-12:
    # a plain write had dropped the carriageway bands that the --windows step adds).
    half_body = max(body["width"] for body in GAME_BODIES.values()) / 2
    area_shape = Polygon([frame.to(q) for q in junction["area"]["ring"]])
    off_area, worst_key, worst_d = 0, None, 0.0
    for key, seq in windows.items():
        pts = transit["shapes"][key]
        line = LineString([frame.to(p[:2]) for p in pts])
        scale = pts[-1][2] / line.length if line.length else 1.0
        m = seq[0][-2] / scale
        while m <= seq[-1][-1] / scale:
            d = area_shape.distance(line.interpolate(m))
            if d > half_body:
                off_area += 1
                if d > worst_d:
                    worst_key, worst_d = key, d
            m += 2.0
    c6 = off_area == 0
    log(
        f"  c.6 {'PASS' if c6 else 'FAIL'}: window paths outside the area ring by more than half a body ({half_body} m): "
        f"{off_area} samples" + (f", worst {worst_d:.1f} m on {worst_key}" if off_area else "")
    )
    passed &= c6
    figures.update(
        connectors=len(data["connectors"]),
        ok=len(status["ok"]),
        tight=len(status["tight"]),
        blocked=len(status["blocked"]),
        windows=len(windows),
        corners_outside=outside,
    )
    log(f"stage 1 harness check: {'PASS' if passed else 'FAIL'}")
    return passed, figures


def command(args):
    """`./city transit-junctions <bundle> --match <published match>`: write the stage-1 file and run the check."""
    import os
    import time

    started, load = time.time(), os.getloadavg()
    nodes = tuple(int(n) for n in args.nodes)
    if getattr(args, "windows", None):
        name = sorted(
            (p for p in Path(args.bundle).glob("transit-junctions-*.json")), key=lambda p: p.stat().st_mtime
        )[-1]
        data = json.loads(name.read_text())
        data, model = apply_windows(args.bundle, data, args.windows)
        path, size, gz, entry = write(args.bundle, data, reference=args.reference)
        print(
            f"transit-junctions: wrote {path.name}: {size / 1024:.0f} KB ({gz / 1024:.0f} KB gzip), from {name.name}"
        )
        passed, _ = check(args.bundle, data, args.match, args.footprints)
        swept_out, _ = outside_area_report(data, model, args.windows)
        passed &= swept_out == 0
        print(
            f"transit-junctions: {time.time() - started:.1f} s, load {load[0]:.2f} -> {os.getloadavg()[0]:.2f}; "
            f"{'PASS' if passed else 'FAIL'}"
        )
        if not passed:
            raise SystemExit(1)
        return
    if args.check_only:
        scene = json.loads((Path(args.bundle) / "scene.json").read_text())
        name = (scene.get("transitJunctions") or {}).get("file") or sorted(
            p.name for p in Path(args.bundle).glob("transit-junctions-*.json")
        )[-1]
        data = json.loads((Path(args.bundle) / name).read_text())
    else:
        if not nodes:
            raise ValueError("Use --nodes to select the junction to build.")
        stage = stage_file(args.bundle, args.match, nodes)
        stage["match_key"] = Path(args.match).name.split(".")[0]
        data, report = finish(stage)
        path, size, gz, entry = write(args.bundle, data, reference=args.reference)
        print(
            f"transit-junctions: wrote {path.name}: {size / 1024:.0f} KB ({gz / 1024:.0f} KB gzip); "
            f"{len(data['connectors'])} connectors, {len(data['sequences'])} sequences, "
            f"{len(data['junctions'][0]['approaches'])} stop lines; area {report['area_m2']} m2 "
            f"(kerb returns {report['kerb_radius']} m, {report['added_m2']} m2 of connector space)"
        )
        if not args.reference:
            print(
                "transit-junctions: scene.json not changed (its checksum is the facts bundle's); scene entry: "
                + json.dumps({"transitJunctions": entry})
            )
    passed, _ = check(args.bundle, data, args.match, args.footprints)
    print(f"transit-junctions: {time.time() - started:.1f} s, load {load[0]:.2f} -> {os.getloadavg()[0]:.2f}")
    if not passed:
        raise SystemExit(1)


def add_parser(commands):
    p = commands.add_parser(
        "transit-junctions",
        help="Stage 1 of transit through junctions: the junction file "
        "beside a built bundle and its check (docs/MUNICIPAL.md).",
    )
    p.add_argument(
        "bundle", type=Path, help="Built bundle directory (scene.json with trafficNetwork, liveTransit)."
    )
    p.add_argument(
        "--match", type=Path, required=True, help="Published transit-match (.json.gz) the bundle used."
    )
    p.add_argument(
        "--nodes", nargs="+", default=[str(n) for n in STAGE_NODES], help="The junction's OSM nodes."
    )
    mode = p.add_mutually_exclusive_group()
    mode.add_argument(
        "--check-only", action="store_true", help="Check the file beside the bundle; write nothing."
    )
    mode.add_argument(
        "--windows",
        type=Path,
        help="The game's window paths: rewrite "
        "the newest file's envelopes from them (connectors unchanged) and check.",
    )
    p.add_argument(
        "--footprints",
        type=Path,
        help="The game's exported footprints along the connectors for the shared envelope test.",
    )
    p.add_argument(
        "--reference",
        action="store_true",
        help="Also reference the file from scene.json (then rebuild the facts: the scene checksum changes).",
    )
    return p
