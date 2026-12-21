# SPDX-License-Identifier: GPL-3.0-or-later
"""Find the airports of an area and say what is known about each (docs/AIRPORTS.md).

`find_airports` is a pure function: it reads no file and writes none. Its input is a list of OSM features, each
`{"osm": "way/12", "tags": {...}, "geometry": GeoJSON in lon/lat}`, and optionally the rows of the OurAirports
`airports.csv` and `runways.csv` (public domain, https://ourairports.com/data/). `airports_inventory.py` reads the
files and turns an OSM extract into features.

The result is JSON-compatible and ordered, so a repeated run gives the same bytes:

    {"version": 1, "airports": [record, ...], "report": {...}}

Every value of a record is `{"value": ..., "status": ..., "source": ...}` with a status of

- observed: the value as a source states it (a tag, a CSV column, a mapped position; a unit conversion keeps it);
- derived: computed from observed values (a heading from the runway geometry, a threshold from the end and the
  displacement);
- estimated: a rule or a default, never a source;
- missing: nothing is known (`value` is null).

OSM geometry wins for positions. OurAirports fills codes, elevations, displaced thresholds and missing runway
attributes. A disagreement is written to the report and the OSM value stays. The report also lists, per airport, what
the open map has and what it lacks, with the fallback a later part uses for each missing item (always estimated).
"""

import math
import re

import numpy as np
import shapely
from shapely import make_valid
from shapely.geometry import Point, shape
from shapely.ops import nearest_points, unary_union

from .geo import METRES_PER_DEGREE_LAT, NorthFrame, metres_per_degree_lon
from .osm_values import length_m

VERSION = 1
FOOT_M = 0.3048
OURAIRPORTS_TYPES = ("large_airport", "medium_airport", "small_airport", "heliport", "seaplane_base")
NAVIGATION_AIDS = ("papi", "als", "rwe", "rwc", "rwt", "tdz", "txe", "txc", "vasi")
HEADING_TOLERANCE_DEG = 3.0
LENGTH_TOLERANCE = 0.05
ELEVATION_TOLERANCE_M = 10.0
REFERENCE_TOLERANCE_M = 2000.0
DESIGNATOR_TOLERANCE_DEG = 30.0
ATTACH_RUNWAY_M = 3000.0
ATTACH_DEFAULT_M = 100.0
ATTACH_NAVIGATION_AID_M = 1500.0
ATTACH_FENCE_M = 150.0
CONTEXT_REACH_M = 150.0
HELIPAD_CLUSTER_M = 150.0
POSITION_MATCH_M = 2000.0
END_MATCH_M = 400.0
ATTACH_POINT_M = 600.0
ATTACH_POINT_HELIPAD_M = 300.0
NEIGHBOUR_LENGTH = 0.15
NEIGHBOUR_HEADING_DEG = 10.0
JOIN_GAP_M = 30.0
JOIN_HEADING_DEG = 10.0
OPPOSITE = {"L": "R", "R": "L", "C": "C", "": ""}

_REF = re.compile(r"\s*(\d{1,2})\s*([LCR]?)\s*[/\-]\s*(\d{1,2})\s*([LCR]?)\s*", re.IGNORECASE)
_DESIGNATOR = re.compile(r"\s*(\d{1,2})\s*([A-Z]?)\s*", re.IGNORECASE)
_ICAO = re.compile(r"[A-Z0-9]{4}")
_IATA = re.compile(r"[A-Z0-9]{3}")
_LETTERS = re.compile(r"[A-Z]{4}")
SURFACES = {
    "asphalt": "asphalt", "asp": "asphalt", "asph": "asphalt", "paved": "asphalt", "bituminous": "asphalt",
    "concrete": "concrete", "con": "concrete", "conc": "concrete",
    "grass": "grass", "grs": "grass", "turf": "grass",
    "gravel": "gravel", "gvl": "gravel", "grvl": "gravel", "compacted": "gravel", "fine": "gravel",
    "dirt": "dirt", "ground": "dirt", "earth": "dirt", "unpaved": "dirt", "sand": "dirt",
}

# What a later part does where the map has nothing. Every fallback yields an estimated result.
FALLBACKS = {
    "runways": "No pavement is drawn; thresholds come from the OurAirports row where there is one.",
    "stands": "Stand positions derived along the terminal edge and on the apron from the stand sizes of the "
    "aircraft catalogue (part 5).",
    "gates": "Gates numbered in sequence along the terminal from the stand order (part 5).",
    "jet_bridges": "Passenger stairs at every stand; no jet bridge is drawn (part 5).",
    "holding_positions": "Holding bars at the standard distance from the runway centre line where each taxiway "
    "meets a runway (Annex 14, part 2).",
    "taxiways": "No taxiway pavement is drawn.",
    "taxiway_names": "Taxiways stay unlabelled; no designator is painted (part 2).",
    "navaid_papi": "PAPI of four units on the left of each lit runway end on a 3.00 degree path (part 3).",
    "navaid_als": "Approach light type chosen by the runway length and the instrument approach (part 3).",
    "navaid_rwe": "Runway edge lights from a spacing rule on the mapped pavement (part 3).",
    "navaid_rwc": "Runway centre line lights from a spacing rule on the mapped pavement (part 3).",
    "navaid_rwt": "Threshold lights at each runway end (part 3).",
    "navaid_tdz": "Touchdown zone lights from a rule on the runway length (part 3).",
    "navaid_txe": "Taxiway edge lights from a spacing rule on the mapped taxiways (part 3).",
    "navaid_txc": "Taxiway centre line lights from a spacing rule on the mapped taxiways (part 3).",
    "navaid_vasi": "No VASI; the PAPI rule is used instead (part 3).",
    "tower": "A control tower of a standard height beside the apron at the terminal (part 2).",
    "windsocks": "One windsock near the aiming point of each runway (part 2).",
    "hangars": "No hangar is drawn; mapped buildings keep their ordinary type (part 2).",
    "terminals": "No terminal is drawn; mapped buildings at the apron edge keep their ordinary type (part 2).",
    "perimeter_fence": "No fence is drawn.",
    "fuel": "A synthetic fuel farm and trucks near the apron (part 5).",
    "helipads": "One pad at the reference point (part 2).",
}
FIXED_WING = ("runways", "stands", "gates", "jet_bridges", "holding_positions", "taxiways", "taxiway_names",
              *(f"navaid_{name}" for name in NAVIGATION_AIDS), "tower")
COMMON = ("windsocks", "hangars", "terminals", "perimeter_fence", "fuel")
AEROWAY_ROLES = {
    "aerodrome", "heliport", "helipad", "runway", "taxiway", "taxilane", "apron", "parking_position", "gate",
    "jet_bridge", "holding_position", "windsock", "terminal", "hangar", "navigationaid",
}
CLOSED_PREFIXES = ("disused:", "abandoned:")
CLOSED_ROLES = {"aerodrome", "heliport", "runway", "helipad"}
FUEL_TAGS = ("fuel:avgas", "fuel:jet_a1", "fuel:100ll")
FUEL_CONTENT = {"kerosene", "jet_fuel", "aviation_fuel", "avgas"}


# Named places a nameless heliport can take its name from.
CONTEXT_PAIRS = (
    ("amenity", "hospital"), ("amenity", "clinic"), ("healthcare", "hospital"), ("building", "hospital"),
    ("amenity", "university"), ("amenity", "college"), ("tourism", "hotel"), ("building", "hotel"),
)

# The (key, value) pairs of `roles`, for a reader that filters in its parser before it builds any geometry.
TAG_PAIRS = (
    *(("aeroway", value) for value in sorted(AEROWAY_ROLES | {"tower", "control_tower", "fuel", "fuel_station"})),
    *CONTEXT_PAIRS, *((f"{p}aeroway", v) for p in CLOSED_PREFIXES for v in ("aerodrome", "heliport")),
    ("barrier", "fence"), ("landuse", "military"), ("amenity", "fuel"), ("man_made", "tower"),
    *(("building", value) for value in ("hangar", "terminal", "control_tower")),
    *((key, "yes") for key in FUEL_TAGS), *(("content", value) for value in sorted(FUEL_CONTENT)),
)


def _value(value, status, source=None):
    return {"value": value, "status": status, "source": source}


def _missing():
    return _value(None, "missing")


def _text(value):
    return value.strip() if isinstance(value, str) else ""


def _number(value):
    try:
        number = float(_text(value))
    except ValueError:
        return None
    return number if math.isfinite(number) else None


def _round(value, digits=1):
    return None if value is None else round(value, digits)


def _heading(value):
    """A heading rounded to a tenth of a degree and kept below 360 (359.96 is 0.0, never 360.0)."""
    if value is None:
        return None
    rounded = round(value % 360.0, 1)
    return 0.0 if rounded >= 360.0 else rounded


def _signed_metres(text):
    """Metres from an OSM length tag that may be negative, such as `ele=-2` (a place below sea level)."""
    text = _text(text).split(";")[0].strip()
    if text[:1] in {"-", "\u2212"}:
        value = length_m(text[1:].strip())
        return None if value is None else -value
    return length_m(text.lstrip("+"))


def _position(point):
    return [round(point[0], 7), round(point[1], 7)]


def _circular(a, b):
    return abs((a - b + 180.0) % 360.0 - 180.0)


def _first(tags, key):
    return _text(tags.get(key, "").split(";")[0])


def _metres(a, b):
    """Distance in metres between two lon/lat points in a local equirectangular frame."""
    return math.hypot(
        (a[0] - b[0]) * metres_per_degree_lon((a[1] + b[1]) / 2), (a[1] - b[1]) * METRES_PER_DEGREE_LAT
    )


def _bearing(a, b):
    """True bearing in degrees from a to b (lon/lat), clockwise from north."""
    dx = (b[0] - a[0]) * metres_per_degree_lon((a[1] + b[1]) / 2)
    dy = (b[1] - a[1]) * METRES_PER_DEGREE_LAT
    return math.degrees(math.atan2(dx, dy)) % 360.0


def _move(point, heading, distance):
    """The lon/lat point `distance` metres from `point` along a true heading."""
    h = math.radians(heading)
    return NorthFrame(point[0], point[1], digits=7).back((distance * math.sin(h), distance * math.cos(h)))


# ----------------------------------------------------------------------------------------------------------------
# Tags of interest
# ----------------------------------------------------------------------------------------------------------------


def roles(tags):
    """The airport roles of a tagged OSM object (a set), from the tags that docs/AIRPORTS.md lists."""
    found = set()
    aeroway = tags.get("aeroway", "")
    if aeroway in AEROWAY_ROLES:
        found.add(aeroway)
    if aeroway in {"tower", "control_tower"} or tags.get("building") == "control_tower" or (
        tags.get("man_made") == "tower" and tags.get("tower:type") == "aircraft_control"
    ):
        found.add("tower")
    if tags.get("building") == "hangar":
        found.add("hangar")
    if tags.get("building") == "terminal":
        found.add("terminal")
    if tags.get("barrier") == "fence":
        found.add("fence")
    if any(tags.get(f"{p}aeroway") in {"aerodrome", "heliport"} for p in CLOSED_PREFIXES):
        found.add("closed")
    if tags.get("landuse") == "military":
        found.add("military_zone")
    if (tags.get("name") or tags.get("name:en")) and any(tags.get(k) == v for k, v in CONTEXT_PAIRS):
        found.add("context")
    if (
        tags.get("amenity") == "fuel"
        or aeroway in {"fuel", "fuel_station"}
        or any(tags.get(key) == "yes" for key in FUEL_TAGS)
        or tags.get("content") in FUEL_CONTENT
    ):
        found.add("fuel")
    return found


def relevant(tags):
    """Whether an object can matter to an airport; the readers keep only these."""
    return bool(roles(tags))


def is_closed(tags, found):
    """A disused or abandoned aerodrome, heliport, runway or helipad (a lifecycle prefix or `disused=yes`)."""
    if "closed" in found:
        return True
    return bool(found & CLOSED_ROLES) and "yes" in {tags.get("disused", "").casefold(),
                                                     tags.get("abandoned", "").casefold()}


def aviation(feature):
    """Whether the tags of an object say it belongs to an airport (an `aeroway` tag or aviation fuel), as opposed
    to an ordinary petrol station, farm hangar or fence that happens to lie nearby."""
    tags = feature["tags"]
    return bool(tags.get("aeroway")) or tags.get("tower:type") == "aircraft_control" or (
        tags.get("building") == "control_tower") or any(tags.get(key) == "yes" for key in FUEL_TAGS) or (
        tags.get("content") in FUEL_CONTENT)


# ----------------------------------------------------------------------------------------------------------------
# Designators, surfaces and OurAirports rows
# ----------------------------------------------------------------------------------------------------------------


def parse_ref(ref):
    """The two designators of a runway `ref` such as "01/19" or "09L/27R", else None."""
    match = _REF.fullmatch(ref or "")
    if not match:
        return None
    ends = [(int(match[1]), match[2].upper()), (int(match[3]), match[4].upper())]
    if not all(1 <= number <= 36 for number, _ in ends):
        return None
    return [f"{number:02d}{suffix}" for number, suffix in ends]


def parse_designator(text):
    """One runway end designator ("1", "09L", "15H") in the two-digit form, else None (helipads such as "H1").
    A letter other than L, C or R is a surface or use letter of a register (15H is a runway 15) and is kept."""
    match = _DESIGNATOR.fullmatch(text or "")
    if not match or not 1 <= int(match[1]) <= 36:
        return None
    return f"{int(match[1]):02d}{match[2].upper()}"


def _number_of(designator):
    return int(designator[:2])


def _key(designator):
    """The number and the L, C or R of a designator: a surface letter does not make another runway."""
    if not designator:
        return None
    suffix = designator[2:]
    return _number_of(designator), suffix if suffix in {"L", "C", "R"} else ""


def _surface(text):
    key = _text(text).casefold().replace("-", "_")
    return SURFACES.get(key) or SURFACES.get(key.split("_")[0])


def oa_icao(row):
    """The ICAO code of an OurAirports row: a four-letter `icao_code`, `gps_code` or `ident`."""
    for key in ("icao_code", "gps_code", "ident"):
        code = _text(row.get(key)).upper()
        if _LETTERS.fullmatch(code):
            return code
    return None


def _oa_codes(row):
    return {_text(row.get(key)).upper() for key in ("ident", "gps_code", "icao_code") if _text(row.get(key))}


def _oa_end(row, prefix):
    def feet(key):
        number = _number(row.get(f"{prefix}_{key}"))
        return None if number is None else number * FOOT_M

    lat, lon = _number(row.get(f"{prefix}_latitude_deg")), _number(row.get(f"{prefix}_longitude_deg"))
    return dict(
        ident=parse_designator(_text(row.get(f"{prefix}_ident"))), raw_ident=_text(row.get(f"{prefix}_ident")),
        heading=_number(row.get(f"{prefix}_heading_degT")),
        position=None if lat is None or lon is None else (lon, lat),
        elevation=feet("elevation_ft"),
        displaced=feet("displaced_threshold_ft"),
    )


def _oa_runway(row):
    length, width = _number(row.get("length_ft")), _number(row.get("width_ft"))
    lighted = _text(row.get("lighted"))
    return dict(
        id=_text(row.get("id")),
        length=None if length is None else length * FOOT_M,
        width=None if width is None else width * FOOT_M,
        surface=_surface(row.get("surface")),
        raw_surface=_text(row.get("surface")).casefold(),
        lit=lighted == "1" if lighted in {"0", "1"} else None,
        ends=[_oa_end(row, "le"), _oa_end(row, "he")],
    )


# ----------------------------------------------------------------------------------------------------------------
# Features and groups
# ----------------------------------------------------------------------------------------------------------------


class _Frame:
    """One metric frame for the whole call. It serves distances between objects, never a reported value."""

    def __init__(self, lon, lat):
        self.origin = np.array([lon, lat])
        self.scale = np.array([metres_per_degree_lon(lat), METRES_PER_DEGREE_LAT])

    def __call__(self, geometry):
        return shapely.transform(geometry, lambda coords: (coords - self.origin) * self.scale)

    def back(self, xy):
        """The lon/lat point of a metric point."""
        return tuple(float(v) for v in np.asarray(xy, dtype=float) / self.scale + self.origin)


def _usable(raw):
    """A shapely geometry from a feature's GeoJSON, repaired when it is invalid, or None where nothing is left."""
    geometry = shape(raw)
    if geometry.is_empty or not np.isfinite(geometry.bounds).all():
        return None
    if not geometry.is_valid:
        fixed = make_valid(geometry)
        if geometry.geom_type in {"Polygon", "MultiPolygon"}:
            parts = [g for g in getattr(fixed, "geoms", [fixed]) if g.geom_type in {"Polygon", "MultiPolygon"}]
            fixed = unary_union(parts) if parts else None
        if fixed is None or fixed.is_empty:
            return None
        geometry = fixed
    return geometry if geometry.geom_type in {"Point", "LineString", "Polygon", "MultiPolygon"} else None


def _prepare(features, frame):
    """The features with an airport role as shapely geometries in both frames, ordered by OSM id. Disused objects and
    features whose geometry cannot be used go to the two lists, which the report carries."""
    out, skipped, closed = [], [], []
    for raw in features:
        try:
            osm = str(raw["osm"])
            tags = {str(k): str(v) for k, v in (raw.get("tags") or {}).items()}
            found = roles(tags)
            if not found:
                continue
            geometry = _usable(raw["geometry"]) if raw.get("geometry") else None
            if geometry is None:
                skipped.append(dict(osm=osm, reason="The geometry is empty, invalid beyond repair or of an unknown type."))
                continue
            entry = dict(osm=osm, tags=tags, roles=found, geometry=geometry, metric=frame(geometry),
                         point=geometry.representative_point(), frame=frame)
        except Exception as error:   # noqa: BLE001 - an inventory of messy map data must not stop on one object
            skipped.append(dict(osm=str(raw.get("osm") if isinstance(raw, dict) else raw),
                                reason=f"The feature could not be read: {type(error).__name__}."))
            continue
        if is_closed(tags, found):
            role = sorted(found & CLOSED_ROLES)[0] if found & CLOSED_ROLES else (
                tags.get("disused:aeroway") or tags.get("abandoned:aeroway"))
            closed.append(dict(osm=osm, role=role, name=tags.get("name") or tags.get("name:en"),
                               icao=tags.get("icao") or None,
                               reason="Disused or abandoned in OSM; it does not count as an airport."))
            continue
        out.append(entry)
    key = lambda item: osm_order(item["osm"])   # noqa: E731
    return sorted(out, key=key), sorted(skipped, key=key), sorted(closed, key=key)


def _find(parents, item):
    while parents[item] != item:
        parents[item] = parents[parents[item]]
        item = parents[item]
    return item


def _union(parents, a, b):
    a, b = _find(parents, a), _find(parents, b)
    if a != b:
        parents[max(a, b)] = min(a, b)


def _components(items, linked):
    parents = list(range(len(items)))
    for i in range(len(items)):
        for j in range(i):
            if linked(items[i], items[j]):
                _union(parents, i, j)
    groups = {}
    for index, item in enumerate(items):
        groups.setdefault(_find(parents, index), []).append(item)
    return [groups[key] for key in sorted(groups)]


def _is_area(feature):
    return feature["geometry"].geom_type in {"Polygon", "MultiPolygon"}


def _same_aerodrome(a, b):
    """The same airport: one ICAO code, or one mapped inside the area of the other (a duplicate node)."""
    code_a, code_b = _first(a["tags"], "icao").upper(), _first(b["tags"], "icao").upper()
    if code_a and code_b:
        return code_a == code_b
    return any(
        _is_area(outer) and outer["metric"].covers(inner["metric"].representative_point())
        for outer, inner in ((a, b), (b, a))
    )


def _new_group(objects, kind_hint=None):
    group = dict(objects=objects, members={}, runways=[], enclosed=False, zone=None, footprint=None,
                 oa=None, oa_match=None, kind_hint=kind_hint)
    areas = [o["metric"] for o in objects if _is_area(o)]
    if areas:
        group["zone"] = unary_union(areas)
    elif objects:
        group["zone"] = unary_union([o["metric"].representative_point() for o in objects])
    return group


def _set_footprint(group):
    """The ground of an airport. `ground` is what is certainly inside the airport: the mapped area and 100 m round
    each runway. `footprint` adds what a bare point stands for: a disc round it, and 500 m round each runway."""
    zone = group["zone"]
    polygon = zone is not None and zone.geom_type != "Point"
    ground = [r["metric"].buffer(ATTACH_DEFAULT_M) for r in group["runways"]]
    parts = [r["metric"].buffer(ATTACH_DEFAULT_M if polygon else 500.0) for r in group["runways"]]
    if zone is not None:
        parts.append(zone if polygon else zone.buffer(ATTACH_POINT_M))
        if polygon:
            ground.append(zone)
    group["ground"] = unary_union(ground) if ground else None
    group["footprint"] = unary_union(parts) if parts else None


def _encloses(fence, footprint):
    coords = list(fence["metric"].coords) if fence["geometry"].geom_type == "LineString" else []
    if len(coords) < 4 or coords[0] != coords[-1]:
        return False
    ring = shapely.Polygon(coords)
    return (ring if ring.is_valid else make_valid(ring)).contains(footprint.centroid)


def _attachment(feature, group, contexts):
    """How an object belongs to an airport: `(distance, enclosing)`, or None where it does not.

    Only an object that says it is aviation (an `aeroway` tag, aviation fuel, an aircraft control tower) may belong
    through the wider footprint. An ordinary petrol station, farm hangar or terminal belongs only where it lies in the
    mapped ground; a fence only when it surrounds the airport or runs within 150 m of its ground; a helipad only
    in the ground, or near a point aerodrome unless it stands in a named place such as a hospital campus."""
    found, metric = feature["roles"], feature["metric"]
    footprint, ground = group["footprint"], group["ground"]
    if footprint is None:
        return None
    if "helipad" in found:
        if ground is not None and ground.distance(metric) <= ATTACH_DEFAULT_M:
            return ground.distance(metric), False
        if group["zone"] is not None and group["zone"].geom_type == "Point" and not any(
                _covers(c, feature) for c in contexts):
            distance = group["zone"].distance(metric)
            return (distance, False) if distance <= ATTACH_POINT_HELIPAD_M else None
        return None
    if "fence" in found and not aviation(feature):
        if _encloses(feature, footprint):
            return 0.0, True
        distance = ground.distance(metric) if ground is not None else None
        return (distance, False) if distance is not None and distance <= ATTACH_FENCE_M else None
    if aviation(feature):
        reach = ATTACH_NAVIGATION_AID_M if "navigationaid" in found else ATTACH_DEFAULT_M
        distance = footprint.distance(metric)
        return (distance, False) if distance <= reach else None
    return (0.0, False) if ground is not None and ground.distance(metric) <= 0.0 else None


def _covers(place, feature):
    """Whether a named place (hospital, campus, hotel) covers an object, both in the metric frame."""
    return place["metric"].covers(feature["metric"].representative_point())


def _group_airports(features):
    """Airports from the aerodrome objects, then from runways and helipads that no aerodrome object claims."""
    aerodromes = [f for f in features if f["roles"] & {"aerodrome", "heliport"}]
    groups = [_new_group(objects) for objects in _components(aerodromes, _same_aerodrome)]
    orphans = []
    for runway in (f for f in features if "runway" in f["roles"]):
        near = [(g["zone"].distance(runway["metric"]), i) for i, g in enumerate(groups)]
        near = [n for n in near if n[0] <= ATTACH_RUNWAY_M]
        if near:
            groups[min(near)[1]]["runways"].append(runway)
        else:
            orphans.append(runway)
    for cluster in _components(orphans, lambda a, b: a["metric"].distance(b["metric"]) <= ATTACH_RUNWAY_M):
        group = _new_group([])
        group["runways"] = cluster
        groups.append(group)
    for group in groups:
        _set_footprint(group)
    pads = []
    contexts = [f for f in features if "context" in f["roles"] and _is_area(f)]
    for feature in features:
        found = feature["roles"]
        if found & {"aerodrome", "heliport", "runway"} or found <= {"military_zone", "context"}:
            continue
        best = None
        for index, group in enumerate(groups):
            attached = _attachment(feature, group, contexts)
            if attached and (best is None or (attached[0], index) < best[:2]):
                best = (attached[0], index, attached[1])
        if best:
            group = groups[best[1]]
            group["enclosed"] = group["enclosed"] or best[2]
            for role in found:
                group["members"].setdefault(role, []).append(feature)
        elif "helipad" in found:
            pads.append(feature)
    for cluster in _components(pads, lambda a, b: a["metric"].distance(b["metric"]) <= HELIPAD_CLUSTER_M):
        group = _new_group([], "heliport")
        group["members"] = {"helipad": cluster}
        group["footprint"] = unary_union([p["metric"].buffer(ATTACH_DEFAULT_M) for p in cluster])
        groups.append(group)
    return groups


def _has_geometry(group):
    return bool(group["objects"] or group["runways"] or group["members"])


def osm_order(osm):
    """Sort key of an OSM reference such as "way/12": the type, then the number (not the text)."""
    kind, _, number = osm.partition("/")
    return kind, int(number) if number.isdigit() else 0


def _anchor(group):
    """The first mapped object of a group, by OSM id, for a stable key and a point to match on."""
    candidates = group["objects"] or group["runways"] or group["members"].get("helipad", [])
    return min(candidates, key=lambda f: osm_order(f["osm"])) if candidates else None


# ----------------------------------------------------------------------------------------------------------------
# Runways
# ----------------------------------------------------------------------------------------------------------------


def _centre_line(feature):
    """The mapped path of a runway (lon/lat points) and the status of its end positions."""
    geometry = feature["geometry"]
    if geometry.geom_type == "LineString":
        coords = [tuple(c) for c in geometry.coords]
        return (coords, "observed") if len(coords) >= 2 and coords[0] != coords[-1] else None
    if geometry.geom_type == "Polygon":
        # An area runway: the middles of the two short sides of its minimum rectangle, found in metres.
        corners = list(feature["metric"].minimum_rotated_rectangle.exterior.coords)[:4]
        if len(corners) < 4:
            return None
        sides = sorted((math.dist(corners[i], corners[(i + 1) % 4]), i) for i in range(4))[:2]
        ends = [feature["frame"].back(((corners[i][0] + corners[(i + 1) % 4][0]) / 2,
                                       (corners[i][1] + corners[(i + 1) % 4][1]) / 2)) for _, i in sides]
        return ends, "derived"
    return None


def _estimated_width(length):
    return 45.0 if length >= 2500 else 30.0 if length >= 1800 else 23.0 if length >= 1200 else 18.0


def _normal_ref(tags):
    return re.sub(r"\s+", "", tags.get("ref", "")).upper()


def _line_heading(line):
    return _bearing(line[0], line[-1]) % 180.0


def _end_to_end(a, b):
    """Whether two paths meet within 30 m at one end each, run the same way within 10 degrees and lie on either side
    of the joint."""
    heading = abs(_line_heading(a) - _line_heading(b))
    if min(heading, 180.0 - heading) > JOIN_HEADING_DEG:
        return False
    for index_a in (0, -1):
        for index_b in (0, -1):
            p, q = a[index_a], b[index_b]
            if _metres(p, q) > JOIN_GAP_M:
                continue
            far_a, far_b = a[-1 if index_a == 0 else 0], b[-1 if index_b == 0 else 0]
            ax = (far_a[0] - p[0]) * metres_per_degree_lon(p[1])
            ay = (far_a[1] - p[1]) * METRES_PER_DEGREE_LAT
            bx = (far_b[0] - q[0]) * metres_per_degree_lon(q[1])
            by = (far_b[1] - q[1]) * METRES_PER_DEGREE_LAT
            if ax * bx + ay * by < 0:
                return True
    return False


def _along(point, origin, axis):
    """Metres from `origin` along a bearing."""
    return _metres(point, origin) * math.cos(math.radians(_bearing(origin, point) - axis)) if point != origin else 0.0


def _join_runways(features):
    """Runways mapped as several ways laid end to end become one. Ways join when they have the same `ref` (or none)
    and meet end to end (see `_end_to_end`). The joined runway has the lowest OSM id and the tags of all the pieces."""
    lines = []
    for feature in features:
        line = _centre_line(feature) if feature["geometry"].geom_type == "LineString" else None
        lines.append(line[0] if line else None)

    def linked(i, j):
        return lines[i] is not None and lines[j] is not None and (
            _normal_ref(features[i]["tags"]) == _normal_ref(features[j]["tags"])) and _end_to_end(lines[i], lines[j])

    out = []
    for part in _components(list(range(len(features))), linked):
        pieces = sorted((features[i] for i in part), key=lambda f: osm_order(f["osm"]))
        if len(pieces) == 1:
            out.append(pieces[0])
            continue
        paths = [lines[i] for i in part]
        ends = [c for path in paths for c in (path[0], path[-1])]
        _, start, finish = max(((_metres(p, q), p, q) for p in ends for q in ends), key=lambda t: t[0])
        axis = _bearing(start, finish)
        chain = []
        for path in sorted(paths, key=lambda path: _along(path[0], start, axis) + _along(path[-1], start, axis)):
            path = path if _along(path[0], start, axis) <= _along(path[-1], start, axis) else path[::-1]
            chain.extend(path[1:] if chain and _metres(chain[-1], path[0]) <= JOIN_GAP_M else path)
        tags = {}
        for piece in reversed(pieces):
            tags.update({k: v for k, v in piece["tags"].items() if v})
        geometry = shapely.LineString(chain)
        names = ", ".join(piece["osm"] for piece in pieces)
        out.append(dict(pieces[0], tags=tags, geometry=geometry, metric=pieces[0]["frame"](geometry),
                        joined=f"Mapped as {len(pieces)} ways laid end to end ({names}); joined into one runway."))
    return out


def _mapped_runway(feature):
    """A runway way with its two ends. The designators are those of its `ref`; the end that starts the path is the
    one whose designator is nearer to the path heading."""
    line = _centre_line(feature)
    if line is None:
        return None
    coords, position_status = line
    start, end = coords[0], coords[-1]
    if _metres(start, end) < 50:
        return None
    heading = _bearing(start, end)
    tags, notes = feature["tags"], []
    if feature.get("joined"):
        notes.append(feature["joined"])
    ref = parse_ref(tags.get("ref", ""))
    designators = [None, None]
    if ref:
        near = [_circular(heading, _number_of(d) * 10) for d in ref]
        first = 0 if near[0] <= near[1] else 1
        designators = [ref[first], ref[1 - first]]
        if (_number_of(ref[0]) - _number_of(ref[1])) % 36 != 18:
            notes.append(f"The designators {ref[0]}/{ref[1]} do not differ by 180 degrees.")
        if min(near) > DESIGNATOR_TOLERANCE_DEG:
            notes.append(f"The ref {tags['ref']} differs from the mapped heading {heading:.1f} by more than "
                         f"{DESIGNATOR_TOLERANCE_DEG:.0f} degrees.")
    elif tags.get("ref"):
        notes.append(f"The ref {tags['ref']!r} is not two designators; they are estimated from the heading.")
    return dict(
        osm=feature["osm"], tags=tags, notes=notes, designators=designators, oa=None, swap=False, how=None,
        designator_source=f"osm:{feature['osm']} ref" if ref else None, position_status=position_status,
        ends=[dict(position=start, heading=heading), dict(position=end, heading=(heading + 180.0) % 360.0)],
        length=sum(_metres(a, b) for a, b in zip(coords, coords[1:])),
    )


def _circular_number(a, b):
    return min((a - b) % 36, (b - a) % 36)


def _oa_ends(oa, swap):
    return oa["ends"][::-1] if swap else oa["ends"]


def _oa_cost(runway, oa, swap):
    """Metres between the mapped ends and the OurAirports ends, summed, or None where OurAirports has no positions."""
    ends = _oa_ends(oa, swap)
    if not all(e["position"] for e in ends):
        return None
    return sum(_metres(ends[i]["position"], runway["ends"][i]["position"]) for i in (0, 1))


def _provisional(runway):
    """The two designators of a mapped runway as far as it can be compared: those of its `ref`, else the heading in
    tens of degrees (the estimate, with no L, C or R). The second value says whether they are mapped."""
    if all(runway["designators"]):
        return list(runway["designators"]), True
    number = math.floor(runway["ends"][0]["heading"] / 10.0 + 0.5) % 36 or 36
    return [f"{number:02d}", f"{(number + 17) % 36 + 1:02d}"], False


def _neighbour(runway, oa, swap):
    """A score (lower is nearer) when an OurAirports runway can be the same pavement as the mapped one although a
    designator differs by one (13/31 published, 14/32 mapped or estimated from the heading), else None. Both numbers
    must be within one and every value OurAirports has must agree: the length within 15%, each heading within 10
    degrees, the centres within 400 m. Equal numbers with another L, C or R are another runway."""
    ends = _oa_ends(oa, swap)
    mapped = [_key(d) for d in _provisional(runway)[0]]
    found = [_key(e["ident"]) for e in ends]
    if not all(mapped) or not all(found):
        return None
    if all(m[0] == f[0] for m, f in zip(mapped, found)) and mapped != found:
        return None
    steps = [_circular_number(m[0], f[0]) for m, f in zip(mapped, found)]
    if max(steps) > 1:
        return None
    score = float(sum(steps))
    if all(e["position"] for e in ends):
        centre = [(ends[0]["position"][k] + ends[1]["position"][k]) / 2 for k in (0, 1)]
        mapped_centre = [(runway["ends"][0]["position"][k] + runway["ends"][1]["position"][k]) / 2 for k in (0, 1)]
        distance = _metres(centre, mapped_centre)
        if distance > END_MATCH_M:
            return None
        score += distance / 1000.0
    if oa["length"] and abs(runway["length"] - oa["length"]) > NEIGHBOUR_LENGTH * oa["length"]:
        return None
    for index in (0, 1):
        heading = ends[index]["heading"]
        if heading is not None and _circular(heading, runway["ends"][index]["heading"]) > NEIGHBOUR_HEADING_DEG:
            return None
    return score


def _pair_runways(runways, candidates):
    """Pair mapped runways with OurAirports runways, each used once, in three passes: by designator, by the summed
    distance of the ends, and by designators one apart where a single pair is left on both sides."""

    def settle(options, how):
        for _, i, j, swap in sorted(options):
            if not runways[i]["oa"] and not candidates[j]["_used"]:
                runways[i]["oa"], runways[i]["swap"], runways[i]["how"] = candidates[j], swap, how
                candidates[j]["_used"] = True

    for oa in candidates:
        oa["_used"] = False
    # 1. The same designators (a surface letter is ignored), the nearer ends first.
    options = []
    for i, runway in enumerate(runways):
        keys = [_key(d) for d in runway["designators"]]
        for j, oa in enumerate(candidates):
            for swap in (False, True):
                if all(keys) and keys == [_key(e["ident"]) for e in _oa_ends(oa, swap)]:
                    cost = _oa_cost(runway, oa, swap)
                    options.append((0.0 if cost is None else cost, i, j, swap))
    settle(options, "designator")
    # 2. Both ends within 400 m, the smallest sum first.
    options = []
    for i, runway in enumerate(runways):
        for j, oa in enumerate(candidates):
            for swap in (False, True):
                cost = _oa_cost(runway, oa, swap)
                if cost is not None and all(
                        _metres(e["position"], runway["ends"][k]["position"]) <= END_MATCH_M
                        for k, e in enumerate(_oa_ends(oa, swap))):
                    options.append((cost, i, j, swap))
    settle(options, "position")
    # 3. Designators one apart, when the pair is mutual and unique among what is left.
    options = {}
    for i, runway in enumerate(runways):
        for j, oa in enumerate(candidates):
            if runway["oa"] or oa["_used"]:
                continue
            scores = [(score, swap) for swap in (False, True) if (score := _neighbour(runway, oa, swap)) is not None]
            if scores:
                options[(i, j)] = min(scores)
    for (i, j), (_, swap) in sorted(options.items()):
        if sum(1 for a, _ in options if a == i) == 1 and sum(1 for _, b in options if b == j) == 1:
            runways[i]["oa"], runways[i]["swap"], runways[i]["how"] = candidates[j], swap, "neighbour"
            candidates[j]["_used"] = True


def _lateral(point, origin, heading):
    """Metres to the left of the line through `origin` along `heading`."""
    dx = (point[0] - origin[0]) * metres_per_degree_lon(origin[1])
    dy = (point[1] - origin[1]) * METRES_PER_DEGREE_LAT
    h = math.radians(heading)
    return -dx * math.cos(h) + dy * math.sin(h)


def _estimate_designators(runways):
    """Designators for mapped runways that have none: the heading in tens of degrees, rounded half up (estimated), and
    L, C, R for two or three parallel runways, by their position across the heading. Runways closer together than one
    runway width get no letter: they are one pavement drawn twice, not two runways."""
    pairs = {}
    for runway in runways:
        number = math.floor(runway["ends"][0]["heading"] / 10.0 + 0.5) % 36 or 36
        runway["numbers"] = (number, (number + 17) % 36 + 1)
        pairs.setdefault(tuple(sorted(runway["numbers"])), []).append(runway)
    for members in pairs.values():
        suffixes = {2: ("L", "R"), 3: ("L", "C", "R")}.get(len(members))
        if not suffixes:
            if len(members) > 3:
                for runway in members:
                    runway["notes"].append("More than three parallel runways: no L, C or R is estimated.")
            continue
        origin, heading = members[0]["ends"][0]["position"], members[0]["ends"][0]["heading"]
        ordered = sorted(members, key=lambda r: -_lateral(r["ends"][0]["position"], origin, heading))
        offsets = [_lateral(r["ends"][0]["position"], origin, heading) for r in ordered]
        width = max(length_m(r["tags"].get("width")) or _estimated_width(r["length"]) for r in ordered)
        if any(a - b < width for a, b in zip(offsets, offsets[1:])):
            for runway in members:
                runway["notes"].append("Runways closer together than one runway width: no L, C or R is estimated.")
            continue
        for runway, suffix in zip(ordered, suffixes):
            along = _circular(runway["ends"][0]["heading"], heading) < 90
            runway["suffixes"] = (suffix, OPPOSITE[suffix]) if along else (OPPOSITE[suffix], suffix)


def _assemble_runways(group, elevation, oa_rows, report):
    """Runway records of the group: mapped ways merged with the OurAirports rows of the same airport."""
    candidates = [_oa_runway(r) for r in oa_rows if _text(r.get("closed")) != "1"]
    runways = []
    for feature in _join_runways(sorted(group["runways"], key=lambda f: osm_order(f["osm"]))):
        runway = _mapped_runway(feature)
        if runway is not None:
            runways.append(runway)
    runways.sort(key=lambda r: osm_order(r["osm"]))
    _pair_runways(runways, candidates)
    for runway in runways:
        oa = runway["oa"]
        if oa is None:
            pass
        elif runway["how"] == "neighbour":
            published = [e["ident"] for e in _oa_ends(oa, runway["swap"])]
            mapped, from_ref = _provisional(runway)
            if mapped != published:
                report.append(dict(
                    field="designator", runway="/".join(mapped), osm=runway["osm"], osm_value="/".join(mapped),
                    ourairports="/".join(published), kept="ourairports",
                    note="The designators differ by one. The published OurAirports designator is used, because a "
                         "published designator beats one " + (
                             "mapped by hand." if from_ref else "estimated from the true heading.")))
            runway["designators"] = published
            runway["designator_source"] = f"ourairports:runways:{oa['id']} (published designator)"
        elif all(runway["designators"]) and all(e["ident"] for e in _oa_ends(oa, runway["swap"])) and [
                _key(d) for d in runway["designators"]] != [_key(e["ident"]) for e in _oa_ends(oa, runway["swap"])]:
            # The same pavement by position, but another number: the map's ref is kept and the difference reported.
            report.append(dict(
                field="designator", runway="/".join(runway["designators"]), osm=runway["osm"],
                osm_value="/".join(runway["designators"]),
                ourairports="/".join(e["ident"] for e in _oa_ends(oa, runway["swap"])), kept="osm",
                note="The OSM ref and the OurAirports designators differ for the runway found at the same position."))
        elif not any(runway["designators"]):
            found = [e["ident"] for e in _oa_ends(oa, runway["swap"])]
            if all(found):
                runway["designators"] = found
                runway["designator_source"] = (
                    f"ourairports:runways:{oa['id']} (published designator, not estimated from the true heading)")
        runway["estimate"] = not all(runway["designators"])
    _estimate_designators([r for r in runways if r["estimate"]])
    for oa in candidates:
        if oa["_used"]:
            continue
        idents = [oa["ends"][0]["ident"] or oa["ends"][0]["raw_ident"] or None,
                  oa["ends"][1]["ident"] or oa["ends"][1]["raw_ident"] or None]
        runways.append(dict(
            osm=None, tags={}, notes=[], oa=oa, swap=False, designators=idents, estimate=False, how=None,
            designator_source=f"ourairports:runways:{oa['id']}", length=None,
            ends=[dict(position=e["position"], heading=e["heading"]) for e in oa["ends"]]))
        if group["runways"]:
            report.append(dict(
                field="runway", runway="/".join(i or "?" for i in idents), osm=None,
                ourairports=f"runways:{oa['id']}", kept="ourairports",
                note="OurAirports lists a runway that is not mapped in OSM."))
    records = [_runway_record(r, elevation, report) for r in runways]
    return sorted(records, key=lambda r: (r["designators"], osm_order(r["osm"]) if r["osm"] else ("", 0)))


def _runway_record(runway, airport_elevation, report):
    oa, swap, osm = runway["oa"], runway["swap"], runway["osm"]
    tags = runway["tags"]
    source = f"osm:{osm}" if osm else None
    oa_source = f"ourairports:runways:{oa['id']}" if oa else None
    oa_ends = [oa["ends"][int(swap)], oa["ends"][int(not swap)]] if oa else [{}, {}]
    found = []   # disagreements, completed with the runway name once the ends are in order
    ends = []
    for index, end in enumerate(runway["ends"]):
        oa_end = oa_ends[index]
        designator = runway["designators"][index]
        if designator:
            designation = _value(designator, "observed", runway["designator_source"])
        elif runway.get("numbers"):
            suffix = runway.get("suffixes", ("", ""))[index]
            designation = _value(f"{runway['numbers'][index]:02d}{suffix}", "estimated",
                                 "rule: heading in tens of degrees, L, C, R by position")
        else:
            designation = _missing()
        # Heading: from the mapped geometry, else the OurAirports column or end positions, else the designator.
        other = oa_ends[1 - index].get("position")
        if osm:
            heading = _value(_heading(end["heading"]), "derived", f"{source} geometry")
            mapped = oa_end.get("heading")
            if mapped is not None and _circular(end["heading"], mapped) > HEADING_TOLERANCE_DEG:
                found.append(dict(
                    field="heading", end=designation["value"], osm=_heading(end["heading"]),
                    ourairports=_heading(mapped), difference=_round(_circular(end["heading"], mapped)), kept="osm"))
        elif oa_end.get("heading") is not None:
            heading = _value(_heading(oa_end["heading"]), "observed", oa_source)
        elif oa_end.get("position") and other:
            heading = _value(_heading(_bearing(oa_end["position"], other)), "derived", f"{oa_source} end positions")
        elif designation["value"] and designation["value"][:2].isdigit():
            heading = _value(_heading(_number_of(designation["value"]) * 10.0), "estimated",
                             "rule: designator times ten, magnetic taken as true")
        else:
            heading = _missing()
        position = end["position"] if osm else oa_end.get("position")
        if position:
            end_position = _value(_position(position), runway.get("position_status", "observed") if osm else "observed",
                                  source or oa_source)
        else:
            end_position = _missing()
        if oa_end.get("displaced") is not None:
            displaced = _value(_round(oa_end["displaced"]), "observed", oa_source)
        else:
            displaced = _value(0.0, "estimated", "rule: no displaced threshold recorded")
        if position and heading["value"] is not None:
            threshold = _value(_position(_move(position, heading["value"], displaced["value"])),
                               "derived" if displaced["status"] == "observed" else "estimated",
                               "runway end moved along the heading by the displacement" if displaced["status"] == "observed"
                               else "rule: no displaced threshold is recorded, so the threshold is the runway end")
        else:
            threshold = _missing()
        if oa_end.get("elevation") is not None:
            elevation = _value(_round(oa_end["elevation"]), "observed", oa_source)
        elif airport_elevation["value"] is not None:
            elevation = _value(airport_elevation["value"], "estimated", "rule: airport elevation applied to the end")
        else:
            elevation = _missing()
        ends.append(dict(designator=designation, true_heading_deg=heading, runway_end=end_position,
                         threshold=threshold, displaced_threshold_m=displaced, elevation_m=elevation))
    # The lower runway number comes first (01 before 19, 18 before 36), whatever way the path was drawn.
    ends.sort(key=lambda e: (
        not (e["designator"]["value"] or "")[:2].isdigit(), int((e["designator"]["value"] or "0")[:2]) if (
            e["designator"]["value"] or "")[:2].isdigit() else 0,
        e["true_heading_deg"]["value"] is None, e["true_heading_deg"]["value"] or 0.0))
    if osm:
        length = _value(_round(runway["length"]), "derived", f"{source} geometry")
        if oa and oa["length"] and abs(runway["length"] - oa["length"]) > LENGTH_TOLERANCE * oa["length"]:
            found.append(dict(field="length", osm=_round(runway["length"]), ourairports=_round(oa["length"]),
                              difference=_round(runway["length"] - oa["length"]), kept="osm"))
    elif oa and oa["length"] is not None:
        length = _value(_round(oa["length"]), "observed", oa_source)
    else:
        length = _missing()
    mapped_width = length_m(tags.get("width"))
    if mapped_width:
        width = _value(_round(mapped_width), "observed", f"{source} width")
    elif oa and oa["width"] is not None:
        width = _value(_round(oa["width"]), "observed", oa_source)
    elif length["value"]:
        width = _value(_estimated_width(length["value"]), "estimated", "rule: width from the runway length")
    else:
        width = _missing()
    raw_surface = _text(tags.get("surface")).casefold()
    mapped_surface = _surface(raw_surface) or raw_surface
    if mapped_surface:
        # The family (asphalt) is a reading of the tag (paved, fine_gravel): derived unless the tag says it itself.
        surface = (_value(mapped_surface, "observed", f"{source} surface") if mapped_surface == raw_surface else
                   _value(mapped_surface, "derived", f"{source} surface={raw_surface}, read as {mapped_surface}"))
        if oa and oa["surface"] and _surface(tags.get("surface")) and _surface(tags.get("surface")) != oa["surface"]:
            found.append(dict(field="surface", osm=raw_surface, ourairports=oa["raw_surface"], kept="osm"))
    elif oa and (oa["surface"] or oa["raw_surface"]):
        surface = _value(oa["surface"] or oa["raw_surface"], "observed", oa_source)
    elif length["value"]:
        surface = _value("asphalt", "estimated", "rule: asphalt where no surface is recorded")
    else:
        surface = _missing()
    lit_tag = tags.get("lit", "").casefold()
    if lit_tag in {"yes", "no", "automatic", "sunset-sunrise"}:
        lit = _value(lit_tag != "no", "observed", f"{source} lit")
    elif oa and oa["lit"] is not None:
        lit = _value(oa["lit"], "observed", oa_source)
    elif length["value"] is not None:
        lit = _value(length["value"] >= 1200, "estimated", "rule: lit from a runway length of 1200 m")
    else:
        lit = _missing()
    name = "/".join(e["designator"]["value"] or "?" for e in ends)
    report.extend(dict(item, runway=name) for item in found)
    return dict(
        designators=name, osm=osm,
        geometry="osm" if osm else "ourairports", length_m=length, width_m=width, surface=surface, lit=lit,
        ends=ends, notes=sorted(runway["notes"]), ourairports=oa["id"] if oa else None,
    )


# ----------------------------------------------------------------------------------------------------------------
# One airport
# ----------------------------------------------------------------------------------------------------------------


def _tag(group, key):
    """The first non-empty value of a tag over the aerodrome objects (areas before points) and its OSM object.
    A heliport that is only a helipad takes it from the pads."""
    objects = group["objects"] or group["members"].get("helipad", [])
    for obj in sorted(objects, key=lambda o: (not _is_area(o), osm_order(o["osm"]))):
        if _text(obj["tags"].get(key)):
            return _text(obj["tags"][key]), obj["osm"]
    return None, None


def _oa_kind(row):
    return {"large_airport": "international_airport", "medium_airport": "regional_airport",
            "small_airport": "airfield", "heliport": "heliport", "seaplane_base": "airfield"}.get(
        _text(row.get("type")))


def _kind(group, oa_row, longest, has_iata, military_zones):
    anchor = _anchor(group)
    tags = {}
    for obj in group["objects"]:
        tags.update(obj["tags"])
    source = anchor["osm"] if anchor else None
    if group["objects"] and all("heliport" in o["roles"] for o in group["objects"]):
        return _value("heliport", "observed", f"osm:{source} aeroway=heliport")
    if group["kind_hint"] == "heliport":
        return _value("heliport", "derived", "rule: helipad outside any aerodrome")
    aerodrome = tags.get("aerodrome", "").casefold()
    if tags.get("military") == "airfield" or "military" in {aerodrome, tags.get("aerodrome:type", "").casefold()}:
        return _value("military", "observed", f"osm:{source} military tags")
    if anchor and any(zone.covers(anchor["metric"].representative_point()) for zone in military_zones):
        return _value("military", "derived", "inside a landuse=military area")
    if aerodrome in {"international", "regional"}:
        return _value(f"{aerodrome}_airport", "observed", f"osm:{source} aerodrome={aerodrome}")
    if aerodrome in {"airstrip", "private", "other", "gliding"}:
        return _value("airfield", "observed", f"osm:{source} aerodrome={aerodrome}")
    if oa_row and _oa_kind(oa_row):
        return _value(_oa_kind(oa_row), "derived", f"ourairports:airports:{_text(oa_row.get('ident'))} type")
    if has_iata and longest >= 2500:
        return _value("international_airport", "estimated", "rule: IATA code and a runway of 2500 m or more")
    if has_iata:
        return _value("regional_airport", "estimated", "rule: IATA code")
    return _value("airfield", "estimated", "rule: no IATA code")


def _coverage(group, kind, runways):
    members = group["members"]
    items = {}

    def add(name, found, detail=None):
        items[name] = dict(
            count=found, status="observed" if found else "missing", detail=detail or {},
            fallback=None if found else dict(rule=FALLBACKS[name], status="estimated"))

    def refs(role):
        mapped = members.get(role, [])
        return dict(with_ref=sum(1 for m in mapped if m["tags"].get("ref")),
                    without_ref=sum(1 for m in mapped if not m["tags"].get("ref")))

    mapped = [r for r in runways if r["osm"]]

    def tagged(value):
        """Taken from the map: a value observed in OSM, not one OurAirports filled in."""
        return value["status"] in {"observed", "derived"} and (value["source"] or "").startswith("osm:")

    add("runways", len(mapped), dict(
        with_ref=sum(1 for r in mapped if all(tagged(e["designator"]) for e in r["ends"])),
        with_width=sum(1 for r in mapped if tagged(r["width_m"])),
        with_surface=sum(1 for r in mapped if tagged(r["surface"])),
        with_lit=sum(1 for r in mapped if tagged(r["lit"]))))
    add("stands", len(members.get("parking_position", [])), refs("parking_position"))
    add("gates", len(members.get("gate", [])), refs("gate"))
    add("jet_bridges", len(members.get("jet_bridge", [])))
    add("holding_positions", len(members.get("holding_position", [])))
    taxis = members.get("taxiway", []) + members.get("taxilane", [])
    add("taxiways", len(taxis), dict(taxiway=len(members.get("taxiway", [])), taxilane=len(members.get("taxilane", []))))
    named = [t for t in taxis if t["tags"].get("ref")]
    add("taxiway_names", len(named), dict(with_ref=len(named), without_ref=len(taxis) - len(named),
                                          refs=sorted({t["tags"]["ref"] for t in named})))
    by_value = dict.fromkeys(NAVIGATION_AIDS, 0)
    other = 0
    for aid in members.get("navigationaid", []):
        for value in aid["tags"].get("navigationaid", "").split(";"):
            value = value.strip().casefold()
            if value in by_value:
                by_value[value] += 1
            elif value:
                other += 1
    for name in NAVIGATION_AIDS:
        add(f"navaid_{name}", by_value[name])
    add("tower", len(members.get("tower", [])))
    add("windsocks", len(members.get("windsock", [])))
    add("hangars", len(members.get("hangar", [])))
    add("terminals", len(members.get("terminal", [])))
    fences = members.get("fence", [])
    add("perimeter_fence", len(fences), dict(
        mapped_length_m=_round(sum(f["metric"].length for f in fences)), closed_ring_around_airport=group["enclosed"]))
    add("fuel", len(members.get("fuel", [])))
    add("helipads", len(members.get("helipad", [])))
    wanted = {"heliport": ("helipads", *COMMON)}.get(kind, (*FIXED_WING, *COMMON))
    keep = [name for name in items if name in wanted or (name == "helipads" and items[name]["count"])]
    out = {name: items[name] for name in sorted(keep)}
    if other:
        out["navaid_other"] = dict(count=other, status="observed", detail={}, fallback=None)
    return dict(items=out, missing=sorted(n for n, i in out.items() if i["status"] == "missing"))


def _reference_point(group, oa_row, oa_source):
    """A mapped aerodrome node; else the centre of its area; else of the mapped runways or pads; else OurAirports."""
    nodes = [o for o in group["objects"] if o["geometry"].geom_type == "Point"]
    areas = [o for o in group["objects"] if _is_area(o)]
    if nodes:
        node = min(nodes, key=lambda o: osm_order(o["osm"]))
        return _value(_position((node["geometry"].x, node["geometry"].y)), "observed", f"osm:{node['osm']}")
    if areas:
        area = min(areas, key=lambda o: osm_order(o["osm"]))
        polygon = area["geometry"]
        centre = polygon.centroid if polygon.contains(polygon.centroid) else polygon.representative_point()
        return _value(_position((centre.x, centre.y)), "derived", f"osm:{area['osm']} area centre")
    parts = [r["geometry"] for r in group["runways"]] or [p["geometry"] for p in group["members"].get("helipad", [])]
    if parts:
        centre = unary_union(parts).centroid
        return _value(_position((centre.x, centre.y)), "derived", "centre of the mapped runways or pads")
    if oa_row:
        lat, lon = _number(oa_row.get("latitude_deg")), _number(oa_row.get("longitude_deg"))
        if lat is not None and lon is not None:
            return _value(_position((lon, lat)), "observed", oa_source)
    return _missing()


def _context_name(point, context):
    """The name of the smallest named place around a point, else of the nearest within 150 m (derived)."""
    here = Point(point)
    enclosing = [c for c in context if _is_area(c) and c["geometry"].covers(here)]
    if enclosing:
        found, how = min(enclosing, key=lambda c: (c["geometry"].area, osm_order(c["osm"]))), "enclosing"
    else:
        near = [(_metres(point, nearest_points(c["geometry"], here)[0].coords[0]), osm_order(c["osm"]), c)
                for c in context]
        near = [n for n in near if n[0] <= CONTEXT_REACH_M]
        if not near:
            return None
        found, how = min(near, key=lambda n: n[:2])[2], "nearest"
    name = found["tags"].get("name") or found["tags"].get("name:en")
    return _value(name, "derived", f"osm:{found['osm']} name of the {how} named place")


def _record(group, oa_row, oa_runway_rows, military_zones, report, context=()):
    """The record and the coverage of one airport, with the OurAirports row (or None) already chosen."""
    oa_ident = _text(oa_row.get("ident")) if oa_row else None
    oa_source = f"ourairports:airports:{oa_ident}" if oa_row else None
    notes = []
    mapped_icao, icao_object = _tag(group, "icao")
    mapped_icao = mapped_icao.split(";")[0].strip().upper() if mapped_icao else None
    if mapped_icao and _ICAO.fullmatch(mapped_icao):
        icao = _value(mapped_icao, "observed", f"osm:{icao_object} icao")
    elif oa_row and oa_icao(oa_row):
        icao = _value(oa_icao(oa_row), "observed", oa_source)
    else:
        icao = _missing()
    mapped_iata, iata_object = _tag(group, "iata")
    mapped_iata = mapped_iata.split(";")[0].strip().upper() if mapped_iata else None
    oa_iata = _text(oa_row.get("iata_code")).upper() if oa_row else ""
    if mapped_iata and _IATA.fullmatch(mapped_iata):
        iata = _value(mapped_iata, "observed", f"osm:{iata_object} iata")
        if oa_iata and oa_iata != mapped_iata:
            report.append(dict(field="iata", osm=mapped_iata, ourairports=oa_iata, kept="osm"))
    elif _IATA.fullmatch(oa_iata):
        iata = _value(oa_iata, "observed", oa_source)
    else:
        iata = _missing()
    mapped_name, name_object = _tag(group, "name")
    if mapped_name:
        name = _value(mapped_name, "observed", f"osm:{name_object} name")
    elif oa_row and _text(oa_row.get("name")):
        name = _value(_text(oa_row["name"]), "observed", oa_source)
    else:
        name = _missing()
    reference = _reference_point(group, oa_row, oa_source)
    if name["status"] == "missing" and reference["value"] and context:
        name = _context_name(reference["value"], context) or name
    if oa_row and reference["status"] != "missing" and reference["source"] != oa_source:
        lat, lon = _number(oa_row.get("latitude_deg")), _number(oa_row.get("longitude_deg"))
        if lat is not None and lon is not None and _metres(reference["value"], (lon, lat)) > REFERENCE_TOLERANCE_M:
            report.append(dict(field="reference_point", osm=reference["value"], ourairports=_position((lon, lat)),
                               difference=_round(_metres(reference["value"], (lon, lat))), kept="osm"))
    mapped_ele, ele_object = _tag(group, "ele")
    mapped_ele = _signed_metres(mapped_ele)
    oa_ele = _number(oa_row.get("elevation_ft")) if oa_row else None
    if mapped_ele is not None:
        elevation = _value(_round(mapped_ele), "observed", f"osm:{ele_object} ele")
        if oa_ele is not None and abs(mapped_ele - oa_ele * FOOT_M) > ELEVATION_TOLERANCE_M:
            report.append(dict(field="elevation", osm=_round(mapped_ele), ourairports=_round(oa_ele * FOOT_M),
                               difference=_round(mapped_ele - oa_ele * FOOT_M), kept="osm"))
    elif oa_ele is not None:
        elevation = _value(_round(oa_ele * FOOT_M), "observed", oa_source)
    else:
        elevation = _missing()
    anchor = _anchor(group)
    identifier = icao["value"]
    if identifier is None and oa_ident:
        identifier = oa_ident
        notes.append(f"No ICAO code in the sources. The OurAirports identifier {oa_ident} is the key.")
    elif identifier is None and anchor:
        identifier = "local-" + anchor["osm"].replace("/", "-")
        notes.append(f"No ICAO code in the sources. The key {identifier} is derived from the OSM object "
                     f"{anchor['osm']}.")
    runways = _assemble_runways(group, elevation, oa_runway_rows, report)
    longest = max((r["length_m"]["value"] or 0 for r in runways), default=0)
    kind = _kind(group, oa_row, longest, iata["value"] is not None, military_zones)
    helipads = [dict(osm=p["osm"], position=_position((p["point"].x, p["point"].y)), ref=p["tags"].get("ref"))
                for p in sorted(group["members"].get("helipad", []), key=lambda p: osm_order(p["osm"]))]
    geometry = "osm" if _has_geometry(group) else "ourairports_only"
    if geometry == "ourairports_only":
        notes.append("No geometry in OSM. The airport is a gateway known only from OurAirports.")
    elif group.get("outside_area"):
        geometry = "osm_outside_area"
        notes.append("The airport is mapped in OSM but lies beyond the near distance of the area. It is a gateway "
                     "known from OurAirports within its radius, and keeps its OSM name, objects and runways.")
    record = dict(
        id=identifier, icao=icao, iata=iata, name=name, kind=kind, reference_point=reference,
        elevation_m=elevation, geometry=geometry,
        osm=sorted((o["osm"] for o in group["objects"]), key=osm_order),
        ourairports=dict(ident=oa_ident, id=_text(oa_row.get("id")), match=group["oa_match"]) if oa_row else None,
        runways=runways, helipads=helipads, notes=notes,
    )
    english, english_object = _tag(group, "name:en")
    if english:
        record["name_en"] = _value(english, "observed", f"osm:{english_object} name:en")
    return record, _coverage(group, kind["value"], runways)


# ----------------------------------------------------------------------------------------------------------------
# The function
# ----------------------------------------------------------------------------------------------------------------


def _icao_like(codes):
    return {c for c in codes if _ICAO.fullmatch(c)}


def _has_position(row):
    return _number(row.get("latitude_deg")) is not None and _number(row.get("longitude_deg")) is not None


def _index_rows(rows):
    """What the pairing needs from each OurAirports row, read once: its codes, its position and its kind."""
    out = []
    for row in rows:
        lon, lat = _number(row.get("longitude_deg")), _number(row.get("latitude_deg"))
        codes = _oa_codes(row)
        out.append(dict(
            row=row, position=None if lon is None or lat is None else (lon, lat), codes=codes, like=_icao_like(codes),
            ident=_text(row.get("ident")).upper(), others={_text(row.get(c)).upper() for c in ("gps_code", "icao_code")},
            iata=_text(row.get("iata_code")).upper(), heliport=_text(row.get("type")) == "heliport"))
    return out


def _pair_oa(groups, table):
    """Pair the OSM airports with OurAirports rows, each row once, whatever the order of the groups:

    1. by code: first the exact `ident`, then `gps_code` or `icao_code`, across all groups; then by IATA code;
    2. by position within 2 km, nearest pair first, for what is left. Never when both sides carry ICAO-like codes that
       differ (two airports), and a heliport only pairs with a heliport."""
    ordered = sorted(groups, key=lambda g: osm_order(_anchor(g)["osm"]))
    taken = set()
    codes = {id(g): _icao_like({_first(o["tags"], "icao").upper() for o in g["objects"]} - {""}) for g in ordered}
    iatas = {id(g): {_first(o["tags"], "iata").upper() for o in g["objects"]} - {""} for g in ordered}

    def assign(group, index, how):
        group["oa"], group["oa_match"] = table[index]["row"], how
        taken.add(index)

    for field in ("ident", "others"):
        for group in ordered:
            if group["oa"] or not codes[id(group)]:
                continue
            for index, entry in enumerate(table):
                found = {entry[field]} if field == "ident" else entry[field]
                if index not in taken and codes[id(group)] & found:
                    assign(group, index, "icao")
                    break

    def conflict(group, entry):
        return bool(codes[id(group)] and entry["like"] and not codes[id(group)] & entry["like"])

    for group in ordered:
        if group["oa"] or not iatas[id(group)]:
            continue
        for index, entry in enumerate(table):
            if index not in taken and entry["iata"] in iatas[id(group)] and not conflict(group, entry):
                assign(group, index, "iata")
                break
    options = []
    for number, group in enumerate(ordered):
        if group["oa"]:
            continue
        anchor = _anchor(group)
        heliport = group["kind_hint"] == "heliport" or bool(
            group["objects"] and all("heliport" in o["roles"] for o in group["objects"]))
        here = (anchor["point"].x, anchor["point"].y)
        dlat = POSITION_MATCH_M / METRES_PER_DEGREE_LAT
        dlon = POSITION_MATCH_M / metres_per_degree_lon(here[1])
        for index, entry in enumerate(table):
            if index in taken or entry["position"] is None or entry["heliport"] != heliport:
                continue
            if abs(entry["position"][0] - here[0]) > dlon or abs(entry["position"][1] - here[1]) > dlat:
                continue
            distance = _metres(here, entry["position"])
            if distance <= POSITION_MATCH_M and not conflict(group, entry):
                options.append((distance, entry["ident"], number, index))
    for _, _, number, index in sorted(options):
        if not ordered[number]["oa"] and index not in taken:
            assign(ordered[number], index, "position")


def _origin(area, features):
    if area is not None and not area.is_empty:
        return area.centroid.x, area.centroid.y
    for feature in features:
        try:
            geometry = _usable(feature["geometry"])
        except Exception:   # noqa: BLE001 - see _prepare
            continue
        if geometry is not None:
            point = geometry.representative_point()
            return point.x, point.y
    return None


def _area(area):
    if isinstance(area, (list, tuple)):
        area = shapely.box(*area)
    elif isinstance(area, dict):
        area = shape(area)
    if area is not None and not area.is_valid:
        area = make_valid(area)
    return area


def find_airports(features, ourairports=None, *, area=None, near_km=10.0, ourairports_radius_km=30.0,
                  ourairports_types=OURAIRPORTS_TYPES):
    """The airports of an area and what is known about each (see the module docstring).

    features: OSM features `{"osm", "tags", "geometry"}` (lon/lat GeoJSON); objects of no airport role are ignored. A
        feature whose geometry is empty or cannot be repaired is skipped and listed in `report.skipped`.
    ourairports: `{"airports": [rows], "runways": [rows]}` of the OurAirports CSV files, or None.
    area: a shapely geometry or GeoJSON geometry (lon/lat) or a [west, south, east, north] box. OSM airports within
        `near_km` of it count. An airport beyond that, if OurAirports has it within `ourairports_radius_km`, and an
        OurAirports airport that OSM lacks become gateways (`osm_outside_area`, `ourairports_only`). Without an area
        every OSM airport counts and no gateway is added.
    """
    area = _area(area)
    rows = sorted(
        (r for r in (ourairports or {}).get("airports", [])
         if _text(r.get("type")) in ourairports_types and _text(r.get("ident"))),
        key=lambda r: (_text(r["ident"]), _text(r.get("id"))))
    runway_rows = {}
    for row in (ourairports or {}).get("runways", []):
        runway_rows.setdefault(_text(row.get("airport_ident")), []).append(row)
    for found in runway_rows.values():
        found.sort(key=lambda r: (_text(r.get("id")), _text(r.get("le_ident"))))
    origin = _origin(area, features)
    if origin is None:
        return _result([], [], [], 0, near_km, ourairports_radius_km, ourairports_types, [], [])
    frame = _Frame(*origin)
    prepared, skipped, closed = _prepare(features, frame)
    context = [f for f in prepared if "context" in f["roles"]]
    military = [f["metric"] for f in prepared if "military_zone" in f["roles"] and _is_area(f)]
    metric_area = frame(area) if area is not None and not area.is_empty else None
    found = _group_airports(prepared)
    table = _index_rows(rows)
    _pair_oa(found, table)
    groups, outside = [], 0
    for group in found:
        if metric_area is None or group["footprint"].distance(metric_area) <= near_km * 1000.0:
            groups.append(group)
            continue
        row = group["oa"]
        if row is not None and _has_position(row) and frame(
                Point(_number(row["longitude_deg"]), _number(row["latitude_deg"]))).distance(
                metric_area) <= ourairports_radius_km * 1000.0:
            group["outside_area"] = True
            groups.append(group)
        else:
            outside += 1
    if metric_area is not None:
        used = {id(g["oa"]) for g in found if g["oa"] is not None}
        west, south, east, north = area.bounds
        reach = ourairports_radius_km * 1000.0
        dlat = reach / METRES_PER_DEGREE_LAT
        dlon = reach / metres_per_degree_lon(min(max(abs(south), abs(north)), 89.0))
        for entry in table:
            row = entry["row"]
            if id(row) in used or entry["position"] is None:
                continue
            lon, lat = entry["position"]
            if not (west - dlon <= lon <= east + dlon and south - dlat <= lat <= north + dlat):
                continue
            point = Point(lon, lat)
            if frame(point).distance(metric_area) <= reach:
                group = _new_group([], "heliport" if _text(row.get("type")) == "heliport" else None)
                group["oa"], group["oa_match"] = row, "ident"
                groups.append(group)
    records, entries = [], []
    for group in groups:
        oa = group["oa"]
        local = []
        record, coverage = _record(group, oa, runway_rows.get(_text(oa["ident"]), []) if oa else [], military, local,
                                   context)
        for item in local:
            item["airport"] = record["id"]
        records.append(record)
        entries.append(dict(id=record["id"], geometry=record["geometry"], missing=coverage["missing"],
                            coverage=coverage["items"], disagreements=sorted(local, key=_disagreement_order)))
    return _result(records, entries, [d for e in entries for d in e["disagreements"]], outside, near_km,
                   ourairports_radius_km, ourairports_types, skipped, closed)


def _disagreement_order(item):
    return (item["field"], item.get("runway") or "", str(item.get("end") or ""))


def _result(records, entries, disagreements, outside, near_km, radius_km, types, skipped, closed):
    order = sorted(range(len(records)), key=lambda i: (
        records[i]["id"] or "", [osm_order(o) for o in records[i]["osm"]], i))
    records, entries = [records[i] for i in order], [entries[i] for i in order]
    seen = {}
    for record, entry in zip(records, entries):
        seen[record["id"]] = seen.get(record["id"], 0) + 1
        if seen[record["id"]] > 1:
            record["id"] = entry["id"] = f"{record['id']}-{seen[record['id']]}"
    for entry in entries:
        for item in entry["disagreements"]:
            item["airport"] = entry["id"]
    by_kind = {}
    for record in records:
        by_kind[record["kind"]["value"]] = by_kind.get(record["kind"]["value"], 0) + 1
    report = dict(
        summary=dict(
            airports=len(records), mapped=sum(1 for r in records if r["geometry"] == "osm"),
            gateways=sum(1 for r in records if r["geometry"] != "osm"),
            by_kind=dict(sorted(by_kind.items())), outside_area=outside, disagreements=len(disagreements),
            skipped_features=len(skipped), closed=len(closed)),
        parameters=dict(
            near_km=near_km, ourairports_radius_km=radius_km, ourairports_types=list(types),
            heading_tolerance_deg=HEADING_TOLERANCE_DEG, length_tolerance=LENGTH_TOLERANCE,
            elevation_tolerance_m=ELEVATION_TOLERANCE_M),
        airports=entries, skipped=skipped, closed=closed,
    )
    return dict(version=VERSION, airports=records, report=report)
