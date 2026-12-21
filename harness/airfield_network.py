# SPDX-License-Identifier: GPL-3.0-or-later
"""The airfield network: the taxi graph, runway ends, stands, holding positions and runway exits of an airport, as data.

`airfield_network(features, holds, config)` is a pure function of the mapped features ([Feature] of airfield_features.py,
in metres, x east and y north) and the `aeroway=holding_position` nodes. It returns one record per airfield in the frame
of the scene (x east, z south, the same as the light rows, headings degrees clockwise from north) and a summary. The
record is the contract of docs/SCENES.md "Airfield network"; `Network.route` (below) and `game/src/airfield-network.js`
read it with the same semantics.

How the graph is made. The centre lines are the mapped `aeroway=taxiway`, `taxilane` and `runway` ways and the stand
lead-in lines of airfield_stands.py. Junctions are found by `airfield._junctions`, the function the paint stage uses for
its fillets and its yellow turn arcs, on the same lines; a way that ends on or just short of another's pavement is joined
to it (the paint rule). Where the paint stage draws a turn arc or a lead-on or lead-off arc between two ways
(`airfield._turn_arcs`), the graph has an edge with that arc's points between nodes at the tangent points: one source of
geometry for paint and motion, so an aircraft that follows the graph stays on the yellow line. Where paint draws no arc
the graph has the corner the paint has, and the game turns the heading smoothly (`poseAt`).

Nothing is invented from the map except holding positions: a runway holding position is mapped (`Observed`), or a taxiway
that meets a runway gets one at the Annex 14 distance (`Synthetic`, `HOLD_DISTANCE_TABLE`). The paint stage paints mapped
holding positions only, so the synthetic ones are network-only (the summary counts them).

Statuses are the four words of the other airfield layers (`Observed`, `Derived`, `Estimated`, `Synthetic`).
"""

import heapq
import json
import math
import re
from collections import Counter, defaultdict

from shapely import STRtree
from shapely.geometry import LineString, Point

from .airfield import (EXIT_ANGLE_DEG, HOLD_RUNWAY_RANGE_M, MIN_PIECE_M, TAXILANE_WIDTH_M, TURN_MAX_DEFLECTION_DEG, _displacements,
                       _facing, _junctions, _turn_arcs, designators)
from .airfield_lights import runway_from_way
from .airfield_objects import JET_REACH_M, Layer, _jet_bridges
from .airfield_stands import derive_stands
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon
from .osm_values import length_m

VERSION = 1
KINDS = ("taxiway", "taxilane", "lead_in", "runway")
STATUSES = ("Observed", "Derived", "Estimated", "Synthetic")

SNAP_M = 2.0                  # a way's end within this of a junction event is that junction (near-coincident ends are joined)
NODE_EPS_M = 0.05             # nodes closer than this are one node
CLUSTER_M = 1500.0            # ways within this chain of one another are one airfield
STAND_REACH_M = 1500.0        # a stand further than this from every airfield is not listed
APRON_REACH_M = 40.0          # a stand outside every apron polygon belongs to one within this
AERODROME_REACH_M = 800.0     # an aerodrome feature names the airfield whose pavement is within this of it
SPIKE_TURN_DEG = 120.0         # a vertex that turns back by more than this, with a short arm, is a spike of the map
SPIKE_ARM_M = 5.0
TIP_TURN_DEG = 150.0           # a lead-in that turns back by more than this at a vertex doubles back: the tip is dropped
MAX_SHAPE_TURN_DEG = 120.0     # no vertex of an edge shape turns more than this (checked at build time, counted as `cusps`)
SIMPLIFY_M = 0.1              # Douglas-Peucker tolerance of an edge's shape
DIGITS = 2                    # positions are rounded to 0.01 m
OBLIQUE_DEG = 45.0            # a taxiway meeting a runway at less than this gets no synthetic holding position (it is an exit)
EXIT_USABLE_MAX_DEG = TURN_MAX_DEFLECTION_DEG    # a turn off the runway of more than this is a turn-back: not usable as an exit
# Distance of a runway holding position from the runway centre line, Annex 14 Table 3-2 read by the runway length as a
# stand-in for the code number (code 3 and 4: 75 m, code 2: 40 m, code 1: 30 m). Synthetic; `airfield.hold_distance_m`
# replaces it.
HOLD_DISTANCE_TABLE = ((1800.0, 75.0), (1200.0, 60.0), (800.0, 40.0), (0.0, 30.0))
HOLD_STEP_M = 0.5
EXIT_REACH_SHARE = 0.2        # an exit is usable when its taxi routes reach at least this share of the connected stands (Estimated rule)
STAND_HEADING_TOLERANCE_DEG = 20.0   # a stand's arriving heading may differ from its heading by this much (checked, not forced)
FULL_LENGTH_HOLD_M = 150.0    # a hold this near the threshold of its end is a full-length departure (Estimated rule)
DEAD_END_SAMPLE = 8
DUPLICATE_M = 0.3              # two edges between the same nodes within this of each other are one
MERGE_M = 0.5                 # nodes of two windows closer than this are one node
ID_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,31}")
_ONEWAY = {"yes": 1, "true": 1, "1": 1, "-1": -1, "reverse": -1}

# Routing (shared with game/src/airfield-network.js; the shared vectors in tests/fixtures keep the two equal).
RUNWAY_PENALTY_M = 100000.0   # using a runway as a taxi route costs this much per edge: only when nothing else connects
LEAD_STOP_GAP_M = 10.0         # a lead-in that stops this near the stand's stop point is run on to it
LOOP_MIN_M = 2.0               # a closed way shorter than this is no edge
LEAD_IN_PENALTY_M = 10000.0   # passing through another stand's lead-in
MAX_TURN_DEG = 135.0          # a sharper turn at a node is not driven (a turn-back at a Y junction)
TURN_CHORD_M = 3.0            # the heading of an edge at a node is read over this length
HEADING_WINDOW_M = 2.0        # the heading of a pose is the chord from this far behind to this far ahead (of the rounded path)
MIN_TURN_RADIUS_M = 10.0      # poseAt rounds a corner with an arc of this radius (less where the legs are short)
FILLET_MIN_DEG = 20.0         # a corner of the path turning less than this is left as it is
FILLET_MAX_DEG = 170.0        # a turn of more than this (a hairpin) cannot be rounded and is left as a corner
FILLET_STEP_DEG = 10.0
CROSSING_PENALTY_M = 3000.0   # crossing a runway on taxiways costs this much more: a route stays on its side when it can
PUSHBACK_EXTRA_M = 0.0


# ------------------------------------------------------------------------------------------------------------ config


def network_enabled(config):
    """Whether `airfield.network` leaves the network on: absent or true, 1; false and 0 turn it off."""
    value = config.get("network", True)
    if isinstance(value, bool) or value in (0, 1):
        return bool(value)
    raise ValueError(f"airfield.network must be true or false (or 1 or 0), not {value!r}")


def validate_config(config):
    """The airfield config, or a ValueError naming the first bad key (`network`, `id`, `hold_distance_m`, `synthetic_holds`)."""
    network_enabled(config)
    if "id" in config and not (isinstance(config["id"], str) and ID_PATTERN.fullmatch(config["id"])):
        raise ValueError(f"airfield.id must be an ICAO code or a short identifier of letters, digits, '.', '_' and '-', not {config['id']!r}")
    if "hold_distance_m" in config:
        value = config["hold_distance_m"]
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not 10.0 <= value <= 200.0:
            raise ValueError(f"airfield.hold_distance_m must be a number from 10 to 200, not {value!r}")
    if "synthetic_holds" in config and not isinstance(config["synthetic_holds"], bool):
        raise ValueError(f"airfield.synthetic_holds must be true or false, not {config['synthetic_holds']!r}")
    return config


# --------------------------------------------------------------------------------------------------------- segments


def _raw_key(identifier):
    """The OSM number of a feature id (`w123` gives `123`), the key the paint stage and `displaced_thresholds_m` use."""
    return identifier[1:] if identifier[:1] in ("n", "w", "r") else identifier


def _lines(geometry):
    if geometry.geom_type == "LineString":
        return [geometry]
    if geometry.geom_type == "MultiLineString":
        return list(geometry.geoms)
    return []


def _clean(line):
    """The line without repeated vertices, or None when fewer than two distinct points (a zero-length way) remain."""
    coords = []
    for c in line.coords:
        xy = (float(c[0]), float(c[1]))
        if not (math.isfinite(xy[0]) and math.isfinite(xy[1])):
            return None
        if not coords or math.hypot(xy[0] - coords[-1][0], xy[1] - coords[-1][1]) > 1e-9:
            coords.append(xy)
    if len(coords) < 2:
        return None
    line = LineString(coords)
    return line if line.length >= MIN_PIECE_M else None


def _segments(features, config, skipped):
    """([taxiway, taxilane and runway segments], [displaced-threshold ways]) of the features. A segment is a dict: id,
    key (the OSM number), kind, name, width, line, tags, oneway (1: the line runs the way it may be driven), stand (None).
    What is skipped is counted in `skipped`: areas, points, zero-length ways, closed runways."""
    taxi_w, lane_w, runway_w = (float(config.get("taxiway_width_m", 18)), float(config.get("taxilane_width_m", TAXILANE_WIDTH_M)),
                                float(config.get("runway_width_m", 45)))
    out, displaced = [], []
    for feature in sorted(features, key=lambda f: f.id):
        if feature.role not in ("taxiway", "taxilane", "runway"):
            continue
        parts = _lines(feature.geometry)
        if not parts:
            what = "an area" if feature.geometry.geom_type in ("Polygon", "MultiPolygon") else "a point"
            skipped[f"{feature.role} mapped as {what}"] += 1
            continue
        for n, part in enumerate(parts):
            line = _clean(part)
            tags = feature.tags
            kind = feature.role
            if line is None:
                skipped[f"{kind} of zero length"] += 1
                continue
            if kind == "runway" and tags.get("runway") == "displaced_threshold":
                displaced.append(dict(id=feature.id, key=_raw_key(feature.id), kind=kind, width=length_m(tags.get("width")) or runway_w,
                                      line=line, tags=tags))
                continue
            if kind == "runway" and line.is_closed and len(line.coords) >= 4:
                skipped["runway mapped as an area"] += 1
                continue
            width = length_m(tags.get("width")) or (taxi_w if kind == "taxiway" else lane_w if kind == "taxilane" else runway_w)
            oneway = _ONEWAY.get(str(tags.get("oneway", "")).lower(), 0) if kind != "runway" else 0
            if oneway == -1:
                line, oneway = LineString(list(line.coords)[::-1]), 1
            out.append(dict(id=feature.id if len(parts) == 1 else f"{feature.id}#{n}", key=_raw_key(feature.id), kind=kind,
                            name=str(tags.get("ref") or tags.get("name") or ""), width=float(width), line=line, tags=tags,
                            oneway=oneway, stand=None, level=_level(tags)))
            if not line.is_simple:
                skipped["self-crossing way (kept, not split at its own crossing)"] += 1
    return _without_duplicates(out, skipped), displaced


def _level(tags):
    """The level of a way for the purpose of junctions: `layer`, with a bridge at least 1 and a tunnel at most -1. Ways on
    different levels never share a node or a turn arc."""
    try:
        layer = int(float(str(tags.get("layer", "0")).split(";")[0]))
    except ValueError:
        layer = 0
    if str(tags.get("bridge", "no")).lower() not in ("no", "false", "0", ""):
        layer = max(layer, 1)
    if str(tags.get("tunnel", "no")).lower() not in ("no", "false", "0", ""):
        layer = min(layer, -1)
    return layer


def _same_line(a, b, tolerance=0.05):
    """Whether two lines have the same vertices, in either direction, within `tolerance` metres."""
    ca, cb = list(a.coords), list(b.coords)
    if len(ca) != len(cb):
        return False
    for other in (cb, cb[::-1]):
        if all(math.hypot(p[0] - q[0], p[1] - q[1]) <= tolerance for p, q in zip(ca, other)):
            return True
    return False


def _without_duplicates(segs, skipped):
    """The segments without a way that repeats the geometry of another of the same level (the first by id stays, and takes
    over a name it lacks). Counted in `skipped`."""
    kept, seen = [], {}
    for seg in sorted(segs, key=lambda s: s["id"]):
        coords = list(seg["line"].coords)
        key = (seg["level"], round(min(coords[0], coords[-1])[0], 0), round(min(coords[0], coords[-1])[1], 0), len(coords))
        twin = next((k for k in seen.get(key, ()) if _same_line(k["line"], seg["line"])), None)
        if twin is not None:
            if not twin["name"] and seg["name"]:
                twin["name"] = seg["name"]
            skipped["duplicate way (same geometry as another of the same level)"] += 1
            continue
        seen.setdefault(key, []).append(seg)
        kept.append(seg)
    return kept


# --------------------------------------------------------------------------------------------------------- runways


def _runways(segs, displaced, aerodromes, config):
    """[runway record] from the runway segments: the physical centre line (a displaced way that continues the runway
    included), thresholds, true headings and designators, in metres (x east, y north)."""
    shapes = [(s["key"], s["line"], s["width"], s["tags"]) for s in segs if s["kind"] == "runway"]
    shapes += [(d["key"], d["line"], d["width"], d["tags"]) for d in displaced]
    ends, consumed = _displacements(shapes, config)
    by_key = {s["key"]: s for s in segs if s["kind"] == "runway"}
    airport_ele = next((length_m(a.tags.get("ele")) for a in aerodromes if length_m(a.tags.get("ele")) is not None), None)
    out = []
    for key, line, width, tags in shapes:
        if key not in by_key or tags.get("runway") == "displaced_threshold" or key in consumed:
            continue
        runway = runway_from_way(key, line, width, tags, ends[key])
        physical = runway.line
        facing = [_facing(physical, True), _facing(physical, False)]
        headings = [math.degrees(math.atan2(d[0], d[1])) % 360.0 for d in facing]
        names = designators(tags.get("ref"), *headings)
        records = []
        for end in (0, 1):
            if names:
                designator, status = names[end], "Observed"
            else:
                designator, status = f"{int(round(headings[end] / 10.0)) % 36 or 36:02d}", "Estimated"
            at = physical.interpolate(runway.threshold(end))
            far = physical.interpolate(0.0 if end == 0 else physical.length)
            records.append(dict(designator=designator, designator_status=status, threshold=(at.x, at.y), end=(far.x, far.y),
                                heading=headings[end], displaced=round(runway.shifts[end], 1), elevation=airport_ele))
        out.append(dict(id=by_key[key]["id"], ref=str(tags.get("ref") or ""), line=physical, width=float(width), length=physical.length,
                        shifts=list(runway.shifts), ends=records))
    return sorted(out, key=lambda r: r["id"])


# ----------------------------------------------------------------------------------------------------- the topology


class _Nodes:
    """Node positions, merged within NODE_EPS_M by a grid hash."""

    def __init__(self):
        self.xy, self.grid = [], defaultdict(list)

    def get(self, x, y):
        cx, cy = math.floor(x), math.floor(y)
        for i in (-1, 0, 1):
            for j in (-1, 0, 1):
                for index in self.grid.get((cx + i, cy + j), ()):
                    if math.hypot(self.xy[index][0] - x, self.xy[index][1] - y) <= NODE_EPS_M:
                        return index
        self.xy.append((x, y))
        self.grid[(cx, cy)].append(len(self.xy) - 1)
        return len(self.xy) - 1


def _dot(a, b):
    return a[0] * b[0] + a[1] * b[1]


def _bearing(dx, dy):
    return math.degrees(math.atan2(dx, dy)) % 360.0


def _angle(a, b):
    return abs((a - b + 180.0) % 360.0 - 180.0)


def _clip_polyline(coords, s0, s1):
    """The vertices of the polyline between arc lengths s0 and s1, the ends interpolated."""
    line = LineString(coords)
    s0, s1 = max(0.0, s0), min(line.length, s1)
    p0 = line.interpolate(s0)
    out = [(p0.x, p0.y)]
    run = 0.0
    for a, b in zip(coords, coords[1:]):
        run += math.hypot(b[0] - a[0], b[1] - a[1])
        if s0 + 1e-9 < run < s1 - 1e-9:
            out.append((b[0], b[1]))
    p1 = line.interpolate(s1)
    out.append((p1.x, p1.y))
    return out


def _turn(p, q, r):
    """The turn in degrees (0 straight on, 180 back on itself) at q of the path p, q, r."""
    a, b = (q[0] - p[0], q[1] - p[1]), (r[0] - q[0], r[1] - q[1])
    if not (a[0] or a[1]) or not (b[0] or b[1]):
        return 0.0
    return abs(math.degrees(math.atan2(a[0] * b[1] - a[1] * b[0], a[0] * b[0] + a[1] * b[1])))


def _without_spikes(points):
    """The polyline without the tips of spikes: a vertex where the path turns back on itself (more than SPIKE_TURN_DEG) with
    an arm of at most SPIKE_ARM_M is a stray vertex of the map, not a hairpin, and is dropped. Repeated to a fixed point."""
    pts = list(points)
    changed = True
    while changed and len(pts) > 2:
        changed = False
        for i in range(1, len(pts) - 1):
            arm = min(math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]), math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]))
            if arm <= SPIKE_ARM_M and _turn(pts[i - 1], pts[i], pts[i + 1]) > SPIKE_TURN_DEG:
                del pts[i]
                changed = True
                break
    return pts


def _simplify(points):
    """The edge shape without spikes, simplified to SIMPLIFY_M (the end points are kept)."""
    points = _without_spikes(points)
    if len(points) <= 2:
        return list(points)
    out = list(LineString(points).simplify(SIMPLIFY_M, preserve_topology=False).coords)
    return out if len(out) >= 2 else [points[0], points[-1]]


def shape_cusps(points):
    """How many vertices of the polyline turn by more than MAX_SHAPE_TURN_DEG (a cusp: the invariant of an edge shape)."""
    return sum(1 for p, q, r in zip(points, points[1:], points[2:]) if _turn(p, q, r) > MAX_SHAPE_TURN_DEG)


def _junctions_by_level(lines):
    """`airfield._junctions` run on the lines of each level apart (a bridge, a tunnel, a `layer`): ways on different levels meet
    no node and get no turn arc."""
    groups = defaultdict(list)
    for line in lines:
        groups[line["level"]].append(line)
    out = []
    for level in sorted(groups):
        out.extend(_junctions(groups[level]))
    return out


def _topology(segs, runways, config, summary):
    """Junctions, arcs and the extended lines of one airfield (see the module docstring). Returns a dict: junctions
    ([(point, branches)]), arcs_at ({junction index: [(branch a, branch b, arc points, deflection, tangent m)]}), ext
    ({segment id: coords, line, offset}), events ({segment id: [(arc length on ext, position, tag)]})."""
    lines_all = [dict(line=s["line"], key=s["id"], width=s["width"], kind=s["kind"], cover="asphalt", level=s.get("level", 0)) for s in segs]
    stop_ends = {s["id"] for s in segs if s["kind"] == "lead_in"}
    junctions = []
    for point, branches in _junctions_by_level(lines_all):
        # A lead-in line joins the taxi network by its start; the stand end of it never joins anything (a stand near a taxi
        # line would otherwise be joined to it at its nose).
        kept = [b for b in branches if not (b["key"] in stop_ends and (b["sign"] == -1 or b["s"] > b["line"].length - 1.0)
                                            and not (b["sign"] == 1 and b["s"] < 1.0))]
        if len(kept) >= 2 and len({b["key"] for b in kept}) >= 2:
            junctions.append((point, kept))
    # The arcs of the paint stage, from its own inputs: the taxiway and runway centre lines as it makes them (a runway's
    # mapped way, without the displaced way that continues it).
    paint_lines = [dict(line=s["line"], key=s["id"], width=s["width"], kind=s["kind"], cover="asphalt", level=s.get("level", 0)) for s in segs
                   if s["kind"] in ("taxiway", "runway")]
    paint_junctions = _junctions_by_level(paint_lines) if any(l["kind"] == "taxiway" for l in paint_lines) else []
    arcs = _turn_arcs(paint_junctions, config)
    arcs_at = defaultdict(list)
    summary["arcs"] = dict(paint=len(arcs), matched=0)
    for arc, (bi, bj), point, deflection, tangent in arcs:
        for ji, (jp, branches) in enumerate(junctions):
            if math.hypot(jp[0] - point[0], jp[1] - point[1]) > 4.0:
                continue
            ia = next((k for k, b in enumerate(branches) if b["key"] == bi["key"] and _dot(b["d"], bi["d"]) > 0.995), None)
            ib = next((k for k, b in enumerate(branches) if b["key"] == bj["key"] and _dot(b["d"], bj["d"]) > 0.995 and k != ia), None)
            if ia is not None and ib is not None:
                arcs_at[ji].append((ia, ib, list(arc.coords), deflection, tangent))
                summary["arcs"]["matched"] += 1
                break
    connectors = {}
    for point, branches in junctions:
        for b in branches:
            if b["gap"] > 1e-6:
                connectors.setdefault((b["key"], "start" if b["sign"] == 1 else "end"), point)
    ext = {}
    for s in segs:
        coords = list(s["line"].coords)
        offset = 0.0
        if (s["id"], "start") in connectors:
            start = connectors[(s["id"], "start")]
            ahead = s["line"].project(Point(start)) if s["kind"] == "lead_in" else 0.0
            if s["kind"] == "lead_in" and ahead >= s["line"].length - 1.0:
                # The taxi line the lead-in's start reaches lies beyond the stand's stop point, not behind the start: the stand is
                # joined at its nose by a straight connector, and the lead-in's own body (which would be driven and then doubled
                # back) is dropped.
                coords = [start, coords[-1]]
            elif s["kind"] == "lead_in" and ahead > 0.5:
                # The taxi line crosses the lead-in some way along it: the part before the crossing is a stub on the far side,
                # not a way to drive; the lead-in begins at the crossing.
                coords = [start] + _clip_polyline(coords, ahead, s["line"].length)[1:]
            else:
                offset = math.hypot(coords[0][0] - start[0], coords[0][1] - start[1])
                coords = [start] + coords
        if (s["id"], "end") in connectors:
            coords = coords + [connectors[(s["id"], "end")]]
        ext[s["id"]] = dict(coords=coords, line=LineString(coords), offset=offset)

    def junction_s(branch):
        info = ext[branch["key"]]
        if branch["gap"] > 1e-6:
            return 0.0 if branch["sign"] == 1 else info["line"].length
        return branch["s"] + info["offset"]

    events = defaultdict(list)
    for ji, (point, branches) in enumerate(junctions):
        for b in branches:
            events[b["key"]].append((junction_s(b), point, "junction"))
        for ia, ib, pts, _, tangent in arcs_at.get(ji, ()):
            for b, p in ((branches[ia], pts[0]), (branches[ib], pts[-1])):
                total = ext[b["key"]]["line"].length
                events[b["key"]].append((min(max(junction_s(b) + b["sign"] * tangent, 0.0), total), p, "tangent"))
    return dict(junctions=junctions, arcs_at=arcs_at, ext=ext, events=events, junction_s=junction_s)


def _hold_distance(config, length):
    if "hold_distance_m" in config:
        return float(config["hold_distance_m"])
    return next(d for floor, d in HOLD_DISTANCE_TABLE if length >= floor)


def _plan_holds(topo, runways, segs, mapped_holds, config, synthetic, summary):
    """The runway holding positions of the airfield: mapped ones snapped to a taxi line, then synthetic ones where a taxiway
    meets a runway and no mapped hold is on that taxiway. Adds a `hold` event to the topology and returns
    [dict(id, pos, seg, status, runway, rule)]."""
    ext, events, junctions = topo["ext"], topo["events"], topo["junctions"]
    seg_by_id = {s["id"]: s for s in segs}
    runway_by_id = {r["id"]: r for r in runways}
    taxi = [s for s in segs if s["kind"] in ("taxiway", "taxilane")]
    holds, counts, covered = [], Counter(), set()
    for hold_id, xy, tags in sorted(mapped_holds, key=lambda h: str(h[0])):
        if tags.get("holding_position:type", "runway") != "runway":
            counts["not a runway holding position"] += 1
            continue
        point = Point(xy)
        near = min(((r["line"].distance(point), r["id"]) for r in runways), default=None)
        if near is None or near[0] > HOLD_RUNWAY_RANGE_M:
            counts["no runway within 400 m"] += 1
            continue
        best = min(((ext[s["id"]]["line"].distance(point), s["id"]) for s in taxi), default=None)
        if best is None or best[0] > seg_by_id[best[1]]["width"] / 2 + 1.0:
            counts["not on a taxi line"] += 1
            continue
        line = ext[best[1]]["line"]
        s = line.project(point)
        p = line.interpolate(s)
        events[best[1]].append((s, (p.x, p.y), "hold"))
        holds.append(dict(id=f"h-{hold_id}", pos=(p.x, p.y), seg=best[1], status="Observed", runway=near[1], rule="mapped"))
        covered.add(best[1])
        counts["mapped"] += 1
    if synthetic:
        done = set()
        for point, branches in junctions:
            rbs = [b for b in branches if b["key"] in runway_by_id]
            if not rbs:
                continue
            runway = runway_by_id[rbs[0]["key"]]
            for b in branches:
                seg = seg_by_id[b["key"]]
                token = (b["key"], rbs[0]["key"], b["sign"])
                if seg["kind"] not in ("taxiway", "taxilane") or token in done:
                    continue
                done.add(token)
                if b["key"] in covered:
                    counts["synthetic skipped: a mapped hold is on the taxiway"] += 1
                    continue
                angle = _angle(_bearing(*b["d"]), _bearing(*rbs[0]["d"]))
                if min(angle, 180.0 - angle) < OBLIQUE_DEG:
                    counts["synthetic skipped: oblique exit"] += 1
                    continue
                info = ext[b["key"]]
                line = info["line"]
                s0 = topo["junction_s"](b)
                distance = _hold_distance(config, runway["length"])
                reach = line.length - s0 if b["sign"] == 1 else s0
                found, step = None, 0.0
                while step <= reach + 1e-9:
                    if runway["line"].distance(line.interpolate(s0 + b["sign"] * step)) >= distance:
                        found = step
                        break
                    step += HOLD_STEP_M
                if found is None:
                    counts["synthetic skipped: taxiway ends before the distance"] += 1
                    continue
                s = s0 + b["sign"] * found
                lo, hi = min(s0, s), max(s0, s)
                if any(lo + 0.01 < e[0] < hi - 0.01 and e[2] == "junction" and math.hypot(e[1][0] - point[0], e[1][1] - point[1]) > SNAP_M
                       for e in events[b["key"]]):
                    counts["synthetic skipped: another junction first"] += 1
                    continue
                p = line.interpolate(s)
                events[b["key"]].append((s, (p.x, p.y), "hold"))
                holds.append(dict(id=f"h-{b['key']}-{runway['id']}{'+' if b['sign'] > 0 else '-'}", pos=(p.x, p.y), seg=b["key"],
                                  status="Synthetic", runway=runway["id"], rule=f"{distance:g} m from the runway centre line"))
                counts["synthetic"] += 1
    summary["holds"] = dict(sorted(counts.items()))
    return holds


def _edges(topo, segs, nodes, summary_skips):
    """The edges of the graph from the events: dicts a, b (node indexes), kind, name, src, points, oneway."""
    seg_by_id = {s["id"]: s for s in segs}
    edges = []
    for sid, info in sorted(topo["ext"].items()):
        seg = seg_by_id[sid]
        total = info["line"].length
        inner = sorted((e for e in topo["events"].get(sid, ())), key=lambda e: (e[0], e[1]))
        events = list(inner)
        if not any(e[0] <= SNAP_M for e in inner):
            events.append((0.0, info["coords"][0], "end"))
        if seg["kind"] == "lead_in" or not any(total - e[0] <= SNAP_M for e in inner):
            events.append((total, info["coords"][-1], "end"))
        events.sort(key=lambda e: (e[0], e[1]))
        for e0, e1 in zip(events, events[1:]):
            a, b = nodes.get(*e0[1]), nodes.get(*e1[1])
            if e1[0] - e0[0] < 1e-9:
                continue
            spans = [(e0, e1)]
            if a == b:
                # A closed way attached at one node (or none): a loop would be an edge from a node to itself, so it is split at
                # its middle into two edges between the node and a node there.
                if e1[0] - e0[0] < LOOP_MIN_M:
                    summary_skips["loop shorter than 2 m"] += 1
                    continue
                middle = (e0[0] + e1[0]) / 2
                point = info["line"].interpolate(middle)
                mid = (middle, (point.x, point.y), "middle")
                spans = [(e0, mid), (mid, e1)]
                summary_skips["closed way split at its middle"] += 1
            for f0, f1 in spans:
                a, b = nodes.get(*f0[1]), nodes.get(*f1[1])
                pts = _clip_polyline(info["coords"], f0[0], f1[0])
                pts[0], pts[-1] = nodes.xy[a], nodes.xy[b]
                edges.append(dict(a=a, b=b, kind=seg["kind"], name=seg["name"], src=seg["stand"] or seg["key"], points=pts,
                                  oneway=bool(seg["oneway"])))
    for ji, listed in sorted(topo["arcs_at"].items()):
        branches = topo["junctions"][ji][1]
        for ia, ib, pts, _, _ in listed:
            ba, bb = branches[ia], branches[ib]
            sa, sb = seg_by_id[ba["key"]], seg_by_id[bb["key"]]
            a, b = nodes.get(*pts[0]), nodes.get(*pts[-1])
            if a == b:
                continue
            # Driven toward the junction along one way and away along the other: a one-way line allows one direction only.
            forward = (not sa["oneway"] or ba["sign"] == -1) and (not sb["oneway"] or bb["sign"] == 1)
            backward = (not sb["oneway"] or bb["sign"] == -1) and (not sa["oneway"] or ba["sign"] == 1)
            if not (forward or backward):
                continue
            names = sorted({n for n in (sa["name"], sb["name"]) if n})
            edges.append(dict(a=a if forward else b, b=b if forward else a, kind="taxiway", name="/".join(names), src="arc",
                              points=list(pts) if forward else list(pts)[::-1], oneway=not (forward and backward)))
    return edges


# ----------------------------------------------------------------------------------------------- airfield assembly


def _components(count, edges):
    parent = list(range(count))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for a, b in edges:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[max(ra, rb)] = min(ra, rb)
    return [find(i) for i in range(count)]


def _airfield_id(config, aerodrome, segs):
    """(id, source, name): the configured id, else the ICAO code of the aerodrome feature, else a local id from the OSM id of
    the aerodrome (or of the lowest-numbered runway or taxi way: the same for every window that holds it)."""
    name = (aerodrome.tags.get("name") if aerodrome else None) or None
    if "id" in config:
        return config["id"], "airfield.id", name
    icao = (aerodrome.tags.get("icao") or "").strip().upper() if aerodrome else ""
    if re.fullmatch(r"[A-Z0-9]{4}", icao):
        return icao, "aerodrome icao tag", name
    if aerodrome is not None:
        kind = {"n": "node", "w": "way", "r": "relation"}.get(aerodrome.id[:1], "object")
        return f"local-{kind}-{_raw_key(aerodrome.id)}", "local id from the OSM id of the aerodrome (no icao tag)", name
    first = min(segs, key=lambda s: (s["kind"] != "runway", int(s["key"]) if s["key"].isdigit() else 0, s["key"]))
    return f"local-way-{first['key']}", "local id from the OSM id of its lowest way (no aerodrome mapped)", name


def _cluster(segs, reach=CLUSTER_M):
    """[[segment index]]: the segments chained within `reach` of one another, in a stable order."""
    if not segs:
        return []
    tree = STRtree([s["line"] for s in segs])
    parent = list(range(len(segs)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i, s in enumerate(segs):
        for j in tree.query(s["line"].buffer(reach)):
            if j != i and segs[j]["line"].distance(s["line"]) <= reach:
                ri, rj = find(i), find(int(j))
                if ri != rj:
                    parent[max(ri, rj)] = min(ri, rj)
    groups = defaultdict(list)
    for i in range(len(segs)):
        groups[find(i)].append(i)
    return sorted(groups.values(), key=lambda g: min(segs[i]["id"] for i in g))


def _contact_stands(features, stands):
    terminals = [f.geometry if f.geometry.geom_type != "Point" else f.geometry.buffer(15.0) for f in features if f.role == "terminal"]
    layer = Layer(None)
    bridges = _jet_bridges(layer, [f for f in features if f.role == "jet_bridge"], terminals)
    return {s.id for s in stands for _, _, cab in bridges if Point(s.xy).distance(cab) <= JET_REACH_M}


def _apron_of(point, aprons):
    inside = [(0.0, a) for a, g in aprons if g.contains(point)]
    if inside:
        return min(inside, key=lambda t: t[1])[1]
    near = min(((g.distance(point), a) for a, g in aprons), default=None)
    return near[1] if near and near[0] <= APRON_REACH_M else None


def airfield_network(features, holds=(), config=None):
    """([airfield record], summary) of the features. `holds` is [(id, (x, y), tags)] of the `aeroway=holding_position` nodes
    in metres. Each record (scene frame x east, z south, not yet rounded) is described in docs/SCENES.md. `summary` counts
    what was found and left out, per airfield and in all. The result depends on the features and not on their order."""
    config = validate_config(dict(config or {}))
    features = sorted(features, key=lambda f: f.id)
    skipped = Counter()
    segs, displaced = _segments(features, config, skipped)
    aprons = [(f.id + (f"-{n}" if f.geometry.geom_type == "MultiPolygon" else ""), g) for f in features if f.role == "apron"
              and f.geometry.geom_type in ("Polygon", "MultiPolygon") for n, g in enumerate(getattr(f.geometry, "geoms", [f.geometry]))]
    taxi = [(s["line"], s["width"]) for s in segs if s["kind"] in ("taxiway", "taxilane")]
    terminals = [f.geometry for f in features if f.role == "terminal"]
    stands, lost = derive_stands([f for f in features if f.role == "stand"], taxi, terminals, config,
                                 [g for _, g in aprons if g.geom_type in ("Polygon", "MultiPolygon")])
    contact = _contact_stands(features, stands)
    aerodromes = [f for f in features if f.role == "aerodrome"]
    summary = dict(version=VERSION, skipped=dict(sorted(skipped.items())), airfields=[], standsDropped=dict(lost))
    groups = [[segs[i] for i in group] for group in _cluster(segs)]
    # A stand belongs to the nearest airfield (a tie goes to the first).
    owner = {}
    for stand in stands:
        best = min(((min(s["line"].distance(Point(stand.xy)) for s in members), n) for n, members in enumerate(groups)), default=None)
        if best is not None and best[0] <= STAND_REACH_M:
            owner[stand.id] = best[1]
    out = []
    for n, members in enumerate(groups):
        mine = [s for s in stands if owner.get(s.id) == n]
        near_holds = [h for h in holds if min(s["line"].distance(Point(h[1])) for s in members) <= HOLD_RUNWAY_RANGE_M]
        record, info = _one_airfield(members, mine, near_holds, [d for d in displaced if any(
            d["line"].distance(s["line"]) < 50.0 for s in members if s["kind"] == "runway")], aerodromes, aprons, contact, config)
        if record:
            out.append(record)
            summary["airfields"].append(info)
    summary["airfields"].sort(key=lambda i: i["id"])
    out.sort(key=lambda r: r["id"])
    summary["standsUnowned"] = sum(1 for s in stands if s.id not in owner)
    return out, summary


def _without_tips(line):
    """The lead-in line without the tip of an out-and-back (a vertex where it turns back by more than TIP_TURN_DEG): the stand
    model draws a lead-in from the taxi line to the stop through the way as mapped, and a way that begins beyond the taxi line
    doubles back at its first vertex."""
    pts = list(line.coords)
    while len(pts) > 2:
        turns = [(_turn(pts[i - 1], pts[i], pts[i + 1]), i) for i in range(1, len(pts) - 1)]
        worst, at = max(turns)
        if worst < TIP_TURN_DEG:
            break
        del pts[at]
    return _clean(LineString(pts)) or line


def _lead_to_stop(line, xy):
    """The lead-in line ending exactly at the stand's stop point. A mapped lead-in may stop a metre short of the stand's own
    node or run a metre past it: in the first case the line runs on to the stop point, in the second it is cut at the stop
    point (a spur that doubles back would be a cusp). Further than LEAD_STOP_GAP_M from the line the stand is not joined
    to it: the line is left as it is."""
    line = _without_tips(line)
    point = Point(xy)
    if line.distance(point) > LEAD_STOP_GAP_M:
        return line
    s = line.project(point)
    coords = _clip_polyline(list(line.coords), 0.0, s) if s < line.length - 0.01 else list(line.coords)
    end = coords[-1]
    if math.hypot(end[0] - xy[0], end[1] - xy[1]) > 0.01:
        coords.append((float(xy[0]), float(xy[1])))
    return _clean(LineString(coords)) or line


def _one_airfield(members, stands, holds, displaced, aerodromes, aprons, contact, config):
    """(record, summary) of one cluster of segments in metres."""
    summary = {}
    runways = _runways(members, displaced, aerodromes, config)
    segs = list(members)
    # Stand lead-ins are segments of their own.
    lane_w = float(config.get("taxilane_width_m", TAXILANE_WIDTH_M))
    for stand in stands:
        line = _clean(stand.lead)
        if line is not None:
            line = _lead_to_stop(line, stand.xy)
            segs.append(dict(id=f"lead-{stand.id}", key=stand.id, kind="lead_in", name=stand.ref, width=stand.lead_width or lane_w, line=line,
                             tags={}, oneway=0, stand=stand.id, level=0))
    segs.sort(key=lambda s: s["id"])
    topo = _topology(segs, runways, config, summary)
    plan = _plan_holds(topo, runways, segs, holds, config, config.get("synthetic_holds", True), summary)
    nodes = _Nodes()
    skips = Counter()
    edges = _edges(topo, segs, nodes, skips)
    summary["edgesSkipped"] = dict(sorted(skips.items()))
    # The stand nodes exist even where a lead-in was degenerate.
    stand_node = {}
    for stand in stands:
        stand_node[stand.id] = nodes.get(*stand.xy)
    junction_node = {ji: nodes.get(*point) for ji, (point, _) in enumerate(topo["junctions"])}
    exits = _exits(topo, runways, segs, nodes, junction_node)
    # Relabel the nodes that have an edge, in order of position.
    used = sorted({e["a"] for e in edges} | {e["b"] for e in edges} | set(stand_node.values()) | {nodes.get(*h["pos"]) for h in plan}
                  | {x["node"] for x in exits}, key=lambda i: (round(nodes.xy[i][0], DIGITS), round(nodes.xy[i][1], DIGITS), i))
    relabel = {old: new for new, old in enumerate(used)}
    positions = [nodes.xy[i] for i in used]
    for e in edges:
        e["a"], e["b"] = relabel[e["a"]], relabel[e["b"]]
        if not e["oneway"] and e["a"] > e["b"]:
            e["a"], e["b"], e["points"] = e["b"], e["a"], e["points"][::-1]
    return _record(members, segs, runways, stands, plan, exits, edges, positions, relabel, nodes, stand_node, aerodromes, aprons, contact,
                   config, summary)


def _exits(topo, runways, segs, nodes, junction_node):
    """[dict(node (a raw node index), runway, end, ref, distance, kind, usable, angle, side)] of every taxiway or taxilane that
    leaves a runway, for each landing direction: from the node where the aircraft leaves the runway centre line (the tangent
    point of the paint's lead-off arc, else the junction), the distance along the runway from the landing threshold."""
    runway_by_id = {r["id"]: r for r in runways}
    seg_by_id = {s["id"]: s for s in segs}
    out = []
    for ji, (point, branches) in enumerate(topo["junctions"]):
        arcs = {(ia, ib): (pts, d) for ia, ib, pts, d, _ in topo["arcs_at"].get(ji, ())}
        for ri, rb in enumerate(branches):
            runway = runway_by_id.get(rb["key"])
            if runway is None:
                continue
            for ti, tb in enumerate(branches):
                tseg = seg_by_id[tb["key"]]
                if tseg["kind"] not in ("taxiway", "taxilane"):
                    continue
                end = 0 if rb["sign"] == -1 else 1          # the branch behind a rolling aircraft: sign -1 for landing at the way start
                travel = (-rb["d"][0], -rb["d"][1])
                key = (ri, ti) if (ri, ti) in arcs else (ti, ri) if (ti, ri) in arcs else None
                if key:
                    pts, deflection = arcs[key]
                    tangent_pt = pts[0] if key == (ri, ti) else pts[-1]
                    node = nodes.get(*tangent_pt)
                    theta, kind = deflection, ("rapid" if deflection < EXIT_ANGLE_DEG else "normal")
                else:
                    node = junction_node[ji]
                    theta, kind = _angle(_bearing(*travel), _bearing(*tb["d"])), "normal"
                p = nodes.xy[node]
                s = runway["line"].project(Point(p))
                shifts = runway["shifts"]
                distance = s - shifts[0] if end == 0 else (runway["length"] - shifts[1]) - s
                if distance < 0:
                    continue
                cross = travel[0] * tb["d"][1] - travel[1] * tb["d"][0]       # > 0: the taxiway leaves to the left
                out.append(dict(node=node, runway=runway["id"], end=end, ref=tseg["name"], distance=distance, kind=kind,
                                usable=theta <= EXIT_USABLE_MAX_DEG, angle=theta, side="L" if cross > 0 else "R"))
    return out


def _quantise(points, start):
    """The points of an edge shape on the 0.1 m grid anchored at the edge's first node `start` (the shipped resolution); points
    that fall on the previous one are dropped."""
    out = []
    last = (0, 0)
    for x, z in points:
        k = (round((x - start[0]) * 10), round((z - start[1]) * 10))
        if k == last or k == (0, 0):
            continue
        out.append((round(start[0] + k[0] / 10, 2) + 0.0, round(start[1] + k[1] / 10, 2) + 0.0))
        last = k
    return out


def edge_length(points):
    """The length of an edge shape as the contract defines it: the sum of the segment lengths (sqrt of the squares), rounded to
    0.01 m. The packed block does not hold it: both loaders recompute it with this rule."""
    return round(sum(math.sqrt((q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2) for p, q in zip(points, points[1:])), DIGITS)


def _row_points(rounded, row):
    flat = row[6]
    return [tuple(rounded[row[0]])] + [(flat[i], flat[i + 1]) for i in range(0, len(flat), 2)] + [tuple(rounded[row[1]])]


def _same_path(p, q, tolerance=DUPLICATE_M):
    a, b = LineString(p), LineString(q)
    return all(b.distance(Point(v)) <= tolerance for v in p) and all(a.distance(Point(v)) <= tolerance for v in q)


def _dedupe_rows(rows, rounded, skipped):
    """The edge rows without an edge that repeats the path of another between the same two nodes (two ways drawn over one
    another). The first by name (named first), kind and source stays and takes over a name it lacks; it is one-way only if
    all of them are one-way the same way. Counted in `skipped`."""
    groups = defaultdict(list)
    for r in rows:
        groups[(min(r[0], r[1]), max(r[0], r[1]))].append(r)
    out = []
    for key in sorted(groups):
        kept = []
        for r in sorted(groups[key], key=lambda r: (r[3] == "", KINDS.index(r[2]), r[3], r[7], r[6])):
            pts = _row_points(rounded, r)
            twin = None
            for k in kept:
                same_dir = k[0] == r[0]
                other = pts if same_dir else pts[::-1]
                if (k[2] == r[2] or {k[2], r[2]} <= {"taxiway", "taxilane"}) and _same_path(_row_points(rounded, k), other):
                    twin = (k, same_dir)
                    break
            if twin is None:
                kept.append(list(r))
                continue
            k, same_dir = twin
            if not k[3] and r[3]:
                k[3] = r[3]
            if k[5] and not (r[5] and same_dir):
                k[5] = 0
            skipped["duplicate edge (same path as another)"] = skipped.get("duplicate edge (same path as another)", 0) + 1
        out.extend(kept)
    return out


def _record(members, segs, runways, stands, plan, exits, edges, positions, relabel, nodes, stand_node, aerodromes, aprons, contact, config, summary):
    """The airfield record in the scene frame, and its summary."""
    flip = lambda p: (p[0], -p[1])                                                    # noqa: E731  x east, y north -> x east, z south
    rounded = [(round(flip(p)[0], DIGITS) + 0.0, round(flip(p)[1], DIGITS) + 0.0) for p in positions]
    aerodrome = None
    if aerodromes:
        near = min(((min(s["line"].distance(g.geometry) for s in members), g.id) for g in aerodromes), key=lambda t: (t[0], t[1]))
        if near[0] <= AERODROME_REACH_M:
            aerodrome = next(g for g in aerodromes if g.id == near[1])
    ident, id_source, name = _airfield_id(config, aerodrome, members)
    rows, cusps = [], 0
    for e in edges:
        pts = _simplify(e["points"])
        a, b = rounded[e["a"]], rounded[e["b"]]
        inner = _quantise([(p[0], -p[1]) for p in pts[1:-1]], a)
        full = [a] + inner + [b]
        cusps += shape_cusps(full)
        flat = [v for p in inner for v in p]
        rows.append([e["a"], e["b"], e["kind"], e["name"], edge_length(full), 1 if e["oneway"] else 0, flat, e["src"]])
    summary["cusps"] = cusps
    rows = _dedupe_rows(rows, rounded, summary.setdefault("edgesSkipped", {}))
    rows.sort(key=lambda r: (r[0], r[1], r[2], r[3], r[4], r[7], r[6]))
    # Runways.
    out_runways = []
    for r in runways:
        ends = []
        for end in r["ends"]:
            ends.append(dict(designator=end["designator"], threshold=[round(end["threshold"][0], DIGITS) + 0.0, round(-end["threshold"][1], DIGITS) + 0.0],
                             heading_deg=round(end["heading"], 1), displaced_m=end["displaced"],
                             elevation_m=None if end["elevation"] is None else round(end["elevation"], 1),
                             end=[round(end["end"][0], DIGITS) + 0.0, round(-end["end"][1], DIGITS) + 0.0],
                             designator_status=end["designator_status"]))
        out_runways.append(dict(id=r["id"], ref=r["ref"], width_m=round(r["width"], 1), length_m=round(r["length"], 1), ends=ends))
    # Stands.
    out_stands = []
    for stand in sorted(stands, key=lambda s: s.id):
        apron = _apron_of(Point(stand.xy), aprons)
        node = relabel[stand_node[stand.id]]
        lead = next((i for i, r in enumerate(rows) if r[2] == "lead_in" and r[7] == stand.id and node in (r[0], r[1])), None)
        out_stands.append(dict(id=stand.id, ref=stand.ref, stop=[round(stand.xy[0], DIGITS) + 0.0, round(-stand.xy[1], DIGITS) + 0.0],
                               heading_deg=round(stand.bearing, 1), size_class=stand.cls, bridge=stand.id in contact, apron=apron,
                               status="Observed" if stand.source in ("way", "node") else "Derived", node=node, lead=lead,
                               connected=False, heading_status=stand.heading_status, size_status=stand.size_status,
                               lead_status=stand.lead_status))
    # Holds and exits.
    out_holds = []
    by_id = {r["id"]: r for r in runways}
    for h in plan:
        runway = by_id[h["runway"]]
        s = runway["line"].project(Point(h["pos"]))
        end = 0 if s < runway["length"] / 2 else 1
        distance = s - runway["shifts"][0] if end == 0 else (runway["length"] - runway["shifts"][1]) - s
        seg = next(x for x in segs if x["id"] == h["seg"])
        out_holds.append(dict(id=h["id"], node=relabel[nodes.get(*h["pos"])], runway=runway["id"], end=runway["ends"][end]["designator"],
                              ref=seg["name"], distance_m=round(distance, 1), status=h["status"],
                              full_length=distance <= FULL_LENGTH_HOLD_M))
    out_holds.sort(key=lambda h: h["id"])
    out_exits = []
    for x in exits:
        runway = by_id[x["runway"]]
        designator = runway["ends"][x["end"]]["designator"]
        out_exits.append(dict(id=f"x-{runway['id']}-{designator}-{x['ref'] or '_'}-{round(x['distance'])}{x['side']}", node=relabel[x["node"]],
                              runway=runway["id"], end=designator, ref=x["ref"], distance_m=round(x["distance"], 1), kind=x["kind"],
                              usable=bool(x["usable"]), angle_deg=round(x["angle"], 1), reach=0, clear=0))
    out_exits.sort(key=lambda x: (x["runway"], x["end"], x["distance_m"], x["id"]))
    block = dict(id=ident, name=name, id_source=id_source, runways=out_runways, stands=out_stands,
                 nodes=[list(p) for p in rounded], edges=rows, holds=out_holds, exits=out_exits)
    if name is None:
        block.pop("name")
    summary.update(id=ident, idSource=id_source, **finalize(block))
    # Say how far a stand's lead-in starts from the nearest taxi line when it does not meet one.
    leads = {s["stand"]: s["line"] for s in segs if s["kind"] == "lead_in"}
    others = [s["line"] for s in segs if s["kind"] != "lead_in"]
    for row in summary["stands"]["unreachable"]:
        line = leads.get(row["id"])
        if line is not None and others and row["reason"].startswith("its lead-in line meets no taxi line"):
            gap = min(Point(line.coords[0]).distance(o) for o in others)
            row["reason"] += f": it starts {gap:.0f} m from the nearest taxi line"
        elif line is None:
            row["reason"] = "the stand has no usable lead-in line"
    summary["holds"] = dict(summary.get("holds", {}), listed=len(out_holds))
    return block, summary


# ------------------------------------------------------------------------------------------- summary of one record


def finalize(rec):
    """Sets, on an airfield record (expanded, see `unpack_airfield`), what only routing can tell, and returns the counts of the
    build summary.

    - `connected` of each stand: an aircraft landing on a runway can taxi to it under the router's rules (the turn limit
      included), found by routing from every runway node (so the flag and `Network.route` cannot disagree).
    - `heading_ok` of each stand: it arrives along its own lead-in with the nose within STAND_HEADING_TOLERANCE_DEG of its
      `heading_deg`. A stand that fails is listed in the summary (`headingMismatch`), not hidden.
    - `reach` and `clear` of each exit: how many connected stands a taxi route from the exit reaches without driving on a
      runway, and how many of those also without crossing a runway; `usable` of each exit: the turn off the runway is no
      turn-back and (where the airfield has stands) the exit's `clear` count, else its `reach` count, is at least
      EXIT_REACH_SHARE of the connected stands: an exit that points away from the apron, or lies across the runway from it,
      is listed but not usable. If no exit of a runway end qualifies, the exits keep their geometric `usable` (at a small
      field the taxi back along the runway is real) and the summary says so (`exitsBacktrackOnly`).

    Used for one window and again for a join."""
    nodes, edges = rec["nodes"], rec["edges"]
    comp = _components(len(nodes), [(r[0], r[1]) for r in edges])
    with_runway = {comp[n] for r in edges if r[2] == "runway" for n in (r[0], r[1])}
    sizes = Counter(comp)
    net = Network(rec)
    runway_nodes = sorted({n for r in edges if r[2] == "runway" for n in (r[0], r[1])})
    best, flags, _, _ = net.settle(runway_nodes)
    unreachable, mismatch = [], []
    for stand in rec["stands"]:
        arrived = net.arrival(best, flags, stand["node"])
        stand["connected"] = arrived is not None or stand["node"] in runway_nodes
        stand["heading_ok"] = True
        if not stand["connected"]:
            size = sizes[comp[stand["node"]]]
            if comp[stand["node"]] in with_runway:
                reason = "every approach from the runways turns more than the limit of the router"
            else:
                reason = ("its lead-in line meets no taxi line" if size <= 2 else f"it is joined to a taxi network of {size} nodes that has no runway")
            unreachable.append(dict(id=stand["id"], ref=stand["ref"], reason=reason))
            continue
        heading = net.arrival_heading(stand)
        if heading is not None:
            delta = _angle(heading, stand["heading_deg"])
            if delta > STAND_HEADING_TOLERANCE_DEG:
                stand["heading_ok"] = False
                mismatch.append(dict(id=stand["id"], ref=stand["ref"], arrives=round(heading), heading=stand["heading_deg"], delta=round(delta)))
    # Exits.
    connected_nodes = [s["node"] for s in rec["stands"] if s["connected"]]
    for x in rec["exits"]:
        x["reach"] = x["clear"] = 0
        if not connected_nodes:
            continue
        b, f, _, _ = net.settle([x["node"]])
        for n in connected_nodes:
            got = net.arrival(b, f, n)
            if got is not None and not got[1] & _BACKTRACK:
                x["reach"] += 1
                if not got[1] & _CROSSES:
                    x["clear"] += 1
    exits, backtrack_only = {}, []
    need = max(1, math.ceil(EXIT_REACH_SHARE * len(connected_nodes)))
    for r in rec["runways"]:
        for e in r["ends"]:
            mine = [x for x in rec["exits"] if x["runway"] == r["id"] and x["end"] == e["designator"]]
            geometric = [x for x in mine if x["angle_deg"] <= EXIT_USABLE_MAX_DEG]
            # Three tiers, the first that has an exit: it reaches the apron without using a runway and without crossing one; it
            # reaches the apron without using a runway; the turn off the runway is no turn-back.
            chosen = geometric
            if connected_nodes:
                for key in ("clear", "reach"):
                    tier = [x for x in geometric if x[key] >= need]
                    if tier:
                        chosen = tier
                        break
                else:
                    if geometric:
                        backtrack_only.append(f"{r['id']} {e['designator']}")
            for x in mine:
                x["usable"] = x in chosen
            exits[f"{r['id']} {e['designator']}"] = dict(listed=len(mine), usable=sum(1 for x in mine if x["usable"]),
                                                          rapid=sum(1 for x in mine if x["usable"] and x["kind"] == "rapid"),
                                                          clear=sum(1 for x in mine if x["usable"] and x["clear"] >= need))
    degree = Counter()
    for r in edges:
        degree[r[0]] += 1
        degree[r[1]] += 1
    stand_nodes = {s["node"] for s in rec["stands"]}
    runway_ends = [e["end"] for r in rec["runways"] for e in r["ends"]]
    dead = [[round(nodes[n][0], 1), round(nodes[n][1], 1)] for n, count in sorted(degree.items())
            if count == 1 and n not in stand_nodes and not any(math.hypot(nodes[n][0] - ex, nodes[n][1] - ez) < 1.0 for ex, ez in runway_ends)]
    return dict(nodes=len(nodes), edges=len(edges), lengthM=round(sum(r[4] for r in edges), 1),
                byKind={k: sum(1 for r in edges if r[2] == k) for k in KINDS if any(r[2] == k for r in edges)},
                components=dict(count=len(sizes), withRunway=len(with_runway), sizes=sorted(sizes.values(), reverse=True)[:12]),
                stands=dict(count=len(rec["stands"]), connected=sum(1 for s in rec["stands"] if s["connected"]), unreachable=unreachable),
                headingMismatch=dict(count=len(mismatch), stands=mismatch[:DEAD_END_SAMPLE]),
                exits=exits, exitsBacktrackOnly=backtrack_only, deadEnds=dict(count=len(dead), sample=dead[:DEAD_END_SAMPLE]))


# ------------------------------------------------------------------------------------------------------ the layer


def network_layer(context, document, to_metric, origin):
    """The `airfield_network` scene block of an area, or None without an `airfield` block (or with `network` false, or with no
    taxi way): {version, origin, airfields, summary}. `origin` is the [lon, lat] of the scene frame the coordinates are in.
    A window keeps the source way of each edge (`srcs`) so that the join of overlapping windows can merge the halves of a way
    that the window's edge cut; the joined block drops them."""
    from .airfield import holding_positions
    from .airfield_features import from_extract

    config = context.config.get("airfield")
    if not config or not network_enabled(config):
        return None
    validate_config(config)
    nodes = document[0]
    features = from_extract(context, *document, to_metric)
    holds = [(f"n{key}", to_metric(*nodes[key]), tags) for key, tags in sorted(holding_positions(context).items()) if key in nodes]
    airfields, summary = airfield_network(features, holds, config)
    if not airfields:
        return None
    return dict(version=VERSION, origin=list(origin), airfields=[pack_airfield(r, with_src=True) for r in airfields], summary=summary)


def network_layer_for_windows(contexts, origin):
    """Compile the cached OSM windows of one airport together in the target [lon, lat] frame.

    Read the same features and mapped holds as the area stage. Prefer complete geometries over truncated ones
    for the same source feature, then run stand grouping, hold placement and graph construction once. The result
    is already in its final frame and does not need source-edge IDs for a subsequent join.
    """
    from .airfield import holding_positions
    from .airfield_features import from_extract
    from .geography_osm import area_document
    from .geo import NorthFrame

    frame = NorthFrame(*origin)

    def project(lon, lat):
        return frame.to((lon, lat))

    def rank(feature):
        return ("x-partial" not in feature.tags, feature.geometry.area, feature.geometry.length,
                len(feature.tags), sorted(feature.tags.items()), feature.geometry.wkb)

    config = None
    features, holds = {}, {}
    for context in contexts:
        options = context.config.get("airfield")
        if not options or not network_enabled(options):
            continue
        options = {k: v for k, v in options.items() if k != "note"}
        if config is not None and options != config:
            raise ValueError("Airfield network windows must use the same airfield settings")
        config = validate_config(options)
        document = area_document(context)
        nodes = document[0]
        for feature in from_extract(context, *document, project):
            prior = features.get(feature.id)
            if prior is None or rank(feature) > rank(prior):
                features[feature.id] = feature
        for key, tags in holding_positions(context).items():
            if key not in nodes:
                continue
            point = project(*nodes[key])
            prior = holds.get(key)
            if prior is None or (len(tags), sorted(tags.items()), point) > (len(prior[2]), sorted(prior[2].items()), prior[1]):
                holds[key] = (f"n{key}", point, tags)

    airfields, summary = airfield_network(features.values(), holds.values(), config)
    if not airfields:
        return None
    if len(airfields) != 1:
        raise ValueError("Airfield network windows must describe one airfield")
    return dict(version=VERSION, origin=list(origin), airfields=[pack_airfield(airfields[0])], summary=summary)


# ------------------------------------------------------------------------------------------------- the shipped encoding
# The block as the scene file holds it is packed: `pack_airfield` and `unpack_airfield` are exact inverses (positions are
# multiples of 0.01 m, edge shapes of 0.1 m from the edge's first node). game/src/airfield-network.js unpacks the same way.

ENCODING = "p1"
STAND_COLUMNS = ("id", "ref", "x", "z", "heading_deg", "size_class", "bridge", "apron", "status", "node", "lead", "connected", "heading_ok",
                 "heading_status", "size_status", "lead_status")
HOLD_COLUMNS = ("id", "node", "runway", "end", "ref", "distance_m", "status", "full_length")
EXIT_COLUMNS = ("id", "node", "runway", "end", "ref", "distance_m", "kind", "usable", "angle_deg", "reach", "clear")


def is_packed(airfield):
    return isinstance(airfield, dict) and airfield.get("enc") == ENCODING


def pack_airfield(rec, with_src=False):
    """The shipped form of an expanded airfield record. `with_src` keeps the source way of each edge (`srcs`, `edge_src`) that
    the join of overlapping windows needs; the joined block has none."""
    nodes = rec["nodes"]
    flat, px, pz = [], 0, 0
    for x, z in nodes:
        cx, cz = round(x * 100), round(z * 100)
        flat += [cx - px, cz - pz]
        px, pz = cx, cz
    names = sorted({e[3] for e in rec["edges"]})
    nidx = {n: i for i, n in enumerate(names)}
    edges = []
    for e in rec["edges"]:
        row = [e[0], e[1], KINDS.index(e[2]), nidx[e[3]], int(e[5])]
        a = nodes[e[0]]
        px = pz = 0
        for i in range(0, len(e[6]), 2):
            kx, kz = round((e[6][i] - a[0]) * 10), round((e[6][i + 1] - a[1]) * 10)
            row += [kx - px, kz - pz]
            px, pz = kx, kz
        edges.append(row)
    aprons = sorted({s["apron"] for s in rec["stands"] if s["apron"]})
    aidx = {a: i for i, a in enumerate(aprons)}
    stands = [[s["id"], s["ref"], s["stop"][0], s["stop"][1], s["heading_deg"], s["size_class"], int(s["bridge"]), aidx.get(s["apron"], -1),
               STATUSES.index(s["status"]), s["node"], -1 if s.get("lead") is None else s["lead"], int(s["connected"]), int(s.get("heading_ok", True)),
               STATUSES.index(s["heading_status"]), STATUSES.index(s["size_status"]), STATUSES.index(s["lead_status"])] for s in rec["stands"]]
    holds = [[h["id"], h["node"], h["runway"], h["end"], h["ref"], h["distance_m"], STATUSES.index(h["status"]), int(h["full_length"])] for h in rec["holds"]]
    exits = [[x["id"], x["node"], x["runway"], x["end"], x["ref"], x["distance_m"], x["kind"], int(x["usable"]), x["angle_deg"], x["reach"], x["clear"]]
             for x in rec["exits"]]
    out = dict(enc=ENCODING, id=rec["id"], id_source=rec["id_source"])
    if rec.get("name"):
        out["name"] = rec["name"]
    out.update(runways=rec["runways"], aprons=aprons, names=names, nodes=flat, edges=edges,
               stands=dict(cols=list(STAND_COLUMNS), rows=stands), holds=dict(cols=list(HOLD_COLUMNS), rows=holds),
               exits=dict(cols=list(EXIT_COLUMNS), rows=exits))
    if with_src:
        srcs = sorted({e[7] for e in rec["edges"]})
        sidx = {v: i for i, v in enumerate(srcs)}
        out.update(srcs=srcs, edge_src=[sidx[e[7]] for e in rec["edges"]])
    return out


def _table(packed, key, where):
    table = packed.get(key)
    if not (isinstance(table, dict) and isinstance(table.get("cols"), list) and isinstance(table.get("rows"), list)):
        raise ValueError(f"{where}: {key} must be {{cols, rows}}")
    cols = table["cols"]
    for n, row in enumerate(table["rows"]):
        if not isinstance(row, list) or len(row) < len(cols):
            raise ValueError(f"{where}: {key} row {n} has {len(row) if isinstance(row, list) else 'no'} values for {len(cols)} columns")
    return cols, table["rows"]


def unpack_airfield(packed):
    """The expanded record of a packed airfield: nodes [[x, z]], edges [a, b, kind, name, length_m, oneway, flat inner shape, src]
    (length recomputed from the shape, 0.01 m), stands, holds and exits as dicts. Raises ValueError (naming the airfield and the
    row) on a block that is not well formed."""
    name = packed.get("id") if isinstance(packed, dict) else None
    where = f"airfield_network {name!r}"
    if not is_packed(packed):
        raise ValueError(f"{where}: not a packed airfield (enc {ENCODING!r} expected)")
    for key in ("runways", "names", "nodes", "edges"):
        if not isinstance(packed.get(key), list):
            raise ValueError(f"{where}: {key} must be a list")
    flat = packed["nodes"]
    if len(flat) % 2 or not all(isinstance(v, int) and not isinstance(v, bool) for v in flat):
        raise ValueError(f"{where}: nodes must be a flat list of integer centimetre deltas, two per node")
    nodes, px, pz = [], 0, 0
    for i in range(0, len(flat), 2):
        px, pz = px + flat[i], pz + flat[i + 1]
        nodes.append([px / 100, pz / 100])
    names, srcs, edge_src = packed["names"], packed.get("srcs"), packed.get("edge_src")
    if srcs is not None and (not isinstance(edge_src, list) or len(edge_src) != len(packed["edges"])):
        raise ValueError(f"{where}: edge_src must have one entry per edge")
    edges = []
    for n, row in enumerate(packed["edges"]):
        if not isinstance(row, list) or len(row) < 5 or (len(row) - 5) % 2 or not all(isinstance(v, int) and not isinstance(v, bool) for v in row):
            raise ValueError(f"{where}: edge {n} is not [a, b, kind, name, oneway, dx, dz, ...] of integers")
        a, b, kind, nm, oneway = row[:5]
        if not (0 <= a < len(nodes) and 0 <= b < len(nodes)) or a == b:
            raise ValueError(f"{where}: edge {n} joins nodes {a} and {b} of {len(nodes)}")
        if not 0 <= kind < len(KINDS) or not 0 <= nm < len(names) or oneway not in (0, 1):
            raise ValueError(f"{where}: edge {n} has kind {kind}, name {nm} or oneway {oneway} out of range")
        inner, kx, kz = [], 0, 0
        for i in range(5, len(row), 2):
            kx, kz = kx + row[i], kz + row[i + 1]
            inner += [round(nodes[a][0] + kx / 10, 2) + 0.0, round(nodes[a][1] + kz / 10, 2) + 0.0]
        pts = [tuple(nodes[a])] + [(inner[i], inner[i + 1]) for i in range(0, len(inner), 2)] + [tuple(nodes[b])]
        length = round(sum(math.sqrt((q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2) for p, q in zip(pts, pts[1:])), DIGITS)
        src = ""
        if srcs is not None:
            if not 0 <= edge_src[n] < len(srcs):
                raise ValueError(f"{where}: edge {n} has source {edge_src[n]} of {len(srcs)}")
            src = srcs[edge_src[n]]
        edges.append([a, b, KINDS[kind], names[nm], length, oneway, inner, src])
    aprons = packed.get("aprons", [])
    stands = []
    cols, rows = _table(packed, "stands", where)
    for n, row in enumerate(rows):
        d = dict(zip(cols, row))
        for need in ("id", "ref", "x", "z", "heading_deg", "size_class", "node"):
            if need not in d:
                raise ValueError(f"{where}: stands lack the column {need!r}")
        try:
            apron = aprons[d["apron"]] if d.get("apron", -1) >= 0 else None
            stands.append(dict(id=d["id"], ref=d["ref"], stop=[d["x"], d["z"]], heading_deg=d["heading_deg"], size_class=d["size_class"],
                               bridge=bool(d.get("bridge", 0)), apron=apron, status=STATUSES[d.get("status", 3)], node=d["node"],
                               lead=None if d.get("lead", -1) < 0 else d["lead"], connected=bool(d.get("connected", 0)),
                               heading_ok=bool(d.get("heading_ok", 1)), heading_status=STATUSES[d.get("heading_status", 3)],
                               size_status=STATUSES[d.get("size_status", 3)], lead_status=STATUSES[d.get("lead_status", 3)]))
        except (IndexError, TypeError) as err:
            raise ValueError(f"{where}: stand row {n} ({d.get('id')!r}) is malformed: {err}") from None
    holds = []
    cols, rows = _table(packed, "holds", where)
    for n, row in enumerate(rows):
        d = dict(zip(cols, row))
        try:
            holds.append(dict(id=d["id"], node=d["node"], runway=d["runway"], end=d["end"], ref=d["ref"], distance_m=d["distance_m"],
                              status=STATUSES[d["status"]], full_length=bool(d.get("full_length", 0))))
        except (IndexError, KeyError, TypeError) as err:
            raise ValueError(f"{where}: hold row {n} ({d.get('id')!r}) is malformed: {err!r}") from None
    exits = []
    cols, rows = _table(packed, "exits", where)
    for n, row in enumerate(rows):
        d = dict(zip(cols, row))
        try:
            exits.append(dict(id=d["id"], node=d["node"], runway=d["runway"], end=d["end"], ref=d["ref"], distance_m=d["distance_m"],
                              kind=d["kind"], usable=bool(d["usable"]), angle_deg=d["angle_deg"], reach=d.get("reach", 0), clear=d.get("clear", 0)))
        except (KeyError, TypeError) as err:
            raise ValueError(f"{where}: exit row {n} ({d.get('id')!r}) is malformed: {err!r}") from None
    rec = dict(id=packed["id"], id_source=packed.get("id_source"), runways=packed["runways"], stands=stands, nodes=nodes, edges=edges,
               holds=holds, exits=exits)
    if packed.get("name"):
        rec["name"] = packed["name"]
    return rec


def validate_block(block):
    """Raises ValueError naming the airfield, the row and what is wrong with the first problem of an `airfield_network` block
    (the shipped, packed form; see docs/SCENES.md)."""
    def finite(*values):
        return all(isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) for v in values)

    if not isinstance(block, dict) or block.get("version") != VERSION:
        raise ValueError(f"airfield_network: expected version {VERSION}")
    origin = block.get("origin")
    if not (isinstance(origin, list) and len(origin) == 2 and finite(*origin)):
        raise ValueError("airfield_network: origin must be [lon, lat]")
    if not isinstance(block.get("airfields"), list):
        raise ValueError("airfield_network: airfields must be a list")
    seen = set()
    for packed in block["airfields"]:
        ident = packed.get("id") if isinstance(packed, dict) else None
        if not isinstance(ident, str) or not ident or ident in seen:
            raise ValueError(f"airfield_network: missing or duplicate airfield id {ident!r}")
        seen.add(ident)
        name = f"airfield_network {ident}"
        field = unpack_airfield(packed)
        count = len(field["nodes"])
        for n, node in enumerate(field["nodes"]):
            if not finite(*node):
                raise ValueError(f"{name}: node {n} is not finite")
        if len({tuple(n) for n in field["nodes"]}) != count:
            raise ValueError(f"{name}: two nodes sit at the same position")
        ends = {}
        ids = set()
        for r in field["runways"]:
            if not isinstance(r, dict) or r.get("id") in ids or not isinstance(r.get("ends"), list) or len(r["ends"]) != 2 or not finite(r.get("width_m"), r.get("length_m")):
                raise ValueError(f"{name}: malformed or duplicate runway {r.get('id') if isinstance(r, dict) else r!r}")
            ids.add(r["id"])
            for end in r["ends"]:
                if not (isinstance(end.get("designator"), str) and isinstance(end.get("threshold"), list) and len(end["threshold"]) == 2
                        and finite(*end["threshold"], end.get("heading_deg"), end.get("displaced_m"))):
                    raise ValueError(f"{name}: malformed end of runway {r['id']}")
                if end.get("elevation_m") is not None and not finite(end["elevation_m"]):
                    raise ValueError(f"{name}: runway {r['id']} end {end['designator']} has elevation_m {end['elevation_m']!r}: a number or null")
            ends[r["id"]] = {e["designator"] for e in r["ends"]}
        ids = set()
        for s in field["stands"]:
            if s["id"] in ids:
                raise ValueError(f"{name}: duplicate stand {s['id']!r}")
            ids.add(s["id"])
            if not 0 <= s["node"] < count:
                raise ValueError(f"{name}: stand {s['id']!r} has node {s['node']} of {count}")
            if not finite(*s["stop"], s["heading_deg"]) or not 0.0 <= s["heading_deg"] < 360.0:
                raise ValueError(f"{name}: stand {s['id']!r} has a bad stop point or heading")
            if s["size_class"] not in tuple("ABCDEF"):
                raise ValueError(f"{name}: stand {s['id']!r} has size class {s['size_class']!r}")
            if s["lead"] is not None and not (0 <= s["lead"] < len(field["edges"])
                                              and s["node"] in (field["edges"][s["lead"]][0], field["edges"][s["lead"]][1])):
                raise ValueError(f"{name}: stand {s['id']!r} names lead-in edge {s['lead']}, which does not end at its node")
        for key, rows in (("hold", field["holds"]), ("exit", field["exits"])):
            ids = set()
            for h in rows:
                if h["id"] in ids:
                    raise ValueError(f"{name}: duplicate {key} {h['id']!r}")
                ids.add(h["id"])
                if not 0 <= h["node"] < count:
                    raise ValueError(f"{name}: {key} {h['id']!r} has node {h['node']} of {count}")
                if h["runway"] not in ends or h["end"] not in ends[h["runway"]]:
                    raise ValueError(f"{name}: {key} {h['id']!r} names runway {h['runway']!r} end {h['end']!r}, which does not exist")
                if not finite(h["distance_m"]):
                    raise ValueError(f"{name}: {key} {h['id']!r} has distance_m {h['distance_m']!r}")
                if key == "exit":
                    if h["kind"] not in ("rapid", "normal"):
                        raise ValueError(f"{name}: exit {h['id']!r} has kind {h['kind']!r}")
                    if not finite(h["angle_deg"]):
                        raise ValueError(f"{name}: exit {h['id']!r} has angle_deg {h['angle_deg']!r}: a number")


def block_bytes(block):
    """(bytes, gzip bytes) of the block as the scene writes it (compact JSON, keys in order)."""
    import gzip

    raw = json.dumps(block, separators=(",", ":"), ensure_ascii=False).encode()
    return len(raw), len(gzip.compress(raw, 9, mtime=0))


# ------------------------------------------------------------------------------------------------------- the join


def _frame_xy(origin):
    kx = 111320.0 * math.cos(origin[1] * math.pi / 180)
    return kx


def _reproject(x, z, source, target):
    """A scene-frame point of the frame with origin `source` in the frame with origin `target` (equirectangular, the game's)."""
    if list(source) == list(target):
        return x, z
    lon = source[0] + x / _frame_xy(source)
    lat = source[1] - z / METRES_PER_DEGREE_LAT
    return (lon - target[0]) * _frame_xy(target), (target[1] - lat) * METRES_PER_DEGREE_LAT


def _r(v):
    return round(v, DIGITS) + 0.0


def _shape_points(record, edge):
    a, b = record["nodes"][edge[0]], record["nodes"][edge[1]]
    flat = edge[6]
    return [tuple(a)] + [(flat[i], flat[i + 1]) for i in range(0, len(flat), 2)] + [tuple(b)]


def _length(points):
    return sum(math.hypot(q[0] - p[0], q[1] - p[1]) for p, q in zip(points, points[1:]))


def _along(points, point):
    """(distance of `point` from the polyline, arc length of its nearest point on it)."""
    best, run = (math.inf, 0.0), 0.0
    for p, q in zip(points, points[1:]):
        dx, dy = q[0] - p[0], q[1] - p[1]
        seg = math.hypot(dx, dy)
        t = 0.0 if seg == 0 else max(0.0, min(1.0, ((point[0] - p[0]) * dx + (point[1] - p[1]) * dy) / (seg * seg)))
        d = math.hypot(point[0] - (p[0] + t * dx), point[1] - (p[1] + t * dy))
        if d < best[0]:
            best = (d, run + t * seg)
        run += seg
    return best


def _union_airfields(items):
    """Groups of airfield records that are one airfield: the same id, or a runway or a stand in common."""
    parent = list(range(len(items)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    seen = {}
    for i, (_, rec) in enumerate(items):
        for key in [("id", rec["id"])] + [("runway", r["id"]) for r in rec["runways"]] + [("stand", s["id"]) for s in rec["stands"]]:
            if key in seen:
                ra, rb = find(i), find(seen[key])
                if ra != rb:
                    parent[max(ra, rb)] = min(ra, rb)
            else:
                seen[key] = i
    groups = defaultdict(list)
    for i in range(len(items)):
        groups[find(i)].append(i)
    return [sorted(g) for g in sorted(groups.values())]


def _preferred_id(ids):
    real = sorted(i for i in ids if not i.startswith("local-"))
    return real[0] if real else sorted(ids)[0]


def _canonical(value):
    import json
    return json.dumps(value, sort_keys=True, separators=(",", ":"))


def join_airfields(records):
    """One airfield record from the records [(origin, record)] of windows that overlap, all re-expressed in the frame of the first
    origin given as `records[0][0]`. Nodes closer than MERGE_M across windows are one node; an edge that passes a node of
    another window is split there; edges, stands, runways, holds and exits are merged by their ids (and by position), so a join
    of windows that each hold what they should is the build of their union. The stand flags and the counts are recomputed."""
    target = records[0][0]
    moved = []
    for origin, rec in records:
        moved.append(_moved(rec, origin, target))
    # Nodes: positions pooled, merged within MERGE_M across windows.
    pool = []                                         # (x, z, window, index)
    for w, rec in enumerate(moved):
        for i, (x, z) in enumerate(rec["nodes"]):
            pool.append((x, z, w, i))
    pool.sort(key=lambda p: (p[0], p[1], p[2], p[3]))
    parent = list(range(len(pool)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    grid = defaultdict(list)
    for k, (x, z, w, i) in enumerate(pool):
        cx, cz = math.floor(x / 4.0), math.floor(z / 4.0)
        for gx in (-1, 0, 1):
            for gz in (-1, 0, 1):
                for j in grid.get((cx + gx, cz + gz), ()):
                    if pool[j][2] != w and math.hypot(pool[j][0] - x, pool[j][1] - z) <= MERGE_M:
                        ra, rb = find(k), find(j)
                        if ra != rb:
                            parent[max(ra, rb)] = min(ra, rb)
        grid[(cx, cz)].append(k)
    canonical = {}
    for k in range(len(pool)):
        canonical.setdefault(find(k), k)
    where = {}                                         # (window, index) -> position of its merged node
    for k, (x, z, w, i) in enumerate(pool):
        px, pz = pool[canonical[find(k)]][:2]
        where[(w, i)] = (px, pz)
    # Edges as polylines between merged positions.
    pieces = []
    for w, rec in enumerate(moved):
        for edge in rec["edges"]:
            pts = _shape_points(rec, edge)
            pts[0], pts[-1] = where[(w, edge[0])], where[(w, edge[1])]
            piece = dict(kind=edge[2], name=edge[3], oneway=edge[5], src=edge[7], points=pts)
            if pts[0] != pts[-1]:
                pieces.append(piece)
            elif _length(pts) >= LOOP_MIN_M:
                # A seam can coalesce the ends of a short curved edge. Keep a real loop split into two edges.
                x, z = pts[0]
                middle = max(range(1, len(pts) - 1), key=lambda k: math.hypot(pts[k][0] - x, pts[k][1] - z))
                pieces.extend((dict(piece, points=pts[:middle + 1]), dict(piece, points=pts[middle:])))
    # Split an edge where another window has a node on it.
    node_positions = sorted(set(where.values()))
    cells = defaultdict(list)
    for p in node_positions:
        cells[(math.floor(p[0] / 8.0), math.floor(p[1] / 8.0))].append(p)
    split = []
    for e in pieces:
        pts = e["points"]
        xs, zs = [p[0] for p in pts], [p[1] for p in pts]
        cuts = []
        for cx in range(math.floor((min(xs) - MERGE_M) / 8.0), math.floor((max(xs) + MERGE_M) / 8.0) + 1):
            for cz in range(math.floor((min(zs) - MERGE_M) / 8.0), math.floor((max(zs) + MERGE_M) / 8.0) + 1):
                for p in cells.get((cx, cz), ()):
                    if math.hypot(p[0] - pts[0][0], p[1] - pts[0][1]) <= MERGE_M or math.hypot(p[0] - pts[-1][0], p[1] - pts[-1][1]) <= MERGE_M:
                        continue
                    d, s = _along(pts, p)
                    if d <= MERGE_M:
                        cuts.append((s, p))
        if not cuts:
            split.append(e)
            continue
        cuts.sort()
        marks = [(0.0, pts[0])] + cuts + [(math.inf, pts[-1])]
        for (s0, p0), (s1, p1) in zip(marks, marks[1:]):
            inner = _between(pts, s0, s1)
            split.append(dict(e, points=[p0] + inner + [p1]))
    # Merge duplicates: same ends, kind, name, source and (within 0.5 m) length.
    kept, seen = [], defaultdict(list)
    for e in sorted(split, key=lambda e: (e["points"][0], e["points"][-1], e["kind"], e["name"], e["src"], _length(e["points"]), e["points"])):
        a, b = e["points"][0], e["points"][-1]
        length = _length(e["points"])
        ends = (a, b) if e["oneway"] else tuple(sorted((a, b)))
        key = (ends, e["kind"], e["name"], e["src"], e["oneway"])
        if any(abs(length - other) <= MERGE_M for other in seen[key]):
            continue
        seen[key].append(length)
        kept.append(e)
    protected = ({where[(w, s["node"])] for w, rec in enumerate(moved) for s in rec["stands"]}
                 | {where[(w, h["node"])] for w, rec in enumerate(moved) for h in rec["holds"]}
                 | {where[(w, x["node"])] for w, rec in enumerate(moved) for x in rec["exits"]})
    kept = _merge_clipped(kept, protected)
    positions = sorted({e["points"][0] for e in kept} | {e["points"][-1] for e in kept} | protected, key=lambda p: (p[0], -p[1]))
    index = {p: i for i, p in enumerate(positions)}
    rows = []
    for e in kept:
        a, b, pts = e["points"][0], e["points"][-1], e["points"]
        if not e["oneway"] and index[a] > index[b]:
            a, b, pts = b, a, pts[::-1]
        inner = _quantise(pts[1:-1], a)
        rows.append([index[a], index[b], e["kind"], e["name"], edge_length([a] + inner + [b]), e["oneway"], [v for p in inner for v in p], e["src"]])
    rows.sort(key=lambda r: (r[0], r[1], r[2], r[3], r[4], r[7], r[6]))
    # Runways, stands, holds, exits: by id; the first of the sorted candidates wins (equal in a clean overlap).
    def merge(items, key, pick):
        best = {}
        for w, item in items:
            best.setdefault(item[key], []).append((w, item))
        return {k: pick(v) for k, v in best.items()}

    runways = merge([(w, r) for w, rec in enumerate(moved) for r in rec["runways"]], "id", lambda v: _merge_runways([t[1] for t in v]))
    stands = merge([(w, s) for w, rec in enumerate(moved) for s in rec["stands"]], "id",
                   lambda v: min(v, key=lambda t: _canonical({k: x for k, x in t[1].items() if k not in ("node", "connected", "lead", "heading_ok")})))
    out_stands = []
    for k in sorted(stands):
        w, chosen = stands[k]
        s = dict(chosen)
        s["node"] = index[where[(w, chosen["node"])]]
        s["lead"] = next((i for i, r in enumerate(rows) if r[2] == "lead_in" and r[7] == k and s["node"] in (r[0], r[1])), None)
        out_stands.append(s)
    holds_pool = {}
    for w, rec in enumerate(moved):
        for h in rec["holds"]:
            holds_pool.setdefault(h["id"], dict(h, node=index[where[(w, h["node"])]]))
    mapped = [h for h in holds_pool.values() if h["status"] != "Synthetic"]
    out_holds = [h for h in sorted(holds_pool.values(), key=lambda h: h["id"])
                 if h["status"] != "Synthetic" or not any(m["runway"] == h["runway"] and m["ref"] == h["ref"]
                                                          and math.hypot(positions[m["node"]][0] - positions[h["node"]][0],
                                                                         positions[m["node"]][1] - positions[h["node"]][1]) <= 150.0 for m in mapped)]
    exits_pool = {}
    for w, rec in enumerate(moved):
        for x in rec["exits"]:
            exits_pool.setdefault(x["id"], dict(x, node=index[where[(w, x["node"])]]))
    out_exits = sorted(exits_pool.values(), key=lambda x: (x["runway"], x["end"], x["distance_m"], x["id"]))
    names = {rec.get("name") for rec in moved if rec.get("name")}
    ident = _preferred_id({rec["id"] for rec in moved})
    sources = {rec["id"]: rec.get("id_source") for rec in moved}
    joined = dict(id=ident, id_source=sources[ident], runways=[runways[k] for k in sorted(runways)], stands=out_stands,
                  nodes=[[_r(p[0]), _r(p[1])] for p in positions], edges=rows, holds=out_holds, exits=out_exits)
    if names:
        joined["name"] = sorted(names)[0]
    return joined


def _merge_runways(candidates):
    """One runway record from the records of the windows that hold the runway. A window may hold only a part of the way, so
    each end is taken from the candidate whose way reaches furthest at that end (the end of the way is where the runway ends);
    the length is that between the two physical ends. With one candidate, or equal ones, the first by content."""
    ordered = sorted(candidates, key=lambda r: (-r["length_m"], _canonical(r)))
    best = ordered[0]
    if len(ordered) == 1:
        return best
    a, b = best["ends"][0]["end"], best["ends"][1]["end"]
    ux, uz = b[0] - a[0], b[1] - a[1]
    norm = math.hypot(ux, uz) or 1.0
    ux, uz = ux / norm, uz / norm
    along = lambda p: (p[0] - a[0]) * ux + (p[1] - a[1]) * uz                                  # noqa: E731
    ends = []
    for i, pick in ((0, min), (1, max)):
        same = [r for r in ordered if r["ends"][0]["designator"] == best["ends"][0]["designator"]
                and r["ends"][1]["designator"] == best["ends"][1]["designator"]] or ordered
        ends.append(pick(same, key=lambda r: (along(r["ends"][i]["end"]), _canonical(r)) if pick is min else (along(r["ends"][i]["end"]), _canonical(r)))["ends"][i])
    length = math.hypot(ends[1]["end"][0] - ends[0]["end"][0], ends[1]["end"][1] - ends[0]["end"][1])
    return dict(best, ends=ends, length_m=round(max(length, best["length_m"]), 1))


def _merge_clipped(edges, protected):
    """The edges with the halves of one way that a window's edge cut in two made one again: two edges of the same source way,
    kind and name that meet at a node nothing else uses (no third edge, no stand, hold or exit). The graph of the join is
    then the graph of the whole. A way split at its own middle (a closed way) is not merged back into a loop."""
    edges = list(edges)
    while True:
        at = defaultdict(list)
        for i, e in enumerate(edges):
            at[e["points"][0]].append(i)
            at[e["points"][-1]].append(i)
        for p in sorted(at):
            ids = at[p]
            if p in protected or len(ids) != 2 or ids[0] == ids[1]:
                continue
            e, f = edges[ids[0]], edges[ids[1]]
            if e["src"] in ("", "arc") or e["src"] != f["src"] or e["kind"] != f["kind"] or e["name"] != f["name"] or e["oneway"] != f["oneway"]:
                continue
            joined = None
            for first, second in ((e, f), (f, e)):
                one, two = first["points"], second["points"]
                if one[-1] != p and (first["oneway"] or one[0] != p):
                    continue
                if two[0] != p and (second["oneway"] or two[-1] != p):
                    continue
                one = one if one[-1] == p else one[::-1]
                two = two if two[0] == p else two[::-1]
                joined = dict(first, points=one + two[1:])
                break
            if joined is None or joined["points"][0] == joined["points"][-1]:
                continue
            edges = [x for i, x in enumerate(edges) if i not in (ids[0], ids[1])] + [joined]
            break
        else:
            return edges


def _between(points, s0, s1):
    """The vertices of the polyline strictly between arc lengths s0 and s1."""
    out, run = [], 0.0
    for p, q in zip(points, points[1:]):
        run += math.hypot(q[0] - p[0], q[1] - p[1])
        if s0 + 1e-6 < run < s1 - 1e-6 and q != points[-1]:
            out.append(q)
    return out


def _moved(rec, source, target):
    """The record with every position moved from the frame of `source` to the frame of `target`; a record in the frame
    already is returned as it is. Rounded to 0.01 m."""
    if list(source) == list(target):
        return rec
    move = lambda p: tuple(_r(v) for v in _reproject(p[0], p[1], source, target))        # noqa: E731
    out = dict(rec)
    out["nodes"] = [list(move(p)) for p in rec["nodes"]]
    edges = []
    for e in rec["edges"]:
        flat = []
        for i in range(0, len(e[6]), 2):
            flat.extend(move((e[6][i], e[6][i + 1])))
        edges.append(list(e[:6]) + [flat, e[7]])
    out["edges"] = edges
    out["stands"] = [dict(s, stop=list(move(s["stop"]))) for s in rec["stands"]]
    out["runways"] = [dict(r, ends=[dict(e, threshold=list(move(e["threshold"])), end=list(move(e["end"]))) for e in r["ends"]]) for r in rec["runways"]]
    return out


def join_blocks(blocks, origin=None):
    """One block from the blocks of windows [{version, origin, airfields}] in the frame `origin` (the first block's by
    default): airfields that share an id, a runway or a stand are joined (`join_airfields`). The block of an area without an
    airfield has none and does not appear. The result has no source ways (`srcs`)."""
    blocks = [b for b in blocks if b and b.get("airfields")]
    if not blocks:
        return None
    origin = list(origin if origin is not None else blocks[0]["origin"])
    items = [(b["origin"], unpack_airfield(rec)) for b in blocks for rec in b["airfields"]]
    out = []
    for group in _union_airfields(items):
        members = [items[i] for i in group]
        if len(members) == 1 and list(members[0][0]) == origin:
            rec = members[0][1]
        else:
            rec = join_airfields([(origin, _moved(r, o, origin)) for o, r in members])
        finalize(rec)
        out.append(pack_airfield(rec))
    out.sort(key=lambda r: r["id"])
    return dict(version=VERSION, origin=origin, airfields=out)


# ----------------------------------------------------------------------------------------------------- the router
# The same rules as game/src/airfield-network.js; tests/fixtures/airfield-network-vectors.json is read by both test suites.


def _chord_heading(points, at_start):
    """Heading of a polyline at its start or its end, read over TURN_CHORD_M."""
    pts = points if at_start else points[::-1]
    run, origin = 0.0, pts[0]
    tip = pts[-1]
    for p, q in zip(pts, pts[1:]):
        step = math.hypot(q[0] - p[0], q[1] - p[1])
        if run + step >= TURN_CHORD_M and step > 0:
            t = (TURN_CHORD_M - run) / step
            tip = (p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t)
            break
        run += step
    dx, dz = tip[0] - origin[0], tip[1] - origin[1]
    if not at_start:
        dx, dz = -dx, -dz
    return _bearing(dx, -dz) if (dx or dz) else 0.0


_RUNWAY, _LEAD_IN = 1, 2
_BACKTRACK, _CROSSES = 1, 2


class Network:
    """One airfield record (a member of the scene block's `airfields`, packed or expanded) ready for routing. `route`,
    `stand`, `exits_for`, `hold_for`, `pushback` and `pose_at` are the Python twins of game/src/airfield-network.js; points
    are [x, z] in the frame of the block (x east, z south) and headings degrees clockwise from north. A route that fails
    returns None and leaves its reason in `reason`."""

    def __init__(self, airfield):
        rec = unpack_airfield(airfield) if is_packed(airfield) else airfield
        self.data = rec
        self.nodes = rec["nodes"]
        self.edges = rec["edges"]
        self.reason = ""
        self.stands = {s["id"]: s for s in rec["stands"]}
        self.arcs = []           # directed arcs: (edge index, direction, from, to, length, kind, heading at start, heading at end)
        self.out = defaultdict(list)
        self.into = defaultdict(list)
        self.on_runway = [False] * len(self.nodes)
        for i, e in enumerate(self.edges):
            pts = _shape_points(rec, e)
            if e[2] == "runway":
                self.on_runway[e[0]] = self.on_runway[e[1]] = True
            for direction in ((0, 1) if not e[5] else (0,)):
                p = pts if direction == 0 else pts[::-1]
                a, b = (e[0], e[1]) if direction == 0 else (e[1], e[0])
                self.arcs.append((i, direction, a, b, e[4], e[2], _chord_heading(p, True), _chord_heading(p, False)))
                self.out[a].append(len(self.arcs) - 1)
                self.into[b].append(len(self.arcs) - 1)
        self.comp = _components(len(self.nodes), [(e[0], e[1]) for e in self.edges])
        self.cache = {}

    def stand(self, stand_id):
        return self.stands.get(stand_id)

    def arrival_heading(self, stand):
        """The heading an aircraft has on reaching `stand` along its own lead-in (read over TURN_CHORD_M), or along any edge into
        its node when the stand names none; None where nothing leads to it."""
        lead = stand.get("lead")
        arcs = [a for a in self.into.get(stand["node"], ()) if lead is None or self.arcs[a][0] == lead]
        if not arcs:
            arcs = list(self.into.get(stand["node"], ()))
        if not arcs:
            return None
        return self.arcs[min(arcs, key=lambda a: (self.arcs[a][5] != "lead_in", a))][7]

    def _node_of(self, spec):
        """(node, None) or (None, reason) for a stand id, a number (a node) or {stand|hold|exit|node: value}."""
        if isinstance(spec, str):
            spec = {"stand": spec}
        elif isinstance(spec, int) and not isinstance(spec, bool):
            spec = {"node": spec}
        if not isinstance(spec, dict):
            return None, f"cannot read {json.dumps(spec)} as a stand, hold, exit or node"
        if "stand" in spec:
            stand = self.stands.get(spec["stand"])
            if stand is None:
                return None, f"unknown stand {json.dumps(spec['stand'])}"
            return stand["node"], None
        for key, rows in (("hold", self.data["holds"]), ("exit", self.data["exits"])):
            if key in spec:
                value = spec[key]
                if isinstance(value, dict):
                    if value.get("node") is None:
                        return None, f"{key} has no node"
                    return value["node"], None
                if isinstance(value, str):
                    found = next((r for r in rows if r["id"] == value), None)
                    if found is None:
                        return None, f"unknown {key} {json.dumps(value)}"
                    return found["node"], None
                if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value < len(rows):
                    return None, f"unknown {key} {json.dumps(value)}"
                return rows[value]["node"], None
        if "node" in spec:
            n = spec["node"]
            if not isinstance(n, int) or isinstance(n, bool) or not 0 <= n < len(self.nodes):
                return None, f"unknown node {json.dumps(n)}"
            return n, None
        return None, f"cannot read {json.dumps(spec)} as a stand, hold, exit or node"

    # --- the search
    def _cost(self, a, source, goal):
        arc = self.arcs[a]
        cost = arc[4]
        if arc[5] == "runway":
            cost += RUNWAY_PENALTY_M
        elif arc[5] == "lead_in" and arc[2] != source and arc[2] != goal and arc[3] != source and arc[3] != goal:
            cost += LEAD_IN_PENALTY_M
        return cost

    def _turn_ok(self, a, b):
        """Whether an aircraft that has driven arc `a` may drive arc `b` next. A turn of more than MAX_TURN_DEG is not driven,
        except onto or off a stand's lead-in: an aircraft does turn sharply onto a stand, whichever way it comes."""
        x, y = self.arcs[a], self.arcs[b]
        if x[5] == "lead_in" or y[5] == "lead_in":
            return True
        return _angle(x[7], y[6]) <= MAX_TURN_DEG

    def settle(self, sources, goal=None, source=None):
        """Dijkstra over the arcs leaving the nodes `sources`. Returns (best cost per arc, flags per arc, predecessor per arc,
        the arc that reached `goal` or None); flags are the bits _BACKTRACK (a runway edge is used) and _CROSSES (a runway is
        crossed on taxiways). With `goal` the search stops when it is reached."""
        count = len(self.arcs)
        best, flags, prev = [math.inf] * count, [0] * count, [-2] * count
        heap = []
        for n in sources:
            for a in self.out.get(n, ()):
                c = self._cost(a, source, goal)
                if c < best[a]:
                    best[a], prev[a] = c, -1
                    flags[a] = _BACKTRACK if self.arcs[a][5] == "runway" else 0
                    heapq.heappush(heap, (c, a))
        found = None
        while heap:
            cost, a = heapq.heappop(heap)
            if cost > best[a]:
                continue
            arc = self.arcs[a]
            if goal is not None and arc[3] == goal:
                found = a
                break
            at = arc[3]
            for b in self.out.get(at, ()):
                nxt = self.arcs[b]
                if nxt[0] == arc[0] and nxt[1] == 1 - arc[1]:
                    continue
                if not self._turn_ok(a, b):
                    continue
                total = cost + self._cost(b, source, goal)
                f = flags[a]
                if nxt[5] == "runway":
                    f |= _BACKTRACK
                elif self.on_runway[at] and arc[5] != "runway":
                    total += CROSSING_PENALTY_M
                    f |= _CROSSES
                if total < best[b]:
                    best[b], prev[b], flags[b] = total, a, f
                    heapq.heappush(heap, (total, b))
        return best, flags, prev, found

    def arrival(self, best, flags, node):
        """(cost, flags) of the best settled arc into `node`, or None."""
        pick = None
        for a in self.into.get(node, ()):
            if best[a] < math.inf and (pick is None or best[a] < best[pick]):
                pick = a
        return None if pick is None else (best[pick], flags[pick])

    def route(self, frm, to):
        source, why = self._node_of(frm)
        if why:
            self.reason = why
            return None
        goal, why = self._node_of(to)
        if why:
            self.reason = why
            return None
        key = (source, goal)
        if key not in self.cache:
            result = self._search(source, goal)
            if len(self.cache) > 2048:
                self.cache.clear()
            self.cache[key] = (result, self.reason)
        result, self.reason = self.cache[key]
        return result

    def _search(self, source, goal):
        self.reason = ""
        if source == goal:
            x, z = self.nodes[source]
            return dict(points=[(x, z), (x, z)], length=0.0, edges=[], nodes=[source], backtrack=False, crosses_runway=False)
        if self.comp[source] != self.comp[goal]:
            self.reason = f"no route: node {source} and node {goal} are in separate parts of the network"
            return None
        best, flags, prev, found = self.settle([source], goal, source)
        if found is None:
            self.reason = f"no route: node {goal} cannot be reached from node {source} within the turn limit of {MAX_TURN_DEG:g} degrees"
            return None
        return self._route_of(found, prev, flags, source)

    def _route_of(self, found, prev, flags, source):
        chain = []
        a = found
        while a != -1:
            chain.append(a)
            a = prev[a]
        chain.reverse()
        points, length, nodes, edges = [], 0.0, [source], []
        for a in chain:
            i, direction, _, to_node, _, kind, _, _ = self.arcs[a]
            pts = _shape_points(self.data, self.edges[i])
            pts = pts if direction == 0 else pts[::-1]
            points.extend(pts if not points else pts[1:])
            length += self.edges[i][4]
            nodes.append(to_node)
            edges.append(i)
        return dict(points=[tuple(p) for p in points], length=round(length, DIGITS), edges=edges, nodes=nodes,
                    backtrack=bool(flags[found] & _BACKTRACK), crosses_runway=bool(flags[found] & _CROSSES))

    # --- runway ends, exits, holds
    def _end_designator(self, runway_id, end):
        runway = next((r for r in self.data["runways"] if r["id"] == runway_id), None)
        if runway is None:
            return None
        for i, e in enumerate(runway["ends"]):
            if (isinstance(end, int) and not isinstance(end, bool) and end == i) or end == e["designator"]:
                return e["designator"]
        return None

    def exits_for(self, runway_id, end, usable_only=True):
        """The exits of a landing on `end` (a designator or 0, 1) of the runway, nearest the threshold first."""
        designator = self._end_designator(runway_id, end)
        if designator is None:
            return []
        return [x for x in self.data["exits"] if x["runway"] == runway_id and x["end"] == designator and (x["usable"] or not usable_only)]

    def hold_for(self, runway_id, end, from_stand=None, intersection=False):
        """The holding position for a departure from `end`: the routable hold (from `from_stand`, when one is given: it only
        checks that a route exists) with the lowest `distance_m`, the full-length departure. With `intersection` true, the
        hold with the shortest route from the stand instead (an intersection departure). None, with a reason, when there is none."""
        designator = self._end_designator(runway_id, end)
        if designator is None:
            self.reason = f"unknown runway end {json.dumps(runway_id)} {json.dumps(end)}"
            return None
        holds = sorted((h for h in self.data["holds"] if h["runway"] == runway_id and h["end"] == designator),
                       key=lambda h: (h["distance_m"], h["id"]))
        if not holds:
            self.reason = f"no holding position for runway {designator} ({runway_id})"
            return None
        if from_stand is None:
            return holds[0]
        routed = []
        for h in holds:
            r = self.route({"stand": from_stand}, {"hold": h})
            if r is not None:
                routed.append((r["length"] if intersection else 0, h["distance_m"], h["id"], h))
        if not routed:
            self.reason = f"no route from stand {json.dumps(from_stand)} to a holding position of runway {designator}"
            return None
        return min(routed, key=lambda t: t[:3])[3]

    def pushback(self, stand_id, to=None):
        """The push-back of a stand: the straight reverse path from its stop point along its own lead-in to the taxi line, the
        nose heading kept, then the heading toward the first leg of the route to `to`. Synthetic: the map has no push-back.
        Light aircraft (size class A) taxi out under their own power: None with a reason."""
        stand = self.stands.get(stand_id)
        if stand is None:
            self.reason = f"unknown stand {json.dumps(stand_id)}"
            return None
        if stand["size_class"] == "A":
            self.reason = "light aircraft taxi out under their own power"
            return None
        lead = stand.get("lead")
        arc = None
        if lead is not None:
            arc = next((a for a in self.out.get(stand["node"], ()) if self.arcs[a][0] == lead), None)
        if arc is None:
            self.reason = f"stand {json.dumps(stand['ref'])} has no lead-in edge"
            return None
        arc = self.arcs[arc]
        pts = _shape_points(self.data, self.edges[arc[0]])
        pts = pts if arc[1] == 0 else pts[::-1]
        node = arc[3]
        taxi = self.route({"node": node}, to) if to is not None else None
        if to is not None and taxi is None:
            return None
        heading_after = (_chord_heading(taxi["points"], True) if taxi and taxi["length"] > 0 else (stand["heading_deg"] + 180.0) % 360.0)
        return dict(points=[tuple(p) for p in pts], length=self.edges[arc[0]][4], heading_start=stand["heading_deg"],
                    heading_after=round(heading_after, 1), node=node, status="Synthetic", route=taxi)


def route(airfield, frm, to):
    """Shortest taxi route in an airfield record (see Network.route); builds the router each call, so keep a `Network` for many."""
    return Network(airfield).route(frm, to)


# --- the pose along a route

def _fillets(points):
    """The polyline with each corner of more than FILLET_MIN_DEG rounded by an arc of radius MIN_TURN_RADIUS_M, or less where
    the legs are short (a fillet takes at most half of each leg beside it): an aircraft does not turn on the spot. A turn of
    more than FILLET_MAX_DEG (a hairpin) is left as a corner."""
    pts = [points[0]]
    for q in points[1:]:
        if math.hypot(q[0] - pts[-1][0], q[1] - pts[-1][1]) > 1e-9:
            pts.append(q)
    if len(pts) < 3:
        return pts
    legs = [math.hypot(b[0] - a[0], b[1] - a[1]) for a, b in zip(pts, pts[1:])]
    out = [pts[0]]
    for i in range(1, len(pts) - 1):
        a, b, c = pts[i - 1], pts[i], pts[i + 1]
        u = ((b[0] - a[0]) / legs[i - 1], (b[1] - a[1]) / legs[i - 1])
        v = ((c[0] - b[0]) / legs[i], (c[1] - b[1]) / legs[i])
        cross = u[0] * v[1] - u[1] * v[0]
        theta = math.atan2(abs(cross), u[0] * v[0] + u[1] * v[1])
        deg = math.degrees(theta)
        if deg < FILLET_MIN_DEG or deg > FILLET_MAX_DEG:
            out.append(b)
            continue
        tangent = math.tan(theta / 2)
        radius = min(MIN_TURN_RADIUS_M, 0.5 * min(legs[i - 1], legs[i]) / tangent)
        t = radius * tangent
        p1 = (b[0] - u[0] * t, b[1] - u[1] * t)
        sign = 1.0 if cross > 0 else -1.0
        centre = (p1[0] - u[1] * radius * sign, p1[1] + u[0] * radius * sign)
        start = math.atan2(p1[1] - centre[1], p1[0] - centre[0])
        steps = max(2, math.ceil(deg / FILLET_STEP_DEG))
        for k in range(steps + 1):
            ang = start + sign * theta * k / steps
            out.append((centre[0] + radius * math.cos(ang), centre[1] + radius * math.sin(ang)))
    out.append(pts[-1])
    return out


def _cumulative(points):
    cum = [0.0]
    for p, q in zip(points, points[1:]):
        cum.append(cum[-1] + math.hypot(q[0] - p[0], q[1] - p[1]))
    return cum


def _at(points, cum, d):
    d = min(max(d, 0.0), cum[-1])
    lo, hi = 1, len(points) - 1
    if hi < 1:
        return points[0]
    while lo < hi:
        mid = (lo + hi) // 2
        if cum[mid] >= d:
            hi = mid
        else:
            lo = mid + 1
    span = cum[lo] - cum[lo - 1]
    t = 0.0 if span == 0 else (d - cum[lo - 1]) / span
    return (points[lo - 1][0] + (points[lo][0] - points[lo - 1][0]) * t, points[lo - 1][1] + (points[lo][1] - points[lo - 1][1]) * t)


def pose_at(route_or_points, distance):
    """(x, z, heading_deg) at `distance` metres along a route (a route dict or its points). The pose follows the route with its
    corners rounded (`_fillets`, minimum turn radius MIN_TURN_RADIUS_M): the distance is scaled onto the rounded path, which is a
    little shorter, so 0 and the route length are its ends. The heading is that of the chord of 2 x HEADING_WINDOW_M around the
    point. A distance outside the route is clamped to its ends; NaN raises ValueError."""
    if distance != distance:
        raise ValueError("pose_at: the distance is NaN")
    if isinstance(route_or_points, dict):
        cached = route_or_points.get("_pose")
        if cached is None:
            sm = _fillets(route_or_points["points"])
            cached = route_or_points["_pose"] = (sm, _cumulative(sm), sum(math.hypot(q[0] - p[0], q[1] - p[1]) for p, q in zip(route_or_points["points"], route_or_points["points"][1:])))
        sm, cum, raw = cached
    else:
        sm = _fillets(list(route_or_points))
        cum = _cumulative(sm)
        raw = sum(math.hypot(q[0] - p[0], q[1] - p[1]) for p, q in zip(route_or_points, route_or_points[1:]))
    total = cum[-1]
    d = min(max(distance, 0.0), raw) * (total / raw if raw > 0 else 0.0)
    x, z = _at(sm, cum, d)
    a, b = _at(sm, cum, d - HEADING_WINDOW_M), _at(sm, cum, d + HEADING_WINDOW_M)
    dx, dz = b[0] - a[0], b[1] - a[1]
    return x, z, (_bearing(dx, -dz) if (dx or dz) else 0.0)
