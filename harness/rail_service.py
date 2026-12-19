# SPDX-License-Identifier: GPL-3.0-or-later
"""Dated train calls at one station, routed over the mapped tracks to the platform track they use (docs/BUILD.md).

A GTFS feed gives every call its platform code (in Swiss feeds the Gleis, with optional sector letters such as
`1A-C` or `4CD`) and the calls before and after it. OpenStreetMap gives the tracks (`railway=rail`) and a stop
position for each platform track (`public_transport=stop_position` with `local_ref` or `ref`), or failing that a
track way with `railway:track_ref`. Each call becomes a path from the edge of the district on the side of the
previous station, through the stop position, to the edge on the side of the next station. A path never turns
sharper than a switch allows; a train reverses only at its stop, and only when that explains the neighbours better.
Times stay the timetable's; the game derives braking and acceleration. Positions are therefore estimated from the
published timetable, not observed. A call whose platform is not published or not mapped is kept for the departure
board and listed, but not drawn.
"""

import math
import re
from collections import Counter, defaultdict
from datetime import date
from heapq import heappop, heappush
from zipfile import ZipFile

from .context import digest
from .inventory_transit import active_services, rows
from .live_transit import seconds
from .signal_supports import Frame

RAIL = {"rail", "light_rail", "narrow_gauge"}
MAX_DEFLECTION_DEG = 35.0  # sharper than any switch a train runs through at a station
REVERSAL_PENALTY_M = 400.0


def rail_mode(route_type):
    kind = int(route_type)
    return kind == 2 or 100 <= kind < 200


def read_tracks(path, frame, bbox):
    """Undirected track graph in local metres, stop positions by platform reference, and boundary portals."""
    import osmium

    west, south, east, north = bbox
    graph = defaultdict(set)
    xy, track_refs, stops, covered = {}, defaultdict(set), {}, set()
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations("flex_mem")
        .with_filter(osmium.filter.KeyFilter("railway", "public_transport"))
    )
    for obj in processor:
        tags = dict(obj.tags)
        if obj.is_node() and tags.get("public_transport") == "stop_position" and tags.get("railway") in {"stop", None}:
            for key in ("local_ref", "ref", "railway:track_ref"):
                if tags.get(key):
                    stops.setdefault(tags[key], obj.id)
        if obj.is_way() and tags.get("railway") in RAIL and tags.get("service") not in {"yard", "spur"}:
            refs = [n.ref for n in obj.nodes]
            if not all(n.location.valid() for n in obj.nodes):
                continue
            for n in obj.nodes:
                xy[n.ref] = frame.to((n.lon, n.lat))
                if tags.get("railway:track_ref"):
                    track_refs[tags["railway:track_ref"]].add(n.ref)
            hidden = tags.get("tunnel") not in {None, "no"} or tags.get("covered") == "yes"
            for a, b in zip(refs, refs[1:]):
                if a != b:
                    graph[a].add(b)
                    graph[b].add(a)
                    if hidden:
                        covered.add(frozenset((a, b)))
    w, s = frame.to((west, south))
    e, n = frame.to((east, north))

    def inside(node):
        x, y = xy[node]
        return w <= x <= e and s <= y <= n

    # A portal is the first node outside the area next to a node inside it; the track ends there.
    portals = {b for a in graph if inside(a) for b in graph[a] if not inside(b)}
    for node in list(graph):
        if not inside(node) and node not in portals:
            for other in graph.pop(node):
                graph.get(other, set()).discard(node)
    stops = {ref: node for ref, node in stops.items() if node in graph}
    return graph, xy, {k: v & set(graph) for k, v in track_refs.items()}, stops, portals, covered


def read_network(path, frame):
    """Track geometry around the district (any OSM XML of rail ways, tags optional): node ids, metres, links."""
    import osmium

    graph, xy = defaultdict(set), {}
    for obj in osmium.FileProcessor(str(path)).with_locations("flex_mem"):
        if obj.is_way() and all(n.location.valid() for n in obj.nodes):
            refs = [n.ref for n in obj.nodes]
            for n in obj.nodes:
                xy[n.ref] = frame.to((n.lon, n.lat))
            for a, b in zip(refs, refs[1:]):
                if a != b:
                    graph[a].add(b)
                    graph[b].add(a)
    return graph, xy


class Beyond:
    """Metres from a district portal to a far stop: along the surrounding network away from the district, then
    straight. Without a network, or for a portal it does not contain, the straight line alone."""

    def __init__(self, network, inner, xy):
        self.graph, self.xy = network or ({}, {})
        self.inner, self.local, self.cache = inner, xy, {}

    def __call__(self, portal, target):
        start = self.local[portal]
        if portal not in self.graph:
            return math.dist(start, target)
        if portal not in self.cache:
            dist, heap = {portal: 0.0}, [(0.0, portal)]
            while heap:
                d, node = heappop(heap)
                if d > dist[node]:
                    continue
                for other in self.graph[node]:
                    if other in self.inner and other != portal:
                        continue
                    nd = d + math.dist(self.xy[node], self.xy[other])
                    if nd < dist.get(other, math.inf):
                        dist[other] = nd
                        heappush(heap, (nd, other))
            self.cache[portal] = dist
        return min(d + math.dist(self.xy[n], target) for n, d in self.cache[portal].items())


def _deflection(a, b, c, xy):
    (ax, ay), (bx, by), (cx, cy) = xy[a], xy[b], xy[c]
    u, v = (bx - ax, by - ay), (cx - bx, cy - by)
    cos = (u[0] * v[0] + u[1] * v[1]) / max(math.hypot(*u) * math.hypot(*v), 1e-9)
    return math.degrees(math.acos(max(-1.0, min(1.0, cos))))


def _reach(graph, xy, start, first, portals):
    """Smooth paths from `start` leaving towards neighbour `first`: {portal: (metres, [start, first, ..., portal])}."""
    best, found = {}, {}
    heap = [(math.dist(xy[start], xy[first]), first, start, (start, first))]
    while heap:
        d, node, previous, path = heappop(heap)
        if best.get((node, previous), math.inf) <= d:
            continue
        best[node, previous] = d
        if node in portals:
            found.setdefault(node, (d, list(path)))
            continue
        for following in graph[node]:
            if following != previous and following not in path and (
                    _deflection(previous, node, following, xy) <= MAX_DEFLECTION_DEG):
                heappush(heap, (d + math.dist(xy[node], xy[following]), following, node, (*path, following)))
    return found


def _platform(code, stops, track_refs):
    """Stop node of a platform code: exact reference, then its leading number (`4CD` -> `4`)."""
    if not code:
        return None
    for key in (code, re.match(r"\d+", code).group(0) if re.match(r"\d+", code) else None):
        if key and key in stops:
            return stops[key]
    return None


def _consist(rules, call):
    for rule in rules:
        if all(call.get(k) in (v if isinstance(v, list) else [v]) for k, v in rule.get("match", {}).items()):
            return {k: v for k, v in rule.items() if k != "match"}
    return None


def service(osm_path, bbox, spec, archive):
    """The station's calls on spec['date'] with routed paths; see the module docstring."""
    west, south, east, north = bbox
    frame = Frame((west + east) / 2, (south + north) / 2)
    graph, xy, track_refs, stops, portals, covered = read_tracks(osm_path, frame, bbox)
    network = read_network(spec["network_file"], frame) if spec.get("network_file") else None
    beyond = Beyond(network, set(graph) - portals, xy)
    reaches = {}

    def reach(node, neighbour):
        if (node, neighbour) not in reaches:
            reaches[node, neighbour] = _reach(graph, xy, node, neighbour, portals)
        return reaches[node, neighbour]

    with ZipFile(archive) as z:
        active = active_services(z, date.fromisoformat(spec["date"]))
        routes = {r["route_id"]: r for r in rows(z, "routes")}
        agencies = {r["agency_id"]: r["agency_name"] for r in rows(z, "agency")}
        all_stops = {r["stop_id"]: r for r in rows(z, "stops")}
        trips = {t["trip_id"]: t for t in rows(z, "trips")
                 if t["service_id"] in active and rail_mode(routes[t["route_id"]]["route_type"])}
        visits = defaultdict(list)
        for r in rows(z, "stop_times"):
            if r["trip_id"] in trips:
                visits[r["trip_id"]].append(r)
    station = {k for k, r in all_stops.items() if spec["station"] in (k, r.get("parent_station"))}
    paths, path_keys, calls, unplaced = [], {}, [], Counter()
    for trip_id, visit in sorted(visits.items()):
        visit.sort(key=lambda r: int(r["stop_sequence"]))
        for i, r in enumerate(visit):
            if r["stop_id"] not in station:
                continue
            trip, route = trips[trip_id], routes[trips[trip_id]["route_id"]]
            code = all_stops[r["stop_id"]].get("platform_code", "")
            neighbour = lambda j: (frame.to((float(all_stops[visit[j]["stop_id"]]["stop_lon"]),  # noqa: E731
                                             float(all_stops[visit[j]["stop_id"]]["stop_lat"])))
                                   if 0 <= j < len(visit) else None)
            before, after = neighbour(i - 1), neighbour(i + 1)
            call = dict(
                trip=trip_id, number=trip.get("trip_short_name", ""), line=route.get("route_short_name", ""),
                category=route.get("route_desc", ""), operator=agencies.get(route["agency_id"], route["agency_id"]),
                destination=all_stops[visit[-1]["stop_id"]]["stop_name"],
                origin=all_stops[visit[0]["stop_id"]]["stop_name"], platform=code,
                arrival=seconds(r["arrival_time"]) if i else None,
                departure=seconds(r["departure_time"]) if i < len(visit) - 1 else None,
                previous=all_stops[visit[i - 1]["stop_id"]]["stop_name"] if i else None,
                next=all_stops[visit[i + 1]["stop_id"]]["stop_name"] if i < len(visit) - 1 else None,
                _block=trip.get("block_id") or None,
                sequence=int(r["stop_sequence"]),
            )
            if trip.get("original_trip_id"):
                call["original"] = trip["original_trip_id"]
            if consist := _consist(spec.get("consists", []), call):
                call["consist"] = consist
            if not code and (rule := _consist(spec.get("platform_rules", []), call)):
                # A platform the timetable does not publish, set by the host with its evidence: shown as an estimate.
                code = call["platform"] = rule["platform"]
                call["platform_estimate"] = rule["evidence"]
            calls.append(call)
            node = _platform(code, stops, track_refs)
            if node is None:
                unplaced["platform not published" if not code else "platform not mapped"] += 1
                continue
            routed = _route(node, before, after, graph, xy, reach, beyond)
            if routed is None:
                unplaced["no smooth path to the district edge"] += 1
                continue
            points, stop_m = routed
            key = tuple(points)
            if key not in path_keys:
                path_keys[key] = len(paths)
                metres, line, tunnels = 0.0, [], []
                for n, p in enumerate(points):
                    start = metres
                    metres += math.dist(xy[points[n - 1]], xy[p]) if n else 0.0
                    line.append([*frame.back(xy[p]), round(metres, 1)])
                    if n and frozenset((points[n - 1], p)) in covered:
                        if tunnels and abs(tunnels[-1][1] - start) < 0.05:
                            tunnels[-1][1] = round(metres, 1)
                        else:
                            tunnels.append([round(start, 1), round(metres, 1)])
                paths.append(dict(line=line, tunnels=tunnels))
            call.update(path=path_keys[key], stop_m=round(stop_m, 1))
    calls.sort(key=lambda c: (c["departure"] if c["departure"] is not None else c["arrival"], c["trip"]))
    turns = _turnarounds(calls, spec.get("turn_window_s", 3600))
    turns["separated"] = _separate(calls, spec.get("dwell_s", 40))
    for call in calls:
        call.pop("_block")
    return dict(
        version=1, date=spec["date"], station=spec.get("name", spec["station"]),
        source=dict(url=spec["url"], sha256=digest(archive), terms=spec["terms"], crs="EPSG:4326"),
        paths=paths, calls=calls,
        live=spec.get("live"),
        title=spec.get("title") or spec.get("name", spec["station"]),
        buildings=list(spec.get("buildings", [])),
        dwell_s=spec.get("dwell_s", 40),
        coverage=dict(calls=len(calls), drawn=sum("path" in c for c in calls), unplaced=dict(unplaced), turns=turns,
                      platforms=sorted(stops), portals=len(portals)),
        method="Timetable positions on OSM tracks: edge on the side of the previous station, stop position of the "
               "published platform, edge on the side of the next station. Estimated, not observed.",
    )


def _track(code):
    match = re.match(r"\d+", code or "")
    return match.group(0) if match else code


def _sectors(code):
    """The platform sectors a call uses: `1A-C` -> {A, B, C}, `1D` -> {D}; None when the code names none (the whole track)."""
    match = re.match(r"\d+([A-Za-z](?:-?[A-Za-z])?)?$", code or "")
    letters = match.group(1) if match else None
    if not letters:
        return None
    letters = letters.upper().replace("-", "")
    if len(letters) == 2:
        return {chr(c) for c in range(ord(letters[0]), ord(letters[1]) + 1)}
    return {letters}


def _share(a, b):
    """Whether two platform codes on one track use the same stretch of it. A long track holds two short trains at once
    (`1A-C` and `1D`); a code without sectors takes the whole track."""
    one, other = _sectors(a), _sectors(b)
    return one is None or other is None or bool(one & other)


def _turnarounds(calls, window):
    """Link a train that ends here to the one that starts from the same track: the same GTFS block, else the next
    start on that track within `window` seconds with no other train on the track in between (the same line first).
    The ending call gets `stands_until` and `continues` (an index), the starting call `stands_from`. Calls on other sectors of
    the track (`1A-C` beside `1D`) do not count as being in the way."""
    placed = [i for i, c in enumerate(calls) if "path" in c]
    ends = [i for i in placed if calls[i]["departure"] is None]
    starts = {i for i in placed if calls[i]["arrival"] is None}
    by_track = defaultdict(list)
    for i in placed:
        by_track[_track(calls[i]["platform"])].append(i)
    counts = Counter()

    def link(end, start, how):
        calls[end].update(stands_until=calls[start]["departure"], continues=start)
        calls[start]["stands_from"] = calls[end]["arrival"]
        starts.discard(start)
        counts[how] += 1

    for end in sorted(ends, key=lambda i: calls[i]["arrival"]):
        arrival, track, block = calls[end]["arrival"], _track(calls[end]["platform"]), calls[end]["_block"]
        same_block = [i for i in starts if block and calls[i]["_block"] == block and calls[i]["departure"] > arrival]
        if same_block:
            link(end, min(same_block, key=lambda i: calls[i]["departure"]), "block")
            continue
        def busy(until):
            return any(i != end and i not in starts and _share(calls[i]["platform"], calls[end]["platform"]) and
                       arrival < (calls[i]["arrival"] or calls[i]["departure"]) < until for i in by_track[track])
        later = sorted((i for i in by_track[track] if i in starts and _share(calls[i]["platform"], calls[end]["platform"])
                        and arrival < calls[i]["departure"] <= arrival + window),
                       key=lambda i: (calls[i]["line"] != calls[end]["line"], calls[i]["departure"]))
        later = [i for i in later if not busy(calls[i]["departure"])]
        if later:
            link(end, later[0], "same track")
        else:
            counts["unlinked end"] += 1
    counts["unlinked start"] = len(starts)
    return dict(counts)


ESTIMATED_END_S, ESTIMATED_START_S = 180, 300  # the game (station-trains.js) stands an unlinked end or start for this long


def _separate(calls, dwell):
    """A train that ends and a train that starts on the same stretch of track, not linked as one, would both stand there for
    their estimated time (180 s after the arrival, 300 s before the departure) and overlap. Move the boundary between them so
    that they follow each other: the ending call gets `stands_until`, the starting call `stands_from`. Returns the number of
    pairs separated."""
    placed = [i for i, c in enumerate(calls) if "path" in c]
    ends = [i for i in placed if calls[i]["departure"] is None and "continues" not in calls[i] and "stands_until" not in calls[i]]
    starts = [i for i in placed if calls[i]["arrival"] is None and "stands_from" not in calls[i]]
    moved = 0
    for end in ends:
        e = calls[end]
        until = e["arrival"] + ESTIMATED_END_S
        for start in starts:
            c = calls[start]
            if _track(c["platform"]) != _track(e["platform"]) or not _share(c["platform"], e["platform"]):
                continue
            begin = c["departure"] - ESTIMATED_START_S
            if c["departure"] <= e["arrival"] or begin >= until:
                continue
            boundary = max(e["arrival"] + dwell, min(until, c["departure"] - dwell))
            until = min(until, boundary)
            e["stands_until"] = until
            c["stands_from"] = max(until, begin)
            moved += 1
    return moved


def _route(node, before, after, graph, xy, reach, beyond):
    """[nodes] from an entry portal through `node` to an exit portal, and the stop's distance along it."""
    def score(found, target):
        if target is None:
            return None
        return min(((d + beyond(p, target), path) for p, (d, path) in found.items()),
                   default=None, key=lambda t: t[0])

    options = []
    for one, other in [(a, b) for a in graph[node] for b in graph[node] if a != b] + [(a, a) for a in graph[node]]:
        # Arrive from the side of `one` (leaving the stop towards it, reversed), depart towards `other`.
        arrive, depart = score(reach(node, one), before), score(reach(node, other), after)
        if one != other and _deflection(one, node, other, xy) > MAX_DEFLECTION_DEG:
            continue
        if (before is not None and arrive is None) or (after is not None and depart is None):
            continue
        cost = (arrive[0] if arrive else 0) + (depart[0] if depart else 0)
        if one == other and before is not None and after is not None:
            cost += REVERSAL_PENALTY_M  # a through train turns back here only when nothing else explains its calls
        options.append((cost, arrive, depart))
    if not options:
        return None
    _, arrive, depart = min(options, key=lambda o: o[0])
    inbound = list(reversed(arrive[1])) if arrive else [node]
    outbound = depart[1][1:] if depart else []
    points = inbound + outbound
    stop_m = sum(math.dist(xy[a], xy[b]) for a, b in zip(inbound, inbound[1:]))
    return points, stop_m
