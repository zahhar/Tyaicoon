# SPDX-License-Identifier: GPL-3.0-or-later
"""Discover fuel stations and nearby mapped covers in an attributed municipal extract."""

import json
import math
from collections import Counter
from pathlib import Path

import osmium
from shapely import STRtree, affinity, from_wkb
from shapely.geometry import Point, box, shape
from shapely.ops import unary_union

from .context import BuildContext, area, write_json
from .survey import pbf_timestamp
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon


def envelope(polygon):
    lon, lat = polygon.centroid.coords[0]
    sx, sy = metres_per_degree_lon(lat), METRES_PER_DEGREE_LAT
    metric = affinity.scale(polygon, xfact=sx, yfact=sy, origin=(lon, lat))
    rect = metric.minimum_rotated_rectangle
    corners = list(rect.exterior.coords)
    sides = [(math.dist(a, b), math.atan2(b[1] - a[1], b[0] - a[0])) for a, b in zip(corners, corners[1:])]
    length, angle = max(sides, key=lambda side: side[0])
    x, y = rect.centroid.coords[0]
    return dict(
        origin=[round(lon + (x - lon) / sx, 7), round(lat + (y - lat) / sy, 7)],
        length=round(length, 2),
        width=round(min(s[0] for s in sides), 2),
        yaw=round(angle % math.pi, 5),
    )


def network(tags, profiles):
    for key in ("brand", "name", "operator"):
        value = tags.get(key, "").casefold().strip()
        for brand, profile in profiles.items():
            aliases = [brand, *profile.get("aliases", [])]
            if any(
                value == alias.casefold() or value.startswith(alias.casefold() + " ") for alias in aliases
            ):
                return brand
        if key == "brand" and value:
            return tags[key]
    return tags.get("name") or tags.get("operator") or "Unknown"


def discover(path, boundary, profile):
    stations, roofs = [], []
    bounds = box(*boundary.bounds).buffer(0.001)
    factory = osmium.geom.WKBFactory()
    # Resolve multipolygon relations with their members and closed ways with their original IDs.
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations()
        .with_areas(osmium.filter.TagFilter(("amenity", "fuel"), ("building", "roof")))
    )
    processor = processor.with_filter(osmium.filter.EntityFilter(osmium.osm.NODE | osmium.osm.AREA))
    processor = processor.with_filter(osmium.filter.TagFilter(("amenity", "fuel"), ("building", "roof")))
    for obj in processor:
        tags = dict(obj.tags)
        if tags.get("building") in {"construction", "proposed"} or tags.get("construction") == "fuel":
            continue
        if obj.is_node():
            geom = Point(obj.location.lon, obj.location.lat)
            osm = f"node/{obj.id}"
        else:
            geom = from_wkb(factory.create_multipolygon(obj)).buffer(0)
            if geom.is_empty:
                continue
            osm = f"{'way' if obj.from_way() else 'relation'}/{obj.orig_id()}"
        if not bounds.intersects(geom):
            continue
        if tags.get("building") == "roof" and not obj.is_node():
            roofs.append((osm, geom))
        if tags.get("amenity") == "fuel" and boundary.covers(geom.representative_point()):
            stations.append((osm, geom, tags))

    result = []
    roof_index = STRtree([roof for _, roof in roofs])
    used = set()
    used_sites = []
    for osm, geom, tags in sorted(stations, key=lambda item: (item[1].geom_type == "Point", item[0])):
        point = geom.representative_point()
        brand = network(tags, profile["networks"])
        review = profile.get("network_reviews", {}).get(osm)
        if review and (tags.get("brand"), tags.get("name")) == (review["mapped_brand"], review["name"]):
            brand = review["network"]
        else:
            review = None
        address = " ".join(filter(None, (tags.get("addr:street"), tags.get("addr:housenumber"))))
        # A POI inside an already mapped fuel building is the same site. Opposite-road sites stay distinct.
        if geom.geom_type == "Point" and any(g.covers(point) and b == brand for g, b in used_sites):
            continue
        if geom.geom_type != "Point":
            used_sites.append((geom, brand))
        entry = dict(
            osm=osm,
            network=brand,
            name=tags.get("name") or brand,
            address=address,
            location=[round(point.x, 7), round(point.y, 7)],
        )
        if review:
            entry.update(mapped_brand=tags["brand"], network_source=review["source"])
        candidates = []
        scale = math.cos(math.radians(point.y))
        for index in roof_index.query(geom.buffer(20 / (METRES_PER_DEGREE_LAT * scale))):
            roof_id, roof = roofs[index]
            if roof_id in used:
                continue
            distance = (
                affinity.scale(roof, xfact=scale, origin=point).distance(
                    affinity.scale(geom, xfact=scale, origin=point)
                )
                * METRES_PER_DEGREE_LAT
            )
            if distance <= (18 if geom.geom_type == "Point" else 12):
                candidates.append((distance, point.distance(roof.centroid), roof_id, roof))
        if candidates:
            _, _, roof_id, roof = min(candidates, key=lambda c: c[:3])
            entry.update(envelope(roof), host=roof_id, placement="mapped-cover")
            used.add(roof_id)
        elif tags.get("building") and geom.geom_type != "Point":
            entry.update(envelope(geom), host=osm, placement="fuel-building")
            if profile.get("outline_canopies") and geom.geom_type == "Polygon" and not geom.interiors:
                entry["outline"] = [[round(x, 7), round(y, 7)] for x, y in geom.exterior.coords]
        else:
            entry.update(origin=entry["location"], length=18, width=10, yaw=0, placement="estimated-island")
        result.append(entry)
    return result


def build_inventory(args):
    config = area(args.city)
    context = BuildContext(config, args.cache, args.offline)
    sources = json.loads(context.reference(config["inventory"]).read_text())["sources"]
    paths = {k: context.fetch(sources[k]["key"], sources[k]["url"]) for k in ("osm", "districts")}
    boundary = unary_union(
        [shape(f["geometry"]).buffer(0) for f in json.loads(paths["districts"].read_text())["features"]]
    )
    profile_path = context.reference(config["fuel_stations_file"])
    profile = json.loads(profile_path.read_text())
    rows = discover(paths["osm"], boundary, profile)
    catalog = dict(
        version=1,
        crs="EPSG:4326",
        osm_snapshot=pbf_timestamp(paths["osm"]),
        sources=[{**sources[k], **context.records[sources[k]["key"]]} for k in paths],
        networks=dict(sorted(Counter(r["network"] for r in rows).items())),
        stations=rows,
    )
    output = Path(args.out) if args.out else profile_path.parent / profile["inventory"]
    write_json(output, catalog)
    print(f"{len(rows)} mapped fuel stations in {output}\n{catalog['networks']}")
