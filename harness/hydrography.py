# SPDX-License-Identifier: GPL-3.0-or-later
"""Surface water geometry, downstream orientation and terrain-relative visual profiles."""

import math
import re
import statistics
from collections import Counter

from shapely import contains_xy, get_parts, make_valid, union_all
from shapely.geometry import LineString, Point, box, mapping, shape
from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR
from .osm_values import length_m

CHANNELS = {"river", "stream", "canal", "drain", "ditch"}
OSM = "https://www.openstreetmap.org/copyright"


def area_water(tags):
    return (
        tags.get("natural") == "water"
        or tags.get("waterway") == "riverbank"
        or tags.get("landuse") == "reservoir"
    )


def attributes(tags, linear=False):
    kind = (
        tags.get("waterway")
        if linear
        else tags.get("water") or ("reservoir" if tags.get("landuse") == "reservoir" else None)
    )
    if not kind or tags.get("waterway") == "riverbank":
        kind = "river" if tags.get("waterway") == "riverbank" else "unclassified"
    flow = "unknown" if kind in CHANNELS or kind == "unclassified" else "still"
    if linear and kind in {"stream", "river"}:
        flow = "downstream"
    direction = tags.get("flow_direction")
    if direction in {"forward", "backward"}:
        flow = "downstream" if direction == "forward" else "reverse"
    if (
        (direction and direction not in {"forward", "backward"})
        or tags.get("tidal") == "yes"
        or tags.get("intermittent") == "yes"
    ):
        flow = "unknown"
    hidden = (
        tags.get("tunnel") not in {None, "no"}
        or tags.get("location") == "underground"
        or tags.get("covered") == "yes"
    )
    props = dict(waterType=kind, flow=flow, underground=hidden)
    if linear:
        width = length_m(tags.get("width")) or 0
        observed = math.isfinite(width) and width > 0
        props.update(
            width_m=width if observed else {"river": 6, "stream": 1.6, "canal": 4}.get(kind, 1),
            widthEvidence="Mapped" if observed else "Estimated from channel type",
        )
    return props


def parts(geometry, kind):
    if geometry.is_empty:
        return
    if geometry.geom_type == kind:
        yield geometry
    elif geometry.geom_type.startswith("Multi") or geometry.geom_type == "GeometryCollection":
        for child in get_parts(geometry):
            yield from parts(child, kind)


def clip_channel(line, bounds):
    for part in parts(line.intersection(bounds), "LineString"):
        if line.project(Point(part.coords[0])) > line.project(Point(part.coords[-1])):
            part = LineString(part.coords[::-1])
        yield part


def municipal_water(path, boundary):
    import osmium
    from shapely import from_wkb

    def key_filter():
        return osmium.filter.KeyFilter("natural", "waterway", "landuse", "water")

    reader = (
        osmium.FileProcessor(str(path))
        .with_locations("flex_mem")
        .with_areas(key_filter())
        .with_filter(key_filter())
    )
    envelope = boundary.envelope
    factory = osmium.geom.WKBFactory()
    features = []
    for obj in reader:
        linear = obj.is_way() and obj.tags.get("waterway") in CHANNELS
        if not linear and not (obj.is_area() and area_water(obj.tags)):
            continue
        if linear:
            coords = [(v.lon, v.lat) for v in obj.nodes if v.location.valid()]
            if len(coords) < 2:
                continue
            geometry = LineString(coords)
            if not boundary.intersects(geometry):
                continue
            fragments = clip_channel(geometry, boundary)
        else:
            geometry = from_wkb(factory.create_multipolygon(obj))
            if not envelope.intersects(geometry):
                continue
            geometry = make_valid(geometry)
            fragments = parts(geometry.intersection(boundary), "Polygon")
        typ = "way" if linear or obj.from_way() else "relation"
        oid = obj.id if linear else obj.orig_id()
        for i, part in enumerate(fragments):
            p = dict(
                kind="water",
                osmType=typ,
                osmId=oid,
                name=obj.tags.get("name:en") or obj.tags.get("name"),
                sourceUrl=OSM,
                sourceTimestamp=obj.timestamp.isoformat(),
                **attributes(obj.tags, linear),
            )
            features.append(
                dict(type="Feature", id=f"osm-{typ}-{oid}-water-{i}", properties=p, geometry=mapping(part))
            )
    return features


def water_layer(features):
    records = []
    for f in features:
        p = f["properties"]
        if p.get("kind") != "water":
            continue
        linear = f["geometry"]["type"] == "LineString"
        props = dict(p, hydroId=f"osm-{p['osmType']}-{p['osmId']}", role="channel" if linear else "surface")
        records.append(dict(f, properties=props))
    from shapely import STRtree

    channels = [
        r for r in records if r["properties"]["role"] == "channel" and not r["properties"].get("underground")
    ]
    axes = [shape(f["geometry"]) for f in channels]
    index = STRtree(axes)
    for f in records:
        p = f["properties"]
        if p["role"] != "surface" or p["waterType"] not in CHANNELS:
            continue
        surface = shape(f["geometry"])
        matches = [
            channels[i]
            for i in sorted(index.query(surface, predicate="intersects"))
            if channels[i]["properties"]["waterType"] == p["waterType"]
            and surface.intersection(axes[i]).length > 0
        ]
        if matches:
            p["channelIds"] = sorted({c["properties"]["hydroId"] for c in matches})
            if all(c["properties"]["flow"] in {"downstream", "reverse"} for c in matches):
                p["flow"] = "mapped"
    return dict(type="FeatureCollection", version=1, features=records)


def coverage(layer):
    features = layer["features"]
    channels = [f for f in features if f["properties"]["role"] == "channel"]
    known = sum(f["properties"]["flow"] in {"downstream", "reverse"} for f in channels)
    return dict(
        types=dict(
            Counter(
                f["properties"]["waterType"]
                for f in features
                if f["properties"]["role"] in {"surface", "channel"}
            )
        ),
        roles=dict(Counter(f["properties"]["role"] for f in features)),
        channelParts=len(channels),
        directedChannelParts=known,
        directedFraction=round(known / len(channels), 4) if channels else None,
        underground=sum(bool(f["properties"].get("underground")) for f in features),
    )


def add_water_service(scene, profile, *, folder=None):
    """Compile a reviewed seasonal track and floating pontoons in WGS84."""
    from datetime import date
    from urllib.parse import urlsplit

    if not isinstance(profile, dict) or profile.get("version") != 1:
        raise ValueError("Expected a version 1 water service profile")
    layer = scene.get("hydrography")
    if not layer:
        raise ValueError("A water service needs mapped open water")
    source = profile["source"]
    fields = ("name", "url", "license", "date", "status")
    if not isinstance(source, dict) or not all(isinstance(source.get(k), str) and source[k].strip() for k in fields):
        raise ValueError("Record the water service source, date, licence and evidence class")
    if source["status"] not in ("Observed", "Derived", "Estimated", "Synthetic"):
        raise ValueError("Unknown water service evidence class")
    url = urlsplit(source["url"])
    if not ((url.scheme in ("https", "http") and url.hostname and not url.username and not url.password)
            or (source["status"] == "Synthetic" and url.scheme == "urn")):
        raise ValueError("Provide a public water service source URL")
    date.fromisoformat(source["date"])
    season = date.fromisoformat(profile["scenarioDate"]).isoformat()
    fountain_date = scene.get("fountains", {}).get("scenarioDate")
    if fountain_date and season != fountain_date:
        raise ValueError("Use the same summer date for the ferry and fountains")
    if profile.get("gtfs_file"):
        from pathlib import Path
        from shapely import transform
        from .footprint_geometry import projection
        from .river_service import ferry_trip, add_reach

        trip = ferry_trip(Path(folder or ".") / profile["gtfs_file"], profile["route_id"], season,
                          direction=str(profile.get("direction", "0")), trip_id=profile.get("trip_id"))
        project, unproject = projection(scene["bbox"])
        spec = dict(profile, service_date=season, operator=source["url"])
        if not add_reach(layer, box(*scene["bbox"]), spec, trip,
                         lambda g: transform(g, project, interleaved=False),
                         lambda g: transform(g, unproject, interleaved=False)):
            raise ValueError("No navigable reach on the mapped river")
        layer["scenarioDate"] = season
        scene.setdefault("sources", []).append(source)
        return
    features = layer["features"]
    wet = union_all([shape(f["geometry"]) for f in features
                     if f["properties"]["role"] == "surface" and not f["properties"].get("underground")])

    def identifier(row):
        if not isinstance(row, dict) or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", row.get("id", "")):
            raise ValueError("Provide a lowercase identifier for each route and pier")
        return row["id"]

    def position(xy):
        if not valid_point(xy):
            raise ValueError("Expected a water service position in WGS84 [longitude, latitude]")
        return xy

    def feature(key, row, role, geometry):
        if not all(isinstance(row.get(k), str) and row[k].strip() for k in ("name", "evidence")):
            raise ValueError("Give each water service feature a name and evidence")
        if not wet.contains_properly(geometry):
            raise ValueError(f"{key} must stay on open water, clear of banks and islands")
        props = dict(kind="water", role=role, hydroId=key, waterType=f"passenger {role}",
                     name=row["name"], evidence=row["evidence"], date=season,
                     sourceUrl=source["url"], attribution=source["name"], status=source["status"])
        return dict(type="Feature", id=key, geometry=mapping(geometry), properties=props)

    track = profile["track"]
    if not isinstance(track, list) or len(track) < 2:
        raise ValueError("Provide at least two water service positions")
    line = LineString([position(xy) for xy in track])
    if not line.is_simple or any(a == b for a, b in zip(track, track[1:])):
        raise ValueError("Check the sailing line for repeated points or crossings")
    route = identifier(profile)
    service = [feature(f"water-route-{route}", profile, "route", line)]
    piers = profile.get("piers", [])
    if not isinstance(piers, list):
        raise ValueError("Water service piers must be a list")
    seen = set()
    for pier in piers:
        key = f"water-pier-{route}-{identifier(pier)}"
        if key in seen:
            raise ValueError(f"Duplicate pier {key}")
        seen.add(key)
        service.append(feature(key, pier, "pier", Point(position(pier["at"]))))
    layer["scenarioDate"] = season
    features.extend(service)
    scene["sources"].append({k: source[k] for k in fields})


def valid_point(xy):
    return (isinstance(xy, list) and len(xy) == 2 and
            all(type(v) in (float, int) and abs(v) <= limit for v, limit in zip(xy, (180, 90))))


def check_water(layer, checks):
    """Count mapped parts and test the open geometry a district actually needs."""
    if not isinstance(checks, list):
        raise ValueError("water_checks must be a list")
    groups = {"surface": {}, "channel": {}}
    for feature in layer["features"]:
        props = feature["properties"]
        role = props["role"]
        if role not in groups or props.get("underground"):
            continue
        geometry = feature["geometry"]
        expected = "Polygon" if role == "surface" else "LineString"
        if geometry["type"] not in (expected, "Multi" + expected):
            raise ValueError(f"Expected {expected} geometry for water {role}")
        if geometry["coordinates"]:
            groups[role].setdefault(props["waterType"], []).append(geometry)
    for check in checks:
        if not isinstance(check, dict) or set(check) - {"role", "type", "at"}:
            raise ValueError("Use role, type and optional at in water_checks")
        role, kind = check.get("role"), check.get("type")
        if role not in ("surface", "channel") or not isinstance(kind, str) or not kind.strip():
            raise ValueError("A water check needs a surface or channel role and a water type")
        matches = groups[role].get(kind, [])
        if "at" in check:
            xy = check["at"]
            if role != "surface" or not valid_point(xy):
                raise ValueError("Use at only for a surface with [longitude, latitude] in WGS84")
            point = Point(xy)
            if not any(shape(g).contains(point) for g in matches):
                raise ValueError(f"Missing open {kind} surface at {xy}. Check the shore, islands and source extent.")
        elif not matches:
            raise ValueError(f"Missing open {kind} {role}. Check source coverage and buried reaches.")
    return dict(
        coverage(layer),
        open_parts={role: {kind: len(parts) for kind, parts in types.items()} for role, types in groups.items()},
        checks=len(checks),
        scope="Mapped parts, including clipped fragments. Inspect the scene for continuity and appearance.",
    )


def surface_levels(layer, terrain):
    """Estimate a water plane from interior DEM samples without changing survey terrain."""
    import numpy as np

    w, s, e, n = terrain["bbox"]
    cols, rows = terrain["columns"], terrain["rows"]
    grid = np.array(terrain["elevations"], dtype=float).reshape(rows, cols)
    lon, lat = np.meshgrid(np.linspace(w, e, cols), np.linspace(n, s, rows))
    for f in layer["features"]:
        p = f["properties"]
        if p["role"] != "surface" or p.get("underground"):
            continue
        g = shape(f["geometry"])
        inside = contains_xy(g, lon, lat)
        anchor = g.representative_point()
        ix = int(np.clip(round((anchor.x - w) / (e - w) * (cols - 1)), 0, cols - 1))
        iy = int(np.clip(round((n - anchor.y) / (n - s) * (rows - 1)), 0, rows - 1))
        level = float(np.median(grid[inside])) if inside.any() else grid[iy, ix]
        dx = (lon - anchor.x) * METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(anchor.y))
        dz = (lat - anchor.y) * METRES_PER_DEGREE_LAT
        sx = sy = 0.0
        if p["waterType"] in CHANNELS and inside.sum() >= 12:
            # Robust along-river gradient. Keep bridge/deck returns out of the fit.
            keep = inside & (
                np.abs(grid - level) <= max(0.5, 2 * statistics.median(abs(grid[inside] - level)))
            )
            if keep.sum() >= 6:
                design = np.column_stack((dx[keep], dz[keep], np.ones(keep.sum())))
                a, b, level = np.linalg.lstsq(design, grid[keep], rcond=None)[0]
                factor = max(1.0, math.hypot(a, b) / 0.0015)
                sx, sy = a / factor, b / factor
        level = round(float(level) + 0.22, 3)
        p["level"] = dict(
            origin=[anchor.x, anchor.y],
            elevation=level,
            east=sx,
            north=sy,
            evidence="Estimated from local terrain, not a gauge reading",
        )


def join_surface(layer, model):
    """Make one surface from the named river's mapped outlines and district fragments."""
    incoming, unrelated = [], []
    sources = set(model["source_ids"])
    reach = box(*model["bbox"])
    for feature in layer["features"]:
        p = feature["properties"]
        ids = p.get("sourceHydroIds", [p.get("hydroId")])
        selected = p["role"] == "surface" and not p.get("underground") and sources.intersection(ids)
        if not selected:
            unrelated.append(feature)
            continue
        polygon = shape(feature["geometry"])
        inside = polygon.intersection(reach)
        if inside.area <= 0:
            unrelated.append(feature)
            continue
        incoming.append((inside, p))
        for index, remaining in enumerate(parts(polygon.difference(reach), "Polygon")):
            unrelated.append(
                dict(feature, id=f"{feature['id']}-outside-{index}", geometry=mapping(remaining))
            )
    if not incoming:
        return layer
    records = [properties for _, properties in incoming]
    source_ids = sorted({key for p in records for key in p.get("sourceHydroIds", [p["hydroId"]])})
    channels = sorted({key for p in records for key in p.get("channelIds", [])})
    props = dict(
        kind="water",
        role="surface",
        waterType="river",
        underground=False,
        hydroId=model["id"],
        name=model["name"],
        level=model["level"],
        sourceUrl=OSM,
        attribution="© OpenStreetMap contributors",
        sourceHydroIds=source_ids,
        channelIds=channels,
        flow="mapped" if channels else "unknown",
    )
    # Submillimetre precision closes floating-point gaps between adjacent clipped outlines.
    combined = union_all([polygon for polygon, _ in incoming], grid_size=1e-8)
    for index, part in enumerate(parts(combined, "Polygon")):
        unrelated.append(
            dict(
                type="Feature", id=f"{model['id']}-surface-{index}", geometry=mapping(part), properties=props
            )
        )
    return dict(layer, features=unrelated)


def merged_water(scenes):
    """Keep disjoint portions with the same source ID when combining district scenes."""
    layers = [s for s in scenes if s.get("hydrography")]
    if len(layers) <= 1:
        return layers[0]["hydrography"] if layers else {}
    covered = None
    result = dict(layers[0]["hydrography"], features=[])
    for s in layers:
        layer = s["hydrography"]
        for key in ("appearance", "scenarioDate", "view"):
            if layer.get(key):
                result[key] = layer[key]
        for f in layer["features"]:
            g = shape(f["geometry"])
            remaining = g if covered is None else g.difference(covered)
            for i, part in enumerate(parts(remaining, g.geom_type)):
                p = dict(f["properties"])
                if p["role"] == "route" and "fromM" in p:
                    length = p["toM"] - p["fromM"]
                    p["toM"] = p["fromM"] + length * g.project(Point(part.coords[-1]), normalized=True)
                    p["fromM"] += length * g.project(Point(part.coords[0]), normalized=True)
                result["features"].append(
                    dict(
                        f,
                        id=f"{s['bbox'][0]}-{s['bbox'][1]}-{f['id']}-{i}",
                        properties=p,
                        geometry=mapping(part),
                    )
                )
        extent = box(*s["bbox"])
        covered = extent if covered is None else covered.union(extent)
    for scene in layers:
        if model := scene.get("atlas_join", {}).get("water_surface"):
            result = join_surface(result, model)
    return result
