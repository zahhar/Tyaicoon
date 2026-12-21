# SPDX-License-Identifier: GPL-3.0-or-later
"""Fit road and pedestrian decks, edge profiles, railings and pavement to mapped outlines."""

from math import atan2, cos, hypot, pi, sin

from shapely import constrained_delaunay_triangles
from shapely.geometry import LineString, Point, Polygon, box
from shapely.geometry.polygon import orient
from shapely.ops import split

from .model_towers import vertex

DECK = "#66676c"
FASCIA = "#f3f5f2"
UNDERSIDE = "#424b54"
RAILING = "#f4f4ed"
FINIAL = "#d1d6d5"
GLAZING = "#d7d0ac"


def _ribbon(model, line, y, width, color):
    vertices, faces = [], []
    for (x1, z1), (x2, z2) in zip(line, line[1:]):
        length = hypot(x2 - x1, z2 - z1)
        if length < 0.0001:
            continue
        dx, dz = (z2 - z1) * width / (2 * length), (x1 - x2) * width / (2 * length)
        first = len(vertices)
        vertices.extend(
            [
                [x1 + dx, y, z1 + dz],
                [x2 + dx, y, z2 + dz],
                [x2 - dx, y, z2 - dz],
                [x1 - dx, y, z1 - dz],
            ]
        )
        faces.extend([[first, first + 2, first + 1], [first, first + 3, first + 2]])
    if faces:
        model.mesh(vertices, faces, color)


def _deck_skin(model, outline, from_run, surface=DECK, fascia=FASCIA):
    west, south, east, north = outline.bounds
    # Frequent cross sections let the viewer follow the shared deck elevation profile.
    along = [from_run(s, 0) for s in (west, east)]
    steps = max(1, round(hypot(along[1][0] - along[0][0], along[1][1] - along[0][1]) / 4))
    cuts = [west + (east - west) * i / steps for i in range(steps + 1)]
    vertices, faces = [], []
    for start, end in zip(cuts, cuts[1:]):
        section = outline.intersection(box(start, south - 1, end, north + 1))
        for triangle in constrained_delaunay_triangles(section).geoms:
            points = [from_run(s, t) for s, t in list(orient(triangle, sign=-1).exterior.coords)[:3]]
            offset = len(vertices)
            vertices.extend([[x, 0, z] for x, z in points])
            faces.append([offset, offset + 1, offset + 2])
    model.mesh(vertices, faces, surface)
    model.mesh([[x, -1.32, z] for x, _, z in vertices], [face[::-1] for face in faces], UNDERSIDE)
    boundary = outline.exterior
    positions = {0, boundary.length}
    distance = 0
    run = list(boundary.coords)
    for (s1, t1), (s2, t2) in zip(run, run[1:]):
        distance += hypot(s2 - s1, t2 - t1)
        positions.add(distance)
    positions.update(range(0, int(boundary.length), 4))
    ring = [from_run(*boundary.interpolate(pos).coords[0]) for pos in sorted(positions)]
    # Orient the perimeter outward as seen from outside the deck.
    if not Polygon(ring).exterior.is_ccw:
        ring.reverse()
    for top, bottom, color in [(0, -0.62, fascia), (-0.62, -1.32, UNDERSIDE)]:
        vertices, faces = [], []
        for (x1, z1), (x2, z2) in zip(ring, ring[1:]):
            offset = len(vertices)
            vertices.extend(
                [
                    [x1, top, z1],
                    [x2, top, z2],
                    [x2, bottom, z2],
                    [x1, bottom, z1],
                ]
            )
            faces.extend([[offset, offset + 1, offset + 2], [offset, offset + 2, offset + 3]])
        model.mesh(vertices, faces, color)


def _handrails(model, rails, lateral):
    vertices, faces = [], []
    sides = 6
    for rail in rails:
        stations = rail[::4]
        if stations[-1] != rail[-1]:
            stations.append(rail[-1])
        for y, radius in [(0.96, 0.083), (0.76, 0.035), (0.14, 0.04)]:
            start = len(vertices)
            for x, z in stations:
                for side in range(sides):
                    angle = 2 * pi * side / sides
                    dx = radius * cos(angle)
                    vertices.append([x + dx * lateral[0], y + radius * sin(angle), z + dx * lateral[1]])
            for index in range(len(stations) - 1):
                for side in range(sides):
                    first = start + index * sides + side
                    after = start + index * sides + (side + 1) % sides
                    faces.extend([[first, first + sides, after], [after, first + sides, after + sides]])
    model.mesh(vertices, faces, RAILING)


def _railing(model, outline, from_run, lateral):
    west, south, east, north = outline.bounds
    divisions = max(1, round((east - west - 0.8) / 3.45))
    intervals = divisions * 12
    rails = [[], []]
    picket_vertices, picket_faces = [], []
    for i in range(intervals + 1):
        station = west + 0.4 + (east - west - 0.8) * i / intervals
        section = outline.intersection(LineString([(station, south - 1), (station, north + 1)]))
        low, high = section.bounds[1], section.bounds[3]
        for side, across in enumerate([low + 0.13, high - 0.13]):
            x, z = from_run(station, across)
            rails[side].append((x, z))
            if i % 12 == 0:
                model.cylinder([x, 0.53, z], 0.123, 0.151, 1.06, RAILING, sides=10)
                model.cylinder([x, 0.95, z], 0.133, 0.133, 0.16, FINIAL, sides=10)
                model.cylinder([x, 1.016, z], 0.137, 0.137, 0.055, GLAZING, sides=10)
                continue
            point_a = from_run(station - 0.036, across - 0.02)
            point_b = from_run(station + 0.036, across + 0.02)
            offset = len(picket_vertices)
            for a, b in [point_a, point_b]:
                picket_vertices.extend([[a, 0.14, b], [a, 0.76, b]])
            picket_faces.extend(
                [
                    [offset, offset + 2, offset + 1],
                    [offset + 2, offset + 3, offset + 1],
                ]
            )
    model.mesh(picket_vertices, picket_faces, RAILING)
    _handrails(model, rails, lateral)


def _pavilion_wall(model, footprint, low, high, color):
    vertices, faces = [], []
    points = list(orient(footprint).exterior.coords)
    for (x1, z1), (x2, z2) in zip(points, points[1:]):
        offset = len(vertices)
        vertices.extend([[x1, low, z1], [x2, low, z2], [x2, high, z2], [x1, high, z1]])
        faces.extend([[offset, offset + 2, offset + 1], [offset, offset + 3, offset + 2]])
    model.mesh(vertices, faces, color)


def _pavilion_top(model, footprint, height, color):
    vertices, faces = [], []
    for triangle in constrained_delaunay_triangles(footprint).geoms:
        start = len(vertices)
        vertices.extend([[x, height, z] for x, z in list(orient(triangle, sign=-1).exterior.coords)[:3]])
        faces.append([start, start + 1, start + 2])
    model.mesh(vertices, faces, color)


class RoadDeck:
    def __init__(self, model, frame):
        self.model = model
        (x0, z0), (x1, z1) = frame["line"][0], frame["line"][-1]
        self.origin = (x0, z0)
        self.length = hypot(x1 - x0, z1 - z0)
        self.ux, self.uz = (x1 - x0) / self.length, (z1 - z0) / self.length
        self.yaw = -atan2(self.uz, self.ux)
        self.half_road = frame["carriageway_width_m"] / 2
        self.outline = Polygon(
            [
                ((x - x0) * self.ux + (z - z0) * self.uz, -(x - x0) * self.uz + (z - z0) * self.ux)
                for x, z in frame["ring"]
            ]
        )

        # The surveyed traffic way is off-centre, so centre the carriageway within the outline.
        self.center = (self.edge(self.length / 2, -1) + self.edge(self.length / 2, 1)) / 2
        self.openings = frame.get("stair_openings", [])
        self.split_paths = frame.get("split_paths", {})

    def station(self, point):
        dx, dz = point[0] - self.origin[0], point[1] - self.origin[1]
        return dx * self.ux + dz * self.uz, dz * self.ux - dx * self.uz

    def local(self, run, lateral):
        return (
            self.origin[0] + run * self.ux - lateral * self.uz,
            self.origin[1] + run * self.uz + lateral * self.ux,
        )

    def point(self, run, lateral, height):
        x, z = self.local(run, lateral)
        return [x, height, z]

    def edge(self, run, side):
        low, high = self.outline.bounds[1], self.outline.bounds[3]
        cut = self.outline.intersection(LineString([(run, low - 1), (run, high + 1)]))
        return cut.bounds[1 if side < 0 else 3] - side * 0.26

    def surface(self, lanes, fascia, rail):
        skin = len(self.model.parts)
        _deck_skin(self.model, self.outline, self.local, surface="#505459", fascia=fascia)
        self.model.parts[skin]["street_finish"] = "asphalt"
        for side in (-1, 1):
            # Clip both pavements to the complete mapped outline, including the plazas at the ends.
            lo, hi = sorted((self.center + side * self.half_road, side * 60))
            walkway = self.outline.intersection(box(-10, lo, self.length + 10, hi))
            polygon = Polygon([self.local(s, t) for s, t in walkway.exterior.coords])
            _pavilion_wall(self.model, polygon, 0, 0.16, "#9d9993")
            if side in self.split_paths:
                start, end, cycle_side = self.split_paths[side]
                points = [(start[0] - 3, start[1]), start]
                curb = self.center + side * self.half_road
                # Flare the side path around the kerbside poles and arch hangers.
                # At the two bank seams the full width still matches the approach.
                sockets = [(start[0] + 1, curb)]
                for i in range(1, 21):
                    s = self.length * i / 21
                    outer = self.edge(s, side) + side * 0.26
                    reserve = 1.55 * min(1, s / 7, (self.length - s) / 7)
                    sockets.append((s, curb + side * reserve))
                    points.append((s, (outer + curb + side * reserve) / 2))
                sockets.append((end[0] - 1, curb))
                verge = walkway.intersection(Polygon(sockets))
                self.pave(verge, "concrete")
                walkway = walkway.difference(verge)
                points.extend([end, (end[0] + 3, end[1])])
                divider = LineString(points)
                for region in split(walkway, divider).geoms:
                    point = region.representative_point()
                    axis = divider.interpolate(divider.project(point))
                    cycling = (point.y - axis.y) * cycle_side > 0
                    self.pave(region, "cyclePavers" if cycling else "pavement")
                stripe = walkway.intersection(divider.buffer(0.045, cap_style="flat"))
                polygon = Polygon([self.local(s, t) for s, t in stripe.exterior.coords])
                _pavilion_top(self.model, polygon, 0.175, "#dfdfd8")
            else:
                self.pave(walkway, "pavement")
            count = round(self.length / 2.4)
            last = None
            openings = [(s - radius, s + radius) for s, t, radius in self.openings if t * side > 0]
            stations = {1 + (self.length - 2) * i / count for i in range(count + 1)}
            stations.update(s for interval in openings for s in interval)
            for run in sorted(stations):
                if any(a < run < b for a, b in openings):
                    continue
                lateral = self.edge(run, side)
                self.model.box(self.point(run, lateral, 0.67), [0.12, 1.04, 0.12], rail, self.yaw)
                if last and not any(last[0] <= a and run >= b for a, b in openings):
                    for height in (0.50, 0.83, 1.17):
                        self.model.beam(
                            self.point(*last, height), self.point(run, lateral, height), 0.065, rail, sides=6
                        )
                last = (run, lateral)
        # Paint lies on the asphalt. Raised box markings cast long false bands in low sun.
        vertices, faces = [], []
        for lane in range(1, lanes):
            lateral = self.center + self.half_road * (2 * lane / lanes - 1)
            for run in range(2, int(self.length) - 3, 9):
                first = len(vertices)
                vertices.extend(
                    self.point(run + ds, lateral + dt, 0.023)
                    for ds, dt in ((0, -0.065), (0, 0.065), (3, 0.065), (3, -0.065))
                )
                faces.extend([[first, first + 1, first + 2], [first, first + 2, first + 3]])
        self.model.mesh(vertices, faces, "#e5e5dd")
        self.model.parts[-1]["street_finish"] = "marking"
        for run in (1.7, self.length - 1.7):
            low, high = self.edge(run, -1), self.edge(run, 1)
            self.model.box(
                self.point(run, (low + high) / 2, -4.25), [2.4, 6.3, high - low], "#aaa595", self.yaw
            )

    def pave(self, region, finish):
        polygon = Polygon([self.local(s, t) for s, t in region.exterior.coords])
        swatch = {"pavement": "#abb0af", "cyclePavers": "#a57166", "concrete": "#a4a6a4"}[finish]
        _pavilion_top(self.model, polygon, 0.16, swatch)
        self.model.parts[-1]["street_finish"] = finish

    def rib(self, side, lateral, height, thickness, width, color, inset=0):
        """A continuous steel web with a rectangular section along a curved longitudinal profile."""
        vertices, faces = [], []
        for i in range(33):
            t = i / 32
            s, top = inset + (self.length - 2 * inset) * t, height(t)
            cross = self.center + side * lateral(t)
            corners = [
                self.point(s, cross + dz, top + dy)
                for dz, dy in [
                    (-width / 2, 0),
                    (width / 2, 0),
                    (width / 2, -thickness),
                    (-width / 2, -thickness),
                ]
            ]
            for k in range(4):
                vertices.extend([corners[k], corners[(k + 1) % 4]])
            if i:
                for k in range(4):
                    a = 8 * (i - 1) + 2 * k
                    faces.extend([[a, a + 1, a + 9], [a, a + 9, a + 8]])
        last = len(vertices) - 8
        faces.extend([[0, 4, 2], [0, 6, 4], [last, last + 2, last + 4], [last, last + 4, last + 6]])
        self.model.mesh(vertices, faces, color)


def fit_road_deck(frame, deck_feature, features, local, geographic):
    """Fit the bank strips and stair openings to this deck in its own metre frame."""
    deck = RoadDeck(None, frame)
    target = deck_feature["id"]
    ring = deck_feature["geometry"]["coordinates"][0]
    axis = deck_feature["properties"]["deck_axis"]
    ends = [axis[0], axis[-1]]
    anchors = list(ends)
    mouths = []
    stations = [(deck.station(point), tuple(coord)) for point, coord in zip(frame["ring"], ring)]
    for run in (0, deck.length):
        mouth = sorted((t, coord) for (s, t), coord in stations if abs(s - run) < 1.5)
        mouths.append(mouth)

    def edge_at(t, bank):
        cross = LineString([(s, t) for s in (-5, deck.length + 5)])
        section = deck.outline.intersection(cross)
        run = section.bounds[0 if bank == 0 else 2]
        return geographic(deck.local(run, t))

    walk_nodes = set()
    for f in features:
        p = f["properties"]
        if p.get("deck_outline_id") == target and p.get("highway") in {"path", "footway", "cycleway"}:
            coords = f["geometry"]["coordinates"]
            walk_nodes.update([tuple(coords[0]), tuple(coords[-1])])
            if p.get("segregated") == "yes" and p.get("foot") == p.get("bicycle") == "designated":
                first, last = map(deck.station, local([coords[0], coords[-1]]))
                side = 1 if first[1] > deck.center else -1
                cycle_side = 1 if first[0] > last[0] else -1
                ends_at = []
                for bank, mouth in enumerate(mouths):
                    rim = mouth[-1 if side > 0 else 0][1]
                    curb = edge_at(deck.center + deck.half_road * side, bank)
                    a, b = map(deck.station, local([rim, curb]))
                    ends_at.append(((a[0] + b[0]) / 2, (a[1] + b[1]) / 2))
                frame.setdefault("split_paths", {})[side] = (*ends_at, cycle_side)
        stair = p.get("deck_stair", {})
        if stair.get("target") == target:
            coords = f["geometry"]["coordinates"]
            route = local(coords if stair["top_at_start"] else coords[::-1])
            # Both mapped flights have a node on the outer edge between the flat landing and steps.
            rim = next(
                i
                for i, pt in enumerate(route)
                if i and deck.outline.boundary.distance(Point(deck.station(pt))) < 0.02
            )
            s, t = deck.station(route[rim])
            frame.setdefault("stair_openings", []).append((s, t, p.get("width", 2) / 2 + 0.12))
            stair["landing_end"] = rim

    # At a transverse crossing the bridge footway may end at an interior node
    # of the crossing. Fit the outward branch at the same end of the paved bay.
    walk_branches = {}
    left, right = deck.center - deck.half_road, deck.center + deck.half_road
    for bank, mouth in enumerate(mouths):
        nodes = {coord for _, coord in mouth} | {tuple(ends[bank])}
        for f in features:
            p = f["properties"]
            if (
                f["geometry"]["type"] != "LineString"
                or p["kind"] not in {"road", "path"}
                or p.get("tunnel")
                or p.get("indoor")
            ):
                continue
            coords = f["geometry"]["coordinates"]
            for pos, index, neighbor in (("start", 0, 1), ("end", -1, -2)):
                endpoint = tuple(coords[index])
                if endpoint not in nodes:
                    continue
                key = pos + "_deck_join"
                if p.get(key, {}).get("target") == target:
                    # Sample inland of the coarse terrain cell on the river edge.
                    route = LineString(local(coords if index == 0 else coords[::-1]))
                    anchors[bank] = geographic(route.interpolate(min(8, route.length)).coords[0])
                    p[key]["edge"] = [edge_at(left, bank), edge_at(right, bank)]
                elif p["kind"] == "path":
                    (s, t), (sn, tn) = map(deck.station, local([endpoint, coords[neighbor]]))
                    alignment = (sn - s) * (1 if bank else -1) / (hypot(sn - s, tn - t) or 1)
                    if p.get("footway") == "crossing" and alignment < 0.4:
                        continue
                    p[key] = {"target": target, "rise_m": 0.16}
                    if alignment > 0.4:
                        side = -1 if t < deck.center else 1
                        score = (endpoint in walk_nodes, alignment)
                        if (bank, side) not in walk_branches or score > walk_branches[bank, side][0]:
                            walk_branches[bank, side] = (score, p[key])

    for (bank, side), (_, join) in walk_branches.items():
        mouth = mouths[bank]
        join["edge"] = (
            [mouth[0][1], edge_at(left, bank)] if side < 0 else [edge_at(right, bank), mouth[-1][1]]
        )
    for bank, endpoint in enumerate(frame["line"][:: len(frame["line"]) - 1]):
        if anchor := frame["anchors"].get(f"bank_sample_{bank}"):
            if hypot(anchor[0] - endpoint[0], anchor[1] - endpoint[1]) > 40:
                raise ValueError(f"Bank elevation sample for {target} is more than 40 m from its deck end.")
            anchors[bank] = geographic(anchor)
    deck_feature["properties"]["bank_samples"] = anchors


def _footbridge_rails(model, axis, width, material):
    for offset in (-width * 0.465, width * 0.465):
        for level in (0.48, 0.98):
            model.beam(vertex(axis, 0, level, offset), vertex(axis, 1, level, offset), 0.042, material, 6)
        count = round(axis.length / 1.55)
        for i in range(count + 1):
            fraction = i / count
            model.beam(
                vertex(axis, fraction, 0, offset), vertex(axis, fraction, 1, offset), 0.048, material, 6
            )
