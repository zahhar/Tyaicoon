# SPDX-License-Identifier: GPL-3.0-or-later
"""City facts: a versioned facts bundle per area, separate from geometry (docs/MUNICIPAL.md).

./city municipal facts <area> [--refresh] [--check]

Reads a built scene (read-only) and sources already in the external cache, joins them to the scene's feature
ids, computes street, stop, route, district and city facts against the whole city source, merges curated files,
and writes one facts file per 500 m scene tile plus city, routes, sources, manifest and report files. No network.
"""

import csv
import gzip
import hashlib
import io
import json
import math
import os
import re
import statistics
import time
from collections import Counter, defaultdict
from pathlib import Path
from zipfile import ZipFile

from .context import DEFAULT_CACHE, ROOT, digest
from .scene_tiles import METRES_LAT, METRES_LON_EQUATOR, TILE_SIZE_M, Frame

VERSION = 2
STATUSES = ("Observed", "Derived", "Estimated", "Synthetic")
NEEDS_METHOD = {"Derived", "Estimated"}
FACT_FIELDS = {
    "value",
    "status",
    "source",
    "date",
    "method",
    "scope",
    "rank",
    "record",
    "reviewed",
    "via",
    "count",
}

# Closed, city-independent vocabulary (docs/MUNICIPAL.md). Reserved keys are accepted in curated files.
KEYS = {
    "building": {
        "name",
        "address",
        "beside",
        "outbuilding",
        "inside",
        "state",
        "floors",
        "street",
        "nearest_stop",
        "district",
        "religion",
        "denomination",
        "operator",
        "start_date",
        "lifecycle",
        "wikidata",
        "kpd_ref",
        "inception",
        "architect",
        "style",
        "named_after",
        "wikipedia",
    },
    "stop": {
        "name",
        "name_in_scene",
        "stop",
        "routes",
        "departures",
        "service",
        "nearest_stops",
        "operator",
        "wikidata",
    },
    "street": {
        "name",
        "locality",
        "length_m",
        "addresses",
        "stops",
        "routes",
        "districts",
        "wikidata",
        "named_after",
        "wikipedia",
        "inception",
    },
    "route": {
        "ref",
        "mode",
        "name",
        "length_m",
        "stops",
        "ends",
        "trips",
        "service",
        "headway_by_hour",
        "vehicles_out",
        "end_to_end_min",
    },
    "monument": {
        "name",
        "artist",
        "inscription",
        "subject",
        "start_date",
        "operator",
        "lifecycle",
        "wikidata",
        "kpd_ref",
        "inception",
        "architect",
        "style",
        "named_after",
        "wikipedia",
    },
    "district": {"addresses", "streets", "platforms", "buildings_registered"},
    "city": {
        "addresses",
        "streets_with_addresses",
        "single_address_streets",
        "most_addresses_street",
        "platforms",
        "stop_names",
        "routes",
        "trips",
        "busiest_platform",
        "busiest_stop_name",
        "vehicles_out",
        "peak_vehicles",
        "longest_route",
        "shortest_route",
        "tallest_on_map",
        "buildings_on_map",
    },
    "street_art": {"name", "story", "state", "night", "by", "since"},
    "curiosity": {"name", "story", "state", "night", "by", "since"},
}
RESERVED = {
    "building": {"built", "heritage", "night", "story"},
    "stop": {"direction", "equipment", "story"},
    "street": {"named_after", "surface", "bridges", "story"},
    "route": {"story"},
}
CURATED_KINDS = {"street_art", "curiosity"}
STORY_LIMIT = 300
CHANGE_LIMIT = 0.05

OUTBUILDING_TYPES = {
    "garage",
    "garages",
    "shed",
    "roof",
    "carport",
    "service",
    "greenhouse",
    "kiosk",
    "transformer_tower",
    "hut",
    "container",
    "guardhouse",
    "parking",
    "toilets",
    "storage_tank",
    "bunker",
    "cabin",
}
OUTBUILDING_AREA_M2 = 60
TOUCH_M = 0.5
BESIDE_M = 25
STREET_NEAR_M = 60
STOP_MATCH_M = 40
STOP_STREET_M = 40
NEAREST_STOPS_M = 600
ROUTE_ON_STREET_M = 12
ROUTE_SAMPLE_M = 20
ROUTE_MIN_RUN_M = 150
DUAL_CARRIAGEWAY_M = 40
STREET_HIGHWAYS = {
    "motorway",
    "trunk",
    "primary",
    "secondary",
    "tertiary",
    "unclassified",
    "residential",
    "living_street",
    "pedestrian",
    "road",
    "service",
    "busway",
}
MODES = {"0": "tram", "3": "bus", "11": "trolleybus", "800": "trolleybus", "700": "bus", "2": "rail"}
STEP_MIN = 5
NIGHT_WINDOW = ("00:30", "04:30")
OSM_EXTRACT_VERSION = 2
MONUMENT_KINDS = {"memorial", "artwork", "monument"}
TAG_KEYS = (
    "religion",
    "denomination",
    "operator",
    "artist_name",
    "inscription",
    "subject",
    "start_date",
    "wikidata",
    "ref:lt:kpd",
)
LIFECYCLE_PREFIXES = (
    "disused:",
    "abandoned:",
    "was:",
    "demolished:",
    "razed:",
    "construction:",
    "proposed:",
    "ruins:",
)
# Tags that make a node or area a point of interest whose tags may describe the footprint it stands in.
POI_KEYS = (
    "amenity",
    "tourism",
    "historic",
    "office",
    "shop",
    "healthcare",
    "leisure",
    "building",
    "place_of_worship",
    "religion",
    "memorial",
    "artwork_type",
)


def interesting_tags(tags):
    """The tags this pass reads (docs/MUNICIPAL.md), plus the few that say what the element is."""
    out = {}
    pairs = tags.items() if isinstance(tags, dict) else ((t.k, t.v) for t in tags)
    for key, value in pairs:
        if key in TAG_KEYS or key.startswith(LIFECYCLE_PREFIXES):
            out[key] = value
    if not out:
        return None
    for key in POI_KEYS + ("name",):
        if key in tags and key not in out:
            out[key] = tags[key]
    return out


SERIES_END_MIN = 26 * 60


# ------------------------------------------------------------------------------------------------ small helpers


def fact(value, status, source, date, method=None, **extra):
    record = dict(value=value, status=status, source=source, date=date)
    if method:
        record["method"] = method
    record.update({k: v for k, v in extra.items() if v is not None})
    return record


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def encoded(value):
    return (canonical(value) + "\n").encode("utf-8")


def short_hash(data):
    return hashlib.sha256(data).hexdigest()[:16]


def hhmm(seconds):
    """Clock time of a service-day offset; GTFS times after midnight (24:00 and later) wrap to the next day."""
    minutes = int(seconds // 60)
    return f"{(minutes // 60) % 24:02d}:{minutes % 60:02d}"


def seconds(text):
    h, m, s = text.split(":")
    return int(h) * 3600 + int(m) * 60 + int(s)


def ranked(items, key, *, set_name, by, label, display=None):
    """{id: rank object} with position 1 the largest; ties share the better position."""
    display = display or label
    order = sorted(items, key=lambda i: (-key(i), label(i)))
    out, previous, position = {}, None, 0
    leader = order[0] if order else None
    for index, item in enumerate(order, 1):
        if key(item) != previous:
            position, previous = index, key(item)
        out[label(item)] = dict(
            position=position,
            of=len(order),
            set=set_name,
            by=by,
            leader=dict(name=display(leader), value=key(leader)),
        )
    return out


class Metric:
    """Equirectangular metres around the city origin (scene_tiles.Frame), x east, y north."""

    def __init__(self, origin):
        self.lon0, self.lat0 = origin
        self.sx = METRES_LON_EQUATOR * math.cos(math.radians(self.lat0))

    def xy(self, lon, lat):
        return ((lon - self.lon0) * self.sx, (lat - self.lat0) * METRES_LAT)

    def geometry(self, geometry):
        from shapely import transform

        return transform(geometry, lambda c: (c - [self.lon0, self.lat0]) * [self.sx, METRES_LAT])

    def points(self, lonlat):
        import numpy as np

        array = np.asarray(lonlat, dtype=float).reshape(-1, 2)
        return (array - [self.lon0, self.lat0]) * [self.sx, METRES_LAT]


# ------------------------------------------------------------------------------------------------ configuration


def facts_config(name):
    path = Path(name)
    if not path.is_file():
        path = ROOT / "configs" / f"{name}-facts.json"
    if not path.is_file():
        raise ValueError(
            f"No facts configuration for {name}: write configs/{name}-facts.json (docs/MUNICIPAL.md)."
        )
    config = json.loads(path.read_text())
    config["_directory"] = str(path.resolve().parent)
    return config


def reference(config, name):
    return Path(config["_directory"]) / name


# ------------------------------------------------------------------------------------------------ sources


class Sources:
    """Cached source files with their receipts, verified against the recorded checksum. Never fetches."""

    def __init__(self, cache):
        self.cache = Path(cache).expanduser().resolve()
        self.entries = {}

    def add(
        self,
        source_id,
        key,
        *,
        name,
        licence,
        licence_status="recorded by the project",
        url=None,
        crs=None,
        cadence="not confirmed",
    ):
        path = self.cache / key
        receipt_path = self.cache / ".receipts" / f"{key}.json"
        if not path.is_file():
            raise FileNotFoundError(
                f"Missing cached source {key}; this task does not fetch (docs/MUNICIPAL.md)."
            )
        if not receipt_path.is_file():
            raise FileNotFoundError(f"Cached source {key} has no receipt; its origin cannot be recorded.")
        receipt = json.loads(receipt_path.read_text())
        sha = digest(path)
        if receipt.get("sha256") != sha:
            raise ValueError(f"Checksum of {key} differs from its receipt.")
        self.entries[source_id] = dict(
            name=name,
            url=url or receipt.get("url"),
            licence=licence,
            licence_status=licence_status,
            key=key,
            sha256=sha,
            bytes=path.stat().st_size,
            retrieved=(receipt.get("cached_at_utc") or "")[:10] or None,
            crs=crs,
            cadence=cadence,
            records={},
        )
        return path

    def add_local(self, source_id, *, name, licence, path=None, sha256=None, **fields):
        self.entries[source_id] = dict(name=name, licence=licence, records={}, **fields)
        if path is not None or sha256:
            self.entries[source_id]["sha256"] = sha256 or digest(path)
        return path

    def count(self, source_id, field, value):
        self.entries[source_id]["records"][field] = value


# ------------------------------------------------------------------------------------------------ scene


def scene_encoded(scene):
    """The scene manifest as harness/context.write_json writes it."""
    return (
        json.dumps(scene, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")) + "\n"
    ).encode()


def scene_digest(path):
    """SHA-256 of a scene manifest without its `facts` pointer, so writing the pointer into the scene the facts were
    built from does not make them stale. Exclude a post-build flight reference as well."""
    scene = json.loads(Path(path).read_bytes())
    scene.pop("facts", None)
    # A timetable attached after the build changes no selectable city feature.
    # Preserve the fingerprint of any network originally built with the city.
    flights = scene.get("flight_day")
    if isinstance(flights, dict) and flights.get("file"):
        scene.pop("flight_day")
        if flights.get("addedNetwork") is True:
            scene.pop("airfield_network", None)
    return hashlib.sha256(scene_encoded(scene)).hexdigest()


class Scene:
    """Selectable things of a built scene (version 3 tiles or a version 1 district scene), read-only."""

    def __init__(self, path, frame_origin, tile_size):
        path = Path(path)
        if path.is_dir():
            path = path / "scene.json"
        self.path = path
        self.sha256 = scene_digest(path)
        manifest = json.loads(path.read_text())
        self.version = manifest.get("version")
        self.origin = manifest.get("origin") or frame_origin
        self.tile_size = manifest.get("tile_size_m") or tile_size
        self.frame = Frame(self.origin, self.tile_size)
        self.bbox = manifest.get("bbox")
        self.buildings, self.platforms, self.monuments, self.roads = [], [], [], defaultdict(dict)
        if self.version == 3:
            for entry in manifest["tiles"]:
                render = json.loads((path.parent / entry["file"]).read_text())
                props = json.loads((path.parent / entry["props"]).read_text())
                self._add((entry["column"], entry["row"]), render, props)
        else:
            self._add(
                None,
                {
                    k: (v or {}).get("features", [])
                    for k, v in manifest.items()
                    if isinstance(v, dict) and "features" in v
                },
                {},
            )
        self.ids = {b["id"]: tuple(b["tile"]) for b in self.buildings}
        self.ids.update({p["id"]: tuple(p["tile"]) for p in self.platforms})
        self.ids.update({m["id"]: tuple(m["tile"]) for m in self.monuments})

    def _cell(self, tile, geometry):
        if tile is not None:
            return tile
        from shapely.geometry import shape

        point = shape(geometry).centroid
        return self.frame.cell(point.x, point.y)

    def _add(self, tile, render, props):
        for feature in render.get("buildings", []):
            properties = dict(feature.get("properties") or {})
            properties.update((props.get("buildings", {}).get(feature["id"]) or {}).get("properties", {}))
            self.buildings.append(
                dict(
                    id=feature["id"],
                    tile=self._cell(tile, feature["geometry"]),
                    geometry=feature["geometry"],
                    properties=properties,
                )
            )
        for feature in render.get("geography", []):
            properties = dict(feature.get("properties") or {})
            properties.update((props.get("geography", {}).get(feature["id"]) or {}).get("properties", {}))
            if feature.get("context"):
                continue
            kind = properties.get("kind")
            if kind == "platform" or properties.get("platformVersion") or kind in MONUMENT_KINDS:
                coordinates = feature["geometry"]["coordinates"]
                if feature["geometry"]["type"] != "Point":
                    from shapely.geometry import shape

                    c = shape(feature["geometry"]).centroid
                    coordinates = [c.x, c.y]
                target = self.monuments if kind in MONUMENT_KINDS else self.platforms
                target.append(
                    dict(
                        id=feature["id"],
                        tile=self._cell(tile, feature["geometry"]),
                        point=coordinates[:2],
                        properties=properties,
                    )
                )
            elif kind in {"road", "bridge"} and properties.get("name"):
                cell = self._cell(tile, feature["geometry"])
                if properties["name"] not in self.roads[cell]:
                    from shapely.geometry import shape

                    point = (
                        shape(feature["geometry"]).interpolate(0.5, normalized=True)
                        if feature["geometry"]["type"] == "LineString"
                        else shape(feature["geometry"]).centroid
                    )
                    self.roads[cell][properties["name"]] = [point.x, point.y]


# ------------------------------------------------------------------------------------------------ adapters


def read_districts(path, field):
    from shapely.geometry import shape

    data = json.loads(Path(path).read_text())
    return sorted(
        ((f["properties"][field], shape(f["geometry"]).buffer(0)) for f in data["features"]),
        key=lambda d: d[0],
    )


def read_register_addresses(points_path, streets_path, numbers_path):
    """Every address point of the municipality file, labelled as harness/building_activity.registry_points does."""
    points = json.loads(Path(points_path).read_text())
    with Path(streets_path).open(encoding="utf-8-sig") as file:
        streets = {
            r["GAT_KODAS"]: (r["VARDAS_K"] + " " + r["TIPO_SANTRUMPA"]).strip()
            for r in csv.DictReader(file, delimiter="|")
        }
    selected = {}
    for feature in points["features"]:
        p = feature["properties"]
        selected[str(p["AOB_KODAS"])] = p
    labels = {}
    with Path(numbers_path).open(encoding="utf-8-sig") as file:
        for r in csv.DictReader(file, delimiter="|"):
            p = selected.get(r["AOB_KODAS"])
            if not p or not r["NR"] or str(p["GAT_KODAS"]) != r["GAT_KODAS"]:
                continue
            suffix = " K" + r["KORPUSO_NR"] if r["KORPUSO_NR"] else ""
            labels[r["AOB_KODAS"]] = r["NR"] + suffix
    out = []
    for key, p in sorted(selected.items()):
        street = streets.get(str(p["GAT_KODAS"]))
        if not street:
            continue
        number = labels.get(key)
        # E_KOORD/N_KOORD carry WGS84 degrees in this file (the X/Y fields are LKS94).
        out.append(
            dict(
                street=street,
                label=street + " " + number if number else None,
                lon=p["E_KOORD"],
                lat=p["N_KOORD"],
                record=key,
                date=p.get("formav_dat"),
                code=str(p["GAT_KODAS"]),
                locality=str(p.get("GYV_KODAS")),
            )
        )
    return out, sorted(set(streets.values()))


def read_register_buildings(path, labels_path):
    from pyproj import Transformer

    to_wgs84 = Transformer.from_crs(3346, 4326, always_xy=True)
    labels = {
        row["pask_tipas"]: row["pask_pav_i_en"] or row["pask_pav"]
        for row in json.loads(Path(labels_path).read_text())["_data"]
    }
    with ZipFile(path) as archive:
        (member,) = [n for n in archive.namelist() if n.endswith(".json")]
        data = json.loads(archive.read(member))
    if not data["crs"]["properties"]["name"].endswith(":3346"):
        raise ValueError("Unexpected building register CRS")
    out = []
    for feature in data["features"]:
        p = feature["properties"]
        x, y = feature["geometry"]["coordinates"][:2]
        lon, lat = to_wgs84.transform(x, y)
        out.append(
            dict(
                lon=lon,
                lat=lat,
                code=p.get("pask_tipas"),
                floors=p.get("aukstu_skaicius"),
                record=p.get("unikalus_nr"),
                date=p.get("formavimo_data"),
            )
        )
    return out, labels


def osm_extract(path, bbox, work, sha):
    """Named streets, address points and place nodes inside bbox from a .pbf; cached in work by the pbf checksum."""
    cache = (
        Path(work) / f"osm{OSM_EXTRACT_VERSION}-{sha[:16]}-{short_hash(canonical(list(bbox)).encode())}.json"
    )
    if cache.is_file():
        return json.loads(cache.read_text())
    import osmium
    from osmium.io import Reader

    west, south, east, north = bbox

    def inside(lon, lat):
        return west <= lon <= east and south <= lat <= north

    class Handler(osmium.SimpleHandler):
        def __init__(self):
            super().__init__()
            self.streets, self.addresses, self.places, self.tagged = [], [], [], []

        def keep(self, kind, element, lon, lat):
            tags = interesting_tags(element.tags)
            if tags:
                stamp = element.timestamp.isoformat()[:10] if element.timestamp else None
                self.tagged.append([kind, element.id, tags, lon, lat, stamp])

        def node(self, n):
            if not n.location.valid() or not inside(n.location.lon, n.location.lat):
                return
            tags = n.tags
            if tags.get("addr:housenumber") and (tags.get("addr:street") or tags.get("addr:place")):
                self.addresses.append(
                    [
                        tags.get("addr:street") or tags.get("addr:place"),
                        tags["addr:housenumber"],
                        round(n.location.lon, 7),
                        round(n.location.lat, 7),
                        tags.get("addr:city"),
                    ]
                )
            self.keep("node", n, round(n.location.lon, 7), round(n.location.lat, 7))
            if tags.get("place") in {
                "suburb",
                "quarter",
                "neighbourhood",
                "city_block",
                "village",
                "hamlet",
            } and tags.get("name"):
                self.places.append(
                    [tags["name"], tags["place"], round(n.location.lon, 7), round(n.location.lat, 7), n.id]
                )

        def way(self, w):
            tags = w.tags
            highway, name = tags.get("highway"), tags.get("name")
            number = tags.get("addr:housenumber")
            tagged = interesting_tags(tags)
            if not ((highway in STREET_HIGHWAYS and name) or number or tagged):
                return
            coords = [(round(n.lon, 7), round(n.lat, 7)) for n in w.nodes if n.location.valid()]
            if len(coords) < 2 or not any(inside(*c) for c in coords):
                return
            lon = round(sum(c[0] for c in coords) / len(coords), 7)
            lat = round(sum(c[1] for c in coords) / len(coords), 7)
            if highway in STREET_HIGHWAYS and name:
                oneway = (
                    tags.get("oneway") in {"yes", "1", "true", "-1"} or tags.get("junction") == "roundabout"
                )
                if tags.get("oneway") == "-1":
                    coords = coords[::-1]
                self.streets.append([w.id, name, highway, oneway, coords, tags.get("wikidata")])
            elif tagged:
                self.keep("way", w, lon, lat)
            if number and (tags.get("addr:street") or tags.get("addr:place")):
                self.addresses.append(
                    [
                        tags.get("addr:street") or tags.get("addr:place"),
                        number,
                        lon,
                        lat,
                        tags.get("addr:city"),
                    ]
                )

        def relation(self, r):
            if r.tags.get("type") in {"multipolygon", "building"} or r.tags.get("building"):
                self.keep("relation", r, None, None)

    handler = Handler()
    handler.apply_file(str(path), locations=True, idx="flex_mem")
    with Reader(str(path)) as reader:
        stamp = reader.header().get("osmosis_replication_timestamp") or None
    result = dict(
        timestamp=stamp,
        streets=sorted(handler.streets, key=lambda w: w[0]),
        places=sorted(handler.places),
        addresses=sorted(
            {
                (a[0], a[1], a[4] or ""): a
                for a in sorted(handler.addresses, key=lambda a: (a[0], a[1], a[4] or "", a[2], a[3]))
            }.values(),
            key=lambda a: (a[0], a[1], a[4] or ""),
        ),
        tagged=sorted(handler.tagged, key=lambda t: (t[0], t[1])),
    )
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_bytes(encoded(result))
    return result


def night_flags(trips, times, night=None):
    """(rule, {trip id: is night}). The feed's own route naming when the profile names it, else an hour window on
    the trip's first departure (clock time, so 24:30 in the feed is 00:30)."""
    night = night or {}
    if night.get("route_id_contains"):
        mark = night["route_id_contains"]
        return (
            f"routes whose feed route_id contains '{mark}' are night service",
            {t: mark in trip["route_id"] for t, trip in trips.items()},
        )
    start, end = (seconds(v + ":00") for v in night.get("window", NIGHT_WINDOW))
    return (
        f"trips whose first departure falls between {hhmm(start)} and {hhmm(end)} (clock time) are night service",
        {t: start <= times[t][0][3] % 86400 < end for t in trips},
    )


class Timetable:
    """One service day of a GTFS feed."""

    def __init__(self, path, day, night=None):
        self.day = day
        compact = day.replace("-", "")
        weekday = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")[
            __import__("datetime").date.fromisoformat(day).weekday()
        ]
        with ZipFile(path) as archive:

            def rows(name):
                if name not in archive.namelist():
                    return []
                return list(csv.DictReader(io.TextIOWrapper(archive.open(name), "utf-8-sig")))

            active = {
                r["service_id"]
                for r in rows("calendar.txt")
                if r[weekday] == "1" and r["start_date"] <= compact <= r["end_date"]
            }
            for r in rows("calendar_dates.txt"):
                if r["date"] == compact:
                    (active.add if r["exception_type"] == "1" else active.discard)(r["service_id"])
            self.routes = {r["route_id"]: r for r in rows("routes.txt")}
            self.trips = {r["trip_id"]: r for r in rows("trips.txt") if r["service_id"] in active}
            self.stops = {r["stop_id"]: r for r in rows("stops.txt")}
            times = defaultdict(list)
            for r in rows("stop_times.txt"):
                if r["trip_id"] in self.trips:
                    times[r["trip_id"]].append(
                        (
                            int(r["stop_sequence"]),
                            r["stop_id"],
                            seconds(r["arrival_time"] or r["departure_time"]),
                            seconds(r["departure_time"] or r["arrival_time"]),
                        )
                    )
            self.times = {k: sorted(v) for k, v in times.items()}
            used = {t["shape_id"] for t in self.trips.values() if t.get("shape_id")}
            shapes = defaultdict(list)
            for r in rows("shapes.txt"):
                if r["shape_id"] in used:
                    shapes[r["shape_id"]].append(
                        (int(r["shape_pt_sequence"]), float(r["shape_pt_lon"]), float(r["shape_pt_lat"]))
                    )
            self.shapes = {k: [(lon, lat) for _, lon, lat in sorted(v)] for k, v in shapes.items()}
        self.trips = {k: v for k, v in self.trips.items() if self.times.get(k)}
        self.night_rule, self.is_night = night_flags(self.trips, self.times, night)
        self.departures = Counter()
        self.stop_routes = defaultdict(set)
        self.stop_times = defaultdict(list)
        for trip_id, stops in self.times.items():
            route = self.routes[self.trips[trip_id]["route_id"]]
            for i, (_, stop, _, departure) in enumerate(stops):
                if i == len(stops) - 1:
                    continue  # the last stop of a trip is an arrival, not a departure
                self.departures[stop] += 1
                self.stop_routes[stop].add((route["route_short_name"], self.mode(route)))
                self.stop_times[stop].append((departure, trip_id))
        self.platforms = sorted(s for s in self.stops if self.departures[s] or s in self.stop_routes)

    @staticmethod
    def mode(route):
        return MODES.get(route["route_type"], "bus")


# ------------------------------------------------------------------------------------------------ computations


def service_split(entries, tt):
    """[(departure seconds, trip id)] -> {"day": {...}, "night": {...}} (docs/MUNICIPAL.md, stop `service`)."""
    out = {}
    for part, night in (("day", False), ("night", True)):
        times = sorted(d for d, t in entries if tt.is_night[t] == night)
        if not times:
            continue
        record = dict(first=hhmm(times[0]), last=hhmm(times[-1]), trips=len(times))
        if part == "day":
            record["last_after_midnight"] = times[-1] >= 86400
        else:
            record["routes"] = by_mode(
                {
                    (
                        tt.routes[tt.trips[t]["route_id"]]["route_short_name"],
                        tt.mode(tt.routes[tt.trips[t]["route_id"]]),
                    )
                    for d, t in entries
                    if tt.is_night[t]
                }
            )
        out[part] = record
    return out


def bearing(line, distance):
    a = line.interpolate(max(0.0, distance - 5))
    b = line.interpolate(min(line.length, distance + 5))
    return math.atan2(b.y - a.y, b.x - a.x)


class StreetKeys:
    """Street identity: the address register's street code where the register is the source ("rc-<code>"), else
    name plus locality ("osm-<name>|<locality>"). A name shared by several streets resolves to the street whose
    address points are nearest to the place asking (a way, a building, a scene road)."""

    def __init__(self, default_locality):
        self.default_locality = default_locality
        self.points = defaultdict(list)
        self.name_of, self.locality_of, self.code_of = {}, {}, {}
        self.keys_by_name = defaultdict(set)
        self.trees = {}

    def add(self, key, name, locality, xy=None, code=None):
        self.name_of[key], self.locality_of[key] = name, locality
        if code:
            self.code_of[key] = code
        self.keys_by_name[name].add(key)
        if xy is not None:
            self.points[key].append(xy)

    def finish(self):
        from shapely import STRtree, points

        for name, keys in self.keys_by_name.items():
            if len(keys) > 1:
                labels, coords = [], []
                for key in sorted(keys):
                    labels += [key] * len(self.points[key])
                    coords += self.points[key]
                self.trees[name] = (STRtree(points(coords)), labels)

    def resolve(self, name, xy):
        keys = self.keys_by_name.get(name)
        if not keys:
            key = f"osm-{name}|{self.default_locality}"
            self.add(key, name, self.default_locality)
            return key
        if len(keys) == 1 or name not in self.trees:
            return next(iter(keys))
        from shapely.geometry import Point

        tree, labels = self.trees[name]
        return labels[int(tree.nearest(Point(xy)))]


def street_network(osm, metric, boundary):
    """Named street ways in metres, clipped to the boundary, with a weight of 0.5 for one carriageway of a pair."""
    from shapely import STRtree
    from shapely.geometry import LineString

    ways = []
    for way_id, name, highway, oneway, coords, *_ in osm["streets"]:
        line = metric.geometry(LineString(coords))
        if boundary is not None:
            if not boundary.intersects(line):
                continue
            line = line.intersection(boundary)
        parts = (
            [line]
            if line.geom_type == "LineString"
            else [g for g in getattr(line, "geoms", []) if g.geom_type == "LineString"]
        )
        for part in parts:
            if part.length > 0:
                ways.append(dict(id=way_id, name=name, highway=highway, oneway=oneway, line=part, weight=1.0))
    by_name = defaultdict(list)
    for index, way in enumerate(ways):
        by_name[way["name"]].append(index)
    tree = STRtree([w["line"] for w in ways]) if ways else None
    for index, way in enumerate(ways):
        if not way["oneway"]:
            continue
        line = way["line"]
        middle = line.interpolate(0.5, normalized=True)
        own = bearing(line, line.length / 2)
        for other_index in tree.query(middle.buffer(DUAL_CARRIAGEWAY_M)):
            other = ways[int(other_index)]
            if other_index == index or other["name"] != way["name"] or not other["oneway"]:
                continue
            if other["line"].distance(middle) > DUAL_CARRIAGEWAY_M:
                continue
            theirs = bearing(other["line"], other["line"].project(middle))
            turn = abs((own - theirs + math.pi) % (2 * math.pi) - math.pi)
            if turn > math.radians(135):
                way["weight"] = 0.5
                break
    return ways, tree, by_name


def route_facts(tt, metric, date, source="gtfs"):
    from shapely.geometry import LineString

    by_route = defaultdict(list)
    for trip_id, trip in tt.trips.items():
        by_route[trip["route_id"]].append(trip_id)
    shape_length = {k: metric.geometry(LineString(v)).length for k, v in tt.shapes.items() if len(v) > 1}
    out, mode_of = {}, {}
    steps = list(range(0, SERIES_END_MIN + 1, STEP_MIN))
    city_series = defaultdict(lambda: [0] * len(steps))
    for route_id in sorted(by_route):
        route = tt.routes[route_id]
        mode = tt.mode(route)
        mode_of[route_id] = mode
        trips = by_route[route_id]
        directions = Counter(tt.trips[t].get("direction_id") or "0" for t in trips)
        main = sorted(directions, key=lambda d: (-directions[d], d))[0]
        main_trips = [t for t in trips if (tt.trips[t].get("direction_id") or "0") == main]
        patterns = Counter(tuple(s for _, s, _, _ in tt.times[t]) for t in main_trips)
        pattern = sorted(patterns, key=lambda p: (-patterns[p], p))[0]
        lengths = []
        for direction in sorted(directions):
            shapes = Counter(
                tt.trips[t].get("shape_id")
                for t in trips
                if (tt.trips[t].get("direction_id") or "0") == direction and tt.trips[t].get("shape_id")
            )
            if shapes:
                shape_id = sorted(shapes, key=lambda s: (-shapes[s], s))[0]
                if shape_id in shape_length:
                    lengths.append(shape_length[shape_id])
        starts = sorted(tt.times[t][0][3] for t in main_trips)
        gaps = defaultdict(list)
        for a, b in zip(starts, starts[1:]):
            gaps[str(a // 3600)].append((b - a) / 60)
        headway = {
            h: max(1, round(statistics.median(v)))
            for h, v in sorted(gaps.items(), key=lambda i: int(i[0]))
            if len(v) >= 1 and sum(1 for s in starts if s // 3600 == int(h)) >= 2
        }
        running = [
            tt.times[t][-1][2] - tt.times[t][0][3]
            for t in main_trips
            if tuple(s for _, s, _, _ in tt.times[t]) == pattern
        ]
        series = [0] * len(steps)
        for t in trips:
            start, end = tt.times[t][0][3] / 60, tt.times[t][-1][2] / 60
            for i, minute in enumerate(steps):
                if start <= minute < end:
                    series[i] += 1
        for i, value in enumerate(series):
            city_series[mode][i] += value
        name = lambda s: tt.stops[s]["stop_name"]
        method_shape = "length of the most used shape of each direction on the service date, the longer one"
        record = dict(
            ref=fact(route["route_short_name"], "Observed", source, date),
            mode=fact(mode, "Observed", source, date),
            name=fact(route.get("route_long_name") or None, "Observed", source, date),
            stops=fact(
                len(pattern), "Derived", source, date, "stops of the most used pattern of the main direction"
            ),
            ends=fact(
                [name(pattern[0]), name(pattern[-1])],
                "Derived",
                source,
                date,
                "first and last stop of the most used pattern of the main direction",
            ),
            trips=fact(len(trips), "Derived", source, date, "trips on the service date"),
            headway_by_hour=fact(
                headway,
                "Derived",
                source,
                date,
                "median minutes between departures from the start of the main direction, per hour",
            ),
            vehicles_out=fact(
                dict(step_min=STEP_MIN, start="00:00", counts=series),
                "Derived",
                source,
                date,
                "trips between their first departure and last arrival at each step",
            ),
        )
        if not record["name"]["value"]:
            del record["name"]
        record["service"] = fact(
            service_split([(tt.times[t][0][3], t) for t in trips], tt),
            "Derived",
            source,
            date,
            "first and last departure from the start of a trip, and trips, split by the "
            "night rule: " + tt.night_rule,
        )
        if lengths:
            record["length_m"] = fact(round(max(lengths)), "Derived", source, date, method_shape)
        if running:
            record["end_to_end_min"] = fact(
                round(statistics.median(running) / 60),
                "Derived",
                source,
                date,
                "median running time of the most used pattern",
            )
        out[route_id] = record
    # ranks within mode and overall
    for mode in sorted(set(mode_of.values())):
        ids = [r for r in out if mode_of[r] == mode]
        ref = lambda r: out[r]["ref"]["value"]
        trip_rank = ranked(
            ids, lambda r: out[r]["trips"]["value"], set_name=f"{mode} routes", by="trips", label=ref
        )
        for r in ids:
            out[r]["trips"]["rank"] = trip_rank[ref(r)]
        with_length = [r for r in ids if "length_m" in out[r]]
        length_rank = ranked(
            with_length,
            lambda r: out[r]["length_m"]["value"],
            set_name=f"{mode} routes",
            by="length_m",
            label=ref,
        )
        for r in with_length:
            out[r]["length_m"]["rank"] = length_rank[ref(r)]
    return out, mode_of, dict(city_series), steps


def assign_district(points_lonlat, districts):
    """districts: [(name, polygon in lon/lat)] -> list of names (None outside)."""
    from shapely import STRtree, points

    if not districts:
        return [None] * len(points_lonlat)
    tree = STRtree([d[1] for d in districts])
    pts = points(points_lonlat) if len(points_lonlat) else []
    out = [None] * len(points_lonlat)
    if len(points_lonlat):
        hits = tree.query(pts, predicate="within")
        for i, j in zip(hits[0].tolist(), hits[1].tolist()):
            if out[i] is None:
                out[i] = districts[j][0]
    return out


def assign_place(points_lonlat, places, metric):
    """Nearest mapped place node (OSM-only profile)."""
    from shapely import STRtree, points

    if not places or not len(points_lonlat):
        return [None] * len(points_lonlat)
    place_points = points(metric.points([(p[2], p[3]) for p in places]))
    tree = STRtree(place_points)
    nearest = tree.nearest(points(metric.points(points_lonlat)))
    return [places[int(j)][0] for j in nearest]


def floors_value(building):
    floors = building["properties"].get("floors")
    return int(floors) if isinstance(floors, (int, float)) and floors > 0 else None


def by_mode(pairs):
    """[(ref, mode)] -> {mode: [refs]} in a natural order (numbers first, then by length and text)."""
    out = defaultdict(list)
    for ref, mode in pairs:
        if ref not in out[mode]:
            out[mode].append(ref)
    return {m: sorted(v, key=lambda r: (len(r), r)) for m, v in sorted(out.items())}


def street_of(label, street_names):
    """Longest known street name that the address label starts with, followed by the house number."""
    words = label.split(" ")
    for cut in range(len(words) - 1, 0, -1):
        name = " ".join(words[:cut])
        if name in street_names:
            return name
    return None


def outbuilding(props, area, date):
    """Garages, sheds, canopies, kiosks and footprints under 60 m² (game/README.md)."""
    kind = props.get("building_type") or props.get("activity", {}).get("mappedType")
    if kind in OUTBUILDING_TYPES:
        return fact(dict(reason=kind), "Observed", "osm", props.get("activity", {}).get("date") or date)
    if area < OUTBUILDING_AREA_M2:
        return fact(
            dict(reason="area", area_m2=round(area, 1)),
            "Derived",
            "osm",
            date,
            f"footprint under {OUTBUILDING_AREA_M2} m²",
        )
    return None


def join_addresses(shapes_m, addresses, outs, ids):
    """Address steps 2 and 3 of game/README.md on metric footprints.

    Step 2: a main building without an address inherits the address of a touching addressed footprint (within
    0.5 m, one hop, the longest shared edge wins). Step 3: a building still without an address gets the nearest
    building with an own or inherited address within 25 m as a place ("beside"). Outbuildings never inherit.
    """
    from shapely import STRtree

    tree = STRtree(shapes_m)
    inherited = [None] * len(shapes_m)
    join_addresses.outbuildings_touching = 0
    for i, footprint in enumerate(shapes_m):
        if addresses[i]:
            continue
        if outs[i]:
            join_addresses.outbuildings_touching += any(
                j != i and addresses[j] and footprint.distance(shapes_m[j]) <= TOUCH_M
                for j in tree.query(footprint.buffer(TOUCH_M)).tolist()
            )
            continue
        best = None
        for j in tree.query(footprint.buffer(TOUCH_M)).tolist():
            if j == i or not addresses[j] or footprint.distance(shapes_m[j]) > TOUCH_M:
                continue
            shared = footprint.boundary.intersection(shapes_m[j].buffer(TOUCH_M + 0.1)).length
            key = (round(shared, 3), -j)
            if best is None or key > best[0]:
                best = (key, j)
        if best:
            j = best[1]
            inherited[i] = fact(
                addresses[j]["value"],
                "Derived",
                addresses[j]["source"],
                addresses[j]["date"],
                f"footprint touching an addressed footprint ({TOUCH_M} m)",
                via=ids[j],
            )
    any_address = [a or h for a, h in zip(addresses, inherited)]
    beside = [None] * len(shapes_m)
    for i, footprint in enumerate(shapes_m):
        if any_address[i]:
            continue
        best = None
        for j in tree.query(footprint.buffer(BESIDE_M)).tolist():
            if j == i or not any_address[j]:
                continue
            d = footprint.distance(shapes_m[j])
            if d <= BESIDE_M and (best is None or (d, j) < best):
                best = (d, j)
        if best:
            d, j = best
            beside[i] = fact(
                dict(address=any_address[j]["value"], id=ids[j], distance_m=round(d)),
                "Derived",
                any_address[j]["source"],
                any_address[j]["date"],
                f"nearest addressed building within {BESIDE_M} m (a place, not an address)",
            )
    return inherited, beside


def build_facts(config, scene, sources, cache, work, *, log=print, allow_network=False):
    """Compute every automatic fact. Returns (things by tile, streets by tile, routes, city, measures)."""
    from shapely import STRtree, points
    from shapely.geometry import shape

    adapters = config["adapters"]
    profile_register = "addresses" in adapters
    metric = Metric(scene.origin)
    inventory = json.loads(reference(config, config["inventory"]).read_text())
    day = config.get("service_date") or inventory["service_date"]
    from . import city_defaults as defaults
    inv = {key: {**defaults.FACT_SOURCES.get(key, {}), **record}
           for key, record in inventory["sources"].items()}
    timer = {}
    started = time.perf_counter()

    # --- sources
    osm_path = sources.add(
        "osm",
        inv["osm"]["key"],
        name=inv["osm"].get("name", "OpenStreetMap"),
        licence=inv["osm"].get("terms", "ODbL 1.0, © OpenStreetMap contributors"),
        crs="EPSG:4326",
        cadence=inv["osm"].get("cadence", "not recorded"),
    )
    gtfs_path = sources.add(
        "gtfs",
        inv["gtfs"]["key"],
        name=inv["gtfs"].get("name", "Transit timetable (GTFS)"),
        licence=inv["gtfs"]["terms"],
        licence_status=inv["gtfs"].get("terms_status", "review required"),
        crs="EPSG:4326",
        cadence="not stated",
    )
    sources.add_local(
        "scene",
        name="Built scene (counted on this map)",
        licence="project output",
        path=scene.path,
        sha256=scene.sha256,
        url=None,
    )
    bounds_bbox = config.get("bounds") or inventory["bbox"]
    osm = osm_extract(osm_path, bounds_bbox, work, sources.entries["osm"]["sha256"])
    osm_date = (osm["timestamp"] or sources.entries["osm"]["retrieved"] or "")[:10]
    sources.entries["osm"]["snapshot"] = osm_date
    timer["osm_extract_s"] = round(time.perf_counter() - started, 1)

    districts, boundary_lonlat = [], None
    district_source, district_date, district_method = None, None, None
    if adapters.get("districts", {}).get("kind") == "polygons":
        spec = adapters["districts"]
        path = sources.add(
            "districts",
            inv[spec.get("source", "districts")]["key"],
            name=spec.get("name", "Municipal district polygons"),
            licence=inv[spec.get("source", "districts")]["terms"],
            licence_status="not verified: no licence in layer metadata",
            crs="EPSG:4326",
        )
        districts = read_districts(path, spec["name_field"])
        from shapely.ops import unary_union

        boundary_lonlat = unary_union([d[1] for d in districts])
        district_source, district_date = "districts", sources.entries["districts"]["retrieved"]
        district_method = "point in district polygon"
        sources.count("districts", "districts", len(districts))
    places = [
        p
        for p in osm["places"]
        if p[1] in set(adapters.get("districts", {}).get("place_kinds", ["suburb", "quarter"]))
    ]
    if adapters.get("districts", {}).get("kind") == "osm-places":
        district_source, district_date = "osm", osm_date
        district_method = (
            "nearest mapped place node ("
            + "/".join(adapters["districts"].get("place_kinds", ["suburb", "quarter"]))
            + ")"
        )

    def districts_of(lonlat):
        if district_source == "districts":
            return assign_district(lonlat, districts)
        if district_source == "osm":
            return assign_place(lonlat, places, metric)
        return [None] * len(lonlat)

    from shapely.geometry import box

    boundary = metric.geometry(boundary_lonlat if boundary_lonlat is not None else box(*bounds_bbox))
    bounds_label = "municipality" if boundary_lonlat is not None else "configured bounds"

    # --- addresses (city-wide denominators) and street identity
    localities = config.get("localities", {})
    default_locality = config.get("default_locality", "")
    keys = StreetKeys(default_locality)
    if profile_register:
        spec = adapters["addresses"]
        files = spec["keys"]
        paths = [
            sources.add(
                "rc-addresses" if i == 0 else f"rc-addresses-{name}",
                files[name],
                name="Address Register, Centre of Registers" + ("" if i == 0 else f" ({name})"),
                licence="CC BY 4.0",
                crs="EPSG:3346 (points also carry WGS84 degrees)",
                licence_status="recorded by the project; cadence and licence not re-verified",
            )
            for i, name in enumerate(("points", "streets", "numbers"))
        ]
        register, register_streets = read_register_addresses(*paths)
        address_source = ["rc-addresses"]
        address_date = (
            max((a["date"] or "") for a in register) or sources.entries["rc-addresses"]["retrieved"]
        )
        city_addresses = [
            dict(
                street=a["street"],
                key="rc-" + a["code"],
                code=a["code"],
                locality=localities.get(a["locality"], a["locality"]),
                label=a["label"],
                lon=a["lon"],
                lat=a["lat"],
            )
            for a in register
        ]
        sources.count("rc-addresses", "address_points", len(register))
        address_method = "register points"
        locality_method = "locality code of its register points, named in the area profile"
    else:
        address_source = ["osm"]
        address_date = osm_date
        city_addresses = [
            dict(
                street=s,
                key=f"osm-{s}|{c or default_locality}",
                code=None,
                locality=c or default_locality,
                label=f"{s} {n}",
                lon=lon,
                lat=lat,
            )
            for s, n, lon, lat, c in osm["addresses"]
        ]
        address_method = (
            "OSM address points (nodes and building centroids, one per street, number and locality)"
        )
        locality_method = "addr:city of its OSM address points, else the area profile's default"
    address_xy = metric.points([(a["lon"], a["lat"]) for a in city_addresses])
    for a, xy in zip(city_addresses, address_xy):
        keys.add(a["key"], a["street"], a["locality"], (float(xy[0]), float(xy[1])), a["code"])
    keys.finish()
    street_names_known = set(keys.keys_by_name)
    address_district = districts_of([(a["lon"], a["lat"]) for a in city_addresses])
    for a, d in zip(city_addresses, address_district):
        a["district"] = d
    per_street = Counter(a["key"] for a in city_addresses)
    per_name = Counter(a["street"] for a in city_addresses)
    street_districts = defaultdict(Counter)
    locality_districts = defaultdict(Counter)
    for a in city_addresses:
        if a["district"]:
            street_districts[a["key"]][a["district"]] += 1
            locality_districts[a["locality"]][a["district"]] += 1
    shared_names = {
        n: sorted(k for k in ks if per_street.get(k))
        for n, ks in keys.keys_by_name.items()
        if len([k for k in ks if per_street.get(k)]) > 1
    }
    timer["addresses_s"] = round(time.perf_counter() - started, 1)

    # --- building register (floors yardstick)
    register_floors = None
    if "buildings" in adapters:
        spec = adapters["buildings"]
        path = sources.add(
            "rc-buildings",
            spec["key"],
            name="Building register points, Centre of Registers",
            licence="CC BY 4.0",
            crs="EPSG:3346",
            licence_status="recorded by the project; cadence and licence not re-verified",
        )
        labels_path = sources.add(
            "rc-purposes", spec["labels_key"], name="Registered purpose classifier", licence="CC BY 4.0"
        )
        registered, purpose_labels = read_register_buildings(path, labels_path)
        sources.count("rc-buildings", "building_points", len(registered))
        reg_district = districts_of([(b["lon"], b["lat"]) for b in registered])
        register_floors = defaultdict(Counter)
        district_buildings = Counter()
        for b, d in zip(registered, reg_district):
            if d is None:
                continue
            district_buildings[d] += 1
            if isinstance(b["floors"], int) and b["floors"] > 0:
                register_floors[(d, b["code"])][b["floors"]] += 1
        register_date = max((b["date"] or "") for b in registered)
    timer["buildings_register_s"] = round(time.perf_counter() - started, 1)

    # --- timetable
    tt = Timetable(gtfs_path, day, config.get("night"))
    sources.count("gtfs", "routes", len({t["route_id"] for t in tt.trips.values()}))
    sources.count("gtfs", "trips", len(tt.trips))
    sources.count("gtfs", "platforms", len(tt.platforms))
    sources.entries["gtfs"]["service_date"] = day
    routes, mode_of, city_series, steps = route_facts(tt, metric, day)
    timer["timetable_s"] = round(time.perf_counter() - started, 1)

    # --- streets
    ways, way_tree, by_name = street_network(osm, metric, boundary)
    street_length = defaultdict(float)
    street_wikidata = defaultdict(Counter)
    wikidata_of_way = {w[0]: w[5] for w in osm["streets"] if len(w) > 5 and w[5]}
    for w in ways:
        middle = w["line"].interpolate(0.5, normalized=True)
        w["key"] = keys.resolve(w["name"], (middle.x, middle.y))
        street_length[w["key"]] += w["line"].length * w["weight"]
        if wikidata_of_way.get(w["id"]):
            street_wikidata[w["key"]][wikidata_of_way[w["id"]]] += 1
    sources.count("osm", "named_street_ways", len(ways))
    platform_ids = tt.platforms
    platform_xy = metric.points(
        [(float(tt.stops[s]["stop_lon"]), float(tt.stops[s]["stop_lat"])) for s in platform_ids]
    )
    platform_points = points(platform_xy)
    platform_tree = STRtree(platform_points)
    stop_street = {}
    if way_tree is not None:
        hits = way_tree.query_nearest(platform_points, max_distance=STOP_STREET_M, all_matches=False)
        for i, j in zip(hits[0].tolist(), hits[1].tolist()):
            stop_street[platform_ids[i]] = ways[j]["key"]
    stops_per_street = Counter(stop_street.values())
    # routes along streets from shapes
    import numpy as np
    from shapely import line_interpolate_point
    from shapely.geometry import LineString

    run = defaultdict(lambda: defaultdict(float))
    shape_routes = defaultdict(set)
    for t in tt.trips.values():
        if t.get("shape_id"):
            shape_routes[t["shape_id"]].add(t["route_id"])
    for shape_id in sorted(shape_routes):
        coords = tt.shapes.get(shape_id)
        if not coords or len(coords) < 2 or way_tree is None:
            continue
        line = metric.geometry(LineString(coords))
        samples = line_interpolate_point(line, np.arange(0, line.length, ROUTE_SAMPLE_M))
        hits = way_tree.query_nearest(samples, max_distance=ROUTE_ON_STREET_M, all_matches=False)
        along = Counter(ways[j]["key"] for j in hits[1].tolist())
        for route_id in shape_routes[shape_id]:
            for key, n in along.items():
                run[key][route_id] = max(run[key][route_id], n * ROUTE_SAMPLE_M)
    street_routes = {}
    for key, per_route in run.items():
        need = min(ROUTE_MIN_RUN_M, 0.5 * street_length.get(key, 0) or ROUTE_MIN_RUN_M)
        chosen = sorted(
            (routes[r]["ref"]["value"], mode_of[r]) for r, metres in per_route.items() if metres >= need
        )
        if chosen:
            street_routes[key] = chosen
    timer["streets_s"] = round(time.perf_counter() - started, 1)

    street_keys = sorted(set(street_length) | set(per_street))
    shown = lambda k: keys.name_of[k]
    length_rank = ranked(
        [k for k in street_length if street_length[k] > 0],
        lambda k: round(street_length[k]),
        set_name="named streets",
        by="length_m",
        label=lambda k: k,
        display=shown,
    )
    address_rank = ranked(
        list(per_street),
        lambda k: per_street[k],
        set_name="streets with addresses",
        by="addresses",
        label=lambda k: k,
        display=shown,
    )
    streets = {}
    for key in street_keys:
        own = "rc-addresses" if key.startswith("rc-") else "osm"
        own_date = address_date if key.startswith("rc-") else osm_date
        record = dict(
            name=fact(keys.name_of[key], "Observed", own, own_date, record=keys.code_of.get(key)),
            locality=fact(
                keys.locality_of[key],
                "Derived",
                own,
                own_date,
                locality_method if per_street.get(key) else "the area profile's default locality",
            ),
        )
        if street_length.get(key, 0) > 0:
            record["length_m"] = fact(
                round(street_length[key]),
                "Derived",
                "osm",
                osm_date,
                "length of the named OSM ways in the "
                + bounds_label
                + "; a pair of parallel one-way carriageways counted once; a name shared by "
                "several streets goes to the street whose addresses are nearest",
                rank=length_rank[key],
            )
        if per_street.get(key):
            record["addresses"] = fact(
                per_street[key],
                "Derived",
                address_source,
                address_date,
                address_method
                + (" per street code" if key.startswith("rc-") else " per street name and locality"),
                rank=address_rank[key],
            )
            if street_districts.get(key):
                record["districts"] = fact(
                    sorted(street_districts[key], key=lambda d: (-street_districts[key][d], d)),
                    "Derived",
                    address_source + [district_source],
                    address_date,
                    "districts of its address points, most addresses first",
                )
        if stops_per_street.get(key):
            record["stops"] = fact(
                stops_per_street[key],
                "Derived",
                ["gtfs", "osm"],
                day,
                f"platforms whose nearest named street within {STOP_STREET_M} m is this one",
            )
        if street_routes.get(key):
            record["routes"] = fact(
                by_mode(street_routes[key]),
                "Derived",
                ["gtfs", "osm"],
                day,
                f"route shapes within {ROUTE_ON_STREET_M} m of the street for at least "
                f"{ROUTE_MIN_RUN_M} m (or half a shorter street)",
            )
        if street_wikidata.get(key):
            top = sorted(street_wikidata[key], key=lambda q: (-street_wikidata[key][q], q))[0]
            record["wikidata"] = fact(
                top,
                "Observed",
                "osm",
                osm_date,
                "wikidata tag of its OSM ways, the most common when they differ",
            )
        streets[key] = record

    # --- stops (scene platforms)
    stop_facts, renamed = {}, []
    for p in scene.platforms:
        props = p["properties"]
        gtfs_id = props.get("gtfsId")
        stop = None
        if gtfs_id and gtfs_id in tt.stops:
            stop = fact(dict(stop=gtfs_id, match="scene"), "Observed", "gtfs", day, record=gtfs_id)
        else:
            xy = metric.points([p["point"]])
            j = platform_tree.nearest(points(xy)[0])
            if j is not None:
                distance = float(np.hypot(*(platform_xy[int(j)] - xy[0])))
                if distance <= STOP_MATCH_M:
                    gtfs_id = platform_ids[int(j)]
                    stop = fact(
                        dict(
                            stop=gtfs_id, match=f"nearest within {STOP_MATCH_M} m", distance_m=round(distance)
                        ),
                        "Derived",
                        "gtfs",
                        day,
                        "nearest platform of the feed to the scene platform",
                        record=gtfs_id,
                    )
        if not stop:
            continue
        record = dict(stop=stop, name=fact(tt.stops[gtfs_id]["stop_name"], "Observed", "gtfs", day))
        scene_name = props.get("name")
        if scene_name:
            record["name_in_scene"] = fact(
                scene_name,
                "Observed",
                "osm" if props.get("osmId") else "scene",
                (props.get("sourceTimestamp") or osm_date)[:10],
                record=f"{props.get('osmType', 'node')}/{props['osmId']}" if props.get("osmId") else None,
            )
            if scene_name != record["name"]["value"]:
                renamed.append(
                    dict(
                        id=p["id"],
                        name_in_scene=scene_name,
                        name=record["name"]["value"],
                        stop=gtfs_id,
                        match=stop["value"]["match"],
                    )
                )
        if tt.departures.get(gtfs_id):
            record["routes"] = fact(by_mode(tt.stop_routes[gtfs_id]), "Observed", "gtfs", day)
            record["departures"] = fact(
                tt.departures[gtfs_id],
                "Derived",
                "gtfs",
                day,
                "departures on the service date, day and night",
            )
            record["service"] = fact(
                service_split(tt.stop_times[gtfs_id], tt),
                "Derived",
                "gtfs",
                day,
                "departures of the service day split by the night rule: " + tt.night_rule,
            )
        here = metric.points([(float(tt.stops[gtfs_id]["stop_lon"]), float(tt.stops[gtfs_id]["stop_lat"]))])[
            0
        ]
        near = []
        for j in sorted(
            platform_tree.query(points([here])[0].buffer(NEAREST_STOPS_M)).tolist(),
            key=lambda j: float(np.hypot(*(platform_xy[j] - here))),
        ):
            name = tt.stops[platform_ids[j]]["stop_name"]
            if name == record["name"]["value"] or any(n["name"] == name for n in near):
                continue
            near.append(dict(name=name, distance_m=round(float(np.hypot(*(platform_xy[j] - here))))))
            if len(near) == 3:
                break
        if near:
            record["nearest_stops"] = fact(
                near,
                "Derived",
                "gtfs",
                day,
                f"other stop names within {NEAREST_STOPS_M} m, nearest platform of each",
            )
        stop_facts[p["id"]] = record
    departure_rank = ranked(
        [s for s in platform_ids if tt.departures[s]],
        lambda s: tt.departures[s],
        set_name="platforms",
        by="departures",
        label=lambda s: s,
    )
    for record in stop_facts.values():
        if "departures" in record:
            record["departures"]["rank"] = departure_rank[record["stop"]["value"]["stop"]]

    # --- buildings
    buildings = scene.buildings
    shapes_lonlat = [shape(b["geometry"]) for b in buildings]
    shapes_m = [metric.geometry(g).buffer(0) for g in shapes_lonlat]
    centroids = [g.centroid for g in shapes_lonlat]
    building_district = districts_of([(c.x, c.y) for c in centroids])
    known_streets = set(street_names_known)

    def own_address(b):
        records = b["properties"].get("activity", {}).get("addresses", [])
        if not profile_register:
            records = [r for r in records if "openstreetmap.org" in (r.get("source") or "")]
        if not records:
            return None
        first = records[0]
        labels = sorted({r["label"] for r in records})
        register = bool(
            first.get("source") and first["source"] in {
                config.get("building_register", {}).get("url"), defaults.ADDRESS_SOURCE
            }
        )
        if register:
            return fact(
                first["label"],
                "Observed",
                "rc-addresses",
                first.get("date") or address_date,
                "register point inside exactly one footprint",
                record=first.get("record"),
                count=len(labels) if len(labels) > 1 else None,
            )
        method = (
            "OSM address tags on the footprint"
            if first.get("evidence") == "Mapped"
            else "OSM address point inside exactly one footprint"
        )
        return fact(
            first["label"],
            "Observed",
            "osm",
            first.get("date") or osm_date,
            method,
            count=len(labels) if len(labels) > 1 else None,
        )

    addresses = [own_address(b) for b in buildings]
    areas = [b["properties"].get("footprint_area_m2") or g.area for b, g in zip(buildings, shapes_m)]
    outs = [outbuilding(b["properties"], a, osm_date) for b, a in zip(buildings, areas)]
    inherited, beside = join_addresses(shapes_m, addresses, outs, [b["id"] for b in buildings])
    # nearest stop and street
    centroid_xy = metric.points([(c.x, c.y) for c in centroids])
    nearest = platform_tree.query_nearest(points(centroid_xy), all_matches=False)
    nearest_stop = {}
    for i, j in zip(nearest[0].tolist(), nearest[1].tolist()):
        s = platform_ids[j]
        nearest_stop[i] = fact(
            dict(
                name=tt.stops[s]["stop_name"],
                stop=s,
                distance_m=round(float(np.hypot(*(platform_xy[j] - centroid_xy[i])))),
                routes=by_mode(tt.stop_routes[s]),
            ),
            "Derived",
            "gtfs",
            day,
            "straight line from the footprint centroid",
            record=s,
        )
    near_street = {}
    if way_tree is not None:
        hits = way_tree.query_nearest(
            shapes_m, max_distance=STREET_NEAR_M, return_distance=True, all_matches=False
        )
        (rows, cols), dist = hits
        for i, j, d in zip(rows.tolist(), cols.tolist(), dist.tolist()):
            near_street[i] = (ways[j]["name"], ways[j]["key"], d)
    things = defaultdict(dict)
    map_floors = []
    for i, b in enumerate(buildings):
        props = b["properties"]
        activity = props.get("activity", {})
        record = {}
        element_date = (activity.get("date") or osm_date)[:10]
        if activity.get("mappedName"):
            record["name"] = fact(activity["mappedName"], "Observed", "osm", element_date)
        address = addresses[i] or inherited[i]
        if address:
            record["address"] = address
        elif beside[i]:
            record["beside"] = beside[i]
        if outs[i]:
            record["outbuilding"] = outs[i]
        names = []
        for unit in activity.get("premises", []):
            if unit.get("name") and unit["name"] not in names and unit["name"] != activity.get("mappedName"):
                names.append(unit["name"])
        if names:
            dates = sorted(
                u.get("date") or element_date for u in activity.get("premises", []) if u.get("name")
            )
            record["inside"] = fact(names[:3], "Observed", "osm", dates[-1])
        if activity.get("condition") in {"abandoned", "unused", "under construction", "ruined"}:
            record["state"] = fact(
                activity["condition"],
                "Observed",
                "osm",
                element_date,
                method=activity.get("conditionEvidence"),
            )
        floors = floors_value(b)
        if floors:
            source_text = props.get("floors_source") or ""
            floor_source = "rc-buildings" if source_text.startswith(defaults.REGISTER_PREFIX) else "osm"
            if floor_source == "rc-buildings" and "rc-buildings" not in sources.entries:
                floor_source = "scene"
            value = dict(floors=floors)
            sources_used = [floor_source]
            method = None
            codes = {r.get("code") for r in activity.get("registeredPurposes", [])}
            if register_floors is not None and building_district[i] and len(codes) == 1:
                code = codes.pop()
                counts = register_floors.get((building_district[i], code))
                if counts and counts.get(floors):
                    value.update(
                        like=counts[floors],
                        of=sum(counts.values()),
                        purpose=purpose_labels.get(code),
                        district=building_district[i],
                    )
                    sources_used = sorted({floor_source, "rc-buildings", district_source})
                    method = (
                        "yardstick: register buildings of the same purpose in the same district "
                        "with the same storey count"
                    )
            floor_date = register_date if floor_source == "rc-buildings" else element_date
            record["floors"] = fact(
                value,
                "Observed",
                sources_used[0] if len(sources_used) == 1 else sources_used,
                floor_date,
                method,
            )
            map_floors.append((floors, b["id"], (address or {}).get("value")))
        street = None
        if address:
            name = street_of(address["value"], known_streets)
            if name:
                key = keys.resolve(name, (float(centroid_xy[i][0]), float(centroid_xy[i][1])))
                shared = len(keys.keys_by_name[name]) > 1
                method = "street of the address" if address["status"] == "Derived" else None
                if shared:
                    method = (
                        method + "; " if method else ""
                    ) + "the name is shared, the street whose addresses are nearest"
                street = fact(
                    dict(name=name, key=key), address["status"], address["source"], address["date"], method
                )
        if not street and i in near_street:
            name, key, d = near_street[i]
            street = fact(
                dict(name=name, key=key, distance_m=round(d)),
                "Derived",
                "osm",
                osm_date,
                f"nearest named street within {STREET_NEAR_M} m of the footprint",
            )
        if street:
            record["street"] = street
        if not (outs[i] and not address):
            record["nearest_stop"] = nearest_stop[i]
        if building_district[i]:
            record["district"] = fact(
                dict(name=building_district[i]),
                "Derived",
                district_source,
                district_date,
                "footprint centroid: " + district_method,
            )
        things[tuple(b["tile"])][b["id"]] = record
    for p in scene.platforms:
        if p["id"] in stop_facts:
            things[tuple(p["tile"])][p["id"]] = stop_facts[p["id"]]
    # --- OSM tags already in the extract (religion, operator, artist, inscription, ..., wikidata, ref:lt:kpd)
    from .city_facts_sources import osm_tag_facts

    tag_facts, tag_measures = osm_tag_facts(osm.get("tagged", []), scene, metric, osm_date, fact)
    tile_of_thing = {b["id"]: tuple(b["tile"]) for b in buildings}
    tile_of_thing.update({p["id"]: tuple(p["tile"]) for p in scene.platforms if p["id"] in stop_facts})
    for m in scene.monuments:
        record = {}
        if m["properties"].get("name"):
            record["name"] = fact(
                m["properties"]["name"],
                "Observed",
                "osm",
                (m["properties"].get("sourceTimestamp") or osm_date)[:10],
            )
        if record or m["id"] in tag_facts:
            things[tuple(m["tile"])][m["id"]] = record
            tile_of_thing[m["id"]] = tuple(m["tile"])
    for thing_id, record in tag_facts.items():
        if thing_id in tile_of_thing:
            kind = thing_kind(thing_id, {})
            things[tile_of_thing[thing_id]][thing_id].update(
                {k: v for k, v in record.items() if k in KEYS[kind]}
            )
    timer["things_s"] = round(time.perf_counter() - started, 1)

    # --- streets per tile: names on scene roads and on addresses in the tile
    tile_streets, tile_names = defaultdict(dict), defaultdict(dict)
    for tile in set(things) | set(scene.roads):
        wanted = set()
        for name, point in sorted(scene.roads.get(tile, {}).items()):
            xy = metric.points([point])[0]
            key = keys.resolve(name, (float(xy[0]), float(xy[1])))
            if key in streets:
                tile_names[tile][name] = key
                wanted.add(key)
        for record in things.get(tile, {}).values():
            if "street" in record:
                wanted.add(record["street"]["value"]["key"])
        for key in sorted(wanted):
            if key in streets:
                tile_streets[tile][key] = streets[key]

    # --- Wikidata, for items linked by the OSM wikidata tag on scene things and on streets shown in a tile
    wikidata_measures = None
    if "wikidata" in adapters:
        from .city_facts_sources import WIKIDATA_ENDPOINT, WIKIDATA_LICENCE, fetch_wikidata, wikidata_facts

        linked = defaultdict(list)
        for tile, records in things.items():
            for thing_id, record in records.items():
                if "wikidata" in record:
                    linked[record["wikidata"]["value"]].append((thing_kind(thing_id, record), record))
        shown_streets = {k: streets[k] for records in tile_streets.values() for k in records}
        for key, record in sorted(shown_streets.items()):
            if "wikidata" in record:
                linked[record["wikidata"]["value"]].append(("street", record))
        items, batches = fetch_wikidata(
            sorted(linked),
            cache,
            allow_network=allow_network,
            log=log,
            supplemental=adapters["wikidata"].get("supplemental_ids", ()),
        )
        retrieved = max((b["retrieved"] for b in batches), default=None)
        provider = (
            "Wikidata Query Service and EntityData"
            if any(b.get("url") for b in batches)
            else "Wikidata Query Service"
        )
        sources.add_local(
            "wikidata",
            name=provider,
            licence=WIKIDATA_LICENCE,
            url=WIKIDATA_ENDPOINT,
            retrieved=retrieved,
            batches=batches,
            sha256=hashlib.sha256("".join(b["sha256"] for b in batches).encode()).hexdigest(),
        )
        sources.count("wikidata", "items", len(items))
        held, per_property = [], Counter()
        for qid, users in sorted(linked.items()):
            for kind, record in users:
                values, kept = wikidata_facts(
                    qid, items[qid], items[qid].get("retrieved", retrieved), fact, kind=kind
                )
                for key, value in values.items():
                    if key in KEYS[kind] and key not in record:
                        record[key] = value
                        per_property[f"{kind}.{key}"] += 1
                if kept:
                    held.append(
                        dict(
                            kept,
                            kind=kind,
                            name=(record.get("name") or {}).get("value"),
                            address=(record.get("address") or {}).get("value"),
                        )
                    )
        wikidata_measures = dict(
            items=len(items),
            linked_things=sum(len(u) for u in linked.values()),
            batches=len(batches),
            per_property=dict(sorted(per_property.items())),
            held_for_review=held,
        )

    # --- districts and city
    district_names = sorted({d for d in address_district if d})
    platform_district = districts_of(
        [(float(tt.stops[s]["stop_lon"]), float(tt.stops[s]["stop_lat"])) for s in platform_ids]
    )
    per_district = Counter(a["district"] for a in city_addresses if a["district"])
    streets_in_district = defaultdict(set)
    for a in city_addresses:
        if a["district"]:
            streets_in_district[a["district"]].add(a["key"])
    platforms_in_district = Counter(d for d in platform_district if d)
    rank_addr = ranked(
        district_names, lambda d: per_district[d], set_name="districts", by="addresses", label=lambda d: d
    )
    rank_str = ranked(
        district_names,
        lambda d: len(streets_in_district[d]),
        set_name="districts",
        by="streets",
        label=lambda d: d,
    )
    rank_plat = ranked(
        district_names,
        lambda d: platforms_in_district[d],
        set_name="districts",
        by="platforms",
        label=lambda d: d,
    )
    district_facts = {}
    for d in district_names:
        record = dict(
            addresses=fact(
                per_district[d],
                "Derived",
                address_source + [district_source],
                address_date,
                address_method + ": " + district_method,
                rank=rank_addr[d],
            ),
            streets=fact(
                len(streets_in_district[d]),
                "Derived",
                address_source + [district_source],
                address_date,
                "distinct streets of its address points",
                rank=rank_str[d],
            ),
            platforms=fact(
                platforms_in_district[d],
                "Derived",
                ["gtfs", district_source],
                day,
                "platforms in use on the service date: " + district_method,
                rank=rank_plat[d],
            ),
        )
        if register_floors is not None and district_source == "districts":
            record["buildings_registered"] = fact(
                district_buildings[d],
                "Derived",
                ["rc-buildings", "districts"],
                register_date,
                "register building points in district polygon",
            )
        district_facts[d] = record

    city = {}
    city["addresses"] = fact(
        len(city_addresses),
        "Derived",
        address_source,
        address_date,
        address_method + " in the " + bounds_label,
    )
    city["streets_with_addresses"] = fact(
        len(per_street),
        "Derived",
        address_source,
        address_date,
        "distinct streets of address points (street codes in the register, name and locality otherwise)",
    )
    city["single_address_streets"] = fact(
        sum(1 for v in per_street.values() if v == 1),
        "Derived",
        address_source,
        address_date,
        "streets with exactly one address point",
    )
    if per_street:
        top = sorted(per_street, key=lambda n: (-per_street[n], n))[0]
        city["most_addresses_street"] = fact(
            dict(name=keys.name_of[top], key=top, addresses=per_street[top]),
            "Derived",
            address_source,
            address_date,
            "street with the most address points",
        )
    used = [s for s in platform_ids if tt.departures[s]]
    city["platforms"] = fact(
        len(used), "Derived", "gtfs", day, "platforms with a departure on the service date"
    )
    names = Counter()
    for s in used:
        names[tt.stops[s]["stop_name"]] += tt.departures[s]
    city["stop_names"] = fact(len(names), "Derived", "gtfs", day, "distinct stop names of those platforms")
    mode_counts = Counter(mode_of.values())
    city["routes"] = fact(
        dict(sorted(mode_counts.items())),
        "Derived",
        "gtfs",
        day,
        "routes with a trip on the service date, by mode",
    )
    city["trips"] = fact(len(tt.trips), "Derived", "gtfs", day, "trips on the service date")
    busiest = sorted(used, key=lambda s: (-tt.departures[s], s))[0]
    city["busiest_platform"] = fact(
        dict(
            name=tt.stops[busiest]["stop_name"],
            stop=busiest,
            departures=tt.departures[busiest],
            routes=len(tt.stop_routes[busiest]),
        ),
        "Derived",
        "gtfs",
        day,
        "platform with the most departures on the service date",
    )
    top_name = sorted(names, key=lambda n: (-names[n], n))[0]
    city["busiest_stop_name"] = fact(
        dict(name=top_name, departures=names[top_name]),
        "Derived",
        "gtfs",
        day,
        "stop name with the most departures across its platforms",
    )
    city["vehicles_out"] = fact(
        {m: dict(step_min=STEP_MIN, start="00:00", counts=v) for m, v in sorted(city_series.items())},
        "Derived",
        "gtfs",
        day,
        "trips between their first departure and last arrival at each step, by mode",
    )
    peaks = {}
    for m, v in sorted(city_series.items()):
        i = max(range(len(v)), key=lambda k: (v[k], -k))
        peaks[m] = dict(vehicles=v[i], at=hhmm(steps[i] * 60))
    city["peak_vehicles"] = fact(
        peaks, "Derived", "gtfs", day, "largest count of the series and its first time"
    )
    longest, shortest = {}, {}
    for m in sorted(set(mode_of.values())):
        ids = [r for r in routes if mode_of[r] == m and "length_m" in routes[r]]
        if ids:
            a = max(ids, key=lambda r: (routes[r]["length_m"]["value"], r))
            b = min(ids, key=lambda r: (routes[r]["length_m"]["value"], r))
            longest[m] = dict(
                ref=routes[a]["ref"]["value"],
                length_m=routes[a]["length_m"]["value"],
                stops=routes[a]["stops"]["value"],
            )
            shortest[m] = dict(
                ref=routes[b]["ref"]["value"],
                length_m=routes[b]["length_m"]["value"],
                stops=routes[b]["stops"]["value"],
            )
    city["longest_route"] = fact(longest, "Derived", "gtfs", day, "longest most-used shape per mode")
    city["shortest_route"] = fact(shortest, "Derived", "gtfs", day, "shortest most-used shape per mode")
    if map_floors:
        tallest = max(map_floors)
        city["tallest_on_map"] = fact(
            dict(floors=tallest[0], id=tallest[1], address=tallest[2]),
            "Derived",
            ["scene"],
            day,
            "most storeys among modelled buildings",
            scope="map",
        )
    city["buildings_on_map"] = fact(
        len(buildings), "Derived", "scene", day, "buildings in the scene", scope="map"
    )

    ladder = Counter()
    for tile_things in things.values():
        for thing_id, record in tile_things.items():
            if not thing_id.startswith("building-"):
                continue
            main = "outbuilding" not in record
            ladder["buildings"] += 1
            ladder["main"] += main
            rungs = dict(
                thing=bool({"name", "inside", "state", "floors"} & set(record)),
                address="address" in record,
                address_or_beside=bool({"address", "beside"} & set(record)),
                street="street" in record,
                stop="nearest_stop" in record,
                street_or_stop=bool({"street", "nearest_stop"} & set(record)),
                district="district" in record,
            )
            for rung, present in rungs.items():
                ladder[rung] += present
                ladder["main_" + rung] += present and main
    measures = dict(
        ladder=dict(sorted(ladder.items())),
        buildings=len(buildings),
        outbuildings=sum(bool(o) for o in outs),
        own_address=sum(bool(a) for a in addresses),
        inherited=sum(bool(h) for h in inherited),
        beside=sum(bool(s) for s in beside),
        main=sum(not o for o in outs),
        main_own=sum(bool(a) and not o for a, o in zip(addresses, outs)),
        main_inherited=sum(bool(h) and not o for h, o in zip(inherited, outs)),
        main_beside=sum(bool(s) and not o for s, o in zip(beside, outs)),
        outbuildings_own=sum(bool(a) and bool(o) for a, o in zip(addresses, outs)),
        outbuildings_touching_addressed=join_addresses.outbuildings_touching,
        street_within_60=sum(1 for i in range(len(buildings)) if i in near_street),
        district=sum(1 for d in building_district if d),
        platforms_scene=len(scene.platforms),
        platforms_matched=len(stop_facts),
        register_streets_matched_osm=sum(1 for n in per_street if n in street_length),
        streets_with_addresses=len(per_street),
        street_identity=dict(
            names_with_addresses=len(per_name),
            streets_with_addresses=len(per_street),
            shared_names={
                n: [dict(key=k, addresses=per_street[k], locality=keys.locality_of[k]) for k in ks]
                for n, ks in sorted(shared_names.items())
            },
            localities={
                loc: dict(addresses=sum(c.values()), districts=dict(c.most_common(3)))
                for loc, c in sorted(locality_districts.items())
            },
            top20_by_name=[
                dict(name=n, addresses=v)
                for n, v in sorted(per_name.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
            ],
            top20_by_key=[
                dict(name=keys.name_of[k], key=k, addresses=v, locality=keys.locality_of[k])
                for k, v in sorted(per_street.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
            ],
        ),
        stops_renamed=renamed,
        osm_tags=tag_measures,
        wikidata=wikidata_measures,
        timer=timer,
    )
    return things, tile_streets, routes, dict(city=city, districts=district_facts), measures, tile_names


# ------------------------------------------------------------------------------------------------ curated


def load_curated(config, override=None):
    """(details, curiosities) from the configured curated files; both may be empty."""
    out = []
    for key in ("details_file", "curiosities_file"):
        name = (override or {}).get(key) or config.get(key)
        path = (
            (Path(name) if name and Path(name).is_absolute() else reference(config, name)) if name else None
        )
        out.append((json.loads(path.read_text()), path) if path and path.is_file() else ({}, None))
    return out


def merge_curated(things, tile_of, curated, frame, sources, area, aliases=None, rekeyed=None):
    """Curated values win; returns overrides and curiosity placements. Validates kinds and keys.

    A curated id that the scene no longer has is re-keyed through the twin alias table (removed id → surviving id,
    docs/MUNICIPAL.md) and listed in `rekeyed`; one that neither resolves nor has an alias is a problem."""
    from .city_facts_sources import resolve_alias

    (details, details_path), (curiosities, curiosities_path) = curated
    overrides, problems = [], []
    rekeyed = rekeyed if rekeyed is not None else []
    for doc, path, label in (
        (details, details_path, "details"),
        (curiosities, curiosities_path, "curiosities"),
    ):
        if not path:
            continue
        sources.add_local(
            f"{area}-{label}", name=f"Curated {label} file", licence="project", path=path, file=str(path.name)
        )
        for source_id, spec in sorted((doc.get("sources") or {}).items()):
            if source_id in sources.entries:
                problems.append(f"curated source id {source_id} collides with an automatic source")
                continue
            sources.entries[source_id] = dict(spec, records={}, curated=True)
    for thing_id, record in sorted((details.get("things") or {}).items()):
        tile = tile_of.get(thing_id)
        if tile is None:
            target = resolve_alias(thing_id, aliases or {}, tile_of)
            if target is None:
                problems.append(f"curated id {thing_id} does not resolve in the scene and has no twin alias")
                continue
            rekeyed.append(
                dict(curated_id=thing_id, now=target, keys=sorted(k for k in record if k != "anchor"))
            )
            thing_id, tile = target, tile_of[target]
        current = things[tile].setdefault(thing_id, {})
        for key, value in sorted(record.items()):
            if key == "anchor":
                continue
            if key in current:
                overrides.append(dict(id=thing_id, key=key, automatic=current[key], curated=value))
            current[key] = value
    placed = 0
    for feature in curiosities.get("features") or []:
        if feature.get("kind") not in CURATED_KINDS:
            problems.append(f"curiosity {feature.get('id')} has kind {feature.get('kind')}")
            continue
        lon, lat = feature["anchor"]
        tile = frame.cell(lon, lat)
        things[tile][feature["id"]] = dict(
            feature.get("facts") or {}, kind=feature["kind"], anchor=[lon, lat]
        )
        placed += 1
    return overrides, problems, placed


# ------------------------------------------------------------------------------------------------ checks


def thing_kind(thing_id, record):
    if record.get("kind") in CURATED_KINDS:
        return record["kind"]
    if thing_id.startswith("building-"):
        return "building"
    if re.search(r"-(memorial|artwork|monument)-\d+$", thing_id):
        return "monument"
    return "stop"


def check_fact(where, key, value, sources, problems, allowed):
    if key not in allowed:
        problems.append(f"{where}: key {key} is not in the vocabulary")
        return
    if not isinstance(value, dict) or "value" not in value:
        problems.append(f"{where}.{key}: not a fact")
        return
    unknown = set(value) - FACT_FIELDS
    if unknown:
        problems.append(f"{where}.{key}: unknown fields {sorted(unknown)}")
    if value.get("status") not in STATUSES:
        problems.append(f"{where}.{key}: status {value.get('status')!r}")
    if value.get("status") in NEEDS_METHOD and not value.get("method"):
        problems.append(f"{where}.{key}: {value['status']} fact without a method")
    names = value.get("source")
    names = [names] if isinstance(names, str) else (names or [])
    if not names:
        problems.append(f"{where}.{key}: no source")
    for name in names:
        if name not in sources:
            problems.append(f"{where}.{key}: source {name} is not in sources.json")
    if not value.get("date") and not value.get("reviewed"):
        problems.append(f"{where}.{key}: no date")
    if key == "story":
        text = (
            (value.get("value") or {}).get("text", "")
            if isinstance(value.get("value"), dict)
            else value["value"]
        )
        if len(text or "") > STORY_LIMIT:
            problems.append(f"{where}.story: {len(text)} characters, over {STORY_LIMIT}")
        if len(names) < 1:
            problems.append(f"{where}.story: no source")


def check_bundle(tiles, tile_streets, routes, city, sources, scene_ids):
    problems = []
    for tile, records in sorted(tiles.items()):
        for thing_id, record in sorted(records.items()):
            kind = thing_kind(thing_id, record)
            if kind not in CURATED_KINDS and thing_id not in scene_ids:
                problems.append(f"{thing_id}: id does not resolve in the scene")
            elif (
                kind not in CURATED_KINDS
                and isinstance(scene_ids, dict)
                and tuple(scene_ids[thing_id]) != tuple(tile)
            ):
                problems.append(
                    f"{thing_id}: facts in tile {tile}, the scene draws it in {tuple(scene_ids[thing_id])}"
                )
            allowed = KEYS[kind] | RESERVED.get(kind, set())
            for key, value in sorted(record.items()):
                if kind in CURATED_KINDS and key in {"kind", "anchor"}:
                    continue
                check_fact(thing_id, key, value, sources, problems, allowed)
    for tile, records in sorted(tile_streets.items()):
        for name, record in sorted(records.items()):
            for key, value in sorted(record.items()):
                check_fact(
                    f"street {name}", key, value, sources, problems, KEYS["street"] | RESERVED["street"]
                )
    for route_id, record in sorted(routes.items()):
        for key, value in sorted(record.items()):
            check_fact(f"route {route_id}", key, value, sources, problems, KEYS["route"] | RESERVED["route"])
    for name, record in sorted(city["districts"].items()):
        for key, value in sorted(record.items()):
            check_fact(f"district {name}", key, value, sources, problems, KEYS["district"])
    for key, value in sorted(city["city"].items()):
        check_fact("city", key, value, sources, problems, KEYS["city"])
    return problems


# ------------------------------------------------------------------------------------------------ diff


def flatten(tiles, tile_streets, routes, city):
    out = {}
    for records in tiles.values():
        for thing_id, record in records.items():
            kind = thing_kind(thing_id, record)
            for key, value in record.items():
                if key not in {"kind", "anchor"}:
                    out[(f"{kind}.{key}", thing_id)] = canonical(
                        value.get("value") if isinstance(value, dict) else value
                    )
    for records in tile_streets.values():
        for name, record in records.items():
            for key, value in record.items():
                out[(f"street.{key}", name)] = canonical(value["value"])
    for route_id, record in routes.items():
        for key, value in record.items():
            out[(f"route.{key}", route_id)] = canonical(value["value"])
    for name, record in city.get("districts", {}).items():
        for key, value in record.items():
            out[(f"district.{key}", name)] = canonical(value["value"])
    for key, value in city.get("city", {}).items():
        out[(f"city.{key}", "city")] = canonical(value["value"])
    return out


def diff(previous, current, previous_sources, current_sources):
    kinds = sorted({k for k, _ in previous} | {k for k, _ in current})
    per_kind, changes = {}, []
    for kind in kinds:
        before = {i: v for (k, i), v in previous.items() if k == kind}
        after = {i: v for (k, i), v in current.items() if k == kind}
        added = sorted(set(after) - set(before))
        removed = sorted(set(before) - set(after))
        changed = sorted(i for i in set(before) & set(after) if before[i] != after[i])
        share = (len(changed) + len(removed)) / len(before) if before else 0.0
        per_kind[kind] = dict(
            previous=len(before),
            current=len(after),
            added=len(added),
            removed=len(removed),
            changed=len(changed),
            changed_share=round(share, 4),
        )
        for i in changed:
            changes.append(
                dict(
                    kind=kind,
                    id=i,
                    before=json.loads(before[i]),
                    after=json.loads(after[i]),
                    size=abs(len(before[i]) - len(after[i])) + 1,
                )
            )
        for i in removed:
            changes.append(
                dict(kind=kind, id=i, before=json.loads(before[i]), after=None, size=len(before[i]))
            )
    changes.sort(key=lambda c: (-c["size"], c["kind"], c["id"]))
    changed_sources = sorted(
        k
        for k in set(previous_sources) | set(current_sources)
        if (previous_sources.get(k) or {}).get("sha256") != (current_sources.get(k) or {}).get("sha256")
    )
    gone = sorted(
        {i for (k, i) in previous if k.startswith(("building.", "stop."))}
        - {i for (k, i) in current if k.startswith(("building.", "stop."))}
    )
    over = sorted(k for k, v in per_kind.items() if v["changed_share"] > CHANGE_LIMIT and v["previous"] >= 20)
    return dict(
        per_kind=per_kind,
        largest=[{k: v for k, v in c.items() if k != "size"} for c in changes[:20]],
        ids_gone=gone,
        changed_sources=changed_sources,
        over_limit=over,
    )


# ------------------------------------------------------------------------------------------------ bundle io


def read_bundle(out, tile_names=None):
    out = Path(out)
    manifest_path = out / "manifest.json"
    if not manifest_path.is_file():
        return None
    manifest = json.loads(manifest_path.read_text())
    tiles, tile_streets = {}, {}
    for key, entry in manifest["tiles"].items():
        data = (out / entry["file"]).read_bytes()
        if hashlib.sha256(data).hexdigest() != entry["sha256"]:
            raise ValueError(f"{entry['file']}: checksum differs from the manifest")
        doc = json.loads(data)
        tile = tuple(doc["tile"])
        if tile_names is not None and doc.get("street_names"):
            tile_names[tile] = doc["street_names"]
        tiles[tile] = doc.get("things", {})
        tile_streets[tile] = doc.get("streets", {})
    loaded = {}
    for name in ("city", "routes", "sources"):
        data = (out / manifest[name]["file"]).read_bytes()
        if hashlib.sha256(data).hexdigest() != manifest[name]["sha256"]:
            raise ValueError(f"{manifest[name]['file']}: checksum differs from the manifest")
        loaded[name] = json.loads(data)
    return manifest, tiles, tile_streets, loaded["routes"], loaded["city"], loaded["sources"]


def write_bundle(out, manifest_base, tiles, tile_streets, routes, city, sources, tile_names=None, cards=None):
    out = Path(out)
    out.mkdir(parents=True, exist_ok=True)
    files, index, _sizes = {}, {}, {}
    for tile in sorted(set(tiles) | set(tile_streets)):
        things = tiles.get(tile, {})
        streets = tile_streets.get(tile, {})
        if not things and not streets:
            continue
        doc = dict(version=VERSION, tile=list(tile), things=things, streets=streets)
        if cards and cards.get(tile):
            doc["cards"] = cards[tile]
        if tile_names and tile_names.get(tile):
            doc["street_names"] = tile_names[tile]
        data = encoded(doc)
        name = f"facts-{tile[0]}-{tile[1]}-{short_hash(data)}.json"
        files[name] = data
        gz = len(gzip.compress(data, mtime=0))
        index[f"{tile[0]},{tile[1]}"] = dict(
            file=name,
            sha256=hashlib.sha256(data).hexdigest(),
            bytes=len(data),
            gzip_bytes=gz,
            things=len(things),
            streets=len(streets),
        )
    named = {}
    for label, value in (("city", city), ("routes", routes)):
        data = encoded(value)
        name = f"{label}-{short_hash(data)}.json"
        files[name] = data
        named[label] = dict(
            file=name,
            sha256=hashlib.sha256(data).hexdigest(),
            bytes=len(data),
            gzip_bytes=len(gzip.compress(data, mtime=0)),
        )
    data = encoded(sources)
    files["sources.json"] = data
    named["sources"] = dict(
        file="sources.json",
        sha256=hashlib.sha256(data).hexdigest(),
        bytes=len(data),
        gzip_bytes=len(gzip.compress(data, mtime=0)),
    )
    manifest = dict(manifest_base, version=VERSION, tiles=dict(sorted(index.items())), **named)
    files["manifest.json"] = encoded(manifest)
    for old in out.glob("*.json"):
        if old.name not in files and re.fullmatch(
            r"(?:(?:city|routes)|facts--?\d+--?\d+)-[a-f0-9]+\.json", old.name
        ):
            old.unlink()
    for name, data in files.items():
        path = out / name
        if path.is_symlink():
            raise ValueError(f"Unexpected linked fact file {name}")
        if not path.is_file() or path.read_bytes() != data:
            path.write_bytes(data)
    return manifest


def write_pointer(scene_json, out, manifest_bytes, built):
    """Write `facts: {file, sha256, built}` into a scene manifest. `file` is relative to the scene's directory, as the
    game resolves it against the scene URL (game/src/main.js); deploy/pack_scene.py moves the bundle to `facts/`."""
    target = Path(scene_json).resolve()
    scene = json.loads(target.read_bytes())
    try:
        relative = os.path.relpath(Path(out).resolve() / "manifest.json", target.parent)
    except ValueError:
        relative = str(Path(out).resolve() / "manifest.json")
    scene["facts"] = dict(file=relative, sha256=hashlib.sha256(manifest_bytes).hexdigest(), built=built)
    temp = target.with_name(target.name + ".tmp")
    temp.write_bytes(scene_encoded(scene))
    temp.replace(target)
    return scene["facts"]


def pointer_problems(scene_json, out):
    """Why a scene's facts pointer does not lead to this bundle's current manifest (empty when it does)."""
    scene = json.loads(Path(scene_json).read_bytes())
    pointer = scene.get("facts")
    if not pointer:
        return [
            f"{scene_json}: no facts pointer; the game will not find the facts (run ./city municipal facts again)"
        ]
    manifest = Path(out).resolve() / "manifest.json"
    problems = []
    if (Path(scene_json).resolve().parent / pointer.get("file", "")).resolve() != manifest:
        problems.append(f"{scene_json}: facts pointer {pointer.get('file')} does not lead to {manifest}")
    elif hashlib.sha256(manifest.read_bytes()).hexdigest() != pointer.get("sha256"):
        problems.append(f"{scene_json}: facts pointer sha256 is stale ({str(pointer.get('sha256'))[:16]})")
    return problems


# ------------------------------------------------------------------------------------------------ command


def tile_sizes(manifest):
    entries = list(manifest["tiles"].values())
    raw = [e["bytes"] for e in entries]
    gz = [e["gzip_bytes"] for e in entries]
    largest = max(manifest["tiles"].items(), key=lambda kv: kv[1]["bytes"]) if entries else (None, {})
    return dict(
        tiles=len(entries),
        raw_total=sum(raw),
        gzip_total=sum(gz),
        raw_median=int(statistics.median(raw)) if raw else 0,
        gzip_median=int(statistics.median(gz)) if gz else 0,
        largest=dict(
            tile=largest[0],
            bytes=largest[1].get("bytes"),
            gzip_bytes=largest[1].get("gzip_bytes"),
            things=largest[1].get("things"),
        ),
        city=dict(bytes=manifest["city"]["bytes"], gzip_bytes=manifest["city"]["gzip_bytes"]),
        routes=dict(bytes=manifest["routes"]["bytes"], gzip_bytes=manifest["routes"]["gzip_bytes"]),
    )


def counts_by_status(tiles, tile_streets, routes, city):
    per_kind = defaultdict(Counter)
    seen_streets = {}
    for records in tile_streets.values():
        seen_streets.update(records)

    def add(kind, record):
        for key, value in record.items():
            if isinstance(value, dict) and "status" in value:
                per_kind[f"{kind}.{key}"][value["status"]] += 1

    for records in tiles.values():
        for thing_id, record in records.items():
            add(thing_kind(thing_id, record), record)
    for record in seen_streets.values():
        add("street", record)
    for record in routes.values():
        add("route", record)
    for record in city["districts"].values():
        add("district", record)
    add("city", city["city"])
    return {k: dict(sorted(v.items())) for k, v in sorted(per_kind.items())}


def command(args):
    config = facts_config(args.area)
    builds = Path(args.builds)
    scene_path = (
        builds / config["scene"] / "scene.json"
        if not Path(config["scene"]).is_absolute()
        else Path(config["scene"]) / "scene.json"
    )
    out = Path(args.out or ROOT / "generated" / f"{config['area']}-facts").resolve()
    if out.is_relative_to(scene_path.parent.resolve()):
        raise ValueError("Write the facts bundle outside the scene directory.")
    from .context import area as area_config

    from .city_defaults import CITY
    city_config = area_config(config.get("frame", CITY or args.area))
    origin = city_config.get("origin") or [
        (city_config["bbox"][0] + city_config["bbox"][2]) / 2,
        (city_config["bbox"][1] + city_config["bbox"][3]) / 2,
    ]
    load = os.getloadavg()
    started = time.perf_counter()
    scene = Scene(scene_path, origin, city_config.get("tile_size_m", TILE_SIZE_M))

    if args.check:
        bundle = read_bundle(out)
        if bundle is None:
            raise ValueError(f"No facts bundle at {out}")
        manifest, tiles, tile_streets, routes, city, sources = bundle
        problems = check_bundle(tiles, tile_streets, routes, city, sources, scene.ids)
        if not getattr(args, "no_pointer", False):
            problems += pointer_problems(args.pointer or scene_path, out)
        if manifest["scene"]["sha256"] != scene.sha256:
            problems.append(
                f"scene checksum differs from the bundle's: {scene.sha256[:16]} vs "
                f"{manifest['scene']['sha256'][:16]} (ids were checked against the current scene)"
            )
        for line in problems[:50]:
            print(line)
        print(
            f"facts check: {len(problems)} problem(s), {sum(len(t) for t in tiles.values())} things, "
            f"{len(manifest['tiles'])} tile files"
        )
        return 1 if problems else 0

    work = ROOT / "generated" / ".facts-work"
    if args.refresh and work.is_dir():
        for path in work.glob("osm*.json"):
            path.unlink()
    sources = Sources(args.cache)
    things, tile_streets, routes, city, measures, tile_names = build_facts(
        config,
        scene,
        sources,
        args.cache,
        work,
        allow_network="wikidata" in (getattr(args, "fetch", None) or []),
    )
    tile_of = dict(scene.ids)
    aliases, alias_info = {}, None
    alias_dir = getattr(args, "aliases", None) or (
        Path(args.builds) / config["alias_receipts"] if config.get("alias_receipts") else None
    )
    if alias_dir and Path(alias_dir).is_dir():
        from .city_facts_sources import load_aliases

        aliases, alias_info = load_aliases(alias_dir)
        alias_info["directory"] = str(alias_dir)
        if alias_info["receipts"]:
            sources.add_local(
                "detail-ownership",
                name="Detail seams ownership receipts (twin aliases)",
                licence="project output",
                sha256=alias_info["sha256"],
                receipts=alias_info["receipts"],
                aliases=alias_info["aliases"],
            )
    rekeyed = []
    curated = load_curated(config, getattr(args, "curated", None))
    overrides, curated_problems, placed = merge_curated(
        things, tile_of, curated, scene.frame, sources, config["area"], aliases, rekeyed
    )
    sources_doc = dict(sorted(sources.entries.items()))
    problems = curated_problems + check_bundle(things, tile_streets, routes, city, sources_doc, scene.ids)
    if problems:
        for line in problems[:50]:
            print(line)
        raise ValueError(f"facts check failed with {len(problems)} problem(s); the bundle was not written")

    previous = read_bundle(out)
    current_flat = flatten(things, tile_streets, routes, city)
    if previous:
        _, p_tiles, p_streets, p_routes, p_city, p_sources = previous
        report_diff = diff(
            flatten(p_tiles, p_streets, p_routes, p_city), current_flat, p_sources, sources_doc
        )
    else:
        report_diff = dict(first_build=True)
    if previous and report_diff["over_limit"] and report_diff["changed_sources"] and not args.accept_changes:
        for kind in report_diff["over_limit"]:
            print(f"{kind}: {report_diff['per_kind'][kind]}")
        raise ValueError(
            f"{len(report_diff['over_limit'])} kind(s) changed by more than {CHANGE_LIMIT:.0%} while "
            f"sources changed ({', '.join(report_diff['changed_sources'])}); the bundle was not "
            "replaced. Inspect the diff or pass --accept-changes."
        )
    if previous and report_diff.get("over_limit") and args.accept_changes:
        report_diff["accepted"] = True

    newest = max(
        (s.get("snapshot") or s.get("service_date") or s.get("retrieved") or "") for s in sources_doc.values()
    )
    manifest_base = dict(
        area=config["area"],
        built=dict(command=f"./city municipal facts {config['area']}", sources_date=newest),
        scene=dict(
            path=os.path.relpath(scene_path, builds),
            sha256=scene.sha256,
            version=scene.version,
            tile_size_m=scene.tile_size,
            origin=scene.origin,
        ),
        service_date=sources_doc["gtfs"].get("service_date"),
    )
    cards, card_report = None, None
    if config.get("cards"):
        from .cards import build as build_cards

        cards, card_report = build_cards(
            dict(config, _origin=scene.origin), scene_path, things, city, sources_doc, args.cache
        )
    manifest = write_bundle(
        out, manifest_base, things, tile_streets, routes, city, sources_doc, tile_names, cards
    )
    elapsed = round(time.perf_counter() - started, 1)
    report = dict(
        area=config["area"],
        built_at=time.strftime("%Y-%m-%dT%H:%M:%S"),
        elapsed_s=elapsed,
        load_average_before=[round(x, 2) for x in load],
        load_average_after=[round(x, 2) for x in os.getloadavg()],
        refresh=bool(args.refresh),
        measures=measures,
        sizes=tile_sizes(manifest),
        counts=counts_by_status(things, tile_streets, routes, city),
        overrides=overrides,
        curiosities=placed,
        aliases=alias_info,
        rekeyed=rekeyed,
        cards=card_report,
        diff=report_diff,
    )
    (out / "report.json").write_bytes(encoded(report))
    if not getattr(args, "no_pointer", False):
        # The scene the facts belong to gets the pointer (docs/MUNICIPAL.md); its digest above ignores the pointer.
        target = args.pointer or scene_path
        pointer = write_pointer(target, out, (out / "manifest.json").read_bytes(), newest)
        print(f"pointer written to {target}: {pointer['file']}")
    m = measures
    print(
        f"{out}: {len(manifest['tiles'])} tile files, {sum(len(t) for t in things.values())} things, "
        f"{len(routes)} routes, {len(city['districts'])} districts; {elapsed} s (load {load[0]:.1f})"
    )
    print(
        f"addresses: own {m['own_address']}/{m['buildings']}, +inherited {m['inherited']}, +beside {m['beside']}; "
        f"main buildings own {m['main_own']}/{m['main']}"
    )
    if previous:
        changed = {
            k: v for k, v in report_diff["per_kind"].items() if v["added"] or v["removed"] or v["changed"]
        }
        print(
            f"diff: {len(changed)} kind(s) changed; sources changed: {report_diff['changed_sources'] or 'none'}"
        )
    return 0


def add_command(commands):
    facts = commands.add_parser(
        "facts", help="Build the facts bundle of an area from the cache (docs/MUNICIPAL.md)."
    )
    facts.add_argument("area", help="Area with a configs/<area>-facts.json profile (city, west).")
    facts.add_argument(
        "--refresh",
        action="store_true",
        help="Re-read every cached source and drop intermediate extracts; nothing is fetched.",
    )
    facts.add_argument("--check", action="store_true", help="Validate the existing bundle; write nothing.")
    facts.add_argument("--builds", default=ROOT / "generated", help="Directory of built scenes (read-only).")
    facts.add_argument("--out", help="Bundle directory (default generated/<area>-facts in this checkout).")
    facts.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    facts.add_argument(
        "--accept-changes",
        action="store_true",
        help="Let a refresh through the 5 %% change gate; recorded in report.json.",
    )
    facts.add_argument(
        "--pointer",
        help="Scene manifest that gets the pointer (default: the scene the facts are built "
        "from); --check verifies the same scene.",
    )
    facts.add_argument(
        "--no-pointer", action="store_true", help="Neither write nor check the scene's facts pointer."
    )
    facts.add_argument(
        "--fetch",
        action="append",
        choices=["wikidata"],
        help="Allow the network for this adapter (Wikidata SPARQL, through the cache); else offline.",
    )
    facts.add_argument(
        "--aliases", help="Directory of atlas build receipts (sources-*.json) with building_ownership."
    )
