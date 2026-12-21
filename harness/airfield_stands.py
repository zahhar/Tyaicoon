# SPDX-License-Identifier: GPL-3.0-or-later
"""Stands of an airfield: where each one is, which way the nose points, how big an aircraft it takes, and its paint.

A stand is an `aeroway=parking_position` node or way (an area counts as a node at its centre). This module turns them
into `Stand` records for two readers: `airfield.py` paints the yellow lead-in line, the stop bar and the stand number
into the ground raster (`stand_paint`), and `airfield_objects.py` parks the ground equipment around each stand. Both
use the same geometry, so a vehicle never stands on the line the paint draws.

Position, heading, size class and the lead-in each carry a status:

- one stand per ref: mappers draw the same stand as a node, a short lead-in way and a long outline way; features with the
  same `ref` within `STAND_MERGE_M` of each other are one stand (the others are counted as merged, not dropped);
- position: the mapped node (the nose wheel stop), else the stop end of the mapped way. Observed.
- heading, as the nose points when parked, by the first rule that holds (`heading_rule` says which):
  1. "mapped way": along the last stretch of the way that reaches the stop position, or of the only way (Observed);
  2. "terminal face": towards the nearest face of a terminal, when it is within `TERMINAL_REACH_M` and nearer than a taxi
     line (nose-in; Derived);
  3. "away from taxi line": along the perpendicular from the nearest taxi centre line within `TAXI_REACH_M` (Derived);
     where the stand lies on the line, across it, towards the nearest terminal or apron edge;
  4. "neighbour": the heading of the nearest stand that has one, within `NEIGHBOUR_REACH_M` (Derived);
  5. "far taxi line": rule 3 with no reach (Derived); 6. "default": north (Estimated).
  A stand is never dropped for want of a heading.
- a stand drawn as an area (a closed way of four or more points, or a polygon) has its position at the nose end of its
  long axis, `AREA_STOP_SHARE` of the long side ahead of the centroid, its heading along that axis resolved away from the
  nearest taxi line (else towards the terminal or the apron edge), and its size class from its short side less the wingtip
  clearance (Derived), unless a way or tag says better;
- lead-in: a mapped way (Observed), else the straight run back from the stop position to the nearest taxi centre line,
  `LEAD_IN_MAX_M` at most (Derived), else a run of `LEAD_IN_DEFAULT_M` (Estimated). An isolated area stand on an
  apron can use a short connector to the taxi line if it clears other stands (Estimated).
- size class (ICAO code letter A, B, C, D or E, see `SIZE_CLASSES`): from `maxspan` or `wingspan` where the stand has the
  tag (Observed); else from the spacing to the nearest neighbouring stand across the row, less the wingtip clearance
  (Derived; the length of the mapped way plays no part); else the configured `airfield.stand_class` (default C, Estimated).

All numbers are constants below; `airfield.stand_number_height_m` and `airfield.stand_class` are the two config keys.
"""

import math
import re
from collections import Counter
from dataclasses import dataclass, field

from shapely import STRtree, union_all
from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import nearest_points, substring

from .osm_values import length_m

STATUSES = ("Observed", "Derived", "Estimated", "Synthetic")
MIN_WAY_M = 2.0                  # a stand way shorter than this has no direction of its own: it is a node
HEADING_SPAN_M = 8.0             # the heading of a mapped way is read over this length from its stop end
TERMINAL_REACH_M = 120.0         # a terminal face further than this does not orient a stand
TAXI_REACH_M = 200.0             # nor does a taxi centre line
LEAD_IN_MAX_M = 60.0             # the longest run from the stop position back to a taxi centre line
LEAD_WAY_MAX_M = 100.0           # of a longer mapped way only the last stretch to the stop position is the lead-in line
LEAD_IN_DEFAULT_M = 30.0         # the run drawn where no taxi centre line is in reach
LEAD_IN_JOIN_M = 40.0            # a mapped lead-in that starts within this of a taxi line is joined to it
LEAD_IN_MIN_HIT_M = 3.0          # a taxi line closer than this behind the stop position is not the lead-in's start
# Aircraft by ICAO code letter, the size a stand takes: length, wingspan, fuselage width in metres (typical members:
# A light aircraft (no ground equipment), B regional turboprop, C A320/737, D 767/A310, E 777/A330/787). The stand's own
# envelope and the ground vehicles' places follow from these (`envelope`).
SIZE_CLASSES = {
    "A": dict(length=12.0, span=12.0, fuselage=1.7),
    "B": dict(length=24.0, span=24.0, fuselage=2.9),
    "C": dict(length=37.5, span=35.0, fuselage=4.0),
    "D": dict(length=54.0, span=48.0, fuselage=5.2),
    "E": dict(length=64.0, span=62.0, fuselage=6.2),
}
CLASS_ORDER = tuple(SIZE_CLASSES)
WINGTIP_CLEARANCE_M = 6.0        # clear space between the wingtips of two aircraft on neighbouring stands (Annex 14 3.13: 4.5 to 7.5)
WINGTIP_CLEARANCE_SHARE = 0.3    # on a tight row (a light aircraft apron) the clearance is this share of the spacing, at least 2 m
WINGTIP_CLEARANCE_MIN_M = 2.0
SPACING_ALONG_M = 20.0           # a neighbour is "across the row" when it is no further along the heading than this
SPACING_MIN_M, SPACING_MAX_M = 6.0, 120.0    # nearer is the same stand mapped twice (12L, 12R); further is another row
STAND_MERGE_M = 25.0             # features of one ref this close are one stand mapped more than once
NODE_LINE_M = 0.5                # a through-way passing this close to the mapped stop can be cut at it
APRON_LEAD_STEP_M = 2.0          # sample the straight approach to an isolated apron stand at this spacing
NODE_WAY_M = 6.0                 # a way ends "at" a stand node when its end is this close
AREA_STOP_SHARE = 0.35           # the nose wheel stop of a stand drawn as an area: this share of its long side ahead of the centroid
HEAD_WAY_MARGIN_M = 5.0          # a way whose far end is this much farther from the taxi lines than its node end is the stand's head
NEIGHBOUR_REACH_M = 300.0        # a stand with no taxi line or terminal takes the heading of a neighbour this near
DEFAULT_CLASS = "C"
# The aircraft on a stand, in the stand frame (f ahead of the nose wheel, l to the left of the heading), as fractions
# of its length from the nose tip: nose wheel 12 % behind the tip, wing root leading edge 35 %, tip leading edge 50 %,
# tip trailing edge 58 %, root trailing edge 52 % (an A320, rounded). The wing envelope grows by WING_MARGIN_M.
NOSE_WHEEL_FRACTION = 0.12
WING_FRACTIONS = (0.35, 0.50, 0.58, 0.52)
WING_MARGIN_M = 0.8
# Paint. The stop bar crosses the heading at the nose wheel position; the number is read by a pilot looking along the
# heading, beside the lead-in line where it leaves the taxi line. NUMBER_HEIGHT_M (7.0 m) on the 0.625 m ground texel is
# 11 texels (a character 4.4 m wide, 1.25 m strokes: two texels, so a stroke never drops under a texel).
STOP_BAR_M = 4.0
NUMBER_HEIGHT_M, NUMBER_WIDTH_M, NUMBER_STROKE_M, NUMBER_GAP_M = 7.0, 4.4, 1.25, 1.7
NUMBER_LINE_GAP_M = 1.6          # between the lead-in line and the number
NUMBER_FROM_TAXI_M = 2.5         # between the taxi line's edge and the foot of the number
NUMBER_MAX_CHARS = 5
NUMBER_SMALL_SCALE = 0.7         # the second try where the first overlaps a neighbouring lead-in line
LEAD_BUFFER_M = 1.5              # a lead-in line keeps this half width clear of vehicles and other paint


@dataclass
class Stand:
    """One stand in metres: its id (`n12`, `w34`), `ref`, nose wheel stop `xy`, unit heading `direction`, and the statuses
    of each derived value; `lead` runs from the taxi line (or its default start) to `xy`."""
    id: str
    ref: str
    xy: tuple
    direction: tuple
    heading_status: str
    heading_rule: str
    lead: LineString
    lead_status: str
    lead_width: float            # the width of the taxi line the lead-in leaves: where the number starts
    cls: str
    size_status: str
    source: str                  # "way", "node" or "area": what was mapped
    tags: dict = field(default_factory=dict)
    merged: int = 0              # other features of the same stand (a node, an outline way) left out
    lead_shortened: bool = False  # a derived lead-in that would cross another stand's aircraft was cut to its own stand box
    span_hint: float = 0.0       # the short side of a stand drawn as an area, metres (0: none)

    @property
    def size(self):
        return SIZE_CLASSES[self.cls]

    def to_world(self, f, l):
        """The point `f` m ahead and `l` m to the left of the nose wheel stop."""
        dx, dy = self.direction
        return (self.xy[0] + f * dx - l * dy, self.xy[1] + f * dy + l * dx)

    def box(self, f0, f1, l0, l1):
        """The rectangle f0..f1 ahead and l0..l1 to the left, as a polygon."""
        return Polygon([self.to_world(f, l) for f, l in ((f0, l0), (f1, l0), (f1, l1), (f0, l1))])

    @property
    def bearing(self):
        return math.degrees(math.atan2(self.direction[0], self.direction[1])) % 360.0


def _unit(dx, dy):
    norm = math.hypot(dx, dy)
    return (dx / norm, dy / norm) if norm > 1e-9 else None


# A stand designator the stroke font can paint: optional one or two letters (a hyphen or a space after them), one to four
# digits, up to two letters ("5A", "101L", "W1", "B-12"); or one to three letters alone ("A").
_DESIGNATOR = re.compile(r"(?:[A-Z]{1,2}[- ]?)?[0-9]{1,4}[A-Z]{0,2}|[A-Z]{1,3}")


def config_number(config, key, default, low, high):
    """The finite number of `airfield.<key>` between `low` and `high`, else a ValueError naming the key."""
    value = config.get(key, default)
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not low <= value <= high:
        raise ValueError(f"airfield.{key} must be a number from {low:g} to {high:g}, not {value!r}")
    return float(value)


def parse_ref(ref):
    """The characters of a stand ref that the stroke font draws: the first `;` value, upper case, when it is a plain
    designator (`_DESIGNATOR`: "5A", "101L", "B-12" gives "B12"), else "" (a ref like "12L/R", "12 (left)" or one with
    letters of another script is not painted and is counted by `stand_paint`)."""
    token = str(ref or "").split(";")[0].strip().upper()
    if not (token.isascii() and _DESIGNATOR.fullmatch(token)):
        return ""
    return re.sub(r"[- ]", "", token)


def size_from_span(span):
    """The code letter whose typical span is nearest to `span` metres."""
    return min(CLASS_ORDER, key=lambda c: (abs(SIZE_CLASSES[c]["span"] - span), -CLASS_ORDER.index(c)))


def _taxi_distance(point, lines):
    """(distance, nearest point on a line, line index) of the nearest of `lines` [(LineString, width)], or None."""
    best = None
    for index, (line, _) in enumerate(lines):
        distance = line.distance(point)
        if best is None or distance < best[0] - 1e-9:
            best = (distance, nearest_points(line, point)[0], index)
    return best


def _terminal_face(point, terminals):
    """(distance, nearest point of a terminal's outline) of the nearest of `terminals` [polygon]."""
    best = None
    for polygon in terminals:
        outline = polygon.boundary if polygon.geom_type in {"Polygon", "MultiPolygon"} else polygon
        distance = outline.distance(point)
        if best is None or distance < best[0] - 1e-9:
            best = (distance, nearest_points(outline, point)[0])
    return best


def _way_stand(line, taxi):
    """(lead line, stop position, direction) of a stand drawn as one way: the stop end is the end farther from the taxi
    lines; a way longer than LEAD_WAY_MAX_M counts from its stop end only."""
    ends = [Point(line.coords[0]), Point(line.coords[-1])]
    near = [(_taxi_distance(p, taxi) or (math.inf,))[0] for p in ends]
    if near[0] > near[1] + 1.0 and math.isfinite(near[0]):
        line = LineString(list(line.coords)[::-1])        # drawn from the stop end towards the taxi line: turned round
    return _trim(line)


def _trim(line):
    if line.length > LEAD_WAY_MAX_M:                   # a long way (a lane drawn as a stand) is a stand only at its stop end
        line = substring(line, line.length - LEAD_WAY_MAX_M, line.length)
    stop = Point(line.coords[-1])
    span = min(HEADING_SPAN_M, line.length / 2)
    tail = line.interpolate(line.length - span)
    return line, (stop.x, stop.y), _unit(stop.x - tail.x, stop.y - tail.y)


def _lines_of(geometry):
    parts = geometry.geoms if geometry.geom_type == "MultiLineString" else [geometry]
    return [p for p in parts if p.geom_type == "LineString" and p.length >= MIN_WAY_M]


def _groups(features):
    """[[Feature]] of one stand each, in order of their first id: features of one ref within STAND_MERGE_M of each other
    (single link) are one stand. A feature with no ref stands alone."""
    by_ref, singles = {}, []
    for f in features:
        ref = str(f.tags.get("ref") or "").strip()
        (by_ref.setdefault(ref, []) if ref else singles).append(f)
    groups = [[f] for f in singles]
    for members in by_ref.values():
        parent = list(range(len(members)))

        def find(i):
            while parent[i] != i:
                parent[i] = parent[parent[i]]
                i = parent[i]
            return i

        for i in range(len(members)):
            for j in range(i):
                if members[i].geometry.distance(members[j].geometry) <= STAND_MERGE_M:
                    parent[find(i)] = find(j)
        merged = {}
        for i, f in enumerate(members):
            merged.setdefault(find(i), []).append(f)
        groups += list(merged.values())
    return sorted(groups, key=lambda g: g[0].id)


def _away(xy, taxi, terminals, aprons):
    """The unit heading perpendicular to the nearest taxi centre line, away from it, or None without taxi lines. A stand
    on the line itself takes the side towards the nearest terminal face, else the nearest apron edge."""
    point = Point(xy)
    hit = _taxi_distance(point, taxi)
    if not hit:
        return None
    if hit[0] > 0.5:
        return _unit(xy[0] - hit[1].x, xy[1] - hit[1].y)
    line = taxi[hit[2]][0]
    s = line.project(point)
    a, b = line.interpolate(max(0.0, s - 1.0)), line.interpolate(min(line.length, s + 1.0))
    t = _unit(b.x - a.x, b.y - a.y) or (0.0, 1.0)
    normal = (-t[1], t[0])
    target = None
    face = _terminal_face(point, terminals)
    if face:
        target = face[1]
    elif aprons:
        target = min((nearest_points(ap.boundary, point)[0] for ap in aprons), key=lambda q: q.distance(point))
    if target is not None and (target.x - xy[0]) * normal[0] + (target.y - xy[1]) * normal[1] < 0:
        normal = (-normal[0], -normal[1])
    return normal


def _area_axis(polygon):
    """(centroid, unit long axis, long side, short side) of the polygon's minimum rotated rectangle."""
    rect = polygon.minimum_rotated_rectangle
    if rect.geom_type != "Polygon":
        return None
    c = list(rect.exterior.coords)
    a, b, d = c[0], c[1], c[2]
    e1, e2 = (b[0] - a[0], b[1] - a[1]), (d[0] - b[0], d[1] - b[1])
    l1, l2 = math.hypot(*e1), math.hypot(*e2)
    long_edge, long_side, short_side = (e1, l1, l2) if l1 >= l2 else (e2, l2, l1)
    centre = polygon.centroid
    axis = _unit(*long_edge)
    return (centre.x, centre.y), axis, long_side, short_side


def _node_way(node, ways, taxi):
    """(lead line ending at the node, direction) from a mapped way, or None.
    Prefer a way ending at the node. If the node instead lies within a way that meets a taxiway at just one end,
    that end identifies the approach and the stop truncates the way. A way that runs from a stop endpoint away
    from every taxi line is read as the stand's head: the nose points along it."""
    best = None
    for line in ways:
        for ends, turned in ((line.coords[-1], False), (line.coords[0], True)):
            if math.hypot(ends[0] - node[0], ends[1] - node[1]) <= NODE_WAY_M:
                oriented = LineString(list(line.coords)[::-1]) if turned else line   # last coordinate at the node
                if best is None or oriented.length < best.length:
                    best = oriented
                break
    if best is None:
        stop = Point(node)
        approaches = []
        for line in ways:
            if line.distance(stop) > NODE_LINE_M:
                continue
            at = line.project(stop)
            if min(at, line.length - at) <= NODE_WAY_M:
                continue
            start, end = [(_taxi_distance(Point(p), taxi) or (math.inf,))[0] <= NODE_LINE_M
                          for p in (line.coords[0], line.coords[-1])]
            if start != end:
                approach = substring(line, 0, at) if start else substring(line, line.length, at)
                approaches.append(approach)
        if not approaches:
            return None
        lead, _, direction = _trim(min(approaches, key=lambda a: (a.length, list(a.coords))))
        return lead, direction
    far, here = Point(best.coords[0]), Point(best.coords[-1])
    d_far, d_here = ((_taxi_distance(p, taxi) or (math.inf,))[0] for p in (far, here))
    if math.isfinite(d_far) and d_far > d_here + HEAD_WAY_MARGIN_M:
        # the way leaves the stop position away from the taxi lines: it is the head of the stand
        out = best.interpolate(min(HEADING_SPAN_M, best.length / 2))
        return None, _unit(out.x - here.x, out.y - here.y)
    line, _, direction = _trim(best)
    return line, direction


def derive_stands(features, taxi, terminals, config=None, aprons=()):
    """([Stand], dropped Counter) for the `stand` features [Feature] of an area. `taxi` is [(centre line, width)] of
    the taxiways and taxilanes, `terminals` [polygon], `aprons` [polygon]. Features of one ref are one stand; every stand
    gets a heading (see the module docstring), so `dropped` only counts features that are no point, line or area. The
    order of the input never matters."""
    config = config or {}
    dropped = Counter()
    default_class = str(config.get("stand_class", DEFAULT_CLASS)).upper()
    if default_class not in SIZE_CLASSES:
        raise ValueError(f"airfield.stand_class must be one of {', '.join(CLASS_ORDER)}, not {config['stand_class']!r}")
    usable = []
    for feature in sorted(features, key=lambda f: f.id):
        if feature.geometry.geom_type in {"Point", "LineString", "MultiLineString", "Polygon", "MultiPolygon"}:
            usable.append(feature)
        else:
            dropped["not a point, line or area"] += 1
    stands, pending = [], []
    for group in _groups(usable):
        tags = {}
        for f in group:
            for k, v in f.tags.items():
                tags.setdefault(k, v)
        nodes = [f for f in group if f.geometry.geom_type == "Point"]
        ways = [line for f in group if f.geometry.geom_type in {"LineString", "MultiLineString"} for line in _lines_of(f.geometry)]
        areas = [f for f in group if f.geometry.geom_type in {"Polygon", "MultiPolygon"}]
        lead, direction, source, rule, status, hint = None, None, "node", None, "Derived", 0.0
        axis = None
        if areas:
            biggest = max((g for f in areas for g in getattr(f.geometry, "geoms", [f.geometry])), key=lambda g: g.area)
            axis = _area_axis(biggest)
            if axis:
                hint = axis[3]
        if nodes:
            xy = (nodes[0].geometry.x, nodes[0].geometry.y)
            found = _node_way(xy, ways, taxi)
            if found:
                lead, direction = found
                if direction:
                    source, rule, status = "way", "mapped way", "Observed"
        elif ways:
            lead, xy, direction = _way_stand(min(ways, key=lambda w: (w.length, w.coords[0])), taxi)
            source, rule, status = "way", "mapped way", "Observed"
        elif axis:
            xy, source = axis[0], "area"
        else:
            point = areas[0].geometry.representative_point()
            xy, source = (point.x, point.y), "area"
        if direction is None and axis:
            direction = _resolve_axis(axis, xy, taxi, terminals, aprons)
            rule, status = "area long axis", "Derived"
            if not nodes and not ways:                 # no mapped stop: the nose end of the long axis
                xy = (axis[0][0] + direction[0] * axis[2] * AREA_STOP_SHARE, axis[0][1] + direction[1] * axis[2] * AREA_STOP_SHARE)
        record = dict(id=group[0].id, ref=str(tags.get("ref") or ""), xy=xy, direction=direction, rule=rule, status=status,
                      lead=lead, source=source, tags=tags, merged=len(group) - 1, hint=hint)
        pending.append(record)
    # Headings: terminal face, perpendicular to the taxi line, then neighbours' headings, then the last resorts.
    for record in pending:
        if record["direction"] is None:
            _derive_heading(record, taxi, terminals, aprons)
    resolved = [r for r in pending if r["direction"] is not None]
    for record in pending:
        if record["direction"] is None:
            near = min(resolved, key=lambda r: (math.hypot(r["xy"][0] - record["xy"][0], r["xy"][1] - record["xy"][1]), r["id"]), default=None)
            if near and math.hypot(near["xy"][0] - record["xy"][0], near["xy"][1] - record["xy"][1]) <= NEIGHBOUR_REACH_M:
                record.update(direction=near["direction"], rule="neighbour", status="Derived")
    for record in pending:
        if record["direction"] is None:
            record.update(direction=_away(record["xy"], taxi, terminals, aprons), rule="far taxi line", status="Derived")
        if record["direction"] is None:
            record.update(direction=(0.0, 1.0), rule="default", status="Estimated")
    for record in pending:
        xy, direction, lead = record["xy"], record["direction"], record["lead"]
        if lead is None:
            lead, lead_status = _lead_in(xy, direction, taxi)
        else:
            lead_status = "Observed"
            joined = _join(lead, taxi)
            if joined is not lead:
                lead = joined
        width = 0.0
        hit = _taxi_distance(Point(lead.coords[0]), taxi)
        if hit and hit[0] <= 1.0:
            width = taxi[hit[2]][1]
        stands.append(Stand(id=record["id"], ref=record["ref"], xy=xy, direction=direction, heading_status=record["status"],
                            heading_rule=record["rule"], lead=lead, lead_status=lead_status, lead_width=width, cls=default_class,
                            size_status="Estimated", source=record["source"], tags=record["tags"], merged=record["merged"],
                            span_hint=record["hint"]))
    _classify(stands, default_class)
    _keep_leads_clear(stands)
    _connect_apron_stands(stands, taxi, aprons)
    return stands, dropped


def _resolve_axis(axis, xy, taxi, terminals, aprons):
    """The long axis of an area stand as a heading: the sign that points away from the nearest taxi line, else the one
    towards the terminal or the apron edge."""
    d = axis[1]
    away = _away(axis[0], taxi, terminals, aprons)
    if away is not None and d[0] * away[0] + d[1] * away[1] < 0:
        d = (-d[0], -d[1])
    return d


def _derive_heading(record, taxi, terminals, aprons):
    xy = record["xy"]
    point = Point(xy)
    terminal = _terminal_face(point, terminals)
    line_hit = _taxi_distance(point, taxi)
    if terminal and 0.5 < terminal[0] <= TERMINAL_REACH_M and (
            not line_hit or terminal[0] <= line_hit[0] + 1e-9 or line_hit[0] > TAXI_REACH_M):
        record.update(direction=_unit(terminal[1].x - xy[0], terminal[1].y - xy[1]), rule="terminal face", status="Derived")
    elif line_hit and line_hit[0] <= TAXI_REACH_M:
        record.update(direction=_away(xy, taxi, terminals, aprons), rule="away from taxi line", status="Derived")


def _lead_in(xy, direction, taxi):
    """(line, status) of the straight run from the nearest taxi centre line to the stop position along `direction`."""
    behind = LineString([xy, (xy[0] - direction[0] * LEAD_IN_MAX_M, xy[1] - direction[1] * LEAD_IN_MAX_M)])
    best = None
    for line, _ in taxi:
        hit = behind.intersection(line)
        for part in getattr(hit, "geoms", [hit]):
            if part.is_empty or part.geom_type != "Point":
                continue
            distance = math.hypot(part.x - xy[0], part.y - xy[1])
            if distance >= LEAD_IN_MIN_HIT_M and (best is None or distance < best[0]):
                best = (distance, (part.x, part.y))
    if best:
        return LineString([best[1], xy]), "Derived"
    return LineString([(xy[0] - direction[0] * LEAD_IN_DEFAULT_M, xy[1] - direction[1] * LEAD_IN_DEFAULT_M), xy]), "Estimated"


def _join(lead, taxi):
    """The mapped lead-in with a straight connector from the nearest taxi centre line, when it starts near one but not on it."""
    start = Point(lead.coords[0])
    hit = _taxi_distance(start, taxi)
    if hit and 1.0 < hit[0] <= LEAD_IN_JOIN_M:
        return LineString([(hit[1].x, hit[1].y)] + list(lead.coords))
    return lead


def _classify(stands, default_class):
    """Set `cls` and `size_status` of every stand: tags, then the spacing across the row, then the default."""
    for stand in stands:
        value = next((length_m(stand.tags.get(k)) for k in ("maxspan", "wingspan") if length_m(stand.tags.get(k))), None)
        if value:
            stand.cls, stand.size_status = size_from_span(value), "Observed"
    for stand in stands:
        if stand.size_status != "Observed" and stand.span_hint > 0:
            stand.cls, stand.size_status = size_from_span(stand.span_hint - WINGTIP_CLEARANCE_M), "Derived"
    tree = STRtree([Point(s.xy) for s in stands]) if stands else None
    for stand in stands:
        if stand.size_status in ("Observed", "Derived") and stand.span_hint > 0 or stand.size_status == "Observed":
            continue
        dx, dy = stand.direction
        best = None
        for index in tree.query(Point(stand.xy).buffer(SPACING_MAX_M)):
            other = stands[index]
            if other is stand:
                continue
            rx, ry = other.xy[0] - stand.xy[0], other.xy[1] - stand.xy[1]
            along, across = abs(rx * dx + ry * dy), abs(-rx * dy + ry * dx)
            if along <= SPACING_ALONG_M and SPACING_MIN_M <= across <= SPACING_MAX_M and (best is None or across < best):
                best = across
        if best is not None:
            clearance = min(WINGTIP_CLEARANCE_M, max(WINGTIP_CLEARANCE_MIN_M, WINGTIP_CLEARANCE_SHARE * best))
            stand.cls, stand.size_status = size_from_span(best - clearance), "Derived"
        else:
            stand.cls = default_class


# ---------------------------------------------------------------------------------------------- the aircraft's place


def envelope(stand):
    """The polygon an aircraft of the stand's class sweeps: the fuselage, and the wings grown by WING_MARGIN_M. Ground
    vehicles never stand in it, so a vehicle never ends up under the nose, in a wing or on the fuselage."""
    size = stand.size
    length, span, half = size["length"], size["span"], size["fuselage"] / 2
    nose = NOSE_WHEEL_FRACTION * length
    root_le, tip_le, tip_te, root_te = (nose - x * length for x in WING_FRACTIONS)
    fuselage = stand.box(nose - length, nose, -half, half)
    wing = Polygon([stand.to_world(f, l) for f, l in (
        (root_le, half), (tip_le, span / 2), (tip_te, span / 2), (root_te, half),
        (root_te, -half), (tip_te, -span / 2), (tip_le, -span / 2), (root_le, -half))]).buffer(WING_MARGIN_M, join_style="mitre")
    return union_all([fuselage, wing])


def _keep_leads_clear(stands):
    """A derived lead-in (not a mapped way) that crosses another stand's envelope would put paint under an aircraft: it
    is cut to its own stand box, from the stop position back to the tail of its aircraft (Estimated), unless that is
    no shorter. Where stands sit in a column, the rear stand's line then stops short of the front stand's."""
    if len(stands) < 2:
        return
    envelopes = [envelope(s) for s in stands]
    tree = STRtree(envelopes)
    for i, stand in enumerate(stands):
        if stand.lead_status == "Observed":
            continue
        if not any(j != i and envelopes[j].intersects(stand.lead) for j in tree.query(stand.lead)):
            continue
        size = stand.size
        body = (1.0 - NOSE_WHEEL_FRACTION) * size["length"]
        if body < stand.lead.length - 0.5:
            stand.lead = substring(stand.lead, stand.lead.length - body, stand.lead.length)
            stand.lead_status, stand.lead_width, stand.lead_shortened = "Estimated", 0.0, True


def _connect_apron_stands(stands, taxi, aprons):
    """Connect isolated area stands where a short lead-in fits on mapped pavement and clears the other stands.
    Preserve the parking axis with a straight segment at the stop. Where no candidate fits, retain the original
    markings and let the graph report the disconnected stand."""
    pending = [s for s in stands if s.source == "area" and s.lead_status == "Estimated" and not s.lead_shortened]
    if not pending or not aprons or not taxi:
        return
    occupied = [envelope(s) for s in stands]
    tree = STRtree(occupied)
    index = {stand.id: i for i, stand in enumerate(stands)}
    for stand in pending:
        stop = Point(stand.xy)
        pavement = [apron for apron in aprons if apron.covers(stop)]
        if not pavement:
            continue
        if _taxi_distance(Point(stand.lead.coords[0]), taxi)[0] <= 1.0:
            continue
        dx, dy = stand.direction
        for step in range(int((LEAD_IN_DEFAULT_M - HEADING_SPAN_M) / APRON_LEAD_STEP_M) + 1):
            length = HEADING_SPAN_M + step * APRON_LEAD_STEP_M
            tail = Point(stop.x - length * dx, stop.y - length * dy)
            distance, start, lane = _taxi_distance(tail, taxi)
            if not 1.0 < distance <= LEAD_IN_JOIN_M:
                continue
            if (tail.x - start.x) * dx + (tail.y - start.y) * dy < -distance / 2:
                continue
            lead = LineString([start, tail, stop])
            strip = lead.buffer(LEAD_BUFFER_M, cap_style="flat")
            if not any(apron.covers(lead) for apron in pavement):
                continue
            if any(j != index[stand.id] for j in tree.query(strip, predicate="intersects")):
                continue
            stand.lead, stand.lead_width = lead, taxi[lane][1]
            break


def lead_zone(stand):
    """The lead-in line's clear strip: the line with LEAD_BUFFER_M on each side, with the stop bar."""
    return stand.lead.buffer(LEAD_BUFFER_M, cap_style="flat").union(_stop_bar(stand, LEAD_BUFFER_M))


# ---------------------------------------------------------------------------------------------- paint


def _stop_bar(stand, width):
    return stand.box(-width / 2, width / 2, -STOP_BAR_M / 2, STOP_BAR_M / 2)


def _text(stand, text, height, width, stroke, gap, side, lead_s):
    """The number as one polygon, in front of a pilot looking along the lead-in at distance `lead_s` along it, on the
    `side` (+1 right of the line, -1 left)."""
    from .airfield import _frame_transform, _glyph

    here = stand.lead.interpolate(lead_s)
    ahead = stand.lead.interpolate(min(stand.lead.length, lead_s + 2.0))
    along = _unit(ahead.x - here.x, ahead.y - here.y) or stand.direction
    total = len(text) * width + (len(text) - 1) * gap
    start = NUMBER_LINE_GAP_M if side > 0 else -NUMBER_LINE_GAP_M - total
    pieces = []
    for i, char in enumerate(text):
        from shapely.affinity import translate

        pieces.append(translate(_glyph(char, width, height, stroke), start + i * (width + gap), 0.0))
    return _frame_transform(union_all(pieces), (here.x, here.y), along)


def stand_paint(stands, yellow_width, pavement, config=None):
    """([lead-in and stop bar polygons], [number polygons], Counter of what was left out) for the stands.

    The lead-in line is yellow `yellow_width` wide; the stop bar STOP_BAR_M across at the stop position; the number
    sits beside the line a taxi half width and NUMBER_FROM_TAXI_M from where the line leaves the taxi line, on the right
    of it, else on the left; it is left out where neither fits entirely on `pavement` clear of the other stands'
    lead-ins, with a second try at NUMBER_SMALL_SCALE. Paint is clipped to the pavement."""
    config = config or {}
    height = config_number(config, "stand_number_height_m", NUMBER_HEIGHT_M, 2.0, 20.0)
    scale = height / NUMBER_HEIGHT_M
    width, stroke, gap = NUMBER_WIDTH_M * scale, max(0.8, NUMBER_STROKE_M * scale), NUMBER_GAP_M * scale
    left_out = Counter()
    leads, numbers = [], []
    zones = [lead_zone(s) for s in stands]
    tree = STRtree(zones) if zones else None
    ground = pavement.buffer(0.05) if pavement is not None and not pavement.is_empty else None
    for index, stand in enumerate(stands):
        bar_start = max(0.0, stand.lead.length - yellow_width / 2)
        line = substring(stand.lead, 0, bar_start) if bar_start > 0.05 else None
        parts = [stand.lead.buffer(yellow_width / 2, cap_style="flat") if line is None else line.buffer(yellow_width / 2, cap_style="flat"),
                 _stop_bar(stand, yellow_width)]
        paint = union_all(parts)
        leads.append(paint.intersection(ground) if ground is not None else paint)
        text = parse_ref(stand.ref)
        if not text:
            left_out["ref is not a plain stand designator" if stand.ref.strip() else "no ref"] += 1
            continue
        placed = None
        for factor in (1.0, NUMBER_SMALL_SCALE):
            h, w, st, g = height * factor, width * factor, max(0.8, stroke * factor), gap * factor
            foot = max(NUMBER_FROM_TAXI_M, stand.lead_width / 2 + NUMBER_FROM_TAXI_M)
            if foot + h + 2.0 + STOP_BAR_M / 2 > stand.lead.length:
                continue
            for side in (1, -1):
                shape = _text(stand, text, h, w, st, g, side, foot)
                near = [zones[i] for i in tree.query(shape.buffer(0.5)) if i != index]
                if (ground is None or shape.within(ground)) and not any(shape.intersects(z) for z in near) and not shape.intersects(zones[index]):
                    placed = shape
                    break
            if placed is not None:
                break
        if placed is None:
            left_out["number does not fit"] += 1
        else:
            numbers.append(placed)
    return leads, numbers, left_out
