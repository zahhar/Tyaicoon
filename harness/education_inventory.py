# SPDX-License-Identifier: GPL-3.0-or-later
"""Discover mapped education premises and plausible teaching buildings in a municipality."""

import json
import math
from collections import Counter
from pathlib import Path

import osmium
from shapely import STRtree, from_wkb
from shapely.geometry import Point, mapping, shape
from shapely.ops import unary_union

from .buildings_osm import _facts
from .context import BuildContext, area, write_json
from .survey import pbf_timestamp
from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR

KINDS = {
    "school": "school",
    "kindergarten": "kindergarten",
    "university": "university",
    "college": "university",
}
GENERIC = {"yes", "public", "civic"}
ELIGIBLE_BUILDINGS = GENERIC | KINDS.keys()
INACTIVE = {"construction", "proposed", "abandoned", "disused", "ruins", "demolished"}


def collect(path, boundary):
    sites, buildings = {}, {}
    factory = osmium.geom.WKBFactory()
    keys = ("amenity", "building")
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations("flex_mem")
        .with_areas(osmium.filter.KeyFilter(*keys))
        .with_filter(osmium.filter.EntityFilter(osmium.osm.NODE | osmium.osm.AREA))
        .with_filter(osmium.filter.KeyFilter(*keys))
    )
    west, south, east, north = boundary.bounds
    for obj in processor:
        amenity, building = obj.tags.get("amenity"), obj.tags.get("building")
        if amenity not in KINDS and (obj.is_node() or building not in ELIGIBLE_BUILDINGS):
            continue
        if obj.is_node():
            lon, lat = obj.location.lon, obj.location.lat
        else:
            ring = next(iter(obj.outer_rings()), None)
            if ring is None:
                continue
            lon, lat = ring[0].lon, ring[0].lat
        if not (west - 0.01 <= lon <= east + 0.01 and south - 0.01 <= lat <= north + 0.01):
            continue
        tags = dict(obj.tags)
        if building in INACTIVE or any(tags.get(k) not in (None, "no") for k in INACTIVE):
            continue
        if obj.is_node():
            geom, key = Point(lon, lat), f"node/{obj.id}"
        else:
            geom = from_wkb(factory.create_multipolygon(obj)).buffer(0)
            key = f"{'way' if obj.from_way() else 'relation'}/{obj.orig_id()}"
        if geom.is_empty or not boundary.covers(geom.representative_point()):
            continue
        if amenity in KINDS:
            sites[key] = (geom, tags)
        if (
            not obj.is_node()
            and building in ELIGIBLE_BUILDINGS
            and (amenity is None or amenity in KINDS)
            and tags.get("location") != "underground"
            and tags.get("building:use", building) in ELIGIBLE_BUILDINGS
        ):
            buildings[key] = (geom, tags)
    return sites, buildings


def catalog(sites, buildings):
    site_ids = sorted(sites)
    site_index = STRtree([sites[k][0] for k in site_ids])
    hosts, candidates = {}, {}
    for key, (geom, tags) in buildings.items():
        explicit = KINDS.get(tags.get("amenity")) or KINDS.get(tags["building"])
        candidates_here = []
        for i in site_index.query(geom):
            site = site_ids[i]
            parcel, meta = sites[site]
            if (
                site == key
                or parcel.covers(geom)
                or (explicit and geom.covers(parcel) and parcel.geom_type == "Point")
            ):
                if not explicit or KINDS[meta["amenity"]] == explicit:
                    candidates_here.append(site)
        if explicit:
            hosts[key] = (explicit, sorted(candidates_here), "building-tag")
        elif len(candidates_here) == 1:
            # One substantial main building per parcel when no building carries a teaching-use tag.
            area_m2 = geom.area * METRES_PER_DEGREE_LON_EQUATOR * METRES_PER_DEGREE_LAT * math.cos(math.radians(geom.centroid.y))
            if area_m2 >= 150:
                candidates.setdefault(candidates_here[0], []).append((area_m2, key))
    linked = {site for _, ids, _ in hosts.values() for site in ids}
    for site, matches in candidates.items():
        if site not in linked:
            key = max(matches)[1]
            hosts[key] = (KINDS[sites[site][1]["amenity"]], [site], "largest-building-in-parcel")
    outlines = []
    for key, (kind, ids, method) in sorted(hosts.items()):
        geom, tags = buildings[key]
        facts = _facts(tags) or {}
        pt = geom.representative_point()
        name = tags.get("name") or next((sites[i][1]["name"] for i in ids if sites[i][1].get("name")), None)
        outlines.append(
            dict(
                osm=key,
                kind=kind,
                name=name,
                sites=ids,
                match=method,
                geometry=mapping(geom),
                origin=[round(pt.x, 7), round(pt.y, 7)],
                floors=facts.get("floors"),
                height_m=facts.get("height_m"),
                roof=facts.get("roof_shape"),
                finish=facts.get("finish") or {},
            )
        )
    premises = []
    for key in site_ids:
        geom, tags = sites[key]
        point = geom.representative_point()
        premises.append(
            dict(
                osm=key,
                kind=KINDS[tags["amenity"]],
                amenity=tags["amenity"],
                name=tags.get("name"),
                operator=tags.get("operator"),
                location=[round(point.x, 7), round(point.y, 7)],
            )
        )
    return dict(sites=premises, buildings=outlines)


def build_inventory(args):
    config = area(args.city)
    context = BuildContext(config, args.cache, args.offline)
    sources = json.loads(context.reference(config["inventory"]).read_text())["sources"]
    paths = {k: context.fetch(sources[k]["key"], sources[k]["url"]) for k in ("osm", "districts")}
    boundary = unary_union(
        [shape(f["geometry"]).buffer(0) for f in json.loads(paths["districts"].read_text())["features"]]
    )
    result = catalog(*collect(paths["osm"], boundary))
    result.update(
        version=1,
        crs="EPSG:4326",
        osm_snapshot=pbf_timestamp(paths["osm"]),
        sources=[{**sources[k], **context.records[sources[k]["key"]]} for k in paths],
    )
    profile = context.reference(config["education_file"])
    output = Path(args.out) if args.out else profile.parent / json.loads(profile.read_text())["inventory"]
    write_json(output, result)
    print(
        f"{len(result['sites'])} amenity records; teaching footprints: {dict(Counter(r['kind'] for r in result['buildings']))}"
    )
