# SPDX-License-Identifier: GPL-3.0-or-later
"""Transit lanes, stage 2 (docs/MUNICIPAL.md): lane-level paths for the timetable's shapes in a slice.

For every shape that runs within `bubble_m` of the slice's centre, between its first and last metre inside the bubble:
- pieces in shape order, continuous in shape metres: a lane of the network ("lane"), a connector through a joint the
  game does not join directly ("conn", built as stage 1 builds them), a stated lane change between parallel lanes of
  one segment ("change"), or a stretch off the network ("off", the timetable's shape is kept there);
- the lane of each piece and its evidence: observed (a mapped bus or psv lane, or the stop's bound lane), derived (the
  lanes allowed for the coming movement, or the only lane), estimated (the kerb lane by default);
- every pattern stop in the range linked to the lane and lane metre where the bus stands, with a pull-in and pull-out
  stretch in lane metres, or listed unlinked with the reason.

Inputs are the bundle's own files only (lane network, shipped timetable, tiles for the paved model); nothing here
names a place. Defaults are generic; a city may override them in its configuration (`transit_lanes`). The file
records the values it assumed. `serialise` is the one place the layout is decided.
"""

from . import city_defaults as defaults
import hashlib
import json
import math
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

from shapely.geometry import LineString, Point
from shapely.ops import substring

from .geo import NorthFrame
from .transit_junctions import DEFAULTS as STAGE1
from .transit_junctions import (
    STAGE_NODES,
    Network,
    build_connector,
    joins_directly,
    lane_pairs,
    paved_model,
    segment_key,
    segment_runs,
    shape_hash,
    way_pieces,
)

DEFAULTS = dict(
    bubble_m=600.0,  # a shape is in the slice where it runs within this of the slice centre
    change_m=30.0,  # length of a stated lane change (Estimated)
    change_before_m=20.0,  # a change for a movement ends this far before the segment's end (Estimated)
    pull_in_m=20.0,  # a bus leaves its lane for the stop over this many lane metres before standing (Estimated)
    pull_out_m=15.0,  # ... and returns over this many after it (Estimated)
    stop_link_m=20.0,  # a pattern stop links to its platform's bound lane within this of the stop's shape metre
    off_min_m=5.0,  # an off-network stretch shorter than this is absorbed by its neighbours
    off_m=12.0,  # a shape point farther than this from every lane is off the network (traffic session)
    bridge_m=25.0,  # an off stretch shorter than this between two lanes is bridged by a straight join
    cut_ratio=2.0,  # path over this times the shape between two anchors: off, the shape cuts across
    position_bound_m=20.0,  # gate: a connector end within this of its true timetable position (turns: the path is
    # really longer than the shape that cuts the corner)
    position_bound_lane_m=15.0,  # gate: a lane piece end within this of its true timetable position
    stop_platform_m=15.0,  # a timetable stop farther than this along the shape from its mapped platform: unlinked
    connector_budget=40,  # paved-model trials per connector
)
VERSION = 2


# ------------------------------------------------------------------------------------------------ network


def load_network(bundle, nodes, rules):
    """The lane network of the bundle in a local frame about the slice's nodes (stage 1's set-up)."""
    from shapely.strtree import STRtree

    scene = json.loads((bundle / "scene.json").read_text())
    network_file = scene["trafficNetwork"]["file"]
    raw = (bundle / network_file).read_bytes()
    data = json.loads(raw)
    node_ll = {}
    for lane in data["lanes"]:
        for end, c in (("from", lane["coordinates"][0]), ("to", lane["coordinates"][-1])):
            if lane[end] in nodes:
                node_ll[lane[end]] = c
    centre = [
        sum(c[0] for c in node_ll.values()) / len(node_ll),
        sum(c[1] for c in node_ll.values()) / len(node_ll),
    ]
    frame = NorthFrame(*centre)
    network = Network(data, frame)
    network.by_segment = defaultdict(list)
    ways_at = defaultdict(set)
    for lane in data["lanes"]:
        network.by_segment[segment_key(lane)].append(lane)
        ways_at[lane["from"]].add(segment_key(lane)[0])
        ways_at[lane["to"]].add(segment_key(lane)[0])
    network.degree = {n: len(w) for n, w in ways_at.items()}
    reach = rules["bubble_m"] + 600.0
    near = [
        lid
        for lid, lane in network.lanes.items()
        if rules.get("areas") or any(math.dist(frame.to(c), (0.0, 0.0)) < reach for c in lane["coordinates"])
    ]
    network.indexed = [(lid, LineString(network.line(lid))) for lid in near]
    tree = STRtree([ls for _, ls in network.indexed])
    platforms = defaultdict(list)
    for p in data.get("platforms", []):
        if p.get("gtfsStopId"):
            platforms[str(p["gtfsStopId"])].append(p)
    nodes_xy = {n: frame.to(c) for n, c in node_ll.items()}
    return dict(
        nodes_xy=nodes_xy,
        scene=scene,
        network_file=network_file,
        network_sha256=hashlib.sha256(raw).hexdigest(),
        data=data,
        frame=frame,
        network=network,
        tree=tree,
        platforms=platforms,
        centre=centre,
    )


def platform_aliases(platforms, stops, frame, limit):
    """Find conservative, estimated aliases for stops without an explicit platform ID.

    Names must agree and the observed coordinates must be close. A platform
    already assigned to another GTFS stop is eligible only when that stop
    has the same name and is within 3 m. Distinct nearby platforms remain
    ambiguous. The normal lane and along-shape gates still apply afterwards.
    """
    from shapely.strtree import STRtree

    def name(value):
        return " ".join(unicodedata.normalize("NFKC", value or "").casefold().split())

    if not platforms:
        return {}
    points = [Point(frame.to(p["xy"])) for p in platforms]
    tree = STRtree(points)
    explicit = {str(p["gtfsStopId"]) for p in platforms if p.get("gtfsStopId")}
    aliases = {}
    for stop_id, row in stops.items():
        stop_id = str(stop_id)
        if stop_id in explicit or len(row) < 3 or not name(row[0]):
            continue
        point = Point(frame.to((row[1], row[2])))
        candidates = []
        for i in tree.query(point, predicate="dwithin", distance=limit):
            platform = platforms[i]
            if name(platform.get("name")) != name(row[0]):
                continue
            other_id = platform.get("gtfsStopId")
            eligible = True
            if other_id:
                other = stops.get(str(other_id))
                eligible = bool(other and len(other) >= 3 and name(other[0]) == name(row[0])
                                and point.distance(Point(frame.to((other[1], other[2])))) <= 3.0)
            candidates.append((point.distance(points[i]), str(platform["id"]), i, eligible))
        if not candidates:
            continue
        candidates.sort()
        best = candidates[0][2]
        if not candidates[0][3]:
            continue
        # Multiple representations of the same physical platform are safe
        # only when they bind to the same lanes and lie within one metre.
        if any(set(platforms[i].get("lanes", [])) != set(platforms[best].get("lanes", []))
               or points[i].distance(points[best]) > 1.0 for _, _, i, _ in candidates[1:]):
            continue
        aliases[stop_id] = dict(platforms[best], binding="Estimated")
    return aliases


# ------------------------------------------------------------------------------------------------ lane choice


def choose_lane(network, seg, next_seg, stop_lanes):
    """(lane id, evidence, reason) for a segment: the stop's bound lane; a mapped bus or psv lane allowed for the
    coming movement; the kerb-most lane allowed for it; else the kerb lane."""
    lanes = sorted(network.by_segment.get(seg, []), key=lambda l: -(l.get("offsetM") or 0.0))  # kerb first
    if not lanes:
        return None, None, "no lane"
    if len(lanes) == 1:
        return lanes[0]["id"], "derived", "only lane"
    ids = [l["id"] for l in lanes]
    for lid in ids:
        if lid in stop_lanes:
            return lid, "observed", "the stop's bound lane"
    allowed = ids
    if next_seg is not None:
        reach = {a for a, b in lane_pairs(network, seg, next_seg)}
        restricted = [lid for lid in ids if lid in reach]
        if restricted and len(restricted) < len(ids):
            allowed = restricted
    transit = [lid for lid in allowed if network.lanes[lid].get("transit")]
    if transit:
        return transit[0], "observed", "mapped bus or psv lane"
    if allowed is not ids:
        return (
            allowed[0],
            "derived",
            "lanes allowed for the coming movement (turn:lanes or the network's movements)",
        )
    return ids[0], "estimated", "kerb lane by default"


# ------------------------------------------------------------------------------------------------ one shape


def shape_range(line, rules, region=None):
    """First and last local metre of the shape within bubble_m of the frame origin (or inside `region`, the lane
    network's coverage for a rolled-out pass), or None. A shape that leaves and re-enters keeps one range: the
    stretches between are off-network pieces."""
    if region is not None:
        inside = line.intersection(region)
        parts = [g for g in getattr(inside, "geoms", [inside]) if not g.is_empty and g.length > 1.0]
        if not parts:
            return None
        ends = [line.project(Point(c)) for g in parts for c in (g.coords[0], g.coords[-1])]
        return min(ends), max(ends)
    inside = [line.project(Point(p)) for p in line.coords if math.hypot(*p) <= rules["bubble_m"]]
    return (min(inside), max(inside)) if inside else None


def lane_metre(network, lane_id, line, shape_m):
    return LineString(network.line(lane_id)).project(line.interpolate(shape_m))


def _order_lane(network, seg, order):
    """The lane of a segment with this order, else the nearest order it has."""
    lanes = network.by_segment.get(seg, [])
    if not lanes:
        return None
    return min(lanes, key=lambda l: (abs((l.get("order") or 0) - order), -(l.get("offsetM") or 0.0)))["id"]


def _kerb_order(network, seg):
    lanes = network.by_segment.get(seg, [])
    return max(lanes, key=lambda l: l.get("offsetM") or 0.0).get("order") or 0 if lanes else 0


def stretches_of(network, runs):
    """Runs grouped into stretches: consecutive segments joined at a node where only this road goes on (degree 2, the
    game continues a lane along it); a junction node, a missing joint or an off stretch ends a stretch."""
    out, current = [], []
    for seg, a, b in runs:
        if seg is None:
            if current:
                out.append(current)
                current = []
            out.append([(None, a, b)])
            continue
        if current:
            prev = current[-1][0]
            if prev[2] != seg[1] or network.degree.get(seg[1], 0) > 2:
                out.append(current)
                current = []
        current.append((seg, a, b))
    if current:
        out.append(current)
    return out


def choose_order(network, stretch, next_first, stop_lanes):
    """(order, evidence, reason) for a stretch: the stop's bound lane; a mapped bus or psv lane allowed for the coming
    movement; the kerb-most lane allowed for it; the only lane; else the kerb lane."""
    segs = [s for s, _, _ in stretch]
    last = segs[-1]
    lanes = network.by_segment.get(last, [])
    if all(len(network.by_segment.get(s, [])) <= 1 for s in segs):
        return _kerb_order(network, last), "derived", "only lane"
    for s in segs:
        for l in network.by_segment.get(s, []):
            if l["id"] in stop_lanes:
                observed = stop_lanes[l["id"]] == "Observed"
                return (
                    l.get("order") or 0,
                    "observed" if observed else "derived",
                    "the stop's bound lane"
                    + ("" if observed else " (the platform's lane binding is estimated)"),
                )
    ids = [l["id"] for l in sorted(lanes, key=lambda l: -(l.get("offsetM") or 0.0))]
    allowed = ids
    if next_first is not None:
        reach = {a for a, b in lane_pairs(network, last, next_first)}
        restricted = [lid for lid in ids if lid in reach]
        if restricted and len(restricted) < len(ids):
            allowed = restricted
    transit = [lid for lid in allowed if network.lanes[lid].get("transit")]
    if transit:
        return network.lanes[transit[0]].get("order") or 0, "observed", "mapped bus or psv lane"
    if allowed is not ids:
        return (
            network.lanes[allowed[0]].get("order") or 0,
            "derived",
            "lanes allowed for the coming movement (turn:lanes or the network's movements)",
        )
    return _kerb_order(network, last), "estimated", "kerb lane by default"


def connector_for(network, connectors, a, b, room, key, rules, paved):
    """The connector from lane a to lane b whose setback fits the `room` left on lane a (a connector cached for another
    shape may reach further back than this shape's piece on a allows: then a variant with its own id)."""
    cid = f"c:{a}>{b}"
    con = connectors.get(cid)
    if con is None or con["setback"] > room + 0.5:
        if con is not None:
            cid = f"{cid}~{room:.1f}"
        if cid not in connectors:
            built = build_connector(
                network,
                a,
                b,
                STAGE1,
                max_setback=max(0.0, room),
                paved=paved,
                budget=rules["connector_budget"],
            )
            connectors[cid] = dict(built, id=cid, from_=a, to=b, shapes=set())
        con = connectors[cid]
    con["shapes"].add(key)
    return con


def lane_step_allowed(network, a, b):
    """The game drives from lane a into lane b by itself: the same lane, a direct join, or the next lane of the same
    order across a node where only this road goes on."""
    if a == b or joins_directly(network.line(a), network.line(b), STAGE1):
        return True
    la, lb = network.lanes[a], network.lanes[b]
    return (
        la["to"] == lb["from"]
        and network.degree.get(la["to"], 0) <= 2
        and (la.get("order") or 0) == (lb.get("order") or 0)
    )


def repair(network, line, pieces, connectors, key, rules, paved, lo, hi):
    """A connector wherever two consecutive lane pieces are not a step the game drives by itself (a shape that turns
    back or crosses to another carriageway), then shape metres made continuous from lo to hi."""
    bridged = []
    for k, p in enumerate(
        pieces
    ):  # an off stretch under bridge_m between two lanes: a straight join (Estimated)
        if (
            p[0] == "off"
            and 0 < k < len(pieces) - 1
            and pieces[k - 1][0] == "lane"
            and pieces[k + 1][0] == "lane"
            and p[2] - p[1] < rules["bridge_m"]
        ):
            bridged.append(
                [
                    "join",
                    pieces[k - 1][1],
                    pieces[k + 1][1],
                    p[1],
                    p[2],
                    "off-network gap of %.1f m bridged by a straight join" % (p[2] - p[1]),
                ]
            )
        else:
            bridged.append(p)
    pieces = bridged
    out = []
    for p in pieces:
        if (
            out
            and out[-1][0] == "lane"
            and p[0] == "lane"
            and not lane_step_allowed(network, out[-1][1], p[1])
        ):
            prev = out[-1]
            con = connector_for(
                network,
                connectors,
                prev[1],
                p[1],
                network.lanes[prev[1]]["lengthM"] - prev[2],
                key,
                rules,
                paved,
            )
            cid = con["id"]
            local = substring(line, prev[4], max(p[5], prev[4] + 1.0))
            s0 = prev[4] + local.project(Point(con["points"][0]))
            s1 = max(s0, prev[4] + local.project(Point(con["points"][-1])))
            prev[3], prev[5] = max(prev[2], network.lanes[prev[1]]["lengthM"] - con["setback"]), s0
            out.append(["conn", cid, 0.0, LineString(con["points"]).length, s0, s1, "derived"])
            p = list(p)
            p[2], p[4] = max(p[2], con["end"]) if p[2] < con["end"] else p[2], s1
            p[3] = max(p[3], p[2])
        out.append(p)
    span = lambda q: (
        (4, 5)
        if q[0] in ("lane", "conn")
        else (5, 6)
        if q[0] == "change"
        else (3, 4)
        if q[0] == "join"
        else (1, 2)
    )  # noqa: E731
    cursor = lo
    for q in out:
        i, j = span(q)
        q[i] = cursor
        q[j] = max(q[j], cursor)
        cursor = q[j]
    if out:
        i, j = span(out[-1])
        out[-1][j] = max(hi, out[-1][i])
    return out


def _path(q):
    """Path metres a vehicle drives on a piece: lane and connector metres; a change, join or off keeps its shape span."""
    if q[0] in ("lane", "conn"):
        return max(0.0, q[3] - q[2])
    i, j = (5, 6) if q[0] == "change" else (3, 4) if q[0] == "join" else (1, 2)
    return max(0.0, q[j] - q[i])


def _span_idx(q):
    return (
        (4, 5)
        if q[0] in ("lane", "conn")
        else (5, 6)
        if q[0] == "change"
        else (3, 4)
        if q[0] == "join"
        else (1, 2)
    )


def retime(pieces, lo, hi, extra=(), true_m=None, anchor_min_m=5.0):
    """Shape metres from the path, linear within every piece, so no piece sprints and a reader may interpolate inside a
    piece. Anchors lie on piece boundaries only: the range ends; the ends of off stretches (the timetable's own shape);
    the ends of lane pieces of anchor_min_m or more at the true projection of the lane point on the shape (`true_m`);
    and `extra` (piece, shape metre at its start): the linked stops, whose pieces start at the standing point. A stop
    outranks every other anchor it disagrees with. Between anchors shape metres follow path metres. Returns (pieces,
    anchors as (path metre, shape metre), path metre at every piece start)."""
    pieces = [q for q in pieces if not (q[0] == "lane" and _path(q) < 0.01)] or pieces
    index = {id(q): k for k, q in enumerate(pieces)}
    cum = [0.0]
    for q in pieces:
        cum.append(cum[-1] + _path(q))
    pos = [(0.0, lo, 1), (cum[-1], hi, 1)]
    for k, q in enumerate(pieces):
        i, j = _span_idx(q)
        if q[0] == "off":
            pos += [(cum[k], q[i], 1), (cum[k + 1], q[j], 1)]
        elif q[0] == "lane" and true_m is not None and _path(q) >= anchor_min_m:
            t0, t1 = true_m(q, 0), true_m(q, 1)
            if 0.5 * _path(q) <= t1 - t0 <= 2.0 * _path(q):  # only a lane that runs along the shape
                pos += [(cum[k], t0, 0), (cum[k + 1], t1, 0)]
    stops = [(cum[index[id(piece)]] + f * _path(piece), m) for piece, f, m in extra if id(piece) in index]
    for xs, ms in stops:  # weaker anchors that disagree with a stop give way
        pos = [(x, m, r) for x, m, r in pos if r >= 2 or not ((x < xs and m > ms) or (x > xs and m < ms))]
    pos += [(x, m, 2) for x, m in stops]
    pos.sort(key=lambda t: (t[0], -t[2]))
    clean, ranks = [], []
    for x, m, r in pos:
        if clean and x <= clean[-1][0] + 1e-6:
            if r > ranks[-1]:
                clean[-1], ranks[-1] = (clean[-1][0], m), r
            continue
        if clean and m < clean[-1][1]:
            if r <= ranks[-1]:
                continue
            while (
                clean and m < clean[-1][1] and ranks[-1] < r
            ):  # the stronger later anchor removes weaker earlier ones
                clean.pop(), ranks.pop()
            if clean and m < clean[-1][1]:
                continue
        clean.append((x, m))
        ranks.append(r)

    def shape_at(x):
        for (x0, m0), (x1, m1) in zip(clean, clean[1:]):
            if x <= x1 + 1e-9:
                return m0 + (m1 - m0) * ((x - x0) / (x1 - x0) if x1 > x0 else 1.0)
        return clean[-1][1]

    for k, q in enumerate(pieces):
        i, j = _span_idx(q)
        q[i], q[j] = shape_at(cum[k]), shape_at(cum[k + 1])
    return pieces, clean, cum


def _span(q):
    i, j = _span_idx(q)
    return q[j] - q[i]


def cut_across(pieces, clean, cum, ratio=2.0, min_path_m=5.0):
    """Stretches where the path between two anchors is more than `ratio` times the shape (the lane path follows a
    mapped loop or ramp; the timetable shape cuts across): the pieces wholly inside become one off stretch, so the bus
    keeps its timetable shape there (reviewer, 2026-12-13). Returns (pieces, stretches as (path from, path to))."""
    marks = [
        (x0, x1)
        for (x0, m0), (x1, m1) in zip(clean, clean[1:])
        if x1 - x0 >= min_path_m and (x1 - x0) > ratio * max(m1 - m0, 1e-6)
    ]
    if not marks:
        return pieces, []
    out, k = [], 0
    while k < len(pieces):
        inside = next(((x0, x1) for x0, x1 in marks if cum[k] >= x0 - 1e-6 and cum[k + 1] <= x1 + 1e-6), None)
        if inside is None or pieces[k][0] == "off":
            out.append(pieces[k])
            k += 1
            continue
        j = k
        while j + 1 < len(pieces) and cum[j + 2] <= inside[1] + 1e-6 and pieces[j + 1][0] != "off":
            j += 1
        a, b = _span_idx(pieces[k]), _span_idx(pieces[j])
        out.append(["off", pieces[k][a[0]], pieces[j][b[1]], "shape cuts across the mapped path"])
        k = j + 1
    return out, marks


def handover_projection(line, point, metre, boundary):
    """Project locally, allowing one more window into the adjacent timetable gap if clipped."""
    lo, hi = max(0.0, metre - 150.0), min(line.length, metre + 150.0)
    projected = lo + substring(line, lo, hi).project(point)
    # Retiming a cut across a long ramp can move a lane end beyond the local search.
    # Stay inside this gap and never search the whole shape (it may double back).
    if abs(projected - hi) < 1e-6 and boundary > hi:
        hi = min(boundary, line.length, hi + 150.0)
    elif abs(projected - lo) < 1e-6 and boundary < lo:
        lo = max(boundary, 0.0, lo - 150.0)
    else:
        return projected
    return lo + substring(line, lo, hi).project(point)


def shape_pieces(ctx, key, pts, patterns, rules, connectors, paved):
    """Pieces (local metres) and stops of one shape, or (None, reason)."""
    network, frame = ctx["network"], ctx["frame"]
    xy = [frame.to(c[:2]) for c in pts]
    line = LineString(xy)
    span = shape_range(line, rules, ctx.get("region"))
    if span is None or span[1] - span[0] < 1.0:
        return None, "not in the slice"
    lo, hi = span
    runs = segment_runs(way_pieces(line, network, ctx["tree"], dict(STAGE1, group_m=rules["off_m"]), lo, hi))
    changed = True
    while changed:  # off stretches under off_min_m go to their neighbours
        changed = False
        for k, r in enumerate(runs):
            if r[0] is None and r[2] - r[1] < rules["off_min_m"] and len(runs) > 1:
                if k > 0:
                    runs[k - 1][2] = r[2]
                else:
                    runs[k + 1][1] = r[1]
                del runs[k]
                changed = True
                break
    runs[0][1], runs[-1][2] = lo, hi
    scale = pts[-1][2] / line.length if line.length else 1.0
    stops = []
    for pattern in patterns:
        for seq, (stop_id, match) in enumerate(zip(pattern["stops"], pattern["matches"])):
            if not match:  # a stop the timetable could not place on its shape
                continue
            m = match[0] / scale
            if lo <= m <= hi and not any(s["stop"] == str(stop_id) and abs(s["m"] - m) < 1 for s in stops):
                stops.append(dict(seq=seq, stop=str(stop_id), m=m))
    stop_lanes = {}
    for s in stops:
        for p in ctx["platforms"].get(s["stop"], []):
            for lid in p.get("lanes", []):
                if stop_lanes.get(lid) != "Observed":
                    stop_lanes[lid] = p.get("binding", "Estimated")

    def lm(lane, m):
        return LineString(network.line(lane)).project(line.interpolate(m))

    groups = stretches_of(network, runs)
    pieces, prev_lane, used_end = [], None, {}
    for gi, group in enumerate(groups):
        if group[0][0] is None:
            pieces.append(
                ["off", group[0][1], group[0][2], "no lane within %g m of the shape" % rules["off_m"]]
            )
            prev_lane = None
            continue
        nxt = next((g[0][0] for g in groups[gi + 1 :] if g[0][0] is not None), None)
        nxt = nxt if nxt is not None and nxt[1] == group[-1][0][2] else None
        order, evidence, reason = choose_order(network, group, nxt, stop_lanes)
        entry_order = order
        a0 = group[0][1]
        if prev_lane is not None:
            first = group[0][0]
            pairs = [
                bb
                for aa, bb in lane_pairs(network, segment_key(network.lanes[prev_lane]), first)
                if aa == prev_lane
            ]
            want = _order_lane(network, first, order)
            entry = want if want in pairs or not pairs else pairs[0]
            entry_order = network.lanes[entry].get("order") or 0
            if not joins_directly(network.line(prev_lane), network.line(entry), STAGE1):
                last = (
                    pieces[-1] if pieces and pieces[-1][0] == "lane" and pieces[-1][1] == prev_lane else None
                )
                room = network.lanes[prev_lane]["lengthM"] - (last[2] if last else 0.0)
                con = connector_for(network, connectors, prev_lane, entry, room, key, rules, paved)
                cid = con["id"]
                used_end[entry] = max(used_end.get(entry, 0.0), con["end"])
                # project the connector's ends on the shape near this joint only (a shape may pass a place twice)
                lo_w = pieces[-1][4] if pieces and pieces[-1][0] == "lane" else max(0.0, a0 - 60.0)
                hi_w = min(line.length, group[0][2] + 60.0)
                local = substring(line, lo_w, hi_w)
                s0 = lo_w + local.project(Point(con["points"][0]))
                s1 = max(s0, lo_w + local.project(Point(con["points"][-1])))
                if pieces and pieces[-1][0] == "lane":
                    pieces[-1][3] = max(pieces[-1][2], network.lanes[prev_lane]["lengthM"] - con["setback"])
                    pieces[-1][5] = s0
                pieces.append(["conn", cid, 0.0, LineString(con["points"]).length, s0, s1, "derived"])
                a0 = s1
        # within the stretch: lanes of the entry order up to the change, then of the chosen order. A change may span
        # segment joints of the stretch (lanes continue across them), so it gets its full length where it can.
        stop_here = sorted(
            s["m"]
            for s in stops
            if group[0][1] <= s["m"] <= group[-1][2]
            and any(l["id"] in stop_lanes for g in group for l in network.by_segment.get(g[0], []))
        )
        start_at = max(a0, group[0][1])
        change_end = change_start = None
        if entry_order != order:
            end = (
                (stop_here[0] - rules["pull_in_m"]) if stop_here else group[-1][2] - rules["change_before_m"]
            )
            end = min(max(end, start_at + 1.0), group[-1][2])
            change_end, change_start = end, max(start_at, end - rules["change_m"])
        seg_at = lambda m: next((g[0] for g in group if g[1] - 1e-6 <= m <= g[2] + 1e-6), group[-1][0])  # noqa: E731
        first_piece = True
        for gk, (seg, a, b) in enumerate(group):
            a = max(a, start_at) if gk == 0 else a
            for lo_p, hi_p, ordr in (
                (a, b, entry_order) if change_start is None else (a, min(b, change_start), entry_order),
                (None, None, None) if change_start is None else (max(a, change_end), b, order),
            ):
                if lo_p is None or hi_p - lo_p <= 0.05:
                    continue
                if change_start is None:
                    ordr = order
                lane = _order_lane(network, seg, ordr)
                lf = (
                    connectors[pieces[-1][1]]["end"]
                    if first_piece
                    and pieces
                    and pieces[-1][0] == "conn"
                    and pieces[-1][1].split(">")[-1].split("~")[0] == lane
                    else lm(lane, lo_p)
                )
                ev, why = (
                    (evidence, reason) if ordr == order else ("derived", "the lane the joint leads into")
                )
                if (
                    change_start is not None
                    and lo_p >= change_end - 1e-6
                    and pieces
                    and pieces[-1][0] != "change"
                ):
                    pass
                pieces.append(["lane", lane, lf, max(lf, lm(lane, hi_p)), lo_p, hi_p, ev, why])
                first_piece = False
                prev_lane = lane
            if (
                change_start is not None
                and seg == seg_at(change_start)
                and not any(q[0] == "change" and q[5] == change_start for q in pieces[-3:])
            ):
                lane_e = _order_lane(network, seg, entry_order)
                lane_t = _order_lane(network, seg_at(change_end), order)
                note = (
                    None
                    if change_end - change_start >= 10.0
                    else "turn-in: a change under 10 m (the stretch has no more room)"
                )
                change = [
                    "change",
                    lane_e,
                    lane_t,
                    lm(lane_e, change_start),
                    lm(lane_t, change_end),
                    change_start,
                    change_end,
                    "estimated",
                    note,
                ]
                # the change goes after the pieces that end at its start and before those that begin at its end
                k = len(pieces)
                while k > 0 and pieces[k - 1][0] == "lane" and pieces[k - 1][4] >= change_end - 1e-6:
                    k -= 1
                pieces.insert(k, change)
                prev_lane = lane_t if pieces[-1] is change else prev_lane
    pieces = repair(network, line, pieces, connectors, key, rules, paved, lo, hi)
    pieces = [q for q in pieces if not (q[0] == "lane" and _path(q) < 0.01)]

    def con_from(q):
        return q[1][2:].split("~")[0].split(">")[0]

    k = 0
    while k + 1 < len(
        pieces
    ):  # a connector abandoned at once (the next one leaves the same lane): the bus never took it
        if (
            pieces[k][0] == "conn"
            and pieces[k + 1][0] == "conn"
            and con_from(pieces[k]) == con_from(pieces[k + 1])
        ):
            pieces.pop(k)
            continue
        k += 1
    for k in range(1, len(pieces)):  # a lane entered and left by a connector at once: it starts at its joint
        q = pieces[k]
        if q[0] == "lane" and _path(q) < 0.05 and pieces[k - 1][0] == "lane" and pieces[k - 1][1] != q[1]:
            q[2] = 0.0
    linked = []
    for s in stops:  # linked on the projected spans, before re-timing
        platforms = ctx["platforms"].get(s["stop"], [])
        if not platforms:
            linked.append(
                dict(s, lane=None, unlinked="no platform with this stop's GTFS id in the lane network")
            )
            continue
        bound = {lid for p in platforms for lid in p.get("lanes", [])}
        if not bound:
            linked.append(dict(s, lane=None, unlinked="the platform is bound to no lane"))
            continue
        here = next(
            (
                p
                for p in pieces
                if p[0] == "lane"
                and p[1] in bound
                and p[4] - rules["stop_link_m"] <= s["m"] <= p[5] + rules["stop_link_m"]
            ),
            None,
        )
        if here is None:
            on_path = {p[1] for p in pieces if p[0] == "lane"}
            ways = {int(l.split(":")[0]) for l in bound}
            why = (
                "the platform's lane is a different lane of a way on the path"
                if any(int(l.split(":")[0]) in ways for l in on_path)
                else "the platform is bound to a way the shape does not use"
            )
            linked.append(dict(s, lane=None, unlinked=why))
            continue
        platform = next(p for p in platforms if here[1] in p.get("lanes", []))
        stand = LineString(network.line(here[1])).project(Point(frame.to(platform["xy"])))
        if not here[2] - 0.01 <= stand <= here[3] + 0.01:
            linked.append(
                dict(
                    s,
                    lane=None,
                    unlinked="the standing point lies outside the part of the lane the path uses",
                )
            )
            continue
        length = network.lanes[here[1]]["lengthM"]
        linked.append(
            dict(
                s,
                lane=here[1],
                standM=stand,
                pullInM=[max(0.0, stand - rules["pull_in_m"]), stand],
                pullOutM=[stand, min(length, stand + rules["pull_out_m"])],
                piece=here,
                binding=platform.get("binding", "Estimated"),
                platform=platform["id"],
                **({"platformMatch": "name and proximity"} if s["stop"] in ctx.get("platform_aliases", ()) else {}),
            )
        )

    # each linked stop's lane piece is split at the standing point: the stop's timetable metre is an anchor there
    for st in linked:
        if not st.get("lane"):
            continue
        q = st["piece"]
        if q[3] - st["standM"] > 0.05 and st["standM"] - q[2] > 0.05:
            k = next(i for i, x in enumerate(pieces) if x is q)
            tail = list(q)
            tail[2], tail[4] = (
                st["standM"],
                q[4] + (q[5] - q[4]) * (st["standM"] - q[2]) / max(q[3] - q[2], 1e-9),
            )
            q[3], q[5] = st["standM"], tail[4]
            pieces.insert(k + 1, tail)
            st["piece"] = tail if st["m"] < hi - 0.01 else q  # the final stop: the piece that arrives there
        elif st["standM"] - q[2] > 0.05:  # the stand is the piece's end: the next lane piece starts there
            k = next(i for i, x in enumerate(pieces) if x is q)
            nxt = pieces[k + 1] if k + 1 < len(pieces) else None
            if nxt is not None and nxt[0] == "lane":
                st["piece"] = nxt

    def true_m(q, end):
        point = LineString(network.line(q[1])).interpolate(q[2] if end == 0 else q[3])
        m = q[4] if end == 0 else q[5]
        w0, w1 = max(0.0, m - 150.0), min(line.length, m + 150.0)
        return w0 + substring(line, w0, w1).project(point)

    def true_at(q, end, boundary=None):
        if q[0] == "lane":
            point = LineString(network.line(q[1])).interpolate(q[2 + end])
        else:
            point = Point(connectors[q[1]]["points"][-end])
        m = q[4 + end]
        return handover_projection(line, point, m, m if boundary is None else boundary)

    for st in (
        linked
    ):  # a timetable stop far along the shape from its mapped platform cannot anchor the path honestly
        if not st.get("lane"):
            continue
        q = st["piece"]
        apart = (
            abs(true_m(q, 0 if abs(q[2] - st["standM"]) <= abs(q[3] - st["standM"]) else 1) - st["m"]) * scale
        )
        if apart > rules["stop_platform_m"]:
            st.update(
                lane=None,
                unlinked="the timetable's stop and the mapped platform are %.0f m apart along the shape"
                % apart,
            )
    # a trip that starts or ends at a linked stop starts or ends on the lane at its standing point
    ends = sorted((st for st in linked if st.get("lane")), key=lambda st: st["m"])
    if ends and ends[0]["m"] - lo <= 1.0 and any(q is ends[0]["piece"] for q in pieces):
        k = next(i for i, q in enumerate(pieces) if q is ends[0]["piece"])
        if abs(pieces[k][2] - ends[0]["standM"]) <= 0.05:
            del pieces[:k]
            lo = ends[0]["m"]
    if ends and hi - ends[-1]["m"] <= 1.0 and any(q is ends[-1]["piece"] for q in pieces):
        k = next(i for i, q in enumerate(pieces) if q is ends[-1]["piece"])
        if abs(pieces[k][3] - ends[-1]["standM"]) <= 0.05:
            del pieces[k + 1 :]
            hi = ends[-1]["m"]
    # the range ends: where the path is handed over to the timetable shape (the range or coverage edge), the
    # hand-over sits at the true position of the path end; a short off stretch takes the rest of the range
    at_stop = {id(st["piece"]) for st in linked if st.get("lane")}
    if pieces and pieces[0][0] in ("lane", "conn") and id(pieces[0]) not in at_stop:
        t = true_at(pieces[0], 0)
        if t > lo + 0.5:
            pieces.insert(0, ["off", lo, t, "hand-over: the lane path starts here"])
        else:
            lo = min(lo, t)
        pieces[0 if pieces[0][0] != "off" else 1][4] = max(lo, t)
    if pieces and pieces[-1][0] in ("lane", "conn") and id(pieces[-1]) not in at_stop:
        t = true_at(pieces[-1], 1)
        if t < hi - 0.5:
            pieces.append(["off", t, hi, "hand-over: the lane path ends here"])
        else:
            hi = max(hi, t)

    def stop_anchors():  # (piece, path fraction of the anchor, shape metre): a stop's piece starts or ends there
        return [
            (
                st["piece"],
                0.0 if abs(st["piece"][2] - st["standM"]) <= abs(st["piece"][3] - st["standM"]) else 1.0,
                st["m"],
            )
            for st in linked
            if st.get("lane")
        ]

    pieces, clean, cum = retime(pieces, lo, hi, stop_anchors(), true_m)
    pieces, cut = cut_across(pieces, clean, cum, rules["cut_ratio"])
    if cut:
        kept = {id(q) for q in pieces}
        for st in linked:
            if st.get("lane") and id(st["piece"]) not in kept:
                st.update(lane=None, unlinked="the stop lies where the shape cuts across the mapped path")
        pieces, clean, cum = retime(pieces, lo, hi, stop_anchors(), true_m)
    # an off stretch hands over at the true positions of the path where it leaves and rejoins the lanes
    moved = False
    for k, q in enumerate(pieces):
        if q[0] != "off":
            continue
        a = true_at(pieces[k - 1], 1, q[2]) if k > 0 and pieces[k - 1][0] in ("lane", "conn") else q[1]
        b = (
            true_at(pieces[k + 1], 0, q[1])
            if k + 1 < len(pieces) and pieces[k + 1][0] in ("lane", "conn")
            else q[2]
        )
        if a <= b and (abs(a - q[1]) > 0.5 or abs(b - q[2]) > 0.5):
            q[1], q[2], moved = a, b, True
    if moved:
        pieces, clean, cum = retime(pieces, lo, hi, stop_anchors(), true_m)
    for st in linked:  # the stop's timetable metre must be where its lane piece starts, at the standing point
        if not st.get("lane"):
            continue
        q = st["piece"]
        if not (
            (abs(q[2] - st["standM"]) <= 1.0 and abs(q[4] - st["m"]) <= 0.01)
            or (abs(q[3] - st["standM"]) <= 1.0 and abs(q[5] - st["m"]) <= 0.01)
        ):
            st.update(
                lane=None,
                unlinked="the timetable's stop metre cannot meet the standing point on the lane "
                "(it disagrees with the stops around it)",
            )
    # pieces before the first stop or after the last one with no shape metres: the trip starts or ends at the stop
    keep = {id(st["piece"]) for st in linked if st.get("lane")}
    while len(pieces) > 1 and id(pieces[0]) not in keep and _span(pieces[0]) < 0.01:
        pieces.pop(0)
    while len(pieces) > 1 and id(pieces[-1]) not in keep and _span(pieces[-1]) < 0.01:
        pieces.pop()
    for st in linked:
        st.pop("piece", None)
    # how far a bus on the lane path is from its timetable position: the re-timed shape metre of each lane and
    # connector piece end against the true projection of that path point on the shape (local window)
    errors = []
    for q in pieces:
        if q[0] not in ("lane", "conn"):
            continue
        if q[0] == "lane":
            ls = LineString(network.line(q[1]))
            ends = [ls.interpolate(q[2]), ls.interpolate(q[3])]
        else:
            pts_c = connectors[q[1]]["points"]
            ends = [Point(pts_c[0]), Point(pts_c[-1])]
        for point, m in zip(ends, (q[4], q[5])):
            w0, w1 = max(0.0, m - 150.0), min(line.length, m + 150.0)
            true = w0 + substring(line, w0, w1).project(point)
            errors.append((round((m - true) * scale, 2), q[0], q[1]))
    for p in pieces:
        i = 4 if p[0] in ("lane", "conn") else 5 if p[0] == "change" else 3 if p[0] == "join" else 1
        p[i], p[i + 1] = p[i] * scale, p[i + 1] * scale
    for s in linked:
        s["m"] *= scale
    return dict(
        pieces=pieces,
        stops=linked,
        scale=scale,
        span=(lo * scale, hi * scale),
        errors=errors,
        cut=[(round(a * scale, 1), round(b * scale, 1)) for a, b in cut],
    ), None


def _worst_by_piece(worst, network, stage, n=10):
    """The n worst piece ends by distance from the true timetable position, one row per piece, with the junction node
    (the lane's end node, or the connector's from-lane end node) and the shapes it occurs in."""
    rows = {}
    for e, kind, ident, key in sorted(worst, reverse=True):
        lane = network.lanes.get(stage["connectors"][ident]["from_"] if kind == "conn" else ident)
        row = rows.setdefault(
            ident, dict(errorM=e, kind=kind, id=ident, node=lane["to"] if lane else None, shapes=[])
        )
        if key not in row["shapes"]:
            row["shapes"].append(key)
    return list(rows.values())[:n]


def _shape_span(p):
    return (
        (p[4], p[5])
        if p[0] in ("lane", "conn")
        else (p[5], p[6])
        if p[0] == "change"
        else (p[3], p[4])
        if p[0] == "join"
        else (p[1], p[2])
    )


# ------------------------------------------------------------------------------------------------ the slice


def lane_slice(bundle, nodes=STAGE_NODES, rules=None, log=print):
    bundle = Path(bundle)
    rules = DEFAULTS | (rules or {})
    ctx = load_network(bundle, nodes, rules)
    if rules.get("areas"):  # the rolled-out pass: every shape over the lane network's coverage areas
        from shapely.geometry import box as _box
        from shapely.ops import unary_union

        rects = []
        for area in ctx["data"].get("coverage", []):
            w, so, e, n = area["bbox"]
            (x0, z0), (x1, z1) = ctx["frame"].to((w, n)), ctx["frame"].to((e, so))
            rects.append(_box(min(x0, x1), min(z0, z1), max(x0, x1), max(z0, z1)))
        ctx["region"] = unary_union(rects)
    transit = json.loads((bundle / ctx["scene"]["liveTransit"]["file"]).read_text())
    aliases = platform_aliases(ctx["data"].get("platforms", []), transit["stops"], ctx["frame"],
                               rules["stop_platform_m"])
    for stop_id, platform in aliases.items():
        ctx["platforms"][stop_id].append(platform)
    ctx["platform_aliases"] = set(aliases)
    ctx["stop_points"] = {str(k): Point(ctx["frame"].to((v[1], v[2])))
                          for k, v in transit["stops"].items() if len(v) >= 3}
    by_shape = defaultdict(list)
    for pattern in transit["patterns"]:
        by_shape[pattern["shape"]].append(pattern)
    r = rules["bubble_m"] + 200.0
    if ctx.get("region") is not None:
        x0, z0, x1, z1 = ctx["region"].buffer(200.0).bounds
        bbox_ll = (*ctx["frame"].back((x0, z0)), *ctx["frame"].back((x1, z1)))
    else:
        bbox_ll = (*ctx["frame"].back((-r, -r)), *ctx["frame"].back((r, r)))
    bbox_ll = (
        min(bbox_ll[0], bbox_ll[2]),
        min(bbox_ll[1], bbox_ll[3]),
        max(bbox_ll[0], bbox_ll[2]),
        max(bbox_ll[1], bbox_ll[3]),
    )
    model = paved_model(bundle, ctx["scene"], ctx["network"], ctx["frame"], ctx["nodes_xy"], bbox_ll, STAGE1)
    shapes, skipped, connectors = {}, Counter(), {}
    for key, pts in sorted(transit["shapes"].items()):
        out, reason = shape_pieces(ctx, key, pts, by_shape.get(key, []), rules, connectors, model["paved"])
        if out is None:
            skipped[reason] += 1
            continue
        out["hash"] = shape_hash(pts)
        shapes[key] = out
    log(f"transit-lanes: {len(shapes)} shapes in the slice, {len(connectors)} connectors")
    return dict(
        ctx=ctx,
        rules=rules,
        shapes=shapes,
        connectors=connectors,
        skipped=dict(skipped),
        timetable=ctx["scene"]["liveTransit"]["file"],
    )


# ------------------------------------------------------------------------------------------------ the gate


def gate(stage):
    """Continuity, joints and stops per shape; the evidence split in shape metres. Returns (passed, report)."""
    network = stage["ctx"]["network"]
    split, problems, bridges = Counter(), [], []
    stops = Counter()
    platform_evidence = Counter()
    ctx = stage["ctx"]
    for shape in stage["shapes"].values():
        for stop in shape["stops"]:
            if stop.get("lane"):
                platform_evidence["linked by name and proximity" if stop.get("platformMatch")
                                  else "linked by explicit ID"] += 1
            elif stop["unlinked"] == "no platform with this stop's GTFS id in the lane network":
                point = ctx.get("stop_points", {}).get(stop["stop"])
                region = ctx.get("region")
                category = ("missing platform outside coverage" if region is not None and point is not None
                            and not region.covers(point) else "missing platform inside or unknown coverage")
                platform_evidence[category] += 1
            else:
                platform_evidence["unlinked for other reasons"] += 1
    joints = Counter()
    for key, shape in stage["shapes"].items():
        pieces = shape["pieces"]
        cursor = shape["span"][0]
        for p in pieces:
            a, b = _shape_span(p)
            if abs(a - cursor) > 0.05:
                problems.append((key, "gap or overlap", round(a - cursor, 2)))
            if b < a - 0.05:
                problems.append((key, "negative piece", round(b - a, 2)))
            cursor = b
            split[
                "off"
                if p[0] == "off"
                else "connector"
                if p[0] == "conn"
                else "estimated (bridged gap)"
                if p[0] == "join"
                else p[6]
                if p[0] == "lane"
                else p[7]
            ] += b - a
            if p[0] == "join":
                bridges.append(b - a)
        if abs(cursor - shape["span"][1]) > 0.05:
            problems.append((key, "does not reach the range end", round(shape["span"][1] - cursor, 2)))
        lanes_seq = [p for p in pieces if p[0] in ("lane", "conn", "change", "off", "join")]
        for x, y in zip(lanes_seq, lanes_seq[1:]):
            if x[0] == "lane" and y[0] == "lane":
                if x[1] == y[1]:
                    joints["same lane"] += 1
                elif joins_directly(network.line(x[1]), network.line(y[1]), STAGE1):
                    joints["direct join"] += 1
                elif (
                    network.lanes[x[1]]["to"] == network.lanes[y[1]]["from"]
                    and network.degree.get(network.lanes[x[1]]["to"], 0) <= 2
                    and (network.lanes[x[1]].get("order") or 0) == (network.lanes[y[1]].get("order") or 0)
                ):
                    joints["continuation at a degree-2 node (the game continues the lane)"] += 1
                else:
                    joints["missing connector"] += 1
                    problems.append((key, "lane step without a connector", f"{x[1]} > {y[1]}"))
            elif x[0] == "conn" and y[0] in ("conn", "change") or x[0] == "change" and y[0] == "conn":
                a = stage["connectors"][x[1]]["to"] if x[0] == "conn" else x[2]
                b = stage["connectors"][y[1]]["from_"] if y[0] == "conn" else y[1]
                if a != b and not lane_step_allowed(network, a, b):
                    joints["pieces do not chain"] += 1
                    problems.append((key, "pieces do not chain", f"{x[1]} > {y[1]}"))
                else:
                    joints[
                        "connector" if "conn" in (x[0], y[0]) and "change" not in (x[0], y[0]) else "change"
                    ] += 1
            elif "conn" in (x[0], y[0]):
                con = stage["connectors"][x[1] if x[0] == "conn" else y[1]]
                if x[0] == "lane" and not lane_step_allowed(network, x[1], con["from_"]):
                    joints["connector not entered from its lane"] += 1
                    problems.append((key, "connector not entered from its lane", f"{x[1]} > {con['id']}"))
                elif y[0] == "lane" and not lane_step_allowed(network, con["to"], y[1]):
                    joints["connector not left into its lane"] += 1
                    problems.append((key, "connector not left into its lane", f"{con['id']} > {y[1]}"))
                else:
                    joints["connector"] += 1
            elif "change" in (x[0], y[0]):
                joints["change"] += 1
            elif "off" in (x[0], y[0]):
                joints["handover at an off stretch"] += 1
            elif "join" in (x[0], y[0]):
                joints["bridged gap (straight join)"] += 1
        for s in shape["stops"]:
            stops["linked" if s.get("lane") else "unlinked: " + s["unlinked"]] += 1
    # path metres against shape metres per lane and connector piece: a vehicle keeping the timetable's metre drives
    # path/shape times its speed there (traffic session: a sprint shows above 1.25)
    ratio_m, worst, zero = Counter(), [], 0
    for key, shape in stage["shapes"].items():
        for p in shape["pieces"]:
            if p[0] not in ("lane", "conn"):
                continue
            path, sh = p[3] - p[2], p[5] - p[4]
            if path < 0.01 or sh < 0.01:
                zero += 1
                continue
            r = path / sh
            ratio_m[
                "0.8-1.25"
                if 0.8 <= r <= 1.25
                else "under 0.8"
                if r < 0.8
                else "1.25-2"
                if r <= 2
                else "over 2"
            ] += sh
            if r > stage["rules"]["cut_ratio"] and path - sh > 3.0:
                problems.append(
                    (
                        key,
                        "sprint: path over twice the shape by more than 3 m",
                        f"{p[1]}: {path:.1f} m over {sh:.1f} m",
                    )
                )
            if r > 1.25 and path >= 5.0:
                lane = network.lanes.get(stage["connectors"][p[1]]["from_"] if p[0] == "conn" else p[1])
                worst.append(
                    (round(r, 2), round(path, 1), round(sh, 1), p[0], p[1], lane["to"] if lane else None, key)
                )
    worst.sort(reverse=True)
    grouped = {}
    for r, path, sh, kind, ident, node, key in worst:
        grouped.setdefault(
            (ident, node), dict(ratio=r, path_m=path, shape_m=sh, kind=kind, id=ident, node=node, shapes=[])
        )
        grouped[(ident, node)]["shapes"].append(key)
    # position against the timetable, cut-across stretches, tiny pieces
    bounds = dict(lane=stage["rules"]["position_bound_lane_m"], conn=stage["rules"]["position_bound_m"])
    pos_bins, pos_worst, cuts, tiny = dict(lane=Counter(), conn=Counter()), [], [], 0
    for key, shape in stage["shapes"].items():
        for err, kind, ident in shape.get("errors", []):
            e = abs(err)
            pos_bins[kind][
                "0-2"
                if e <= 2
                else "2-5"
                if e <= 5
                else "5-10"
                if e <= 10
                else "10-15"
                if e <= 15
                else "15-30"
                if e <= 30
                else "over 30"
            ] += 1
            if e > 5.0:
                pos_worst.append((round(e, 1), kind, ident, key))
            if e > bounds[kind]:
                problems.append((key, "piece end off its timetable position", f"{ident}: {err} m"))
        cuts += [(key, a, b) for a, b in shape.get("cut", [])]
        for p in shape["pieces"]:
            if p[0] in ("lane", "conn") and (p[3] - p[2] < 0.01 or p[5] - p[4] < 0.01):
                tiny += 1
                problems.append((key, "piece under 1 cm of lane or shape", p[1]))
    pos_worst.sort(reverse=True)
    total = sum(split.values()) or 1.0
    report = dict(
        position_bounds_m=bounds,
        position_error_piece_ends={k: dict(sorted(v.items())) for k, v in pos_bins.items()},
        position_worst=_worst_by_piece(pos_worst, network, stage),
        tiny_pieces=tiny,
        cut_across=dict(count=len(cuts), metres=round(sum(b - a for _, a, b in cuts), 1), stretches=cuts),
        ratio_shape_metres={k: round(v, 1) for k, v in sorted(ratio_m.items())},
        ratio_share={k: round(100 * v / (sum(ratio_m.values()) or 1), 1) for k, v in sorted(ratio_m.items())},
        zero_length_lane_or_connector_pieces=zero,
        worst_ratio=list(grouped.values())[:10],
        shapes=len(stage["shapes"]),
        connectors=len(stage["connectors"]),
        skipped=stage["skipped"],
        shape_metres={k: round(v, 1) for k, v in sorted(split.items())},
        shape_share={k: round(100 * v / total, 1) for k, v in sorted(split.items())},
        joints=dict(joints),
        stops=dict(stops),
        platform_evidence=dict(platform_evidence),
        bridged_gaps=dict(
            count=len(bridges), metres=round(sum(bridges), 1), longest_m=round(max(bridges, default=0), 1)
        ),
        off_stretches=dict(
            count=sum(1 for sh in stage["shapes"].values() for p in sh["pieces"] if p[0] == "off"),
            metres=round(split.get("off", 0.0), 1),
        ),
        problems=len(problems),
        first_problems=problems[:20],
    )
    return not problems, report


# ------------------------------------------------------------------------------------------------ the file


def serialise(stage):
    """The file layout (the one place it is decided). Every piece has one fixed layout, agreed with the traffic
    session: [kind, id, toId, laneFromM, laneToM, shapeFromM, shapeToM, evidence, note]; id and toId are null where
    they do not apply: lane (id lane), conn (id connector), change (id from lane, toId to lane, note the side), join
    (id from lane, toId to lane: a bridged off-network gap under bridge_m), off (note the reason)."""
    from .transit_junctions import stop_line

    frame, network, rules = stage["ctx"]["frame"], stage["ctx"]["network"], stage["rules"]
    rnd = lambda v: None if v is None else round(v, 2)  # noqa: E731

    def side(a, b):
        return (
            "right"
            if (network.lanes[b].get("offsetM") or 0.0) > (network.lanes[a].get("offsetM") or 0.0)
            else "left"
        )

    def longer(p, note):
        """A lane or connector piece whose path is really longer than its shape metres: the traffic session re-times
        the vehicle over it (no sprint)."""
        path, shape = p[3] - p[2], p[5] - p[4]
        if shape > 0.01 and path / shape > 1.25:
            flag = "path %.2f times the shape: re-time over this piece" % (path / shape)
            return flag if not note else note + "; " + flag
        return note

    def piece(p):
        if p[0] == "lane":
            return [
                "lane",
                p[1],
                None,
                rnd(p[2]),
                rnd(p[3]),
                rnd(p[4]),
                rnd(p[5]),
                p[6],
                longer(p, p[7] if len(p) > 7 else None),
            ]
        if p[0] == "conn":
            return ["conn", p[1], None, rnd(p[2]), rnd(p[3]), rnd(p[4]), rnd(p[5]), p[6], longer(p, None)]
        if p[0] == "change":
            note = side(p[1], p[2]) + ("; " + p[8] if len(p) > 8 and p[8] else "")
            return ["change", p[1], p[2], rnd(p[3]), rnd(p[4]), rnd(p[5]), rnd(p[6]), p[7], note]
        if p[0] == "join":
            return ["join", p[1], p[2], None, None, rnd(p[3]), rnd(p[4]), "estimated", p[5]]
        return ["off", None, None, None, None, rnd(p[1]), rnd(p[2]), "off", p[3]]

    used = set()
    sequences, coverage = {}, {}
    for key, shape in stage["shapes"].items():
        written = [piece(p) for p in shape["pieces"]]
        for k in range(1, len(written)):  # continuity after rounding
            written[k][5] = written[k - 1][6]
        total = (written[-1][6] - written[0][5]) if written else 0.0
        on_lanes = sum(w[6] - w[5] for w in written if w[0] in ("lane", "conn", "change"))
        coverage[key] = round(on_lanes / total, 3) if total else 0.0
        used.update(w[1] for w in written if w[0] == "lane")
        used.update(w[2] for w in written if w[0] == "change")
        stops = []
        for st in shape["stops"]:
            entry = {"stopSeq": st["seq"], "gtfsStopId": st["stop"], "shapeM": rnd(st["m"])}
            if st.get("lane"):
                platform = next(p for p in stage["ctx"]["data"]["platforms"] if p["id"] == st["platform"])
                entry.update(
                    lane=st["lane"],
                    standM=rnd(st["standM"]),
                    pullInM=[rnd(v) for v in st["pullInM"]],
                    pullOutM=[rnd(v) for v in st["pullOutM"]],
                    binding=st["binding"],
                    platform=st["platform"],
                    curbOffsetM=None,
                    platformDistanceM=platform.get("distanceM"),
                )
                if st.get("platformMatch"):
                    entry["platformMatch"] = st["platformMatch"]
            else:
                entry.update(lane=None, unlinked=st["unlinked"])
            stops.append(entry)
        sequences[key] = {
            "shapeHash": shape["hash"],
            "laneShare": coverage[key],
            "pieces": written,
            "stops": stops,
        }
    connectors = []
    for cid, con in sorted(stage["connectors"].items()):
        pts, m = [], 0.0
        written = [[round(v, 7) for v in frame.back(q)] for q in con["points"]]
        for i, q in enumerate(con["points"]):
            if i:
                m += math.dist(q, con["points"][i - 1])
            pts.append(written[i] + [round(m, 2)])
        connectors.append(
            {
                "id": cid,
                "from": con["from_"],
                "to": con["to"],
                "setbackM": rnd(con["setback"]),
                "endM": rnd(con["end"]),
                "radiusM": rnd(con["radius"]) if math.isfinite(con["radius"]) else None,
                "points": pts,
                "shapes": sorted(con["shapes"]),
            }
        )
        used.update((con["from_"], con["to"]))
    crossings_by_lane = defaultdict(list)
    for c in network.crossings:
        for lid in c.get("lanes", []):
            crossings_by_lane[lid].append(c)
    lanes = {}
    for lid in sorted(used):
        lane = network.lanes[lid]
        entry = {"lengthM": lane["lengthM"]}
        if (
            network.degree.get(lane["to"], 0) >= 3
        ):  # a stop line where the lane meets a junction (stage 1's rule)
            metre, source = stop_line(network, lane, {lane["to"]: None}, crossings_by_lane, STAGE1)
            entry.update(stopLineM=metre, stopLineSource=source)
        if lane.get("transit"):
            entry["transit"] = True  # the network's own marker: a bus or psv lane, never seeded with cars
        lanes[lid] = entry
    return {
        "version": VERSION,
        "kind": "transit-lanes",
        "network": {"file": stage["ctx"]["network_file"], "sha256": stage["ctx"]["network_sha256"]},
        "timetable": stage["timetable"],
        "slice": (
            {"areas": [a["id"] for a in stage["ctx"]["data"].get("coverage", [])]}
            if rules.get("areas")
            else {"centre": [round(v, 7) for v in stage["ctx"]["centre"]], "bubbleM": rules["bubble_m"]}
        ),
        "assumed": {
            k: rules[k]
            for k in (
                "change_m",
                "change_before_m",
                "pull_in_m",
                "pull_out_m",
                "stop_link_m",
                "off_min_m",
                "off_m",
                "bridge_m",
            )
        },
        "evidence": {
            "observed": "a mapped bus or psv lane (bus:lanes, psv:lanes), or a stop platform's observed lane binding",
            "derived": "the lanes the network allows for the coming movement (turn:lanes, movements), the only lane, a "
            "stop platform's estimated lane binding, the lane a joint leads into; connectors (geometry "
            "derived from lane centres)",
            "estimated": "the kerb lane by default; lane-change stretches; joins over off-network gaps under bridge_m; "
            "pull-in and pull-out lengths",
            "off": "the shape runs farther than off_m from every lane: the timetable's shape is kept",
        },
        "pieceLayout": [
            "kind",
            "id",
            "toId",
            "laneFromM",
            "laneToM",
            "shapeFromM",
            "shapeToM",
            "evidence",
            "note",
        ],
        "stopFields": {
            "curbOffsetM": "null: no bus bay geometry is known (the network's platforms carry no bay); the "
            "lane centre is kept",
            "platformDistanceM": "the mapped platform's distance from "
            "its bound lane (Observed position, Estimated binding)",
        },
        "lanes": lanes,
        "laneSequences": sequences,
        "connectors": connectors,
    }


def command(args):
    import os
    import time

    started, load = time.time(), os.getloadavg()
    city = json.loads((Path(__file__).absolute().parents[1] / "configs" / f"{args.city}.json").read_text())
    rules = dict(city.get("transit_lanes") or {}, **({"areas": True} if args.areas else {}))
    stage = lane_slice(args.bundle, tuple(int(n) for n in args.nodes), rules=rules)
    passed, report = gate(stage)
    data = serialise(stage)
    text = json.dumps(data, separators=(",", ":"), ensure_ascii=False)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    name = f"transit-lanes-{hashlib.sha256(text.encode()).hexdigest()[:16]}.json"
    (out / name).write_text(text)
    # The scene entry a bundle on a branch would carry; this command never edits a bundle's scene.json.
    report["scene_entry"] = {
        "transitJunctions": {
            "file": name,
            "version": VERSION,
            "network": data["network"]["file"],
            "sha256": hashlib.sha256(text.encode()).hexdigest(),
        }
    }
    shares = [seq["laneShare"] for seq in data["laneSequences"].values()]
    report["lane_share"] = dict(
        all_on_lanes=sum(1 for v in shares if v >= 0.999),
        under_90_percent=sum(1 for v in shares if v < 0.9),
        none=sum(1 for v in shares if v == 0),
    )
    report["off_25m_or_more"] = sum(
        1
        for seq in data["laneSequences"].values()
        for p in seq["pieces"]
        if p[0] == "off" and p[6] - p[5] >= data["assumed"]["bridge_m"]
    )
    report["lanes_block"] = dict(
        lanes=len(data["lanes"]),
        stop_lines=sum(1 for v in data["lanes"].values() if "stopLineM" in v),
        transit=sum(1 for v in data["lanes"].values() if v.get("transit")),
    )
    report.update(
        file=name,
        bytes=len(text.encode()),
        network=data["network"],
        timetable=data["timetable"],
        assumed=data["assumed"],
        seconds=round(time.time() - started, 1),
        load=[round(load[0], 2), round(os.getloadavg()[0], 2)],
    )
    (out / "transit-lanes-report.json").write_text(json.dumps(report, indent=1, ensure_ascii=False) + "\n")
    print(
        json.dumps(
            {k: report[k] for k in ("shapes", "connectors", "shape_share", "stops", "platform_evidence", "joints", "problems")},
            ensure_ascii=False,
        )
    )
    print(
        f"transit-lanes: {'PASS' if passed else 'FAIL'}; {name}, {len(text) / 1024:.0f} KB; {report['seconds']} s"
    )
    return 0 if passed else 1


def add_parser(commands):
    p = commands.add_parser(
        "transit-lanes",
        help="Stage 2: lane-level paths of the timetable's shapes in a slice "
        "(harness/transit_lanes.py), with its gate.",
    )
    p.add_argument("bundle", type=Path, help="Built bundle directory (…/city-tiles).")
    p.add_argument("--city", default=defaults.CITY or "city")
    p.add_argument("--nodes", nargs="+", default=[str(n) for n in STAGE_NODES])
    p.add_argument("--out", type=Path, required=True, help="Directory for the file and its report.")
    p.add_argument(
        "--areas",
        action="store_true",
        help="Rolled-out pass: every shape over the lane network's "
        "coverage areas instead of the slice's bubble.",
    )
    return p
