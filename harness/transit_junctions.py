# SPDX-License-Identifier: GPL-3.0-or-later
"""Transit through junctions, stage 1 (docs/MUNICIPAL.md): the file the game drives scheduled vehicles on
through one junction, written beside a built bundle without rebuilding the city.

For the junction's nodes and the shapes that pass through them:
- H1, way sequences: per shape, `[way id, "forward"|"backward", from metre, to metre]` between the handover points
  (the start of the first straight lane part of 25 m or more outside the junction's connectors, on each side);
- H3, transit connectors: at every lane-to-lane joint inside a window that the game does not join directly (the next
  lane starts within 0.15 m and turns by less than 10 degrees), a 1 m polyline from a setback on the approach lane to
  a metre on the exit lane, its smallest radius at the front axle, its status, and the envelope rings the 12 m and
  18 m bodies sweep on it;
- stop lines for each approach lane at the junction's nodes, from a mapped crossing or derived;
- H2, the junction carriageway area, as data for the envelope test only (not drawn): the modelled carriageway of the
  roads that meet, joined by kerb-return arcs of the configured radius.

Everything is Derived from the bundle's lane network, its shipped timetable, the published match and the tiles'
roads and buildings; kerb radii and crossing depth are Estimated.
"""

import gzip
import hashlib
import json
import math
import struct
from collections import defaultdict
from pathlib import Path

from shapely.geometry import LineString, Point, Polygon, box
from shapely.ops import unary_union

from .city_defaults import JUNCTION_DECKS, JUNCTION_NODES, JUNCTION_TROLLEY_MARKER
from .geo import NorthFrame
from .geo import cumulative as _cumulative
from .transit_sweep import BODIES as BODIES

STAGE_NODES = JUNCTION_NODES
DEFAULTS = dict(
    near_node_m=15.0,  # a shape passes through the junction when it comes this near one of its nodes
    region_m=450.0,  # shape metres either side of the junction searched for the window
    group_m=6.0,  # a shape point belongs to a way direction whose lane centre lies within this
    group_deg=45.0,  # ... and whose heading agrees within this
    straight_deg=3.0,  # a lane part is straight while its heading changes by less than this at a vertex
    straight_min_m=25.0,  # the handover lies on the first straight part this long (traffic note, stage 1)
    join_gap_m=0.15,  # the game joins two lanes directly within this gap ...
    join_turn_deg=10.0,  # ... and under this turn
    connector_max_m=30.0,  # setback and end searched up to this (or the lane's length)
    radius_ok_m=9.0,  # front-axle radius for status ok (traffic note criterion 4)
    radius_target_m=10.0,  # the search stops shortening the connector below this radius
    kerb_radius_m={"trunk": 12.0, "primary": 10.0, "secondary": 10.0, "default": 6.0},  # Estimated (H2)
    area_reach_m=45.0,  # the junction area covers the carriageway within this of a node
    crossing_depth_m=4.0,  # Estimated zebra depth along the lane
    stop_back_m=1.0,  # stop line this far before a crossing's near edge
    half_lane_m=1.6,
    pole_reach_m=4.5,  # trolley poles reach this far sideways from the vehicle's line
    merge_clear_m=15.0,  # a window starting at a neighbour's merge node starts this far along the lane ...
    blend_min_m=20.0,  # ... if the straight part still holds a blend this long
    wire_follow_m=0.5,
)


# ------------------------------------------------------------------------------------------------ geometry helpers


def _heading(a, b):
    return math.atan2(b[1] - a[1], b[0] - a[0])


def _turn(h1, h2):
    return abs(math.degrees(math.remainder(h2 - h1, 2 * math.pi)))


def lane_centre(lane, frame):
    """A lane's centre line in local metres: its coordinates offset `offsetM` to the right of each segment, as the
    game's sampleLane does (a positive offset is to the right of travel)."""
    pts = [frame.to(c) for c in lane["coordinates"]]
    off = lane.get("offsetM") or 0.0
    out = []
    for i in range(len(pts) - 1):
        (x0, y0), (x1, y1) = pts[i], pts[i + 1]
        d = math.dist(pts[i], pts[i + 1]) or 1.0
        nx, ny = (y1 - y0) / d * off, -(x1 - x0) / d * off
        if not out:
            out.append((x0 + nx, y0 + ny))
        elif math.dist(out[-1], (x0 + nx, y0 + ny)) > 0.01:
            out.append((x0 + nx, y0 + ny))  # the offset of the next segment starts here (the game's parts)
        out.append((x1 + nx, y1 + ny))
    return out


def radius_profile(points, probe=2.0):
    """Smallest radius of a polyline (circles through points `probe` metres either side), metres; inf if straight."""
    line = LineString(points)
    best, m = math.inf, probe
    while m <= line.length - probe:
        a, b, c = (line.interpolate(m - probe), line.interpolate(m), line.interpolate(m + probe))
        area2 = abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x))
        if area2 > 1e-9:
            r = a.distance(b) * b.distance(c) * a.distance(c) / (2 * area2)
            best = min(best, r)
        m += 0.5
    return best


def hermite(p0, u0, p1, u1, a, b, step=1.0):
    """A cubic Hermite curve from p0 heading u0 to p1 heading u1 with tangent lengths a and b, sampled about every
    `step` metres (1 m polyline)."""

    def at(t):
        h00, h10, h01, h11 = 2 * t**3 - 3 * t**2 + 1, t**3 - 2 * t**2 + t, -2 * t**3 + 3 * t**2, t**3 - t**2
        return (
            h00 * p0[0] + h10 * a * u0[0] + h01 * p1[0] + h11 * b * u1[0],
            h00 * p0[1] + h10 * a * u0[1] + h01 * p1[1] + h11 * b * u1[1],
        )

    dense = [at(k / 200) for k in range(201)]
    cumulative = _cumulative(dense)
    n = max(1, round(cumulative[-1] / step))
    out, j = [], 0
    for k in range(n + 1):
        target = cumulative[-1] * k / n
        while j < len(cumulative) - 2 and cumulative[j + 1] < target:
            j += 1
        seg = cumulative[j + 1] - cumulative[j] or 1.0
        t = (target - cumulative[j]) / seg
        out.append(
            (
                dense[j][0] + t * (dense[j + 1][0] - dense[j][0]),
                dense[j][1] + t * (dense[j + 1][1] - dense[j][1]),
            )
        )
    return out


def _along(line_pts, m):
    line = LineString(line_pts)
    p = line.interpolate(max(0.0, min(line.length, m)))
    q = (
        line.interpolate(max(0.0, min(line.length, m + 0.5)))
        if m + 0.5 <= line.length
        else line.interpolate(m - 0.5)
    )
    h = _heading((p.x, p.y), (q.x, q.y)) if m + 0.5 <= line.length else _heading((q.x, q.y), (p.x, p.y))
    return (p.x, p.y), (math.cos(h), math.sin(h))


# ------------------------------------------------------------------------------------------------ bodies


def sweep_body(path, body, step=0.25):
    """Corner rings of a body whose front axle runs along `path` (local metres), every `step` metres of travel: the
    rear axle (and the trailer's axle) follow by pursuit. Returns a list of polygons per sample: one rectangle per
    section, plus the joint between the sections of an articulated body."""
    line = LineString(path)
    width = body["width_m"] / 2
    wheelbase, front = body["wheelbase_m"], body["front_overhang_m"]
    trailer = body.get("trailer_m")
    length = 18.0 if trailer else 12.0
    start = line.interpolate(0.0)
    (ux, uy) = _along(path, 0.0)[1]
    rear = (start.x - ux * wheelbase, start.y - uy * wheelbase)
    tail = None
    if trailer:
        hitch = (rear[0] - ux * body["hitch_m"], rear[1] - uy * body["hitch_m"])
        tail = (hitch[0] - ux * trailer, hitch[1] - uy * trailer)
    out, m = [], 0.0

    def rect(back, ahead, behind, beyond):
        hx, hy = ahead[0] - back[0], ahead[1] - back[1]
        d = math.hypot(hx, hy) or 1.0
        hx, hy = hx / d, hy / d
        nx, ny = hy * width, -hx * width
        a = (ahead[0] + hx * beyond, ahead[1] + hy * beyond)
        b = (back[0] - hx * behind, back[1] - hy * behind)
        return Polygon(
            [(a[0] + nx, a[1] + ny), (a[0] - nx, a[1] - ny), (b[0] - nx, b[1] - ny), (b[0] + nx, b[1] + ny)]
        )

    while m <= line.length + 1e-9:
        f = line.interpolate(m)
        f = (f.x, f.y)
        d = math.dist(f, rear) or 1.0
        rear = (f[0] - (f[0] - rear[0]) / d * wheelbase, f[1] - (f[1] - rear[1]) / d * wheelbase)
        pieces = []
        if trailer:
            hx, hy = (f[0] - rear[0]) / wheelbase, (f[1] - rear[1]) / wheelbase
            hitch = (rear[0] - hx * body["hitch_m"], rear[1] - hy * body["hitch_m"])
            d2 = math.dist(hitch, tail) or 1.0
            tail = (
                hitch[0] - (hitch[0] - tail[0]) / d2 * trailer,
                hitch[1] - (hitch[1] - tail[1]) / d2 * trailer,
            )
            front_unit = rect(rear, f, body["hitch_m"] - 0.3, front)
            rear_overhang = length - (front + wheelbase + body["hitch_m"] + trailer)
            rear_unit = rect(tail, hitch, rear_overhang, 0.3)
            pieces = [front_unit, rear_unit, Point(hitch).buffer(width, 8)]
        else:
            pieces = [rect(rear, f, length - front - wheelbase, front)]
        out.append(pieces)
        m += step
    return out


def envelope_ring(samples):
    """The swept area as one ring, grown 0.15 m before a 0.1 m simplification so it still holds every corner."""
    shape = unary_union([p for pieces in samples for p in pieces]).buffer(0.15).simplify(0.1)
    if shape.geom_type != "Polygon":
        shape = shape.convex_hull
    return shape


# ------------------------------------------------------------------------------------------------ the file


def shape_hash(points):
    """FNV-1a 32-bit over the shipped shape's points as little-endian int32 triples round(lon*1e7), round(lat*1e7),
    round(m*10), halves rounded up (as JavaScript's Math.round), so Python and the game agree."""
    h = 0x811C9DC5
    for p in points:
        for v in (math.floor(p[0] * 1e7 + 0.5), math.floor(p[1] * 1e7 + 0.5), math.floor(p[2] * 10 + 0.5)):
            for byte in struct.pack("<i", v):
                h = ((h ^ byte) * 0x01000193) & 0xFFFFFFFF
    return format(h, "08x")


class Network:
    def __init__(self, data, frame):
        self.frame = frame
        self.lanes = {l["id"]: l for l in data["lanes"]}
        self.centre = {}
        self.by_way_dir = defaultdict(list)
        for l in data["lanes"]:
            self.by_way_dir[(l.get("way") or int(l["id"].split(":")[0]), l["direction"])].append(l)
        self.movements = defaultdict(list)
        for mv in data["movements"]:
            self.movements[(mv["from"], mv["via"])].append(mv)
        self.crossings = data.get("crossings", [])

    def way_of(self, lane):
        return lane.get("way") or int(lane["id"].split(":")[0])

    def line(self, lane_id):
        if lane_id not in self.centre:
            self.centre[lane_id] = lane_centre(self.lanes[lane_id], self.frame)
        return self.centre[lane_id]


def segment_key(lane):
    return (int(lane["id"].split(":")[0]), lane["from"], lane["to"], lane["direction"])


def way_pieces(line, network, tree, rules, lo, hi):
    """The way directions a shape runs on between shape metres lo and hi (local metres along `line`): runs of 1 m
    samples assigned to the lane segment whose centre lies nearest and heads its way. Returns the samples'
    segments [(metre, segment key or None)]."""
    from shapely.strtree import STRtree  # noqa: F401  (tree is built by the caller)

    out, m = [], lo
    while m <= hi:
        p = line.interpolate(m)
        q = line.interpolate(min(line.length, m + 1.0))
        h = _heading((p.x, p.y), (q.x, q.y)) if q.distance(p) > 0.01 else None
        best = None
        for idx in tree.query(p.buffer(rules["group_m"])):
            lane_id, ls = network.indexed[idx]
            d = ls.distance(p)
            if d > rules["group_m"]:
                continue
            at = ls.project(p)
            a, b = ls.interpolate(max(0.0, at - 0.5)), ls.interpolate(min(ls.length, at + 0.5))
            if h is not None and _turn(h, _heading((a.x, a.y), (b.x, b.y))) > rules["group_deg"]:
                continue
            if best is None or d < best[0]:
                best = (d, segment_key(network.lanes[lane_id]))
        out.append((m, best[1] if best else None))
        m += 1.0
    return out


def segment_runs(samples):
    """Consecutive samples on one segment joined into runs; a run under 3 m between runs of the same way direction
    is node noise and merged. Returns [[segment or None, from m, to m]]."""
    runs = []
    for m, key in samples:
        if runs and runs[-1][0] == key:
            runs[-1][2] = m + 1.0
        else:
            runs.append([key, m, m + 1.0])
    changed = True
    while changed:
        changed = False
        for k in range(1, len(runs) - 1):
            if (
                runs[k][2] - runs[k][1] < 3.0
                and runs[k - 1][0] is not None
                and runs[k + 1][0] is not None
                and runs[k - 1][0][0] == runs[k + 1][0][0]
                and runs[k - 1][0][3] == runs[k + 1][0][3]
            ):
                runs[k - 1][2] = runs[k][2]
                del runs[k]
                changed = True
                break
    # Consecutive segments must meet at a node (this one's end is the next one's start). Where they do not, the
    # shape ran between two ways that part or merge there: the shorter run is dropped and its metres go to its
    # neighbours, until the runs connect.
    changed = True
    while changed:
        changed = False
        named = [k for k, r in enumerate(runs) if r[0] is not None]
        for a, b in zip(named, named[1:]):
            if b != a + 1 or runs[a][0][2] == runs[b][0][1] or runs[a][0] == runs[b][0]:
                continue
            k = a if runs[a][2] - runs[a][1] < runs[b][2] - runs[b][1] else b
            # a run that leaves the path connected when dropped goes, however long (a way running alongside
            # another into a merge)
            after_b = next((runs[j][0] for j in range(b + 1, len(runs)) if runs[j][0] is not None), None)
            before_a = next((runs[j][0] for j in range(a - 1, -1, -1) if runs[j][0] is not None), None)
            if after_b is not None and runs[a][0][2] == after_b[1]:
                k = b
            elif before_a is not None and before_a[2] == runs[b][0][1]:
                k = a
            elif runs[k][2] - runs[k][1] >= 12.0:
                # both runs are real: a way between them is missing from the lane path; leave a gap
                runs.insert(b, [None, runs[b][1], runs[b][1]])
                changed = True
                break
            if k > 0:
                runs[k - 1][2] = runs[k][2]
            elif k + 1 < len(runs):
                runs[k + 1][1] = runs[k][1]
            del runs[k]
            changed = True
            break
        merged = []
        for r in runs:
            if merged and merged[-1][0] == r[0]:
                merged[-1][2] = r[2]
            else:
                merged.append(r)
        runs[:] = merged
    return runs


def kerb_lane(network, seg):
    lanes = [l for l in network.by_segment.get(seg, [])]
    return max(lanes, key=lambda l: l.get("offsetM") or 0.0) if lanes else None


def lane_pairs(network, seg_a, seg_b):
    """Lane pairs from segment a to segment b through their shared node: the network's movements where it has them,
    else lane order to lane order."""
    a_lanes, b_lanes = network.by_segment.get(seg_a, []), network.by_segment.get(seg_b, [])
    if not b_lanes:
        return []
    if network.degree.get(seg_a[2], 0) <= 2:
        # a joint where only this road goes on (a degree-2 node): lane to the lane of the same order; changing lane
        # between parallel lanes is the game's, along the lane (traffic session, 2026-12-12)
        by_order = {l.get("order", 0): l["id"] for l in b_lanes}
        return sorted({(l["id"], by_order[min(l.get("order", 0), max(by_order))]) for l in a_lanes})
    b_ids = {l["id"] for l in b_lanes}
    pairs = [
        (l["id"], mv["to"])
        for l in a_lanes
        for mv in network.movements.get((l["id"], l["to"]), [])
        if mv["to"] in b_ids
    ]
    if pairs:
        return sorted(set(pairs))
    by_order = {l.get("order", 0): l["id"] for l in b_lanes}
    return (
        sorted(
            {
                (l["id"], by_order.get(min(l.get("order", 0), max(by_order)), b_lanes[0]["id"]))
                for l in a_lanes
            }
        )
        if b_lanes
        else []
    )


def lane_parts(network, segments, rules):
    """The straight parts of a lane path (kerb lanes of the segments in order): split at every joint the game does
    not join directly and at every vertex where the heading changes by straight_deg or more. Returns
    [(start xy, end xy, length, joint before it?)]."""
    parts = []
    current, previous_pts = [], None
    for seg in segments:
        lane = kerb_lane(network, seg)
        pts = network.line(lane["id"])
        if previous_pts is not None and not joins_directly(previous_pts, pts, rules):
            if len(current) > 1:
                parts.append(current)
            current = []
        for q in pts:
            if current and math.dist(current[-1], q) < 0.01:
                continue
            if (
                len(current) >= 2
                and _turn(_heading(current[-2], current[-1]), _heading(current[-1], q))
                >= rules["straight_deg"]
            ):
                parts.append(current)
                current = [current[-1]]
            current.append(q)
        previous_pts = pts
    if len(current) > 1:
        parts.append(current)
    return parts


def _absorb(pts, from_end, reach=20.0, turn_deg=2.0):
    """Metres from a lane's end (or start) to the farthest vertex within `reach` where the lane centre bends by
    turn_deg or more (an OSM vertex or an offset step): a connector starts behind it, so the joint takes no kink."""
    line = pts[::-1] if from_end else pts
    cum = _cumulative(line)
    far = 0.0
    for i in range(1, len(line) - 1):
        if cum[i] > reach:
            break
        h1, h2 = _heading(line[i - 1], line[i]), _heading(line[i], line[i + 1])
        if (
            math.dist(line[i - 1], line[i]) > 0.05
            and math.dist(line[i], line[i + 1]) > 0.05
            and _turn(h1, h2) >= turn_deg
        ):
            far = cum[i]
    return far


def _kerb_space(points, paved, spec=None, step=1.0):
    """m2 the body sweeps outside the paved model while its reference point is on the connector (game rig)."""
    spec = spec or GAME_BODIES["18"]
    path = GamePath(points)
    feet = game_footprints(path, spec, 0.0, path.length, step=step)
    swept = unary_union([Polygon(c) for _, parts in feet for c in parts])
    return swept.difference(paved).area


def build_connector(network, from_id, to_id, rules, max_setback=None, paved=None, budget=150):
    """The connector from lane `from_id` to lane `to_id`: a Hermite curve between lane centres, starting behind the
    approach lane's last bend and ending past the exit lane's first (so the joints take no kink). Among the candidates,
    shortest first, the first whose 18 m body (the game's rig) stays on the paved model while its reference point is on
    the connector (reviewer, 2026-12-12: ok is the body inside the area, not a front-axle radius); without a paved
    model, the first that reaches the target radius. Else the candidate with the least kerb space. Local metres."""
    a_pts, b_pts = network.line(from_id), network.line(to_id)
    a_len, b_len = LineString(a_pts).length, LineString(b_pts).length
    grid = [0.0, 1.0, 2.0, 3.0, 4.0, 6.0, 8.0, 10.0, 12.0, 15.0, 18.0, 22.0, 26.0, 30.0]
    cap = min(rules["connector_max_m"], a_len, a_len if max_setback is None else max(0.0, max_setback))
    min_sb = min(cap, _absorb(a_pts, True) + 0.5 if _absorb(a_pts, True) else 0.0)
    min_end = min(b_len, _absorb(b_pts, False) + 0.5 if _absorb(b_pts, False) else 0.0)
    candidates = []
    for setback in sorted({round(min(cap, max(min_sb, g)), 2) for g in grid}):
        p0, u0 = _along(a_pts, a_len - setback)
        for end in sorted(
            {round(min(min(rules["connector_max_m"], b_len), max(min_end, g)), 2) for g in grid}
        ):
            p1, u1 = _along(b_pts, end)
            chord = math.dist(p0, p1)
            if chord < 0.5:
                continue
            for k in (0.5, 0.75, 1.0, 1.25):
                pts = hermite(p0, u0, p1, u1, k * chord, k * chord)
                radius = polyline_radius(
                    [(p0[0] - u0[0], p0[1] - u0[1])] + pts + [(p1[0] + u1[0], p1[1] + u1[1])]
                )
                candidates.append((setback + end, -radius, setback, end, pts, radius))
    candidates.sort(key=lambda c: (c[0], c[1]))
    if paved is None:
        ok = [c for c in candidates if c[5] >= rules["radius_target_m"]]
        pick = ok[0] if ok else max(candidates, key=lambda c: c[5])
        return dict(setback=pick[2], end=pick[3], points=pick[4], radius=pick[5])
    best, tried = None, 0
    # widest radius first (a bus uses the room it has: the connector starts further back and swings wider), the first
    # whose body stays on the paved model; only candidates that an 18 m body could drive (radius 5 m or more)
    for cost, _, setback, end, pts, radius in sorted(candidates, key=lambda c: (-c[5], c[0])):
        if radius < 5.0:
            break
        outside = _kerb_space(pts, paved)
        tried += 1
        key = (outside > 0.5, outside, -radius)
        if best is None or key < best[0]:
            best = (
                key,
                dict(setback=setback, end=end, points=pts, radius=radius, search_outside=round(outside, 1)),
            )
        if outside <= 0.5 or tried >= budget:
            break
    if best is None:
        pick = max(candidates, key=lambda c: c[5])
        return dict(setback=pick[2], end=pick[3], points=pick[4], radius=pick[5])
    return best[1]


def stop_line(network, lane, nodes, crossings_by_lane, rules):
    """The stop line metre on an approach lane: 1 m before the near edge of a mapped crossing on the lane within its
    last 40 m (source crossing), else 1 m before the crossing carriageway's modelled half width (source derived)."""
    pts = network.line(lane["id"])
    ls = LineString(pts)
    for c in crossings_by_lane.get(lane["id"], []):
        at = ls.project(Point(network.frame.to(c["xy"])))
        if at >= ls.length - 40.0:
            return round(max(0.0, at - rules["crossing_depth_m"] / 2 - rules["stop_back_m"]), 1), "crossing"
    widest = 0.0
    for other in network.lanes.values():
        if other["from"] == lane["to"] and int(other["id"].split(":")[0]) != int(lane["id"].split(":")[0]):
            widest = max(widest, abs(other.get("offsetM") or 0.0) + rules["half_lane_m"])
    return round(max(0.0, ls.length - widest - rules["stop_back_m"]), 1), "derived"


def trolleybus_shapes(transit, marker=JUNCTION_TROLLEY_MARKER):
    """Identify wired services by timetable mode and the host's optional legacy shape ID marker."""
    patterns = transit.get("patterns", [])
    result = {patterns[row[4]]["shape"] for row in transit.get("trips", []) if row[2] == "trolleybus"}
    if marker:
        result.update(key for key in transit["shapes"] if marker in key)
    return result


def stage_file(bundle, match_path, nodes=STAGE_NODES, rules=None, log=print):
    """Compute the stage-1 file for `nodes` on a built bundle. Returns (file dict, report dict)."""
    from shapely.strtree import STRtree

    rules = DEFAULTS | (rules or {})
    bundle = Path(bundle)
    scene = json.loads((bundle / "scene.json").read_text())
    network_file = scene["trafficNetwork"]["file"]
    data = json.loads((bundle / network_file).read_text())
    node_ll = {}
    for l in data["lanes"]:
        for end, c in (("from", l["coordinates"][0]), ("to", l["coordinates"][-1])):
            if l[end] in nodes:
                node_ll[l[end]] = c
    centre = [
        sum(c[0] for c in node_ll.values()) / len(node_ll),
        sum(c[1] for c in node_ll.values()) / len(node_ll),
    ]
    frame = NorthFrame(*centre)
    network = Network(data, frame)
    network.by_segment = defaultdict(list)
    ways_at = defaultdict(set)
    for l in data["lanes"]:
        network.by_segment[segment_key(l)].append(l)
        ways_at[l["from"]].add(segment_key(l)[0])
        ways_at[l["to"]].add(segment_key(l)[0])
    network.degree = {n: len(w) for n, w in ways_at.items()}
    network.ways_in, network.ways_out = defaultdict(set), defaultdict(set)
    for l in data["lanes"]:
        network.ways_in[l["to"]].add(segment_key(l)[0])
        network.ways_out[l["from"]].add(segment_key(l)[0])
    nodes_xy = {n: frame.to(c) for n, c in node_ll.items()}
    near = [
        lid
        for lid, l in network.lanes.items()
        if any(math.dist(frame.to(c), xy) < 1200 for c in l["coordinates"][:1] for xy in nodes_xy.values())
    ]
    network.indexed = [(lid, LineString(network.line(lid))) for lid in near]
    tree = STRtree([ls for _, ls in network.indexed])
    transit = json.loads((bundle / scene["liveTransit"]["file"]).read_text())
    opener = gzip.open if str(match_path).endswith(".gz") else open
    json.load(opener(match_path, "rt"))["shapes"]
    junction_id = "j:" + "-".join(str(n) for n in sorted(nodes))
    centre_xy = (
        sum(x for x, _ in nodes_xy.values()) / len(nodes_xy),
        sum(y for _, y in nodes_xy.values()) / len(nodes_xy),
    )

    sequences, hashes, shape_report = {}, {}, {}
    joints_used = defaultdict(set)  # (segment a, segment b) -> shapes
    for key, pts in sorted(transit["shapes"].items()):
        xy = [frame.to(c[:2]) for c in pts]
        line = LineString(xy)
        if not any(line.distance(Point(n)) <= rules["near_node_m"] for n in nodes_xy.values()):
            continue
        hashes[key] = shape_hash(pts)
        measures = [c[2] for c in pts]
        scale = measures[-1] / line.length if line.length else 1.0
        mid = line.project(Point(centre_xy))
        lo, hi = max(0.0, mid - rules["region_m"]), min(line.length, mid + rules["region_m"])
        runs = segment_runs(way_pieces(line, network, tree, rules, lo, hi))
        segments = [r[0] for r in runs if r[0] is not None]
        # the junction's joints: those at one of its nodes
        at_node = [k for k in range(len(segments) - 1) if segments[k][2] in nodes]
        if not at_node:
            shape_report[key] = dict(status="no lane path through the nodes", runs=runs)
            continue
        # window: from the first straight part of 25 m or more before the first junction joint to the first after
        # the last one, the parts split at joints the game does not join directly and at bends
        first, last = at_node[0], at_node[-1]
        # The window stays inside the slice: it never crosses a neighbouring junction (a node where three or more
        # ways meet, other than the stage's), so its ends lie on the legs between the two (reviewer, decision 2).
        junction = lambda n: network.degree.get(n, 0) >= 3 and n not in nodes  # noqa: E731
        lo_seg = max([k + 1 for k in range(first) if junction(segments[k][2])] or [0])
        hi_seg = min(
            [k for k in range(last + 1, len(segments)) if junction(segments[k][1])] or [len(segments)]
        )
        before = lane_parts(network, segments[lo_seg : first + 1], rules)
        after = lane_parts(network, segments[last + 1 : hi_seg], rules)
        start_part = next(
            (part for part in reversed(before) if LineString(part).length >= rules["straight_min_m"]),
            before[0] if before else None,
        )
        end_part = next(
            (part for part in after if LineString(part).length >= rules["straight_min_m"]),
            after[-1] if after else None,
        )
        if start_part is None or end_part is None:
            shape_report[key] = dict(status="no lane part between the junction and its neighbours", runs=runs)
            continue
        w0 = line.project(Point(start_part[0]))
        w1 = line.project(Point(end_part[-1]))
        # A window that starts at a neighbouring junction's node (a merge) starts further along the lane, clear of the
        # merging lanes' ends, so the body does not overlap them (reviewer, 2026-12-12: 15 m past 55333627).
        start_node = segments[lo_seg][1] if lo_seg < len(segments) else None
        merging = (
            start_node is not None
            and len(network.ways_in.get(start_node, ())) >= 2
            and network.ways_out.get(start_node, set()) <= {segments[lo_seg][0]}
        )
        if (
            merging
            and junction(start_node)
            and math.dist(start_part[0], network.line(kerb_lane(network, segments[lo_seg])["id"])[0]) < 2.0
            and LineString(start_part).length - rules["merge_clear_m"] >= rules["blend_min_m"]
        ):
            shift = rules["merge_clear_m"]
        else:
            shift = 0.0
        inside = set(segments[lo_seg:hi_seg])
        window = [r for r in runs if r[2] > w0 and r[1] < w1]
        # a handover projected a few metres past a neighbouring junction's node: the window starts and ends on the
        # slice's own segments, never on the neighbour's
        while window and window[0][0] not in inside:
            window.pop(0)
        while window and window[-1][0] not in inside:
            window.pop()
        if window:
            w0, w1 = max(w0, window[0][1]) + shift, min(w1, window[-1][2])
            window = [r for r in window if r[2] > w0]
        if window and shift:
            # the entry blend needs a straight lane: past a bend of 2 degrees or more within blend_min_m of the start,
            # the window starts just beyond it (traffic session, 2026-12-12: an OSM vertex 21.5 m past 55333627)
            lane_pts = network.line(kerb_lane(network, window[0][0])["id"])
            for i in range(1, len(lane_pts) - 1):
                at = line.project(Point(lane_pts[i]))
                turn = (
                    _turn(_heading(lane_pts[i - 1], lane_pts[i]), _heading(lane_pts[i], lane_pts[i + 1]))
                    if math.dist(lane_pts[i - 1], lane_pts[i]) > 0.05
                    and math.dist(lane_pts[i], lane_pts[i + 1]) > 0.05
                    else 0.0
                )
                if w0 <= at < w0 + rules["blend_min_m"] and turn >= 2.0:
                    w0 = at + 0.5
                    # the start must also lie past the bend in the lane's own metres: where the shape runs at an
                    # angle to the lane, its projection falls short (traffic session: buses 55 d1-b, 9 a-d)
                    lane_line = LineString(lane_pts)
                    bend_m = lane_line.project(Point(lane_pts[i]))
                    for _ in range(20):
                        short = bend_m + 0.5 - lane_line.project(line.interpolate(w0))
                        if short <= 0.01:
                            break
                        w0 += short
            window = [r for r in window if r[2] > w0]
        pieces = []
        for seg, a, b in window:
            a, b = max(a, w0), min(b, w1)
            entry = [seg[0], seg[3]] if seg else [None]
            if pieces and seg and pieces[-1][0] == seg[0] and pieces[-1][1] == seg[3]:
                pieces[-1][-1] = round(b * scale, 1)
            else:
                pieces.append(entry + [round(a * scale, 1), round(b * scale, 1)])
        for k in range(1, len(pieces)):
            pieces[k][-2] = pieces[k - 1][-1]
        # a sliver under a metre at either end (the handover projected a hair past a node) is not a piece
        while len(pieces) > 1 and pieces[0][-1] - pieces[0][-2] < 1.0:
            pieces.pop(0)
        while len(pieces) > 1 and pieces[-1][-1] - pieces[-1][-2] < 1.0:
            pieces.pop()
        sequences[key] = pieces
        in_window = [r[0] for r in window if r[0] is not None]
        for sa, sb in zip(in_window, in_window[1:]):
            if sa != sb:
                joints_used[(sa, sb)].add(key)
        shape_report[key] = dict(
            status="window",
            window_m=[round(w0 * scale, 1), round(w1 * scale, 1)],
            handover_in=frame.back(start_part[0]),
            handover_out=frame.back(end_part[-1]),
            straight_in_m=round(LineString(start_part).length, 1),
            straight_out_m=round(LineString(end_part).length, 1),
        )
    # connectors at every lane pair of every joint a window passes that the game does not join directly
    connectors, lanes_ref = [], {}
    pairs = []
    for (sa, sb), shapes in sorted(joints_used.items(), key=lambda kv: str(kv[0])):
        pairs += [
            (a, b, shapes, sa)
            for a, b in lane_pairs(network, sa, sb)
            if not joins_directly(network.line(a), network.line(b), rules)
        ]
    lanes_ll = [c for a, b, _, _ in pairs for lid in (a, b) for c in network.lanes[lid]["coordinates"]] or [
        frame.back(xy) for xy in nodes_xy.values()
    ]
    bbox = (
        min(c[0] for c in lanes_ll) - 0.0008,
        min(c[1] for c in lanes_ll) - 0.0006,
        max(c[0] for c in lanes_ll) + 0.0008,
        max(c[1] for c in lanes_ll) + 0.0006,
    )
    model = paved_model(bundle, scene, network, frame, nodes_xy, bbox, rules)
    built = {(a, b): build_connector(network, a, b, rules, paved=model["paved"]) for a, b, _, _ in pairs}
    # On a lane shorter than the connector into it and the one out of it together, the one out starts where the one in
    # ends (traffic session, 2026-12-12), so no vehicle enters a connector before it has left the previous one.
    ends = defaultdict(float)
    for (a, b), con in built.items():
        ends[b] = max(ends[b], con["end"])
    for (a, b), con in list(built.items()):
        room = network.lanes[a]["lengthM"] - ends.get(a, 0.0)
        if ends.get(a) and con["setback"] > room + 1e-6:
            built[(a, b)] = build_connector(network, a, b, rules, max_setback=room, paved=model["paved"])
    wired_shapes = trolleybus_shapes(transit)
    for a, b, shapes, sa in pairs:
        con = dict(built[(a, b)])
        con.update(
            id=f"c:{a}>{b}",
            junction=junction_id,
            from_=a,
            to=b,
            shapes=sorted(shapes),
            node=sa[2],
            trolleybus=not wired_shapes.isdisjoint(shapes),
        )
        connectors.append(con)
        lanes_ref[a] = network.lanes[a]["lengthM"]
        lanes_ref[b] = network.lanes[b]["lengthM"]
    return dict(
        frame=frame,
        network=network,
        nodes_xy=nodes_xy,
        junction_id=junction_id,
        sequences=sequences,
        hashes=hashes,
        shape_report=shape_report,
        connectors=connectors,
        lanes_ref=lanes_ref,
        scene=scene,
        model=model,
        network_file=network_file,
        data=data,
        rules=rules,
        bundle=bundle,
        transit=transit,
    )


def joins_directly(a_pts, b_pts, rules):
    """The game joins two lanes without a connector when the next starts within join_gap_m of where this one ends and
    turns by less than join_turn_deg (traffic session, 2026-12-12)."""
    gap = math.dist(a_pts[-1], b_pts[0])
    turn = _turn(_heading(a_pts[-2], a_pts[-1]), _heading(b_pts[0], b_pts[1]))
    return gap <= rules["join_gap_m"] and turn < rules["join_turn_deg"]


def junction_area(roads, nodes_xy, frame, rules):
    """The modelled carriageway of the roads within reach of the nodes (centre line +- half width, flat caps), joined
    by kerb-return arcs (a closing of the configured radius). Returns (polygon, radius used, ribbons)."""
    reach = unary_union([Point(xy).buffer(rules["area_reach_m"]) for xy in nodes_xy])
    ribbons, classes = [], set()
    for f in roads:
        pts = [frame.to(c) for c in f["geometry"]["coordinates"]]
        if len(pts) < 2:
            continue
        line = LineString(pts)
        if line.distance(reach) > 0:
            continue
        p = f["properties"]
        width = p.get("width") or (p.get("lanes") or 1.5) * 3.1
        ribbons.append(line.buffer(width / 2, cap_style=2, join_style=2))
        classes.add((p.get("highway") or "").replace("_link", ""))
    radii = rules["kerb_radius_m"]
    radius = max([radii.get(c, radii["default"]) for c in classes] or [radii["default"]])
    union = unary_union(ribbons)
    closed = union.buffer(radius, join_style=1).buffer(-radius, join_style=1).union(union)
    return closed.intersection(reach), radius, union.intersection(reach)


def _ring(poly, frame):
    return [[round(v, 7) for v in frame.back(xy)] for xy in poly.exterior.coords]


def _tile_features(bundle, scene, bbox):
    """Roads and buildings of the bundle's tiles that meet bbox (lon/lat)."""
    roads, buildings = [], []
    x0, y0, x1, y1 = bbox
    for tile in scene["tiles"]:
        tx0, ty0, tx1, ty1 = tile["bbox"]
        if tx1 < x0 or tx0 > x1 or ty1 < y0 or ty0 > y1:
            continue
        data = json.loads((bundle / tile["file"]).read_text())
        for f in data.get("geography", []):
            if (
                f["properties"].get("kind") == "road"
                and f["geometry"]["type"] == "LineString"
                and not f["properties"].get("tunnel")
            ):
                roads.append(f)
        for f in data.get("buildings", []):
            if f["geometry"]["type"] == "Polygon":
                buildings.append(f)
    return roads, buildings


def sweep_path(network, con, approach_m=18.0, exit_m=18.0):
    """The front axle's path for an envelope: the approach lane's last metres before the setback, the connector, the
    exit lane's first metres after its end (so the rear of the body is swept too)."""
    a_pts, b_pts = network.line(con["from_"]), network.line(con["to"])
    a_line, b_line = LineString(a_pts), LineString(b_pts)
    start = max(0.0, a_line.length - con["setback"] - approach_m)
    lead = [a_line.interpolate(start + k) for k in range(int(a_line.length - con["setback"] - start))]
    tail = [b_line.interpolate(min(b_line.length, con["end"] + k)) for k in range(1, int(exit_m) + 1)]
    pts = [(p.x, p.y) for p in lead] + list(con["points"]) + [(p.x, p.y) for p in tail]
    out = [pts[0]]
    for q in pts[1:]:
        if math.dist(out[-1], q) > 0.05:
            out.append(q)
    return out, len(lead)


def paved_model(bundle, scene, network, frame, nodes_xy, bbox, rules):
    """What counts as paved around the slice: the junction area (modelled carriageway joined by kerb returns), every
    lane band and the modelled carriageway of the tiles' roads, with 0.25 m of tolerance for the estimated widths; and
    the buildings' footprints."""
    roads, buildings = _tile_features(bundle, scene, bbox)
    area, kerb_radius, ribbons = junction_area(roads, list(nodes_xy.values()), frame, rules)
    area = area.simplify(0.1)
    carriageway = []
    for f in roads:
        pts = [frame.to(c) for c in f["geometry"]["coordinates"]]
        if len(pts) > 1:
            p = f["properties"]
            carriageway.append(
                LineString(pts).buffer(
                    (p.get("width") or (p.get("lanes") or 1.5) * 3.1) / 2, cap_style=2, join_style=2
                )
            )
    carriageway = unary_union(carriageway)
    box_xy = box(*frame.to(bbox[:2]), *frame.to(bbox[2:]))
    bands = []
    for seg, lanes in network.by_segment.items():
        offsets = [l.get("offsetM") or 0.0 for l in lanes]
        ref = lanes[0]
        pts = [frame.to(c) for c in ref["coordinates"]]
        if len(pts) < 2 or not LineString(pts).intersects(box_xy):
            continue
        mid, half = (
            (min(offsets) + max(offsets)) / 2,
            (max(offsets) - min(offsets)) / 2 + rules["half_lane_m"],
        )
        bands.append(
            LineString(lane_centre(dict(ref, offsetM=mid), frame)).buffer(half, cap_style=2, join_style=2)
        )
    lanes_area = unary_union(bands)
    footprints = [Polygon([frame.to(c) for c in f["geometry"]["coordinates"][0]]) for f in buildings]
    footprints = [p if p.is_valid else p.buffer(0) for p in footprints]
    paved = unary_union([area, lanes_area, carriageway]).buffer(0.25)
    return dict(
        area=area,
        kerb_radius=kerb_radius,
        ribbons=ribbons,
        carriageway=carriageway,
        lanes_area=lanes_area,
        paved=paved,
        footprints=footprints,
        roads=roads,
        buildings=buildings,
    )


def finish(stage, log=print):
    """Area, stop lines, envelopes and statuses; returns (file dict, report dict)."""
    rules, network, frame = stage["rules"], stage["network"], stage["frame"]
    bundle, scene = stage["bundle"], stage["scene"]
    nodes_xy = stage["nodes_xy"]
    model = stage["model"]
    area, kerb_radius, ribbons = model["area"], model["kerb_radius"], model["ribbons"]
    paved, footprints, roads, buildings = (
        model["paved"],
        model["footprints"],
        model["roads"],
        model["buildings"],
    )
    added = []
    connectors = []
    for con in stage["connectors"]:
        rings = {}
        outside_m2 = 0.0
        blocked = False
        # swept from the points as written (7 decimals, the connector's own frame), as the game and its export read
        # them; the ring kept in lon/lat, tested in the junction's frame
        written = [[round(v, 7) for v in frame.back(q)] for q in con["points"]]
        own = NorthFrame(*written[0])
        # radiusM: the polyline as written (7 decimals), over 3 m chords as the traffic session measures it
        con["radius"] = chord_radius([own.to(c) for c in written])
        for name, spec in GAME_BODIES.items():
            ring_own, feet = game_envelope([own.to(c) for c in written], spec)
            ring = Polygon([frame.to(own.back(q)) for q in ring_own.exterior.coords])
            rings[name] = ring
            con.setdefault("rings_ll", {})[name] = [
                [round(v, 7) for v in own.back(q)] for q in ring_own.exterior.coords
            ]
            # kerb space: what the body sweeps outside the paved model while its reference point is on the connector
            length = GamePath([own.to(c) for c in written]).length
            on = unary_union([Polygon(c) for m, parts in feet if 0.0 <= m <= length for c in parts])
            on = (
                Polygon([frame.to(own.back(q)) for q in on.exterior.coords])
                if on.geom_type == "Polygon"
                else unary_union(
                    [Polygon([frame.to(own.back(q)) for q in g.exterior.coords]) for g in on.geoms]
                )
            )
            out = on.difference(paved)
            outside_m2 = max(outside_m2, out.area)
            if any(ring.intersection(fp).area > 0.5 for fp in footprints):
                blocked = True
        status = "blocked" if blocked else ("ok" if outside_m2 <= 0.5 else "tight")
        if status == "tight" and outside_m2 > 0.5 and con["node"] in nodes_xy:
            added.append(rings["18"].difference(area))  # kerb space at the junction, Estimated
        con.update(status=status, outside_m2=round(outside_m2, 1), envelopes=rings)
        connectors.append(con)
    area_out = unary_union([area] + added) if added else area
    if area_out.geom_type != "Polygon":
        area_out = max(getattr(area_out, "geoms", [area_out]), key=lambda g: g.area)
    # ring edges: on the modelled carriageway (Estimated from the roads' widths), kerb return or connector space
    ring = list(area_out.exterior.coords)
    edges, k = [], 0
    ribbons_edge = ribbons.buffer(0.2)
    kinds = []
    for a, b in zip(ring, ring[1:]):
        mid = Point((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
        if any(g.buffer(0.2).contains(mid) and not area.buffer(-0.2).contains(mid) for g in added):
            kinds.append(("Estimated", None, "connector space"))
        elif ribbons_edge.contains(mid):
            kinds.append(("Estimated", None, "carriageway"))
        else:
            kinds.append(("Estimated", kerb_radius, "kerb return"))
    while k < len(kinds):
        j = k
        while j + 1 < len(kinds) and kinds[j + 1] == kinds[k]:
            j += 1
        edge = {"from": k, "to": j + 1, "evidence": kinds[k][0], "kind": kinds[k][2]}
        if kinds[k][1]:
            edge["kerbRadiusM"] = kinds[k][1]
        edges.append(edge)
        k = j + 1
    # stop lines on the approach lanes at the junction's nodes that a connector leaves from
    crossings_by_lane = defaultdict(list)
    for c in network.crossings:
        for lid in c.get("lanes", []):
            crossings_by_lane[lid].append(c)
    approaches = []
    for lid in sorted({c["from_"] for c in connectors if network.lanes[c["from_"]]["to"] in nodes_xy}):
        metre, source = stop_line(network, network.lanes[lid], nodes_xy, crossings_by_lane, rules)
        approaches.append({"lane": lid, "stopLineM": metre, "source": source})
        stage["lanes_ref"][lid] = network.lanes[lid]["lengthM"]
    for seq in stage["sequences"].values():
        pass
    # The ring is the carriageway over the whole slice (junction rings, the bands of every way the windows run on,
    # the landmark's deck), the same as the --windows step writes, so no file carries the junction region alone
    # (2026-12-12: a plain write had, and its "outside the carriageway" measured up to 91 m; check c.6 now fails it).
    ways = {p[0] for seq in stage["sequences"].values() for p in seq if p[0] is not None}
    slice_area, edges, _ = carriageway_area(
        bundle, scene, frame, ways, nodes_xy, rules, decks=rules.get("decks", JUNCTION_DECKS), extra=added
    )
    area_out = slice_area
    junction = {
        "id": stage["junction_id"],
        "nodes": sorted(nodes_xy),
        "area": {"ring": _ring(area_out, frame), "edges": edges},
        "islands": [],
        "approaches": approaches,
    }
    out_connectors = []
    for con in connectors:
        pts, m = [], 0.0
        written = [[round(v, 7) for v in frame.back(q)] for q in con["points"]]
        own = NorthFrame(*written[0])
        for i, q in enumerate(written):
            if i:
                m += math.dist(own.to(q), own.to(written[i - 1]))
            pts.append([q[0], q[1], round(m, 2)])
        entry = {
            "id": con["id"],
            "junction": con["junction"],
            "from": con["from_"],
            "to": con["to"],
            "setbackM": round(con["setback"], 2),
            "endM": round(con["end"], 2),
            "radiusM": round(con["radius"], 2) if math.isfinite(con["radius"]) else None,
            "status": con["status"],
            "points": pts,
            "envelope": con["rings_ll"],
        }
        if con["status"] == "blocked":
            entry["needM2"] = con["outside_m2"]
        elif con["outside_m2"] > 0.5:
            entry["kerbSpaceM2"] = con["outside_m2"]  # swept outside the modelled carriageway (Estimated)
        if con["trolleybus"]:
            entry["trolleyWire"] = True
        out_connectors.append(entry)
    lanes = {lid: stage["lanes_ref"][lid] for lid in sorted(stage["lanes_ref"])}
    for c in out_connectors:
        lanes.setdefault(c["from"], network.lanes[c["from"]]["lengthM"])
        lanes.setdefault(c["to"], network.lanes[c["to"]]["lengthM"])
    data = {
        "version": 1,
        "network": stage["network_file"],
        "provenance": {
            "method": "harness/transit_junctions.py (docs/MUNICIPAL.md, stage 1)",
            "timetable": scene["liveTransit"]["file"],
            "match": stage.get("match_key"),
            "evidence": {
                "sequences": "Derived: shipped shape samples on the lane network's way "
                "directions, connected at nodes",
                "connectors": "Derived: Hermite curves between lane centres, searched for "
                "the shortest that reaches a 10 m front-axle radius",
                "envelopes": "Derived: rigid 12 m and articulated 18 m bodies (estimated "
                "dimensions, harness/transit_sweep.py) swept at 0.25 m",
                "area": "Estimated: modelled carriageway widths joined by kerb returns of "
                f"{kerb_radius} m; islands not read in stage 1",
                "stopLines": "Derived from mapped crossings (estimated 4 m depth), else "
                "from the crossing carriageway's modelled half width",
            },
        },
        "lanes": lanes,
        "junctions": [junction],
        "connectors": out_connectors,
        "sequences": stage["sequences"],
        "shapeHashes": stage["hashes"],
    }
    report = dict(
        kerb_radius=kerb_radius,
        area_m2=round(area_out.area, 1),
        added_m2=round(sum(g.area for g in added), 1),
        roads=len(roads),
        buildings=len(buildings),
    )
    return data, report


def write(bundle, data, reference=False, log=print):
    """Store the file beside the bundle (content-hashed name). With `reference`, also reference it from scene.json
    (the previous scene.json kept as scene.json.pre-junctions): that changes the scene's checksum, so the bundle's
    facts must be rebuilt after it; without, the scene entry is returned for whoever adds it."""
    bundle = Path(bundle)
    text = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
    digest = hashlib.sha256(text.encode()).hexdigest()
    name = f"transit-junctions-{digest[:16]}.json"
    (bundle / name).write_text(text)
    entry = {
        "file": name,
        "version": 1,
        "network": data["network"],
        "sha256": digest,
        "bytes": len(text.encode()),
    }
    if not reference:
        return bundle / name, len(text.encode()), len(gzip.compress(text.encode())), entry
    scene_path = bundle / "scene.json"
    backup = bundle / "scene.json.pre-junctions"
    if not backup.exists():
        backup.write_text(scene_path.read_text())
    scene = json.loads(scene_path.read_text())
    previous = (scene.get("transitJunctions") or {}).get("file")
    scene["transitJunctions"] = entry
    scene_path.write_text(
        json.dumps(scene, ensure_ascii=False, allow_nan=False, sort_keys=True, separators=(",", ":")) + "\n"
    )
    if previous and previous != name and (bundle / previous).exists():
        (bundle / previous).unlink()
    return bundle / name, len(text.encode()), len(gzip.compress(text.encode())), entry


# ------------------------------------------------------------------------------------------------ the check


def _wire_tracks(roads, frame):
    """The contact wire pairs' centre lines as the renderer hangs them (street-space.js): over the right-hand lane of
    each served direction, a transit lane where one is on that side."""
    tracks = []
    for f in roads:
        p = f["properties"]
        if not p.get("trolleyWire"):
            continue
        pts = [frame.to(c) for c in f["geometry"]["coordinates"]]
        width = p.get("width") or (p.get("lanes") or 1.5) * 3.1
        lanes = p.get("lanes") or 1
        start, lane = -width / 2, width / lanes
        centre_of = lambda i: start + (i + 0.5) * lane  # noqa: E731
        for d in [d for d in (p.get("trolleyWireDirections") or []) if d in ("forward", "backward")]:
            transit = [i for i in (p.get("transitLanes") or []) if (centre_of(i) > 0) == (d == "forward")]
            index = (
                (max(transit) if d == "forward" else min(transit))
                if transit
                else (lanes - 1 if d == "forward" else 0)
            )
            offset = centre_of(index)
            line = (
                LineString(pts).parallel_offset(abs(offset), "right" if offset > 0 else "left")
                if abs(offset) > 0.01
                else LineString(pts)
            )
            if not line.is_empty:
                tracks.append(line)
    return unary_union(tracks)


GAME_BODIES = {
    "12": dict(length=12.0, width=2.55, joint=False),
    "18": dict(length=18.0, width=2.55, joint=True),
}
JOINT_LIMIT = 0.7
INTEGRATION_STEP = 0.5


def running_gear(spec):
    L = spec["length"]
    pivot, gap = -L * 0.045, 0.83
    if spec["joint"]:
        lead = L / 2 - pivot - gap / 2
        tail = L - lead - gap
        rear = pivot + gap / 2 + min(1.95, lead * 0.22)
        return dict(
            rear=rear,
            base=L / 2 - min(2.42, lead * 0.27) - rear,
            hitch=rear - pivot,
            drawbar=gap / 2 + tail - min(1.95, tail * 0.22),
        )
    rear = -L / 2 + min(1.95, L * 0.22)
    return dict(rear=rear, base=L / 2 - min(2.42, L * 0.27) - rear)


class GamePath:
    """A connector driven as the game exports it: its polyline with 30 m straight lead-in and lead-out along the first
    and last chord; heading at a metre = the heading of the polyline segment there. Metre 0 = the connector's start."""

    def __init__(self, points, lead=30.0):
        (x0, y0), (x1, y1) = points[0], points[1]
        h0 = math.atan2(y1 - y0, x1 - x0)
        (a0, b0), (a1, b1) = points[-2], points[-1]
        h1 = math.atan2(b1 - b0, a1 - a0)
        self.pts = (
            [(x0 - lead * math.cos(h0), y0 - lead * math.sin(h0))]
            + list(points)
            + [(a1 + lead * math.cos(h1), b1 + lead * math.sin(h1))]
        )
        self.cum = _cumulative(self.pts)
        self.lead = lead
        self.length = self.cum[-1] - 2 * lead

    def __call__(self, m):
        # as export-transit-connector-footprints.mjs pathOf: the segment (i-1, i) holding the metre, heading the chord
        # of the neighbouring points i-2 and i+1, so a vertex turns the body over a metre, not at once
        s = m + self.lead
        i = 1
        while i < len(self.pts) - 1 and self.cum[i] < s:
            i += 1
        (ax, ay), (bx, by) = self.pts[i - 1], self.pts[i]
        f = max(0.0, min(1.5, (s - self.cum[i - 1]) / ((self.cum[i] - self.cum[i - 1]) or 1.0)))
        j0, j1 = max(0, i - 2), min(len(self.pts) - 1, i + 1)
        return (
            ax + (bx - ax) * f,
            ay + (by - ay) * f,
            math.atan2(self.pts[j1][1] - self.pts[j0][1], self.pts[j1][0] - self.pts[j0][0]),
        )


def _move(p, d, yaw):
    return (p[0] + d * math.cos(yaw), p[1] + d * math.sin(yaw), yaw)


def _rect(cx, cy, yaw, length, width):
    dx, dy = math.cos(yaw), math.sin(yaw)
    nx, ny = -dy * width / 2, dx * width / 2
    fx, fy = dx * length / 2, dy * length / 2
    return [
        (cx + fx + nx, cy + fy + ny),
        (cx + fx - nx, cy + fy - ny),
        (cx - fx - nx, cy - fy - ny),
        (cx - fx + nx, cy - fy + ny),
    ]


def game_footprints(path, spec, start, end, step=0.25):
    """The game's footprint corners [(metre, [part corners...])] from metre `start` to `end` every `step`."""
    gear = running_gear(spec)
    out = []
    if not spec["joint"]:
        m = start
        while m <= end + 1e-9:
            x, y, yaw = path(m)
            out.append((m, [_rect(x, y, yaw, spec["length"], spec["width"])]))
            m += step
        return out
    L, width = spec["length"], spec["width"]
    pivot = -L * 0.045
    front, rear_len = L / 2 - pivot, L / 2 + pivot

    def hitch_at(m):
        axle = path(m + gear["rear"])
        return axle, _move(axle, -gear["hitch"], axle[2])

    def trailer_step(tail_yaw, prior_hinge, hinge, axle_yaw):
        dx, dn = hinge[0] - prior_hinge[0], hinge[1] - prior_hinge[1]
        first = (dn * math.cos(tail_yaw) - dx * math.sin(tail_yaw)) / gear["drawbar"]
        middle = tail_yaw + first / 2
        change = (dn * math.cos(middle) - dx * math.sin(middle)) / gear["drawbar"]
        proposed = tail_yaw + change
        bend = math.remainder(proposed - axle_yaw, 2 * math.pi)
        return axle_yaw + math.copysign(JOINT_LIMIT, bend) if abs(bend) > JOINT_LIMIT else proposed

    m = start - math.ceil(gear["drawbar"] * 15)
    axle, hinge = hitch_at(m)
    tail_yaw = axle[2]
    samples = {}
    while m <= end + 1e-9:
        m += INTEGRATION_STEP
        axle, nxt = hitch_at(m)
        tail_yaw = trailer_step(tail_yaw, hinge, nxt, axle[2])
        hinge = nxt
        samples[round(m, 3)] = tail_yaw
    sorted(samples)
    m = start
    while m <= end + 1e-9:
        axle, hinge_now = hitch_at(m)
        yaw = axle[2]
        base = math.floor(m / INTEGRATION_STEP) * INTEGRATION_STEP
        before = round(base, 3)
        if abs(m - base) < 1e-9 and before in samples:
            tail = samples[before]
        else:
            _, prior_hinge = hitch_at(base)
            tail = trailer_step(samples.get(before, yaw), prior_hinge, hinge_now, yaw)
        bend = math.remainder(tail - yaw, 2 * math.pi)
        ref = _move(axle, -gear["rear"], yaw)
        dx, dy = math.cos(yaw), math.sin(yaw)
        ryaw = yaw + bend
        rdx, rdy = math.cos(ryaw), math.sin(ryaw)
        f_c = (ref[0] + dx * (pivot + front / 2), ref[1] + dy * (pivot + front / 2))
        r_c = (ref[0] + dx * pivot - rdx * rear_len / 2, ref[1] + dy * pivot - rdy * rear_len / 2)
        out.append((m, [_rect(*f_c, yaw, front, width), _rect(*r_c, ryaw, rear_len, width)]))
        m += step
    return out


def game_envelope(points, spec):
    """The envelope ring of a connector swept by the game's body: from half a body before its start to a full body past
    its end, as the game's export samples it."""
    path = GamePath(points)
    feet = game_footprints(path, spec, -spec["length"] / 2, path.length + spec["length"])
    shape = unary_union([Polygon(c) for _, parts in feet for c in parts]).buffer(0.15).simplify(0.1)
    return (shape if shape.geom_type == "Polygon" else shape.convex_hull), feet


def polyline_radius(points):
    """The smallest circumradius over consecutive points of a 1 m polyline: the radius the game drives on it."""
    best = math.inf
    for a, b, c in zip(points, points[1:], points[2:]):
        area2 = abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]))
        if area2 > 1e-9:
            best = min(best, math.dist(a, b) * math.dist(b, c) * math.dist(a, c) / (2 * area2))
    return best


def chord_radius(points, chord=3.0, step=0.25):
    """The smallest circumradius of points `chord` metres apart along a line, sliding every `step` metres: the measure
    the traffic session applies to the written polyline and to its driven path (criterion 4), so both compare like
    with like."""
    line = LineString(points)
    best, m = math.inf, chord
    while m <= line.length - chord + 1e-9:
        a, b, c = line.interpolate(m - chord), line.interpolate(m), line.interpolate(m + chord)
        area2 = abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x))
        if area2 > 1e-9:
            best = min(best, a.distance(b) * b.distance(c) * a.distance(c) / (2 * area2))
        m += step
    return best


def window_footprints(samples, spec, frame):
    """The game's footprints along one window's composite path as the traffic session exports it
    (export-transit-window-paths.mjs: [m, lon, lat, yaw, tag] every 0.25 m from 100 m before the window, yaw as the
    game has it): rigid centre at the sample; articulated powered axle at the sample of m + gear.rear, the trailer
    integrated from the first sample, so it arrives still swinging from the corner before. Returns
    [(m, tag, [part corners...])] in `frame` metres."""
    gear = running_gear(spec)
    xs = [frame.to((s[1], s[2])) for s in samples]
    m0, step = samples[0][0], (samples[1][0] - samples[0][0]) if len(samples) > 1 else 0.25

    def at(m):
        f = (m - m0) / step
        i = max(0, min(len(samples) - 2, int(math.floor(f))))
        t = max(0.0, min(1.0, f - i))
        (x0, y0), (x1, y1) = xs[i], xs[i + 1]
        y_a, y_b = samples[i][3], samples[i + 1][3]
        return (x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, y_a + math.remainder(y_b - y_a, 2 * math.pi) * t)

    out = []
    if not spec["joint"]:
        for s, (x, y) in zip(samples, xs):
            out.append((s[0], s[4], [_rect(x, y, s[3], spec["length"], spec["width"])]))
        return out
    L, width = spec["length"], spec["width"]
    pivot = -L * 0.045
    front, rear_len = L / 2 - pivot, L / 2 + pivot

    def hitch_at(m):
        axle = at(m + gear["rear"])
        return axle, _move(axle, -gear["hitch"], axle[2])

    axle, hinge = hitch_at(m0)
    tail = axle[2]
    grid_m, grid_hinge, grid_tail = m0, hinge, tail

    def step_tail(tail_yaw, prior_hinge, hinge, axle_yaw):
        dx, dn = hinge[0] - prior_hinge[0], hinge[1] - prior_hinge[1]
        first = (dn * math.cos(tail_yaw) - dx * math.sin(tail_yaw)) / gear["drawbar"]
        middle = tail_yaw + first / 2
        proposed = tail_yaw + (dn * math.cos(middle) - dx * math.sin(middle)) / gear["drawbar"]
        bend = math.remainder(proposed - axle_yaw, 2 * math.pi)
        return axle_yaw + math.copysign(JOINT_LIMIT, bend) if abs(bend) > JOINT_LIMIT else proposed

    for s in samples:
        m = s[0]
        while grid_m + INTEGRATION_STEP <= m + 1e-9:
            grid_m += INTEGRATION_STEP
            a2, h2 = hitch_at(grid_m)
            grid_tail = step_tail(grid_tail, grid_hinge, h2, a2[2])
            grid_hinge = h2
        axle, hinge = hitch_at(m)
        yaw = axle[2]
        tail = grid_tail if abs(m - grid_m) < 1e-9 else step_tail(grid_tail, grid_hinge, hinge, yaw)
        bend = math.remainder(tail - yaw, 2 * math.pi)
        ref = _move(axle, -gear["rear"], yaw)
        dx, dy = math.cos(yaw), math.sin(yaw)
        ryaw = yaw + bend
        rdx, rdy = math.cos(ryaw), math.sin(ryaw)
        f_c = (ref[0] + dx * (pivot + front / 2), ref[1] + dy * (pivot + front / 2))
        r_c = (ref[0] + dx * pivot - rdx * rear_len / 2, ref[1] + dy * pivot - rdy * rear_len / 2)
        out.append((m, s[4], [_rect(*f_c, yaw, front, width), _rect(*r_c, ryaw, rear_len, width)]))
    return out


def _width_evidence(p):
    """How a road ribbon's width was set (harness/street_space.py): a mapped width or lane count is Observed, a nominal
    width by class Estimated."""
    from .street_space import CLASS_WIDTH

    width, lanes, highway = p.get("width"), p.get("lanes"), p.get("highway") or ""
    if lanes and width is not None and any(abs(width - (lanes * 3.2 + k * 1.45)) < 0.05 for k in range(3)):
        return "Observed (lanes)"
    nominal = CLASS_WIDTH.get(highway, 3.5 if highway.endswith("_link") else 4.5)
    if not lanes and width is not None and any(abs(width - (nominal + k * 1.45)) < 0.05 for k in range(3)):
        return "Estimated (nominal by class)"
    return "Observed (width)"


def carriageway_area(bundle, scene, frame, ways, nodes_xy, rules, decks=None, extra=()):
    """The area that "outside" is measured against everywhere in the slice (reviewer, 04:31): the junction rings
    (modelled carriageway joined by kerb returns) and, between them, the carriageway band of every way the windows run
    on, from the widths the street ribbons are drawn with; on a landmark deck, the deck's carriageway as the landmark
    draws it. Returns (polygon, edges, sources)."""
    ll = [frame.back(xy) for xy in nodes_xy.values()]
    bbox = (
        min(p[0] for p in ll) - 0.004,
        min(p[1] for p in ll) - 0.004,
        max(p[0] for p in ll) + 0.004,
        max(p[1] for p in ll) + 0.004,
    )
    roads, _ = _tile_features(bundle, scene, bbox)
    junction, kerb_radius, _ = junction_area(roads, list(nodes_xy.values()), frame, rules)
    bands, sources = [], []
    for f in roads:
        p = f["properties"]
        if p.get("osmId") not in ways or p.get("bridge"):
            continue
        pts = [frame.to(c) for c in f["geometry"]["coordinates"]]
        if len(pts) > 1:
            band = LineString(pts).buffer(
                (p.get("width") or (p.get("lanes") or 1.5) * 3.1) / 2, cap_style=2, join_style=2
            )
            bands.append((band, _width_evidence(p)))
    # landmark decks: the carriageway the landmark draws (configured width about the deck axis, inside the outline)
    for deck in decks or []:
        tiles = [t for t in scene["tiles"]]
        for t in tiles:
            tx0, ty0, tx1, ty1 = t["bbox"]
            if tx1 < bbox[0] or tx0 > bbox[2] or ty1 < bbox[1] or ty0 > bbox[3]:
                continue
            for f in json.loads((bundle / t["file"]).read_text()).get("geography", []):
                if f.get("id") == deck["outline"] and f["geometry"]["type"] == "Polygon":
                    outline = Polygon([frame.to(c) for c in f["geometry"]["coordinates"][0]])
                    axis = LineString([frame.to(c) for c in f["properties"]["deck_axis"]])
                    band = axis.buffer(deck["width_m"] / 2, cap_style=2, join_style=2).intersection(outline)
                    bands.append(
                        (
                            band,
                            f"Observed (landmark deck: {deck['width_m']} m carriageway about the deck "
                            f"axis, {deck['source']})",
                        )
                    )
                    sources.append(deck["source"])
    bands += [(g, "Estimated (connector space)") for g in extra]
    area = unary_union([junction] + [b for b, _ in bands]).simplify(0.1)
    if area.geom_type != "Polygon":
        area = max(area.geoms, key=lambda g: g.area)
    ring = list(area.exterior.coords)
    kinds = []
    for a, b in zip(ring, ring[1:]):
        mid = Point((a[0] + b[0]) / 2, (a[1] + b[1]) / 2)
        hit = next((ev for band, ev in bands if band.boundary.distance(mid) < 0.25), None) if bands else None
        kinds.append((hit or "Estimated (kerb return)", None if hit else kerb_radius))
    edges, k = [], 0
    while k < len(kinds):
        j = k
        while j + 1 < len(kinds) and kinds[j + 1] == kinds[k]:
            j += 1
        evidence, radius = kinds[k]
        edge = {"from": k, "to": j + 1, "evidence": evidence.split(" ")[0], "kind": evidence}
        if radius:
            edge["kerbRadiusM"] = radius
        edges.append(edge)
        k = j + 1
    return area, edges, kerb_radius


def apply_windows(bundle, data, windows_path, log=print):
    """v3.1: the envelopes that decide the pass, from the traffic session's export of each window's composite path
    (100 m of today's path before it): per connector, the union of every window's footprints (the game's rig, both
    bodies) while the reference point is on it, with the per-connector design sweep; the design sweep stays as
    "designEnvelope". Statuses and kerb space follow the window sweep. Connectors themselves are unchanged."""
    bundle = Path(bundle)
    scene = json.loads((bundle / "scene.json").read_text())
    exported = json.loads(Path(windows_path).read_text())
    junction = data["junctions"][0]
    frame = NorthFrame(*junction["area"]["ring"][0])
    network_data = json.loads((bundle / data["network"]).read_text())
    nodes = set(junction["nodes"])
    network = Network(network_data, frame)
    network.by_segment = defaultdict(list)
    ways_at = defaultdict(set)
    for l in network_data["lanes"]:
        network.by_segment[segment_key(l)].append(l)
        ways_at[l["from"]].add(segment_key(l)[0])
        ways_at[l["to"]].add(segment_key(l)[0])
    network.degree = {n: len(w) for n, w in ways_at.items()}
    ll = [p[:2] for c in data["connectors"] for p in c["points"]]
    bbox = (min(p[0] for p in ll) - 0.0008, min(p[1] for p in ll) - 0.0006, max(p[0] for p in ll) + 0.0008, max(p[1] for p in ll) + 0.0006)
    nodes_xy = {}
    for l in network_data["lanes"]:
        for end, c in (("from", l["coordinates"][0]), ("to", l["coordinates"][-1])):
            if l[end] in nodes:
                nodes_xy[l[end]] = frame.to(c)
    model = paved_model(bundle, scene, network, frame, nodes_xy, bbox, DEFAULTS)
    ways = {p[0] for seq in data["sequences"].values() for p in seq if p[0] is not None}
    area, edges, kerb_radius = carriageway_area(bundle, scene, frame, ways, nodes_xy, DEFAULTS, decks=JUNCTION_DECKS)
    junction["area"] = {"ring": _ring(area, frame), "edges": edges}
    model["area"] = area
    model["paved"] = area.buffer(0.25)  # "outside" = off the carriageway; 0.25 m for the estimated widths
    model["frame"] = frame  # the frame the model's geometry is in (the ring's first point changes with the ring)
    pieces = defaultdict(lambda: defaultdict(list))
    missing = [k for k in data["sequences"] if k not in exported["windows"]]
    for key, w in exported["windows"].items():
        for body, spec in GAME_BODIES.items():
            for m, tag, parts in window_footprints(w["samples"], spec, frame):
                if tag.startswith("c:"):
                    pieces[tag][body] += [Polygon(c) for c in parts]
    changed = 0
    for c in data["connectors"]:
        design = c.get("designEnvelope") or c["envelope"]
        c["designEnvelope"] = design
        rings, outside = {}, 0.0
        for body in GAME_BODIES:
            swept = unary_union(pieces[c["id"]][body]) if pieces[c["id"]][body] else None
            ring = Polygon([frame.to(q) for q in design[body]])
            if swept is not None:
                outside = max(outside, swept.difference(model["paved"]).area)
                ring = unary_union([ring, swept]).buffer(0.15).simplify(0.1)
                if ring.geom_type != "Polygon":
                    ring = ring.convex_hull
            rings[body] = _ring(ring, frame)
        c["envelope"] = rings
        blocked = any(Polygon([frame.to(q) for q in rings["18"]]).intersection(fp).area > 0.5 for fp in model["footprints"])
        status = "blocked" if blocked else ("ok" if outside <= 0.5 else "tight")
        changed += status != c["status"]
        c["status"] = status
        c.pop("kerbSpaceM2", None)
        c.pop("needM2", None)
        if status == "blocked":
            c["needM2"] = round(outside, 1)
        elif outside > 0.5:
            c["kerbSpaceM2"] = round(outside, 1)
    data["provenance"]["evidence"]["envelopes"] = (
        "Derived: the game's rig (ported from transit-footprints.js) swept along each window's composite path as the "
        "traffic session exports it, 100 m of today's path before the window, unioned with the per-connector design "
        f"sweep ({Path(windows_path).name}); designEnvelope: the per-connector sweep alone, design data")
    log(f"transit-junctions: window sweep from {Path(windows_path).name}: {len(exported['windows'])} windows, "
        f"{len(missing)} of the file's not in the export; {changed} statuses changed")
    return data, model


def outside_area_report(data, model, windows_path, log=print):
    """In-game corners (window sweep) per connector: outside the window-swept rings (decides the pass: must be 0),
    outside the carriageway area, and outside the lane bands (the stricter "between lanes" figure), in metres."""
    junction = data["junctions"][0]
    frame = model.get("frame") or NorthFrame(*junction["area"]["ring"][0])
    exported = json.loads(Path(windows_path).read_text())
    area = Polygon([frame.to(q) for q in junction["area"]["ring"]])
    bands = model["lanes_area"]
    off_area, off_bands = defaultdict(float), defaultdict(float)
    swept_out = 0
    rings = {c["id"]: {b: Polygon([frame.to(q) for q in c["envelope"][b]]).buffer(0.02) for b in GAME_BODIES}
             for c in data["connectors"]}
    for key, w in exported["windows"].items():
        for body, spec in GAME_BODIES.items():
            for m, tag, parts in window_footprints(w["samples"], spec, frame):
                if not tag.startswith("c:") or tag not in rings:
                    continue
                for part in parts:
                    for q in part:
                        p = Point(q)
                        if not rings[tag][body].contains(p):
                            swept_out += 1
                        # distance to the polygon itself: 0 inside, else to the nearest boundary, holes included
                        off_area[(tag, body)] = max(off_area[(tag, body)], area.distance(p))
                        off_bands[(tag, body)] = max(off_bands[(tag, body)], bands.distance(p))
    log(f"  envelope (decides the pass): {swept_out} in-game corners outside the window-swept rings")
    places = sorted((k for k in set(off_area) | set(off_bands) if max(off_area.get(k, 0), off_bands.get(k, 0)) > 0.05),
                    key=lambda k: -max(off_area.get(k, 0), off_bands.get(k, 0)))
    log(f"  in-game corners per place: outside the carriageway / outside the lane bands (m), {len(places)} places:")
    for tag, body in places:
        log(f"    {off_area.get((tag, body), 0):5.2f} / {off_bands.get((tag, body), 0):5.2f}  {body} m  {tag}")
    return swept_out, off_area
