# SPDX-License-Identifier: GPL-3.0-or-later
"""Stream classified LAS/LAZ into a metric ground and roof grid and sample it in the city frame."""

from pathlib import Path
from collections import Counter
import base64
import json
import math
import os
from tempfile import NamedTemporaryFile

import laspy
import numpy as np
from pyproj import CRS, Transformer
from scipy.ndimage import map_coordinates
from scipy.spatial import cKDTree
from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR

GRID_METRES = 2.0
PADDING_METRES = 16.0


def metric_frame(code):
    crs = CRS.from_user_input(code)
    if not crs.is_projected or any(axis.unit_conversion_factor != 1 for axis in crs.axis_info[:2]):
        raise ValueError("The surface CRS must use projected metres")
    return Transformer.from_crs(4326, crs, always_xy=True)


def _projected_grid(bbox, project):
    west, south, east, north = bbox
    x, y = project.transform([west, west, east, east], [south, north, south, north])
    if not np.isfinite([x, y]).all() or math.prod(
        math.ceil((max(axis) - min(axis) + 2 * PADDING_METRES) / GRID_METRES) + 2 for axis in (x, y)
    ) > 4_000_000:
        raise ValueError("Use a smaller district or check the projected CRS")
    return tuple(
        np.arange(
            math.floor((min(axis) - PADDING_METRES) / GRID_METRES) * GRID_METRES,
            math.ceil((max(axis) + PADDING_METRES) / GRID_METRES) * GRID_METRES,
            GRID_METRES,
        )
        for axis in (x, y)
    )


def _read_tile(path, x_edges, y_edges, ground_sum, ground_count, roof_top, roof_count, target, input_crs):
    class_counts = Counter()
    with laspy.open(path) as reader:
        date = reader.header.creation_date
        crs = reader.header.parse_crs()
        declared = CRS.from_user_input(input_crs) if input_crs else None
        if declared and crs and not declared.equals(crs, ignore_axis_order=True):
            raise ValueError(f"{path.name} CRS conflicts with the declared CRS")
        if not (crs or declared):
            raise ValueError(f"Supply a horizontal CRS for {path.name}")
        convert = Transformer.from_crs(crs or declared, target, always_xy=True)
        for points in reader.chunk_iterator(600_000):
            x = np.asarray(points.x)
            y = np.asarray(points.y)
            if not (crs or declared).equals(target, ignore_axis_order=True):
                x, y = convert.transform(x, y, errcheck=True)
            col = np.floor((x - x_edges[0]) / GRID_METRES).astype(int)
            row = np.floor((y - y_edges[0]) / GRID_METRES).astype(int)
            inside = ((col >= 0) & (col < ground_count.shape[1])
                      & (row >= 0) & (row < ground_count.shape[0]))
            classes = np.asarray(points.classification)[inside]
            class_counts.update(dict(zip(*np.unique(classes, return_counts=True))))
            ground = classes == 2
            roof = classes == 6
            z = np.asarray(points.z)[inside]
            if not np.isfinite(z[ground | roof]).all():
                raise ValueError("Invalid classified elevation")
            col, row = col[inside], row[inside]
            np.add.at(ground_sum, (row[ground], col[ground]), z[ground])
            np.add.at(ground_count, (row[ground], col[ground]), 1)
            np.maximum.at(roof_top, (row[roof], col[roof]), z[roof])
            np.add.at(roof_count, (row[roof], col[roof]), 1)
    return class_counts, date.isoformat() if date else None, crs.name if crs else None


def _fill_ground(ground_sum, ground_count):
    measured = ground_count > 0
    if not np.any(measured):
        raise ValueError("No classified ground returns in lidar sample")
    ground = np.empty(ground_sum.shape, dtype=np.float32)
    ground[measured] = ground_sum[measured] / ground_count[measured]
    measured_cells = np.argwhere(measured)
    missing_cells = np.argwhere(~measured)
    tree = cKDTree(measured_cells)
    count = min(8, len(measured_cells))
    distance, index = tree.query(missing_cells, k=list(range(1, count + 1)))
    weights = 1.0 / np.maximum(distance, 1.0) ** 2
    ground[~measured] = np.sum(ground[measured][index] * weights, axis=1) / weights.sum(axis=1)
    gaps = np.zeros(ground.shape, dtype=np.float32)
    gaps[~measured] = distance[:, 0] * GRID_METRES
    return ground, gaps


def rasterize(bbox, project, paths, source_checksums, cache_file, *, input_crs=None, projection=None):
    """Use a fixed two-metre grid. Paths and checksums are keyed by tile ID."""
    tiles = list(paths)
    if not tiles or set(tiles) != set(source_checksums):
        raise ValueError("Expected a checksum for each LiDAR tile")
    x_edges, y_edges = _projected_grid(bbox, project)
    shape = len(y_edges), len(x_edges)
    ground_sum = np.zeros(shape, dtype=np.float64)
    ground_count = np.zeros(shape, dtype=np.int32)
    roof_top = np.full(shape, -np.inf, dtype=np.float32)
    roof_count = np.zeros(shape, dtype=np.int32)
    class_counts, dates, names = Counter(), set(), set()
    for path in paths.values():
        counts, date, name = _read_tile(path, x_edges, y_edges, ground_sum, ground_count, roof_top, roof_count, project.target_crs, input_crs)
        class_counts.update(counts)
        dates.add(date or "not recorded")
        names.add(name or "not embedded")
    ground, gaps = _fill_ground(ground_sum, ground_count)
    roof_top[roof_count == 0] = np.nan
    summary = json.dumps({
        "tiles": tiles,
        "projection": projection,
        "sourceChecksums": source_checksums,
        "headerDates": sorted(dates),
        "embeddedCrs": sorted(names),
        "classCounts": {str(k): int(v) for k, v in class_counts.items()},
    }, sort_keys=True)
    with NamedTemporaryFile(dir=Path(cache_file).parent, suffix=".npz", delete=False) as target:
        temp_path = target.name
    try:
        np.savez_compressed(
            temp_path,
            west_east=x_edges + GRID_METRES / 2,
            north_south=y_edges + GRID_METRES / 2,
            ground=ground, ground_count=ground_count, gaps=gaps,
            roof_top=roof_top, roof_count=roof_count, summary=summary,
        )
        os.replace(temp_path, cache_file)
    finally:
        if os.path.exists(temp_path):
            os.unlink(temp_path)
    return cache_file


def sample_terrain(path, bbox, project, source, datum, *, patch=None, caveats=(), spacing=10, max_gap=None):
    west, south, east, north = bbox
    west_m, east_m = project.transform([west, east], [(south + north) / 2] * 2)[0]
    south_m, north_m = project.transform([(west + east) / 2] * 2, [south, north])[1]
    if not math.isfinite(spacing) or spacing <= 0:
        raise ValueError("Expected positive terrain spacing")
    columns = math.ceil((east_m - west_m) / spacing) + 1
    rows = math.ceil((north_m - south_m) / spacing) + 1
    if min(columns, rows) < 2 or columns * rows > 4_000_000:
        raise ValueError("Check terrain spacing and grid orientation")
    longitude, latitude = np.meshgrid(np.linspace(west, east, columns), np.linspace(north, south, rows))
    x, y = project.transform(longitude, latitude)
    with np.load(path) as data:
        row = (y - data["north_south"][0]) / GRID_METRES
        column = (x - data["west_east"][0]) / GRID_METRES
        elevation = map_coordinates(data["ground"], [row, column], order=1, mode="nearest")
        gap = map_coordinates(data["gaps"], [row, column], order=1, mode="nearest")
        if max_gap is not None and np.max(gap) > max_gap:
            raise ValueError("Terrain samples exceed max_gap_m. Obtain adjacent tiles or document a fallback.")
        metadata = json.loads(data["summary"].item())
        normal = detail_normal(data, bbox, patch, metadata, project, source, max_gap=max_gap) if patch else None
        height = detail_height(data, patch, metadata, project, source) if patch else None
    metadata.pop("sourceChecksums")
    metadata.pop("projection", None)
    coverage = {
        "within10mOfGroundReturn": round(float(np.mean(gap <= 10)), 4),
        "maxDistanceToGroundReturnM": round(float(np.max(gap)), 1),
    }
    terrain = {
        "bbox": list(bbox),
        "columns": columns,
        "rows": rows,
        "elevations": np.round(elevation.astype(float), 2).ravel().tolist(),
        "source": source["name"],
        "datum": datum,
        "coverage": coverage,
    }
    if normal:
        terrain["detail_normal"] = normal
        terrain["detail_height"] = height
    return terrain, {
        "sources": [source],
        "terrain": {
            **metadata, **coverage,
            "minimumM": round(float(np.min(elevation)), 2),
            "maximumM": round(float(np.max(elevation)), 2),
            "interpolation": f"2 m mean of classified ground returns, inverse-distance gap fill, approximately {spacing:g} m output",
            "caveats": list(caveats),
        },
    }


def detail_height(data, patch, metadata, project, source):
    west, south, east, north = patch["bbox"]
    width, height = patch["width"], patch["height"]
    lon, lat = np.meshgrid(np.linspace(west, east, width), np.linspace(north, south, height))
    x, y = project.transform(lon, lat)
    ground = map_coordinates(data["ground"], [(y - data["north_south"][0]) / GRID_METRES,
                                               (x - data["west_east"][0]) / GRID_METRES], order=1, mode="nearest")
    origin = math.floor(float(ground.min()))
    cm = np.rint((ground - origin) * 100)
    if cm.max() > 32767:
        raise ValueError("Terrain detail height range exceeds int16 centimetres")
    return dict(bbox=list(patch["bbox"]), width=width, height=height, fade_m=patch["fade_m"],
                origin_m=origin, heights_i16le=base64.b64encode(cm.astype("<i2").tobytes()).decode("ascii"),
                source=source["name"], date=metadata["headerDates"], status="Derived")


def detail_normal(data, area_bbox, patch, metadata, project, source, *, max_gap=None):
    """Encode measured ground gradients, east and south components, for a bounded shader patch."""
    west, south, east, north = patch["bbox"]
    aw, ass, ae, an = area_bbox
    width, height = patch["width"], patch["height"]
    if not (aw <= west < east <= ae and ass <= south < north <= an):
        raise ValueError("Terrain normal patch must be inside its source area")
    if not (type(width) is int and type(height) is int and 2 <= width <= 256 and 2 <= height <= 256):
        raise ValueError("Terrain normal patch dimensions must be integers between 2 and 256")
    fade = patch["fade_m"]
    if type(fade) not in (int, float) or not math.isfinite(fade) or fade <= 0:
        raise ValueError("Terrain normal patch fade_m must be positive")
    lon, lat = np.meshgrid(np.linspace(west, east, width), np.linspace(north, south, height))
    x, y = project.transform(lon, lat)
    row = (y - data["north_south"][0]) / GRID_METRES
    col = (x - data["west_east"][0]) / GRID_METRES
    ground = map_coordinates(data["ground"], [row, col], order=1, mode="nearest").astype(float)
    gaps = map_coordinates(data["gaps"], [row, col], order=1, mode="nearest")
    if max_gap is not None and np.max(gaps) > max_gap:
        raise ValueError("Detail patch samples exceed max_gap_m")
    # Grid rows run north to south, matching world +Z. This derives gradients in the
    # city frame rather than treating latitude and longitude degrees as equal distances.
    dx = (east - west) * METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians((north + south) / 2)) / (width - 1)
    dz = (north - south) * METRES_PER_DEGREE_LAT / (height - 1)
    slope_z, slope_x = np.gradient(ground, dz, dx)
    scale = np.sqrt(1 + slope_x * slope_x + slope_z * slope_z)
    rg = np.stack((-slope_x / scale, -slope_z / scale), axis=-1)
    encoded = np.rint(np.clip(rg * 0.5 + 0.5, 0, 1) * 255).astype(np.uint8)
    return dict(bbox=list(patch["bbox"]), width=width, height=height, fade_m=fade,
                rg8=base64.b64encode(encoded.tobytes()).decode("ascii"),
                source=source["name"], date=metadata["headerDates"], status="Derived",
                method="Normals from bilinear samples of 2 m classified lidar ground grid; rows north to south",
                within10mOfGroundReturn=round(float(np.mean(gaps <= 10)), 4),
                maxDistanceToGroundReturnM=round(float(np.max(gaps)), 1),
                caveat="Ground-gap interpolation and source vertical datum are unverified.")


def roof_height(polygon, xs, ys, heights):
    """Use classified returns only with coverage of at least a third of the footprint."""
    from shapely import contains_xy

    west, south, east, north = polygon.bounds
    c0, c1 = np.searchsorted(xs, [west, east])
    r0, r1 = np.searchsorted(ys, [south, north])
    inside = contains_xy(polygon, xs[None, c0:c1], ys[r0:r1, None])
    cells = heights[r0:r1, c0:c1][inside]
    samples = cells[np.isfinite(cells) & (cells >= 1.0)]
    if samples.size >= max(6, polygon.area / (3 * GRID_METRES**2)):
        return round(float(np.percentile(samples, 90)), 1)
    return None


def cached_surface(context, project, tiles, reference, cache_file, *, input_crs=None, legacy=False):
    """Reuse a grid only for the same source receipts and metric configuration."""
    frame = project.target_crs.to_string()
    expected = [list(context.bbox), frame, str(input_crs), GRID_METRES, PADDING_METRES]
    paths = {}
    source_checksums = {}
    for tile in tiles:
        cache_key, url = reference(tile)
        path = context.fetch(cache_key, url)
        paths[tile] = path
        receipt = getattr(context, "records", {}).get(cache_key)
        if receipt:
            source_checksums[tile] = receipt["sha256"]
        else:
            status = path.stat()
            source_checksums[tile] = f"{status.st_size}-{status.st_mtime_ns}"
    if cache_file.exists():
        with np.load(cache_file) as cache:
            metadata = json.loads(str(cache["summary"]))
            if (metadata.get("sourceChecksums") == source_checksums
                    and metadata.get("projection", expected if legacy else None) == expected):
                return cache_file
    return rasterize(context.bbox, project, paths, source_checksums, cache_file,
                     input_crs=input_crs, projection=expected)
