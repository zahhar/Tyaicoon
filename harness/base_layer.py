# SPDX-License-Identifier: GPL-3.0-or-later
"""L0 base layer of a tiled scene (game/README.md, game/README.md).

One file for the whole camera area, loaded once by the game and drawn under and beyond the detailed tiles:

- a terrain grid (Mapzen Skadi elevations, shifted onto the tiles' vertical reference and replaced by the
  tiles' own lattice where they exist, so the two meet without a step),
- water (areas and river lines), forests, parks and grass, farmland and built-up land use as polygons,
- every road and railway line by class (drawn as ribbons of a width per class),
- district names with a label point.

Everything is read offline from the cache the harness already uses for the city (the inventory's OpenStreetMap
extract and district boundaries, and the Skadi tile of the terrain adapter). Geometry is in the city metric frame
of the bundle (x east, z south, metres from the manifest origin), quantised to whole metres and delta-encoded.

    ./city municipal base <area> [--bundle DIR] [--city CITY] [--offline]

writes base-<hash>.json into the area's tiled bundle and references it from the manifest as `base`.
"""

import gzip
import json
import math
import re
import statistics
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

import numpy as np

from .context import ROOT, BuildContext, area, write_json

VERSION = 1
GRID_STEP_M = 100.0  # divides the 500 m tile size: grid lines run along tile edges
MARGIN_M = 1500.0  # ground beyond the camera bounds, seen when the camera looks outward
BLEND_M = 300.0  # distance over which the tile lattice heights blend back into Skadi
UNDER_M = 0.6  # under a tile's ground the base keeps this far below the lowest nearby tile height
SIMPLIFY_M = {
    "water": 3.0,
    "green": 1.5,
    "surfaces": 1.0,
    "estimated_surfaces": 1.0,
    "landuse": 6.0,
    "road": 2.0,
    "rail": 2.0,
    "river": 3.0,
}
MIN_AREA_M2 = {"water": 150.0, "green": 50.0, "surfaces": 25.0, "estimated_surfaces": 25.0, "landuse": 2500.0}
OSM = "https://www.openstreetmap.org/copyright"

ROAD_CLASSES = {
    "motorway": "major",
    "motorway_link": "major",
    "trunk": "major",
    "trunk_link": "major",
    "primary": "primary",
    "primary_link": "primary",
    "secondary": "secondary",
    "secondary_link": "secondary",
    "tertiary": "tertiary",
    "tertiary_link": "tertiary",
    "residential": "local",
    "unclassified": "local",
    "living_street": "local",
    "road": "local",
    "service": "service",
    "track": "track",
    "pedestrian": "path",
    "footway": "path",
    "cycleway": "path",
    "path": "path",
    "steps": "path",
    "bridleway": "path",
}
# Ribbon width per class in metres (estimated: typical carriageway widths; the detailed tiles carry measured ones).
ROAD_WIDTH_M = {
    "major": 22,
    "primary": 16,
    "secondary": 13,
    "tertiary": 10,
    "local": 7,
    "service": 4.5,
    "track": 3.5,
    "path": 2.5,
    "rail": 4,
    "tram": 3,
}
RIVER_WIDTH_M = {"river": 30, "canal": 12, "stream": 4, "ditch": 2, "drain": 2}
AREA_SURFACES = {
    "asphalt": "asphalt",
    "concrete": "concrete",
    "concrete:plates": "paving",
    "paving_stones": "paving",
    "paved": "paving",
    "sett": "setts",
    "cobblestone": "setts",
    "gravel": "gravel",
    "fine_gravel": "gravel",
    "compacted": "gravel",
    "pebblestone": "gravel",
    "earth": "earth",
    "dirt": "earth",
    "ground": "earth",
    "sand": "sand",
    "artificial_turf": "turf",
    "rubber": "rubber",
    "tartan": "rubber",
}


def area_class(tags):
    """(layer, class) of an OSM area, or None."""
    natural, landuse, leisure, cover = (
        tags.get("natural"),
        tags.get("landuse"),
        tags.get("leisure"),
        tags.get("landcover"),
    )
    if (
        natural == "water"
        or tags.get("waterway") == "riverbank"
        or landuse in {"reservoir", "basin"}
        or "water" in tags
    ):
        return "water", "water"
    if (
        tags.get("building", "no") != "no"
        or tags.get("building:part", "no") != "no"
        or tags.get("location") in {"roof", "rooftop", "underground", "overground"}
        or tags.get("parking") in {"underground", "rooftop", "multi-storey"}
        or any(tags.get(k, "no") != "no" for k in ("bridge", "indoor", "tunnel"))
        or tags.get("layer", "0") != "0"
        or tags.get("area") == "no"
    ):
        return None
    is_linear_road = tags.get("highway") and tags.get("area") != "yes" and not tags.get("area:highway")
    if not is_linear_road and tags.get("surface") in AREA_SURFACES:
        return "surfaces", AREA_SURFACES[tags.get("surface")]
    if not is_linear_road and tags.get("surface") == "grass":
        return "green", "grass"
    if cover in {"grass", "lawn", "grassland", "meadow"}:
        return "green", "grass"
    if cover in {"trees", "wood", "forest"}:
        return "green", "forest"
    if cover in {"scrub", "heath"}:
        return "green", "scrub"
    if landuse == "forest" or natural == "wood":
        return "green", "forest"
    if natural in {"scrub", "heath"}:
        return "green", "scrub"
    if landuse in {"grass", "meadow"} or natural == "grassland":
        return "green", "grass"
    if tags.get("amenity") == "parking":
        return "estimated_surfaces", "parking"
    if leisure == "pitch":
        return "estimated_surfaces", "pitch"
    if leisure in {"park", "garden", "golf_course"} or landuse in {"recreation_ground", "village_green"}:
        return "green", "park"
    if landuse == "cemetery":
        return "green", "cemetery"
    if landuse == "vineyard":
        return "green", "grass"
    if landuse in {"farmland", "orchard", "allotments", "plant_nursery", "farmyard"}:
        return "landuse", "farm"
    if landuse in {"residential"}:
        return "landuse", "residential"
    if landuse in {"industrial", "railway", "construction", "landfill", "quarry", "brownfield", "garages"}:
        return "landuse", "industrial"
    if landuse in {"commercial", "retail"}:
        return "landuse", "commercial"
    return None


def ordered_polygons(polygons, layer):
    """Paint large context areas first, retaining smaller mapped areas on top.

    Base layers paint land use, then green, then water; within each layer a
    large park must not hide a smaller wooded or grassy area by class name.
    """
    rows = [(cls, polygon) for (lay, cls), parts in polygons.items() if lay == layer for polygon in parts]

    def key(row):
        cls, polygon = row
        # A park or cemetery is a land use, not proof that its entire area is
        # grass. Explicit woodland/grass/scrub must remain visible over it.
        evidence = 0 if layer == "green" and cls in {"park", "cemetery"} else 1
        return evidence, -polygon.area, cls, polygon.bounds

    return sorted(rows, key=key)


def line_class(tags):
    highway = tags.get("highway")
    if highway in ROAD_CLASSES and tags.get("area") != "yes":
        if tags.get("tunnel") in {"yes", "building_passage"} and ROAD_CLASSES[highway] != "major":
            return None
        return "road", ROAD_CLASSES[highway]
    railway = tags.get("railway")
    if railway in {"rail", "light_rail", "narrow_gauge"} and not tags.get("service") in {
        "yard",
        "siding",
        "spur",
    }:
        return "rail", "rail"
    if railway == "tram":
        return "rail", "tram"
    waterway = tags.get("waterway")
    if waterway in RIVER_WIDTH_M and tags.get("tunnel") != "culvert":
        return "river", waterway
    return None


def encode_line(coords, x0, z0):
    """[[x, z], ...] metric -> flat delta-encoded whole metres relative to (x0, z0)."""
    out, px, pz = [], 0, 0
    for x, z in coords:
        qx, qz = round(x - x0), round(z - z0)
        if out and qx == px and qz == pz:
            continue
        out += [qx - px, qz - pz]
        px, pz = qx, qz
    return out if len(out) >= 4 else None


def decode_line(flat, x0=0, z0=0):
    coords, x, z = [], 0, 0
    for i in range(0, len(flat), 2):
        x += flat[i]
        z += flat[i + 1]
        coords.append((x + x0, z + z0))
    return coords


def skadi_grid(context, bbox, xs, zs, frame):
    """Skadi elevations (metres) at the metric grid nodes; nodes outside the cached tiles take the nearest
    valid sample. Returns (grid, metrics)."""
    from scipy.ndimage import map_coordinates

    from .geography_skadi import SOURCE

    lon = np.empty((len(zs), len(xs)))
    lat = np.empty_like(lon)
    for j, z in enumerate(zs):
        for i, x in enumerate(xs):
            lon[j, i], lat[j, i] = frame.unproject(x, z)
    grid = np.full(lon.shape, np.nan)
    tiles = []
    for y in range(math.floor(lat.min()), math.floor(lat.max()) + 1):
        for x in range(math.floor(lon.min()), math.floor(lon.max()) + 1):
            name = f"{'N' if y >= 0 else 'S'}{abs(y):02d}{'E' if x >= 0 else 'W'}{abs(x):03d}"
            url = f"https://s3.amazonaws.com/elevation-tiles-prod/skadi/{name[:3]}/{name}.hgt.gz"
            try:
                path = context.fetch(f"skadi/{name}.hgt.gz", url)
            except (OSError, ValueError) as error:
                tiles.append(dict(id=name, missing=str(error)))
                continue
            with gzip.open(path, "rb") as stream:
                raw = np.frombuffer(stream.read(), dtype=">i2")
            size = math.isqrt(raw.size)
            raster = raw.reshape(size, size).astype(float)
            raster[raster == -32768] = np.nan
            inside = (lon >= x) & (lon <= x + 1) & (lat >= y) & (lat <= y + 1)
            u = (lon[inside] - x) * (size - 1)
            v = (y + 1 - lat[inside]) * (size - 1)
            grid[inside] = map_coordinates(raster, [v, u], order=1, mode="nearest")
            tiles.append(dict(id=name, samples_per_degree=size - 1))
    missing = ~np.isfinite(grid)
    extrapolated = int(missing.sum())
    if extrapolated:
        if missing.all():
            raise ValueError(
                "No Skadi elevation tile covers the base layer area (cache it with a normal build)."
            )
        from scipy.ndimage import distance_transform_edt

        index = distance_transform_edt(missing, return_distances=False, return_indices=True)
        grid = grid[tuple(index)]
    return grid, dict(source=SOURCE, tiles=tiles, extrapolated_nodes=extrapolated)


def tile_grids(bundle, manifest, frame):
    """Terrain grid of every tile ({key, rect, square, ground, columns, rows, values}), metric rectangles. `ground`
    is the part of the tile square the tile's own ground covers (its terrain extent within the square)."""
    grids = []
    for entry in manifest["tiles"]:
        terrain = json.loads((bundle / entry["file"]).read_text()).get("terrain")
        square = frame.square(entry["column"], entry["row"])
        if (
            not terrain
            or not terrain.get("bbox")
            or terrain.get("columns", 0) < 2
            or terrain.get("rows", 0) < 2
        ):
            continue
        rect = frame.metric(terrain["bbox"])
        values = np.array([np.nan if v is None else v for v in terrain["elevations"]], dtype=float)
        ground = [
            max(rect[0], square[0]),
            max(rect[1], square[1]),
            min(rect[2], square[2]),
            min(rect[3], square[3]),
        ]
        if ground[0] >= ground[2] or ground[1] >= ground[3]:
            continue
        grids.append(
            dict(
                key=f"{entry['column']},{entry['row']}",
                rect=rect,
                square=square,
                ground=ground,
                columns=terrain["columns"],
                rows=terrain["rows"],
                values=values.reshape(terrain["rows"], terrain["columns"]),
            )
        )
    return grids


def sample_grids(grids, x, z):
    for grid in grids:
        x0, z0, x1, z1 = grid["rect"]
        if not (x0 <= x <= x1 and z0 <= z <= z1):
            continue
        u = (x - x0) / (x1 - x0) * (grid["columns"] - 1)
        v = (z - z0) / (z1 - z0) * (grid["rows"] - 1)
        i, j = min(int(u), grid["columns"] - 2), min(int(v), grid["rows"] - 2)
        fu, fv = u - i, v - j
        a = grid["values"]
        # Match the terrain mesh diagonal (top-right to bottom-left), rather
        # than a curved bilinear surface between the same four vertices.
        if fu + fv <= 1:
            value = a[j, i] + (a[j, i + 1] - a[j, i]) * fu + (a[j + 1, i] - a[j, i]) * fv
        else:
            value = (
                a[j + 1, i + 1]
                + (a[j + 1, i] - a[j + 1, i + 1]) * (1 - fu)
                + (a[j, i + 1] - a[j + 1, i + 1]) * (1 - fv)
            )
        if np.isfinite(value):
            return float(value)
    return None


def conform(grid, xs, zs, grids, coverage_rects=None):
    """Shift Skadi onto the tiles' vertical reference, take the tiles' own heights where they have ground and
    blend the correction back to zero over BLEND_M around them. Returns (grid, metrics)."""
    if not grids:
        return grid, dict(tile_grids=0, offset_m=0.0, replaced_nodes=0, blended_nodes=0)
    tile_heights, under, pairs = {}, {}, []
    half = (xs[1] - xs[0]) / 2 if len(xs) > 1 else 50.0
    for j, z in enumerate(zs):
        for i, x in enumerate(xs):
            value = sample_grids(grids, x, z)
            if value is not None:
                tile_heights[(i, j)] = value
                pairs.append(value - grid[j, i])
                # The lowest tile ground within half a grid step: the base mesh between nodes stays under it, so
                # where the base shows beneath a tile edge (the game draws it there) it never pokes through.
                around = [
                    sample_grids(grids, x + a * half, z + b * half) for a in (-1, 0, 1) for b in (-1, 0, 1)
                ]
                under[(i, j)] = min(v for v in around if v is not None) - UNDER_M
    offset = statistics.median(pairs) if pairs else 0.0
    spread = statistics.median(abs(p - offset) for p in pairs) if pairs else 0.0
    grid = grid + offset
    rects = np.array([g["ground"] for g in grids], dtype=float)
    out = grid.copy()
    coverage_band = None
    if coverage_rects:
        from shapely import distance, points, union_all
        from shapely.geometry import box

        footprint = union_all([box(*r) for r in coverage_rects])
        xx, zz = np.meshgrid(xs, zs)
        coverage_band = distance(points(xx, zz), footprint.boundary) <= (xs[1] - xs[0]) * 1.5
    replaced = blended = edge_nodes = coverage_nodes = 0
    for j, z in enumerate(zs):
        for i, x in enumerate(xs):
            value = under.get((i, j))
            if value is not None:
                # The viewer masks detail at the actual source coverage boundary, which can run
                # through a tile square. Follow the city lattice in a narrow band around that
                # boundary and at exposed tile edges; keep other interior nodes below it.
                def covered(px, pz):
                    return bool(
                        np.any(
                            (rects[:, 0] < px) & (px < rects[:, 2]) & (rects[:, 1] < pz) & (pz < rects[:, 3])
                        )
                    )

                epsilon = 0.01
                quadrants = [
                    covered(x + dx, z + dz) for dx in (-epsilon, epsilon) for dz in (-epsilon, epsilon)
                ]
                exposed = any(quadrants) and not all(quadrants)
                coverage_edge = bool(coverage_band[j, i]) if coverage_band is not None else False
                out[j, i] = tile_heights[(i, j)] if exposed or coverage_edge else value
                edge_nodes += int(exposed)
                coverage_nodes += int(coverage_edge)
                replaced += 1
                continue
            dx = np.maximum(np.maximum(rects[:, 0] - x, 0), x - rects[:, 2])
            dz = np.maximum(np.maximum(rects[:, 1] - z, 0), z - rects[:, 3])
            distance = float(np.min(np.hypot(dx, dz)))
            if distance > BLEND_M:
                continue
            reach = math.ceil(BLEND_M / (xs[1] - xs[0]))
            near = [
                tile_heights[(i + a, j + b)] - grid[j + b, i + a]
                for a in range(-reach, reach + 1)
                for b in range(-reach, reach + 1)
                if (i + a, j + b) in tile_heights
            ]
            if not near:
                continue
            out[j, i] = grid[j, i] + statistics.median(near) * max(0.0, 1 - distance / BLEND_M)
            blended += 1
    return out, dict(
        tile_grids=len(grids),
        offset_m=round(offset, 2),
        median_abs_difference_m=round(spread, 2),
        replaced_nodes=replaced,
        blended_nodes=blended,
        edge_matched_nodes=edge_nodes,
        coverage_boundary_nodes=coverage_nodes,
        rule=f"Skadi shifted by the median tile-minus-Skadi difference ({len(pairs)} nodes); "
        f"nodes near the detailed coverage boundary and on exposed tile edges match tile heights; other tile nodes take the lowest height "
        f"within half a step minus {UNDER_M:g} m; nodes within {BLEND_M:g} m of a tile blend the "
        f"nearby correction to zero",
    )


def clear_water(heights, xs, zs, hydrography, frame):
    """Keep the base terrain under modeled river surfaces along its tile overlap."""
    from shapely import transform
    from shapely.geometry import box, shape

    lowered = set()
    for surface in hydrography.get("features", []):
        props = surface["properties"]
        if props.get("role") != "surface" or not props.get("sourceHydroIds") or props.get("underground"):
            continue
        level = props["level"]
        ox, oz = frame.project(*level["origin"])
        water = transform(shape(surface["geometry"]), frame.project, interleaved=False)
        min_x, min_z, max_x, max_z = water.bounds
        i0, i1 = max(0, xs.searchsorted(min_x, side="right") - 1), min(len(xs) - 1, xs.searchsorted(max_x))
        j0, j1 = max(0, zs.searchsorted(min_z, side="right") - 1), min(len(zs) - 1, zs.searchsorted(max_z))
        for j in range(j0, j1):
            for i in range(i0, i1):
                cell = box(xs[i], zs[j], xs[i + 1], zs[j + 1])
                if water.intersection(cell).area <= 0:
                    continue
                # All four corners stay under the same affine water plane so neither triangle can cross it.
                for v, u in ((j, i), (j, i + 1), (j + 1, i), (j + 1, i + 1)):
                    cap = (
                        level["elevation"]
                        + (xs[u] - ox) * level["east"]
                        - (zs[v] - oz) * level["north"]
                        - UNDER_M
                    )
                    if heights[v, u] > cap:
                        heights[v, u] = cap
                        lowered.add((v, u))
    return len(lowered)


def backdrop_height(tags):
    for key, scale in (("height", 1), ("building:levels", 3)):
        try:
            height = float(tags.get(key, "").removesuffix(" m")) * scale
        except ValueError:
            continue
        if 2 <= height <= 180:
            return round(height, 1)
    return 3 if tags.get("building") in {"garage", "garages", "shed", "roof"} else 9


def scan_osm(path, rect, frame, backdrop_bbox=None):
    """One pass over the OpenStreetMap extract for areas and lines inside the metric rectangle."""
    import osmium
    from shapely import from_wkb, make_valid
    from shapely.geometry import LineString, box
    from shapely.ops import transform

    x0, z0, x1, z1 = rect
    w, n = frame.unproject(x0, z0)
    e, s = frame.unproject(x1, z1)
    geo_box = box(w, s, e, n)
    metric_box = box(x0, z0, x1, z1)
    backdrop_box = box(*backdrop_bbox) if backdrop_bbox else None
    backdrop = []
    project = lambda x, y, z=None: frame.project(x, y)
    factory = osmium.geom.WKBFactory()
    keys = (
        "highway",
        "railway",
        "waterway",
        "natural",
        "landuse",
        "landcover",
        "leisure",
        "water",
        "surface",
        "amenity",
    )
    if backdrop_box is not None:
        keys += ("building",)
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations("flex_mem")
        .with_areas(osmium.filter.KeyFilter(*keys))
        .with_filter(osmium.filter.KeyFilter(*keys))
    )
    polygons = defaultdict(list)
    lines = defaultdict(list)
    counts = Counter()
    newest = None
    for obj in processor:
        tags = obj.tags
        if obj.is_area():
            kind = area_class(tags)
            is_building = backdrop_box is not None and tags.get("building") not in {
                None,
                "no",
                "construction",
                "ruins",
            }
            if not kind and not is_building:
                continue
            try:
                geometry = from_wkb(factory.create_multipolygon(obj))
            except RuntimeError:
                counts["invalid_area"] += 1
                continue
            if not geometry.intersects(geo_box):
                continue
            if is_building and geometry.intersects(backdrop_box):
                shape = transform(project, make_valid(geometry)).simplify(0.65)
                for part in getattr(shape, "geoms", [shape]):
                    if part.geom_type != "Polygon" or part.area < 24:
                        continue
                    rings = [
                        encode_line(list(ring.coords), x0, z0) for ring in (part.exterior, *part.interiors)
                    ]
                    if rings[0] and len(rings[0]) >= 8:
                        backdrop.append(
                            [backdrop_height(tags), [ring for ring in rings if ring and len(ring) >= 8]]
                        )
                newest = max(newest or obj.timestamp, obj.timestamp)
            if not kind:
                continue
            geometry = transform(project, make_valid(geometry)).intersection(metric_box)
            layer, cls = kind
            geometry = geometry.simplify(SIMPLIFY_M[layer])
            for part in getattr(geometry, "geoms", [geometry]):
                if part.geom_type != "Polygon" or part.area < MIN_AREA_M2[layer]:
                    continue
                polygons[(layer, cls)].append(part)
                counts[f"{layer}:{cls}"] += 1
            newest = max(newest or obj.timestamp, obj.timestamp)
        elif obj.is_way():
            kind = line_class(tags)
            if not kind:
                continue
            coords = [(v.lon, v.lat) for v in obj.nodes if v.location.valid()]
            if len(coords) < 2:
                continue
            geometry = LineString(coords)
            if not geometry.intersects(geo_box):
                continue
            geometry = transform(project, geometry).intersection(metric_box)
            layer, cls = kind
            geometry = geometry.simplify(SIMPLIFY_M[layer])
            for part in getattr(geometry, "geoms", [geometry]):
                if part.geom_type == "LineString" and part.length > 0:
                    lines[(layer, cls)].append(part)
                    counts[f"{layer}:{cls}"] += 1
            newest = max(newest or obj.timestamp, obj.timestamp)
    return polygons, lines, counts, newest, backdrop


def districts_in(path, rect, frame, name_keys=("SENIUNIJA", "name", "NAME")):
    from shapely.geometry import box, shape
    from shapely.ops import transform

    metric_box = box(*rect)
    out = []
    for feature in json.loads(Path(path).read_text())["features"]:
        props = feature["properties"]
        name = next((props[k] for k in name_keys if props.get(k)), None)
        polygon = transform(lambda x, y, z=None: frame.project(x, y), shape(feature["geometry"]).buffer(0))
        if not name or not polygon.intersects(metric_box):
            continue
        point = polygon.intersection(metric_box).representative_point()
        out.append(dict(name=name, x=round(point.x), z=round(point.y), area_km2=round(polygon.area / 1e6, 2)))
    return sorted(out, key=lambda d: d["name"])


def resolve_bundle(name, bundle=None):
    path = Path(bundle) if bundle else ROOT / "generated" / f"{re.sub(r'-tiles$', '', name)}-tiles"
    if not (path / "scene.json").is_file():
        raise ValueError(
            f"No tiled scene in {path}. Build it with ./city build {name} --tiles or ./city municipal export-tiles."
        )
    return path


def distinct_backdrop(records, origin, frame, education, fuel):
    from shapely import STRtree, make_valid
    from shapely.geometry import Point, Polygon, shape
    from shapely.ops import transform

    project = lambda x, y, z=None: frame.project(x, y)
    rendered = [transform(project, shape(feature["geometry"])) for feature in education]
    # The simplified fuel models own their canopy and apron around the mapped station origin.
    rendered.extend(Point(frame.project(*site["origin"])).buffer(18) for site in fuel)
    index = STRtree(rendered)
    output = []
    for record in records:
        polygon = make_valid(Polygon(decode_line(record[1][0], *origin)))
        if polygon.area and not any(
            polygon.intersection(rendered[i]).area > polygon.area / 2 for i in index.query(polygon)
        ):
            output.append(record)
    return output


def build_base(args):
    from .scene_tiles import Frame, layer_index
    from .street_atlas import store

    config = area(args.area)
    city = area(args.city)
    bundle = resolve_bundle(config["id"], args.bundle)
    manifest = json.loads((bundle / "scene.json").read_text())
    if manifest.get("version") != 3:
        raise ValueError("The base layer belongs to a version 3 tiled scene.")
    context = BuildContext(city, args.cache, args.offline)
    inventory = json.loads(context.reference(city["inventory"]).read_text())
    sources = inventory["sources"]
    osm_path = context.fetch(sources["osm"]["key"], sources["osm"]["url"])
    districts_path = context.fetch(sources["districts"]["key"], sources["districts"]["url"])
    frame = Frame(manifest["origin"], manifest.get("tile_size_m", 500))
    bounds = (manifest.get("experience") or {}).get("bounds", {}).get("bbox") or manifest["bbox"]
    bx0, bz0, bx1, bz1 = frame.metric(bounds)
    step = GRID_STEP_M
    # The grid is aligned with the tile grid so its lines run along tile edges.
    x0 = math.floor((bx0 - MARGIN_M) / step) * step
    z0 = math.floor((bz0 - MARGIN_M) / step) * step
    x1 = math.ceil((bx1 + MARGIN_M) / step) * step
    z1 = math.ceil((bz1 + MARGIN_M) / step) * step
    rect = (x0, z0, x1, z1)
    xs = np.arange(x0, x1 + step / 2, step)
    zs = np.arange(z0, z1 + step / 2, step)
    print(
        f"Base layer for {config['title']}: {(x1 - x0) / 1000:.1f} × {(z1 - z0) / 1000:.1f} km, "
        f"grid {len(xs)} × {len(zs)} at {step:g} m",
        flush=True,
    )

    raw, skadi = skadi_grid(context, bounds, xs, zs, frame)
    grids = tile_grids(bundle, manifest, frame)
    size = manifest.get("tile_size_m", 500)
    coverage_rects = [
        frame.metric(item["bbox"]) for item in (manifest.get("terrain") or {}).get("lattices", [])
    ]
    heights, conformity = conform(raw, xs, zs, grids, coverage_rects)
    if water_nodes := clear_water(heights, xs, zs, manifest.get("hydrography", {}), frame):
        conformity["modeled_water_clearance_nodes"] = water_nodes
    datum = (manifest.get("terrain") or {}).get("datum_m") or 0.0
    relative = np.round((heights - datum) * 10).astype(int)  # decimetres above the scene datum

    print("Reading water, green areas, land use, roads and rails", flush=True)
    backdrop_bbox = config.get("base_building_bbox")
    polygons, lines, counts, newest, backdrop = scan_osm(osm_path, rect, frame, backdrop_bbox)
    districts = districts_in(districts_path, rect, frame)

    def pack_polygons(layer):
        out = []
        for cls, polygon in ordered_polygons(polygons, layer):
            rings = [encode_line(list(polygon.exterior.coords), x0, z0)]
            rings += [encode_line(list(r.coords), x0, z0) for r in polygon.interiors]
            rings = [r for r in rings if r]
            if rings:
                out.append([cls, rings])
        return out

    def pack_lines(layer):
        out = defaultdict(list)
        for (lay, cls), parts in sorted(lines.items()):
            if lay != layer:
                continue
            for line in parts:
                flat = encode_line(list(line.coords), x0, z0)
                if flat:
                    out[cls].append(flat)
        return dict(out)

    roads, rails, rivers = pack_lines("road"), pack_lines("rail"), pack_lines("river")
    length_km = lambda layer: {
        cls: round(sum(l.length for l in parts) / 1000, 1)
        for (lay, cls), parts in sorted(lines.items())
        if lay == layer
    }
    area_km2 = lambda layer: {
        cls: round(sum(p.area for p in parts) / 1e6, 2)
        for (lay, cls), parts in sorted(polygons.items())
        if lay == layer
    }
    import osmium

    with osmium.io.Reader(str(osm_path)) as reader:
        snapshot = reader.header().get("osmosis_replication_timestamp")
    tiles_area = len(manifest["tiles"]) * size * size / 1e6
    value = dict(
        version=VERSION,
        kind="city-base",
        title=config["title"],
        origin=manifest["origin"],
        rect=[x0, z0, x1, z1],
        terrain=dict(
            step_m=step,
            columns=len(xs),
            rows=len(zs),
            datum_m=datum,
            unit="decimetre above datum",
            heights=delta_rows(relative),
        ),
        water=pack_polygons("water"),
        rivers=rivers,
        green=pack_polygons("green"),
        estimated_surfaces=pack_polygons("estimated_surfaces"),
        surfaces=pack_polygons("surfaces"),
        landuse=pack_polygons("landuse"),
        roads=roads,
        rails=rails,
        road_width_m=ROAD_WIDTH_M,
        river_width_m=RIVER_WIDTH_M,
        districts=districts,
        # Where each tile's own ground lies (metric rectangle): the game hides the base there once the tile is drawn.
        tile_ground={g["key"]: [round(v, 1) for v in g["ground"]] for g in grids},
        coverage=dict(
            area_km2=round((x1 - x0) * (z1 - z0) / 1e6, 1),
            detailed_tiles_km2=round(tiles_area, 1),
            road_km=length_km("road"),
            rail_km=length_km("rail"),
            river_km=length_km("river"),
            water_km2=area_km2("water"),
            green_km2=area_km2("green"),
            surfaces_km2=area_km2("surfaces"),
            estimated_surfaces_km2=area_km2("estimated_surfaces"),
            landuse_km2=area_km2("landuse"),
            features=dict(sorted(counts.items())),
            districts=len(districts),
            terrain=dict(skadi, **conformity, nodes=int(relative.size)),
        ),
        attributes=dict(
            observed="water, green, land use, tagged surface, road and rail geometry and classes (OpenStreetMap); district "
            "boundaries and names (municipal open data)",
            derived="terrain heights (Skadi, shifted onto the tile lattice and replaced by it near tiles); "
            "district label points",
            estimated="ribbon widths per road and river class (road_width_m, river_width_m); untagged parking and pitch surface colours",
            synthetic="colours of the painted base",
        ),
        sources=[
            dict(
                name="OpenStreetMap contributors",
                url=OSM,
                snapshot=snapshot,
                newest_object=newest.isoformat() if newest else None,
                terms=sources["osm"].get("terms"),
            ),
            dict(
                name=skadi["source"]["name"],
                url=skadi["source"]["url"],
                license=skadi["source"]["license"],
                tiles=[t["id"] for t in skadi["tiles"]],
            ),
            dict(
                name="Municipal district boundaries",
                url=sources["districts"]["url"],
                terms=sources["districts"].get("terms"),
            ),
        ],
        receipts={k: context.records[k] for k in sorted(context.records)},
        built=dict(
            command=f"./city municipal base {args.area}",
            date=datetime.now(timezone.utc).date().isoformat(),
            crs="city metric frame: x east, z south, metres from origin (equirectangular, as the tiles)",
        ),
    )
    education_views = []
    if education_file := city.get("education_file"):
        from .education import OSM as education_osm_url
        from .education import EducationCatalog

        catalog = EducationCatalog(context.reference(education_file))
        value["education_buildings"] = catalog.base(manifest)
        value["coverage"]["education_buildings"] = len(value["education_buildings"])
        value["education_inventory"] = dict(sha256=catalog.checksum, osm_snapshot=catalog.snapshot)
        examples = {education_osm_url + e["osm"]: e for e in catalog.profile.get("base_examples", [])}
        for feature in value["education_buildings"]:
            props = feature["properties"]
            if example := examples.get(props["education"]["footprint"]):
                lon, lat = feature["origin"]
                education_views.append(
                    dict(
                        id="education-" + example["osm"].replace("/", "-"),
                        name=props["name"] or props["education"]["kind"],
                        lon=lon,
                        lat=lat,
                        base=True,
                        camera=dict(
                            offset=example["offset"], target_height_m=round(props["height_m"] * 0.48, 1)
                        ),
                    )
                )
    if profile_file := city.get("fuel_stations_file"):
        from .fuel_stations import forecourt, inside, load_catalog

        profile, inventory = load_catalog(context.reference(profile_file))
        # Detailed tiles own all objects within their source districts, including unresolved hosts.
        detailed = [d["bbox"] for d in manifest.get("details", [])] or [manifest["bbox"]]
        value["fuel_stations"] = [
            forecourt(row, profile, inventory["osm_snapshot"], apron=True)
            for row in inventory["stations"]
            if inside(manifest["bbox"], row) and not any(inside(bbox, row) for bbox in detailed)
        ]
        value["coverage"]["fuel_stations"] = len(value["fuel_stations"])
    if backdrop:
        backdrop = distinct_backdrop(
            backdrop, (x0, z0), frame, value.get("education_buildings", []), value.get("fuel_stations", [])
        )
        value["backdrop_buildings"] = backdrop
        value["coverage"]["backdrop_buildings"] = len(backdrop)
        value["coverage"]["backdrop_building_bbox"] = backdrop_bbox
        value["attributes"]["observed"] += "; background building outlines (OpenStreetMap)"
        value["attributes"]["estimated"] += (
            "; background building heights use mapped height or levels where available, and 3 m or 9 m defaults"
        )
    if imagery_config := city.get("ground_imagery"):
        from .ground_imagery import build_ground_imagery

        print("Acquiring georegistered ground imagery", flush=True)
        value["ground_imagery"] = build_ground_imagery(context, bundle, rect, frame, imagery_config)
        value["sources"].append(
            dict(
                name=imagery_config["source_name"],
                url=imagery_config["source_url"],
                license=imagery_config["license"],
                attribution=imagery_config["map_credit"],
                license_url=imagery_config["license_url"],
                license_evidence=imagery_config["license_evidence"],
            )
        )
        value["receipts"] = {key: context.records[key] for key in sorted(context.records)}
    # The build date is provenance, not content: keep it out of the hashed file so a cached rebuild is identical.
    built = value.pop("built")
    stored = store(bundle, "base", value)
    data = (bundle / stored["file"]).read_bytes()
    manifest["base"] = dict(
        version=VERSION,
        file=stored["file"],
        sha256=stored["sha256"],
        bytes=len(data),
        gzip_bytes=len(gzip.compress(data, 9)),
        rect=[x0, z0, x1, z1],
        built=built,
        counts=dict(
            water=len(value["water"]),
            green=len(value["green"]),
            surfaces=len(value["surfaces"]),
            estimated_surfaces=len(value["estimated_surfaces"]),
            landuse=len(value["landuse"]),
            roads=sum(len(v) for v in roads.values()),
            rails=sum(len(v) for v in rails.values()),
            rivers=sum(len(v) for v in rivers.values()),
            districts=len(districts),
        ),
    )
    if value.get("ground_imagery"):
        manifest["base"]["ground_imagery"] = value["ground_imagery"]
    if education_views:
        manifest["base"]["education_views"] = education_views
    manifest["layers"] = layer_index(manifest)
    write_json(bundle / "scene.json", manifest)
    for path in bundle.glob("base-*.json"):
        if path.name != stored["file"]:
            path.unlink()
    report = dict(bundle=str(bundle), **manifest["base"], coverage=value["coverage"])
    print(json.dumps(report, indent=2, ensure_ascii=False), flush=True)
    return report


def delta_rows(values):
    """Row-major integers, each row delta-encoded from its first value (smaller after gzip)."""
    out = []
    for row in values.tolist():
        previous = 0
        for v in row:
            out.append(v - previous)
            previous = v
    return out


def undelta_rows(flat, columns):
    out = []
    for start in range(0, len(flat), columns):
        previous = 0
        for v in flat[start : start + columns]:
            previous += v
            out.append(previous)
    return out
