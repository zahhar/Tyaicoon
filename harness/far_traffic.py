# SPDX-License-Identifier: GPL-3.0-or-later
"""The baked far-traffic table: congestion per road link and hour of a weekday (docs/MUNICIPAL.md, F1).

Pure interface, so it can be wrapped as a registered build stage later:

    links = road_links(graph, roads, signals, origin, config)     # the road graph in
    table = bake(links, profile, config)                         # one weekday, 24 hourly slots
    data = encode(table, provenance)                             # the compact versioned file out

`graph` is the street atlas routing graph (vertices, ways with mode masks), `roads` the atlas road properties by OSM
way id (highway, lanes, maxspeed, trafficRole, transitLanes, name), `signals` the mapped signal points, `profile` the
scene's roadTraffic (weekly detector profile, detectors, ambient demand) and `config` the city's far-traffic
configuration (configs/city-far-traffic.json). Nothing here reads the lane simulation or changes road-flow.js.

Everything in the table is estimated: volumes from a gravity assignment over the road graph, weighted by the flow's own
demand scales and scaled, hour by hour, so the network's speed ratio matches TomTom's published travel times (the
operator detectors are reported as a check); capacity from road class, lanes and mapped signals; speed from a BPR
volume-delay curve; density from a triangular fundamental diagram; queues from the hour's excess over capacity,
spilled into the feeding links when a link is full.

`python -m harness.far_traffic <atlas dir> <out file>` bakes the file from a built street atlas.
"""

import gzip
import json
import math
import struct
import sys
import time
from collections import defaultdict
from pathlib import Path

import numpy as np
from .geo import LocalFrame

MAGIC = b"VTFT"
VERSION = 1
HOURS = 24
FIELDS = ("speedRatio", "density", "queue", "congestion")
DENSITY_FULL = (
    153.0  # vehicles per lane-km at stored 255; stored on a square-root scale, density = FULL (u/255)²
)
# (a step of 0.002 near empty, so night traffic survives; 1.2 at the jam density)
CLASS_ORDER = (
    "motorway",
    "trunk",
    "primary",
    "secondary",
    "tertiary",
    "unclassified",
    "residential",
    "living_street",
)

# traffic-demand.js demandScale fallbacks, used when the profile does not set ambientDemand.
DEMAND_FALLBACK = {"serviceAccess": 0.008, "localAccess": 0.08, "localThrough": 0.45}


def demand_scale(role, highway, ambient=None):
    """The estimated flow's demand scale for a road role (traffic-demand.js demandScale)."""
    ambient = ambient or {}
    if role == "local-access" and highway == "service":
        key = "serviceAccess"
    elif role == "local-access":
        key = "localAccess"
    elif role == "local-through":
        key = "localThrough"
    else:
        return 0.0 if role == "restricted-access" else 1.0
    value = ambient.get(key)
    return float(value) if isinstance(value, (int, float)) and 0 <= value <= 1 else DEMAND_FALLBACK[key]


def _number(value):
    try:
        return float(str(value).split(";")[0])
    except (TypeError, ValueError):
        return None


Frame = LocalFrame


def join_cut_vertices(coords, tolerance=1.0):
    """Aliases for the street atlas's cut vertices (negative ids) that lie within `tolerance` metres of each other.

    The atlas clips ways at the municipality boundary and gives each cut point a new negative id. Where the boundary
    has a hairline gap, one way is cut twice at almost the same point and its two halves no longer meet. A generic
    guard: the boundary closure in the generator (cli/bridges-tunnels) joined the inner cuts, the river crossings
    among them; on the 2026-12-11 city build 3 groups remain, all on the outer city edge (docs/MUNICIPAL.md). Each
    group of such vertices maps to its smallest id."""
    from scipy.spatial import cKDTree

    cut = sorted(v for v in coords if v < 0)
    if len(cut) < 2:
        return {}
    pairs = cKDTree(np.array([coords[v] for v in cut])).query_pairs(tolerance)
    parent = list(range(len(cut)))

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i, j in pairs:
        a, b = root(i), root(j)
        parent[max(a, b)] = min(a, b)
    return {cut[i]: cut[root(i)] for i in range(len(cut)) if root(i) != i}


def road_links(graph, roads, signals, origin, config, ambient=None):
    """Directed road links between junctions, with lanes, free speed, capacity and geometry (metres, z south).

    A link runs between two vertices where car ways meet (or a way ends), in one permitted car direction. Service
    roads and ways without atlas properties are left out (the flow gives service roads 0.008 of a lane's demand).
    """
    from scipy.spatial import cKDTree

    classes = config["classes"]
    frame = Frame(origin)
    coords = {v: frame.project(*ll) for v, ll in graph["vertices"]}
    alias = join_cut_vertices(coords, config.get("cutJoinM", 1.0))
    graph = dict(graph, ways=[[w, f, b, [alias.get(r, r) for r in refs]] for w, f, b, refs in graph["ways"]])
    car_ways, carriers = [], []
    carrier_weight = config.get("tripEndCarriers", {})
    for way, forward, backward, refs in graph["ways"]:
        props = roads.get(way)
        if not props or not ((forward | backward) & 4) or len(refs) < 2:
            continue
        kind = str(props.get("highway", "")).removesuffix("_link")
        if kind in carrier_weight and props.get("trafficRole") != "restricted-access":
            # Not a table link: its length only places trip ends at the nearest link vertex.
            pts = [coords[r] for r in refs]
            length = sum(math.dist(pts[j - 1], pts[j]) for j in range(1, len(pts)))
            carriers.append((pts[len(pts) // 2], length * carrier_weight[kind]))
            continue
        if kind not in classes or demand_scale(props.get("trafficRole"), kind, ambient) <= 0:
            continue
        car_ways.append((way, bool(forward & 4), bool(backward & 4), refs, props, kind))
    uses = defaultdict(int)
    for _, _, _, refs, _, _ in car_ways:
        uses[refs[0]] += 2
        uses[refs[-1]] += 2
        for r in refs[1:-1]:
            uses[r] += 1
    tree = cKDTree(np.array([frame.project(*p) for p in signals])) if signals else None
    radius = config.get("signalRadiusM", 22)
    sat = config.get("signalSaturation", 1800)

    def signalled(vertex):
        return bool(tree is not None and tree.query_ball_point(coords[vertex], radius))

    segments, links = [], []
    for way, fw, bw, refs, props, kind in car_ways:
        c = classes[kind]
        both = fw and bw
        lanes_total = _number(props.get("lanes"))
        lanes = max(1, int(lanes_total // 2) if both else int(lanes_total)) if lanes_total else 1
        transit = len(props.get("transitLanes") or [])
        if transit:
            lanes = max(1, lanes - round(transit / (2 if both else 1)))
        role = props.get("trafficRole")
        start = 0
        for i in range(1, len(refs)):
            if i < len(refs) - 1 and uses[refs[i]] < 2:
                continue
            nodes = refs[start : i + 1]
            start = i
            pts = [coords[n] for n in nodes]
            length = sum(math.dist(pts[j - 1], pts[j]) for j in range(1, len(pts)))
            if length < 0.5:
                continue
            seg = len(segments)
            segments.append(
                dict(
                    way=way,
                    points=pts,
                    name=props.get("name"),
                    bridge=bool(props.get("bridge")),
                    tunnel=bool(props.get("tunnel")),
                )
            )
            for reverse, allowed in ((False, fw), (True, bw)):
                if not allowed:
                    continue
                tag = props.get("maxspeed:backward" if reverse else "maxspeed:forward") or props.get(
                    "maxspeed"
                )
                limit = _number(tag)
                free = min(c["freeKmh"], limit) if limit and limit > 0 else c["freeKmh"]
                a, b = (nodes[-1], nodes[0]) if reverse else (nodes[0], nodes[-1])
                # A link shorter than junctionLinkM is the inside of a junction box: its approach already holds the
                # signal's green share, so it is not limited a second time.
                signal = signalled(b) and length >= config.get("junctionLinkM", 0)
                per_lane = min(c["laneCapacity"], sat * c["greenShare"]) if signal else c["laneCapacity"]
                links.append(
                    dict(
                        segment=seg,
                        reverse=reverse,
                        a=a,
                        b=b,
                        kind=kind,
                        role=role,
                        lanes=lanes,
                        length=length,
                        free=free,
                        signal=signal,
                        capacity=lanes * per_lane,
                        demand=demand_scale(role, kind, ambient),
                    )
                )
    # Green split by hierarchy: at a signalled junction the approach of the highest road class there (the main road)
    # gets majorGreenShare, the others keep their class's share (side streets get less green than the main road).
    major = config.get("majorGreenShare")
    if major:
        best = defaultdict(lambda: 99)
        for link in links:
            rank = CLASS_ORDER.index(link["kind"])
            for end in (link["a"], link["b"]):
                best[end] = min(best[end], rank)
        for link in links:
            if link["signal"] and CLASS_ORDER.index(link["kind"]) <= best[link["b"]]:
                c = classes[link["kind"]]
                link["capacity"] = link["lanes"] * min(c["laneCapacity"], sat * max(major, c["greenShare"]))
                link["majorGreen"] = True
    return dict(segments=segments, links=links, coords=coords, carriers=carriers)


def _assign(net, purposes, mix, profile, config, log):
    """Gravity assignment over the link graph, one tree set per trip purpose.

    `purposes` is a list of (origin weights, destination weights, gravity minutes) per vertex; `mix` the purposes'
    shares at the calibration hour. Each iteration routes every purpose on the same travel times, from the
    calibration hour's mixture. Returns the volume per trip of each purpose (after the successive averages) and the
    scale (trips) at which the calibration-hour mixture meets TomTom without queues.
    """
    from scipy.sparse import csr_matrix
    from scipy.sparse.csgraph import dijkstra

    links, nodes = net["links"], net["node_index"]
    n, m = len(nodes), len(links)
    a = np.array([nodes[l["a"]] for l in links])
    b = np.array([nodes[l["b"]] for l in links])
    length = np.array([l["length"] for l in links])
    free = np.array([l["free"] for l in links]) / 3.6
    cap = np.array([l["capacity"] for l in links], float)
    alpha = np.array([config["classes"][l["kind"]]["alpha"] for l in links])
    beta = np.array([config["classes"][l["kind"]]["beta"] for l in links])
    t0 = length / free
    trips = config["trips"]
    samples = []
    for k, (origin_w, _, _) in enumerate(purposes):
        rng = np.random.default_rng(trips["seed"] + k)
        samples.append(rng.choice(n, size=trips["origins"], p=origin_w / origin_w.sum()))
    volumes = [np.zeros(m) for _ in purposes]
    scale = 1.0
    times = t0.copy()
    for iteration in range(trips["iterations"]):
        # One edge per vertex pair: the fastest link (parallel ways between the same junctions share it).
        order = np.lexsort((times, b, a))
        first = np.ones(m, bool)
        first[1:] = (a[order][1:] != a[order][:-1]) | (b[order][1:] != b[order][:-1])
        chosen = order[first]
        graph = csr_matrix((times[chosen], (a[chosen], b[chosen])), shape=(n, n))
        key = a[chosen].astype(np.int64) * n + b[chosen]
        sort = np.argsort(key)
        keys, edge_of = key[sort], chosen[sort]
        for k, (_, dest_w, minutes) in enumerate(purposes):
            origins, tau = samples[k], minutes * 60
            flow = np.zeros(m)
            for chunk in range(0, len(origins), 64):
                sources = origins[chunk : chunk + 64]
                dist, pred = dijkstra(graph, directed=True, indices=sources, return_predecessors=True)
                for row, origin in enumerate(sources):
                    d, pr = dist[row], pred[row]
                    reach = np.isfinite(d)
                    attract = np.where(reach, dest_w * np.exp(-np.where(reach, d, 0) / tau), 0.0)
                    attract[origin] = 0
                    total = attract.sum()
                    if total <= 0:
                        continue
                    mass = attract / total / len(origins)  # one trip in all, shared by the sampled origins
                    # Accumulate each vertex's trips onto the tree edge that reaches it, deepest vertices first.
                    depth = _tree_depth(pr)
                    carried = mass.copy()
                    members = np.nonzero(pr >= 0)[0]
                    by_depth = members[np.argsort(-depth[members], kind="stable")]
                    levels = depth[by_depth]
                    bounds = np.nonzero(np.diff(levels))[0] + 1
                    for group in np.split(by_depth, bounds):
                        np.add.at(carried, pr[group], carried[group])
                    edges = edge_of[np.searchsorted(keys, pr[members].astype(np.int64) * n + members)]
                    np.add.at(flow, edges, carried[members])
            volumes[k] = flow if iteration == 0 else volumes[k] + (flow - volumes[k]) / (iteration + 1)
        volume = sum(share * v for share, v in zip(mix, volumes))
        net["detector_scale"] = _detector_scale(net, volume, profile, config)
        scale = (
            _tomtom_scale(volume, length, cap, alpha, beta, profile, config)
            if config.get("scaleAnchor", "tomtom") == "tomtom"
            else net["detector_scale"]
        )
        x = scale * volume / cap
        # Route choice also sees the queue an overloaded link would build in the hour (the bake's own model): half
        # an hour per unit of excess over capacity, so short low-capacity shortcuts are not overloaded.
        times = t0 * (1 + alpha * np.minimum(x, 3.0) ** beta) + config.get(
            "queueDelayHours", 0.0
        ) * 3600 * np.maximum(0.0, x - 1)
        log(
            f"assignment iteration {iteration + 1}: scale {scale:.3g}, links over capacity {(x > 1).mean():.3f}"
        )
    return volumes, scale


def tomtom_target(profile, config, hour):
    """TomTom's published speed ratio for the configured weekday and hour: free 10 km minutes / that hour's minutes."""
    ref = profile["speedReference"]
    minutes = ref["travelMinutes10KmWeekly"][config["weekday"]][hour]
    return 600 / ref["freeKmh"] / minutes


def network_ratio(volume, length, ratio):
    """Volume × length weighted harmonic mean speed ratio: free travel time over travel time of the traffic."""
    vkt = volume * length
    return float(vkt.sum() / (vkt / ratio).sum())


def _tomtom_scale(volume, length, cap, alpha, beta, profile, config):
    """The volume scale at which the network's speed ratio at the calibration hour matches TomTom's (BPR, no queue)."""
    target = tomtom_target(profile, config, config["calibrationHour"])
    lo, hi = 1e-3, 1e9
    for _ in range(60):
        mid = math.sqrt(lo * hi)
        x = mid * volume / cap
        if network_ratio(volume, length, 1 / (1 + alpha * x**beta)) > target:
            lo = mid
        else:
            hi = mid
    return math.sqrt(lo * hi)


def _tree_depth(pred):
    """Hops from the root of a shortest-path tree for every vertex (pointer doubling; unreachable vertices 0)."""
    depth = (pred >= 0).astype(np.int32)
    anc = pred.astype(np.int64)
    while True:
        live = np.nonzero(anc >= 0)[0]
        if not len(live):
            return depth
        up = anc[live]
        depth[live] += depth[up]
        anc[live] = anc[up]


def _detector_scale(net, volume, profile, config):
    """The factor that makes the assigned calibration-hour volume match the detectors (median ratio)."""
    matches = detector_links(net, profile)
    ratios = [d["observed"] / volume[i] for d in matches for i in [d["link"]] if volume[i] > 0]
    net["detectors"] = matches
    return float(np.median(ratios)) if ratios else 1.0


def detector_links(net, profile):
    """Each roadTraffic detector with a travel path, matched to the nearest aligned link at the path's middle."""
    if "detector_cache" in net:
        return net["detector_cache"]
    frame = Frame(net["origin"])
    found = []
    for detector in profile.get("detectors", []):
        paths = detector.get("travelPaths")
        if not paths or not detector.get("normalizationCount"):
            continue
        pts = [frame.project(*p) for p in max(paths, key=len)]
        mid = len(pts) // 2
        (x0, z0), (x1, z1) = pts[max(0, mid - 1)], pts[min(len(pts) - 1, mid + 1)]
        mx, mz = (x0 + x1) / 2, (z0 + z1) / 2
        heading = np.array([x1 - x0, z1 - z0])
        heading /= np.linalg.norm(heading) or 1
        best = None
        for i, link in enumerate(net["links"]):
            seg = net["segments"][link["segment"]]["points"]
            pts_l = seg[::-1] if link["reverse"] else seg
            for j in range(1, len(pts_l)):
                (ax, az), (bx, bz) = pts_l[j - 1], pts_l[j]
                dx, dz = bx - ax, bz - az
                ln = math.hypot(dx, dz)
                if ln < 0.1:
                    continue
                t = max(0, min(1, ((mx - ax) * dx + (mz - az) * dz) / ln**2))
                gap = math.hypot(ax + t * dx - mx, az + t * dz - mz)
                if (
                    gap < 30
                    and (dx * heading[0] + dz * heading[1]) / ln > 0.7
                    and (best is None or gap < best[0])
                ):
                    best = (gap, i)
        if best:
            found.append(
                dict(
                    measurementpoint=detector["measurementpoint"],
                    name=detector.get("name"),
                    link=best[1],
                    gap=round(best[0], 1),
                    observed=float(detector["normalizationCount"]),
                )
            )
    net["detector_cache"] = found
    return found


def _trip_ends(net, config, activity=None):
    """Trip-end weights per vertex: home, work and street (the flow's role-weighted street length plus service roads),
    and external entries at the city bounds.

    With an activity grid, each cell's residential and work floor area is shared among the cell's link vertices in
    proportion to their street weight (or given to the vertex nearest the cell's centre when the cell has none).
    Without one, home and work both take the street weight.
    """
    nodes = net["node_index"]
    n = len(nodes)
    street = np.zeros(n)
    degree = np.zeros(n, np.int32)
    for link in net["links"]:
        share = 0.5 * link["length"] * config["classes"][link["kind"]]["tripEnds"] * link["demand"]
        street[nodes[link["a"]]] += share
        street[nodes[link["b"]]] += share
    ids = list(nodes)
    xy = np.array([net["coords"][v] for v in ids])
    if net.get("carriers"):
        from scipy.spatial import cKDTree

        _, nearest = cKDTree(xy).query(np.array([c[0] for c in net["carriers"]]))
        np.add.at(street, [nodes[ids[k]] for k in nearest], [c[1] for c in net["carriers"]])
    for seg_links in net["by_segment"].values():
        l = net["links"][seg_links[0]]
        degree[nodes[l["a"]]] += 1
        degree[nodes[l["b"]]] += 1
    external = np.zeros(n)
    for link in net["links"]:
        if link["kind"] in ("motorway", "trunk", "primary"):
            for end in (link["a"], link["b"]):
                if degree[nodes[end]] == 1:
                    external[nodes[end]] = max(external[nodes[end]], link["lanes"])
    home, work = street.copy(), street.copy()
    if activity:
        if "origin" in net and activity.get("origin") != net["origin"]:
            raise ValueError("Activity grid and traffic network must use the same origin")
        from scipy.spatial import cKDTree

        size = activity["cell_m"]
        index = np.array([nodes[v] for v in ids])
        cells = {}
        for k, (x, z) in enumerate(xy):
            cells.setdefault((int(np.floor(x / size)), int(np.floor(z / size))), []).append(index[k])
        tree = cKDTree(xy)
        home, work = np.zeros(n), np.zeros(n)
        cap = config.get("otherWorkCapM2")
        errands = np.zeros(n) if cap else None
        for column, row, residential, jobs in activity["cells"]:
            members = cells.get((column, row))
            if members:
                members = np.array(members)
                w = street[members] + 1e-9
                w = w / w.sum()
            else:
                _, k = tree.query(((column + 0.5) * size, (row + 0.5) * size))
                members, w = np.array([index[k]]), np.array([1.0])
            np.add.at(home, members, residential * w)
            np.add.at(work, members, jobs * w)
            if cap:
                np.add.at(errands, members, min(jobs, cap) * w)
    share = config["trips"]["externalShare"]
    if external.sum() > 0:
        # Homes outside the city: entries at the bounds carry externalShare of all home ends.
        external *= share / (1 - share) * home.sum() / external.sum()
    if not activity or not config.get("otherWorkCapM2"):
        errands = work
    return dict(
        home=home + external,
        work=work,
        errands=errands,
        street=street + external * street.sum() / max(home.sum(), 1e-9),
    )


def bake(net, profile, config, log=print, activity=None):
    """Speed ratio, density, queue fraction and congestion class per link for the 24 hours of one weekday."""
    started = time.perf_counter()
    links = net["links"]
    net["node_index"] = {
        v: i for i, v in enumerate(sorted({l["a"] for l in links} | {l["b"] for l in links}))
    }
    net["by_segment"] = defaultdict(list)
    for i, l in enumerate(links):
        net["by_segment"][l["segment"]].append(i)
    m = len(links)
    ends = _trip_ends(net, config, activity)
    hn, wn = ends["home"] / ends["home"].sum(), ends["work"] / max(ends["work"].sum(), 1e-12)
    # Other trips (errands, school, shopping, visits) use work floor area capped per cell (otherWorkCapM2): a
    # cell of office towers draws commuters, not that many more errands than a shopping street.
    en = ends["errands"] / max(ends["errands"].sum(), 1e-12)
    trips = config["trips"]
    purposes = [
        (hn, wn, trips["commuteMinutes"]),  # home to work
        (wn, hn, trips["commuteMinutes"]),  # work to home
        ((hn + en) / 2, (hn + en) / 2, trips["gravityMinutes"]),
    ]  # other: errands, school, shopping, visits
    mixes = np.array(config["purposeShares"], float)
    mixes /= mixes.sum(axis=1, keepdims=True)
    volumes, scale = _assign(net, purposes, mixes[config["calibrationHour"]], profile, config, log)
    pattern = scale * mixes @ np.array(volumes)  # 24 × links: the hour's purpose mix at the calibration scale
    net["purpose_volumes"] = volumes
    levels = np.array(profile["weekly"][config["weekday"]], float)
    cal = levels[config["calibrationHour"]] or 1.0
    classes = config["classes"]
    lanes = np.array([l["lanes"] for l in links], float)
    length = np.array([l["length"] for l in links])
    cap = np.array([l["capacity"] for l in links], float)
    v0 = np.array([l["free"] for l in links])
    alpha = np.array([classes[l["kind"]]["alpha"] for l in links])
    beta = np.array([classes[l["kind"]]["beta"] for l in links])
    floor = np.array([classes[l["kind"]]["localFloor"] * l["lanes"] * l["demand"] for l in links])
    k_jam, wave = config["jamDensity"], config["waveKmh"]
    discharge = config["queueDischargeShare"] * cap / lanes
    k_queue = np.maximum(k_jam - discharge / wave, 1.0)
    v_queue = discharge / k_queue
    # Links that feed each link (ending at its start vertex), without its own opposite direction.
    feeders = [[] for _ in range(m)]
    ends = defaultdict(list)
    for i, l in enumerate(links):
        ends[l["b"]].append(i)
    for i, l in enumerate(links):
        feeders[i] = [j for j in ends[l["a"]] if links[j]["segment"] != l["segment"]]
    thresholds = config["classThresholds"]
    depth_limit = config["spillDepth"]
    shape = levels / cal

    def step(h, multiplier, carried, previous):
        """The state at h:00 from the queue carried at (h-1):00 and the demand of the hour."""
        v = np.maximum(np.maximum(pattern[h] * multiplier, floor * shape[h]), night_floor)
        mean = (previous + v) / 2 if previous is not None else v
        dropped = 0.0
        # Deterministic queue. With queueCarry the excess of the mean demand over capacity accumulates from hour to
        # hour; without it each hour starts empty and holds its mean overflow, half the hour's excess (HCM style).
        carried = np.maximum(0.0, carried + mean - cap) if carry else np.maximum(0.0, v - cap) / 2
        lengths = carried / (lanes * k_queue) * 1000
        work = [(i, 0, i) for i in np.nonzero(lengths > length)[0]]
        spilled = set()
        while work:
            i, depth, root = work.pop()
            extra = (lengths[i] - length[i]) / 1000 * lanes[i] * k_queue[i]
            if extra <= 1e-6:
                continue
            lengths[i] = length[i]
            feed = feeders[i]
            total = sum(v[j] for j in feed)
            if not feed or total <= 0 or depth >= depth_limit:
                # Stored nowhere: it leaves the root link's queue (diverted or not started).
                dropped += float(extra)
                carried[root] = max(0.0, carried[root] - extra)
                continue
            for j in feed:
                lengths[j] += extra * v[j] / total / (lanes[j] * k_queue[j]) * 1000
                spilled.add(j)
                if lengths[j] > length[j]:
                    work.append((j, depth + 1, root))
        frac = np.minimum(1.0, lengths / length)
        x = np.minimum(v / cap, 1.0)
        v_move = v0 / (1 + alpha * x**beta)
        flow_lane = np.minimum(v, cap) / lanes
        k_move = np.minimum(flow_lane / v_move, np.maximum(k_jam - flow_lane / wave, 0))
        hours_per_km = frac / v_queue + (1 - frac) / v_move
        ratio = np.clip(1 / (hours_per_km * v0), config.get("minSpeedRatio", 0.04), 1)
        state = dict(
            speedRatio=ratio,
            density=frac * k_queue + (1 - frac) * k_move,
            queue=frac,
            volume=v,
            congestion=(ratio < thresholds[0]).astype(int)
            + (ratio < thresholds[1])
            + (ratio < thresholds[2]),
        )
        return state, carried, dict(dropped=dropped, spilled=len(spilled))

    def measure(state):
        return network_ratio(np.maximum(state["volume"], 1e-9), length, state["speedRatio"])

    # The hourly multiplier of the calibration-hour assignment. With hourlyShape "tomtom" each hour is fitted in
    # order, with the queue carried from the hour before, so that the network's speed ratio equals TomTom's for that
    # hour; an hour TomTom shows as free (target at or above freeTarget) keeps the detector profile's share. With
    # "detectors" every hour keeps the detector profile's share (only the calibration hour is fitted).
    mode = config.get("hourlyShape", "tomtom")
    carry = config.get("queueCarry", False)
    free_target = config.get("freeTarget", 0.97)
    bound = config.get("multiplierBound", 2.0)
    hour = config["calibrationHour"]
    out = {f: np.zeros((HOURS, m), np.float32) for f in (*FIELDS, "volume")}
    stats = dict(dropped_spill_vehicles=[], spilled_links=[], multiplier=[], target=[], achieved=[])
    carried, previous = np.zeros(m), None

    def fit(h, carried, previous, around):
        target = tomtom_target(profile, config, h)
        lo, hi = around / bound / 4, around * bound
        for _ in range(18):
            mid = math.sqrt(lo * hi)
            state, _, _ = step(h, mid, carried.copy(), previous)
            lo, hi = (mid, hi) if measure(state) > target else (lo, mid)
        return math.sqrt(lo * hi)

    # The calibration hour first, from an empty network: it sets the scale of the hours that are not fitted.
    night_floor = np.zeros(m)
    m_cal = fit(hour, np.zeros(m), None, 1.0)
    # A thin stream at every hour: nightFloorShare of the link's fitted calibration-hour volume (binds at night).
    night_floor = config.get("nightFloorShare", 0.0) * pattern[hour] * m_cal
    for h in range(HOURS):
        target = tomtom_target(profile, config, h)
        around = shape[h] * m_cal
        if mode == "tomtom" and target < free_target and shape[h] > 0:
            multiplier = fit(h, carried, previous, around)
        else:
            multiplier = around
        state, carried, info = step(h, multiplier, carried, previous)
        previous = state["volume"]
        for f in out:
            out[f][h] = state[f]
        stats["dropped_spill_vehicles"].append(round(info["dropped"]))
        stats["spilled_links"].append(info["spilled"])
        stats["multiplier"].append(round(multiplier / m_cal, 4))
        stats["target"].append(round(target, 3))
        stats["achieved"].append(round(measure(state), 3))
    # The assignment's trips per hour at the calibration hour, relative to the detectors' own scale.
    scale *= m_cal
    stats.update(
        scale=scale,
        detector_scale=net.get("detector_scale"),
        shape=[round(x, 4) for x in shape],
        build_seconds=round(time.perf_counter() - started, 1),
        links=m,
        detectors=net.get("detectors", []),
    )
    return dict(net=net, fields=out, levels=levels.tolist(), stats=stats, config=config)


def _morton(x, z):
    x = (np.clip(x + 32768, 0, 65535) // 64).astype(np.uint32)
    z = (np.clip(z + 32768, 0, 65535) // 64).astype(np.uint32)
    code = np.zeros_like(x)
    for bit in range(10):
        code |= ((x >> bit) & 1) << (2 * bit) | ((z >> bit) & 1) << (2 * bit + 1)
    return code


def encode(table, provenance):
    """The versioned binary file (little-endian); see docs/MUNICIPAL.md, "F1", for the layout."""
    from shapely.geometry import LineString

    net, fields = table["net"], table["fields"]
    segments, links = net["segments"], net["links"]
    mids = np.array([s["points"][len(s["points"]) // 2] for s in segments])
    seg_order = np.argsort(_morton(mids[:, 0], mids[:, 1]), kind="stable")
    seg_new = np.empty(len(segments), np.int64)
    seg_new[seg_order] = np.arange(len(segments))
    link_order = sorted(range(len(links)), key=lambda i: (seg_new[links[i]["segment"]], links[i]["reverse"]))
    starts, xs, zs, ways = [0], [], [], []
    for s in seg_order:
        seg = segments[s]
        line = LineString(seg["points"]).simplify(3.0)
        pts = np.rint(np.array(line.coords)).astype(np.int64)
        delta = np.diff(pts, axis=0, prepend=[[0, 0]])
        if np.abs(delta[1:]).max(initial=0) > 32767 or np.abs(pts).max() > 32767:
            raise ValueError("A road link does not fit the int16 metre frame")
        xs += delta[:, 0].tolist()
        zs += delta[:, 1].tolist()
        starts.append(len(xs))
        ways.append(seg["way"])
    L = len(links)
    ref = np.array(
        [seg_new[links[i]["segment"]] | (1 << 31 if links[i]["reverse"] else 0) for i in link_order],
        np.uint32,
    )
    kind = np.array(
        [CLASS_ORDER.index(links[i]["kind"]) | (links[i]["signal"] << 7) for i in link_order], np.uint8
    )
    lanes = np.array([min(links[i]["lanes"], 255) for i in link_order], np.uint8)
    free = np.array([round(links[i]["free"]) for i in link_order], np.uint8)
    idx = np.array(link_order)
    planes = [
        np.rint(fields["speedRatio"][:, idx] * 255),
        np.rint(np.sqrt(np.clip(fields["density"][:, idx], 0, DENSITY_FULL) / DENSITY_FULL) * 255),
        np.rint(fields["queue"][:, idx] * 255),
        fields["congestion"][:, idx],
    ]
    header = dict(
        version=VERSION,
        hours=HOURS,
        fields=list(FIELDS),
        hourSlots="slot h is the state at h:00 local "
        "time on the configured weekday; values between slots are linear in time, as trafficClock reads the "
        "weekly profile",
        units=dict(
            speedRatio="u8 / 255 of free speed",
            density=f"{DENSITY_FULL:g} × (u8 / 255)² vehicles per lane-km",
            queue="u8 / 255 of the link length, standing from its downstream end",
            congestion="u8 class 0 free, 1 slow, 2 heavy, 3 jammed",
        ),
        classes=list(CLASS_ORDER),
        classThresholds=table["config"]["classThresholds"],
        frame="metres from origin, x east, z south",
        status="estimated",
        **provenance,
    )
    blob = json.dumps(header, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    blob += b" " * (-len(blob) % 4)
    parts = [
        MAGIC,
        struct.pack("<HHIII", VERSION, HOURS, L, len(seg_order), len(xs)),
        struct.pack("<I", len(blob)),
        blob,
        np.array(ways, np.uint32).tobytes(),
        np.array(starts, np.uint32).tobytes(),
        np.array(xs, np.int16).tobytes(),
        np.array(zs, np.int16).tobytes(),
    ]
    parts += [ref.tobytes(), kind.tobytes(), lanes.tobytes(), free.tobytes()]
    pad = -(3 * L) % 4
    parts.append(b"\0" * pad)
    for plane in planes:
        parts.append(np.clip(plane, 0, 255).astype(np.uint8).tobytes())
    return b"".join(parts), link_order


def decode(data):
    """The file back as arrays: header, segment polylines (metres), links and the four hourly planes."""
    if data[:4] != MAGIC:
        raise ValueError("Not a far-traffic table")
    version, hours, L, S, P = struct.unpack_from("<HHIII", data, 4)
    if version != VERSION:
        raise ValueError(f"Unsupported far-traffic table version {version}")
    (hl,) = struct.unpack_from("<I", data, 20)
    o = 24
    header = json.loads(data[o : o + hl])
    o += hl

    def take(dtype, count):
        nonlocal o
        arr = np.frombuffer(data, dtype, count, o)
        o += arr.nbytes
        return arr

    ways, starts = take("<u4", S), take("<u4", S + 1)
    xs, zs = take("<i2", P), take("<i2", P)
    ref, kind, lanes, free = take("<u4", L), take("u1", L), take("u1", L), take("u1", L)
    o += -(3 * L) % 4
    planes = {f: take("u1", hours * L).reshape(hours, L) for f in header["fields"]}
    points = []
    for s in range(S):
        a, b = starts[s], starts[s + 1]
        points.append(np.stack([np.cumsum(xs[a:b].astype(np.int64)), np.cumsum(zs[a:b].astype(np.int64))], 1))
    return dict(
        header=header,
        ways=ways,
        points=points,
        segment=ref & 0x7FFFFFFF,
        reverse=(ref >> 31).astype(bool),
        kind=kind & 0x7F,
        signal=(kind >> 7).astype(bool),
        lanes=lanes,
        free=free,
        speedRatio=planes["speedRatio"] / 255,
        density=DENSITY_FULL * (planes["density"] / 255) ** 2,
        queue=planes["queue"] / 255,
        congestion=planes["congestion"],
    )


def load_atlas(directory):
    """Read a built street atlas: routing graph, road properties by OSM way, signal points and roadTraffic."""
    directory = Path(directory)
    scene = json.loads((directory / "scene.json").read_text())
    graph = json.loads((directory / scene["graph"]["file"]).read_text())
    roads, signals = {}, []
    for tile in scene["tiles"]:
        for f in json.loads((directory / tile["file"]).read_text()):
            p = f["properties"]
            if p.get("kind") in ("road", "bridge") and p.get("osmId"):
                roads.setdefault(p["osmId"], p)
            elif p.get("kind") == "signal" and f["geometry"]["type"] == "Point":
                signals.append(f["geometry"]["coordinates"])
    return dict(scene=scene, graph=graph, roads=roads, signals=signals)


def build(atlas_dir, city_config, far_config):
    """The whole stage from files: atlas and configuration in, (table, encoded bytes, provenance) out."""
    import hashlib

    atlas = load_atlas(atlas_dir)
    profile = atlas["scene"]["roadTraffic"]
    ambient = (profile.get("behaviour") or {}).get("ambientDemand")
    net = road_links(
        atlas["graph"], atlas["roads"], atlas["signals"], city_config["origin"], far_config, ambient
    )
    net["origin"] = city_config["origin"]
    activity = None
    if far_config.get("activityGrid"):
        activity = json.loads((Path(city_config["_directory"]) / far_config["activityGrid"]).read_text())
    table = bake(net, profile, far_config, activity=activity)
    provenance = dict(
        city=city_config["id"],
        origin=city_config["origin"],
        weekday=far_config["weekday"],
        inputs=dict(
            graph=atlas["scene"]["graph"]["file"],
            roadTraffic=profile.get("source", {}).get("sha256"),
            config=hashlib.sha256(json.dumps(far_config, sort_keys=True).encode()).hexdigest()[:16],
            activityGrid=activity
            and hashlib.sha256(json.dumps(activity, sort_keys=True).encode()).hexdigest()[:16],
        ),
        scale=round(table["stats"]["scale"], 4),
    )
    data, order = encode(table, provenance)
    table["order"] = order
    return table, data, provenance


def main(argv=None):
    from .context import area

    args = argv or sys.argv[1:]
    if len(args) < 2:
        raise SystemExit("usage: python -m harness.far_traffic <atlas dir> <out file> [city=city]")
    city = area(args[2] if len(args) > 2 else Path(args[0]).name)
    far = json.loads((Path(city["_directory"]) / city["far_traffic_file"]).read_text())
    table, data, _ = build(args[0], city, far)
    Path(args[1]).write_bytes(data)
    print(
        f"{args[1]}: {len(data)} bytes, {len(gzip.compress(data, 9))} gzip, {table['stats']['links']} links"
    )


if __name__ == "__main__":
    main()
