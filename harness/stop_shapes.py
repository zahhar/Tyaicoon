# SPDX-License-Identifier: GPL-3.0-or-later
"""Route a timetable's stop sequences over the public-service network when the feed has no shapes.

Some national feeds publish stops and times but no shapes.txt (the Swiss opentransportdata.swiss GTFS, for example).
The game drives a bus along a shape, so without one the trip never appears. This step snaps each stop of a pattern to
nearby directed public-service edges (transit_match.read_osm_graph) and keeps the candidate sequence with the
shortest turn-aware network route. A leg the network cannot explain (a stop beyond the extract, a way missing from
OSM) is drawn straight between the stops and counted, so the gap stays visible. The result is Derived geometry, not
the operator's routing.
"""

import math

from .live_transit import match_calls
from .signal_supports import Frame
from .transit_match import DEFAULTS, Router, read_osm_graph

RULES = dict(radius_m=40.0, candidates=6, snap_weight=4.0, min_reach_m=400.0, reach_factor=3.0, reach_extra_m=300.0)


def route_stops(graph, router, stops, rules=None):
    """Local-metre polyline through stops (local metres) and the number of legs drawn straight."""
    rules = RULES | (rules or {})
    layers = [sorted(router.index.near(xy, rules["radius_m"]))[: rules["candidates"]] for xy in stops]
    # Viterbi over stops: cost is network metres plus a penalty for distance from the stop to its edge.
    costs, back = None, []
    for k, layer in enumerate(layers):
        options = layer or [(0.0, None, 0.0, stops[k])]
        snap = [rules["snap_weight"] * dist for dist, *_ in options]
        if costs is None:
            costs, back = snap, [[None] * len(options)]
            previous = options
            continue
        step = math.dist(stops[k - 1], stops[k])
        limit = max(rules["min_reach_m"], step * rules["reach_factor"], step + rules["reach_extra_m"])
        new, pointers = [], []
        for j, (_, de, dt, dp) in enumerate(options):
            best = (math.inf, None, None)
            for i, (_, ce, ct, cp) in enumerate(previous):
                routed = router.route((ce, ct), (de, dt), limit) if ce is not None and de is not None else None
                leg = (routed[0], routed[1]) if routed else (4 * math.dist(cp, dp) + 500, None)
                value = costs[i] + leg[0] + snap[j]
                if value < best[0]:
                    best = (value, i, leg[1])
            new.append(best[0])
            pointers.append(best[1:])
        costs, previous = new, options
        back.append(pointers)
        layers[k] = options
    layers[0] = layers[0] or [(0.0, None, 0.0, stops[0])]
    pick = min(range(len(costs)), key=costs.__getitem__)
    chosen, legs = [pick], []
    for k in range(len(layers) - 1, 0, -1):
        i, edges = back[k][chosen[-1]]
        legs.append(edges)
        chosen.append(i)
    chosen.reverse()
    legs.reverse()
    points, straight = [], 0
    for k, edges in enumerate(legs):
        c, d = layers[k][chosen[k]], layers[k + 1][chosen[k + 1]]
        if edges is None:
            straight += 1
            leg = [c[3], d[3]]
        elif not edges and c[1] == d[1]:
            leg = [c[3], d[3]]
        else:
            leg = [c[3], graph.xy[graph.edges[c[1]][1]], *(graph.xy[graph.edges[e][1]] for e in edges), d[3]]
        for xy in leg:
            if not points or math.dist(points[-1], xy) > 0.05:
                points.append(tuple(xy))
    return points, straight


def derive(schedule, osm_path, bbox, rules=None):
    """A copy of a live_transit schedule whose patterns without a feed shape follow the routed network."""
    missing = [i for i, p in enumerate(schedule["patterns"]) if p["shape"] not in schedule["shapes"]]
    if not missing:
        return schedule
    west, south, east, north = bbox
    frame = Frame((west + east) / 2, (south + north) / 2)
    graph = read_osm_graph(osm_path, frame, bbox)
    router = Router(graph, DEFAULTS | RULES | (rules or {}))
    shapes, patterns = dict(schedule["shapes"]), [dict(p) for p in schedule["patterns"]]
    keys, straight = {}, 0
    for index in missing:
        pattern = patterns[index]
        ids = tuple(pattern["stops"])
        if ids not in keys:
            stops = [frame.to(schedule["stops"][i][1:]) for i in ids]
            points, gaps = route_stops(graph, router, stops, rules)
            straight += gaps
            key = keys[ids] = f"derived-{len(keys)}"
            metres = 0.0
            shapes[key] = []
            for n, xy in enumerate(points):
                metres += math.dist(points[n - 1], xy) if n else 0.0
                shapes[key].append([*frame.back(xy), round(metres, 1)])
        pattern["shape"] = keys[ids]
        pattern["matches"] = match_calls(shapes[keys[ids]], [schedule["stops"][i][1:] for i in ids])
    unmatched = [
        [index, seq, stop]
        for index, p in enumerate(patterns)
        for seq, (stop, match) in enumerate(zip(p["stops"], p["matches"]))
        if match is None
    ]
    return dict(
        schedule,
        shapes=shapes,
        patterns=patterns,
        unmatched=unmatched,
        derivedShapes=dict(
            shapes=len(keys),
            patterns=len(missing),
            straightLegs=straight,
            status="Derived",
            method="Stops snapped to public-service OSM edges within 40 m; shortest turn-aware route between calls",
        ),
    )
