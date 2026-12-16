# SPDX-License-Identifier: GPL-3.0-or-later
"""Prepare a local terrain grid and footprint heights from classified LAS/LAZ."""

from datetime import date

import numpy as np
from shapely import contains_xy
from shapely.geometry import shape

from .context import BuildContext, digest, write_json
from .osm_footprints import build_osm_footprints


def prepare(config, out, cache):
    import laspy
    from pyproj import CRS, Transformer
    from scipy.spatial import cKDTree

    ctx = BuildContext(config, cache, offline=True)
    spec = config["lidar"]
    source = spec["source"]
    date.fromisoformat(source["date"])
    if not all(source.get(key) for key in ("name", "url", "license")) or not spec.get("datum"):
        raise ValueError("Provide LiDAR name, URL, licence, acquisition date and vertical datum")
    if spec.get("z_unit") != "m":
        raise ValueError("Convert cloud heights to metres and specify z_unit=m")
    if out.exists():
        raise ValueError("Choose a new LiDAR output directory")
    w, s, e, n = config["bbox"]
    lat = (s + n) / 2
    kx = 111320 * np.cos(np.deg2rad(lat))
    if kx < 1:
        raise ValueError("Use a non-polar district")

    def metres(lon, latitude):
        return np.column_stack(((lon - w) * kx, (latitude - s) * 111132))

    radius = float(spec.get("max_gap_m", 15))
    step = float(spec.get("cell_m", 3))
    if not (0 < step <= radius < 1000):
        raise ValueError("Choose 0 < cell_m <= max_gap_m < 1000")
    if spec.get("surface_crs"):
        return _projected(ctx, config, spec, out, step, radius)
    if config.get("terrain_detail_normal"):
        raise ValueError("Set lidar.surface_crs for a detailed terrain patch")
    columns = 1 + int(np.ceil((e - w) * kx / step))
    rows = 1 + int(np.ceil((n - s) * 111132 / step))
    if rows * columns > 4000000:
        raise ValueError("Use a smaller district or coarser cell size")
    parts = {2: [], 6: []}
    receipts = []
    for file in spec["files"]:
        path = ctx.reference(file)
        with laspy.open(path) as cloud:
            header = cloud.header.parse_crs()
            declared = CRS.from_user_input(spec["crs"]) if spec.get("crs") else None
            if header and declared and not header.equals(declared, ignore_axis_order=True):
                raise ValueError(f"{path.name} CRS conflicts with the declared CRS")
            crs = header or declared
            if not crs:
                raise ValueError(f"Supply a horizontal CRS for {path.name}")
            transform = Transformer.from_crs(crs, 4326, always_xy=True)
            receipts.append(dict(file=path.name, sha256=digest(path), crs=crs.to_string()))
            for batch in cloud.chunk_iterator(500000):
                codes = np.asarray(batch.classification)
                lon, latitude = transform.transform(np.asarray(batch.x), np.asarray(batch.y))
                z = np.asarray(batch.z)
                inside = (
                    (lon >= w - radius / kx)
                    & (lon <= e + radius / kx)
                    & (latitude >= s - radius / 111132)
                    & (latitude <= n + radius / 111132)
                    & np.isfinite(z)
                )
                for key, blocks in parts.items():
                    keep = inside & (codes == key)
                    if np.any(keep):
                        blocks.append(np.column_stack((lon[keep], latitude[keep], z[keep])))
    if not parts[2]:
        raise ValueError("No classified ground returns. Check the CRS, bounds and classification.")
    ground = np.concatenate(parts[2])
    tree = cKDTree(metres(ground[:, 0], ground[:, 1]))

    def interpolate(lon, latitude):
        dist, idx = tree.query(metres(lon, latitude), k=range(1, min(4, len(ground)) + 1))
        weights = 1 / np.maximum(dist, 0.01) ** 2
        weights[dist > radius] = 0
        total = weights.sum(axis=1)
        return (weights * ground[idx, 2]).sum(axis=1) / np.maximum(total, 1e-12), dist[:, 0]

    x, y = np.meshgrid(np.linspace(w, e, columns), np.linspace(n, s, rows))
    z, gap = interpolate(x.ravel(), y.ravel())
    missing = int((gap > radius).sum())
    if missing:
        raise ValueError(
            f"{missing} ground samples exceed max_gap_m. Obtain adjacent tiles or use a documented fallback."
        )
    grid = dict(
        bbox=config["bbox"],
        rows=rows,
        columns=columns,
        elevations=z.round(3).tolist(),
        source=source["name"],
        datum=spec["datum"],
    )
    roofs = np.concatenate(parts[6]) if parts[6] else np.empty((0, 3))
    heights, dist = interpolate(roofs[:, 0], roofs[:, 1])
    above = roofs[:, 2] - heights
    tree_roofs = cKDTree(roofs[:, :2])
    overrides = config.get("building_overrides", {}).copy()
    reviewed = {}
    collection, _ = build_osm_footprints(ctx)
    for feature in collection["features"]:
        key = feature["id"]
        poly = shape(feature["geometry"])
        a, b, c, d = poly.bounds
        ids = np.asarray(
            tree_roofs.query_ball_point([(a + c) / 2, (b + d) / 2], np.hypot(c - a, d - b) / 2), dtype=int
        )
        match = contains_xy(poly, roofs[ids, 0], roofs[ids, 1]) & (dist[ids] <= radius) & (above[ids] > 0)
        values = above[ids][match]
        if len(values) < 3 or "height_m" in overrides.get(key, {}):
            continue
        estimate = round(float(np.percentile(values, 90)), 2)
        overrides[key] = dict(
            overrides.get(key, {}),
            height_m=estimate,
            height_status="Estimated",
            height_method="90th percentile of classified building returns above interpolated LiDAR ground",
            url=source["url"],
        )
        reviewed[key] = dict(samples=len(values), height_m=estimate)
    report = dict(
        source=source,
        files=receipts,
        datum=spec["datum"],
        ground_points=len(ground),
        building_points=len(roofs),
        max_nearest_ground_m=round(float(gap.max()), 3),
        method="Inverse distance squared, up to four ground returns",
        estimates=reviewed,
        remaining_buildings=len(collection["features"]) - len(reviewed),
    )
    _write(ctx, config, out, grid, overrides, report)


def _write(ctx, config, out, grid, overrides, report):
    source = config["lidar"]["source"]
    columns, rows, reviewed = grid["columns"], grid["rows"], report["estimates"]
    result = {k: v for k, v in config.items() if not k.startswith("_") and k != "lidar"}
    for key, value in list(result.items()):
        if (
            key.endswith("_file") or key in {"live_transit_fleet", "inventory", "live_transit_inventory"}
        ) and isinstance(value, str):
            result[key] = str(ctx.reference(value).resolve())
    if feed := result.get("transit"):
        result["transit"] = dict(feed, file=str(ctx.reference(feed["file"]).resolve()))
    if rail := result.get("rail_service"):
        result["rail_service"] = dict(rail, **{k: str(ctx.reference(rail[k]).resolve())
                                                for k in ("file", "network_file") if rail.get(k)})
    result.update(
        terrain_file="terrain.json",
        building_overrides=overrides,
        sources=[*result.get("sources", []), source],
    )
    out.mkdir(parents=True)
    for name, value in [("terrain", grid), ("area", result), ("coverage", report)]:
        write_json(out / (name + ".json"), value, pretty=name != "terrain")
    print(f"{columns} × {rows} ground samples, {len(reviewed)} height estimates. Build {out / 'area.json'}")

def _projected(ctx, config, spec, out, spacing, radius):
    """Compile the same raster, detail patches and roof evidence used by a municipal adapter."""
    from tempfile import TemporaryDirectory
    from pathlib import Path
    from .lidar_surface import metric_frame, rasterize, sample_terrain

    project = metric_frame(spec["surface_crs"])
    source = spec["source"]
    files = [ctx.reference(name) for name in spec["files"]]
    if len({p.resolve() for p in files}) != len(files):
        raise ValueError("Duplicate LiDAR input")
    paths = {str(i): p for i, p in enumerate(files)}
    checksums = {i: digest(p) for i, p in paths.items()}
    with TemporaryDirectory() as temp:
        path = rasterize(config["bbox"], project, paths, checksums, Path(temp) / "surface.npz",
                         input_crs=spec.get("crs"))
        grid, metrics = sample_terrain(path, config["bbox"], project, source, spec["datum"],
                                       patch=config.get("terrain_detail_normal"), spacing=spacing, max_gap=radius)
        coverage = metrics["terrain"]
        collection, _ = build_osm_footprints(ctx, path, project=project, lidar_source=source)
    overrides = config.get("building_overrides", {}).copy()
    reviewed = {}
    for feature in collection["features"]:
        key, props = feature["id"], feature["properties"]
        if props["height_status"] != "Derived" or "height_m" in overrides.get(key, {}):
            continue
        overrides[key] = dict(overrides.get(key, {}), height_m=props["height_m"], height_status="Derived",
                              height_method=props["height_method"], url=source["url"])
        reviewed[key] = dict(height_m=props["height_m"])
    for key in ("detail_normal", "detail_height"):
        if key in grid:
            grid[key]["date"] = [source["date"]]
    report = dict(source=source, datum=spec["datum"], surface_crs=project.target_crs.to_string(),
                  files=[dict(file=p.name, sha256=checksums[i]) for i,p in paths.items()],
                  max_gap_m=radius, terrain=coverage, estimates=reviewed,
                  remaining_buildings=len(collection["features"])-len(reviewed))
    _write(ctx, config, out, grid, overrides, report)
