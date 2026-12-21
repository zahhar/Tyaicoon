# SPDX-License-Identifier: GPL-3.0-or-later
"""Trolleybus overhead wires: which ways carry them, in which directions, what holds them, and whether every route
is continuous.

Evidence (docs/MUNICIPAL.md):

- Observed: the OpenStreetMap `trolley_wire` tag (yes, forward, backward).
- Derived: a trolleybus shape of the timetable feed runs along the way, in the way's direction or against it, over
  at least `share` of the way's length within `match_m`. Any trip of the feed counts (wires do not depend on the
  service day). A city without the tag gets its wires from the feed alone.

One pair of wires hangs over the right-hand lane of each served direction (the renderer reads
`trolleyWireDirections` and `transitLanes`). Spans cross the way every `spacing_m` or less. Each end is a lamp column
within `lamp_reach_m` of the kerb line, a facade rosette where facades stand within `wall_reach_m` of both kerbs, or
otherwise an estimated freestanding pole, following the mounting evidence procedure of docs/FIELDWORK.md:
nothing freestanding on a deck or inside an above-ground footprint; such ends are reported as unresolved.
"""

import math
from collections import Counter, defaultdict
from zipfile import ZipFile

from shapely.geometry import LineString, Point, Polygon
from shapely.geometry import shape as geometry
from shapely.strtree import STRtree

from .context import digest
from .inventory_transit import route_mode, rows
from .geo import NorthFrame

DEFAULTS = dict(
    match_m=6.0,
    share=0.8,
    sample_m=4.0,
    align_cos=0.866,
    cover_m=8.0,
    cover_cos=0.7,
    loose_m=25.0,
    loose_cos=0.5,
    edge_margin_m=30.0,
    min_share=0.99,
    max_gap_m=15.0,
    junction_gap_m=40.0,
    junction_reach_m=25.0,
    spacing_m=35.0,
    min_way_m=10.0,
    lamp_reach_m=3.0,
    lamp_along_m=6.0,
    lamp_min_height_m=6.5,
    wall_reach_m=12.0,
    snap_along_m=15.0,
    merge_ratio=0.7,
    merge_lateral_m=4.0,
    junction_piece_m=25.0,
    junction_piece_reach_m=20.0,
    support_min_height_m=6.0,
    dual_gap_m=20.0,
    max_skew_deg=20.0,
    max_span_m=30.0,
    beside_column_m=1.5,
    span_min_gap_m=15.0,
    span_max_gap_m=40.0,
    open_corner_reach_m=3.0,
    deck_column_off_centre_m=2.0,
    kerb_clearance_m=0.5,
    wire_height_m=5.6,
    pole_height_m=8.0,
    wall_anchor_height_m=6.5,
    gate="report",
)
CARRIER_HIGHWAYS = {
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
    "busway",
    "bus_guideway",
    "road",
    "service",
}
COLUMN_STYLES = {"pendant", "bowl", "twin-lantern", "support", "globe-cluster", "column"}


def feed_shapes(path):
    """Trolleybus shapes of a GTFS archive: {shape_id: (route short names, [(lon, lat), ...])}."""
    with ZipFile(path) as z:
        modes = {r["route_id"]: (r["route_short_name"], route_mode(r)) for r in rows(z, "routes")}
        used = defaultdict(set)
        for t in rows(z, "trips"):
            name, mode = modes.get(t["route_id"], (None, None))
            if mode == "trolleybus" and t.get("shape_id"):
                used[t["shape_id"]].add(name)
        points = defaultdict(list)
        for r in rows(z, "shapes"):
            if r["shape_id"] in used:
                points[r["shape_id"]].append(
                    (int(r["shape_pt_sequence"]), float(r["shape_pt_lon"]), float(r["shape_pt_lat"]))
                )
    return {
        key: (sorted(used[key]), [(x, y) for _, x, y in sorted(pts)])
        for key, pts in points.items()
        if len(pts) > 1
    }


def _carrier(p):
    if p.get("kind") not in ("road", "bridge") or p.get("tunnel") or p.get("indoor"):
        return False
    if p.get("highway") not in CARRIER_HIGHWAYS:
        return False
    return not (p.get("highway") == "service" and p.get("service") not in (None, "bus"))


def tagged_directions(p):
    tag = p.get("trolleyWireTag")
    if tag in ("forward", "backward"):
        return [tag]
    if tag == "yes" or (tag is None and p.get("trolleyWire")):
        motor = p.get("motorDirections") or [True, True]
        return [d for d, on in zip(("forward", "backward"), motor) if on] or ["forward", "backward"]
    return []


class Segments:
    """Shape segments with unit directions, for direction-aware proximity queries."""

    def __init__(self, lines):
        self.parts, geoms = [], []
        for key, coords in lines:
            for a, b in zip(coords, coords[1:]):
                length = math.hypot(b[0] - a[0], b[1] - a[1])
                if length > 1e-6:
                    self.parts.append((key, ((b[0] - a[0]) / length, (b[1] - a[1]) / length)))
                    geoms.append(LineString([a, b]))
        self.geoms = geoms
        self.tree = STRtree(geoms) if geoms else None

    def near(self, xy, distance):
        if not self.tree:
            return []
        pt = Point(xy)
        return [
            (self.parts[int(i)], self.geoms[int(i)].distance(pt))
            for i in self.tree.query(pt, predicate="dwithin", distance=distance)
        ]


def _samples(line, step):
    n = max(2, int(line.length // step) + 1)
    for k in range(n):
        d = line.length * (k + 0.5) / n
        a = line.interpolate(max(0.0, d - 0.5))
        b = line.interpolate(min(line.length, d + 0.5))
        norm = math.hypot(b.x - a.x, b.y - a.y) or 1.0
        p = line.interpolate(d)
        yield (p.x, p.y), ((b.x - a.x) / norm, (b.y - a.y) / norm)


def derive_wires(features, shapes, frame, rules, source):
    """Marks wired ways. Returns a Counter of ways and metres by evidence."""
    segments = Segments([(key, [frame.to(c) for c in coords]) for key, (_, coords) in shapes.items()])
    out = Counter()
    for f in features:
        p = f["properties"]
        if f.get("context") or f["geometry"]["type"] != "LineString" or not _carrier(p):
            continue
        line = LineString([frame.to(c) for c in f["geometry"]["coordinates"]])
        if line.length == 0:
            continue
        hits, total = Counter(), 0
        for xy, (tx, ty) in _samples(line, rules["sample_m"]):
            total += 1
            served = set()
            for (_, (ux, uy)), _ in segments.near(xy, rules["match_m"]):
                dot = ux * tx + uy * ty
                if dot >= rules["align_cos"]:
                    served.add("forward")
                elif dot <= -rules["align_cos"]:
                    served.add("backward")
            hits.update(served)
        derived = [d for d in ("forward", "backward") if total and hits[d] / total >= rules["share"]]
        observed = tagged_directions(p)
        if not derived and not observed:
            continue
        directions = [d for d in ("forward", "backward") if d in derived or d in observed]
        evidence = "Observed" if observed else "Derived"
        p.update(trolleyWire=True, trolleyWireDirections=directions, trolleyWireEvidence=evidence)
        if derived:
            p["trolleyWireSource"] = source
        if observed and derived and set(observed) != set(derived):
            p["trolleyWireDirectionNote"] = f"tag {'/'.join(observed)}, feed {'/'.join(derived)}"
        key = evidence if not (observed and derived) else "Observed and Derived"
        out[f"ways {key}"] += 1
        out[f"metres {key}"] += round(line.length)
    return out


def continuity(features, shapes, frame, bbox, rules):
    """Per route: share of the shape inside the area that runs under a wired way of its direction, and the gaps."""
    wired = []
    nodes = Counter()  # node degree over the carrier network: an end counts once, a passing vertex twice
    for f in features:
        p = f["properties"]
        if f["geometry"]["type"] != "LineString":
            continue
        coords = [frame.to(c) for c in f["geometry"]["coordinates"]]
        if _carrier(p):
            for i, c in enumerate(coords):
                nodes[(round(c[0], 1), round(c[1], 1))] += 1 if i in (0, len(coords) - 1) else 2
        if p.get("trolleyWire"):
            for d in p.get("trolleyWireDirections") or tagged_directions(p):
                wired.append((d, coords if d == "forward" else coords[::-1]))
    segments = Segments(wired)
    junctions = [Point(xy) for xy, n in nodes.items() if n >= 3]
    junction_tree = STRtree(junctions) if junctions else None
    x0, y0 = frame.to(bbox[:2])
    x1, y1 = frame.to(bbox[2:])
    m = rules["edge_margin_m"]
    inner = (x0 + m, y0 + m, x1 - m, y1 - m)
    routes = []
    for key, (names, coords) in sorted(shapes.items()):
        line = LineString([frame.to(c) for c in coords])
        covered, run, gaps = 0, [], []
        inside_total = 0
        for xy, (tx, ty) in _samples(line, 5.0):
            if not (inner[0] <= xy[0] <= inner[2] and inner[1] <= xy[1] <= inner[3]):
                if run:
                    gaps.append(run)
                    run = []
                continue
            inside_total += 1
            near = segments.near(xy, max(rules["cover_m"], rules["loose_m"]))
            ok = any(
                dist <= rules["cover_m"] and ux * tx + uy * ty >= rules["cover_cos"]
                for (_, (ux, uy)), dist in near
            )
            if ok:
                covered += 1
                if run:
                    gaps.append(run)
                    run = []
            else:
                # Loose: wires of the shape's direction within loose_m (a feed shape that cuts a bend with a chord).
                run.append(
                    (
                        xy,
                        any(
                            dist <= rules["loose_m"] and ux * tx + uy * ty >= rules["loose_cos"]
                            for (_, (ux, uy)), dist in near
                        ),
                    )
                )
        if run:
            gaps.append(run)
        if not inside_total:
            continue
        reported, tolerated, off_street = [], 0, 0
        for g in gaps:
            length = 5.0 * len(g)
            mid = g[len(g) // 2][0]
            at_junction = (
                junction_tree is not None
                and len(
                    junction_tree.query(Point(mid), predicate="dwithin", distance=rules["junction_reach_m"])
                )
                > 0
            )
            if length <= rules["max_gap_m"] or (at_junction and length <= rules["junction_gap_m"]):
                tolerated += len(g)
            elif all(loose for _, loose in g):
                tolerated += len(g)
                off_street += 1
            else:
                reported.append(dict(length_m=round(length), at=frame.back(mid)))
        share = covered / inside_total
        # The pass share counts tolerated gaps (short ones, and junction crossings) as continuous.
        passed = (covered + tolerated) / inside_total >= rules["min_share"] and not reported
        routes.append(
            dict(
                shape=key,
                routes=names,
                inside_m=round(5.0 * inside_total),
                wired_share=round(share, 4),
                gaps=reported,
                shape_off_street=off_street,
                passed=passed,
            )
        )
    return routes


def _columns(lamps, features, frame, rules):
    """What a span can hang on besides a new pole: lamp columns (pendant, bowl, twin lantern, support or globe cluster;
    tall enough; not at a building) and signal supports of a surveyed height class of `support_min_height_m` or more.
    In central the city the lighting columns are largely the contact-network poles themselves."""
    columns = []
    for lamp in lamps:
        p = lamp["properties"]
        if (
            p.get("style") not in COLUMN_STYLES
            or p.get("buildingConflict")
            or (p.get("height") or 0) < rules["lamp_min_height_m"]
        ):
            continue
        columns.append(
            (frame.to(lamp["geometry"]["coordinates"]), lamp["id"], "lamp column", p.get("height"))
        )
    for f in features:
        p = f["properties"]
        if (
            p.get("kind") == "signalSupport"
            and f["geometry"]["type"] == "Point"
            and p.get("heightEvidence") == "Observed height class"
            and (p.get("height_m") or 0) >= rules["support_min_height_m"]
        ):
            columns.append(
                (frame.to(f["geometry"]["coordinates"]), f["id"], "signal support", p.get("height_m"))
            )
    return columns


def _runs(wired, frame, min_dot=0.85):
    """Wired ways joined into runs where one continues another through a node no other wired way touches, each
    piece oriented along the run: [(feature, LineString in frame metres), ...]."""
    lines = {f["id"]: LineString([frame.to(c) for c in f["geometry"]["coordinates"]]) for f in wired}
    ends = defaultdict(list)
    for f in wired:
        coords = lines[f["id"]].coords
        for which, xy in (("start", coords[0]), ("end", coords[-1])):
            ends[(round(xy[0], 1), round(xy[1], 1))].append((f, which))

    def direction(line, at_end):
        (x0, y0), (x1, y1) = (
            (line.coords[-2], line.coords[-1]) if at_end else (line.coords[0], line.coords[1])
        )
        n = math.hypot(x1 - x0, y1 - y0) or 1.0
        return ((x1 - x0) / n, (y1 - y0) / n)

    def following(line, used):
        key = (round(line.coords[-1][0], 1), round(line.coords[-1][1], 1))
        others = [(f, which) for f, which in ends[key] if f["id"] not in used]
        if len(ends[key]) != 2 or len(others) != 1:
            return None
        f, which = others[0]
        nxt = lines[f["id"]] if which == "start" else LineString(list(lines[f["id"]].coords)[::-1])
        a, b = direction(line, True), direction(nxt, False)
        return (f, nxt) if a[0] * b[0] + a[1] * b[1] >= min_dot else None

    used, runs = set(), []
    for f in wired:
        if f["id"] in used:
            continue
        used.add(f["id"])
        run = [(f, lines[f["id"]])]
        while (step := following(run[-1][1], used)) is not None:
            used.add(step[0]["id"])
            run.append(step)
        # Walk backwards from the first piece as well.
        back = LineString(list(lines[f["id"]].coords)[::-1])
        head = []
        while (step := following(back if not head else head[-1][1], used)) is not None:
            used.add(step[0]["id"])
            head.append(step)
        run = [(g, LineString(list(line.coords)[::-1])) for g, line in reversed(head)] + run
        runs.append(run)
    return runs


def place_spans(features, lamps, buildings, frame, rules):
    """Adds `wireSpan` lines and `wirePole` points along wired ways. Returns the anchor report."""
    columns = _columns(lamps, features, frame, rules)
    column_tree = STRtree([Point(c[0]) for c in columns]) if columns else None
    suspended = [
        (frame.to(l["geometry"]["coordinates"]), l["id"])
        for l in lamps
        if (l["properties"].get("style") or "") != "wall"
    ]
    suspended_tree = STRtree([Point(xy) for xy, _ in suspended]) if suspended else None
    outlines = []
    for b in buildings:
        g = geometry(b["geometry"])
        if g.is_empty:
            continue
        polygons = getattr(g, "geoms", [g])
        for poly in polygons:
            outlines.append(
                type(poly)(
                    [frame.to(c) for c in poly.exterior.coords],
                    [[frame.to(c) for c in ring.coords] for ring in poly.interiors],
                )
            )
    building_tree = STRtree(outlines) if outlines else None
    crossings = [
        LineString([frame.to(c) for c in f["geometry"]["coordinates"]]).buffer(
            (f["properties"].get("width") or 3) / 2
        )
        for f in features
        if f["geometry"]["type"] == "LineString" and f["properties"].get("footway") == "crossing"
    ]
    crossing_tree = STRtree(crossings) if crossings else None
    # Turn sectors paved for buses (transit_sweep.py): no pole there; a lamp column inside one is reported.
    sweeps = [
        Polygon([frame.to(c) for c in f["geometry"]["coordinates"][0]])
        for f in features
        if f["properties"].get("kind") == "transitSweep" and f["geometry"]["type"] == "Polygon"
    ]
    sweep_tree = STRtree(sweeps) if sweeps else None
    report = Counter()
    made = []

    def facade(start, direction):
        ray = LineString(
            [
                start,
                (
                    start[0] + direction[0] * rules["wall_reach_m"],
                    start[1] + direction[1] * rules["wall_reach_m"],
                ),
            ]
        )
        best = None
        if building_tree is not None:
            for i in building_tree.query(ray, predicate="intersects"):
                hit = ray.intersection(outlines[int(i)].exterior)
                for pt in getattr(hit, "geoms", [hit]):
                    if pt.is_empty or pt.geom_type != "Point":
                        continue
                    d = math.hypot(pt.x - start[0], pt.y - start[1])
                    if best is None or d < best[0]:
                        best = (d, (pt.x, pt.y), outlines[int(i)])
        return best

    def on_deck(props):
        return props.get("kind") == "bridge" or props.get("bridge") or props.get("deck_outline_id")

    def side_reach(kerb, normal):
        """Reach beyond the kerb for a column: open_corner_reach_m where no facade stands within rosette range on
        that side (an open corner, a lawn), else lamp_reach_m, so path lights by houses never carry a span."""
        return rules["lamp_reach_m"] if facade(kerb, normal) else rules["open_corner_reach_m"]

    def inside_building(xy):
        return building_tree is not None and len(building_tree.query(Point(xy), predicate="within")) > 0

    def on_crossing(xy):
        return (
            crossing_tree is not None
            and len(crossing_tree.query(Point(xy), predicate="dwithin", distance=0.5)) > 0
        )

    def in_sweep(xy):
        return sweep_tree is not None and len(sweep_tree.query(Point(xy), predicate="within")) > 0

    # Junction nodes (degree 3 or more over the carriageways): short pieces there get no span of their own.
    degree = Counter()
    for f in features:
        q = f["properties"]
        if f["geometry"]["type"] == "LineString" and q.get("kind") in ("road", "bridge") and q.get("width"):
            coords = [frame.to(c) for c in f["geometry"]["coordinates"]]
            for i, c in enumerate(coords):
                degree[(round(c[0], 1), round(c[1], 1))] += 1 if i in (0, len(coords) - 1) else 2
    junctions = [Point(xy) for xy, n in degree.items() if n >= 3]
    junction_tree = STRtree(junctions) if junctions else None
    placed = []  # span centres and directions, so a continuation of the same line keeps one rhythm
    stats = defaultdict(list)

    def near_column(kerb, normal, tangent, along_limit, reach=None, inside=0.5):
        best = None
        reach = rules["lamp_reach_m"] if reach is None else reach
        if column_tree is None:
            return None
        for i in column_tree.query(Point(kerb), predicate="dwithin", distance=along_limit + reach):
            xy, ref, kind, height = columns[int(i)]
            across = (xy[0] - kerb[0]) * normal[0] + (xy[1] - kerb[1]) * normal[1]
            along = (xy[0] - kerb[0]) * tangent[0] + (xy[1] - kerb[1]) * tangent[1]
            if -inside <= across <= reach and abs(along) <= along_limit:
                if best is None or abs(along) < abs(best[0]):
                    best = (along, xy, ref, kind, height)
        return best

    def frame_at(line, d):
        a, b = line.interpolate(max(0.0, d - 0.5)), line.interpolate(min(line.length, d + 0.5))
        norm = math.hypot(b.x - a.x, b.y - a.y) or 1.0
        return line.interpolate(d), ((b.x - a.x) / norm, (b.y - a.y) / norm)

    def merged(c, t, run_index):
        """A span of another run already crosses this point of the street: a continuation of the same line, or the
        other carriageway of a dual carriageway that an earlier span spans as well."""
        for x, y, ux, uy, low, high, owner in placed:
            if owner == run_index or abs(t[0] * ux + t[1] * uy) < 0.9:
                continue
            along = abs((c.x - x) * ux + (c.y - y) * uy)
            lateral = (c.x - x) * -uy + (c.y - y) * ux
            if (
                along < rules["spacing_m"] * rules["merge_ratio"]
                and low - rules["merge_lateral_m"] <= lateral <= high + rules["merge_lateral_m"]
            ):
                return True
        return False

    wired_lines = [
        (f, LineString([frame.to(c) for c in f["geometry"]["coordinates"]]))
        for f in features
        if not f.get("context")
        and f["properties"].get("trolleyWire")
        and f["geometry"]["type"] == "LineString"
    ]
    wired_tree = STRtree([line for _, line in wired_lines]) if wired_lines else None

    def beyond(c, normal, tangent, own, half):
        """A parallel wired carriageway on this side within dual_gap_m: the span reaches its far kerb instead.
        Returns the reach from the centre line, or None."""
        if wired_tree is None:
            return None
        ray = LineString(
            [
                (c.x + normal[0] * (half + 0.5), c.y + normal[1] * (half + 0.5)),
                (c.x + normal[0] * rules["dual_gap_m"], c.y + normal[1] * rules["dual_gap_m"]),
            ]
        )
        best = None
        for i in wired_tree.query(ray, predicate="intersects"):
            f, line = wired_lines[int(i)]
            if f["id"] in own:
                continue
            hit = ray.intersection(line)
            for pt in getattr(hit, "geoms", [hit]):
                if pt.is_empty or pt.geom_type != "Point":
                    continue
                d0 = line.project(pt)
                a, b = line.interpolate(max(0.0, d0 - 1)), line.interpolate(min(line.length, d0 + 1))
                n = math.hypot(b.x - a.x, b.y - a.y) or 1.0
                if abs((b.x - a.x) / n * tangent[0] + (b.y - a.y) / n * tangent[1]) < 0.9:
                    continue
                reach = math.hypot(pt.x - c.x, pt.y - c.y) + (f["properties"].get("width") or 7.0) / 2
                if best is None or reach < best:
                    best = reach
        return best

    wired = [
        f
        for f in features
        if not f.get("context")
        and f["properties"].get("trolleyWire")
        and f["geometry"]["type"] == "LineString"
    ]
    wired.sort(key=lambda f: (-LineString(f["geometry"]["coordinates"]).length, f["id"]))
    runs = _runs(wired, frame)
    for run_index, run in enumerate(runs):
        pieces = [(f, line) for f, line in run if line.length > 0]
        total = sum(line.length for _, line in pieces)
        if total < rules["min_way_m"]:
            continue
        if (
            total < rules["junction_piece_m"]
            and junction_tree is not None
            and any(
                len(
                    junction_tree.query(
                        Point(pt), predicate="dwithin", distance=rules["junction_piece_reach_m"]
                    )
                )
                for pt in (pieces[0][1].coords[0], pieces[-1][1].coords[-1])
            )
        ):
            report["junction pieces without a span of their own"] += 1
            continue
        line = LineString(
            [c for i, (_, piece) in enumerate(pieces) for c in (piece.coords if i == 0 else piece.coords[1:])]
        )
        bounds, acc = [], 0.0
        for f, piece in pieces:
            bounds.append((acc, acc + piece.length, f))
            acc += piece.length

        def piece_at(d):
            return next((f for a, b, f in bounds if a <= d <= b), bounds[-1][2])

        # Columns this run could hang on: their place along the run and whether they stand within reach beyond
        # the kerb on either side.
        options, hung = [], {}
        # A lamp of the inventory inside the carriageway hangs on a cross-span: an observed span position.
        if suspended_tree is not None:
            for i in suspended_tree.query(line.buffer(rules["dual_gap_m"]), predicate="intersects"):
                xy, ref = suspended[int(i)]
                dc = line.project(Point(xy))
                cc, _ = frame_at(line, dc)
                piece = piece_at(dc)["properties"]
                half_c = (piece.get("width") or 7.0) / 2
                # Not on a deck: there the modelled width includes the pavements and the deck's own columns.
                if not on_deck(piece) and math.hypot(xy[0] - cc.x, xy[1] - cc.y) < half_c - 0.5:
                    hung[dc] = ref
        if column_tree is not None:
            for i in column_tree.query(line.buffer(rules["dual_gap_m"]), predicate="intersects"):
                xy, ref, kind, height = columns[int(i)]
                dc = line.project(Point(xy))
                cc, (ux, uy) = frame_at(line, dc)
                lateral = (xy[0] - cc.x) * -uy + (xy[1] - cc.y) * ux
                piece = piece_at(dc)["properties"]
                half_c = (piece.get("width") or 7.0) / 2
                normal = (-uy, ux) if lateral > 0 else (uy, -ux)
                # On a deck the modelled width is the whole deck: a column on the deck, off the centre lanes, counts.
                inner = rules["deck_column_off_centre_m"] if on_deck(piece) else half_c - 0.5
                if (
                    inner
                    <= abs(lateral)
                    <= half_c + side_reach((cc.x + normal[0] * half_c, cc.y + normal[1] * half_c), normal)
                ):
                    options.append(dc)
        options.sort()
        # Spans one after another: each at spacing_m from the last, moved to a column within snap_along_m when one
        # stands there, the gap kept between span_min_gap_m and span_max_gap_m.
        positions, last = [], None
        while True:
            if last is None:
                ideal = min(rules["spacing_m"] / 2, line.length / 2)
                low, high = 0.0, min(line.length, ideal + rules["snap_along_m"])
            else:
                if line.length - last <= rules["spacing_m"] / 2:
                    break
                ideal = min(last + rules["spacing_m"], line.length)
                low = max(last + rules["span_min_gap_m"], ideal - rules["snap_along_m"])
                high = min(last + rules["span_max_gap_m"], ideal + rules["snap_along_m"], line.length)
                if low > high:
                    break
            observed = [dc for dc in hung if low <= dc <= high]
            near = [dc for dc in options if low <= dc <= high]
            if observed:
                d = min(observed, key=lambda dc: abs(dc - ideal))
                report["spans through a suspended lamp"] += 1
            elif near:
                d = min(near, key=lambda dc: abs(dc - ideal))
                if abs(d - ideal) > 0.01:
                    report["spans moved to a column"] += 1
            else:
                d = min(max(ideal, low), high)
            positions.append((d, hung.get(d) if observed else None))
            last = d
        for k, (d, lamp_ref) in enumerate(positions):
            f = piece_at(d)
            p = f["properties"]
            half = (p.get("width") or 7.0) / 2
            c, (tx, ty) = frame_at(line, d)
            deck = p.get("kind") == "bridge" or p.get("bridge") or p.get("deck_outline_id")
            if merged(c, (tx, ty), run_index):
                report["spans merged with a neighbouring span"] += 1
                continue
            sides = {"left": (-ty, tx), "right": (ty, -tx)}
            own = {g["id"] for g, _ in run}
            reach = {}
            for s, normal in sides.items():
                far = beyond(c, normal, (tx, ty), own, half)
                reach[s] = far if far is not None else half
            if reach["left"] + reach["right"] > rules["max_span_m"] and any(
                r != half for r in reach.values()
            ):
                # Too long without a middle support: each carriageway keeps its own span.
                reach = {s: half for s in sides}
                report["dual carriageways over the span cap, spanned separately"] += 1
            if any(r != half for r in reach.values()):
                report["spans across a dual carriageway"] += 1
            placed.append((c.x, c.y, tx, ty, -reach["right"], reach["left"], run_index))
            kerbs = {s: (c.x + nx * reach[s], c.y + ny * reach[s]) for s, (nx, ny) in sides.items()}
            walls = {s: facade(kerbs[s], sides[s]) for s in sides}
            both_walls = all(walls.values())
            anchors = []
            # A column may sit off the perpendicular only as far as keeps the span within max_skew_deg.
            width = reach["left"] + reach["right"]
            along_limit = min(rules["lamp_along_m"], math.tan(math.radians(rules["max_skew_deg"])) * width)
            for s, (nx, ny) in sides.items():
                kerb = kerbs[s]
                reach_s = rules["lamp_reach_m"] if walls[s] else rules["open_corner_reach_m"]
                inside_s = max(0.5, reach[s] - rules["deck_column_off_centre_m"]) if deck else 0.5
                hit = near_column(kerb, (nx, ny), (tx, ty), along_limit, reach_s, inside_s)
                if (
                    hit
                    and deck
                    and math.hypot(hit[1][0] - kerb[0], hit[1][1] - kerb[1]) > 0
                    and ((hit[1][0] - kerb[0]) * nx + (hit[1][1] - kerb[1]) * ny) < -0.5
                ):
                    report["deck span ends on a deck column"] += 1
                if hit:
                    anchors.append(
                        dict(
                            side=s,
                            type=hit[3],
                            xy=hit[1],
                            ref=hit[2],
                            evidence="Observed position",
                            **({"height_m": hit[4]} if hit[4] else {}),
                        )
                    )
                    if in_sweep(hit[1]):
                        report[f"{hit[3]}s inside a turn sector"] += 1
                elif both_walls:
                    anchors.append(
                        dict(
                            side=s,
                            type="facade rosette",
                            xy=walls[s][1],
                            evidence="Estimated",
                            height_m=rules["wall_anchor_height_m"],
                        )
                    )
                elif deck:
                    anchors.append(
                        dict(side=s, type="unresolved", xy=kerb, reason="deck without a lamp column")
                    )
                else:
                    pole = (
                        kerb[0] + nx * rules["kerb_clearance_m"],
                        kerb[1] + ny * rules["kerb_clearance_m"],
                    )
                    if in_sweep(pole):
                        report["poles kept off a turn sector"] += 1
                    for shift in (0, 1, -1, 2, -2, 3, -3):
                        moved = (pole[0] + tx * shift, pole[1] + ty * shift)
                        if not on_crossing(moved) and not inside_building(moved) and not in_sweep(moved):
                            pole = moved
                            break
                    else:
                        anchors.append(
                            dict(
                                side=s,
                                type="unresolved",
                                xy=pole,
                                reason="crossing, turn sector or building at the kerb",
                            )
                        )
                        continue
                    beside = near_column(
                        pole, (nx, ny), (tx, ty), rules["beside_column_m"], rules["beside_column_m"]
                    )
                    if beside and math.dist(beside[1], pole) <= rules["beside_column_m"]:
                        # The column standing there carries the span: one object, no second pole beside it.
                        anchors.append(
                            dict(
                                side=s,
                                type=beside[3],
                                xy=beside[1],
                                ref=beside[2],
                                evidence="Observed position",
                                pole_xy=pole,
                                **({"height_m": beside[4]} if beside[4] else {}),
                            )
                        )
                        continue
                    anchors.append(
                        dict(
                            side=s,
                            type="freestanding pole",
                            xy=pole,
                            evidence="Estimated",
                            height_m=rules["pole_height_m"],
                        )
                    )
            span_id = f"{f['id']}-span-{k}"
            # A wire through a building ends at the facade it meets, as a rosette (no wire through a footprint).
            if len(anchors) == 2 and building_tree is not None:
                for anchor in anchors:
                    reach_line = LineString([(c.x, c.y), anchor["xy"]])
                    meets = []
                    for i in building_tree.query(reach_line, predicate="intersects"):
                        hit = reach_line.intersection(outlines[int(i)].exterior)
                        meets.extend(pt for pt in getattr(hit, "geoms", [hit]) if pt.geom_type == "Point")
                    meets = [
                        pt for pt in meets if pt.distance(Point(anchor["xy"])) > 0.3
                    ]  # not the anchor's own wall
                    if meets:
                        first = min(meets, key=lambda pt: pt.distance(Point(c.x, c.y)))
                        side = anchor["side"]
                        anchor.clear()
                        anchor.update(
                            side=side,
                            type="facade rosette",
                            xy=(first.x, first.y),
                            evidence="Estimated",
                            height_m=rules["wall_anchor_height_m"],
                        )
                        report["span ends moved to a facade they crossed"] += 1
            # A span longer than max_span_m (a column far behind an open corner) takes a pole at the kerb instead.
            if len(anchors) == 2 and math.dist(anchors[0]["xy"], anchors[1]["xy"]) > rules["max_span_m"]:
                for anchor in sorted(anchors, key=lambda a: -math.dist(a["xy"], (c.x, c.y))):
                    if anchor["type"] in ("lamp column", "signal support"):
                        nx, ny = sides[anchor["side"]]
                        pole = (
                            kerbs[anchor["side"]][0] + nx * rules["kerb_clearance_m"],
                            kerbs[anchor["side"]][1] + ny * rules["kerb_clearance_m"],
                        )
                        anchor.clear()
                        anchor.update(
                            side=[k2 for k2, v in sides.items() if v == (nx, ny)][0],
                            type="freestanding pole",
                            xy=pole,
                            evidence="Estimated",
                            height_m=rules["pole_height_m"],
                        )
                        report["far columns left for a pole under the span cap"] += 1
                        if math.dist(anchors[0]["xy"], anchors[1]["xy"]) <= rules["max_span_m"]:
                            break
            # A column taken beside a pole must not skew the span past the cap: then the pole stays.
            if len(anchors) == 2:
                (x0, y0), (x1, y1) = anchors[0]["xy"], anchors[1]["xy"]
                length = math.hypot(x1 - x0, y1 - y0) or 1.0
                if (
                    math.degrees(math.acos(min(1.0, abs((x1 - x0) * -ty + (y1 - y0) * tx) / length)))
                    > rules["max_skew_deg"]
                ):
                    for anchor in anchors:
                        if "pole_xy" in anchor:
                            anchor.update(
                                type="freestanding pole",
                                xy=anchor["pole_xy"],
                                evidence="Estimated",
                                height_m=rules["pole_height_m"],
                            )
                            anchor.pop("ref", None)
            for anchor in anchors:
                if anchor.pop("pole_xy", None) is not None:
                    report["poles replaced by the column beside them"] += 1
            ends = [a["xy"] for a in anchors]
            # Checks: a span wire through a building, and a rosette away from its wall.
            crossing_building = 0.0
            if len(ends) == 2 and building_tree is not None:
                wire = LineString(ends)
                crossing_building = sum(
                    wire.intersection(outlines[int(i)]).length
                    for i in building_tree.query(wire, predicate="intersects")
                )
                if crossing_building > 0.5:
                    report["spans crossing a building footprint"] += 1
                    stats["through building"].append(crossing_building)
            for anchor in anchors:
                if anchor["type"] == "facade rosette" and building_tree is not None:
                    pt = Point(anchor["xy"])
                    stats["rosette"].append(
                        min(
                            outlines[int(i)].exterior.distance(pt)
                            for i in building_tree.query(pt.buffer(5), predicate="intersects")
                        )
                        if len(building_tree.query(pt.buffer(5), predicate="intersects"))
                        else 5.0
                    )
            skew = None
            if len(ends) == 2:
                vx, vy = ends[1][0] - ends[0][0], ends[1][1] - ends[0][1]
                length = math.hypot(vx, vy) or 1.0
                skew = math.degrees(math.acos(min(1.0, abs(vx * -ty + vy * tx) / length)))
                stats["skew"].append(skew)
                stats["length"].append(length)
            for anchor in anchors:
                report[
                    anchor["type"] if anchor["type"] != "unresolved" else f"unresolved: {anchor['reason']}"
                ] += 1
                if anchor["type"] == "freestanding pole":
                    made.append(
                        dict(
                            type="Feature",
                            id=f"{span_id}-pole-{anchor['side']}",
                            geometry=dict(type="Point", coordinates=frame.back(anchor["xy"])),
                            properties=dict(
                                kind="wirePole",
                                span=span_id,
                                height_m=anchor["height_m"],
                                evidence="Estimated",
                                appearance="Synthetic",
                                position="Estimated at the kerb of a wired way",
                            ),
                        )
                    )
            made.append(
                dict(
                    type="Feature",
                    id=span_id,
                    geometry=dict(type="LineString", coordinates=[frame.back(a["xy"]) for a in anchors]),
                    properties=dict(
                        kind="wireSpan",
                        way=f["id"],
                        wireHeight_m=rules["wire_height_m"],
                        evidence="Estimated",
                        appearance="Synthetic",
                        **({"skew_deg": round(skew, 1)} if skew is not None else {}),
                        **(
                            {
                                "suspendedLamp": lamp_ref,
                                "position": "Observed: a lamp of the inventory hangs on this cross-span",
                            }
                            if lamp_ref
                            else {"position": "Estimated"}
                        ),
                        anchors=[{k: v for k, v in a.items() if k != "xy"} for a in anchors],
                    ),
                )
            )
            report["spans"] += 1
    features.extend(made)
    # Spacing along each run: every span centre that covers the run (its own or a dual-carriageway span).
    gaps = []
    for run in runs:
        line = LineString(
            [c for i, (_, piece) in enumerate(run) for c in (piece.coords if i == 0 else piece.coords[1:])]
        )
        if line.length < rules["junction_piece_m"]:
            continue
        at = sorted(
            line.project(Point(x, y))
            for x, y, ux, uy, low, high, _ in placed
            if line.distance(Point(x, y)) <= max(-low, high) + rules["merge_lateral_m"]
        )
        gaps.extend(b - a for a, b in zip(at, at[1:]))

    def median(values):
        values = sorted(values)
        return round(values[len(values) // 2], 1) if values else None

    figures = {
        "skew median deg": median(stats["skew"]),
        "skew max deg": round(max(stats["skew"]), 1) if stats["skew"] else None,
        "span length median m": median(stats["length"]),
        "span length max m": round(max(stats["length"]), 1) if stats["length"] else None,
        "spacing median m": median(gaps),
        "spacing max gap m": round(max(gaps), 1) if gaps else None,
        "span through a building, max m": round(max(stats["through building"]), 1)
        if stats["through building"]
        else None,
        "rosette to wall, max m": round(max(stats["rosette"]), 2) if stats["rosette"] else None,
    }
    for key, value in figures.items():
        if value is not None:
            report[key] = value
    return report


def build_wires(features, shapes, bbox, rules=None, source=None):
    """Derives wired ways and checks continuity (before terrain crossings read the wire clearance)."""
    rules = DEFAULTS | (rules or {})
    frame = NorthFrame((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2)
    pad = 0.001  # about 70-110 m: shapes that run along the area's edge still match its ways
    shapes = {
        key: value
        for key, value in shapes.items()
        if any(
            bbox[0] - pad <= x <= bbox[2] + pad and bbox[1] - pad <= y <= bbox[3] + pad for x, y in value[1]
        )
    }
    ways = derive_wires(features, shapes, frame, rules, source)
    routes = continuity(features, shapes, frame, bbox, rules)
    failing = [r for r in routes if not r["passed"]]
    record = dict(
        ways=dict(sorted(ways.items())),
        gate=rules["gate"],
        routes_checked=len(routes),
        routes_failing=len(failing),
        routes=routes,
    )
    if failing and rules["gate"] == "fail":
        worst = ", ".join(
            f"{'/'.join(r['routes'])} ({r['shape']}): {r['wired_share']:.1%}, {len(r['gaps'])} gaps"
            for r in failing[:5]
        )
        raise ValueError(f"Trolleybus wire continuity gate failed for {len(failing)} route shapes: {worst}")
    return record


def build_spans(features, lamps, buildings, bbox, rules=None):
    """Spans and their anchors along the wired ways (after lighting has placed and reviewed the lamp columns)."""
    rules = DEFAULTS | (rules or {})
    frame = NorthFrame((bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2)
    return dict(sorted(place_spans(features, lamps, buildings, frame, rules).items()))


def with_matched(shapes, matched):
    """Feed shapes with the map-matched geometry where transit-match has it."""
    return {
        key: (names, [tuple(c[:2]) for c in matched[key]["geometry"]] if key in matched else coords)
        for key, (names, coords) in shapes.items()
    }


def area_wires(context, features, args=None):
    """The area pipeline's entry: reads the timetable feed named by the transit inventory."""
    import json

    inventory = json.loads(context.reference(context.config["live_transit_inventory"]).read_text())
    feed = inventory["sources"]["gtfs"]
    path = context.fetch(feed["key"], feed["url"])
    sha = digest(path)
    rules = context.config.get("trolley_wires") or {}
    shapes, matched = feed_shapes(path), None
    from .transit_match import area_matched

    matched = area_matched(context, args, rules)
    if matched is not None:
        # Shapes map-matched by `./city municipal transit-match` (docs/MUNICIPAL.md) for the same feed.
        if matched["feed"]["sha256"] != sha:
            raise ValueError(
                "The matched shapes were made from another edition of the feed; run transit-match again."
            )
        shapes = with_matched(shapes, matched["shapes"])
    record = build_wires(features, shapes, context.bbox, rules, source=f"{feed['url']} sha256:{sha[:12]}")
    record["feed"] = dict(url=feed["url"], sha256=sha, shapes="matched" if matched else "feed")
    return record, dict(
        name="Timetable feed (trolleybus shapes for derived wires)", url=feed["url"], license=feed["terms"]
    )
