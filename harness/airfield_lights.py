# SPDX-License-Identifier: GPL-3.0-or-later
"""Airfield lights and PAPI from OSM `aeroway=navigationaid` and from rules on the mapped runways and taxiways.

An area with an `airfield` block (and `airfield.lights` not false) gets a light layer, `airfield_lights`, next to the
paint of airfield.py. Each light is one point with a kind, the bearing of its axis and the colour it shows toward each
of the two directions along that axis, so the game can pick the colour from where the camera stands. A PAPI unit also
carries its transition angle.

Mapped lights come first (status Observed for the position): nodes, and ways as rows laid out at the spacing of the
kind. Where a kind is not mapped for a runway (end) or taxiway, a rule fills in, status Estimated. Every number of a
rule is one constant below. The colours follow ICAO Annex 14 (Derived): the table `COLOURS` names the codes, and the
functions of this module only pick codes.

Lights are produced in local metres (x east, y north) by `airfield_lights`, a pure function of the runways, taxiways
and mapped objects; `light_layer` reads an area and returns the scene layer.

    "airfield": {"markings": true, "lights": true, "papi_deg": 3.0, "lit_min_length_m": 1200}
"""

import math
from collections import Counter

from shapely import STRtree
from shapely.geometry import LineString, Point, box
from shapely.ops import substring

from .airfield import AIMING_POINT_TABLE, _displacements, _line, _paved, _table_row, _unit
from .geography_osm import _tags, area_extract_path, read_extract
from .osm_values import length_m

VERSION = 1
KINDS = ("rwe", "rwc", "rwt", "tdz", "txe", "txc", "als", "papi")
KIND_NAMES = {
    "rwe": "runway edge", "rwc": "runway centre line", "rwt": "runway threshold and end", "tdz": "touchdown zone",
    "txe": "taxiway edge", "txc": "taxiway centre line", "als": "approach lighting", "papi": "PAPI unit",
}
# Colour codes of a light toward one direction of its axis; 0 means it is not visible from that side.
COLOURS = ("none", "white", "yellow", "red", "green", "blue")
NONE, WHITE, YELLOW, RED, GREEN, BLUE = range(6)
STATUSES = ("Observed", "Derived", "Estimated")
OBSERVED, DERIVED, ESTIMATED = range(3)
COLUMNS = ("id", "lon", "lat", "kind", "bearing", "fwd", "back", "angle", "status", "angleStatus")
# `fwd` is the colour seen by an observer on the +axis side of the light (ahead of it along `bearing`), `back` the
# colour seen from the -axis side. Runway lights have the runway's start-to-end bearing; a PAPI unit the bearing of a
# landing aircraft, so only `back` shows (the pilot is behind the unit, looking along the bearing).

# Rules (status Estimated unless said otherwise). Distances in metres.
MIN_RUNWAY_M = 100.0               # a shorter runway way is no runway for the rules (a scrap of a mapped way)
LIT_MIN_LENGTH_M = 1200.0           # a runway with no `lit` tag is lit from this length
EDGE_SPACING_M, EDGE_OFFSET_M = 60.0, 1.0      # runway edge lights, both edges, this far outside the pavement
CENTRE_SPACING_M, CENTRE_MIN_LENGTH_M = 30.0, 1800.0    # runway centre line lights, only on runways this long
TDZ_MIN_LENGTH_M = 1800.0           # touchdown zone bars, with the centre line
TDZ_SPACING_M, TDZ_LENGTH_M, TDZ_LIGHTS, TDZ_LIGHT_GAP_M, TDZ_INNER_M = 60.0, 900.0, 3, 1.5, 9.0   # Annex 14 5.3.14: 30 or 60 m
THRESHOLD_SPACING_M, THRESHOLD_MIN_LIGHTS = 3.0, 6       # the row across each runway end
YELLOW_ZONE_M = 600.0               # edge lights are yellow over the last 600 m or third of the runway
CENTRE_RED_M, CENTRE_ALTERNATE_M = 300.0, 900.0         # centre line: red in the last 300 m, red and white to 900 m
TAXI_EDGE_SPACING_M, TAXI_CURVE_SPACING_M, TAXI_EDGE_OFFSET_M = 60.0, 15.0, 0.5
TAXI_CURVE_DEG, TAXI_CURVE_WINDOW_M = 5.0, 20.0         # a heading change over this window means a curve
TAXI_JOIN_M = 4.0                   # taxiways closer than half their widths plus this are joined
# Approach lighting: centre line lights outward from the threshold, crossbars of 30 m (BAR_SPACING_M apart). Runways of
# at least ALS_LONG_MIN_LENGTH_M get the long system.
ALS_SHORT = dict(length=420.0, spacing=60.0, bars=(300.0,))
ALS_LONG = dict(length=900.0, spacing=30.0, bars=(150.0, 300.0))
ALS_LONG_MIN_LENGTH_M = 1800.0
ALS_BAR_HALF_WIDTH_M, ALS_BAR_SPACING_M = 15.0, 3.0
# PAPI: four units in a row perpendicular to the runway on the left of an approach, at the aiming point, the first
# 15 m from the runway edge and 9 m apart. Transition angles are the glide path plus these offsets (the ICAO Annex 14
# setting of the four units: +30, +10, -10 and -30 minutes of arc), for the unit order from the runway outward, so
# the unit nearest the runway has the highest angle: 3.50, 3.17, 2.83, 2.50 degrees on a 3.00 degree path.
PAPI_DEFAULT_DEG, PAPI_FIRST_M, PAPI_GAP_M = 3.0, 15.0, 9.0
PAPI_OFFSETS_DEG = {4: (0.5, 1 / 6, -1 / 6, -0.5), 2: (0.25, -0.25)}
# Mapped PAPI units are one row when they stand on one side of one runway end, no more than PAPI_ROW_GAP_M apart
# across the runway and within PAPI_ROW_ALONG_M of the first unit along it: two rows on the two sides of an end stay two.
PAPI_ROW_GAP_M, PAPI_ROW_ALONG_M = 30.0, 40.0
# Mappers put one node on an installation, not one per unit. A mapped row of fewer than `papi_units` nodes (default 4,
# or 2 for an APAPI) is an installation marker and is built out to the standard row: nodes spanning PAPI_EXTENT_M or
# more are the extent of the row (the units are spread evenly between the outer ones), fewer or a single node are one
# installation whose centre is their centroid, the row standing PAPI_GAP_M apart, perpendicular to the runway,
# the inner unit no closer than PAPI_FIRST_M to the runway edge (the row is moved outward when it would be).
PAPI_UNITS, PAPI_EXTENT_M = 4, 18.0
MARGIN_M = 0.0                      # lights are clipped to the area: the tiles that carry them cover the area only
DUPLICATE_M = 2.0                   # a rule's light this close to a mapped light of the same kind is dropped
# A mapped light belongs to the runway or taxiway whose pavement or edge strip it stands on: within half the width plus
# EDGE_STRIP_M of the centre line (runway edge, centre line, touchdown zone and threshold lights, from STRIP_END_M before
# the start to STRIP_END_M after the end), within ASSOCIATE_ALS_M of the extended centre line beyond a threshold
# (approach lights), within half the width plus PAPI_STRIP_M abeam the runway (PAPI), within half the width plus
# TAXI_STRIP_M of a taxiway. A light that stands on none is drawn all the same and counted as "not near a runway".
EDGE_STRIP_M, STRIP_END_M, PAPI_STRIP_M, TAXI_STRIP_M = 8.0, 25.0, 60.0, 15.0
ASSOCIATE_ALS_M, ASSOCIATE_EXTENSION_M = 40.0, 1500.0
# Where a kind is mapped, its rule is off over the stretches within COVER_REACH spacings of a mapped light of that kind
# (per runway edge, runway or taxiway), and off altogether when those stretches cover COVER_WHOLE of the part of the
# way that lies inside the area. A threshold row is a unit: THRESHOLD_MIN_MAPPED mapped lights at an end switch it off.
COVER_REACH, COVER_WHOLE, THRESHOLD_MIN_MAPPED = 2.5, 0.8, 3
# Spacing of a mapped way, by kind: a way is a row, lights are laid out along it.
WAY_SPACING_M = {"rwe": EDGE_SPACING_M, "rwc": CENTRE_SPACING_M, "rwt": THRESHOLD_SPACING_M, "tdz": TDZ_LIGHT_GAP_M,
                 "txe": TAXI_EDGE_SPACING_M, "txc": CENTRE_SPACING_M, "als": ALS_LONG["spacing"], "papi": PAPI_GAP_M}


LENGTH_TOLERANCE_M = 1.0            # a runway drawn from coordinates is a metre short of its nominal length at times


def reaches(length, minimum):
    """Whether a runway length meets a rule's minimum, within LENGTH_TOLERANCE_M."""
    return length >= minimum - LENGTH_TOLERANCE_M


def _bearing(direction):
    return math.degrees(math.atan2(direction[0], direction[1])) % 360.0


def _sort_key(key):
    return (0, int(key), "") if str(key).isdigit() else (1, 0, str(key))


def _tangent(line, s):
    a, b = line.interpolate(max(0.0, s - 1.0)), line.interpolate(min(line.length, s + 1.0))
    return _unit(b.x - a.x, b.y - a.y)


def _extended(line, metres):
    """The line prolonged by `metres` along its end tangents at both ends."""
    pts = list(line.coords)
    d0, d1 = _unit(pts[0][0] - pts[1][0], pts[0][1] - pts[1][1]), _unit(pts[-1][0] - pts[-2][0], pts[-1][1] - pts[-2][1])
    return LineString([(pts[0][0] + d0[0] * metres, pts[0][1] + d0[1] * metres)] + pts +
                      [(pts[-1][0] + d1[0] * metres, pts[-1][1] + d1[1] * metres)])


def _spread(length, spacing):
    """Distances of lights spaced `spacing` along `length`, the pattern centred (symmetric about the middle)."""
    n = max(1, int(length // spacing))
    first = (length - (n - 1) * spacing) / 2
    return [first + k * spacing for k in range(n)]


def papi_offsets(units):
    """Transition angle offsets from the glide path for `units` PAPI units, nearest the runway first."""
    if units in PAPI_OFFSETS_DEG:
        return PAPI_OFFSETS_DEG[units]
    if units < 2:
        return (0.0,) * units
    return tuple(0.5 - k / (units - 1) for k in range(units))


class Runway:
    """A runway for the light rules: the centre line from the physical end to the physical end (a way continuing the
    runway included), its width, and the displaced stretch at each end (`shifts`, m from the end to the threshold)."""

    def __init__(self, key, line, width, tags=None, shifts=(0.0, 0.0), lit=None, lit_min=LIT_MIN_LENGTH_M, area=False):
        self.key, self.line, self.width, self.tags = str(key), line, float(width), dict(tags or {})
        coords = list(line.coords)
        self.area = bool(area) or (len(coords) >= 4 and coords[0] == coords[-1])   # a closed way is an area: no centre line to light
        self.shifts = [float(shifts[0]), float(shifts[1])]
        self.length = line.length
        self.extended = _extended(line, ASSOCIATE_EXTENSION_M)
        tag = self.tags.get("lit")
        if lit is not None:
            self.lit, self.lit_status = bool(lit), OBSERVED
        elif tag in ("yes", "no"):
            self.lit, self.lit_status = tag == "yes", OBSERVED
        else:
            self.lit, self.lit_status = reaches(self.length, float(lit_min)), ESTIMATED

    @property
    def ruled(self):
        """Why the rules light nothing here, or None: only a paved runway way of MIN_RUNWAY_M or more gets rule lights
        (the paint rules of airfield.py: a closed way is an area, grass and dirt are surface only)."""
        if self.area:
            return "closed way"
        if not _paved(self.tags):
            return "unpaved"
        return "too short" if self.length < MIN_RUNWAY_M else None

    def threshold(self, end):
        """Distance from the way start to the threshold at `end` (0: way start, 1: way end)."""
        return self.shifts[0] if end == 0 else self.length - self.shifts[1]

    def place(self, s, lateral=0.0):
        """((x, y), unit direction start to end) at distance s from the start (beyond either end the extension), and
        `lateral` metres to the left of the start-to-end direction."""
        e = ASSOCIATE_EXTENSION_M
        base, d = self.extended.interpolate(s + e), _tangent(self.extended, s + e)
        return (base.x - d[1] * lateral, base.y + d[0] * lateral), d

    def locate(self, x, y):
        """(s from the way start, lateral m to the left, distance to the extended centre line) of a point."""
        p = Point(x, y)
        s = self.extended.project(p)
        q = self.extended.interpolate(s)
        d = _tangent(self.extended, s)
        side = (x - q.x) * -d[1] + (y - q.y) * d[0]
        return s - ASSOCIATE_EXTENSION_M, side, p.distance(q)


class Taxiway:
    def __init__(self, key, line, width, tags=None):
        self.key, self.line, self.width, self.tags = str(key), line, float(width), dict(tags or {})


class Mapped:
    """One mapped navigation aid: kind (a member of KINDS), the tags and its points [(x, y)] in metres (a way gives
    all its vertices and `row` True)."""

    def __init__(self, key, kind, points, tags=None, row=False):
        self.key, self.kind, self.points, self.tags, self.row = str(key), kind, list(points), dict(tags or {}), row


def runway_from_way(key, line, width, tags, ends, lit_min=LIT_MIN_LENGTH_M):
    """A Runway from a mapped way and its displaced ends from airfield._displacements ([None or {shift, line}] x 2).
    A displaced way that continues the runway (shift 0) becomes part of the centre line and sets the shift."""
    pts, shifts = list(line.coords), [0.0, 0.0]
    for index, info in enumerate(ends):
        if not info:
            continue
        if info["shift"]:
            shifts[index] = info["shift"]
        else:
            beyond = list(info["line"].coords)              # from its far end to the joint with the runway end
            if index == 0:
                pts = beyond[:-1] + pts
            else:
                pts = pts + beyond[::-1][1:]
            shifts[index] = info["line"].length
    return Runway(key, LineString(pts), width, tags, shifts, lit_min=lit_min)


# ------------------------------------------------------------------------------------------------ colour rules


def edge_colours(s, runway):
    """(fwd, back) of a runway edge light s m from the way start: white, yellow in the last YELLOW_ZONE_M (or third)
    seen in each direction, red toward the approach on a displaced stretch (Annex 14 5.3.9)."""
    length = runway.length
    yellow = min(YELLOW_ZONE_M, length / 3)
    back = RED if s < runway.shifts[0] else YELLOW if s > length - yellow else WHITE
    fwd = RED if s > length - runway.shifts[1] else YELLOW if s < yellow else WHITE
    return fwd, back


def centre_colour(remaining, spacing=CENTRE_SPACING_M):
    """Centre line light colour with `remaining` m of runway left in the direction of travel: white, alternating red
    and white from 900 to 300 m, red in the last 300 m (Annex 14 5.3.12)."""
    if remaining <= CENTRE_RED_M:
        return RED
    if remaining <= CENTRE_ALTERNATE_M:
        return RED if int(remaining // spacing) % 2 == 0 else WHITE
    return WHITE


def centre_colours(s, runway):
    """(fwd, back) of a centre line light: seen from the end side the aircraft rolls toward the start."""
    back = NONE if s < runway.shifts[0] else centre_colour(runway.length - s)
    fwd = NONE if s > runway.length - runway.shifts[1] else centre_colour(s)
    return fwd, back


def threshold_colours(end, role):
    """(fwd, back) of the light of a runway end row. role "both": threshold and runway end in one row (green to the
    approach, red to the runway); "threshold": green only; "end": red to the runway only."""
    approach = {"both": GREEN, "threshold": GREEN, "end": NONE}[role]
    runway = {"both": RED, "threshold": NONE, "end": RED}[role]
    return (runway, approach) if end == 0 else (approach, runway)


def approach_colours(end):
    """(fwd, back) of an approach light: white, only from the approach side of the end."""
    return (NONE, WHITE) if end == 0 else (WHITE, NONE)


# ------------------------------------------------------------------------------------------------ the lights


class Layer:
    """The lights of one area: collects the lights with their statuses and the summary counts. With `owner` set, a
    light is also vetoed where it would stand on a building, on water or on another runway's pavement."""

    def __init__(self, bounds, blocked=None, pavements=None):
        self.bounds, self.lights, self.dropped = bounds, [], Counter()
        self.counts, self.papi = Counter(), []
        self.blocked = [(label, STRtree(geoms), geoms) for label, geoms in (blocked or {}).items() if geoms]
        self.pavements = pavements or {}
        self.owner = None

    def inside(self, x, y, margin):
        if not self.bounds:
            return True
        x0, y0, x1, y1 = self.bounds
        return x0 - margin <= x <= x1 + margin and y0 - margin <= y <= y1 + margin

    def vetoed(self, xy):
        """Why a rule light may not stand at `xy`, or None."""
        point = Point(xy)
        for label, tree, geoms in self.blocked:
            if any(geoms[i].covers(point) for i in tree.query(point)):
                return label
        for key, pavement in self.pavements.items():
            if key != self.owner and pavement.covers(point):
                return "on another runway"
        return None

    def add(self, key, kind, xy, direction, fwd, back, status, angle=None, angle_status=None, margin=MARGIN_M):
        if not self.inside(xy[0], xy[1], margin):
            self.dropped["outside the area"] += 1
            return None
        if self.owner is not None and (reason := self.vetoed(xy)):
            self.dropped[reason] += 1
            return None
        light = dict(id=key, x=xy[0], y=xy[1], kind=kind, bearing=round(_bearing(direction), 1), fwd=fwd, back=back,
                     angle=angle, status=status, angle_status=angle_status)
        self.lights.append(light)
        return light


class Coverage:
    """Where mapped lights stand along a runway side, runway, runway end or taxiway: {key: [s]}."""

    def __init__(self):
        self.at = {}

    def add(self, key, s):
        self.at.setdefault(key, []).append(s)

    def gate(self, key, spacing, span):
        """A predicate `covered(s)` for the rule of a kind along `span` = (lo, hi) of the way: True where a mapped light
        of the kind is within COVER_REACH spacings, and everywhere when those stretches cover COVER_WHOLE of the span."""
        points = sorted(self.at.get(key, ()))
        if not points or span is None:
            return lambda s: False
        lo, hi = span
        reach = COVER_REACH * spacing
        covered, end = 0.0, lo
        for p in points:
            a, b = max(lo, p - reach, end), min(hi, p + reach)
            if b > a:
                covered += b - a
                end = b
        if hi - lo > 0 and covered >= COVER_WHOLE * (hi - lo):
            return lambda s: True
        return lambda s: any(abs(p - s) <= reach for p in points)


def _span(line, bounds):
    """(lo, hi) distances along `line` of the part inside the area, or None."""
    if not bounds:
        return 0.0, line.length
    part = line.intersection(box(*bounds))
    if part.is_empty:
        return None
    parts = list(part.geoms) if hasattr(part, "geoms") else [part]
    s = [line.project(Point(c)) for g in parts for c in g.coords]
    return min(s), max(s)


def _along(points, spacing):
    """Points every `spacing` m along the polyline, from its start, the last vertex included when it is a full gap
    away; a polyline shorter than the spacing gives its two ends."""
    line = LineString(points)
    if line.length <= spacing:
        return [points[0], points[-1]] if line.length else [points[0]]
    n = int(round(line.length / spacing))
    return [(p.x, p.y) for p in (line.interpolate(line.length * k / n) for k in range(n + 1))]


def _owner(runways, x, y, kind):
    """(runway, (s, lateral, distance)) whose pavement or edge strip holds a mapped light, else (None, zeros): see
    EDGE_STRIP_M. The runway with the smallest offset from its centre line wins."""
    best = None
    for r in runways:
        s, lateral, distance = r.locate(x, y)
        a = abs(lateral)
        if kind == "als":
            ok = a <= ASSOCIATE_ALS_M and (s <= r.threshold(0) + 1.0 or s >= r.threshold(1) - 1.0)
        elif kind == "papi":
            ok = a <= r.width / 2 + PAPI_STRIP_M and 0.0 <= s <= r.length
        else:
            ok = -STRIP_END_M <= s <= r.length + STRIP_END_M and a <= r.width / 2 + EDGE_STRIP_M
        if ok and (best is None or (a, r.key) < (best[0], best[1].key)):
            best = (a, r, (s, lateral, distance))
    return (best[1], best[2]) if best else (None, (0.0, 0.0, 0.0))


def _mapped_lights(layer, runways, taxiways, mapped, config):
    """Mapped navigation aids as lights. Returns (suppressed, points, cover): the runway ends whose threshold or PAPI
    rule is off, the mapped points by kind, and the Coverage the other rules read."""
    suppressed, points, cover = set(), {kind: [] for kind in KINDS}, Coverage()
    row_lights = Counter()

    for item in sorted(mapped, key=lambda m: (KINDS.index(m.kind), _sort_key(m.key))):
        kind = item.kind
        name = (lambda n: f"{kind}-w{item.key}-{n}") if item.row else (lambda n: f"{kind}-n{item.key}")
        pts = _along(item.points, WAY_SPACING_M[kind]) if item.row and kind != "papi" else item.points
        if kind in ("txe", "txc"):
            for n, (x, y) in enumerate(pts):
                t = min(taxiways, key=lambda t: (t.line.distance(Point(x, y)), t.key), default=None)
                if t is not None and t.line.distance(Point(x, y)) <= t.width / 2 + TAXI_STRIP_M:
                    s = t.line.project(Point(x, y))
                    d = _tangent(t.line, s)
                    cover.add((kind, t.key), s)
                else:
                    d = (0.0, 1.0)
                colour = BLUE if kind == "txe" else GREEN
                layer.add(name(n), kind, (x, y), d, colour, colour, OBSERVED, margin=0.0)
                points[kind].append((x, y))
            continue
        if kind == "papi":
            continue                                          # grouped into rows below
        for n, (x, y) in enumerate(pts):
            runway, (s, lateral, distance) = _owner(runways, x, y, kind)
            if runway is None:
                white = WHITE if kind != "rwt" else GREEN
                layer.add(name(n), kind, (x, y), (0.0, 1.0), white, white, OBSERVED, margin=0.0)
                layer.counts["not near a runway"] += 1
                points[kind].append((x, y))
                continue
            _, d = runway.place(s)
            end = (0 if s <= runway.threshold(0) + 1.0 else 1) if kind == "als" else (0 if s < runway.length / 2 else 1)
            if kind == "rwe":
                fwd, back = edge_colours(s, runway)
                cover.add(("rwe", runway.key, 1 if lateral >= 0 else -1), s)
            elif kind == "rwc":
                fwd, back = centre_colours(s, runway)
                cover.add(("rwc", runway.key), s)
            elif kind == "tdz":
                fwd, back = approach_colours(end)
                cover.add(("tdz", runway.key), s)
            elif kind == "als":
                fwd, back = approach_colours(end)
                cover.add(("als", runway.key, end), abs(s - runway.threshold(end)))
            else:
                end_s = 0.0 if end == 0 else runway.length
                if not runway.shifts[end]:
                    role = "both"
                else:
                    role = "end" if abs(s - end_s) < abs(s - runway.threshold(end)) else "threshold"
                fwd, back = threshold_colours(end, role)
                row_lights[(runway.key, end)] += 1
                if row_lights[(runway.key, end)] >= THRESHOLD_MIN_MAPPED:
                    suppressed.add(("rwt", runway.key, end))
            layer.add(name(n), kind, (x, y), d, fwd, back, OBSERVED, margin=0.0)
            points[kind].append((x, y))
    _mapped_papi(layer, runways, [m for m in mapped if m.kind == "papi"], config, suppressed, points)
    return suppressed, points, cover


def _mapped_papi(layer, runways, units, config, suppressed, points):
    """Mapped PAPI nodes (and rows from ways) grouped into rows by runway end and side (PAPI_ROW_GAP_M, PAPI_ROW_ALONG_M),
    ordered from the runway outward; the angles are the tagged glide path (`papi:angle` or `angle`) or the configured
    one, plus the unit offsets."""
    entries = []
    for item in sorted(units, key=lambda m: _sort_key(m.key)):
        if item.row:
            line = LineString(item.points)
            n = 4 if line.length >= 3 * PAPI_GAP_M else 2
            spots = [line.interpolate(line.length * k / (n - 1)) for k in range(n)] if line.length else [Point(item.points[0])]
            entries += [((p.x, p.y), item.tags, f"w{item.key}-{k}") for k, p in enumerate(spots)]
        else:
            entries.append((item.points[0], item.tags, f"n{item.key}"))
    # Each unit goes to the end and side of the runway it stands beside; a unit beside none is its own group of
    # proximity (chained within PAPI_ROW_GAP_M).
    groups = {}
    loose = []
    for entry in entries:
        runway, (s, lateral, _) = _owner(runways, entry[0][0], entry[0][1], "papi")
        if runway is None:
            loose.append(entry)
            continue
        end = 0 if s < runway.length / 2 else 1
        groups.setdefault((runway.key, end, 1 if lateral >= 0 else -1), []).append((abs(lateral), s, entry, lateral))
    rows = []
    for key, members in sorted(groups.items(), key=lambda kv: (_sort_key(kv[0][0]), kv[0][1], kv[0][2])):
        members.sort(key=lambda m: (m[0], m[1], m[2][2]))
        row = []
        for lateral, s, entry, signed in members:
            if row and (lateral - row[-1][0] > PAPI_ROW_GAP_M or abs(s - row[0][1]) > PAPI_ROW_ALONG_M):
                rows.append((key, row))
                row = []
            row.append((lateral, s, entry, signed))
        rows.append((key, row))
    loose_rows = []
    for entry in loose:
        for row in loose_rows:
            if any(math.hypot(entry[0][0] - e[0][0], entry[0][1] - e[0][1]) <= PAPI_ROW_GAP_M for e in row):
                row.append(entry)
                break
        else:
            loose_rows.append([entry])
    full = int(config.get("papi_units", PAPI_UNITS))
    for key, row in [*rows, *((None, r) for r in loose_rows)]:
        if key is None:
            runway, end, d = None, 0, (0.0, 1.0)
            members = [(e[0], e[1], e[2], False) for e in row]
        else:
            runway, end = next(r for r in runways if r.key == key[0]), key[1]
            _, along = runway.place(runway.threshold(end) + (1 if end == 0 else -1) * PAPI_ROW_ALONG_M)
            d = along if end == 0 else (-along[0], -along[1])
            members = _installation(runway, key[2], row, full)
        tagged = next((v for e in members for k in ("papi:angle", "angle") if (v := _angle(e[1].get(k))) is not None), None)
        glide = tagged if tagged is not None else float(config.get("papi_deg", PAPI_DEFAULT_DEG))
        offsets = papi_offsets(len(members))
        built = any(e[3] for e in members)
        for unit, (xy, tags, name, derived) in enumerate(members):
            layer.add(f"papi-{name}", "papi", xy, d, NONE, WHITE, DERIVED if derived else OBSERVED,
                      round(glide + offsets[unit], 3), OBSERVED if tagged is not None else DERIVED, margin=0.0)
            points["papi"].append(xy)
        if runway is not None:
            suppressed.add(("papi", runway.key, end))
            layer.papi.append(dict(way=runway.key, end=end, units=len(members), glideDeg=round(glide, 3),
                                   source="mapped", glideStatus=STATUSES[OBSERVED if tagged is not None else DERIVED],
                                   **(dict(built=f"from {len(row)} mapped node{'s' if len(row) > 1 else ''}") if built else {})))


def _installation(runway, side, row, full):
    """The units of one mapped row, [(xy, tags, name, derived)] from the runway outward. A row of `full` nodes or
    more is taken as mapped. Fewer is an installation marker, built out to `full` units (see PAPI_UNITS)."""
    row = sorted(row, key=lambda m: (m[0], m[1], m[2][2]))
    if len(row) >= full:
        return [(m[2][0], m[2][1], m[2][2], False) for m in row]
    laterals = [m[0] for m in row]
    s = sum(m[1] for m in row) / len(row)
    first = row[0][2]
    tags = {k: v for m in row for k, v in m[2][1].items()}
    if len(row) > 1 and max(laterals) - min(laterals) >= PAPI_EXTENT_M:
        spots = [min(laterals) + (max(laterals) - min(laterals)) * k / (full - 1) for k in range(full)]
    else:
        centre = sum(laterals) / len(laterals)
        inner = centre - (full - 1) / 2 * PAPI_GAP_M
        inner = max(inner, runway.width / 2 + PAPI_FIRST_M)
        spots = [inner + k * PAPI_GAP_M for k in range(full)]
    return [(runway.place(s, side * lateral)[0], tags, f"{first[2]}-x{k}", True) for k, lateral in enumerate(spots)]


def _angle(value):
    try:
        number = float(str(value).replace("°", "").strip())
    except (TypeError, ValueError):
        return None
    return number if 0.5 <= number <= 10.0 else None


def _runway_lights(layer, runway, suppressed, cover, bounds, config):
    """The lights of the rules on a lit runway, where the map has no lights of that kind (see Coverage)."""
    r, length, width = runway, runway.length, runway.width
    key = r.key
    layer.owner = key
    span = _span(r.line, bounds)
    for side in (1, -1):
        mapped = cover.gate(("rwe", key, side), EDGE_SPACING_M, span)
        for n, s in enumerate(_spread(length, EDGE_SPACING_M)):
            if mapped(s):
                continue
            xy, d = r.place(s, side * (width / 2 + EDGE_OFFSET_M))
            fwd, back = edge_colours(s, r)
            layer.add(f"rwe-r{key}-{'l' if side > 0 else 'r'}{n}", "rwe", xy, d, fwd, back, ESTIMATED)
    if reaches(length, CENTRE_MIN_LENGTH_M):
        mapped = cover.gate(("rwc", key), CENTRE_SPACING_M, span)
        for n, s in enumerate(_spread(length, CENTRE_SPACING_M)):
            if mapped(s):
                continue
            xy, d = r.place(s)
            fwd, back = centre_colours(s, r)
            layer.add(f"rwc-r{key}-{n}", "rwc", xy, d, fwd, back, ESTIMATED)
    if reaches(length, TDZ_MIN_LENGTH_M):
        mapped = cover.gate(("tdz", key), TDZ_SPACING_M, span)
        for end in (0, 1):
            sign = 1 if end == 0 else -1
            fwd, back = approach_colours(end)
            middle = r.threshold(end) + sign * (length - r.shifts[end]) / 2          # of the landing stretch
            for k in range(1, int(TDZ_LENGTH_M // TDZ_SPACING_M) + 1):
                distance = k * TDZ_SPACING_M
                s = r.threshold(end) + sign * distance
                if abs(s - middle) < TDZ_SPACING_M / 2 or (s - middle) * sign > 0:
                    break                                     # none beyond the middle of the landing stretch
                if mapped(s):
                    continue
                for side in (1, -1):
                    for j in range(TDZ_LIGHTS):
                        lateral = TDZ_INNER_M + j * TDZ_LIGHT_GAP_M
                        if lateral > width / 2 - 1.5:
                            continue
                        xy, d = r.place(s, side * lateral)
                        layer.add(f"tdz-r{key}-{end}-{k}{'l' if side > 0 else 'r'}{j}", "tdz", xy, d, fwd, back, ESTIMATED)
    for end in (0, 1):
        if ("rwt", key, end) in suppressed:
            continue
        end_s = 0.0 if end == 0 else length
        rows = [(end_s, "both")] if not r.shifts[end] else [(r.threshold(end), "threshold"), (end_s, "end")]
        count = max(THRESHOLD_MIN_LIGHTS, int(math.ceil(width / THRESHOLD_SPACING_M)) + 1)
        for s, role in rows:
            fwd, back = threshold_colours(end, role)
            for n in range(count):
                lateral = -width / 2 + width * n / (count - 1)
                xy, d = r.place(s, lateral)
                layer.add(f"rwt-r{key}-{end}{role[0]}{n}", "rwt", xy, d, fwd, back, ESTIMATED)
    for end in (0, 1):
        spec = ALS_LONG if reaches(length, ALS_LONG_MIN_LENGTH_M) else ALS_SHORT
        sign = -1 if end == 0 else 1                           # outward from the threshold, along the extended centre line
        fwd, back = approach_colours(end)
        steps = int(spec["length"] // spec["spacing"])
        mapped = cover.gate(("als", key, end), spec["spacing"], (0.0, spec["length"]))
        for k in range(1, steps + 1):
            distance = k * spec["spacing"]
            if mapped(distance):
                continue
            xy, d = r.place(r.threshold(end) + sign * distance)
            layer.add(f"als-r{key}-{end}-{k}", "als", xy, d, fwd, back, ESTIMATED)
            if distance in spec["bars"]:
                bars = int(ALS_BAR_HALF_WIDTH_M // ALS_BAR_SPACING_M)
                for j in range(1, bars + 1):
                    for side in (1, -1):
                        xy, d = r.place(r.threshold(end) + sign * distance, side * j * ALS_BAR_SPACING_M)
                        layer.add(f"als-r{key}-{end}-{k}{'l' if side > 0 else 'r'}{j}", "als", xy, d, fwd, back, ESTIMATED)
    glide = float(config.get("papi_deg", PAPI_DEFAULT_DEG))
    units = int(config.get("papi_units", PAPI_UNITS))
    for end in (0, 1):
        if ("papi", key, end) in suppressed:
            continue
        landing = length - r.shifts[end]
        row = _table_row(AIMING_POINT_TABLE, landing)
        if row is None or not _paved(r.tags):
            continue
        sign = 1 if end == 0 else -1
        s = r.threshold(end) + sign * row[1]
        _, along = r.place(s)
        travel = along if end == 0 else (-along[0], -along[1])
        offsets = papi_offsets(units)
        for unit in range(units):
            # Left of an approach: the left of the direction of travel, which is the left of the start-to-end direction
            # for the first end and the right of it for the other.
            lateral = sign * (width / 2 + PAPI_FIRST_M + unit * PAPI_GAP_M)
            xy, _ = r.place(s, lateral)
            layer.add(f"papi-r{key}-{end}-{unit}", "papi", xy, travel, NONE, WHITE, ESTIMATED,
                      round(glide + offsets[unit], 3), DERIVED)
        layer.papi.append(dict(way=key, end=end, units=units, glideDeg=round(glide, 3), source="rule", glideStatus="Derived"))


def _joined_taxiways(taxiways, runways):
    """Keys of the taxiways connected to a lit runway, directly or through other taxiways."""
    lit = [r for r in runways if r.lit and not r.ruled]
    joined, queue = set(), []
    for t in taxiways:
        if any(t.line.distance(r.line) <= (t.width + r.width) / 2 + TAXI_JOIN_M for r in lit):
            joined.add(t.key)
            queue.append(t)
    while queue:
        a = queue.pop()
        for b in taxiways:
            if b.key not in joined and a.line.distance(b.line) <= (a.width + b.width) / 2 + TAXI_JOIN_M:
                joined.add(b.key)
                queue.append(b)
    return joined


def _taxiway_lights(layer, taxiways, runways, cover, config):
    joined = _joined_taxiways(taxiways, runways)
    pavements = [r.line.buffer(r.width / 2, cap_style="flat") for r in runways]
    for t in sorted(taxiways, key=lambda t: _sort_key(t.key)):
        if t.key not in joined or not _paved(t.tags):
            continue
        span = _span(t.line, layer.bounds)
        edge = cover.gate(("txe", t.key), TAXI_EDGE_SPACING_M * 1.0, span)
        centre = cover.gate(("txc", t.key), CENTRE_SPACING_M, span)
        line, count = t.line, 0
        others = [o for o in taxiways if o.key != t.key]
        s = 0.0
        while s <= line.length + 1e-6:
            a, b = _tangent(line, max(0.0, s - TAXI_CURVE_WINDOW_M / 2)), _tangent(line, min(line.length, s + TAXI_CURVE_WINDOW_M / 2))
            bend = abs((_bearing(a) - _bearing(b) + 180.0) % 360.0 - 180.0)
            p, d = line.interpolate(s), _tangent(line, s)
            if edge(s) or centre(s):
                count += 1
                s += TAXI_CURVE_SPACING_M if bend > TAXI_CURVE_DEG else TAXI_EDGE_SPACING_M
                continue
            for side in (1, -1):
                xy = (p.x - d[1] * side * (t.width / 2 + TAXI_EDGE_OFFSET_M), p.y + d[0] * side * (t.width / 2 + TAXI_EDGE_OFFSET_M))
                spot = Point(xy)
                if any(spot.within(poly) for poly in pavements):
                    continue                                   # across a runway the edge lights stop
                if any(o.line.distance(spot) < o.width / 2 - 0.5 for o in others):
                    continue                                   # inside a junction
                layer.add(f"txe-t{t.key}-{count}{'l' if side > 0 else 'r'}", "txe", xy, d, BLUE, BLUE, ESTIMATED)
            count += 1
            s += TAXI_CURVE_SPACING_M if bend > TAXI_CURVE_DEG else TAXI_EDGE_SPACING_M


def airfield_lights(runways, taxiways, mapped=(), config=None, bounds=None, blocked=None):
    """(lights, summary) for the runways [Runway], taxiways [Taxiway] and mapped navigation aids [Mapped] in metres.
    bounds is the area [x0, y0, x1, y1]; a mapped light outside is dropped, a rule's light more than MARGIN_M outside.
    Each light is a dict: id, x, y, kind, bearing (degrees, true), fwd and back (codes of COLOURS), angle (PAPI),
    status, angle_status. The order and the ids are deterministic. `blocked` is {label: [polygon]} in metres (buildings,
    water): a rule's light never stands on one, nor on the pavement of another runway; each skip is counted in
    `dropped`."""
    config = validate_config(config or {})
    runways = sorted(runways, key=lambda r: _sort_key(r.key))
    taxiways = sorted(taxiways, key=lambda t: _sort_key(t.key))
    layer = Layer(bounds)
    suppressed, mapped_points, cover = _mapped_lights(layer, runways, taxiways, list(mapped), config)
    mapped_count = len(layer.lights)
    trees = {kind: STRtree([Point(p) for p in pts]) for kind, pts in mapped_points.items() if pts}
    ruled = Layer(bounds, blocked, {r.key: r.line.buffer(r.width / 2, cap_style="flat") for r in runways})
    for runway in runways:
        if runway.lit and not runway.ruled:
            _runway_lights(ruled, runway, suppressed, cover, bounds, config)
    ruled.owner = ""
    _taxiway_lights(ruled, taxiways, runways, cover, config)
    layer.dropped.update(ruled.dropped)
    for light in ruled.lights:
        tree = trees.get(light["kind"])
        if tree is not None and len(tree.query(Point(light["x"], light["y"]).buffer(DUPLICATE_M))):
            layer.dropped["on a mapped light"] += 1
            continue
        layer.lights.append(light)
    summary = dict(
        version=VERSION, count=len(layer.lights), mapped=mapped_count, rules=len(layer.lights) - mapped_count,
        byKind={k: sum(1 for l in layer.lights if l["kind"] == k) for k in KINDS if any(l["kind"] == k for l in layer.lights)},
        byStatus={STATUSES[i]: sum(1 for l in layer.lights if l["status"] == i) for i in range(3)
                  if any(l["status"] == i for l in layer.lights)},
        dropped=dict(sorted(layer.dropped.items())), notNearARunway=layer.counts["not near a runway"],
        runways=[dict(way=r.key, lit=r.lit, litStatus=STATUSES[r.lit_status], lengthM=round(r.length, 1),
                      displacedM=[round(v, 1) for v in r.shifts], **({"noRules": r.ruled} if r.ruled else {})) for r in runways],
        papi=sorted((p for p in layer.papi + ruled.papi if p["source"] == "mapped"
                     or any(l["id"].startswith(f"papi-r{p['way']}-{p['end']}-") for l in layer.lights)),
                    key=lambda p: (_sort_key(p["way"]), p["end"])),
    )
    return layer.lights, summary


# ------------------------------------------------------------------------------------------------ the area


def navigation_aids(context, to_metric, nodes):
    """[Mapped] `aeroway=navigationaid` nodes and ways of the area's OSM extract. `nodes` is {id: (lon, lat)}."""
    out = []
    root = read_extract(area_extract_path(context))
    for element in list(root.findall("node")) + list(root.findall("way")):
        tags = _tags(element)
        kind = tags.get("navigationaid")
        if tags.get("aeroway") != "navigationaid" or kind not in KINDS:
            continue
        if element.tag == "node":
            points = [to_metric(float(element.get("lon")), float(element.get("lat")))]
        else:
            refs = [nd.get("ref") for nd in element.findall("nd")]
            if len(refs) < 2 or any(ref not in nodes for ref in refs):
                continue
            points = [to_metric(*nodes[ref]) for ref in refs]
        out.append(Mapped(element.get("id"), kind, points, tags, row=element.tag == "way"))
    return out


def area_surfaces(context, document, to_metric):
    """([Runway], [Taxiway]) of the area from the mapped ways, with the widths of airfield.airfield_surfaces."""
    config = context.config.get("airfield") or {}
    nodes, ways, _ = document
    shapes, taxiways = [], []
    for key, way in sorted(ways.items()):
        tags = _tags(way)
        kind = tags.get("aeroway")
        if kind not in ("runway", "taxiway"):
            continue
        line = _line(way, nodes, to_metric)
        if line is None:
            continue
        width = length_m(tags.get("width")) or float(config.get("taxiway_width_m", 18) if kind == "taxiway" else config.get("runway_width_m", 45))
        if kind == "taxiway":
            taxiways.append(Taxiway(key, line, width, tags))
        else:
            shapes.append((key, line, width, tags))
    ends, consumed = _displacements(shapes, config)
    runways = [runway_from_way(key, line, width, tags, ends[key], float(config.get("lit_min_length_m", LIT_MIN_LENGTH_M))) for key, line, width, tags in shapes
               if tags.get("runway") != "displaced_threshold" and key not in consumed]
    return runways, taxiways


def encode(lights, wgs84):
    """The scene layer rows: [id, lon, lat, kind, bearing, fwd, back, angle, status, angleStatus]."""
    rows = []
    for light in lights:
        lon, lat = wgs84(light["x"], light["y"])
        rows.append([light["id"], round(lon, 7), round(lat, 7), KINDS.index(light["kind"]), light["bearing"],
                     light["fwd"], light["back"], light["angle"], light["status"], light["angle_status"]])
    return rows


# ------------------------------------------------------------------------------------------------ far set
# The lights an airfield keeps when the game shows its leaf tiles as parents: PAPI, threshold and runway end rows and
# approach lights whole, every runway edge light, every 2nd centre line light, every 3rd taxiway edge light; the
# touchdown zone and the taxiway centre line stay with the leaf tiles. At most FAR_MAX_ROWS rows per airfield: above that
# the strides of the thinned kinds grow (FAR_STRIDES times the step, approach lights half as fast) and the report says so.
FAR_MAX_ROWS = 600
FAR_STRIDES = {"rwe": 1, "rwc": 2, "txe": 3}
FAR_WHOLE = ("rwt", "als", "papi")
FAR_CLUSTER_M = 2500.0               # rows within this chain of one another are one airfield
FAR_MAX_STEP = 64
DEDUPE_M = 1.0                       # lights of one kind this close are one fixture (windows that overlap)
_COLUMN = {name: i for i, name in enumerate(COLUMNS)}


def _frame(rows):
    """Local metres of rows [id, lon, lat, ...]: a function (lon, lat) -> (x, y) at the mean latitude."""
    lat0 = sum(r[2] for r in rows) / len(rows) if rows else 0.0
    kx = 111320.0 * math.cos(math.radians(lat0))
    return lambda lon, lat: (lon * kx, lat * 110574.0)


def _apart_m(a, b):
    """Distance in metres between rows [id, lon, lat, ...], from the two rows alone: whether a pair is a duplicate must not
    depend on which other rows are in the list (a layer deduped when built stays as it is when tiled and joined)."""
    k = 111320.0 * math.cos(math.radians((a[2] + b[2]) / 2))
    return math.hypot((a[1] - b[1]) * k, (a[2] - b[2]) * 110574.0)


def dedupe_rows(rows):
    """The light rows of one fixture each: rows of one kind within DEDUPE_M of each other are one light, the one with
    the better position status (Observed first) and the lowest id stays. Sorted by id. The stage that makes the rows
    runs this once (`one_row_per_fixture`), and the tile export runs it again on rows of windows that overlap; the
    result depends only on the rows, so on an already deduped list the second run changes nothing."""
    rows = list(rows)
    if not rows:
        return []
    xy = _frame(rows)                                  # only buckets the rows: the distance test is _apart_m
    cell = 2.0 * DEDUPE_M
    grid, kept = {}, []
    for row in sorted(rows, key=lambda r: (r[_COLUMN["status"]], str(r[0]))):
        x, y = xy(row[1], row[2])
        cx, cy, kind = math.floor(x / cell), math.floor(y / cell), row[_COLUMN["kind"]]
        if any(_apart_m(row, other) <= DEDUPE_M for i in (-1, 0, 1) for j in (-1, 0, 1)
               for other in grid.get((kind, cx + i, cy + j), ())):
            continue
        grid.setdefault((kind, cx, cy), []).append(row)
        kept.append(row)
    return sorted(kept, key=lambda r: str(r[0]))


def one_row_per_fixture(lights, summary, wgs84):
    """(rows, lights, summary) with each fixture once: the encoded rows of `lights`, deduped by `dedupe_rows` (two mapped
    nodes of one kind within DEDUPE_M are one light). The lights and the summary counts follow, and `dropped` counts
    what was merged. Done here, where the rows are made, so the scene, its tiles and its far set are one list."""
    rows = encode(lights, wgs84)
    kept = {row[0] for row in dedupe_rows(rows)}
    if len(kept) == len(rows):
        return rows, lights, summary
    mapped, gone = summary["mapped"], [(n, l) for n, l in enumerate(lights) if l["id"] not in kept]
    lights = [l for l in lights if l["id"] in kept]
    summary = dict(summary, count=len(lights), mapped=mapped - sum(1 for n, _ in gone if n < mapped))
    summary["rules"] = summary["count"] - summary["mapped"]
    summary["byKind"] = {k: sum(1 for l in lights if l["kind"] == k) for k in KINDS if any(l["kind"] == k for l in lights)}
    summary["byStatus"] = {STATUSES[i]: sum(1 for l in lights if l["status"] == i) for i in range(3) if any(l["status"] == i for l in lights)}
    summary["dropped"] = dict(sorted(dict(summary["dropped"], **{"within 1 m of the same kind": len(gone)}).items()))
    return [row for row in rows if row[0] in kept], lights, summary


def _clusters(rows, xy):
    """Group rows into airfields: rows chained within FAR_CLUSTER_M of each other (a grid of that cell size)."""
    parent = {}

    def find(a):
        while parent.setdefault(a, a) != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    cells = {}
    for i, row in enumerate(rows):
        x, y = xy(row[1], row[2])
        cells.setdefault((math.floor(x / FAR_CLUSTER_M), math.floor(y / FAR_CLUSTER_M)), []).append(i)
    for (cx, cy), members in cells.items():
        find((cx, cy))
        for i in (-1, 0, 1):
            for j in (-1, 0, 1):
                if (cx + i, cy + j) in cells:
                    parent[find((cx, cy))] = find((cx + i, cy + j))
    groups = {}
    for (cx, cy), members in cells.items():
        groups.setdefault(find((cx, cy)), []).extend(members)
    return [sorted(members) for _, members in sorted(groups.items(), key=lambda kv: min(kv[1]))]


def _pick(rows, members, xy, step):
    """Indexes into `rows` kept in the far set at thinning step `step` (1 is the standard set)."""
    keep, lines = set(), {}
    for i in members:
        row = rows[i]
        kind = KINDS[row[_COLUMN["kind"]]]
        if kind in FAR_WHOLE and not (kind == "als" and step > 2):
            keep.add(i)
        elif kind in FAR_STRIDES or kind == "als":
            x, y = xy(row[1], row[2])
            b = math.radians(row[_COLUMN["bearing"]])
            along, lateral = x * math.sin(b) + y * math.cos(b), -x * math.cos(b) + y * math.sin(b)
            lines.setdefault((kind, round(row[_COLUMN["bearing"]] / 5.0) % 72, math.floor(lateral / 20.0)), []).append(
                (along, str(row[0]), i))
    for (kind, _, _), line in lines.items():
        stride = max(1, step - 1) if kind == "als" else FAR_STRIDES[kind] * step
        line.sort()
        keep.update(i for n, (_, _, i) in enumerate(line) if n % stride == 0 or n == len(line) - 1)
    return keep


def far_set(rows, cap=FAR_MAX_ROWS):
    """Split light rows into the far set (always loaded) and the rest (carried by the leaf tiles): (far, rest, report).
    One far set per airfield (rows chained within FAR_CLUSTER_M), at most `cap` rows each: above it the thinned kinds
    are thinned further, step by step, and `report` lists the airfields: {rows, step, over} (`over` when PAPI,
    threshold and approach lights alone exceed the cap)."""
    rows = sorted(rows, key=lambda r: str(r[0]))
    if not rows:
        return [], [], []
    xy = _frame(rows)
    keep, report = set(), []
    for members in _clusters(rows, xy):
        step = 1
        picked = _pick(rows, members, xy, step)
        while len(picked) > cap and step < FAR_MAX_STEP:
            step += 1
            picked = _pick(rows, members, xy, step)
        keep |= picked
        report.append(dict(rows=len(picked), step=step, of=len(members), over=len(picked) > cap))
    far = [row for i, row in enumerate(rows) if i in keep]
    return far, [row for i, row in enumerate(rows) if i not in keep], report


def lights_enabled(config):
    """Whether the `airfield.lights` key leaves the lights on: absent or true, 1; false and 0 turn them off."""
    value = config.get("lights", True)
    if isinstance(value, bool) or value in (0, 1):
        return bool(value)
    raise ValueError(f"airfield.lights must be true or false (or 1 or 0), not {value!r}")


def validate_config(config):
    """The airfield config, or a ValueError naming the first bad key (`lights`, `papi_deg`, `papi_units`, `lit_min_length_m`)."""
    lights_enabled(config)
    for key, low, high in (("papi_deg", 0.5, 10.0), ("lit_min_length_m", 1.0, 20000.0)):
        if key in config:
            value = config[key]
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
                raise ValueError(f"airfield.{key} must be a number from {low:g} to {high:g}, not {value!r}")
    if "papi_units" in config and (isinstance(config["papi_units"], bool) or config["papi_units"] not in (2, 4)):
        raise ValueError(f"airfield.papi_units must be 2 or 4, not {config['papi_units']!r}")
    return config


def blocked_areas(buildings, geography, to_metric):
    """{label: [polygon in metres]} of the scene's buildings and water surfaces, for the rules' lights to avoid.
    `buildings` and `geography` are the scene sections (FeatureCollections); `to_metric(lon, lat)` as elsewhere."""
    from shapely import transform
    from shapely.geometry import shape

    def metres(feature):
        geometry = transform(shape(feature["geometry"]), to_metric, interleaved=False)
        return geometry if geometry.geom_type in ("Polygon", "MultiPolygon") and not geometry.is_empty else None

    water = [f for f in (geography or {}).get("features", []) if f["properties"].get("kind") == "water"]
    return {"inside a building": [g for f in (buildings or {}).get("features", []) if (g := metres(f))],
            "in water": [g for f in water if (g := metres(f))]}


def light_layer(context, document, to_metric, wgs84, blocked=None):
    """The `airfield_lights` scene layer of an area, or None without an `airfield` block (or with `lights` false):
    {version, columns, kinds, colours, statuses, rows, summary}. See docs/SCENES.md."""
    config = context.config.get("airfield")
    if not config or not lights_enabled(config):
        return None
    validate_config(config)
    runways, taxiways = area_surfaces(context, document, to_metric)
    mapped = navigation_aids(context, to_metric, document[0])
    (x0, y0), (x1, y1) = to_metric(context.bbox[0], context.bbox[1]), to_metric(context.bbox[2], context.bbox[3])
    lights, summary = airfield_lights(runways, taxiways, mapped, config, (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)), blocked)
    if not lights:
        return None
    rows, lights, summary = one_row_per_fixture(lights, summary, wgs84)
    return dict(version=VERSION, columns=list(COLUMNS), kinds=list(KINDS), colours=list(COLOURS), statuses=list(STATUSES),
                rows=rows, summary=summary)
