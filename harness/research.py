# SPDX-License-Identifier: GPL-3.0-or-later
"""Prepare a city research brief and review locally recorded evidence."""

import json
from collections import Counter
from datetime import date
from pathlib import Path
from urllib.parse import urlsplit

from .building_activity import standing_building
from .buildings_osm import _facts
from .context import digest, write_json
from .geography_osm import _tags, public_art_candidate, read_extract
from .hydrography import CHANNELS, area_water, attributes

# These are search leads, never claims that a dataset exists or can be redistributed.
TOPICS = {
    "map": ("Municipal GIS and OpenStreetMap", "open data building footprints streets district boundary"),
    "terrain": ("National mapping agency", "bare earth DTM lidar elevation vertical datum"),
    "water": (
        "Water authority, local catchment register, navigation office and ferry operator",
        "river shoreline stream culvert lake pond reservoir canal flow direction pier seasonal ferry GTFS",
    ),
    "buildings": ("Planning office and heritage register", "building heights floors roof plan architecture"),
    "mobility": ("Road authority and transit operator", "cycleways bridges traffic counts GTFS timetable"),
    "landscape": (
        "Parks department and public works",
        "tree inventory land cover parks fountains",
    ),
    "lighting": (
        "Lighting operator and city engineering office",
        "street lights bridge supports facade lighting",
    ),
    "places": (
        "Education registers and operator directories",
        "schools universities fuel stations shops public art",
    ),
    "imagery": (
        "National orthophoto service and local archives",
        "orthophoto aerial imagery year reuse terms",
    ),
    "lidar": (
        "National or municipal survey office",
        "LAS LAZ classified point cloud flight date vertical datum",
    ),
    "heritage": (
        "Heritage office, architects and local societies",
        "protected sites architecture guide churches civic landmarks",
    ),
    "structures": ("Road authority and bridge operator", "bridge decks tunnels grade separation lighting"),
    "public_art": (
        "City art commission and utilities",
        "public art monuments ornamental fountains opening season",
    ),
    "transit_fleet": (
        "Transit operator and procurement archives",
        "vehicle roster fleet deliveries bus tram livery roof dimensions",
    ),
    "road_fleet": (
        "Vehicle register, fleets and traffic surveys",
        "common cars vans taxi liveries fleet registrations hourly traffic",
    ),
    "airports": (
        "Airport operator, civil aviation authority and OurAirports",
        "airport ICAO IATA runway designators thresholds stands navigation aids PAPI tower heliport",
    ),
    "stories": (
        "Libraries, archives, museums and street naming commission",
        "street history neighbourhood stories archive images origins of stop names",
    ),
}
USES = ("lead", "input", "reference", "excluded")
EVIDENCE = ("Observed", "Derived", "Estimated", "Synthetic")
FIELDS = (
    "publisher",
    "url",
    "snapshot",
    "checked_on",
    "terms",
    "terms_url",
    "coverage",
    "crs",
    "evidence",
    "notes",
)


def register(commands):
    group = commands.add_parser("research", help="Plan source discovery or review a local research folder.")
    actions = group.add_subparsers(dest="action", required=True)
    start = actions.add_parser(
        "start", help="Create a brief and editable source register. No network requests."
    )
    start.add_argument("city")
    start.add_argument("--country", required=True, help="Country or region to disambiguate the city.")
    start.add_argument("--district", help="First neighbourhood or corridor to investigate.")
    start.add_argument("--language", help="Local search language, for example Portuguese.")
    start.add_argument("--out", type=Path, required=True, help="New research folder outside the checkout.")
    query = actions.add_parser("query", help="Print an Overpass query for a small district. No download.")
    query.add_argument(
        "--bbox", nargs=4, type=float, required=True, metavar=("WEST", "SOUTH", "EAST", "NORTH")
    )
    query.add_argument(
        "--water", action="store_true", help="Include water multipolygons and ferry stops for a small area."
    )
    review = actions.add_parser(
        "review", help="Check source records and optionally inventory an area extract."
    )
    review.add_argument("folder", type=Path)
    review.add_argument("--area", help="Area profile path or bundled example name.")


def map_query(bounds, *, water=False):
    """Translate a profile's WGS84 bounds into a selective Overpass XML request."""
    west, south, east, north = bounds
    if not (-180 <= west < east <= 180 and -90 <= south < north <= 90):
        raise ValueError("Invalid WGS84 bounds (west, south, east, north).")
    # Keep the query small. Regional water relations can include thousands of distant members.
    extra = """
  relation[type=multipolygon][natural=water];
  relation[type=multipolygon][waterway=riverbank];
  relation[type=multipolygon][landuse=reservoir];
  nwr[amenity=ferry_terminal]; nwr[man_made=pier];""" if water else ""
    return f"""[out:xml][timeout:25][bbox:{south},{west},{north},{east}];
(
  node[amenity]; node[natural]; node[highway]; node[public_transport];
  node[historic]; node[tourism=artwork]; node[shop];
  way[building]; way[highway]; way[landuse]; way[leisure]; way[amenity];
  way[natural=water]; way[waterway]; way[public_transport]; way[shop];
  relation[type=multipolygon][building];{extra}
);
(._;>;);
out;"""


def start(args):
    place = ", ".join(filter(None, (args.district, args.city, args.country)))
    language = args.language or "the local language"
    topics = [f"| {key} | {publisher} | {place} {terms} |" for key, (publisher, terms) in TOPICS.items()]
    text = (
        f"""# Research {place}

Start with one walkable area. Record its local name, aliases, a bounding box in west, south, east, north order and a target date. List the landmarks, ordinary blocks and crossings that should be recognisable.

## Search plan

Search in {language} and English. Translate the keywords and also try district names, street names and local abbreviations. Open the issuing organisation's dataset and terms pages. Search results alone are leads.

| Topic | First stop | Starting query |
| --- | --- | --- |
"""
        + "\n".join(topics)
        + """

## Handoff

Read PROGRESS.md before resuming. Use ./city track STUDY to check the latest state. Log the work, evidence and next step after each meaningful pass. Keep unresolved tasks in the backlog. See docs/TRACKING.md.

1. Edit sources.json. Duplicate a row for each additional source. Record what you checked, even if a layer is unavailable. Use the field definitions in docs/RESEARCH.md.
2. Keep raw downloads outside Git. Separate permitted build inputs from visual references. Treat unclear terms as unresolved. Keep the original URL, dates, CRS, units, gaps and changes.
3. Prepare the first area profile following docs/BUILD.md. Run the research review with --area and inspect the missing tags and unresolved sources.
4. Run ./city survey. Rank significant buildings, check ordinary roofs and review fountains, schools, fuel stations, artwork and lighting. Use ./city lidar for a classified point cloud when available.
5. Check waterways separately using docs/WATER.md. Confirm open surfaces, flow, shorelines, buried reaches and seasonal services. Test expected water with ./city water and log gaps.
6. Link fleet and timetable evidence separately. Attach sourced place stories. Use docs/FIELDWORK.md and docs/MUNICIPAL.md for the full sequence and fallbacks.
7. Build and verify the district. Open ./city play, compare two camera angles and record conflicts, estimates, unsupported layers and the next checks.
"""
    )
    rows = [dict(topic=key, use="lead", **dict.fromkeys(FIELDS, "")) for key in TOPICS]
    record = dict(
        version=1,
        city=args.city,
        country=args.country,
        district=args.district,
        language=args.language,
        records=rows,
    )
    # Refuse the whole operation before touching either file if a folder exists.
    if args.out.exists():
        raise ValueError(f"{args.out} already exists. Review it or choose a new folder.")
    args.out.mkdir(parents=True, exist_ok=False)
    (args.out / "BRIEF.md").write_text(text, encoding="utf-8")
    write_json(args.out / "sources.json", record, pretty=True)
    from .tracker import record

    record(
        args.out,
        city=place,
        task="brief",
        status="active",
        note="Research folder created.",
        next_step="Confirm the area, date and recognition checks in BRIEF.md.",
    )
    print(f"Prepared {len(rows)} research topics in {args.out}. No sources have been checked yet.")


def check_record(record, index):
    if not isinstance(record, dict) or record.get("topic") not in TOPICS or record.get("use") not in USES:
        raise ValueError(f"Record {index} needs a recognised topic and use")
    if any(not isinstance(record.get(k, ""), str) for k in FIELDS):
        raise ValueError(f"Record {index} fields must be text")
    if record["use"] == "lead":
        return
    required = ("notes", "checked_on") if record["use"] == "excluded" else FIELDS
    missing = [k for k in required if not record.get(k, "").strip()]
    if missing:
        raise ValueError(f"Record {index} is missing {', '.join(missing)}")
    date.fromisoformat(record["checked_on"])
    if record["use"] == "excluded":
        return
    if record["evidence"] not in EVIDENCE:
        raise ValueError(f"Record {index} needs an evidence class from {EVIDENCE}")
    for key in ("url", "terms_url"):
        url = urlsplit(record[key])
        if url.scheme not in {"https", "http"} or not url.hostname or url.username or url.password:
            raise ValueError(f"Record {index} needs a public {key}")


def inventory(config):
    """Count tags in the source file before clipping or deduplicating mapped objects."""
    path = Path(config["_directory"]) / config["osm_file"]
    counts = Counter()
    fuels = Counter()
    reviews = []
    root = read_extract(path)
    for element in root:
        if element.tag not in {"node", "way", "relation"}:
            continue
        tags = _tags(element)
        amenity = tags.get("amenity")
        building = standing_building(tags)
        if element.tag in {"way", "relation"} and building:
            facts = _facts(tags) or {}
            counts["buildings"] += 1
            issues = []
            if not facts.get("height_m"):
                counts["no_supported_height"] += 1
                if not facts.get("floors"):
                    counts["no_height_or_levels"] += 1
                issues.append("height")
            if not facts.get("roof_shape"):
                counts["no_supported_roof_shape"] += 1
                issues.append("roof")
            if issues and any(tags.get(k) for k in ("name", "heritage", "wikidata", "amenity", "historic")):
                reviews.append(
                    dict(id=f"{element.tag}/{element.get('id')}", name=tags.get("name"), check=issues)
                )
        if amenity == "fuel":
            fuels[tags.get("brand") or tags.get("operator") or "Unknown"] += 1
        if amenity in {"kindergarten", "school", "college", "university", "fountain", "fuel"}:
            counts[amenity] += 1
        if building in {"kindergarten", "school", "college", "university"}:
            counts[f"building_{building}"] += 1
        if area_water(tags):
            counts["water_area_tags"] += 1
            counts["water_type_" + attributes(tags)["waterType"]] += 1
        if amenity == "ferry_terminal" or tags.get("man_made") == "pier":
            counts["ferry_terminal_or_pier"] += 1
        if tags.get("waterway") in CHANNELS:
            counts["underground_channel" if attributes(tags)["underground"] else "surface_channel"] += 1
        if tags.get("shop") not in {None, "no", "vacant"}:
            counts["shop"] += 1
        if public_art_candidate(tags):
            counts["public_art"] += 1
        if tags.get("highway") == "bus_stop" or tags.get("public_transport") == "platform":
            counts["stop_or_platform"] += 1
        if tags.get("highway") == "street_lamp":
            counts["street_lamp"] += 1
        if tags.get("natural") == "tree":
            counts["tree"] += 1
        if element.tag == "way" and tags.get("highway"):
            counts["highway_ways"] += 1
            if tags.get("bridge") not in {None, "no"}:
                counts["bridges"] += 1
    meta = root.find("meta")
    return dict(
        area=config["id"],
        osm_base=meta.get("osm_base") if meta is not None else None,
        source=config["source"],
        bbox=config["bbox"],
        scope="Raw XML objects before clipping, matching or applying overrides. Missing tags do not establish absence.",
        sha256=digest(path),
        counts=dict(counts),
        fuel_networks=dict(fuels),
        named_building_checks=reviews,
    )


def review(folder, config=None):
    ledger = folder / "sources.json"
    document = json.loads(ledger.read_text(encoding="utf-8"))
    if (
        not isinstance(document, dict)
        or document.get("version") != 1
        or not isinstance(document.get("records"), list)
    ):
        raise ValueError("Expected a version 1 research register with records")
    records = document["records"]
    for index, record in enumerate(records, 1):
        check_record(record, index)
    uses = Counter(row["use"] for row in records)
    covered = {row["topic"] for row in records if row["use"] in {"reference", "input"}}
    remaining = sorted(TOPICS.keys() - covered)
    report = dict(
        version=1,
        register_sha256=digest(ledger),
        counts=dict(uses),
        topics_without_input_or_reference=remaining,
        notice="Only the recorded fields were checked. Source accuracy and reuse rights require review.",
    )
    if config:
        report["extract"] = inventory(config)
        source = config["source"]
        report["map_input_recorded"] = any(
            row["topic"] == "map"
            and row["use"] == "input"
            and row["url"] == source["url"]
            and row["snapshot"] == source["date"]
            and row["terms"] == source["license"]
            for row in records
        )
        print(f"{config['title']} ({source['status']}) | raw XML tags {report['extract']['counts']}")
        if not report["map_input_recorded"]:
            print("No matching map input in the register for the source URL, date and licence.")
        if stamp := report["extract"]["osm_base"]:
            report["snapshot_date_matches"] = stamp[:10] == source["date"]
            if not report["snapshot_date_matches"]:
                print(f"Check the map date. XML snapshot {stamp} differs from profile {source['date']}.")
    output = folder / "review.json"
    write_json(output, report, pretty=True)
    print(
        f"{uses['input']} input records, {uses['reference']} references, {uses['lead']} leads, {uses['excluded']} excluded"
    )
    print("Topics without input or reference:", ", ".join(remaining) or "none")
    print(report["notice"])
    print(output)
