# SPDX-License-Identifier: GPL-3.0-or-later
"""Oriented station grids, covered platforms, coaches and floodlight rigs."""

from math import atan2, cos, sin

from shapely.geometry import Point, Polygon

from .model_surfaces import _Side, _sides, _Surfaces


class CentredGrid:
    """Align model parts to the cadastral footprint's principal axes."""

    def __init__(self, ring, forward):
        axes = _sides(Polygon(ring).minimum_rotated_rectangle.exterior.coords)
        self.front = max(axes, key=lambda side: side.nx * forward[0] + side.nz * forward[1])
        self.center = Polygon(ring).centroid.coords[0]

    def at(self, across, forward):
        x, z = self.center
        return (
            x + across * self.front.dx / self.front.length + forward * self.front.nx,
            z + across * self.front.dz / self.front.length + forward * self.front.nz,
        )

    def rect(self, left, right, back, front):
        return [self.at(left, back), self.at(right, back), self.at(right, front), self.at(left, front)]

    def box(self, model, across, forward, level, size, color):
        x, z = self.at(across, forward)
        model.box([x, level, z], size, color, yaw=self.front.yaw)


class FootprintGrid:
    """Across and forward axes obtained from the footprint and a facade bearing."""

    def __init__(self, ring, forward):
        axes = _sides(Polygon(ring).minimum_rotated_rectangle.exterior.coords)
        self.front = max(axes, key=lambda s: s.nx * forward[0] + s.nz * forward[1])
        self.ux, self.uz = -self.front.nz, self.front.nx
        self.vx, self.vz = self.front.nx, self.front.nz
        self.yaw = -atan2(self.uz, self.ux)

    def xy(self, u, v):
        return u * self.ux + v * self.vx, u * self.uz + v * self.vz

    def point(self, u, v, y):
        x, z = self.xy(u, v)
        return x, y, z

    def ring(self, points):
        return [self.xy(u, v) for u, v in points]

    def box(self, model, u, v, y, size, color):
        model.box(self.point(u, v, y), size, color, self.yaw)

    def face(self, surfaces, coords, color):
        surfaces.face(color, [self.point(u, v, y) for u, v, y in coords])


def grid_roof(grid, surfaces, left, right, back, front, eave, peak, color, end):
    """Gable with its ridge running across the short ends of a hall."""
    middle = (left + right) / 2
    for v in (back, front):
        grid.face(surfaces, [(left, v, eave), (right, v, eave), (middle, v, peak)], end)
    grid.face(
        surfaces,
        [(left, back, eave), (left, front, eave), (middle, front, peak), (middle, back, peak)],
        color,
    )
    grid.face(
        surfaces,
        [(middle, back, peak), (middle, front, peak), (right, front, eave), (right, back, eave)],
        color,
    )


def platform_canopy(model, frame):
    """Cover the mapped waiting area while retaining an open boarding edge."""
    s = _Surfaces()
    polygon = Polygon(frame["ring"])
    level = frame["height"]
    s.prism(frame["ring"], level - 0.26, level, "#9d9f99", "#a9aba4")
    axis = max(_sides(polygon.minimum_rotated_rectangle.exterior.coords), key=lambda side: side.length)
    cx, cz = polygon.centroid.coords[0]
    count = max(1, round(axis.length / 9))
    for index in range(count):
        distance = ((index + 0.5) / count - 0.5) * axis.length
        x, z = cx + axis.dx * distance / axis.length, cz + axis.dz * distance / axis.length
        if polygon.covers(Point(x, z)):
            model.cylinder([x, level / 2, z], 0.14, 0.18, level, "#838987", 8)
    s.finish(model)


def _parked_coach(model, x, z, yaw, body):
    def at(along, across, height):
        return [x + along * cos(yaw) + across * sin(yaw), height, z - along * sin(yaw) + across * cos(yaw)]

    model.box(at(0, 0, 1.22), [11.8, 1.48, 2.48], body, yaw)
    model.box(at(0, 0, 2.42), [11.7, 1.16, 2.45], "#364b53", yaw)
    model.box(at(0, 0, 3.15), [11.8, 0.34, 2.5], body, yaw)
    for across in (-1.24, 1.24):
        for along in (-4.2, -2.5, -0.8, 0.9, 2.6, 4.3):
            model.box(at(along, across, 2.44), [0.095, 1.16, 0.045], body, yaw)
        for along in (-3.35, 3.65):
            model.beam(at(along, across * 0.92, 0.66), at(along, across * 1.03, 0.66), 0.57, "#333834", 16)
    for across in (-0.87, 0.87):
        model.box(at(5.94, across, 1.05), [0.08, 0.14, 0.35], "#e6e1bb", yaw)


def coach_platform(model, frame):
    platform_canopy(model, frame)
    # Two synthetic parked coaches illustrate the boarding function. The bay
    # canopy and the operator's stop point supply the geometry and location.
    direction = frame["anchors"]["direction"]
    axis = frame["anchors"]["coach_a"]
    yaw = -atan2(direction[1] - axis[1], direction[0] - axis[0])
    for name, body in (("coach_a", "#b8c5bd"), ("coach_b", "#cbab80")):
        x, z = frame["anchors"][name]
        _parked_coach(model, x, z, yaw, body)


def _floodlights(model, anchors):
    """Four tapered standards, with a bank of luminaires aimed toward the infield."""
    for name in ("mast_nw", "mast_sw", "mast_se", "mast_ne"):
        x, z = anchors[name]
        model.cylinder([x, 0.36, z], 0.68, 0.84, 1.32, "#aca99d", 8)
        model.cylinder([x, 12.5, z], 0.20, 0.45, 24.5, "#a2aab0", 10)
        # The positive normal of the crossarm faces the track centre.
        arm = _Side((x - z, z + x), (x + z, z - x))
        arm.box(model, 0.5, 0, 23.12, [5.1, 0.2, 1.25], "#515c64")
        arm.box(model, 0.5, 0, 24.35, [4.6, 2.2, 0.28], "#435059")
        for row in range(2):
            for column in range(5):
                along = 0.5 + (column - 2) * 0.91 / arm.length
                arm.box(model, along, 0.22, 23.9 + row, [0.78, 0.79, 0.21], "#eef5ff")
                model.parts[-1]["illumination"] = "cool wash"
