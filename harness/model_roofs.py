# SPDX-License-Identifier: GPL-3.0-or-later
"""Pitched and inset roofs, clipped wings and courtyard envelopes."""

from math import hypot

from shapely import constrained_delaunay_triangles, get_parts
from shapely.affinity import rotate
from shapely.geometry import LineString, Point, Polygon, box
from shapely.geometry.polygon import orient
from shapely.ops import split

from .model_openings import _arch, _line, _pediment
from .model_surfaces import _Side, _sides, _Surfaces


def _roof(s, ring, height, rise, color):
    outline = Polygon(ring)
    inner = outline.buffer(-2, join_style="mitre")
    if inner.geom_type != "Polygon" or inner.is_empty:
        s.roof(ring, height, color)
        return
    for tri in constrained_delaunay_triangles(outline.difference(inner)).geoms:
        s.face(
            color,
            [
                (x, height + (rise if inner.boundary.distance(Point(x, z)) < 0.001 else 0), z)
                for x, z in list(tri.exterior.coords)[:3]
            ],
        )
    s.roof(inner.exterior.coords, height + rise, color)


def _pitched(surface, outline, eave, rise, color):
    # Orient the ridge along the longest side of the minimum bounding rectangle.
    rect = list(outline.minimum_rotated_rectangle.exterior.coords)
    a, b = max(zip(rect, rect[1:]), key=lambda edge: LineString(edge).length)
    axis = _Side(a, b)
    half_width = outline.area / axis.length / 2
    # Inset the outline to form a narrow ridge plate for irregular wings.
    inset = outline.buffer(-max(0.1, half_width * 0.83), join_style="mitre")
    if inset.is_empty:
        # Narrow dormers and concave wings need a smaller setback.
        inset = outline.buffer(-min(0.05, half_width * 0.1), join_style="mitre")
    if inset.is_empty:
        surface.roof(outline.exterior.coords, eave, color)
        return
    for tri in constrained_delaunay_triangles(outline.difference(inset)).geoms:
        surface.face(
            color,
            [
                (x, eave + (rise if inset.boundary.distance(Point(x, z)) < 0.001 else 0), z)
                for x, z in list(tri.exterior.coords)[:3]
            ],
        )
    for island in get_parts(inset):
        surface.roof(island.exterior.coords, eave + rise, color)


def _pitched_roof(surfaces, ring, eaves, rise, color):
    outline = Polygon(ring)
    axis = max(_sides(outline.minimum_rotated_rectangle.exterior.coords), key=lambda s: s.length)
    cx, cz = outline.centroid.coords[0]
    dx, dz = axis.dx / axis.length, axis.dz / axis.length
    ridge = LineString([(cx - dx * 100, cz - dz * 100), (cx + dx * 100, cz + dz * 100)])
    width = max(ridge.distance(Point(x, z)) for x, z in ring)

    def height(x, z):
        return eaves + rise * (1 - abs((x - cx) * dz - (z - cz) * dx) / width)

    for half in split(outline, ridge).geoms:
        for triangle in constrained_delaunay_triangles(half).geoms:
            surfaces.face(color, [(x, height(x, z), z) for x, z in list(triangle.exterior.coords)[:3]])
        for side in _sides(half.exterior.coords):
            a, b = side.a, side.b
            surfaces.face(
                color,
                [
                    (a[0], eaves, a[1]),
                    (b[0], eaves, b[1]),
                    (b[0], height(*b), b[1]),
                    (a[0], height(*a), a[1]),
                ],
            )


def _roof_strip(surface, a, b, y, width, color):
    dx, dz = b[0] - a[0], b[1] - a[1]
    length = hypot(dx, dz)
    nx, nz = dz * width / (2 * length), -dx * width / (2 * length)
    surface.face(
        color, [(x + sign * nx, y, z + sign * nz) for (x, z), sign in ((a, 1), (b, 1), (b, -1), (a, -1))]
    )


def gable_faces(surface, side, depth, eave, rise, wall, roof):
    def p(at, back, y):
        x, z = side.at(at, -back)
        return x, y, z

    for back in (0, depth):
        surface.face(wall, [p(0, back, eave), p(1, back, eave), p(0.5, back, eave + rise)])
    for edge in (0, 1):
        surface.face(
            roof,
            [
                p(edge, 0, eave),
                p(edge, depth, eave),
                p(0.5, depth, eave + rise),
                p(0.5, 0, eave + rise),
            ],
        )


def side_rectangle(side, left, right, near, far):
    return [side.at(left, near), side.at(right, near), side.at(right, far), side.at(left, far)]


def gable_section(surface, side, left, right, near, far, eave, peak, color, gable_color):
    front_left, front_right, back_right, back_left = side_rectangle(side, left, right, near, far)
    middle = (left + right) / 2
    front_ridge, back_ridge = side.at(middle, near), side.at(middle, far)

    def at(point, height):
        return point[0], height, point[1]

    for edge in ((front_left, back_left), (front_right, back_right)):
        surface.face(
            color, [at(edge[0], eave), at(edge[1], eave), at(back_ridge, peak), at(front_ridge, peak)]
        )
    for a, b, apex in ((front_left, front_right, front_ridge), (back_left, back_right, back_ridge)):
        surface.face(gable_color, [at(a, eave), at(b, eave), at(apex, peak)])


def trimmed_gable(surface, model, face, eave, rise, depth, wall, roof, trim):
    # The ridge runs perpendicular to the front, between the two matching gables.
    rear = _Side(face.at(1, -depth), face.at(0, -depth))
    for edge in (face, rear):
        _pediment(surface, edge, 0.5, edge.length, eave, rise, wall, 0.01)
        for u in (0, 1):
            model.beam(
                _line(edge, u, eave, 0.05),
                _line(edge, 0.5, eave + rise, 0.05),
                0.13,
                trim,
            )
    for u in (0, 1):
        surface.face(
            roof,
            [
                _line(face, u, eave, 0),
                _line(face, 0.5, eave + rise, 0),
                _line(rear, 0.5, eave + rise, 0),
                _line(rear, 1 - u, eave, 0),
            ],
        )


def ridge_roof(surface, ring, eave, rise, roof, wall):
    front, right, right_back, left_back = ring
    x, z = _Side(front, right).at(0.5)
    xx, zz = _Side(right_back, left_back).at(0.5)
    ridge, ridge_back = (x, eave + rise, z), (xx, eave + rise, zz)
    a, b, c, d = [(x, eave, z) for x, z in ring]
    surface.face(wall, [a, b, ridge])
    surface.face(wall, [c, d, ridge_back])
    surface.face(roof, [a, ridge, ridge_back, d])
    surface.face(roof, [ridge, b, c, ridge_back])


def clipped_gable(surface, outline, ridge, eave, rise, roof, wall):
    offsets = [(x - ridge.a[0]) * ridge.nx + (z - ridge.a[1]) * ridge.nz for x, z in outline.exterior.coords]
    reach = max(abs(offset) for offset in offsets)

    def level(x, z):
        offset = (x - ridge.a[0]) * ridge.nx + (z - ridge.a[1]) * ridge.nz
        return eave + rise * max(0, 1 - abs(offset) / reach)

    for sign in (-1, 1):
        half = Polygon(
            [ridge.at(-2), ridge.at(3), ridge.at(3, reach * sign * 2), ridge.at(-2, reach * sign * 2)]
        )
        for tri in constrained_delaunay_triangles(outline.intersection(half)).geoms:
            surface.face(roof, [(x, level(x, z), z) for x, z in list(tri.exterior.coords)[:3]])
    for side in _sides(outline.exterior.coords):
        # Split gable infill wherever the ridge crosses an end wall.
        split = LineString([side.a, side.b]).intersection(LineString([ridge.at(-2), ridge.at(3)]))
        segments = [(side.a, side.b)]
        if isinstance(split, Point) and not split.is_empty:
            cross = (split.x, split.y)
            segments = [(side.a, cross), (cross, side.b)]
        for a, b in segments:
            surface.face(
                wall,
                [(a[0], eave, a[1]), (b[0], eave, b[1]), (b[0], level(*b), b[1]), (a[0], level(*a), a[1])],
            )


def _mansard(surface, model, section, eave, peak):
    """Fold a metal mansard through two slopes and place round attic dormers on long faces."""
    walls = "#d2cfc0"
    upper = "#a3a9a8"
    surface.prism(section.exterior.coords, -1.25, eave, walls, upper)
    inset = section.buffer(-0.85, join_style="mitre")
    for side in _sides(section.exterior.coords):
        a, b = side.a, side.b
        ax, az = side.at(0, -0.85)
        bx, bz = side.at(1, -0.85)
        surface.face(
            upper,
            [
                (a[0], eave, a[1]),
                (b[0], eave, b[1]),
                (bx, peak - 1.0, bz),
                (ax, peak - 1.0, az),
            ],
        )
        surface.wall(side, 0, 1, eave - 0.27, eave, "#efeadc", 0.13)
        count = max(1, round(side.length / 4.5))
        for i in range(count):
            at = (i + 0.5) / count
            _arch(surface, side, at, 1.38, 0.8, min(eave - 1.4, 2.75), "#eae6d8", 0.07)
            _arch(surface, side, at, 1.1, 0.90, min(eave - 1.45, 2.68), "#757c76", 0.09)
            if i % 2 == count % 2 and side.length > 9.0:
                x, z = side.at(at, -0.42)
                model.box([x, eave + 0.73, z], [1.33, 1.5, 0.9], "#dfdcd0", side.yaw)
                _arch(surface, side, at, 0.77, eave + 0.3, eave + 0.9, "#545b58", 0.055)
                _pediment(surface, side, at, 1.75, eave + 1.55, 0.55, "#e1ded1", 0.06)
        for u in (0.04, 0.96):
            side.box(model, u, 0.12, eave * 0.50, [0.43, eave, 0.32], "#eee7d6")
    _pitched(surface, inset, peak - 1, 1, upper)


def _street(sides, frame):
    point = Point(frame["anchors"]["avenue"])
    return min(
        (side for side in sides if side.length > 6),
        key=lambda side: LineString([side.a, side.b]).distance(point),
    )


def _envelope(surface, frame, eave, rise, wall, roof):
    polygon = Polygon(frame["ring"], frame["courtyards"]).simplify(0.22)
    sides = _sides(polygon.exterior.coords)
    for hole in polygon.interiors:
        sides.extend(_Side(side.b, side.a) for side in _sides(hole.coords))
    for side in sides:
        surface.wall(side, 0, 1, -2, eave, wall)
    inset = polygon.buffer(-3.2, join_style="mitre")
    for tri in constrained_delaunay_triangles(polygon.difference(inset)).geoms:
        surface.face(
            roof,
            [
                (
                    x,
                    eave + (rise if inset.boundary.distance(Point(x, z)) < 0.001 else 0),
                    z,
                )
                for x, z in list(tri.exterior.coords)[:3]
            ],
        )
    for tri in constrained_delaunay_triangles(inset).geoms:
        surface.face(roof, [(x, eave + rise, z) for x, z in list(tri.exterior.coords)[:3]])
    return sides


def _hall(s, front, depth, width, eave, peak, wall, roof):
    half = width / (2 * front.length)
    left, right = 0.5 - half, 0.5 + half
    ring = [
        front.at(left),
        front.at(right),
        front.at(right, -depth),
        front.at(left, -depth),
    ]
    s.prism(ring, -0.9, eave, wall, roof)
    ridge = [front.at(0.5), front.at(0.5, -depth)]
    for a, b in ((ring[0], ring[3]), (ring[1], ring[2])):
        s.face(
            roof,
            [
                (a[0], eave, a[1]),
                (b[0], eave, b[1]),
                (ridge[1][0], peak, ridge[1][1]),
                (ridge[0][0], peak, ridge[0][1]),
            ],
        )
    _pediment(s, front, 0.5, width, eave, peak - eave, wall, 0.02)
    rear = _Side(ring[2], ring[3])
    _pediment(s, rear, 0.5, width, eave, peak - eave, wall, 0.02)
    return ring


def _depth(front, end):
    return -(front.nx * (end[0] - front.a[0]) + front.nz * (end[1] - front.a[1]))


def hipped_wing(s, ring, walls, roof, eave=8.0, low=-1.6, storeys=2, glass="#4c5356", trim="#efe4cf"):
    """Plaster walls with a window per 3.4 m bay on each registered storey, a cornice band, and an irregular
    hipped roof over the whole ring (wings peak along their medial line). Wall colour, bay and window sizes are
    estimated; the storey count can be supplied."""
    from shapely.geometry import Polygon as _Polygon

    from .city_roofs import Frame as _RoofFrame
    from .city_roofs import rise_for, roof_mesh

    footprint = _Polygon(ring).buffer(0)
    rise = rise_for("hipped", eave / 0.64, _RoofFrame(footprint))
    rings, vertices, faces, top = roof_mesh(footprint, footprint, "hipped", eave + rise)
    storey = top / storeys
    for side in _sides(rings[0]):  # outer ring
        s.wall(side, 0, 1, low, top, walls)
        s.wall(side, 0, 1, top - 0.45, top, trim, 0.06)
        bays = int(side.length // 3.4)
        if bays < 1:
            continue
        half = min(0.6, side.length / bays * 0.3) / side.length
        for level in range(storeys):
            sill = level * storey + storey * 0.32
            for bay in range(bays):
                u = (bay + 0.5) / bays
                s.wall(side, u - half, u + half, sill, sill + storey * 0.42, glass, 0.05)
    for a, b, c in faces:
        (ax, az, ay), (bx, bz, by), (cx, cz, cy) = vertices[a], vertices[b], vertices[c]
        points = [(ax, ay, az), (bx, by, bz), (cx, cy, cz)]
        if (bx - ax) * (cz - az) - (cx - ax) * (bz - az) > 0:
            points.reverse()  # face up in the model's frame, as _Surfaces.roof orients its triangles
        s.face(roof, points)


def _walls(frame, eave, color):
    surfaces = _Surfaces()
    surfaces.prism(frame["ring"], -1.4, eave, color, "#91867e")
    for wall in _sides(frame["ring"]):
        if wall.length < 4:
            continue
        count = round(wall.length / 3)
        for i in range(count):
            u = (i + 0.5) / count
            surfaces.wall(
                wall, u - 0.53 / wall.length, u + 0.53 / wall.length, 2.7, eave - 1.6, "#485665", 0.05
            )
        surfaces.wall(wall, 0, 1, eave - 0.6, eave, "#f3e8cd", 0.13)
    return surfaces


def _roof_and_walls(s, site, low, top, stone, roof):
    for triangle in constrained_delaunay_triangles(site).geoms:
        s.face(roof, [(x, top, z) for x, z in list(orient(triangle, sign=-1).exterior.coords)[:-1]])
    for boundary in [site.exterior, *site.interiors]:
        for side in _sides(boundary.coords):
            s.wall(side, 0, 1, low, top, stone)
            if side.length > 1:
                s.wall(side, 0, 1, top - 0.29, top, "#cecbc1", 0.04)


def _local_wing(site, degrees, bounds):
    mask = rotate(box(*bounds), degrees, origin=(0, 0))
    return max(get_parts(site.intersection(mask)), key=lambda g: g.area)


def _outward(a, b, footprint):
    side = _Side(a, b)
    return _Side(b, a) if footprint.covers(Point(side.at(0.5, 0.15))) else side


def _plane(a, b, d):
    """Project unit-plan positions onto three surveyed or mapped corners."""

    def point(u, v, height):
        return [
            a[0] + (b[0] - a[0]) * u + (d[0] - a[0]) * v,
            height,
            a[1] + (b[1] - a[1]) * u + (d[1] - a[1]) * v,
        ]

    return point


def _quad(p, u0, v0, u1, v1):
    return [(x, z) for x, _, z in (p(u0, v0, 0), p(u1, v0, 0), p(u1, v1, 0), p(u0, v1, 0))]


def oriented_rectangle(a, b):
    x, z = a
    u, v = b
    return [(x, z), (u, z), (u, v), (x, v)]
