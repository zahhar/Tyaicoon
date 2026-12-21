# SPDX-License-Identifier: GPL-3.0-or-later
"""Map-match the timetable feed's shapes onto the network a bus or trolleybus may drive (docs/MUNICIPAL.md).

A feed shape is a polyline drawn by the publisher: sparse at bends and interchanges, so a vehicle that follows it
cuts corners and leaves the drawn carriageway (chords 50-70 m off the road at the largest places). This stage
replaces each shape with the route along OpenStreetMap ways that best explains it (a hidden Markov model: candidate
positions on nearby ways, emission by distance, transition by the difference between the network route and the
straight step), recorded as Derived with the feed's sha256 and the OSM snapshot. Global open data only: any city
with OSM and a GTFS feed gets it.

The network is the public-service one, not the car one: busways and guideways, `psv`/`bus`/`trolleybus` access over a
general `access=no`, `oneway:psv`/`oneway:bus` and contraflow bus lanes, and turn restrictions that apply to buses.
Where no route explains a stretch (a way missing from OSM, a depot yard), the feed's own geometry is kept for that
stretch and reported.
"""

import heapq
import json
import math
from collections import Counter, defaultdict
from pathlib import Path

from shapely.geometry import LineString, Point
from shapely.ops import substring
from shapely.strtree import STRtree

from .geo import NorthFrame
from .stages import Pipeline
from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR, cumulative as _cumulative

DEFAULTS = dict(
    step_m=20.0,
    radius_m=35.0,
    candidates=6,
    sigma_m=8.0,
    beta_m=12.0,
    uturn_penalty_m=150.0,
    reach_factor=2.5,
    reach_extra_m=200.0,
    min_reach_m=60.0,
    bridge_m=200.0,
)
PSV_HIGHWAYS = {
    "motorway",
    "motorway_link",
    "trunk",
    "trunk_link",
    "primary",
    "primary_link",
    "secondary",
    "secondary_link",
    "tertiary",
    "tertiary_link",
    "unclassified",
    "residential",
    "living_street",
    "service",
    "road",
    "busway",
    "bus_guideway",
    "pedestrian",
}
DENIED = {"no", "private", "customers", "permit", "agricultural", "forestry", "delivery", "destination"}
ALLOWED = {"yes", "designated", "permissive", "official", "public"}
PSV_KEYS = ("psv", "bus", "trolleybus")


def psv_directions(tags, opened=False):
    """(forward, backward) for a bus or trolleybus on a way with these OSM tags. A way carrying trolleybus wires is
    open to public transport whatever its general access (Derived: the wires show a route uses it), unless public
    transport is excluded explicitly; `opened` (a curated override in the city configuration) opens it outright."""
    highway = tags.get("highway")
    if highway not in PSV_HIGHWAYS or tags.get("area") == "yes":
        return False, False
    special = highway in {"busway", "bus_guideway"}
    allowed = highway != "pedestrian"
    for key in ("access", "vehicle", "motor_vehicle") + PSV_KEYS:
        value = tags.get(key)
        if value in DENIED:
            allowed = False
        if value in ALLOWED:
            allowed = True
    if special:
        allowed = not any(tags.get(k) in DENIED for k in PSV_KEYS)
    if tags.get("trolley_wire") in {"yes", "forward", "backward"} and not any(
        tags.get(k) in DENIED for k in PSV_KEYS
    ):
        allowed = True
    if opened:
        allowed = True
    if not allowed:
        return False, False
    default = "yes" if tags.get("junction") == "roundabout" or highway.split("_")[0] == "motorway" else "no"
    oneway = tags.get("oneway", default)
    for key in ("oneway:psv", "oneway:bus", "oneway:trolleybus"):
        oneway = tags.get(key, oneway)
    forward, backward = oneway != "-1", oneway not in {"yes", "1", "true"}
    # A contraflow bus lane opens the closed direction.
    contraflow = (
        tags.get("busway") == "opposite_lane"
        or tags.get("busway:left") == "opposite_lane"
        or tags.get("busway:right") == "opposite_lane"
        or any(tags.get(f"lanes:{k}:backward", "0") not in ("0", "") for k in PSV_KEYS)
        or any("designated" in tags.get(f"{k}:lanes:backward", "") for k in PSV_KEYS)
    )
    if contraflow and not backward:
        backward = True
    for direction in ("forward", "backward"):
        for key in ("access", "vehicle", "motor_vehicle") + PSV_KEYS:
            value = tags.get(f"{key}:{direction}")
            if value in DENIED or value in ALLOWED:
                if direction == "forward":
                    forward = value in ALLOWED
                else:
                    backward = value in ALLOWED
    return forward, backward


def psv_restriction(tags):
    """'no' or 'only' when a restriction relation applies to buses, else None."""
    if tags.get("type") != "restriction":
        return None
    exceptions = set(tags.get("except", "").split(";"))
    if exceptions & {"psv", "bus", "trolleybus"}:
        return None
    value = next(
        (tags[k] for k in ("restriction:bus", "restriction:psv", "restriction:trolleybus") if k in tags), None
    )
    value = value or tags.get("restriction")
    if not value or not value.startswith(("no_", "only_")):
        return None
    return value.split("_")[0]


class Graph:
    """Directed public-service network in local metres. Edges are single OSM segments between consecutive nodes."""

    def __init__(self, frame):
        self.frame = frame
        self.xy = {}
        self.out = defaultdict(list)  # node -> [(edge index)]
        self.edges = []  # (a, b, way, length)
        # String keys keep the graph hashable by the stage registry (canonical JSON): "from|via|to" and "from|via".
        self.restrictions = {}  # "from_way|via|to_way" -> 'no'
        self.only = defaultdict(set)  # "from_way|via" -> allowed to_ways
        self.opened = (
            Counter()
        )  # ways closed by their general access but opened: by trolley wire, by configuration
        # The same ways listed (id, highway, service, name), so one OSM note or changeset can be proposed later.
        self.opened_ways = defaultdict(list)
        self.bounds = (
            None  # (west, south, east, north): the graph ends here; shapes beyond keep the feed geometry
        )

    def add_way(self, way, refs, coords, forward, backward):
        for ref, c in zip(refs, coords):
            self.xy[ref] = self.frame.to(c)
        for a, b in zip(refs, refs[1:]):
            if a == b:
                continue
            length = math.dist(self.xy[a], self.xy[b])
            if forward:
                self.out[a].append(len(self.edges))
                self.edges.append((a, b, way, length))
            if backward:
                self.out[b].append(len(self.edges))
                self.edges.append((b, a, way, length))

    def add_restriction(self, from_way, via, to_way, kind):
        if kind == "only":
            self.only[f"{from_way}|{via}"].add(to_way)
        else:
            self.restrictions[f"{from_way}|{via}|{to_way}"] = "no"

    def turn_allowed(self, from_way, via, to_way):
        if f"{from_way}|{via}|{to_way}" in self.restrictions:
            return False
        only = self.only.get(f"{from_way}|{via}")
        return not only or to_way in only or to_way == from_way


class SegmentIndex:
    """Nearby directed edges of a graph (kept apart from the graph, which a stage reads without changing)."""

    def __init__(self, graph):
        self.graph = graph
        self.lines = [LineString([graph.xy[a], graph.xy[b]]) for a, b, _, _ in graph.edges]
        self.tree = STRtree(self.lines)

    def near(self, xy, radius):
        pt = Point(xy)
        found = []
        for i in self.tree.query(pt, predicate="dwithin", distance=radius):
            length = self.graph.edges[int(i)][3]
            line = self.lines[int(i)]
            t = line.project(pt) / length if length else 0.0
            p = line.interpolate(t * length)
            found.append((float(pt.distance(p)), int(i), min(1.0, max(0.0, t)), (p.x, p.y)))
        return found


def read_osm_graph(path, frame, bounds, open_ways=()):
    """The public-service network of an OSM extract inside bounds (west, south, east, north). `open_ways`: OSM way
    IDs opened to public transport by the city configuration (each with its reason there)."""
    import osmium

    west, south, east, north = bounds
    graph = Graph(frame)
    graph.bounds = tuple(bounds)
    open_ways = set(open_ways)
    pending = []
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations("flex_mem")
        .with_filter(osmium.filter.KeyFilter("highway", "type"))
    )
    for obj in processor:
        if obj.is_way():
            tags = dict(obj.tags)
            if "highway" not in tags:
                continue
            closed = psv_directions(tags) == (False, False)
            forward, backward = psv_directions(tags, opened=obj.id in open_ways)
            if not (forward or backward):
                continue
            reason = None
            if obj.id in open_ways and closed:
                reason = "configuration"
            elif tags.get("trolley_wire") and any(
                tags.get(k) in DENIED for k in ("access", "vehicle", "motor_vehicle")
            ):
                reason = "trolley wire"
            if reason:
                graph.opened[reason] += 1
                graph.opened_ways[reason].append(
                    dict(
                        id=obj.id,
                        **{
                            k: tags[k]
                            for k in ("highway", "service", "access", "motor_vehicle", "name")
                            if k in tags
                        },
                    )
                )
            nodes = list(obj.nodes)
            if not all(n.location.valid() for n in nodes):
                continue
            coords = [(n.lon, n.lat) for n in nodes]
            xs, ys = zip(*coords)
            if min(xs) > east or max(xs) < west or min(ys) > north or max(ys) < south:
                continue
            graph.add_way(obj.id, [n.ref for n in nodes], coords, forward, backward)
        elif obj.is_relation():
            tags = dict(obj.tags)
            kind = psv_restriction(tags)
            if not kind:
                continue
            members = list(obj.members)
            origins = [m.ref for m in members if m.role == "from" and m.type == "w"]
            ends = [m.ref for m in members if m.role == "to" and m.type == "w"]
            vias = [m.ref for m in members if m.role == "via" and m.type == "n"]
            if len(vias) == 1:
                pending.extend((o, vias[0], e, kind) for o in origins for e in ends)
    for o, via, e, kind in pending:
        if via in graph.xy:
            graph.add_restriction(o, via, e, kind)
    return graph


class Router:
    """Turn-aware bounded shortest paths over (node, incoming way) states, cached per start state."""

    def __init__(self, graph, rules):
        self.graph, self.rules = graph, rules
        self.index = SegmentIndex(graph)
        self.cache = {}

    def reach(self, node, way, came, limit):
        """From `node`, entered along `way` from `came`: costs and predecessors of every state within `limit`."""
        key = (node, way, came)
        hit = self.cache.get(key)
        if hit and hit[0] >= limit:
            return hit[1]
        graph, penalty = self.graph, self.rules["uturn_penalty_m"]
        start = (node, way)
        dist, pred = {start: 0.0}, {start: None}
        heap = [(0.0, node, way, came)]
        while heap:
            d, n, w, previous = heapq.heappop(heap)
            if d > dist.get((n, w), math.inf):
                continue
            for e in graph.out.get(n, ()):
                _, b, ew, length = graph.edges[e]
                if w is not None and ew != w and not graph.turn_allowed(w, n, ew):
                    continue
                nd = d + length + (penalty if b == previous and len(graph.out.get(n, ())) > 1 else 0.0)
                state = (b, ew)
                if nd <= limit and nd < dist.get(state, math.inf):
                    dist[state] = nd
                    pred[state] = (n, w, e)
                    heapq.heappush(heap, (nd, b, ew, n))
        at = defaultdict(list)
        for (n, w), d in dist.items():
            at[n].append((w, d))
        result = (pred, at)
        if len(self.cache) > 100000:
            self.cache.clear()
        self.cache[key] = (limit, result)
        return result

    def route(self, c, d, limit):
        """Network distance and edges from candidate c to candidate d (each (edge, t)); None when out of reach."""
        graph = self.graph
        ce, ct = c
        de, dt = d
        a, b, cw, cl = graph.edges[ce]
        u, _, dw, dl = graph.edges[de]
        if ce == de and dt >= ct - 1e-6:
            return (dt - ct) * cl, []
        pred, at = self.reach(b, cw, a, limit)
        best, state = math.inf, None
        for w, value in at.get(u, ()):
            if (w == dw or graph.turn_allowed(w, u, dw)) and value < best:
                best, state = value, (u, w)
        if state is None:
            return None
        edges = []
        while pred[state] is not None:
            n, w, e = pred[state]
            edges.append(e)
            state = (n, w)
        return (1.0 - ct) * cl + best + dt * dl, edges[::-1]


def despike(points, max_leg=60.0, min_turn_deg=150.0):
    """Drops vertices where the shape turns back on itself with one leg shorter than max_leg (a feed shape that runs
    past a stop pole and back to it). Returns the points and the number dropped."""
    points, dropped = list(points), 0
    changed = True
    while changed and len(points) > 2:
        changed = False
        for i in range(1, len(points) - 1):
            a, b, c = points[i - 1], points[i], points[i + 1]
            ab, bc = math.dist(a, b), math.dist(b, c)
            if ab == 0 or bc == 0 or min(ab, bc) > max_leg:
                continue
            cosine = ((b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])) / (ab * bc)
            if cosine <= math.cos(math.radians(min_turn_deg)):
                del points[i]
                dropped += 1
                changed = True
                break
    return points, dropped


def reversals(points, max_leg=30.0, min_turn_deg=150.0):
    """Places where a path turns back on itself: its heading changes by more than min_turn_deg within max_leg metres
    of travel, at one sharp vertex or over several (a U through a short leg). Returns the vertex index where each such
    turn starts, one per turn."""
    headings, lengths = [], []
    for a, b in zip(points, points[1:]):
        lengths.append(math.dist(a, b))
        headings.append(math.atan2(b[1] - a[1], b[0] - a[0]) if lengths[-1] > 1e-6 else None)
    limit = math.cos(math.radians(min_turn_deg))
    out, resume = [], 0
    for k in range(len(headings) - 1):
        if k < resume or headings[k] is None:
            continue
        travel = 0.0
        for l in range(k + 1, len(headings)):
            if travel > max_leg:
                break
            if headings[l] is not None and math.cos(headings[l] - headings[k]) <= limit:
                out.append(k + 1)
                resume = l  # one turn, however many vertices it takes
                break
            travel += lengths[l]
    return out


def excursions(points, reach=60.0, back=2.0):
    """Out-and-back stretches: the path leaves a point and comes back within `back` metres of it after at most
    `reach` metres of travel. Returns (start index, end index) pairs."""
    cumulative = [0.0]
    for a, b in zip(points, points[1:]):
        cumulative.append(cumulative[-1] + math.dist(a, b))
    out, i = [], 0
    while i < len(points) - 2:
        found = None
        for j in range(i + 2, len(points)):
            if cumulative[j] - cumulative[i] > reach:
                break
            if math.dist(points[i], points[j]) <= back and cumulative[j] - cumulative[i] > 2 * back:
                found = j
        if found:
            out.append((i, found))
            i = found
        else:
            i += 1
    return out


def retraces(points, back=1.0, low=2.0, high=30.0):
    """Places where a path comes back within `back` metres of a point after `low`-`high` metres of travel (the
    transit carriageway gate's definition of an out-and-back). Returns vertex indices."""
    cumulative = [0.0]
    for a, b in zip(points, points[1:]):
        cumulative.append(cumulative[-1] + math.dist(a, b))
    out = []
    for i in range(len(points)):
        for j in range(i + 2, len(points)):
            travel = cumulative[j] - cumulative[i]
            if travel > high:
                break
            if travel >= low and math.dist(points[i], points[j]) <= back:
                out.append(i)
                break
    return out


def remove_excursions(points, reach=60.0, back=2.0):
    """The path with its out-and-back stretches cut (a matched route that dips into a driveway and returns),
    repeated until none is left: cutting one can join the two sides of another, nested one."""
    total = 0
    for _ in range(20):
        cuts = excursions(points, reach, back)
        if not cuts:
            break
        keep, last = [], 0
        for i, j in cuts:
            keep.extend(points[last : i + 1])
            last = j + 1
        keep.extend(points[last:])
        points, total = keep, total + len(cuts)
    return points, total


# A fold: the heading turns by more than FOLD_TURN_DEG within FOLD_WITHIN_M of travel. Turning 150 degrees within
# 10 m is a path radius under about 3-4 m, below the turning circle of any bus (a 12 m bus needs about 9-10 m at the
# front axle, an articulated one the same or more): no vehicle can drive it, and an articulated body folds on it. A
# roundabout ring (6-7 m radius on the OSM centre line) or a turning loop turns as far but over more than 10 m, so
# it is a turn, reported, not a fold. Set from the geometry, not tuned by counts: do not change it per city.
FOLD_TURN_DEG = 150.0
FOLD_WITHIN_M = 10.0


def mid_route_reversals_30(points, end_m=80.0):
    """Turns over 150 degrees within 30 m more than `end_m` from both ends (rings, loops: reported, not refused)."""
    cumulative = [0.0]
    for a, b in zip(points, points[1:]):
        cumulative.append(cumulative[-1] + math.dist(a, b))
    return [i for i in reversals(points) if min(cumulative[i], cumulative[-1] - cumulative[i]) >= end_m]


def folds(points):
    """Vertex indices where the path folds (FOLD_TURN_DEG within FOLD_WITHIN_M)."""
    return reversals(points, max_leg=FOLD_WITHIN_M, min_turn_deg=FOLD_TURN_DEG)


def mid_route_folds(points, end_m=80.0):
    """Folds more than `end_m` from both ends of the path (a terminus turn is not mid-route)."""
    cumulative = [0.0]
    for a, b in zip(points, points[1:]):
        cumulative.append(cumulative[-1] + math.dist(a, b))
    return [i for i in folds(points) if min(cumulative[i], cumulative[-1] - cumulative[i]) >= end_m]


STOP_MATCH_M = 70.0  # match_calls_hinted takes a stop up to 70 m from the shape: a call's reach


def apex_cut(points, stops=(), median=None, reach=80.0, near=8.0, end_m=80.0):
    """Cut a spike at a fold: from the apex, follow the way back while it stays within `near` metres of the way out
    (within `reach` metres of the apex) and join the last such point to the way out, dropping the spike.
    Not cut, and returned as kept: a spike that carries a stop call (a stop projects onto the cut stretch within
    STOP_MATCH_M) or whose apex lies within STOP_MATCH_M of a stop (a stub served mid-route), and a U-turn whose two
    legs lie on different one-way ways (`median(p, q)`: the two carriageways of a dual carriageway, turning at a
    median opening). A cut is kept only if it leaves fewer mid-route folds.
    Returns (points, cuts, kept) with kept as [(x, y, reason)]."""
    cuts, kept, skipped = 0, [], set()
    for _ in range(50):
        candidates = [i for i in mid_route_folds(points, end_m) if tuple(points[i]) not in skipped]
        if not candidates:
            break
        i = candidates[0]
        cumulative = [0.0]
        for a, b in zip(points, points[1:]):
            cumulative.append(cumulative[-1] + math.dist(a, b))
        whole = LineString(points)
        leg_start = max(0.0, cumulative[i] - reach)
        out_leg = substring(whole, leg_start, cumulative[i])
        b = None
        for j in range(i + 1, len(points)):
            if (
                cumulative[j] - cumulative[i] > reach
                or out_leg.length == 0
                or out_leg.distance(Point(points[j])) > near
            ):
                break
            b = j
        if b is None:
            skipped.add(tuple(points[i]))
            continue
        start_m = leg_start + out_leg.project(Point(points[b]))
        join = whole.interpolate(start_m)
        ai = max(k for k in range(i + 1) if cumulative[k] <= start_m + 1e-9)
        end_m_cut = cumulative[b]
        reason = None
        for stop in stops:
            sp = Point(stop)
            if math.dist(stop, points[i]) <= STOP_MATCH_M:
                reason = "stop near the apex"
                break
            if whole.distance(sp) <= STOP_MATCH_M and start_m - 1 <= whole.project(sp) <= end_m_cut + 1:
                reason = "stop call on the spike"
                break
        if reason is None and median is not None:
            out_mid = out_leg.interpolate(max(0.0, out_leg.length - 5.0))
            back_mid = LineString(points[i : b + 1]).interpolate(min(5.0, cumulative[b] - cumulative[i]))
            if median((out_mid.x, out_mid.y), (back_mid.x, back_mid.y)):
                reason = "U-turn between the carriageways of a dual carriageway"
        if reason:
            kept.append((points[i][0], points[i][1], reason))
            skipped.add(tuple(points[i]))
            continue
        candidate = (
            points[: ai + 1]
            + ([(join.x, join.y)] if math.dist(points[ai], (join.x, join.y)) > 0.05 else [])
            + points[b:]
        )
        if len(mid_route_folds(candidate, end_m)) >= len(candidates) + len(skipped & set(map(tuple, points))):
            skipped.add(tuple(points[i]))
            continue
        points, cuts = candidate, cuts + 1
    return points, cuts, kept


def _heading_at(line, m):
    """The line's heading at metre m (over 2 m)."""
    a, b = line.interpolate(max(0.0, m - 1.0)), line.interpolate(min(line.length, m + 1.0))
    return math.atan2(b.y - a.y, b.x - a.x)


def _path_heading(path, k):
    """The path's heading arriving at vertex k (leaving it, at the start), over a segment of 0.5 m or more: at a
    turn's apex, the way it came, so the apex is placed on the line's way out."""
    for a, b in ((k - 1, k), (k, k + 1)):
        if a >= 0 and b < len(path) and math.dist(path[a], path[b]) >= 0.5:
            return math.atan2(path[b][1] - path[a][1], path[b][0] - path[a][0])
    return None


def chord_turn(line, s, leg, slide=5.0):
    """How far a line turns at metre s: the heading change between the chord `leg` metres into a point and the chord
    `leg` metres out of it, the most over points within `slide` metres of s. Degrees."""
    best = 0.0
    for k in range(-int(slide), int(slide) + 1):
        c = s + k
        if c - leg < 0 or c + leg > line.length:
            continue
        a, b, d = line.interpolate(c - leg), line.interpolate(c), line.interpolate(c + leg)
        if a.distance(b) < 0.5 or b.distance(d) < 0.5:
            continue
        h1, h2 = math.atan2(b.y - a.y, b.x - a.x), math.atan2(d.y - b.y, d.x - b.x)
        best = max(best, abs(math.degrees(math.remainder(h2 - h1, 2 * math.pi))))
    return best


def progress_along(path, line, slack=5.0, lost=10.0, ahead=1500.0):
    """Where each point of a path lies along a line, followed in order: each point is projected onto the stretch just
    ahead of the previous one, because a station's way in and way out often share a street and a plain projection
    puts the way in on the way out. A point much nearer some other part of the line (the path has left this stretch)
    takes the plain projection. A point heading against the line where it projects (the path's way back down a
    street the line also runs out along) takes the first stretch ahead, within `ahead` metres, that lies within
    `lost` metres of it and runs its way: the line's own way back. Returns (metres along, distance) lists."""
    coords = list(line.coords)
    cumulative = _cumulative(coords)
    along, off, previous = [], [], 0.0
    for k, q in enumerate(path):
        point = Point(q)
        step = math.dist(q, path[k - 1]) if k else 0.0
        low, high = max(0.0, previous - slack), min(line.length, previous + 1.5 * step + 50.0)
        piece = substring(line, low, high) if high > low else None
        near, anywhere = (piece.distance(point) if piece is not None else math.inf), line.distance(point)
        if near > anywhere + lost:
            at, d = line.project(point), anywhere
        else:
            at, d = low + piece.project(point), near
        heading = _path_heading(path, k)
        if heading is not None and math.cos(heading - _heading_at(line, at)) < 0:
            for s in range(len(coords) - 1):
                if cumulative[s + 1] <= at:
                    continue
                if cumulative[s] > at + ahead:
                    break
                (x0, y0), (x1, y1) = coords[s], coords[s + 1]
                if (
                    cumulative[s + 1] - cumulative[s] < 1e-6
                    or math.cos(heading - math.atan2(y1 - y0, x1 - x0)) < 0.5
                ):
                    continue
                segment = LineString(coords[s : s + 2])
                if segment.distance(point) <= lost:
                    at, d = cumulative[s] + segment.project(point), segment.distance(point)
                    break
        along.append(at)
        off.append(d)
        previous = at
    return along, off


def progress_plain(path, line, slack=5.0, lost=10.0):
    """progress_along without the heading test: the projection the repair used before 2026-12-12, kept so that every
    stretch it found then is found the same way now."""
    along, off, previous = [], [], 0.0
    for k, q in enumerate(path):
        point = Point(q)
        step = math.dist(q, path[k - 1]) if k else 0.0
        low, high = max(0.0, previous - slack), min(line.length, previous + 1.5 * step + 50.0)
        piece = substring(line, low, high) if high > low else None
        near, anywhere = (piece.distance(point) if piece is not None else math.inf), line.distance(point)
        if near > anywhere + lost:
            at, d = line.project(point), anywhere
        else:
            at, d = low + piece.project(point), near
        along.append(at)
        off.append(d)
        previous = at
    return along, off


def _plain_splices(path, i, line, feed, feed_cumulative, reaches, lead_m=10.0):
    """The repair's joins before 2026-12-12: back on the line and further along, without the heading test."""
    along, off = progress_plain(path, line)
    reached = max(along[: i + 1])
    for reach in reaches:
        after = next(
            (k for k in range(i + 1, len(path)) if off[k] <= reach and along[k] > reached + 1.0), None
        )
        low = min(along[i : (after if after is not None else len(path) - 1) + 1])
        before = next((k for k in range(i, -1, -1) if off[k] <= reach and along[k] <= low + 1.0), None)
        if before is None or after is None or along[after] <= along[before]:
            continue
        lead = min(lead_m, (along[after] - along[before]) / 4)
        first, last = along[before] + lead, along[after] - lead
        middle = (
            [line.interpolate(first)]
            + [Point(q) for q, m in zip(feed, feed_cumulative) if first < m < last]
            + [line.interpolate(last)]
        )
        middle = [(q.x, q.y) for q in middle]
        middle = [
            q
            for k, q in enumerate(middle)
            if math.dist(q, path[before]) > 0.05
            and math.dist(q, path[after]) > 0.05
            and (not k or math.dist(q, middle[k - 1]) > 0.05)
        ]
        yield path[: before + 1] + middle + path[after:], before, after, len(middle)


def _runs_with(path, k, along, line, forward=True, span=20.0, max_deg=30.0):
    """The path runs the line's way for `span` metres after vertex k (before it, if not forward): every segment of
    0.5 m or more within that travel heads within max_deg of the line at the same metres. A path end counts as
    running with it (nothing to disagree with)."""
    travel, j, limit = 0.0, k, math.cos(math.radians(max_deg))
    while travel < span:
        a, b = (j, j + 1) if forward else (j - 1, j)
        if a < 0 or b >= len(path):
            break
        length = math.dist(path[a], path[b])
        if length >= 0.5:
            m = (
                (along[a] + along[b]) / 2
                if abs(abs(along[b] - along[a]) - length) < 5.0
                else along[a if forward else b]
            )
            heading = math.atan2(path[b][1] - path[a][1], path[b][0] - path[a][0])
            if math.cos(heading - _heading_at(line, m)) < limit:
                return False
        travel += length
        j += 1 if forward else -1
    return True


def _feed_splices(
    path,
    i,
    along,
    off,
    line,
    feed,
    feed_cumulative,
    reaches,
    past=None,
    lead_m=10.0,
    margin_m=0.0,
    prefer_m=60.0,
):
    """Candidate paths that take the feed's line round the turn at vertex i: from the last vertex before it where the
    path runs on the line (within the reach) and its way, to the first vertex after it where the turn is complete,
    the path is back on the line, further along (past `past`, if given) and running its way. Each join takes the
    tightest reach that finds one within `prefer_m` of the widest reach's join, so a jog off the line just past the
    turn is replaced too, not joined onto, while a join is never moved far from the turn to meet the tight reach.
    With `margin_m`, both joins lie at least that far along the line from the turn, so the line's own turn replaces
    the whole of the path's, not only its apex. The join meets the line a lead-in further on (and leaves it a lead-in
    earlier), so the step across is spread over the lead-in rather than taken at a right angle.
    Yields (candidate, before, after, feed vertices)."""
    reached = max(along[: i + 1] + ([past] if past is not None else [])) + margin_m

    def pick(found, later):
        found = [k for k in found if k is not None]
        if not found:
            return None
        widest = found[-1]
        for k in found:  # tightest first
            if abs(along[k] - along[widest]) <= prefer_m:
                return k
        return widest

    after = pick(
        [
            next(
                (
                    k
                    for k in range(i + 1, len(path))
                    if off[k] <= reach and along[k] > reached + 1.0 and _runs_with(path, k, along, line)
                ),
                None,
            )
            for reach in reaches
        ],
        True,
    )
    if after is None:
        return
    low = min(along[i : after + 1]) - margin_m
    before = pick(
        [
            next(
                (
                    k
                    for k in range(i, -1, -1)
                    if off[k] <= reach
                    and along[k] <= low + 1.0
                    and _runs_with(path, k, along, line, forward=False)
                ),
                None,
            )
            for reach in reaches
        ],
        False,
    )
    if before is None or along[after] <= along[before]:
        return
    lead = min(lead_m, (along[after] - along[before]) / 4)
    first, last = along[before] + lead, along[after] - lead
    middle = (
        [line.interpolate(first)]
        + [Point(q) for q, m in zip(feed, feed_cumulative) if first < m < last]
        + [line.interpolate(last)]
    )
    middle = [(q.x, q.y) for q in middle]
    middle = [
        q
        for k, q in enumerate(middle)
        if math.dist(q, path[before]) > 0.05
        and math.dist(q, path[after]) > 0.05
        and (not k or math.dist(q, middle[k - 1]) > 0.05)
    ]
    yield path[: before + 1] + middle + path[after:], before, after, len(middle)


def _flag_stretches(flags):
    stretches, k = [], 0
    while k < len(flags):
        if flags[k]:
            j = k
            while j + 1 < len(flags) and flags[j + 1]:
                j += 1
            stretches.append((max(k - 1, 0), min(j + 1, len(flags) - 1)))
            k = j + 1
        else:
            k += 1
    return stretches


def repair_reversals(
    path, feed, tolerance=3.0, end_m=80.0, lead_m=10.0, wide_m=15.0, forced=(), stretches=()
):
    """Where the matched path reverses mid-route (a dead end at a bus station whose real loop is not mapped), take the
    feed's own geometry for that stretch: from the last point where the path still runs on the feed's line before the
    turn to the first point where the turn is complete and the path is back on it, further along and running its
    way. Join where the path runs on the feed's line (within `tolerance`), else, where the feed does not fold here,
    where it runs within `wide_m` of it: the operator's line is offset from the centre line by up to 15 m.
    A replacement is kept only if it leaves fewer mid-route folds (a turn the feed itself makes stays, reported);
    at a recorded exception (`forced`: (x, y, radius)) the feed's line is taken though it folds too, as long as it
    adds no fold. Returns the path and the replaced stretches as (first, last) vertex indices of feed geometry in the
    returned path."""
    feed_line = LineString(feed)
    feed_cumulative = _cumulative(feed)
    flags = [False] * len(path)  # True on vertices taken from the feed (earlier stretches carried through)
    for a, b in stretches:
        flags[a + 1 : b] = [True] * max(0, b - a - 1)
    skipped = set()
    for _ in range(50):
        turns = mid_route_folds(path, end_m)
        candidates = [i for i in turns if tuple(path[i]) not in skipped]
        if not candidates:
            break
        i = candidates[0]
        at_exception = any(math.dist(path[i], (x, y)) <= r for x, y, r in forced)
        done = False

        def splices():
            # The joins used before 2026-12-12 first, so every stretch found then stays as it was; the heading-aware
            # joins only where those leave the fold (a loop whose way back shares the street, an overshoot).
            yield from _plain_splices(path, i, feed_line, feed, feed_cumulative, (tolerance, wide_m), lead_m)
            along, off = progress_along(path, feed_line)
            yield from _feed_splices(
                path, i, along, off, feed_line, feed, feed_cumulative, (tolerance, wide_m), lead_m=lead_m
            )

        for candidate, before, after, n in splices():
            if len(mid_route_folds(candidate, end_m)) > len(turns) - (0 if at_exception else 1):
                continue  # the feed folds here too, or the join adds one: not taken
            flags = flags[: before + 1] + [True] * n + flags[after:]
            path, done = candidate, True
            break
        if done:
            skipped = set()
        else:
            skipped.add(tuple(path[i]))
    return path, _flag_stretches(flags)


# Derived classes for a fold the repair cannot remove (docs/MUNICIPAL.md, "Owed turns and spur turns"):
# - a turn owed to a transit connector: the feed turns at the same node (within OWED_NEAR_M, by OWED_MIN_TURN_DEG or
#   more on 15 m chords, without folding itself); the shape takes the feed's line, which no longer folds there;
# - a spur turn on the spot: the feed itself goes on up a spur (both legs within SPUR_LEGS_M) and folds within the
#   spur reach (city configuration `transit_match.spur_reach_m`); the shape takes the feed's line through its fold,
#   and the fold stays, excused and printed, with a turning loop owed.
OWED_NEAR_M = 3.0
OWED_MIN_TURN_DEG = 60.0
OWED_CHORD_M = 15.0
OWED_STOP_M = 30.0
SPUR_NEAR_M = 5.0
SPUR_LEGS_M = (
    7.5  # Estimated: way out and way back on the two sides of one street (measured 6.0-7.1 m, 2026-12-12)
)
SPUR_REACH_M = 150.0
SPUR_STOP_M = 30.0


def _spur_legs(line, start_m, fold_m):
    """The largest distance between the feed's way out to its fold (sampled every 2 m from start_m) and its way back:
    small on a spur up one street, tens of metres on a loop."""
    if fold_m - start_m < 2.0:
        return 0.0
    back = substring(line, fold_m, min(line.length, 2 * fold_m - start_m + 30.0))
    m, widest = start_m, 0.0
    while m < fold_m:
        widest = max(widest, back.distance(line.interpolate(m)))
        m += 2.0
    return widest


def owed_and_spurs(
    path,
    feed,
    stops=(),
    stop_names=(),
    spur_reach_m=SPUR_REACH_M,
    end_m=80.0,
    stretches=(),
    classes=("owed", "spur"),
    spur_legs_m=SPUR_LEGS_M,
):
    """Folds left after the repair, carried on the feed's line where they are a turn owed to a transit connector or
    a spur turn on the spot (the constants above). Returns (path, owed, spurs, stretches): owed as
    (x, y, matched degrees, feed degrees, feed offset), spurs as (x, y of the feed's fold, metres past the matched
    apex, stop name or None, largest distance between the feed's legs), stretches as (first, last) vertex indices of feed geometry in the returned path."""
    line = LineString(feed)
    feed_cumulative = _cumulative(feed)
    feed_folds = [feed_cumulative[j] for j in folds(feed)]
    owed, spurs, flags, skipped = [], [], [False] * len(path), set()
    for a, b in stretches:  # the repair's feed stretches, carried through these replacements
        flags[a + 1 : b] = [True] * max(0, b - a - 1)
    for _ in range(50):
        turns = mid_route_folds(path, end_m)
        candidates = [
            i
            for i in turns
            if tuple(path[i]) not in skipped
            and not any(math.dist(path[i], (x, y)) <= SPUR_NEAR_M for x, y, *_ in spurs)
        ]
        if not candidates:
            break
        i = candidates[0]
        along, off = progress_along(path, line)
        whole = LineString(path)
        apex_m = _cumulative(path)[i]
        stop_near = any(
            whole.distance(Point(s)) <= STOP_MATCH_M and abs(whole.project(Point(s)) - apex_m) <= OWED_STOP_M
            for s in stops
        )
        done = False
        if "owed" in classes and off[i] <= OWED_NEAR_M and not stop_near:
            feed_turn = chord_turn(line, along[i], OWED_CHORD_M)
            if feed_turn >= OWED_MIN_TURN_DEG and not any(abs(m - along[i]) <= 30.0 for m in feed_folds):
                matched_turn = chord_turn(whole, apex_m, 5.0)
                for candidate, before, after, n in _feed_splices(
                    path, i, along, off, line, feed, feed_cumulative, (3.0, 15.0), margin_m=OWED_CHORD_M
                ):
                    if len(mid_route_folds(candidate, end_m)) > len(turns) - 1:
                        continue
                    owed.append(
                        (
                            path[i][0],
                            path[i][1],
                            round(matched_turn, 1),
                            round(feed_turn, 1),
                            round(off[i], 1),
                        )
                    )
                    flags = flags[: before + 1] + [True] * n + flags[after:]
                    path, done = candidate, True
                    break
        if not done and "spur" in classes and off[i] <= SPUR_NEAR_M:
            fold_m = next((m for m in feed_folds if along[i] - 5.0 <= m <= along[i] + spur_reach_m), None)
            legs = (
                _spur_legs(line, max(along[i], fold_m - spur_reach_m), fold_m) if fold_m is not None else None
            )
            if legs is not None and legs <= spur_legs_m:
                tip = line.interpolate(fold_m)
                for candidate, before, after, n in _feed_splices(
                    path,
                    i,
                    along,
                    off,
                    line,
                    feed,
                    feed_cumulative,
                    (3.0, 15.0),
                    past=fold_m,
                    margin_m=OWED_CHORD_M,
                ):
                    others = [
                        k
                        for k in mid_route_folds(candidate, end_m)
                        if math.dist(candidate[k], (tip.x, tip.y)) > SPUR_NEAR_M
                    ]
                    if len(others) > len(turns) - 1:
                        continue
                    name = min(
                        (
                            (math.dist(s, (tip.x, tip.y)), n_)
                            for s, n_ in zip(stops, stop_names)
                            if math.dist(s, (tip.x, tip.y)) <= SPUR_STOP_M
                        ),
                        default=(None, None),
                    )[1]
                    spurs.append((tip.x, tip.y, round(max(0.0, fold_m - along[i]), 1), name, round(legs, 1)))
                    flags = flags[: before + 1] + [True] * n + flags[after:]
                    path, done = candidate, True
                    break
        if done:
            skipped = set()
        else:
            skipped.add(tuple(path[i]))
    return path, owed, spurs, _flag_stretches(flags)


def resample(points, step):
    line = LineString(points)
    n = max(1, math.ceil(line.length / step))
    return [(p.x, p.y) for p in (line.interpolate(line.length * k / n) for k in range(n + 1))], line


def match_shape(
    graph,
    coords,
    rules=None,
    router=None,
    stops=(),
    exceptions=(),
    stop_names=(),
    spur_reach_m=SPUR_REACH_M,
    spur_legs_m=SPUR_LEGS_M,
):
    """The matched route for one shape (lon/lat coordinates): geometry, ways and quality figures."""
    rules = DEFAULTS | (rules or {})
    router = router or Router(graph, rules)
    cleaned, spikes = despike([graph.frame.to(c) for c in coords])
    points, original = resample(cleaned, rules["step_m"])
    layers = [sorted(router.index.near(xy, rules["radius_m"]))[: rules["candidates"]] for xy in points]
    # Viterbi in runs: a layer without candidates, or that no candidate of the previous layer reaches, ends a run.
    runs = []
    run, back, scores = [], [], None
    for k, layer in enumerate(layers):
        emission = [-0.5 * (dist / rules["sigma_m"]) ** 2 for dist, *_ in layer]
        if not layer:
            # No way within the radius (a chord far off the road): bridge it by routing from the last sample that
            # had candidates, as long as the stretch stays within bridge_m; beyond that the run ends.
            if scores is not None and math.dist(points[run[-1]], points[k]) <= rules["bridge_m"]:
                continue
            if len(run) > 1:
                runs.append((run, back, scores))
            run, back, scores = [], [], None
            continue
        if scores is None:
            run, back, scores = [k], [None], emission
            continue
        step = math.dist(points[run[-1]], points[k])
        limit = max(rules["min_reach_m"], step * rules["reach_factor"], step + rules["reach_extra_m"])
        previous = layers[run[-1]]
        new_scores, pointers = [], []
        for j, (_, de, dt, _) in enumerate(layer):
            best, arg = -math.inf, None
            for i, (_, ce, ct, _) in enumerate(previous):
                if scores[i] == -math.inf:
                    continue
                routed = router.route((ce, ct), (de, dt), limit)
                if routed is None:
                    continue
                value = scores[i] - abs(routed[0] - step) / rules["beta_m"] + emission[j]
                if value > best:
                    best, arg = value, (i, routed[1])
            new_scores.append(best)
            pointers.append(arg)
        if all(v == -math.inf for v in new_scores):
            if len(run) > 1:
                runs.append((run, back, scores))
            run, back, scores = [k], [None], emission
            continue
        run.append(k)
        back.append(pointers)
        scores = new_scores
    if len(run) > 1:
        runs.append((run, back, scores))
    result = _assemble(
        graph,
        points,
        layers,
        runs,
        original,
        coords,
        router,
        [graph.frame.to(c) for c in stops],
        exceptions,
        stop_names,
        spur_reach_m,
        spur_legs_m,
    )
    result["spikes_removed"] = spikes
    local = [graph.frame.to(c[:2]) for c in result["geometry"]]
    result["reversals"] = len(reversals(local))
    result["retraces"] = len(retraces(local))
    result["mid_route_folds"] = [graph.frame.back(local[i]) for i in mid_route_folds(local)]
    result["mid_route_turns"] = len(mid_route_reversals_30(local))
    return result


def _backtrack(run, back, scores):
    """Candidate per layer of the run and the edges between consecutive picks."""
    j = max(range(len(scores)), key=lambda i: scores[i])
    picks, between = [j], []
    for pos in range(len(run) - 1, 0, -1):
        i, edges = back[pos][j]
        picks.append(i)
        between.append(edges)
        j = i
    return picks[::-1], between[::-1]


def loops(points, near=2.0, low=20.0, high=200.0, same_deg=30.0):
    """Full circles: the path comes back within `near` metres of a point, heading the same way (within same_deg),
    after low-high metres of travel. Returns (i, j) vertex pairs, one per circle."""
    cumulative = [0.0]
    for a, b in zip(points, points[1:]):
        cumulative.append(cumulative[-1] + math.dist(a, b))
    heading = [math.atan2(b[1] - a[1], b[0] - a[0]) for a, b in zip(points, points[1:])]
    out, i = [], 0
    while i < len(points) - 1:
        found = None
        for j in range(i + 1, len(points) - 1):
            travel = cumulative[j] - cumulative[i]
            if travel > high:
                break
            if (
                travel >= low
                and math.dist(points[i], points[j]) <= near
                and abs(math.degrees(math.remainder(heading[j] - heading[i], 2 * math.pi))) <= same_deg
            ):
                found = j
                break
        if found is not None:
            out.append((i, found))
            i = found
        else:
            i += 1
    return out


def cut_loops(points, feed=(), stops=()):
    """Matched full circles (a roundabout driven round more than once, a block circled by the matcher): cut where
    the path closes the circle, except
    - where the feed of the same shape circles at the same place (within STOP_MATCH_M): allowed, derived, not listed
      by hand;
    - where a stop call lies on the circle (a stop projects onto it within STOP_MATCH_M): a terminus loop with a stop
      is real; if the feed does not circle there it is refused, never cut silently.
    Returns (points, dict(found, cut, allowed=[(x, y)], refused=[(x, y, reason)]))."""
    # The feed's vertices are sparse (a turning loop may have none where it closes): test it every 5 m.
    dense = []
    if len(feed) > 2:
        line = LineString(feed)
        dense = [tuple(line.interpolate(5.0 * k).coords[0]) for k in range(int(line.length // 5.0) + 1)]
    feed_circles = [dense[i] for i, _ in loops(dense, near=10.0)] if len(dense) > 2 else []
    record = dict(found=0, cut=0, allowed=[], refused=[], to_feed=[])
    done = set()
    for _ in range(50):
        pending = [(i, j) for i, j in loops(points) if tuple(points[i]) not in done]
        if not pending:
            break
        i, j = pending[0]
        record["found"] += 1
        place = points[i]
        if any(math.dist(place, q) <= STOP_MATCH_M for q in feed_circles):
            record["allowed"].append(tuple(place))
            done.add(tuple(place))
            continue
        whole = LineString(points)
        cumulative = [0.0]
        for a, b in zip(points, points[1:]):
            cumulative.append(cumulative[-1] + math.dist(a, b))
        if any(
            whole.distance(Point(stop)) <= STOP_MATCH_M
            and cumulative[i] - 1 <= whole.project(Point(stop)) <= cumulative[j] + 1
            for stop in stops
        ):
            # A circle with a stop call that the feed does not make takes the feed's line for that stretch (the
            # matcher went round to reach a stop it passes anyway); refused only if the feed's line folds there.
            middle = []
            if len(feed) > 1:
                feed_line = LineString(feed)
                first, last = feed_line.project(Point(points[i])), feed_line.project(Point(points[j]))
                if last > first + 1.0:
                    middle = [
                        (q.x, q.y)
                        for q in [feed_line.interpolate(first)]
                        + [Point(c) for c in feed if first < feed_line.project(Point(c)) < last]
                        + [feed_line.interpolate(last)]
                    ]
            candidate = points[: i + 1] + middle + points[j:]
            if len(mid_route_folds(candidate)) > len(mid_route_folds(points)):
                record["refused"].append(
                    (place[0], place[1], "circle with a stop, not in the feed; the feed's line folds")
                )
                done.add(tuple(place))
                continue
            points = candidate
            record["to_feed"].append((place[0], place[1], "circle with a stop, not in the feed"))
            continue
        points = points[: i + 1] + points[j + 1 :]
        record["cut"] += 1
    return points, record


def _median_test(graph, router, radius=8.0):
    """`median(p, q)`: True when p and q lie on different ways that are each one-way for buses (the two carriageways
    of a dual carriageway). A way is one-way when the graph has its edges in one direction only."""
    if router is None:
        return None
    if not hasattr(router, "one_way"):  # on the router, not the graph: the graph is a stage slot
        directions = defaultdict(set)
        for a, b, way, _ in graph.edges:
            directions[way].add((a, b))
        router.one_way = {
            way for way, pairs in directions.items() if not any((b, a) in pairs for a, b in pairs)
        }

    def way_at(xy):
        found = sorted(router.index.near(xy, radius))
        return graph.edges[found[0][1]][2] if found else None

    def median(p, q):
        a, b = way_at(p), way_at(q)
        return a is not None and b is not None and a != b and a in router.one_way and b in router.one_way

    return median


def _assemble(
    graph,
    points,
    layers,
    runs,
    original,
    coords,
    router=None,
    stops=(),
    exceptions=(),
    stop_names=(),
    spur_reach_m=SPUR_REACH_M,
    spur_legs_m=SPUR_LEGS_M,
):
    frame = graph.frame
    pieces, ways, matched = [], [], 0
    done = 0  # index of the last sample already in the geometry

    def way_seen(way):
        if not ways or ways[-1] != way:
            ways.append(way)

    for run, back, scores in runs:
        picks, between = _backtrack(run, back, scores)
        if run[0] > done:
            pieces.append(("feed", points[done : run[0] + 1]))
        path = []
        for m, (k, j) in enumerate(zip(run, picks)):
            _, edge, _, p = layers[k][j]
            path.append(p)
            way_seen(graph.edges[edge][2])
            if m < len(between):
                next_edge = layers[run[m + 1]][picks[m + 1]][1]
                if between[m] or next_edge != edge:
                    path.append(graph.xy[graph.edges[edge][1]])
                for e in between[m]:
                    path.append(graph.xy[graph.edges[e][1]])
                    way_seen(graph.edges[e][2])
        pieces.append(("matched", path))
        matched += run[-1] - run[0] + 1
        done = run[-1]
    if done < len(points) - 1 or not pieces:
        pieces.append(("feed", points[done:]))
    geometry, unmatched, unmatched_at, outside = [], 0.0, [], 0.0
    area = None
    if graph.bounds:
        from shapely.geometry import box

        x0, y0 = frame.to(graph.bounds[:2])
        x1, y1 = frame.to(graph.bounds[2:])
        area = box(x0, y0, x1, y1)
    for kind, part in pieces:
        if kind == "feed" and len(part) > 1:
            stretch = LineString(part)
            unmatched += stretch.length
            if area is not None:
                outside += stretch.length - stretch.intersection(area).length
            middle = stretch.interpolate(0.5, normalized=True)
            unmatched_at.append(dict(length_m=round(stretch.length, 1), at=frame.back((middle.x, middle.y))))
        for xy in part:
            if not geometry or math.dist(geometry[-1], xy) > 0.05:
                geometry.append(xy)
    if len(geometry) < 2:
        geometry = [frame.to(c) for c in coords]
    # A route never dips into a side way and comes straight back: cut such out-and-back stretches.
    geometry, cut = remove_excursions(geometry)
    # A spike at a fold (an overshoot past a junction and back, a long stub out and back) is cut where its legs meet,
    # unless it carries a stop or is a U-turn between the carriageways of a dual carriageway.
    geometry, apex_cuts, apex_kept = apex_cut(geometry, stops, median=_median_test(graph, router))
    # A full circle the matcher adds (round a roundabout twice) is cut where it closes; one the feed makes stays.
    geometry, circles = cut_loops(geometry, [frame.to(c) for c in coords], stops)
    # A mid-route turn on a dead end (a station whose loop OSM does not have): the feed's own line there.
    centre_line = LineString(geometry)  # the matched way's centre line before any feed stretch
    feed_xy = [frame.to(c) for c in coords]
    # A fold where the feed turns at the same node: the feed's line, a turn owed to a transit connector (listed).
    geometry, owed, _, stretches = owed_and_spurs(geometry, feed_xy, stops, stop_names, classes=("owed",))
    geometry, stretches = repair_reversals(
        geometry,
        list(original.coords),
        forced=[(*frame.to(e["at"]), e.get("radius_m", 15.0)) for e in exceptions],
        stretches=stretches,
    )
    # A fold left where the feed goes on up a spur and turns on the spot itself: the feed's line through its fold,
    # a turning loop owed (listed). docs/MUNICIPAL.md.
    geometry, _, spurs, stretches = owed_and_spurs(
        geometry,
        feed_xy,
        stops,
        stop_names,
        spur_reach_m,
        stretches=stretches,
        classes=("spur",),
        spur_legs_m=spur_legs_m,
    )
    line = LineString(geometry)
    deviations = sorted(line.distance(Point(p)) for p in points)
    out, m = [], 0.0
    for i, xy in enumerate(geometry):
        if i:
            m += math.dist(xy, geometry[i - 1])
        lon, lat = frame.back(xy)
        out.append([round(lon, 7), round(lat, 7), round(m, 1)])
    # [from metre, to metre, largest distance from the matched centre line]: the operator's line, not matched.
    feed_stretches = [
        [out[a][2], out[b][2], round(max(centre_line.distance(Point(q)) for q in geometry[a : b + 1]), 1)]
        for a, b in stretches
    ]
    return dict(
        geometry=out,
        ways=ways,
        evidence="Derived",
        breaks=max(0, len(runs) - 1),
        excursions_cut=cut,
        apex_cuts=apex_cuts,
        apex_kept=[[*frame.back((x, y)), why] for x, y, why in apex_kept],
        loops_found=circles["found"],
        loops_cut=circles["cut"],
        loops_allowed=[list(frame.back(xy)) for xy in circles["allowed"]],
        loops_refused=[[*frame.back((x, y)), why] for x, y, why in circles["refused"]],
        loops_to_feed=[[*frame.back((x, y)), why] for x, y, why in circles["to_feed"]],
        feed_stretches=feed_stretches,
        owed_turns=[[*frame.back((x, y)), m, f, d] for x, y, m, f, d in owed],
        spur_turns=[[*frame.back((x, y)), past, name, legs] for x, y, past, name, legs in spurs],
        unmatched_m=round(unmatched, 1),
        unmatched_outside_m=round(outside, 1),
        unmatched_at=unmatched_at,
        matched_share=round(matched / len(points), 4),
        max_deviation_m=round(deviations[-1], 1),
        p95_deviation_m=round(deviations[int(0.95 * (len(deviations) - 1))], 1),
        feed_length_m=round(original.length, 1),
        matched_length_m=round(line.length, 1),
    )


def match_calls_hinted(shape, positions, hints):
    """live_transit.match_calls, except that where a stop is passed twice at about the same distance (a loop, or both
    carriageways of a matched street) the pass nearest the hint (the call's place on the feed shape, scaled to this
    shape's length) is taken instead of dropping the call."""
    from math import cos, radians

    import numpy as np

    xy = np.array([p[:2] for p in shape])
    scale = np.array([METRES_PER_DEGREE_LON_EQUATOR * cos(radians(xy[:, 1].mean())), METRES_PER_DEGREE_LAT])
    points = (xy - xy[0]) * scale
    delta = np.diff(points, axis=0)
    lengths = np.linalg.norm(delta, axis=1)
    cumulative = np.array([p[2] for p in shape])
    previous, result = -1, []
    for pos, hint in zip(positions, hints):
        relative = (np.array(pos) - xy[0]) * scale - points[:-1]
        f = np.clip(np.sum(relative * delta, axis=1) / np.maximum(lengths**2, 1e-8), 0, 1)
        separation = relative - f[:, None] * delta
        error = np.linalg.norm(separation, axis=1)
        meter = cumulative[:-1] + f * np.diff(cumulative)
        error[meter < previous - 0.1] = np.inf
        i = int(np.argmin(error))
        if error[i] > 70:
            result.append(None)
            continue
        close = error < error[i] + 2
        choices = meter[close]
        if choices.max() - choices.min() > 100:
            anchor = 0 if not result else cumulative[-1] if len(result) == len(positions) - 1 else None
            if hint is not None:
                anchor = hint
            if anchor is None or min(abs(choices - anchor)) > 100:
                result.append(None)
                continue
            i = int(np.argmin(np.where(close, abs(meter - anchor), np.inf)))
        previous = max(previous, round(float(meter[i]), 1))
        right = (delta[i, 1] * separation[i, 0] - delta[i, 0] * separation[i, 1]) / max(0.01, lengths[i])
        result.append([previous, round(float(np.clip(right - 1.6, 0, 4)), 1)])
    return result


SHIP_TOLERANCE_M = 0.7  # simplification tolerance; with 6-decimal rounding the line stays within 0.75 m
SHIP_DIGITS = 6  # 1e-6 degree, 0.11 m north-south: rounding adds no error worth the byte it saves


def ship_shape(shape, tolerance=SHIP_TOLERANCE_M, digits=SHIP_DIGITS):
    """A matched shape (lon, lat, metre) simplified for the timetable the game downloads: Douglas-Peucker within
    `tolerance` metres, coordinates rounded to `digits`, metres measured again along the result. The shipped line
    adds no reversal or retrace to the matched one: where simplification or rounding would (a tight turning loop
    shortened into a polygon, a short step back turned round by rounding), every matched vertex within 40 m is kept
    at one more decimal. Returns the shape; `ship_shape.last` holds how many such windows it needed."""
    frame = NorthFrame(*shape[0][:2])
    local = [frame.to(c[:2]) for c in shape]
    if len(local) < 3:
        ship_shape.last = dict(windows=0, new_turns=0)
        return [[round(c[0], digits), round(c[1], digits), c[2]] for c in shape]
    cumulative = [0.0]
    for a, b in zip(local, local[1:]):
        cumulative.append(cumulative[-1] + math.dist(a, b))
    known = [local[i] for i in reversals(local) + retraces(local)]
    keep, k = [], 0  # Douglas-Peucker keeps a subset of the vertices: their indices, in order
    for xy in LineString(local).simplify(tolerance, preserve_topology=False).coords:
        while k < len(local) - 1 and (abs(local[k][0] - xy[0]) > 1e-9 or abs(local[k][1] - xy[1]) > 1e-9):
            k += 1
        keep.append(k)
    keep, fine, windows = sorted(set(keep) | {0, len(local) - 1}), set(), 0
    for _ in range(20):
        coords = []
        for i in keep:
            lon, lat = frame.back(local[i])
            places = digits + 1 if i in fine else digits
            coords.append((round(lon, places), round(lat, places)))
        points = [frame.to(c) for c in coords]
        turns = [
            i
            for i in reversals(points) + retraces(points)
            if 0 < i < len(points) - 1 and all(math.dist(points[i], q) > 3.0 for q in known)
        ]
        if not turns:
            break
        window = {j for i in turns for j, c in enumerate(cumulative) if abs(c - cumulative[keep[i]]) <= 40.0}
        if window <= fine and window <= set(keep):
            break
        windows += len(turns)
        keep, fine = sorted(set(keep) | window), fine | window
    ship_shape.last = dict(windows=windows, new_turns=len(turns))
    out, m = [], 0.0
    for i, c in enumerate(coords):
        if i:
            m += math.dist(points[i], points[i - 1])
        out.append([c[0], c[1], round(m, 1)])
    return out


def trim_tails(shape, first_m, last_m, end_m=80.0):
    """A matched shape (lon, lat, metre) cut back to its first and last stop calls where the tail beyond them turns
    back on itself (a terminus turn on a dead end: an articulated body folds on it). Returns the shape, measured from
    0, and the metres cut at the start; a tail without a reversal is kept as it is."""
    frame = NorthFrame(*shape[0][:2])
    local = [frame.to(c[:2]) for c in shape]
    measures = [c[2] for c in shape]
    turns = [measures[i] for i in reversals(local)]
    start = first_m if any(m < first_m + 1 for m in turns) else 0.0
    end = last_m if any(m > last_m - 1 for m in turns) else measures[-1]
    if start <= 0 and end >= measures[-1]:
        return shape, 0.0
    line = LineString(local)
    kept = (
        [line.interpolate(start)]
        + [Point(q) for q, m in zip(local, measures) if start < m < end]
        + [line.interpolate(end)]
    )
    out, m = [], 0.0
    for i, q in enumerate(kept):
        if i:
            m += q.distance(kept[i - 1])
        lon, lat = frame.back((q.x, q.y))
        out.append([round(lon, SHIP_DIGITS), round(lat, SHIP_DIGITS), round(m, 1)])
    return out, start


def replace_shapes(transit, matched):
    """A transit file (live_transit.service output) with matched geometry and re-projected stop calls."""
    out = dict(transit, shapes=dict(transit["shapes"]))
    replaced, shipped = set(), Counter()
    for key, result in matched.items():
        if key in out["shapes"]:
            out["shapes"][key] = ship_shape(result["geometry"])
            replaced.add(key)
            shipped["points_matched"] += len(result["geometry"])
            shipped["points_shipped"] += len(out["shapes"][key])
            shipped["fine_windows"] += ship_shape.last.get("windows", 0)
            shipped["borderline_turns"] += ship_shape.last.get("new_turns", 0)

    def calls(pattern, shape, offset=0.0):
        key = pattern["shape"]
        positions = [transit["stops"][s][1:] for s in pattern["stops"]]
        ratio = out["shapes"][key][-1][2] / max(transit["shapes"][key][-1][2], 1e-6)
        hints = [m[0] * ratio - offset if m else None for m in pattern["matches"]]
        return match_calls_hinted(shape, positions, hints)

    calls_at = {
        i: calls(p, out["shapes"][p["shape"]])
        for i, p in enumerate(transit["patterns"])
        if p["shape"] in replaced
    }
    # Terminus tails that turn back on a dead end are cut back to the outermost stop call of any pattern on the shape.
    trimmed = {}
    for key in replaced:
        found = [
            m[0] for i, ms in calls_at.items() if transit["patterns"][i]["shape"] == key for m in ms if m
        ]
        if found:
            shape, offset = trim_tails(out["shapes"][key], min(found), max(found))
            if offset or shape is not out["shapes"][key]:
                out["shapes"][key], trimmed[key] = shape, offset
    patterns = []
    for i, pattern in enumerate(transit["patterns"]):
        key = pattern["shape"]
        if key in replaced:
            matches = calls(pattern, out["shapes"][key], trimmed[key]) if key in trimmed else calls_at[i]
            pattern = dict(pattern, matches=matches)
        patterns.append(pattern)
    out["patterns"] = patterns
    owed, spurs = derived_places({k: r for k, r in matched.items() if k in replaced})
    out["shapeEvidence"] = dict(
        matched=sorted(replaced),
        method="transit-match (docs/MUNICIPAL.md)",
        tails_trimmed=sorted(trimmed),
        tolerance_m=SHIP_TOLERANCE_M,
        digits=SHIP_DIGITS,
        shipped=dict(shipped),
        owed_turns=owed,
        spur_turns=spurs,
    )
    return out


def load_matched(context, reference):
    """A `./city municipal transit-match` output: the stored file itself, or its output directory (read through report.json)."""
    path = context.reference(reference)
    if path.is_dir():
        path = path / json.loads((path / "report.json").read_text())["file"]
    return json.loads(path.read_text())


def spur_settings(config):
    """A city's spur reach and spur legs (`transit_match.spur_reach_m`, `spur_legs_m`), the module's by default."""
    settings = config.get("transit_match") or {}
    return float(settings.get("spur_reach_m", SPUR_REACH_M)), float(settings.get("spur_legs_m", SPUR_LEGS_M))


def match_key(osm_sha, feed_sha, open_ways, exceptions=(), spur=(SPUR_REACH_M, SPUR_LEGS_M)):
    """The content key of a match: the extract, the feed, the configured open ways and this module's code."""
    from .stages import value_hash

    return value_hash(
        [
            "transit-match",
            osm_sha,
            feed_sha,
            sorted(str(w) for w in open_ways),
            Path(__file__).read_text(),
            DEFAULTS,
            ["spur", list(spur)],
        ]
        + ([list(exceptions)] if exceptions else [])
    )[:32]


def city_sources(context, city):
    """Paths and digests of the OSM extract and the feed a city configuration names, and its open ways."""
    from .context import digest

    inventory = json.loads(
        context.reference(city.get("inventory") or city["live_transit_inventory"]).read_text()
    )
    sources = inventory["sources"]
    osm = context.fetch(sources["osm"]["key"], sources["osm"]["url"])
    gtfs = context.fetch(sources["gtfs"]["key"], sources["gtfs"]["url"])
    return digest(osm), digest(gtfs), list((city.get("transit_match") or {}).get("open_ways", {}))


def registry_matched(context, args):
    """The matched shapes for an area, found in the stage registry by its city's extract and feed. A missing or
    stale match fails the build with the command that makes it."""
    from .stages import StageStore, default_root

    city = json.loads(context.reference(context.config["transit_match_city"]).read_text())
    osm_sha, feed_sha, open_ways = city_sources(context, city)
    key = match_key(
        osm_sha,
        feed_sha,
        open_ways,
        (city.get("transit_match") or {}).get("fold_exceptions", []),
        spur_settings(city),
    )
    root = getattr(args, "stage_cache", None) or default_root(context.cache)
    found = StageStore(root).find_published("transit-match", key)
    if found is None:
        raise ValueError(
            f"No transit-match for {city['id']} with this OSM extract and feed (key {key}). "
            f"Run `./city municipal transit-match {city['id']} --mode all` first."
        )
    refuse_mid_route_folds(found["shapes"], key, (city.get("transit_match") or {}).get("fold_exceptions"))
    return found


def area_matched(context, args, rules=None):
    """Matched shapes for an area stage: from the registry when the area names its city (`transit_match_city`),
    else from an explicit `matched_shapes` path (one-off runs and tests), else None."""
    if context.config.get("transit_match_city"):
        return registry_matched(context, args)
    if (rules or {}).get("matched_shapes"):
        return load_matched(context, rules["matched_shapes"])
    return None


def match_timetable(context, args, directory, live_transit):
    """When the configuration names its city (`transit_match_city`), rewrite a written timetable with the matched
    shapes from the stage registry and return the new liveTransit reference; else return it unchanged."""
    if not context.config.get("transit_match_city"):
        return live_transit
    from .street_atlas import store as store_hashed

    matched = registry_matched(context, args)
    path = Path(directory) / live_transit["file"]
    service = replace_shapes(json.loads(path.read_text()), matched["shapes"])
    service["shapeEvidence"]["match_key"] = matched.get("key")
    written = store_hashed(Path(directory), "transit", service)
    if written["file"] != path.name:
        path.unlink()
    return dict(live_transit, **written)


# ------------------------------------------------------------------------------------------------ stages

TRANSIT = Pipeline("transit-match", scope="city")
stage = TRANSIT.stage


def _sources(context):
    inventory = json.loads(
        context.reference(
            context.config.get("inventory") or context.config["live_transit_inventory"]
        ).read_text()
    )
    return inventory["sources"]


@stage(
    "psv-graph",
    version=1,
    writes=("_graph", "graph"),
    attributes={
        "network": ("Observed", "OpenStreetMap ways and restrictions open to buses and trolleybuses")
    },
)
def psv_graph(context, s, args):
    import osmium

    sources = _sources(context)
    path = context.fetch(sources["osm"]["key"], sources["osm"]["url"])
    w, so, e, n = context.config["bbox"]
    open_ways = (context.config.get("transit_match") or {}).get("open_ways", {})
    graph = read_osm_graph(path, NorthFrame((w + e) / 2, (so + n) / 2), (w, so, e, n), [int(k) for k in open_ways])
    with osmium.io.Reader(str(path)) as reader:
        snapshot = reader.header().get("osmosis_replication_timestamp")
    s["_graph"] = graph
    s["graph"] = dict(
        nodes=len(graph.xy),
        edges=len(graph.edges),
        restrictions=len(graph.restrictions) + sum(len(v) for v in graph.only.values()),
        opened=dict(graph.opened),
        opened_ways={k: sorted(v, key=lambda w: w["id"]) for k, v in graph.opened_ways.items()},
        bounds=list(graph.bounds),
        snapshot=snapshot,
        url=sources["osm"]["url"],
        terms=sources["osm"].get("terms"),
    )


@stage("feed-shapes", version=3, writes=("_shapes", "feed"))
def feed_shapes_stage(context, s, args):
    from zipfile import ZipFile

    from .context import digest
    from .inventory_transit import route_mode, rows

    sources = _sources(context)
    path = context.fetch(sources["gtfs"]["key"], sources["gtfs"]["url"])
    wanted = getattr(args, "mode", "all")
    with ZipFile(path) as z:
        modes = {r["route_id"]: (r["route_short_name"], route_mode(r)) for r in rows(z, "routes")}
        used = defaultdict(lambda: [set(), set()])
        for t in rows(z, "trips"):
            name, mode = modes.get(t["route_id"], (None, None))
            if t.get("shape_id") and (wanted == "all" or mode == wanted):
                used[t["shape_id"]][0].add(name)
                used[t["shape_id"]][1].add(mode)
        trip_shape = {t["trip_id"]: t["shape_id"] for t in rows(z, "trips") if t.get("shape_id") in used}
        stop_ids = defaultdict(set)
        names = set(z.namelist())
        for r in rows(z, "stop_times") if "stop_times.txt" in names else ():
            shape = trip_shape.get(r["trip_id"])
            if shape:
                stop_ids[shape].add(r["stop_id"])
        stop_rows = [
            r
            for r in (rows(z, "stops") if "stops.txt" in names else ())
            if r.get("stop_lon") and r.get("stop_lat")
        ]
        stop_xy = {r["stop_id"]: (float(r["stop_lon"]), float(r["stop_lat"])) for r in stop_rows}
        stop_name = {r["stop_id"]: r.get("stop_name") or r["stop_id"] for r in stop_rows}
        points = defaultdict(list)
        for r in rows(z, "shapes"):
            if r["shape_id"] in used:
                points[r["shape_id"]].append(
                    (int(r["shape_pt_sequence"]), float(r["shape_pt_lon"]), float(r["shape_pt_lat"]))
                )
    only = set(getattr(args, "shapes", None) or [])
    named = {k: sorted((stop_xy[i], stop_name[i]) for i in stop_ids[k] if i in stop_xy) for k in points}
    s["_shapes"] = {
        k: dict(
            routes=sorted(used[k][0]),
            modes=sorted(used[k][1]),
            coords=[(x, y) for _, x, y in sorted(p)],
            stops=[xy for xy, _ in named[k]],
            stop_names=[n for _, n in named[k]],
        )
        for k, p in sorted(points.items())
        if len(p) > 1 and (not only or k in only)
    }
    s["feed"] = dict(
        url=sources["gtfs"]["url"],
        sha256=digest(path),
        terms=sources["gtfs"].get("terms"),
        mode=wanted,
        shapes=len(s["_shapes"]),
    )


@stage(
    "match",
    version=5,
    reads=("_graph", "_shapes"),
    writes=("matched", "report"),
    attributes={
        "geometry": ("Derived", "feed shape matched to the public-service network; feed kept where unmatched")
    },
)
def match_stage(context, s, args):
    import time

    rules = DEFAULTS | {k: v for k, v in (context.config.get("transit_match") or {}).items() if k in DEFAULTS}
    graph, shapes = s["_graph"], s["_shapes"]
    router = Router(graph, rules)
    matched, started = {}, time.perf_counter()
    for i, (key, shape) in enumerate(shapes.items()):
        exceptions = [
            e
            for e in (context.config.get("transit_match") or {}).get("fold_exceptions", [])
            if key in e.get("shapes", ())
        ]
        result = match_shape(
            graph,
            shape["coords"],
            rules,
            router,
            shape.get("stops", ()),
            exceptions,
            shape.get("stop_names", ()),
            *spur_settings(context.config),
        )
        matched[key] = dict(result, routes=shape["routes"], modes=shape["modes"])
        if (i + 1) % 25 == 0:
            print(
                f"transit-match: {i + 1}/{len(shapes)} shapes, {time.perf_counter() - started:.0f} s",
                flush=True,
            )
    s["matched"] = matched
    s["report"] = summary(matched)


def shape_mode(key):
    """The mode in a shape key (city_bus_10_a-b → bus)."""
    parts = key.split("_")
    return parts[1] if len(parts) > 2 else "unknown"


def _at_spur(r, lon, lat):
    """A fold of a matched shape at one of its spur turns (the feed's own fold, taken through)."""
    return any(
        math.hypot((lon - x) * METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(lat)), (lat - y) * METRES_PER_DEGREE_LAT) <= SPUR_NEAR_M
        for x, y, *_ in r.get("spur_turns", ())
    )


def mid_route_places(matched, digits=4):
    """Mid-route folds left in matched shapes, other than spur turns: place → shape keys."""
    places = defaultdict(list)
    for key, r in matched.items():
        for lon, lat in r.get("mid_route_folds", ()):
            if not _at_spur(r, lon, lat):
                places[(round(lon, digits), round(lat, digits))].append(key)
    return dict(places)


def derived_places(matched):
    """Turns owed to a transit connector and spur turns on the spot, one row per shape and place."""
    owed = [
        dict(shape=k, at=[x, y], matched_deg=m, feed_deg=f, feed_off_m=d)
        for k, r in sorted(matched.items())
        for x, y, m, f, d in r.get("owed_turns", ())
    ]
    spurs = [
        dict(
            shape=k,
            at=[x, y],
            past_apex_m=past,
            stop=stop,
            legs_m=rest[0] if rest else None,
            known_defect="vehicle turns on the spot",
        )
        for k, r in sorted(matched.items())
        for x, y, past, stop, *rest in r.get("spur_turns", ())
    ]
    return owed, spurs


def after_repair(matched):
    """By mode, after the repair: turns (over 150 degrees within 30 m, reported), retraces, mid-route folds (refused),
    apex cuts and spikes kept, feed stretches."""
    modes = defaultdict(
        lambda: dict(
            shapes=0,
            reversals=0,
            mid_route_turns=0,
            retraces=0,
            mid_route_folds=0,
            apex_cuts=0,
            apex_kept=0,
            feed_stretches=0,
            feed_stretch_m=0.0,
        )
    )
    kept = []
    for key, r in matched.items():
        m = modes[shape_mode(key)]
        m["shapes"] += 1
        m["reversals"] += r.get("reversals", 0)
        m["mid_route_turns"] += r.get("mid_route_turns", 0)
        m["retraces"] += r.get("retraces", 0)
        m["mid_route_folds"] += sum(not _at_spur(r, lon, lat) for lon, lat in r.get("mid_route_folds", ()))
        m["apex_cuts"] += r.get("apex_cuts", 0)
        m["apex_kept"] += len(r.get("apex_kept", ()))
        m["feed_stretches"] += len(r.get("feed_stretches", ()))
        m["feed_stretch_m"] = round(
            m["feed_stretch_m"] + sum(f[1] - f[0] for f in r.get("feed_stretches", ())), 1
        )
        m["owed"] = m.get("owed", 0) + len(r.get("owed_turns", ()))
        m["spur"] = m.get("spur", 0) + len(r.get("spur_turns", ()))
        kept += [dict(shape=key, at=[x, y], reason=why) for x, y, why in r.get("apex_kept", ())]
        for name in ("loops_found", "loops_cut"):
            m[name] = m.get(name, 0) + r.get(name, 0)
        m["loops_allowed"] = m.get("loops_allowed", 0) + len(r.get("loops_allowed", ()))
        m["loops_refused"] = m.get("loops_refused", 0) + len(r.get("loops_refused", ()))
        m["loops_to_feed"] = m.get("loops_to_feed", 0) + len(r.get("loops_to_feed", ()))
    places = mid_route_places(matched)
    loop_places = defaultdict(lambda: dict(allowed=[], refused=[]))
    for key, r in matched.items():
        for lon, lat in r.get("loops_allowed", ()):
            loop_places[(round(lon, 4), round(lat, 4))]["allowed"].append(key)
        for lon, lat, _ in r.get("loops_refused", ()):
            loop_places[(round(lon, 4), round(lat, 4))]["refused"].append(key)
    owed, spurs = derived_places(matched)
    return dict(
        by_mode=dict(sorted(modes.items())),
        apex_kept=kept,
        owed=owed,
        spurs=spurs,
        loop_places=[dict(at=list(p), **v) for p, v in sorted(loop_places.items())],
        mid_route_places=[
            dict(at=list(p), shapes=sorted(k)) for p, k in sorted(places.items(), key=lambda kv: -len(kv[1]))
        ],
    )


def excused(place, shapes, exceptions, radius_m=15.0):
    """The configured exception covering a fold place, if any (same shapes, within radius_m)."""
    for e in exceptions or ():
        lon, lat = e["at"]
        if math.hypot(
            (place[0] - lon) * METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(lat)), (place[1] - lat) * METRES_PER_DEGREE_LAT
        ) <= e.get("radius_m", radius_m) and set(shapes) <= set(e["shapes"]):
            return e
    return None


def refuse_mid_route_folds(matched, key=None, exceptions=(), log=print):
    """A build never takes a match that still folds mid-route (no vehicle drives it; an articulated body folds),
    unless the fold is a spur turn on the spot (derived, printed) or the place is a recorded exception in the city
    configuration (`transit_match.fold_exceptions`: shapes, at, reason, date, status), printed on every run. Turns
    owed to a transit connector leave no fold; they are printed too."""
    owed, spurs = derived_places(matched)
    for o in owed:
        log(
            f"transit-match: turn owed to a transit connector at {o['at'][1]:.4f} N {o['at'][0]:.4f} E in {o['shape']}: "
            f"matched {o['matched_deg']:.0f} deg, feed {o['feed_deg']:.0f} deg at {o['feed_off_m']} m"
        )
    for o in spurs:
        log(
            f"transit-match: spur turn on the spot at {o['at'][1]:.4f} N {o['at'][0]:.4f} E in {o['shape']}: feed folds "
            f"{o['past_apex_m']:.0f} m past the matched apex, at stop {o['stop'] or 'none'}, legs {o['legs_m']} m apart; "
            f"turning loop owed"
        )
    if owed or spurs:
        log(
            f"transit-match: {len(owed)} turns owed to a transit connector, {len(spurs)} spur turns on the spot"
        )
    for shape, r in matched.items():
        for lon, lat in r.get("loops_allowed", ()):
            log(
                f"transit-match: circle at {lat:.4f} N {lon:.4f} E in {shape} allowed: the feed circles there too"
            )
        for lon, lat, why in r.get("loops_to_feed", ()):
            log(f"transit-match: circle at {lat:.4f} N {lon:.4f} E in {shape} takes the feed's line: {why}")
    places, refused = mid_route_places(matched), {}
    for shape, r in matched.items():
        for lon, lat, why in r.get("loops_refused", ()):
            refused.setdefault((round(lon, 4), round(lat, 4)), []).append(shape)
    for place, shapes in places.items():
        e = excused(place, shapes, exceptions)
        if e:
            log(
                f"transit-match: fold at {place[1]:.4f} N {place[0]:.4f} E in {len(shapes)} shapes excused "
                f"({e.get('status')}, {e.get('date')}): {e.get('reason')}"
            )
        else:
            refused[place] = shapes
    if refused:
        listed = "; ".join(
            f"{lat:.4f} N {lon:.4f} E ({len(k)} shapes, e.g. {k[0]})"
            for (lon, lat), k in sorted(refused.items(), key=lambda kv: -len(kv[1]))[:10]
        )
        raise ValueError(
            f"transit-match {key or ''}: {sum(map(len, refused.values()))} mid-route folds or refused circles in "
            f"{len(refused)} places remain after repair and are not recorded exceptions: {listed}. "
            f"See docs/MUNICIPAL.md."
        )


def summary(matched):
    if not matched:
        return dict(shapes=0)
    values = list(matched.values())
    sorted(values, key=lambda r: -r["max_deviation_m"])
    return dict(
        shapes=len(values),
        feed_km=round(sum(r["feed_length_m"] for r in values) / 1000, 1),
        unmatched_km=round(sum(r["unmatched_m"] for r in values) / 1000, 2),
        # Beyond the city bounds the graph ends and shapes keep the feed geometry: not a matching failure.
        unmatched_beyond_bounds_km=round(sum(r.get("unmatched_outside_m", 0) for r in values) / 1000, 2),
        unmatched_inside_bounds_km=round(
            sum(r["unmatched_m"] - r.get("unmatched_outside_m", 0) for r in values) / 1000, 2
        ),
        shapes_leaving_bounds=sum(r.get("unmatched_outside_m", 0) > 0 for r in values),
        shapes_with_breaks=sum(r["breaks"] > 0 for r in values),
        shapes_over_15m_deviation=sum(r["max_deviation_m"] > 15 for r in values),
        excursions_cut=sum(r.get("excursions_cut", 0) for r in values),
        retraces=sum(r.get("retraces", 0) for r in values),
        shapes_with_retraces=sorted(k for k, r in matched.items() if r.get("retraces")),
        after_repair=after_repair(matched),
        worst=[
            dict(
                shape=k,
                routes=r["routes"],
                max_deviation_m=r["max_deviation_m"],
                unmatched_m=r["unmatched_m"],
                breaks=r["breaks"],
            )
            for k, r in sorted(matched.items(), key=lambda kv: -kv[1]["max_deviation_m"])[:15]
        ],
    )


def transit_match_command(args):
    """`./city municipal transit-match <city>`: match the feed's shapes; optionally write a variant of a bundle's transit file."""
    import os
    import shutil

    from .context import ROOT, BuildContext, area, write_json
    from .stages import DEFAULT_CAP_BYTES, StageStore, default_root, write_manifest
    from .street_atlas import store as store_hashed

    config = area(args.city)
    context = BuildContext(config, args.cache, args.offline)
    store = None if args.no_stage_cache else StageStore(args.stage_cache or default_root(context.cache))
    out = Path(args.out or ROOT / "generated" / f"{config['id']}-transit-match").resolve()
    state = {}
    rows = TRANSIT.run(context, state, args, store=store, area=f"{config['id']}-transit-match")
    report = state["report"]
    if report.get("retraces"):
        # Gate: a matched shape never goes out and straight back (an articulated body folds on it).
        raise SystemExit(
            f"transit-match gate: {report['retraces']} out-and-back retraces remain in "
            f"{len(report['shapes_with_retraces'])} shapes, e.g. {report['shapes_with_retraces'][:5]}"
        )

    out.mkdir(parents=True, exist_ok=True)
    stored = store_hashed(
        out,
        "transit-match",
        dict(
            version=1,
            feed=state["feed"],
            graph=state["graph"],
            rules=DEFAULTS | {k: v for k, v in (config.get("transit_match") or {}).items() if k in DEFAULTS},
            shapes=state["matched"],
        ),
    )
    write_json(
        out / "report.json", dict(feed=state["feed"], graph=state["graph"], report=state["report"], **stored)
    )
    write_manifest(out / "stages.json", TRANSIT, config["id"], rows, store)
    if store:
        store.record_run(f"{config['id']}-transit-match")
        store.prune(args.stage_cache_cap or DEFAULT_CAP_BYTES)
    if args.mode == "all":
        # Publish for area builds, found by extract and feed (registry_matched); a partial run is not published.
        osm_sha, feed_sha, open_ways = city_sources(context, config)
        key = match_key(
            osm_sha,
            feed_sha,
            open_ways,
            (config.get("transit_match") or {}).get("fold_exceptions", []),
            spur_settings(config),
        )
        published = StageStore(args.stage_cache or default_root(context.cache)).publish(
            "transit-match",
            key,
            dict(version=1, key=key, feed=state["feed"], graph=state["graph"], shapes=state["matched"]),
        )
        print(f"published {published}")
    if args.variant_of:
        # A copy of a built bundle's scene whose transit file has the matched shapes (for the transit carriageway
        # gate); every other file is linked, not copied.
        bundle = Path(args.variant_of).resolve()
        variant = out / "variant"
        if variant.exists():
            shutil.rmtree(variant)
        variant.mkdir()
        scene = json.loads((bundle / "scene.json").read_text())
        transit = json.loads((bundle / scene["liveTransit"]["file"]).read_text())
        replaced = replace_shapes(transit, state["matched"])
        written = store_hashed(variant, "transit", replaced)
        for item in bundle.iterdir():
            if (
                item.name not in {"scene.json", scene["liveTransit"]["file"]}
                and not (variant / item.name).exists()
            ):
                os.symlink(item, variant / item.name)
        scene["liveTransit"] = dict(scene["liveTransit"], **written)
        write_json(variant / "scene.json", scene)
    report = state["report"]
    print(
        f"{out}: {report['shapes']} shapes, {report.get('feed_km')} km; unmatched {report.get('unmatched_km')} km; "
        f"{report.get('shapes_with_breaks')} with breaks; {report.get('shapes_over_15m_deviation')} over 15 m from the feed"
    )
    repaired = report.get("after_repair") or {}
    for mode, m in (repaired.get("by_mode") or {}).items():
        print(
            f"  {mode}: {m['shapes']} shapes; after repair {m['reversals']} turns over 150 deg in 30 m "
            f"({m['mid_route_turns']} mid-route, reported), {m['retraces']} retraces, {m['mid_route_folds']} mid-route "
            f"folds; {m['apex_cuts']} apex cuts, {m['apex_kept']} spikes kept; {m['feed_stretches']} feed stretches "
            f"({m['feed_stretch_m']} m); {m.get('owed', 0)} turns owed to a transit connector, {m.get('spur', 0)} "
            f"spur turns on the spot"
        )
    for mode, m in (repaired.get("by_mode") or {}).items():
        print(
            f"  {mode}: circles {m.get('loops_found', 0)} found, {m.get('loops_cut', 0)} cut, "
            f"{m.get('loops_allowed', 0)} allowed from the feed, {m.get('loops_to_feed', 0)} on the feed's line "
            f"(circle with a stop, not in the feed), {m.get('loops_refused', 0)} refused"
        )
    for place in repaired.get("loop_places") or []:
        print(
            f"  circle at {place['at'][1]:.4f} N {place['at'][0]:.4f} E: allowed {len(place['allowed'])}, "
            f"refused {len(place['refused'])}"
        )
    for item in repaired.get("apex_kept") or []:
        print(
            f"  spike kept at {item['at'][1]:.5f} N {item['at'][0]:.5f} E in {item['shape']}: {item['reason']}"
        )
    for place in (repaired.get("mid_route_places") or [])[:10]:
        print(
            f"  mid-route fold at {place['at'][1]:.4f} N {place['at'][0]:.4f} E: {len(place['shapes'])} shapes "
            f"(an area build refuses this match unless it is a recorded exception)"
        )
