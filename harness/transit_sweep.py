# SPDX-License-Identifier: GPL-3.0-or-later
"""Swept path of buses and trolleybuses on the ways and turns they use (docs/MUNICIPAL.md).

On a curve a long body sweeps wider than its own width: the rear axle tracks inside the front one (off-tracking)
and the front overhang swings outside. Where the mapped width of a way is itself an estimate, a link or a bend that
transit uses is widened to the swept width of the longest body that runs there (Estimated); a way whose width is
observed keeps it and is only reported. At junctions the stage records, per node where a matched route turns from
one way onto another, the centreline radius of the tightest transit turn and its swept width, so the street renderer
can draw a kerb fillet that holds it.

Inputs are the matched way sequences and geometry of `transit-match` (docs/MUNICIPAL.md) and the area's
geography. Bodies (config `transit_sweep.bodies`): a 12 m rigid and an 18 m articulated vehicle by default, with the
dimensions of common European city buses and trolleybuses (estimates, not a measured fleet).
"""

import math
from collections import defaultdict

from .geo import NorthFrame
from .geo import cumulative as _cumulative

BODIES = {
    # wheelbase: front axle to rear (driven) axle; overhang: front axle to front bumper; for the articulated body,
    # hitch: behind the front unit's rear axle, trailer: hitch to the trailing axle. Estimates for common European
    # 12 m and 18 m city buses and trolleybuses; both meet the EU turning annulus (outer 12.5 m, inner 5.3 m) within
    # about a metre in this model (tests/test_transit_sweep.py).
    "rigid-12": dict(width_m=2.55, wheelbase_m=5.9, front_overhang_m=2.7),
    "articulated-18": dict(width_m=2.55, wheelbase_m=5.3, front_overhang_m=2.7, hitch_m=1.6, trailer_m=6.3),
}
DEFAULTS = dict(
    probe_m=10.0,
    straight_radius_m=150.0,
    clearance_m=0.5,
    lane_m=3.0,
    min_turn_deg=20.0,
    node_snap_m=0.6,
    building_tolerance_m2=0.5,
)


def envelope(radius, body):
    """(inner, outer) radii of the swept annulus when the front axle centre runs on a circle of `radius` metres, in
    steady state: the innermost wheel path (the rear axle, or the trailer's axle) and the outer front corner."""
    half = body["width_m"] / 2
    wheelbase = body["wheelbase_m"]
    radius = max(radius, wheelbase + 0.5)
    rear = math.sqrt(radius**2 - wheelbase**2)  # rear axle centre of the (front) unit
    outer = math.hypot(rear + half, wheelbase + body["front_overhang_m"])
    inner_axle = rear
    if body.get("trailer_m"):
        inner_axle = math.sqrt(max(math.hypot(rear, body["hitch_m"]) ** 2 - body["trailer_m"] ** 2, 0.0))
    return max(inner_axle - half, 0.0), outer


def min_turn_radius(body, outer_m=12.5):
    """Front-axle radius at which the outer front corner runs on `outer_m` (the EU turning circle): the tightest turn
    the body is built for."""
    half = body["width_m"] / 2
    rear = math.sqrt(outer_m**2 - (body["wheelbase_m"] + body["front_overhang_m"]) ** 2) - half
    return math.hypot(rear, body["wheelbase_m"])


def swept_width(radius, body):
    """Width of the swept annulus (m) at front-axle radius `radius`."""
    inner, outer = envelope(radius, body)
    return round(max(body["width_m"], outer - inner), 2)


def circle_radius(a, b, c):
    """Radius of the circle through three points (inf when they are collinear)."""
    ab, bc, ca = math.dist(a, b), math.dist(b, c), math.dist(c, a)
    cross = abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]))
    return math.inf if cross < 1e-9 else ab * bc * ca / (2 * cross)


def _along(points, cumulative, d):
    d = min(max(d, 0.0), cumulative[-1])
    for i in range(1, len(points)):
        if cumulative[i] >= d:
            t = (d - cumulative[i - 1]) / max(cumulative[i] - cumulative[i - 1], 1e-9)
            a, b = points[i - 1], points[i]
            return (a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t)
    return points[-1]


def radius_at(points, cumulative, d, probe):
    if d - probe < 0 or d + probe > cumulative[-1]:
        return math.inf
    return circle_radius(
        _along(points, cumulative, d - probe),
        _along(points, cumulative, d),
        _along(points, cumulative, d + probe),
    )


def _unit(a, b):
    n = math.dist(a, b) or 1.0
    return ((b[0] - a[0]) / n, (b[1] - a[1]) / n)


def _inward(a, b, c):
    """Unit vector from the corner b towards the inside of the turn a -> b -> c."""
    ux, uy = b[0] - a[0], b[1] - a[1]
    vx, vy = c[0] - b[0], c[1] - b[1]
    nu, nv = math.hypot(ux, uy) or 1.0, math.hypot(vx, vy) or 1.0
    x, y = vx / nv - ux / nu, vy / nv - uy / nu
    n = math.hypot(x, y) or 1.0
    return (x / n, y / n)


def min_radius(points, probe, step=2.0):
    """Tightest radius along a polyline, probing every `step` metres with chords of `probe` metres."""
    cumulative = _cumulative(points)
    best = math.inf
    d = probe
    while d <= cumulative[-1] - probe:
        best = min(best, radius_at(points, cumulative, d, probe))
        d += step
    return best


class Ground:
    """What a widened way or a turn sector would take ground from: building footprints (never taken: the place stays
    as mapped and is reported unresolved), and pavements, crossings, stop platforms, cycle paths and signal heads
    (reported, so the later stages place against the new edge)."""

    def __init__(self, features, buildings, frame):
        from shapely.geometry import LineString, Point, shape
        from shapely.strtree import STRtree

        self.layers = {}
        polygons = []
        for b in buildings:
            g = shape(b["geometry"])
            for poly in getattr(g, "geoms", [g]):
                if not poly.is_empty:
                    polygons.append(
                        type(poly)(
                            [frame.to(c) for c in poly.exterior.coords],
                            [[frame.to(c) for c in r.coords] for r in poly.interiors],
                        )
                    )
        self.layers["building"] = polygons
        groups = defaultdict(list)
        self.heads = []
        for f in features:
            p, g = f["properties"], f["geometry"]
            if f.get("context") or p.get("tunnel") or p.get("indoor"):
                continue
            kind = p.get("kind")
            if kind == "signal" and g["type"] == "Point":
                self.heads.append((Point(frame.to(g["coordinates"])), f["id"]))
            elif kind == "platform":
                if g["type"] == "Polygon":
                    groups["platform"].append(type(shape(g))([frame.to(c) for c in g["coordinates"][0]]))
                elif g["type"] == "Point":
                    groups["platform"].append(Point(frame.to(g["coordinates"])).buffer(1.5))
            elif kind == "path" and g["type"] == "LineString":
                line = LineString([frame.to(c) for c in g["coordinates"]])
                half = (p.get("width") or 1.8) / 2
                crossing = (
                    p.get("footway") == "crossing" or (p.get("cycleway") or {}).get("both") == "crossing"
                )
                group = (
                    "crossing" if crossing else "cycle path" if p.get("highway") == "cycleway" else "pavement"
                )
                groups[group].append(line.buffer(half, cap_style=2))
        self.layers.update(groups)
        self.trees = {k: STRtree(v) for k, v in self.layers.items() if v}
        self.head_tree = STRtree([h for h, _ in self.heads]) if self.heads else None

    def overlaps(self, area):
        """Square metres of each layer under `area`, and the signal heads inside it."""
        out = {}
        for name, tree in self.trees.items():
            total = sum(
                area.intersection(self.layers[name][int(i)]).area
                for i in tree.query(area, predicate="intersects")
            )
            if total > 0.05:
                out[name] = round(total, 1)
        heads = (
            [self.heads[int(i)][1] for i in self.head_tree.query(area, predicate="contains")]
            if self.head_tree
            else []
        )
        return out, heads


def sector(centre, radius_in, radius_out, start, end, steps=16):
    """Annulus sector between two points on the turn circle (from start to end the short way round)."""
    from shapely.geometry import Polygon

    a0 = math.atan2(start[1] - centre[1], start[0] - centre[0])
    a1 = math.atan2(end[1] - centre[1], end[0] - centre[0])
    delta = (a1 - a0 + math.pi) % (2 * math.pi) - math.pi
    arc = [a0 + delta * k / steps for k in range(steps + 1)]
    ring = [(centre[0] + radius_out * math.cos(a), centre[1] + radius_out * math.sin(a)) for a in arc]
    ring += [
        (centre[0] + radius_in * math.cos(a), centre[1] + radius_in * math.sin(a)) for a in reversed(arc)
    ]
    return Polygon(ring)


def sweep(features, matched, bbox, rules=None, buildings=()):
    """Widens transit ways with estimated width and adds `transitTurn` points and `transitSweep` sectors. A widening
    or a sector that would cut a building footprint is not made: the place keeps its mapped shape and is reported
    unresolved. Returns the report."""
    from shapely.geometry import LineString, Point
    from shapely.strtree import STRtree

    rules = DEFAULTS | (rules or {})
    bodies = rules.get("bodies") or BODIES
    frame = NorthFrame((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2)
    widest = max(bodies, key=lambda k: swept_width(20.0, bodies[k]))
    body = bodies[widest]
    ground = Ground(features, buildings, frame)
    used = defaultdict(set)  # OSM way id -> shapes
    for key, shape in matched.items():
        for way in shape.get("ways", []):
            used[way].add(key)
    report = dict(
        ways_used=0,
        widened=0,
        widened_metres=0,
        observed_kept=0,
        turns=0,
        body=widest,
        unresolved=[],
        taken={},
        heads_inside=[],
    )

    def take(kind, overlaps):
        for name, m2 in overlaps.items():
            bucket = report["taken"].setdefault(kind, {})
            bucket[name] = round(bucket.get(name, 0) + m2, 1)

    for f in features:
        p = f["properties"]
        if (
            f["geometry"]["type"] != "LineString"
            or p.get("kind") not in ("road", "bridge")
            or f.get("context")
        ):
            continue
        if p.get("osmId") not in used:
            continue
        report["ways_used"] += 1
        points = [frame.to(c) for c in f["geometry"]["coordinates"]]
        radius = min_radius(points, rules["probe_m"])
        lanes = max(1, int(p.get("lanes") or 1))
        if radius >= rules["straight_radius_m"]:
            continue
        # The transit lane sweeps; the other lanes keep a nominal width.
        needed = round((lanes - 1) * rules["lane_m"] + swept_width(radius, body) + rules["clearance_m"], 2)
        width = p.get("width") or 0
        if needed <= width:
            continue
        if (p.get("widthStatus") or "").lower() == "observed":
            p["sweptWidthShort_m"] = round(needed - width, 2)
            report["observed_kept"] += 1
            continue
        line = LineString(points)
        strip = line.buffer(needed / 2, cap_style=2).difference(line.buffer(width / 2, cap_style=2))
        overlaps, heads = ground.overlaps(strip)
        if overlaps.get("building", 0) > rules["building_tolerance_m2"]:
            p.update(sweptWidthShort_m=round(needed - width, 2), sweepUnresolved="building footprint")
            mid = line.interpolate(0.5, normalized=True)
            report["unresolved"].append(
                dict(
                    kind="way",
                    id=f["id"],
                    name=p.get("name"),
                    at=frame.back((mid.x, mid.y)),
                    building_m2=overlaps["building"],
                    short_m=round(needed - width, 2),
                )
            )
            continue
        p.update(
            widthBeforeSweep=width,
            width=needed,
            widthStatus="swept",
            widthEvidence=f"Estimated: swept path of {widest} at {radius:.0f} m radius",
        )
        report["widened"] += 1
        report["widened_metres"] += round(line.length)
        take("ways", overlaps)
        report["heads_inside"].extend(heads)
    # Turns: at each junction node (degree 3 or more over the carriageways) that a matched route passes, its heading
    # change over +-probe_m and the radius of its path there.
    degree = defaultdict(int)
    for f in features:
        p = f["properties"]
        if (
            f["geometry"]["type"] != "LineString"
            or p.get("kind") not in ("road", "bridge")
            or not p.get("width")
        ):
            continue
        coords = [frame.to(c) for c in f["geometry"]["coordinates"]]
        for i, c in enumerate(coords):
            degree[(round(c[0], 1), round(c[1], 1))] += 1 if i in (0, len(coords) - 1) else 2
    junctions = [xy for xy, n in degree.items() if n >= 3]
    tree = STRtree([Point(xy) for xy in junctions]) if junctions else None
    turns = {}
    x0, y0 = frame.to(bbox[:2])
    x1, y1 = frame.to(bbox[2:])
    for key, shape in matched.items() if tree is not None else ():
        geometry = [frame.to(c[:2]) for c in shape["geometry"]]
        if len(geometry) < 3:
            continue
        cumulative = _cumulative(geometry)
        probe = rules["probe_m"]
        for i in range(1, len(geometry) - 1):
            x, y = geometry[i]
            if not (x0 <= x <= x1 and y0 <= y <= y1):
                continue
            hits = tree.query(Point(x, y), predicate="dwithin", distance=rules["node_snap_m"])
            if not len(hits):
                continue
            d = cumulative[i]
            if d - probe < 0 or d + probe > cumulative[-1]:
                continue
            a, b, c = (
                _along(geometry, cumulative, d - probe),
                geometry[i],
                _along(geometry, cumulative, d + probe),
            )
            heading = math.degrees(
                math.atan2(c[1] - b[1], c[0] - b[0]) - math.atan2(b[1] - a[1], b[0] - a[0])
            )
            angle = abs((heading + 180) % 360 - 180)
            if angle < rules["min_turn_deg"]:
                continue
            radius = circle_radius(a, b, c)
            node = junctions[int(hits[0])]
            entry = turns.setdefault(node, dict(radius=math.inf, angle=0, shapes=set()))
            if radius < entry["radius"] or (radius == entry["radius"] and angle > entry["angle"]):
                entry.update(
                    radius=radius, angle=angle, inward=_inward(a, b, c), arms=(_unit(a, b), _unit(b, c))
                )
            entry["shapes"].add(key)
    tightest = min_turn_radius(body)
    for node, entry in sorted(turns.items()):
        # The mapped centrelines meet at a corner; the body follows a circle no tighter than it can steer, tangent
        # to both arms: its centre lies on the inner bisector at radius / cos(angle / 2) from the node, and it
        # touches the arms radius * tan(angle / 2) before and after the node.
        radius = max(entry["radius"], tightest)
        inner, outer = envelope(radius, body)
        half_angle = math.radians(entry["angle"]) / 2
        reach = radius / max(math.cos(half_angle), 0.2)
        centre = (node[0] + entry["inward"][0] * reach, node[1] + entry["inward"][1] * reach)
        along = radius * math.tan(min(half_angle, math.radians(80)))
        (ix, iy), (ox, oy) = entry["arms"]
        start, end = (
            (node[0] - ix * along, node[1] - iy * along),
            (node[0] + ox * along, node[1] + oy * along),
        )
        area = sector(centre, inner, outer, start, end)
        overlaps, heads = ground.overlaps(area)
        key = f"transit-turn-{node[0]:.1f}-{node[1]:.1f}"
        props = dict(
            kind="transitTurn",
            turnRadius_m=round(radius, 1),
            mappedRadius_m=round(entry["radius"], 1),
            sweptWidth_m=swept_width(radius, body),
            innerRadius_m=round(inner, 2),
            outerRadius_m=round(outer, 2),
            turnCentre=frame.back(centre),
            turnAngle_deg=round(entry["angle"]),
            shapes=len(entry["shapes"]),
            body=widest,
            evidence="Derived",
            appearance="Synthetic",
        )
        if overlaps.get("building", 0) > rules["building_tolerance_m2"]:
            props.update(
                resolved=False, unresolvedReason="building footprint", buildingOverlap_m2=overlaps["building"]
            )
            report["unresolved"].append(
                dict(
                    kind="turn",
                    id=key,
                    at=frame.back(node),
                    building_m2=overlaps["building"],
                    mapped_radius_m=round(entry["radius"], 1),
                )
            )
        else:
            props["resolved"] = True
            take("turns", overlaps)
            report["heads_inside"].extend(heads)
            features.append(
                dict(
                    type="Feature",
                    id=key + "-sector",
                    geometry=dict(
                        type="Polygon", coordinates=[[frame.back(xy) for xy in area.exterior.coords]]
                    ),
                    # The circle on the polygon itself: a tile may hold the sector without its point.
                    properties=dict(
                        kind="transitSweep",
                        turn=key,
                        turnCentre=frame.back(centre),
                        innerRadius_m=round(inner, 2),
                        outerRadius_m=round(outer, 2),
                        evidence="Derived",
                        appearance="Synthetic",
                    ),
                )
            )
        features.append(
            dict(
                type="Feature",
                id=key,
                geometry=dict(type="Point", coordinates=frame.back(node)),
                properties=props,
            )
        )
    report["turns"] = len(turns)
    report["turns_resolved"] = len(turns) - sum(u["kind"] == "turn" for u in report["unresolved"])
    report["heads_inside"] = sorted(set(report["heads_inside"]))
    return report


def area_sweep(context, features, rules, buildings=(), args=None):
    """The area stage's entry: matched shapes from the registry (or an explicit path), from the feed the area uses."""
    import json

    from .context import digest
    from .transit_match import area_matched

    matched = area_matched(context, args, rules)
    if context.config.get("live_transit_inventory"):
        inventory = json.loads(context.reference(context.config["live_transit_inventory"]).read_text())
        feed = inventory["sources"]["gtfs"]
        if digest(context.fetch(feed["key"], feed["url"])) != matched["feed"]["sha256"]:
            raise ValueError(
                "The matched shapes were made from another edition of the feed; run transit-match again."
            )
    report = sweep(
        features,
        matched["shapes"],
        context.bbox,
        {k: v for k, v in rules.items() if k != "matched_shapes"},
        buildings,
    )
    report["matched"] = dict(key=matched.get("key"), feed_sha256=matched["feed"]["sha256"])
    return report
