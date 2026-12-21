# SPDX-License-Identifier: GPL-3.0-or-later
"""Compile the offline vehicle lane network from the same topology as public routing."""

import json
import math
import re
from collections import Counter, defaultdict, deque
from itertools import chain
from types import SimpleNamespace
from xml.etree import ElementTree

from shapely import STRtree, unary_union
from shapely.geometry import LineString, Point, box

from .context import digest
from .geography_osm import OSM_API, ROADS, _tags, area_document, bbox_key
from .street_graph import direction_masks, mode_access, node_mask, turn_rules
from .street_space import StreetIndex, baseline_traffic_role, street_properties

SPEED = {
    "motorway": 90,
    "trunk": 65,
    "primary": 50,
    "secondary": 50,
    "tertiary": 40,
    "unclassified": 30,
    "residential": 30,
    "service": 20,
    "living_street": 20,
    "busway": 30,
    "bus_guideway": 30,
}
THROUGH_HIGHWAYS = {"motorway", "trunk", "primary", "secondary", "tertiary"}
LOCAL_THROUGH = {"residential", "unclassified"}


def _terminal_local_edges(coverage, vertices, edges, roads):
    """Find terminal residential/unclassified physical edges without removing them."""
    active, anchors = set(), set()
    for way, forward, backward, refs in edges:
        if way not in roads or len(refs) < 2 or not (forward | backward) & 4:
            continue
        highway = roads[way].get("highway")
        for a, b in zip(refs, refs[1:]):
            if highway in LOCAL_THROUGH:
                active.add((way, a, b))
            elif highway.removesuffix("_link") in THROUGH_HIGHWAYS:
                anchors.update((a, b))
    incident = defaultdict(set)
    for edge in active:
        _, a, b = edge
        if a != b:
            incident[a].add(edge)
            incident[b].add(edge)
    boundary = coverage.boundary
    leaves = deque(node for node, links in incident.items() if len(links) == 1)
    removed = set()
    while leaves:
        node = leaves.popleft()
        if node in anchors or len(incident[node]) != 1:
            continue
        point = Point(vertices[node])
        if not coverage.covers(point) or boundary.distance(point) <= 1e-6:
            continue
        edge = incident[node].pop()
        removed.add(edge)
        _, a, b = edge
        neighbor = b if a == node else a
        incident[neighbor].remove(edge)
        if len(incident[neighbor]) == 1:
            leaves.append(neighbor)
    return removed


def traffic_edge_tags(tags):
    return {
        k: v
        for k, v in tags.items()
        if k
        in {
            "junction",
            "oneway",
            "bus",
            "psv",
            "access",
            "vehicle",
            "motor_vehicle",
            "motorcar",
            "access:forward",
            "access:backward",
            "vehicle:forward",
            "vehicle:backward",
            "motor_vehicle:forward",
            "motor_vehicle:backward",
            "motorcar:forward",
            "motorcar:backward",
            "access:conditional",
            "vehicle:conditional",
            "motor_vehicle:conditional",
            "motorcar:conditional",
            "service",
            "lanes:forward",
            "lanes:backward",
            "lanes:both_ways",
            "turn:lanes",
            "turn:lanes:forward",
            "turn:lanes:backward",
        }
    }


def _count(value):
    return int(value) if re.fullmatch(r"[0-9]{1,2}", str(value)) and int(value) <= 32 else None


def _lane_layout(props, masks):
    forward, backward = props.get("motorDirections", ()) or [bool(mask & 4) for mask in masks]
    if props["highway"] in {"busway", "bus_guideway"}:
        forward, backward = (bool(mask & 4) for mask in masks)
    count = props.get("lanes") or (2 if forward and backward else 1)
    shared = _count(props.get("lanes:both_ways")) or 0
    allocated = max(1, count - shared)
    if forward and backward:
        forward_count = _count(props.get("lanes:forward"))
        backward_count = _count(props.get("lanes:backward"))
        if forward_count is None:
            forward_count = max(1, allocated - (backward_count or allocated // 2))
        if backward_count is None:
            backward_count = max(1, allocated - forward_count)
    else:
        # One direction for general traffic. `lanes` counts the whole carriageway; where the direction's own count is
        # mapped and smaller, the rest belongs to the other direction for some modes only (Jogailos g.: oneway=yes,
        # oneway:bus=no, lanes=2, lanes:forward=1, a contraflow trolleybus lane). Those lanes are not general lanes,
        # and they lie on the left of the open direction (right-hand traffic).
        own = _count(props.get("lanes:forward" if forward else "lanes:backward"))
        if not own and props.get("contraflowBusLanes"):
            # The same with only a count of the contraflow bus lanes (Pylimo g., lanes:bus:backward=1).
            own = max(1, allocated - props["contraflowBusLanes"])
        number = min(allocated, own) if own else allocated
        forward_count, backward_count = number * forward, number * backward
    reserved = allocated - forward_count if forward and not backward else 0
    width = max(
        1.7, (props.get("width") or 3.2) - 1.45 * list((props.get("cycleway") or {}).values()).count("lane")
    )
    for reverse, number in enumerate((forward_count, backward_count)):
        if not masks[reverse] & 4:
            continue
        designation = props.get(f"turn:lanes:{'backward' if reverse else 'forward'}")
        if designation is None and not (forward and backward):
            designation = props.get("turn:lanes")
        turns = designation.split("|") if designation else []
        speed = props.get("maxspeed:backward" if reverse else "maxspeed:forward", props.get("maxspeed"))
        numeric = re.fullmatch(r"([0-9]+)(?: ?(km/h|mph))?", str(speed))
        observed = bool(numeric and int(numeric[1]))
        speed_kph = (
            round(int(numeric[1]) * (1.609344 if numeric[2] == "mph" else 1), 2)
            if observed
            else SPEED.get(props["highway"].removesuffix("_link"), 30)
        )
        for index in range(number):
            absolute = backward_count - 1 - index if reverse else index + backward_count + reserved
            if reverse and not forward:
                absolute = number - 1 - index
            if count == 1 and forward and backward:
                offset = width / 4
            else:
                across = (absolute + 0.5 + (shared if forward and backward and not reverse else 0)) / count
                offset = (across - 0.5) * width * (-1 if reverse else 1)
            transit = (
                ("count" if absolute in (props.get("transitLanesFromCount") or []) else "mapped")
                if (
                    absolute in (props.get("transitLanes") or [])
                    or props["highway"] in {"busway", "bus_guideway"}
                )
                else None
            )
            yield (
                reverse,
                index,
                round(offset, 3),
                speed_kph,
                observed,
                transit,
                turns[index].split(";") if len(turns) == number else [],
            )


def _movement_turn(a, b, index):
    start, via, end = map(index.project, [a["coordinates"][-2], a["coordinates"][-1], b["coordinates"][1]])
    ux, uy = via[0] - start[0], via[1] - start[1]
    vx, vy = end[0] - via[0], end[1] - via[1]
    angle = math.degrees(math.atan2(ux * vy - uy * vx, ux * vx + uy * vy))
    if abs(angle) >= 150:
        return "reverse"
    if abs(angle) <= 30:
        return "through"
    return "left" if angle > 0 else "right"


def _legal_turn(a, b, via, rules, turn):
    only = defaultdict(bool)
    for rule in rules.get((a["way"], via), ()):
        match = b["way"] == rule["ways"][-1]
        if match and a["way"] == b["way"]:
            if rule["rule"].endswith("u_turn"):
                match = turn == "reverse"
            elif rule["rule"].endswith("straight_on"):
                match = turn != "reverse"
        if rule["rule"].startswith("only_"):
            only[rule["id"]] |= match
        elif match:
            return False
    return all(only.values())


def _access_road(lane):
    return lane.get("trafficRole") in {"local-access", "restricted-access"}


def access_only_exits(lanes, movements):
    """Street lanes whose every movement leads into an access road while their own way goes on past that node in the
    same direction (not a one-way street turning back towards them): all of
    their cars turn into the driveway (#45). Explicit turn restrictions can leave such a lane on purpose; anything else
    is worth a look by the city author. Returns {lane, way, node, to} records, sorted."""
    lanes = list(lanes)
    by_id = {lane["id"]: lane for lane in lanes}
    starts = {(lane["way"], lane["direction"], lane["from"]) for lane in lanes}
    leaving = defaultdict(list)
    for m in movements:
        leaving[m["from"]].append(by_id[m["to"]])
    found = []
    for lane_id, targets in leaving.items():
        lane = by_id[lane_id]
        # A street whose own continuation is an access road (its dead-end part) leads there by design.
        if _access_road(lane) or not all(map(_access_road, targets)) or any(t["way"] == lane["way"] for t in targets):
            continue
        if (lane["way"], lane["direction"], lane["to"]) not in starts:
            continue
        found.append(dict(lane=lane_id, way=lane["way"], node=lane["to"], to=sorted({t["way"] for t in targets})))
    return sorted(found, key=lambda r: r["lane"])


def _point_record(feature):
    properties = feature["properties"]
    return dict(
        id=feature["id"],
        xy=feature["geometry"]["coordinates"],
        evidence=properties.get("evidence", "Observed"),
        source=properties.get("source")
        or properties.get("sourceUrl")
        or (
            "https://www.openstreetmap.org/node/" + str(properties["osmId"])
            if properties.get("osmId")
            else None
        ),
        lanes=[],
    )


def _classify_control(properties):
    if properties["kind"] == "regulated":
        return "signal"
    if properties["kind"] == "signal":
        return "signalHead"
    code = properties.get("code", "").lower()
    if code in {"stop", "lt:204"}:
        return "stop"
    if code in {"give_way", "lt:203"}:
        return "yield"
    return None


def _road_centerline(feature):
    props = feature["properties"]
    return (
        feature["geometry"]["type"] == "LineString"
        and props.get("highway") in ROADS
        and props["kind"] in {"road", "bridge"}
        and props.get("osmId") is not None
    )


def landmark_deck_widths(configs):
    """Carriageway widths of ways bound to a modelled road deck: {way id: (width m, source)} from each area
    configuration's landmarks, road views and context bridges with a `road_deck` (the bridge's centre line and its
    additional ways take `carriageway_width_m`; a parallel carriageway its own `width_m`). On such a bridge the OSM
    `width` often covers the whole deck with its walkways (for example, width=24 against a 16.5 m carriageway), so
    lanes laid out from it ride beyond the drawn carriageway."""
    widths = {}
    for area_id, config in configs:
        for item in [
            *config.get("landmarks", []),
            *config.get("road_views", []),
            *config.get("context_bridges", []),
        ]:
            deck = item.get("road_deck") if isinstance(item, dict) else None
            if not deck or not item.get("osm_bridge_way") or deck.get("carriageway_width_m") is None:
                continue
            source = f"{area_id}.json {item['id']} road_deck"
            for way in [item["osm_bridge_way"], *deck.get("additional_ways", [])]:
                widths[int(way)] = (float(deck["carriageway_width_m"]), source + ".carriageway_width_m")
            for member in deck.get("parallel_carriageways", []):
                widths[int(member["way"])] = (
                    float(member["width_m"]),
                    source + ".parallel_carriageways.width_m",
                )
    return widths


def compile_network(
    bbox,
    vertices,
    edges,
    rules,
    barriers,
    features,
    edge_metadata=None,
    source_date=None,
    jurisdiction=None,
    coverage=None,
    deck_widths_by_way=None,
):
    """Reuse access masks and shared node IDs. Every approximation is explicit."""
    features = list(features)
    barriers = dict(barriers)
    edge_metadata = edge_metadata or {}
    index = StreetIndex(bbox)
    roads = {
        f["properties"]["osmId"]: f["properties"] | {"featureId": f["id"]}
        for f in features
        if _road_centerline(f)
    }
    coverage = coverage or box(*bbox)
    terminal_local_edges = _terminal_local_edges(coverage, vertices, edges, roads)
    deck_widths = {
        f["id"]: f["properties"]["carriageway_width_m"]
        for f in features
        if f["properties"]["kind"] == "bridge" and f["properties"].get("carriageway_width_m") is not None
    }
    for props in roads.values():
        if width := deck_widths.get(props.get("deck_outline_id")):
            props["width"] = width
        elif props.get("osmId") in (deck_widths_by_way or {}):
            # The city network is compiled from street-atlas features, which carry no deck outline: the deck's
            # carriageway comes from the configured road deck by way (Derived, source named in provenance). It only
            # narrows a width that overruns the drawn carriageway; lanes never move outward.
            deck = deck_widths_by_way[props["osmId"]][0]
            props["width"] = min(props["width"], deck) if props.get("width") else deck
    points = [
        f
        for f in features
        if f["geometry"]["type"] == "Point"
        and f["properties"]["kind"] in {"crossing", "regulated", "signal", "sign", "platform"}
    ]
    cuts = {f["properties"].get("osmId") for f in points if f["properties"]["kind"] != "platform"}
    selected = [
        row
        for row in edges
        if row[0] in roads
        and len(row[3]) > 1
        and ((row[1] | row[2]) & 4 or roads[row[0]]["highway"] in {"busway", "bus_guideway"})
    ]
    incidence = Counter(n for row in selected for n in set(row[3]))
    cuts.update(n for n, count in incidence.items() if count > 1)
    cuts.update(barriers)
    cuts.update(rule["via"] for rule in rules if rule["via"] is not None)
    all_lanes = {}
    approaching, departing = defaultdict(list), defaultdict(list)
    for way, forward, backward, refs in selected:
        props = roads[way] | edge_metadata.get(way, {})
        if props.get("indoor"):
            continue
        if props["highway"] in {"busway", "bus_guideway"}:
            direction = props.get("oneway")
            bus = mode_access(props, "bus", mode_access(props, "psv", True))
            forward = 4 if bus and direction != "-1" else 0
            backward = 4 if bus and direction not in {"yes", "-1", "1", "true"} else 0
        layout = list(_lane_layout(props, (forward, backward)))
        first = 0
        for last in range(1, len(refs)):
            if last < len(refs) - 1 and refs[last] not in cuts:
                continue
            part = refs[first : last + 1]
            first = last
            coordinates = [vertices[n] for n in part]
            if len(set(map(tuple, coordinates))) < 2:
                continue
            for reverse, order, offset, speed, observed, transit, turns in layout:
                start, end = (part[-1], part[0]) if reverse else (part[0], part[-1])
                lane_id = f"{way}:{part[0]}:{part[-1]}:{reverse}:{order}"
                direction = "backward" if reverse else "forward"
                role = baseline_traffic_role(
                    props["highway"], mode_access(props, "motorcar", True, direction)
                )
                lane = {
                    "id": lane_id,
                    "way": way,
                    "from": start,
                    "to": end,
                    "coordinates": coordinates[::-1] if reverse else coordinates,
                    "speedKph": speed,
                    "speedEvidence": "Observed" if observed else "Estimated",
                    "offsetM": offset,
                    "highway": props["highway"],
                    "order": order,
                    "direction": "backward" if reverse else "forward",
                    "trafficRole": (
                        "local-access"
                        if role == "local-through"
                        and any(
                            (way, a, b) in terminal_local_edges or (way, b, a) in terminal_local_edges
                            for a, b in zip(part, part[1:])
                        )
                        else role
                    ),
                    "trafficRoleEvidence": "Estimated from OSM highway class, access tags, and terminal topology",
                }
                access_keys = ("access", "vehicle", "motor_vehicle", "motorcar")
                for key in access_keys:
                    if props.get(key) is not None:
                        lane[key] = props[key]
                for key in ("access", "vehicle", "motor_vehicle", "motorcar"):
                    directional = props.get(f"{key}:{lane['direction']}")
                    if directional is not None:
                        lane[f"{key}:direction"] = directional
                lane["lengthM"] = round(index.line(coordinates).length, 2)
                if props.get("bridge") or props.get("deck_outline_id"):
                    lane["deck"] = props.get("deck_outline_id") or props.get("featureId")
                for key in ("bridge", "tunnel", "layer", "junction"):
                    if props.get(key):
                        lane[key] = props[key]
                if transit:
                    lane["transit"] = True
                if transit == "count":
                    lane["transitEvidence"] = (
                        "Derived: the way gives only a count of bus or PSV lanes "
                        "(lanes:bus, lanes:psv); the kerb lane is assumed"
                    )
                if turns:
                    lane["turns"] = turns
                all_lanes[lane_id] = lane
                approaching[end].append(lane)
                departing[start].append(lane)

    controls, crossings, platforms = [], [], []
    lane_controls, lane_crossings = {}, defaultdict(list)
    for f in points:
        props = f["properties"]
        kind = props["kind"]
        record = _point_record(f)
        node = props.get("osmId")
        nearby = approaching.get(node, ())
        if kind == "platform":
            record.update(
                name=props.get("name"),
                code=props.get("platformCode"),
                gtfsStopId=props.get("gtfsId") or props.get("gtfsStopId"),
            )
            platforms.append(record)
        elif kind == "crossing" and not props.get("indoor"):
            if props.get("layer") is not None:
                nearby = [lane for lane in nearby if str(lane.get("layer", 0)) == str(props["layer"])]
            record.update(
                lanes=[lane["id"] for lane in nearby],
                markings=props.get("markings"),
                crossing=props.get("crossing"),
                widthM=props.get("roadWidth"),
                bearing=props.get("roadBearing"),
                binding="Shared OSM node" if nearby else "Unresolved",
            )
            crossings.append(record)
            for lane in record["lanes"]:
                lane_crossings[lane].append(record["id"])
        elif control := _classify_control(props):
            direction = props.get("direction", "Unknown")
            if control == "signalHead":
                nearby = []
            elif control == "signal" and direction in {"forward", "backward"}:
                nearby = [lane for lane in nearby if lane["direction"] == direction]
            elif control in {"yield", "stop"}:
                nearby = [lane for lane in nearby if lane["direction"] == direction or direction == "both"]
                if len({lane["way"] for lane in nearby}) != 1:
                    nearby = []
            record.update(
                kind=control,
                lanes=[lane["id"] for lane in nearby],
                direction=direction,
                binding="Shared OSM node" if nearby else "Unresolved",
            )
            if control == "signalHead" and f["id"].startswith("municipal-signal-"):
                record["sourceId"] = f["id"].removeprefix("municipal-signal-")
            for key in ("sourceId", "purpose", "bearing", "position", "rotation"):
                if props.get(key) is not None:
                    record[key] = props[key]
            if control == "signal":
                record["phaseEvidence"] = "Synthetic; public phase and stop-line survey unavailable"
            controls.append(record)
            for lane in record["lanes"]:
                if lane not in lane_controls or control == "signal":
                    lane_controls[lane] = record["id"]

    _assign_signal_controllers(controls, index)
    _connect_heads(controls, index)
    _bind_platforms(platforms, all_lanes, index)
    way_ids = {lane["way"] for lane in all_lanes.values()}
    turn_restrictions = [
        rule for rule in rules if rule["modes"] & 4 and all(way in way_ids for way in rule["ways"])
    ]
    by_node = defaultdict(list)
    for rule in turn_restrictions:
        if rule["via"] is not None:
            by_node[rule["ways"][0], rule["via"]].append(rule)
    movements = []
    for via, incoming in approaching.items():
        if not barriers.get(via, 4) & 4:
            continue
        for a in incoming:
            options = [(b, _movement_turn(a, b, index)) for b in departing.get(via, ())]
            forward_ways = {b["way"] for b, turn in options if turn != "reverse"}
            # The street ways ahead, without driveways and other access roads: a lane's turn markings describe the
            # junction with the next street, so a driveway on the way there does not take the lane's continuation.
            street_ways = {b["way"] for b, turn in options if turn != "reverse" and not _access_road(b)}
            # Only where that is evident: the same lane of the same way goes on past the access point. A different
            # road ahead may have fewer lanes, and then the marking is a genuine turn-only lane (#74).
            same_lane = lambda b: b["way"] == a["way"] and b["direction"] == a["direction"] and b["order"] == a["order"]
            markings = {
                t.removeprefix("slight_").removeprefix("sharp_")
                for t in a.get("turns", ())
                if t not in {"", "none", "merge_to_left", "merge_to_right"}
            }
            for b, turn in options:
                if a["way"] == b["way"] and a["direction"] == b["direction"] and a["order"] != b["order"]:
                    continue
                if turn == "reverse" and "reverse" not in markings:
                    continue
                # A crosswalk or mapped way boundary can split a signed approach
                # before its junction. The restriction applies at the decision.
                # So does a driveway: where the only street ahead is this lane's own continuation, a marked lane
                # keeps it, and the driveway stays an extra option for the lanes marked towards it.
                continuation = turn == "through" and (
                    len(forward_ways) == 1 or same_lane(b) and not _access_road(b) and street_ways == {b["way"]}
                )
                if markings and not continuation and turn not in markings:
                    continue
                if not _legal_turn(a, b, via, by_node, turn):
                    continue
                m = {"id": a["id"] + ">" + b["id"], "from": a["id"], "to": b["id"], "via": via, "turn": turn}
                if control := lane_controls.get(a["id"]):
                    m["control"] = control
                if related := lane_crossings.get(a["id"]):
                    m["crossings"] = related
                movements.append(m)
    stats = dict(
        lanes=len(all_lanes),
        movements=len(movements),
        controls=len(controls),
        boundControls=sum(bool(c["lanes"]) for c in controls),
        crossings=len(crossings),
        boundCrossings=sum(bool(c["lanes"]) for c in crossings),
        platforms=len(platforms),
        boundPlatforms=sum(bool(p["lanes"]) for p in platforms),
        turnRestrictions=len(turn_restrictions),
    )
    provenance = dict(
        crs="EPSG:4326",
        offsets="Metres to the right of lane direction",
        osm="ODbL 1.0",
        osmDate=source_date,
        phasePlans="Synthetic scheduling; local signal plans unavailable",
        controllerGroups="Estimated proximity within 30 m of a mapped regulated point",
        platformBinding="Nearest road on platform boarding side; estimated",
        roadPriority="Use explicit controls; unsurveyed priorities unknown",
        trafficRoles="Estimated from OSM highway class, access tags, and terminal topology",
    )
    if jurisdiction:
        provenance["jurisdiction"] = jurisdiction
    return dict(
        version=1,
        bbox=bbox,
        lanes=list(all_lanes.values()),
        movements=movements,
        controls=controls,
        crossings=crossings,
        platforms=platforms,
        turnRestrictions=turn_restrictions,
        stats=stats,
        provenance=provenance,
    )


def _jurisdiction(context):
    if value := context.config.get("road_jurisdiction"):
        return value
    profile = context.config.get("road_traffic_file")
    if profile:
        try:
            value = json.loads(context.reference(profile).read_text()).get("road_jurisdiction")
            if value:
                return value
        except (OSError, ValueError, TypeError):
            pass
    return None


def _assign_signal_controllers(controls, index):
    # The source maps regulated points. Treat nearby points as one synthetic
    # controller unless a later surveyed phase plan supplies controller IDs.
    regulated = sorted(
        (c for c in controls if c["kind"] == "signal" and c["lanes"]),
        key=lambda c: (-len(c["lanes"]), c["id"]),
    )
    points = [Point(index.project(c["xy"])) for c in regulated]
    if not points:
        return
    nearby = STRtree(points)
    for i, control in enumerate(regulated):
        if "controller" in control:
            continue
        for match in nearby.query(points[i], predicate="dwithin", distance=30):
            regulated[match].setdefault("controller", control["id"])


def _connect_heads(controls, index):
    regulators = [c for c in controls if c["kind"] == "signal"]
    if not regulators:
        return
    points = [Point(index.project(c["xy"])) for c in regulators]
    spatial = STRtree(points)
    for head in (c for c in controls if c["kind"] == "signalHead"):
        xy = Point(index.project(head["xy"]))
        candidates = sorted(
            (xy.distance(points[i]), i) for i in spatial.query(xy, predicate="dwithin", distance=30)
        )
        if not candidates or len(candidates) > 1 and candidates[1][0] - candidates[0][0] < 5:
            continue
        _, i = candidates[0]
        regulator = regulators[i]
        head["control"] = regulator["id"]
        head["binding"] = "Estimated proximity; lane and phase unverified"
        regulator.setdefault("heads", []).append(head["id"])


def _bind_platforms(platforms, lanes, index):
    eligible = [lane for lane in lanes.values() if not lane.get("tunnel")]
    if not eligible or not platforms:
        return
    lines = [index.line(lane["coordinates"]) for lane in eligible]
    spatial = STRtree(lines)
    for platform in platforms:
        p = Point(index.project(platform["xy"]))
        candidates = []
        for i in spatial.query(p, predicate="dwithin", distance=30):
            line = lines[i]
            at = line.project(p)
            a = line.interpolate(max(0, at - 1))
            b = line.interpolate(min(line.length, at + 1))
            if (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x) > 0:
                continue
            lane = eligible[i]
            candidates.append((line.distance(p), not lane.get("transit", False), -lane["order"], lane["id"]))
        if candidates:
            distance, _, _, lane = min(candidates)
            platform.update(lanes=[lane], distanceM=round(distance, 1), binding="Estimated")
        else:
            platform["binding"] = "Unresolved"


def apply_signal_plans(context, network):
    """Attach normalized, dated controller programs for the compiled extent."""
    source = context.config.get("traffic_signal_plans")
    if not source:
        return network
    path = (
        context.reference(source["file"]) if "file" in source else context.fetch(source["key"], source["url"])
    )
    plans = json.loads(path.read_text())
    if not isinstance(plans, dict):
        raise ValueError("Expected a mapping from compiled controller ID to program.")
    controls = defaultdict(set)
    for c in network["controls"]:
        if c["kind"] == "signal" and c.get("controller"):
            controls[c["controller"]].update(c["lanes"])
    selected = {}
    for key in sorted(controls.keys() & plans.keys()):
        plan = plans[key]
        if not isinstance(plan, dict) or plan.get("mode") not in {"fixed", "actuated", "flashing", "off"}:
            raise ValueError(f"Unknown signal mode for {key}")
        if plan["mode"] == "fixed" and (
            not plan.get("phases")
            or any("approach" in phase and phase["approach"] not in controls[key] for phase in plan["phases"])
        ):
            raise ValueError(f"Fixed signal program has missing or unbound phases for {key}")
        selected[key] = plan
    network["signalPlans"] = selected
    network["provenance"]["phasePlans"] = dict(
        publisher=source["publisher"],
        period=source["period"],
        terms=source["terms"],
        url=source["url"],
        sha256=digest(path),
        matched=len(selected),
        supplied=len(plans),
        fallback="Synthetic actuation for controllers without a supplied program.",
    )
    return network


def area_network(context, features):
    nodes, ways, relations = area_document(context)
    bounds = box(*context.bbox)
    vertices = {int(n): xy for n, xy in nodes.items()}
    edge_tags, edges = {}, []
    barriers = {}
    # Barriers are not all point features in the area map.
    bbox = bbox_key(context.bbox)
    coordinates = ",".join(map(str, context.bbox))
    path = (
        context.reference(context.config["osm_file"])
        if context.config.get("osm_file")
        else context.fetch(f"osm-{bbox}.xml", f"{OSM_API}/map?bbox={coordinates}")
    )
    root = ElementTree.parse(path).getroot()
    for node in root.findall("node"):
        if (mask := node_mask(_tags(node))) != 7:
            barriers[int(node.get("id"))] = mask
    next_boundary_node = -1
    relevant = {f["properties"]["osmId"] for f in features if _road_centerline(f)}
    no_entry = defaultdict(set)
    for f in features:
        props = f["properties"]
        if (
            props.get("code", "").lower() in {"no_entry", "lt:301"}
            and props.get("direction") in {"forward", "backward"}
            and props.get("osmId") in vertices
        ):
            no_entry[props["osmId"]].add(props["direction"])
    way_at_sign = defaultdict(set)
    for key, way in ways.items():
        if int(key) in relevant:
            for node in way.findall("nd"):
                ref = int(node.get("ref"))
                if ref in no_entry:
                    way_at_sign[ref].add(int(key))
    from .bundle_io import lines

    for key, way in ways.items():
        tags = _tags(way)
        osm_id = int(key)
        if osm_id not in relevant or tags.get("highway") not in ROADS or tags.get("area") == "yes":
            continue
        refs = [int(n.get("ref")) for n in way.findall("nd")]
        if len(set(refs)) < 2:
            continue
        raw = [vertices[n] for n in refs]
        line = LineString(raw)
        clipped = line.intersection(bounds)
        if clipped.is_empty:
            continue
        edge_tags[osm_id] = traffic_edge_tags(tags) | {"oneway": street_properties(tags)["oneway"]}
        fwd, back = direction_masks(tags)
        lookup = dict(zip(raw, refs))
        for part in lines(clipped) if not bounds.covers(line) else [raw]:
            if line.project(Point(part[0])) > line.project(Point(part[-1])):
                part = part[::-1]
            ids = []
            for xy in part:
                if xy not in lookup:
                    lookup[xy] = next_boundary_node
                    vertices[next_boundary_node] = xy
                    next_boundary_node -= 1
                ids.append(lookup[xy])
            start = 0
            for i, (a, b) in enumerate(zip(ids, ids[1:])):
                deny_forward = way_at_sign.get(a) == {osm_id} and "forward" in no_entry[a]
                deny_backward = way_at_sign.get(b) == {osm_id} and "backward" in no_entry[b]
                if not (deny_forward or deny_backward):
                    continue
                if i > start:
                    edges.append([osm_id, fwd, back, ids[start : i + 1]])
                edges.append(
                    [osm_id, fwd & 1 if deny_forward else fwd, back & 1 if deny_backward else back, [a, b]]
                )
                start = i + 1
            if start < len(ids) - 1:
                edges.append([osm_id, fwd, back, ids[start:]])
    rules = list(
        chain.from_iterable(
            turn_rules(
                SimpleNamespace(
                    id=int(key),
                    tags=_tags(relation),
                    members=[
                        SimpleNamespace(ref=int(m.get("ref")), role=m.get("role"), type=m.get("type")[0])
                        for m in relation.findall("member")
                    ],
                )
            )
            for key, relation in relations.items()
        )
    )
    network = compile_network(
        context.bbox,
        vertices,
        edges,
        rules,
        barriers,
        features,
        edge_tags,
        root.get("timestamp"),
        _jurisdiction(context),
    )
    if not context.config.get("osm_file"):
        network["provenance"]["osmCachedAt"] = context.records[f"osm-{bbox}.xml"]["cached_at_utc"]
    network["coverage"] = [dict(id=context.config["id"], bbox=context.bbox)]
    return apply_signal_plans(context, network)


def atlas_network(context, atlas, source_date):
    """Package, and declare, the configured simulation extent independently of atlas coverage."""
    coverage = [
        dict(id=key, bbox=json.loads(context.reference(f"{key}.json").read_text())["bbox"])
        for key in context.config.get("traffic_network_areas", ())
    ]
    coverage.extend(context.config.get("traffic_network_windows", ()))
    if not coverage:
        coverage = [dict(id=context.config["id"], bbox=context.bbox)]
    geometries = [box(*item["bbox"]) for item in coverage]
    extent = unary_union(geometries)
    edges = [
        row
        for row in atlas.edges
        if ((row[1] | row[2]) & 4 or row[0] in atlas.traffic_edge_tags)
        and extent.intersects(LineString([atlas.vertices[n] for n in row[3]]))
    ]
    included_ways = {row[0] for row in edges}
    features = [
        f
        for tile in atlas.tiles.values()
        for f in tile
        if f["properties"]["kind"] == "road"
        and f["properties"].get("osmId") in included_ways
        or f["geometry"]["type"] == "Point"
        and extent.covers(Point(f["geometry"]["coordinates"]))
    ]
    traffic_coverage = unary_union([box(*item["bbox"]) for item in coverage])
    configs = []
    for key in context.config.get("details", ()):
        try:
            configs.append((key, json.loads(context.reference(f"{key}.json").read_text())))
        except (FileNotFoundError, ValueError):
            continue
    deck_widths = landmark_deck_widths(configs)
    network = compile_network(
        context.bbox,
        atlas.vertices,
        edges,
        atlas.rules,
        atlas.barriers,
        features,
        atlas.traffic_edge_tags,
        source_date,
        _jurisdiction(context),
        traffic_coverage,
        deck_widths,
    )
    network["coverage"] = coverage
    used = sorted({lane["way"] for lane in network["lanes"]} & set(deck_widths))
    network.setdefault("provenance", {})["deckWidths"] = (
        "Derived: lanes on ways bound to a modelled road deck are laid out across the deck's configured carriageway, "
        "not the OSM width: "
        + "; ".join(f"way {w} {deck_widths[w][0]} m ({deck_widths[w][1]})" for w in used)
    )
    return apply_signal_plans(context, network)


SCENE_WAY = re.compile(r"^osm-way-(\d+)-")


def bind_scene_decks(network, features):
    """Point every bridge lane's `deck` at the deck the scene draws for its way.

    A city network is compiled from the street atlas, whose features are named `osm-way-<id>-road-<n>`; the scene
    draws the same way as a detailed feature (`osm-way-<id>-bridge-<n>`, often a member of a modelled deck outline).
    The viewer places a lane vehicle on `model.roadDecks.get(lane.deck)` and falls back to the terrain, so an
    atlas id put every lane vehicle on a bridge onto the ground or the water under the deck. Each lane takes the
    scene feature of its way nearest to the lane's middle: its `deck_outline_id`, or the feature itself when it is
    a bridge. A bridge lane whose way the scene does not draw keeps no deck (it is driven at terrain level, where
    nothing is drawn above it). Returns counts of what was bound.
    """
    by_way = defaultdict(list)
    for f in features:
        props = f["properties"]
        match = SCENE_WAY.match(f.get("id", ""))
        if (
            not match
            or f["geometry"]["type"] != "LineString"
            or props.get("tunnel")
            or not (props.get("kind") == "bridge" or props.get("deck_outline_id"))
        ):
            continue
        by_way[int(match.group(1))].append(f)
    counts = Counter()
    for lane in network["lanes"]:
        if not (lane.get("bridge") or lane.get("deck")):
            continue
        candidates = by_way.get(lane["way"])
        if not candidates:
            if lane.pop("deck", None) is not None:
                counts["unbound"] += 1
            continue
        coords = lane["coordinates"]
        middle = LineString(coords).interpolate(0.5, normalized=True)
        scale = math.cos(math.radians(middle.y))

        def distance(f):
            line = LineString([(x * scale, y) for x, y in f["geometry"]["coordinates"]])
            return line.distance(Point(middle.x * scale, middle.y))

        best = min(candidates, key=lambda f: (distance(f), f["id"]))
        deck = best["properties"].get("deck_outline_id") or best["id"]
        counts["changed" if lane.get("deck") != deck else "unchanged"] += 1
        lane["deck"] = deck
    network.setdefault("provenance", {})["decks"] = (
        "Lane decks bound to the scene's drawn bridge features by OSM way and nearest feature (bind_scene_decks)"
    )
    return dict(sorted(counts.items()))
