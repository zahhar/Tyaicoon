# SPDX-License-Identifier: GPL-3.0-or-later
"""Axial plans, turned profiles, masonry details and spire fittings."""

from itertools import pairwise
from math import atan2, cos, pi, sin, tau

BRICK = "#ab513a"
EDGE = "#ce7853"
GLASS = "#443f42"
TILE = "#97533e"
IVORY = "#e8e1d1"
TRIM = "#f6f1e4"
SLATE = "#4c5f65"
GOLD = "#d3a94a"


def _cap(s, x, z, profile, color, sides):
    """Turn a radial section around the vertical axis."""
    for (r0, low), (r1, high) in pairwise(profile):
        for i in range(sides):
            a, b = 2 * pi * i / sides, 2 * pi * (i + 1) / sides
            s.face(
                color,
                [
                    (x + r0 * cos(a), low, z + r0 * sin(a)),
                    (x + r0 * cos(b), low, z + r0 * sin(b)),
                    (x + r1 * cos(b), high, z + r1 * sin(b)),
                    (x + r1 * cos(a), high, z + r1 * sin(a)),
                ],
            )


def _cross(model, x, z, y, height, face):
    metal = "#68513b"
    model.beam([x, y, z], [x, y + height, z], 0.075, metal)
    x1, z1 = face.dx / face.length * height * 0.21, face.dz / face.length * height * 0.21
    model.beam([x - x1, y + height * 0.66, z - z1], [x + x1, y + height * 0.66, z + z1], 0.068, metal)


def _gable(s, side, start, end, half, eave, peak, color):
    def at(u, v, y):
        x, z = side.at(u / side.length, v)
        return x, y, z

    for sign in (-1, 1):
        s.face(
            color,
            [
                at(start, sign * half, eave),
                at(end, sign * half, eave),
                at(end, 0, peak),
                at(start, 0, peak),
            ],
        )
    for u in (start, end):
        s.face("#e5d7bc", [at(u, -half, eave), at(u, half, eave), at(u, 0, peak)])


def vertex(side, fraction, height, offset=0):
    x, z = side.at(fraction, offset)
    return (x, height, z)


def lancet(surface, side, center, width, sill, spring, tip, color=GLASS, offset=0.08):
    """Pointed opening with a projecting pair of curved masonry ribs."""
    half = width / (2 * side.length)
    for sign in (-1, 1):
        outline = [(center + sign * half, sill), (center + sign * half, spring)]
        for i in range(1, 9):
            t = i / 8
            outline.append((center + sign * half * (1 - t**1.65), spring + (tip - spring) * t))
        surface.face(
            color, [vertex(side, center, sill, offset)] + [vertex(side, u, y, offset) for u, y in outline]
        )
        for (u, y), (v, h) in zip(outline, outline[1:]):
            surface.face(
                EDGE,
                [
                    vertex(side, u, y, offset + 0.08),
                    vertex(side, v, h, offset + 0.08),
                    vertex(side, v + sign * 0.16 / side.length, h + 0.12, offset + 0.08),
                    vertex(side, u + sign * 0.16 / side.length, y + 0.12, offset + 0.08),
                ],
            )


def nave(surface, side, length, eave, peak, color=BRICK):
    for u in (0, 1):
        surface.face(
            color,
            [
                vertex(side, u, -1.3),
                vertex(side, u, -1.3, -length),
                vertex(side, u, eave, -length),
                vertex(side, u, eave),
            ],
        )
        surface.face(
            TILE,
            [
                vertex(side, u, eave),
                vertex(side, u, eave, -length),
                vertex(side, 0.5, peak, -length),
                vertex(side, 0.5, peak),
            ],
        )
    for d in (0, -length):
        surface.face(
            color,
            [
                vertex(side, 0, -1.3, d),
                vertex(side, 1, -1.3, d),
                vertex(side, 1, eave, d),
                vertex(side, 0.5, peak, d),
                vertex(side, 0, eave, d),
            ],
        )


def pinnacle(model, surface, side, u, offset, base, height, radius):
    x, z = side.at(u, offset)
    _cap(
        surface,
        x,
        z,
        [
            (radius, base),
            (radius * 0.82, base + 0.5),
            (radius * 0.55, base + height * 0.48),
            (radius * 0.10, base + height),
        ],
        BRICK,
        8,
    )
    for i in range(1, 5):
        h = base + height * i / 6
        r = radius * (1 - i / 6)
        _cap(surface, x, z, [(r, h), (r + 0.12, h + 0.08), (r * 0.85, h + 0.32)], EDGE, 8)
    model.beam([x, base + height, z], [x, base + height + 0.8, z], 0.05, "#514d43")


class AxialPlan:
    def __init__(self, model, ring):
        self.model = model
        edges = list(zip(ring, ring[1:] + ring[:1]))
        span = max(x for x, _ in ring) - min(x for x, _ in ring)
        horizontal = [
            (b[0] - a[0], b[1] - a[1])
            for a, b in edges
            if abs(b[0] - a[0]) > span * 0.40 and abs(b[1] - a[1]) < span * 0.10
        ]
        self.angle = atan2(
            sum(dz if dx > 0 else -dz for dx, dz in horizontal),
            sum(abs(dx) for dx, _ in horizontal),
        )
        self.c, self.s = cos(self.angle), sin(self.angle)
        self.ring = [(x * self.c + z * self.s, -x * self.s + z * self.c) for x, z in ring]

    def point(self, x, y, z):
        return [x * self.c - z * self.s, y, x * self.s + z * self.c]

    def box(self, x, y, z, width, height, depth, color):
        self.model.box(self.point(x, y, z), [width, height, depth], color, yaw=-self.angle)

    def column(self, x, y, z, top, bottom, height, color, sides=12):
        self.model.cylinder(self.point(x, y, z), top, bottom, height, color, sides=sides, yaw=-self.angle)

    def beam(self, start, end, radius, color, sides=6):
        self.model.beam(self.point(*start), self.point(*end), radius, color, sides=sides)

    def mesh(self, vertices, faces, color):
        self.model.mesh([self.point(*point) for point in vertices], faces, color)

    def sphere(self, x, y, z, size, color, sides=8):
        self.model.sphere(self.point(x, y, z), size, color, sides=sides)


def plan_gable(plan, west, east, center, half_span, eaves, ridge, color, gable_color=None):
    points = [
        (west, eaves, center - half_span),
        (west, ridge, center),
        (west, eaves, center + half_span),
        (east, eaves, center - half_span),
        (east, ridge, center),
        (east, eaves, center + half_span),
    ]
    plan.mesh(points, [(0, 3, 4), (0, 4, 1), (1, 4, 5), (1, 5, 2)], color)
    if gable_color:
        plan.mesh(points, [(0, 1, 2), (3, 5, 4)], gable_color)


def _sheet(plan, west, east, near, far, high, low):
    plan.mesh(
        [(west, high, near), (east, high, near), (east, low, far), (west, low, far)],
        [(0, 1, 2), (0, 2, 3)],
        SLATE,
    )


def _arched_window(model, plane, half_width, bottom, spring, color, segments=8):
    vertices = [plane(-half_width, bottom), plane(half_width, bottom)]
    vertices += [
        plane(half_width * cos(i * pi / segments), spring + half_width * sin(i * pi / segments))
        for i in range(segments + 1)
    ]
    model.mesh(vertices, [(0, i, i + 1) for i in range(1, len(vertices) - 1)], color)


def _lathe(model, profile, sides, color, yaw=0.0):
    """Build one capped, edge-aligned shell from a vertical radius profile."""
    vertices = [
        [r * cos(yaw + i * tau / sides), y, r * sin(yaw + i * tau / sides)]
        for y, r in profile
        for i in range(sides)
    ]
    faces = []
    for level in range(len(profile) - 1):
        for i in range(sides):
            a = level * sides + i
            b = level * sides + (i + 1) % sides
            faces += [(a, b + sides, b), (a, a + sides, b + sides)]
    end = len(vertices) - sides
    faces += [(0, i, i + 1) for i in range(1, sides - 1)]
    faces += [(end, end + i + 1, end + i) for i in range(1, sides - 1)]
    model.mesh(vertices, faces, color)


def _facade_plane(angle, apothem, origin=(0, 0)):
    c, s = cos(angle), sin(angle)
    return lambda x, y: [origin[0] + apothem * c - x * s, y, origin[1] + apothem * s + x * c]


def _clock(model, normal, apothem, height, radius, origin=(0, 0)):
    def disc(distance, color, rad):
        plane = _facade_plane(normal, distance, origin)
        vertices = [plane(0, height)]
        vertices += [plane(rad * cos(i * tau / 24), height + rad * sin(i * tau / 24)) for i in range(24)]
        model.mesh(vertices, [(0, 1 + i, 1 + (i + 1) % 24) for i in range(24)], color)

    disc(apothem + 0.035, TRIM, radius + 0.12)
    disc(apothem + 0.050, GOLD, radius)
    disc(apothem + 0.066, "#262b2c", 0.91 * radius)
    plane = _facade_plane(normal, apothem + 0.086, origin)
    marks = []
    for i in range(12):
        a = i * tau / 12
        marks.append(
            (
                plane(0.74 * radius * cos(a), height + 0.74 * radius * sin(a)),
                plane(0.86 * radius * cos(a), height + 0.86 * radius * sin(a)),
            )
        )
    for start, end in marks:
        model.beam(start, end, radius * 0.031, GOLD, sides=4)
    model.beam(plane(0, height), plane(0.43 * radius, height + 0.28 * radius), radius * 0.039, GOLD, sides=4)
    model.beam(plane(0, height), plane(-0.15 * radius, height + 0.62 * radius), radius * 0.027, GOLD, sides=4)


def _figure(plan, x, y, z, scale, facing=1):
    """Use a draped silhouette and separate head to suggest carved rooftop figures."""
    plan.box(x, y + 0.26 * scale, z, 1.24 * scale, 0.52 * scale, 1.12 * scale, TRIM)
    plan.column(x, y + 1.22 * scale, z, 0.30 * scale, 0.48 * scale, 1.42 * scale, IVORY, 8)
    plan.column(x, y + 2.10 * scale, z, 0.35 * scale, 0.29 * scale, 0.82 * scale, TRIM, 8)
    plan.sphere(x, y + 2.71 * scale, z, [0.47 * scale, 0.58 * scale, 0.47 * scale], TRIM)
    plan.beam(
        (x, y + 2.30 * scale, z + facing * 0.27 * scale),
        (x - 0.40 * scale, y + 1.94 * scale, z + facing * 0.58 * scale),
        0.13 * scale,
        TRIM,
    )


def _radius_at(ring, angle):
    """Sample the outer wall along a ray in the cadastral footprint."""
    dx, dz = cos(angle), sin(angle)
    intersections = []
    for (ax, az), (bx, bz) in zip(ring, ring[1:] + ring[:1]):
        ex, ez = bx - ax, bz - az
        det = dx * ez - dz * ex
        if abs(det) < 1e-8:
            continue
        along_edge = (ax * dz - az * dx) / det
        radius = (ax * ez - az * ex) / det
        if -1e-7 <= along_edge <= 1 + 1e-7 and radius > 0:
            intersections.append(radius)
    return max(intersections, default=0)
