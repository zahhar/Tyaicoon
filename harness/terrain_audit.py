# SPDX-License-Identifier: GPL-3.0-or-later
"""Measure city tile continuity and detailed-coverage/base elevation differences offline."""

import argparse
import base64
import json
import math
from pathlib import Path

import numpy as np
from shapely import union_all
from shapely.geometry import Point, box

from .base_layer import undelta_rows
from .scene_tiles import Frame, elevation
from .geo import METRES_PER_DEGREE_LAT


def sample_tile(entry, lon, lat, frame):
    terrain, patch = entry
    base = elevation(terrain, 0, lon, lat)
    if not patch:
        return base
    west, south, east, north = patch["bbox"]
    if not (west < lon < east and south < lat < north):
        return base
    u = (lon - west) / (east - west) * (patch["width"] - 1)
    v = (north - lat) / (north - south) * (patch["height"] - 1)
    i, j = min(math.floor(u), patch["width"] - 2), min(math.floor(v), patch["height"] - 2)
    a, b = u - i, v - j
    if "_decoded" not in patch:
        patch["_decoded"] = np.frombuffer(base64.b64decode(patch["heights_i16le"]), dtype="<i2").reshape(
            patch["height"], patch["width"]
        )
    arr = patch["_decoded"]
    h = (
        patch["origin_m"]
        + (
            float(arr[j, i]) * (1 - a) * (1 - b)
            + float(arr[j, i + 1]) * a * (1 - b)
            + float(arr[j + 1, i]) * (1 - a) * b
            + float(arr[j + 1, i + 1]) * a * b
        )
        / 100
    )
    edge = min(
        (lon - west) * frame.metres_lon,
        (east - lon) * frame.metres_lon,
        (lat - south) * METRES_PER_DEGREE_LAT,
        (north - lat) * METRES_PER_DEGREE_LAT,
    )
    t = min(1, edge / patch["fade_m"])
    return base + (h - base) * t * t * (3 - 2 * t)


def sample_base(terrain, values, rect, x, z):
    x0, z0 = rect[:2]
    step = terrain["step_m"]
    u, v = (x - x0) / step, (z - z0) / step
    if u < 0 or v < 0 or u > terrain["columns"] - 1 or v > terrain["rows"] - 1:
        return None
    i, j = min(math.floor(u), terrain["columns"] - 2), min(math.floor(v), terrain["rows"] - 2)
    a, b = u - i, v - j
    tl, tr, bl, br = values[j, i], values[j, i + 1], values[j + 1, i], values[j + 1, i + 1]
    return (
        tl + (tr - tl) * a + (bl - tl) * b if a + b <= 1 else br + (bl - br) * (1 - a) + (tr - br) * (1 - b)
    )


def audit(bundle, spacing=20.0):
    bundle = Path(bundle)
    manifest = json.loads((bundle / "scene.json").read_text())
    frame = Frame(manifest["origin"], manifest.get("tile_size_m", 500))
    size = manifest.get("tile_size_m", 500)
    grids = {}
    for entry in manifest["tiles"]:
        tile = json.loads((bundle / entry["file"]).read_text())
        terrain = tile.get("terrain")
        if (
            not terrain
            or terrain.get("rows", 0) < 2
            or terrain.get("columns", 0) < 2
            or len(terrain.get("elevations", [])) != terrain["rows"] * terrain["columns"]
            or not all(isinstance(z, (int, float)) and math.isfinite(z) for z in terrain["elevations"])
        ):
            raise ValueError(f"Invalid or missing terrain in tile {entry['file']}")
        patch = tile.get("terrain_detail_height")
        if patch:
            patch["_decoded"] = np.frombuffer(base64.b64decode(patch["heights_i16le"]), dtype="<i2").reshape(
                patch["height"], patch["width"]
            )
        grids[(entry["column"], entry["row"])] = (terrain, patch)

    differences = []
    pairs = 0
    for (column, row), first in grids.items():
        for dc, dr in ((1, 0), (0, 1)):
            other = grids.get((column + dc, row + dr))
            if not other:
                continue
            pairs += 1
            for k in range(math.ceil(size / spacing) + 1):
                d = min(k * spacing, size)
                x = (column + dc) * size if dc else column * size + d
                z = (row + dr) * size if dr else row * size + d
                lon, lat = frame.unproject(x, z)
                differences.append(
                    abs(sample_tile(first, lon, lat, frame) - sample_tile(other, lon, lat, frame))
                )
    result = dict(
        tiles=len(grids),
        adjacent_pairs=pairs,
        seam_samples=len(differences),
        max_tile_seam_m=max(differences, default=0),
        tile_seam_over_1cm=sum(d > 0.01 for d in differences),
    )
    # Inspect the underlying common lattice once per node; this catches cliffs at
    # source-priority changes even when neighbouring tiles agree perfectly.
    nodes = {}
    for terrain, _ in grids.values():
        lattice = terrain.get("lattice") or {}
        if lattice.get("kind") != "city":
            continue
        cols = terrain["columns"]
        for r in range(terrain["rows"]):
            for c in range(cols):
                nodes[(lattice["column"] + c, lattice["row"] + r)] = terrain["elevations"][r * cols + c]
    jumps = []
    max_jump = 0.0
    for (i, j), height in nodes.items():
        for di, dj in ((1, 0), (0, 1)):
            other = nodes.get((i + di, j + dj))
            if other is not None:
                delta = abs(height - other)
                max_jump = max(max_jump, delta)
                if delta > 10:
                    jumps.append((delta, i, j, di, dj))
    result.update(
        city_lattice_nodes=len(nodes),
        city_lattice_edges_over_10m=len(jumps),
        city_lattice_max_jump_m=max_jump,
        city_lattice_jump_threshold_m=10,
        note="Lattice jumps are screening flags, not proof of artificial terrain; local height patches and shader blending are not included.",
    )
    if not manifest.get("base"):
        return result
    base = json.loads((bundle / manifest["base"]["file"]).read_text())
    terrain = base["terrain"]
    values = (
        np.asarray(undelta_rows(terrain["heights"], terrain["columns"]), dtype=float).reshape(
            terrain["rows"], terrain["columns"]
        )
        / 10
        + terrain["datum_m"]
    )
    coverage = union_all([box(*frame.metric(l["bbox"])) for l in manifest["terrain"]["lattices"]])
    tile_bounds = union_all([box(*frame.square(*k)) for k in grids])
    # Both the detail-coverage edge and any boundary where coverage continues past
    # the last existing tile can reveal the base layer.
    boundary = coverage.intersection(tile_bounds).boundary
    lines = (
        [boundary]
        if boundary.geom_type == "LineString"
        else [g for g in boundary.geoms if g.geom_type == "LineString"]
    )
    base_deltas = []
    worst = []
    for line in lines:
        count = max(1, math.ceil(line.length / spacing))
        for k in range(count + 1):
            point = line.interpolate(k / count, normalized=True)
            x, z = point.x, point.y
            c, r = math.floor(x / size), math.floor(z / size)
            candidates = [(c + dc, r + dr) for dc in (0, -1) for dr in (0, -1)]
            entry = next(
                (
                    grids[q]
                    for q in candidates
                    if q in grids and box(*frame.square(*q)).buffer(1e-5).covers(Point(x, z))
                ),
                None,
            )
            b = sample_base(terrain, values, base["rect"], x, z)
            if entry is None or b is None:
                continue
            lon, lat = frame.unproject(x, z)
            delta = sample_tile(entry, lon, lat, frame) - (b - 0.4)  # viewer base SINK; before shader blend
            base_deltas.append(delta)
            worst.append((abs(delta), delta, lon, lat))
    if base_deltas:
        a = np.abs(base_deltas)
        result.update(
            coverage_base_samples=len(base_deltas),
            coverage_base_abs_p50_m=float(np.percentile(a, 50)),
            coverage_base_abs_p95_m=float(np.percentile(a, 95)),
            coverage_base_abs_max_m=float(np.max(a)),
            coverage_base_over_1m=int(np.count_nonzero(a > 1)),
            coverage_base_over_5m=int(np.count_nonzero(a > 5)),
            coverage_base_above_detail_over_1m=int(sum(d < -1 for d in base_deltas)),
            coverage_base_below_detail_over_1m=int(sum(d > 1 for d in base_deltas)),
            worst_coverage_base=[
                dict(abs_m=round(d, 2), signed_m=round(s, 2), lon=lon, lat=lat)
                for d, s, lon, lat in sorted(worst, reverse=True)[:10]
            ],
        )
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("bundle", type=Path)
    parser.add_argument("--spacing", type=float, default=20)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if not math.isfinite(args.spacing) or args.spacing <= 0:
        parser.error("spacing must be positive")
    report = audit(args.bundle, args.spacing)
    text = json.dumps(report, indent=2, sort_keys=True) + "\n"
    if args.output:
        args.output.write_text(text)
    print(text)
    if report["tile_seam_over_1cm"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
