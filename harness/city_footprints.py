# SPDX-License-Identifier: GPL-3.0-or-later
"""City-wide building table for the massing level (docs/MUNICIPAL.md, 11.3).

One record per standing building in the municipality, in the city metric frame (x east, z south, metres):
OpenStreetMap outlines from the cached national extract, heights from the mapped `height` tag, then agreeing
register storeys, then mapped `building:levels`, then the footprint-area rule the detailed builds already use.
Buildings that a detailed district scene owns take that scene's decisions instead (height, roof, fabric, finish),
so a building keeps them at every level.
"""

from . import city_defaults as defaults
import json
import re
from collections import Counter, defaultdict
from pathlib import Path
from statistics import median
from zipfile import ZipFile

from .atlas_io import read_detail
from .building_activity import standing_building
from .buildings import _estimated_height
from .buildings_osm import _height

STOREY_M = 3.2  # as harness/buildings.py and osm_footprints.py
SIMPLIFY_M = 0.3  # source outline cleaning only; the massing levels simplify further
MIN_AREA_M2 = 6
NEAR_M = 5.0  # register points outside every outline join the nearest outline within this distance
OSM_URL = "https://www.openstreetmap.org/"
REGISTER_STATUS = defaults.REGISTER_NAME

# Height provenance classes reported per district (reviewer condition: observed / storeys / defaulted).
CLASS_OF_METHOD = {
    "tag": "mapped height",
    "register": "storeys",
    "levels": "storeys",
    "area": "default",
    "detail": "detail scene",
}


def scan_osm(path, boundary, frame, blocks=None, canopy=None):
    """One pass over the OSM extract: standing building outlines inside the municipality (metric polygon, tags, OSM
    id), and optionally the lines that bound street cells and the woods and trees for canopy masses."""
    import osmium
    from shapely import from_wkb, make_valid, prepare
    from shapely.geometry import LineString
    from shapely.ops import transform

    prepare(boundary)
    west, south, east, north = boundary.bounds
    project = lambda x, y, z=None: frame.project(x, y)
    factory = osmium.geom.WKBFactory()
    line_keys = {k: set(blocks.get(k, ())) for k in ("highway", "railway", "waterway")} if blocks else {}
    wood_keys = {k: set(canopy["woods"].get(k, ())) for k in ("landuse", "natural")} if canopy else {}
    keys = ["building", *line_keys, *wood_keys] + (["natural"] if canopy else [])
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations("flex_mem")
        .with_areas(osmium.filter.KeyFilter("building", *wood_keys))
        .with_filter(osmium.filter.KeyFilter(*dict.fromkeys(keys)))
    )
    out, lines, woods, trees, counts, newest = [], [], [], [], Counter(), None
    inside = lambda lon, lat: west <= lon <= east and south <= lat <= north

    def fresh(obj):
        nonlocal newest
        newest = max(newest or obj.timestamp, obj.timestamp)

    for obj in processor:
        tags = obj.tags
        if obj.is_node():
            if (
                canopy
                and tags.get("natural") == "tree"
                and obj.location.valid()
                and inside(obj.location.lon, obj.location.lat)
            ):
                trees.append(frame.project(obj.location.lon, obj.location.lat))
                fresh(obj)
            continue
        if obj.is_way() and line_keys:
            kind = next(
                (f"{k}:{tags[k]}" for k, allowed in line_keys.items() if tags.get(k) in allowed), None
            )
            if kind and tags.get("area") != "yes":
                coords = [(n.lon, n.lat) for n in obj.nodes if n.location.valid()]
                if len(coords) >= 2 and any(inside(*c) for c in coords):
                    lines.append((kind, LineString([frame.project(*c) for c in coords])))
                    fresh(obj)
            continue
        if not obj.is_area():
            continue
        is_wood = any(tags.get(k) in allowed for k, allowed in wood_keys.items())
        kind = standing_building(dict(tags)) if "building" in tags else None
        if kind is None and not is_wood:
            continue
        if kind in {"construction", "ruins", "demolished", "proposed"} and not is_wood:
            counts["not_standing"] += 1
            continue
        try:
            geometry = from_wkb(factory.create_multipolygon(obj))
        except RuntimeError:
            counts["invalid"] += 1
            continue
        x0, y0, x1, y1 = geometry.bounds
        if x1 < west or x0 > east or y1 < south or y0 > north:
            continue
        if kind is not None:
            if not boundary.intersects(geometry.representative_point()):
                continue
            metric = make_valid(transform(project, geometry)).simplify(SIMPLIFY_M)
            if metric.area < MIN_AREA_M2:
                counts["tiny"] += 1
                continue
            osm = f"{'way' if obj.from_way() else 'relation'}/{obj.orig_id()}"
            out.append(
                dict(
                    id=f"building-osm-{osm.replace('/', '-')}",
                    osm=osm,
                    polygon=metric,
                    tags=dict(tags),
                    kind=kind,
                )
            )
        elif boundary.intersects(geometry):
            woods.append(make_valid(transform(project, geometry.intersection(boundary))))
        fresh(obj)
    counts.update(buildings=len(out), lines=len(lines), woods=len(woods), trees=len(trees))
    return dict(
        buildings=out,
        lines=lines,
        woods=woods,
        trees=trees,
        counts=dict(counts),
        newest=newest.isoformat() if newest else None,
    )


def register_storeys(path, records, frame):
    """Agreeing register storeys per record index (points inside exactly one footprint), and coverage counts."""
    from pyproj import Transformer
    from shapely import STRtree, points

    to_wgs = Transformer.from_crs(3346, 4326, always_xy=True).transform
    with ZipFile(path) as archive:
        members = [n for n in archive.namelist() if n.lower().endswith(".json")]
        if len(members) != 1:
            raise ValueError("The city register archive should contain one GeoJSON file")
        data = json.loads(archive.read(members[0]))
    if not data.get("crs", {}).get("properties", {}).get("name", "").endswith(":3346"):
        raise ValueError("the city register points did not declare EPSG:3346")
    rows = [f for f in data["features"] if (f.get("geometry") or {}).get("type") == "Point"]
    lon, lat = to_wgs(
        [f["geometry"]["coordinates"][0] for f in rows], [f["geometry"]["coordinates"][1] for f in rows]
    )
    xz = [frame.project(a, b) for a, b in zip(lon, lat)]
    tree = STRtree([r["polygon"] for r in records])
    shapes = points(xz)
    hits = tree.query(shapes, predicate="within")
    inside = Counter(hits[0].tolist())
    usable = lambda i: (
        isinstance(rows[i]["properties"].get("aukstu_skaicius"), int)
        and 1 <= rows[i]["properties"]["aukstu_skaicius"] <= 100
    )
    matches = defaultdict(list)
    for point_index, record_index in zip(*hits):
        if inside[point_index] == 1 and usable(point_index):
            matches[int(record_index)].append(rows[point_index]["properties"]["aukstu_skaicius"])
    # Register points that fall just outside every outline (point placed on the street side, outline shifted):
    # the nearest outline within NEAR_M takes them, for outlines that have no point inside.
    outside = [i for i in range(len(rows)) if i not in inside and usable(i)]
    near = defaultdict(list)
    if outside:
        pairs = tree.query_nearest(shapes[outside], max_distance=NEAR_M, all_matches=False)
        for k, record_index in zip(*pairs):
            near[int(record_index)].append(rows[outside[k]]["properties"]["aukstu_skaicius"])
    date = max((f["properties"].get("formavimo_data") or "" for f in rows), default="") or None
    storeys = {}
    for index, values in matches.items():
        if len(set(values)) == 1:
            storeys[index] = (values[0], "agreeing register points inside the outline")
        else:
            storeys[index] = (
                round(median(values)),
                "median of disagreeing register points inside the outline",
            )
    for index, values in near.items():
        if index not in storeys:
            storeys[index] = (
                round(median(values)),
                f"register points within {NEAR_M:g} m outside the outline",
            )
    methods = Counter(method for _, method in storeys.values())
    stats = dict(
        points=len(rows),
        points_with_storeys=sum(1 for i in range(len(rows)) if usable(i)),
        points_in_a_footprint=len(inside),
        footprints_with_storeys=len(storeys),
        by_method=dict(methods),
        archive_date=date,
    )
    return storeys, stats


def osm_height(record, register, defaults=None):
    """(height_m, status, method, class) for an OSM outline outside the detailed scenes. `defaults` (the city's
    ordinary_defaults.Defaults) gives the metres per storey and the guess from the footprint; without it the
    built-in values stand."""
    tags = record["tags"]
    storey = defaults.storey_height_m if defaults else STOREY_M
    if (height := _height(tags.get("height"))) is not None:
        return height, "Estimated", "OSM height tag with unverified measurement method", "tag"
    if register is not None:
        floors, method = register
        return (
            floors * storey,
            "Estimated",
            f"Register storeys ({method}) multiplied by {storey:g} m",
            "register",
        )
    levels = tags.get("building:levels") or ""
    if re.fullmatch(r"[1-9]\d?", levels):
        return int(levels) * storey, "Estimated", f"Mapped storeys multiplied by {storey:g} m", "levels"
    height, method = _estimated_height(record["polygon"].area, defaults)
    return height, "Synthetic", method, "area"


def detail_buildings(atlas_dir, frame):
    """Buildings of the detailed district scenes of a built atlas, deduplicated by id (first scene wins), the
    detail bboxes, the architecture targets (landmark recipes) and the scene files read."""
    from shapely.geometry import shape
    from shapely.ops import transform

    atlas_dir = Path(atlas_dir)
    manifest = json.loads((atlas_dir / "scene.json").read_text())
    project = lambda x, y, z=None: frame.project(x, y)
    owned, bboxes, targets, files, duplicates = {}, [], set(), {}, defaultdict(list)
    for detail in manifest.get("details", []):
        files[detail["id"]] = detail["sha256"]
        scene = read_detail(atlas_dir, detail)
        bboxes.append((detail["id"], detail["bbox"]))
        targets.update(model["target"] for model in scene.get("architecture", []))
        for feature in scene["buildings"]["features"]:
            if feature["id"] in owned:
                duplicates[feature["id"]].append(detail["id"])
                continue
            geometry = shape(feature["geometry"])
            centroid = geometry.centroid  # scene_tiles natural_cell: a building's leaf is its centroid's cell
            owned[feature["id"]] = dict(
                id=feature["id"],
                detail=detail["id"],
                polygon=transform(project, geometry).buffer(0),
                leaf=frame.cell(centroid.x, centroid.y),
                properties=feature["properties"],
            )
    for key, scenes in duplicates.items():
        scenes.insert(0, owned[key]["detail"])
    return list(owned.values()), bboxes, targets, files, dict(duplicates)


def merge(osm, details, bboxes, frame):
    """OSM outlines not owned by a detailed scene, plus the detailed buildings. A detailed scene owns every
    building inside its bbox: an OSM outline whose representative point lies in any detail bbox is dropped, and so
    is one that covers a detailed building by half or more (an outline just across the bbox line)."""
    from shapely import STRtree
    from shapely.geometry import box

    boxes = [box(*frame.metric(b)) for _, b in bboxes]
    tree = STRtree(boxes) if boxes else None
    detail_tree = STRtree([d["polygon"] for d in details]) if details else None
    kept = []
    for record in osm:
        polygon = record["polygon"]
        if tree is not None and len(tree.query(polygon.representative_point(), predicate="within")):
            continue
        if detail_tree is not None and any(
            polygon.intersection(details[int(i)]["polygon"]).area
            >= 0.5 * min(polygon.area, details[int(i)]["polygon"].area)
            for i in detail_tree.query(polygon, predicate="intersects")
        ):
            continue
        kept.append(record)
    return kept
