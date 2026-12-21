# SPDX-License-Identifier: GPL-3.0-or-later
"""One local map, one boundary and separate, reviewable inventories for each family."""

import json
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from xml.etree import ElementTree

from shapely import from_wkb, make_valid, union_all
from shapely.geometry import Point, box, shape

from .context import area, digest, write_json
from .geography_osm import public_art_candidate, read_extract


def pbf_timestamp(path):
    from osmium.io import Reader

    with Reader(str(path)) as reader:
        return reader.header().get("osmosis_replication_timestamp") or None


def read_boundary(path, bbox):
    if not path:
        return box(*bbox)
    doc = json.loads(path.read_text())
    polygons = [make_valid(shape(f.get("geometry", f))) for f in doc.get("features", [doc])]
    boundary = union_all(polygons)
    if (
        boundary.is_empty
        or boundary.geom_type not in {"Polygon", "MultiPolygon"}
        or not box(-180, -90, 180, 90).covers(boundary)
    ):
        raise ValueError("Provide a non-empty WGS84 polygon boundary")
    return boundary


def candidates(path, boundary, config):
    import osmium

    from .architecture_discovery import mapped_channels

    factory = osmium.geom.WKBFactory()
    layers = (
        "building",
        "historic",
        "tourism",
        "amenity",
        "shop",
        "man_made",
        "heritage",
        "bridge",
        "tunnel",
        "public_transport",
        "railway",
        "highway",
        "lit",
    )
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations("flex_mem")
        .with_areas(osmium.filter.KeyFilter(*layers))
    )
    rows = {}
    for obj in processor.with_filter(osmium.filter.KeyFilter(*layers)):
        tags = dict(obj.tags)
        channels = set(mapped_channels(tags))
        if public_art_candidate(tags):
            channels.add("monument")
        if tags.get("historic") or tags.get("heritage"):
            channels.add("heritage")
        if tags.get("building") and (
            tags.get("name")
            or tags.get("wikidata")
            or tags.get("building") in {"tower", "civic", "cathedral", "stadium", "castle", "museum"}
        ):
            channels.add("landmark")
        if tags.get("shop"):
            channels.add("retail")
        if tags.get("amenity") in {
            "school",
            "university",
            "kindergarten",
            "college",
            "fuel",
            "fountain",
            "theatre",
            "townhall",
        }:
            channels.add(tags["amenity"])
        if tags.get("highway") == "street_lamp" or tags.get("lit") in {"yes", "automatic"}:
            channels.add("lighting")
        if tags.get("bridge") not in {None, "no"} or tags.get("tunnel") not in {None, "no"}:
            channels.add("structure")
        if (
            tags.get("public_transport")
            or tags.get("highway") == "bus_stop"
            or tags.get("railway") == "station"
        ):
            channels.add("transport")
        if not channels:
            continue
        try:
            if obj.is_node():
                geom = Point(obj.location.lon, obj.location.lat)
                key = f"node/{obj.id}"
            elif obj.is_area():
                geom = from_wkb(factory.create_multipolygon(obj))
                key = f"{'way' if obj.from_way() else 'relation'}/{obj.orig_id()}"
            elif obj.is_way():
                geom = from_wkb(factory.create_linestring(obj))
                key = f"way/{obj.id}"
            else:
                continue
        except (RuntimeError, ValueError):
            continue
        if geom.is_empty or not boundary.intersects(geom):
            continue
        point = geom.representative_point()
        name = tags.get("name") or tags.get("name:en") or key
        reasons = [k for k in ("heritage", "historic", "wikidata", "wikipedia", "name") if tags.get(k)]
        priority = (
            4 * bool(channels & {"church", "heritage", "monument", "townhall"})
            + 2 * bool("wikidata" in reasons)
            + len(reasons)
        )
        rows[key] = dict(
            id=key,
            name=name,
            feature_ids=[key],
            aliases=sorted(
                {v for k, v in tags.items() if k.startswith("name:") or k in {"alt_name", "old_name"}}
            ),
            location=[point.x, point.y],
            district=tags.get("addr:suburb", config["title"]),
            mapped_addresses=[" ".join(filter(None, [tags.get("addr:street"), tags.get("addr:housenumber")]))]
            if tags.get("addr:street")
            else [],
            discovery_channels=sorted(channels),
            work_status="needs review",
            priority=priority,
            signals=reasons,
            synthetic=config["source"]["status"] == "Synthetic",
        )
    return sorted(rows.values(), key=lambda r: (-r["priority"], r["id"]))


def run(config, out, extract=None, boundary_file=None):
    path = extract or Path(config["_directory"]) / config["osm_file"]
    boundary = read_boundary(boundary_file, config["bbox"])
    if path.suffix == ".pbf":
        timestamp = pbf_timestamp(path)
    else:
        meta = read_extract(path).find("meta")
        timestamp = meta.get("osm_base") if meta is not None else None
    snapshot = timestamp or config["source"]["date"]
    if str(snapshot)[:10] != config["source"]["date"]:
        raise ValueError("Map snapshot date differs from the profile. Check the source before surveying.")
    info = dict(
        version=1,
        crs="EPSG:4326",
        osm_snapshot=snapshot,
        sources=[config["source"]],
        sha256=digest(path),
        boundary_sha256=digest(boundary_file) if boundary_file else None,
        bounds=list(boundary.bounds),
    )
    with TemporaryDirectory() as temp:
        if path.suffix != ".pbf":
            # pyosmium assembles relation geometry in ID order. Keep the original file and hash.
            root = read_extract(path)
            order = {"node": 1, "way": 2, "relation": 3}
            root[:] = sorted(root, key=lambda node: (order.get(node.tag, 0), int(node.get("id", "0"))))
            path = Path(temp) / "sorted.osm"
            ElementTree.ElementTree(root).write(path, encoding="utf-8", xml_declaration=True)
        return inventory(config, boundary, path, info, out)


def inventory(config, boundary, path, info, out):
    from . import airports_inventory, education_inventory, fountain_inventory, fuel_inventory

    def profile(key):
        if file := config.get(key):
            return json.loads((Path(config["_directory"]) / file).read_text())
        return {}

    rows = candidates(path, boundary, config)
    water = profile("fountains_profile_file")
    stations = fuel_inventory.discover(path, boundary, profile("fuel_stations_file") or {"networks": {}})
    fountains = fountain_inventory.discover(path, boundary, water)
    schools = education_inventory.catalog(*education_inventory.collect(path, boundary))
    airports = airports_inventory.discover(path, boundary, config.get("airports"), config["_directory"])
    networks = Counter(s["network"] for s in stations)
    results = {
        "inventory": dict(candidates=rows, counts=Counter(c for r in rows for c in r["discovery_channels"])),
        "inventory-discovery": dict(atlas=[]),
        "fuel": dict(networks=networks, stations=stations),
        "fountains": dict(
            fountains=fountains,
            references=water.get("references", []),
            scenario_date=water.get("scenario_date"),
        ),
        "education": schools,
        "airports": airports,
    }
    out.mkdir(parents=True, exist_ok=True)
    for name, payload in results.items():
        write_json(out / (name + ".json"), info | payload, pretty=True)
    print(
        f"{len(rows)} candidates, {len(fountains)} fountains, {len(stations)} fuel sites, {len(schools['sites'])} education sites, "
        f"{len(airports['airports'])} airports"
    )
    print(f"Review {out}. Ranking measures available signals, not cultural importance.")


def build_inventory(args):
    config = area(args.city)
    out = Path(args.output) / config["id"]
    if "inventory" not in config:
        return run(config, out)
    from .context import BuildContext

    context = BuildContext(config, args.cache, args.offline)
    spec = json.loads(context.reference(config["inventory"]).read_text())
    if "pilot_bbox" in spec:
        from .inventory import build_inventory as reviewed_inventory

        return reviewed_inventory(args, config_path=context.reference(config["inventory"]), city_id=config["id"])
    osm = spec["sources"]["osm"]
    regions = spec["sources"]["districts"]
    path = context.fetch(osm["key"], osm["url"])
    boundary = context.fetch(regions["key"], regions["url"])
    if "source" not in config:
        config["source"] = dict(
            name=osm["name"],
            url=osm["url"],
            license=osm["terms"],
            status=osm.get("status", "Observed"),
            date=osm["date"],
        )
    run(config, out, path, boundary)
