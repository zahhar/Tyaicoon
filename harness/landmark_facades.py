# SPDX-License-Identifier: GPL-3.0-or-later
"""Repeated room bays and diagonal punched windows on mapped building outlines."""

from math import cos, radians, sin

from shapely.geometry import Polygon

from .landmark_next import _sides, _Surfaces


def diagonal_office(model, frame):
    """Dark stone cube with individually tilted window frames, not a tilted storey."""
    params = frame["params"]
    top, base = frame["height"], params["lobby_m"]
    rows, columns = frame["floors"] - 1, params["bays"]
    angle = radians(params["angle_deg"])
    surf = _Surfaces()
    ring = frame["ring"]
    surf.prism(ring, -0.8, base, "#475860", "#3b4146")
    surf.prism(ring, base, top, params["stone"], "#555960")
    pitch = (top - base) / rows
    for side in _sides(ring):
        bay = side.length / columns
        surf.wall(side, 0, 1, top - 0.22, top + 0.04, "#292930", 0.025)
        for i in range(columns):
            surf.wall(side, i / columns, (i + 0.06) / columns, 0, base, "#24272b", 0.035)

        # A local 2-D rotation keeps all four sides of each pane orthogonal.
        # Increasing distance along the outward-facing wall reads right to left.
        def pane(x, y, width, bottom, upper, depth, colour):
            corners = []
            for u, v in ((-width, bottom), (width, bottom), (width, upper), (-width, upper)):
                a, b = side.at((x + u * cos(angle) - v * sin(angle)) / side.length, depth)
                corners.append((a, y + u * sin(angle) + v * cos(angle), b))
            surf.face(colour, corners)

        scale = min(bay / 3.08, pitch / 3.25)
        for row in range(rows):
            y = base + (row + 0.5) * pitch
            for i in range(columns):
                x = (i + 0.5) * bay
                pane(x, y, 0.49 * scale, -1.51 * scale, 1.51 * scale, 0.04, "#191e25")
                glass = params["glass"][(i + 2 * row) % len(params["glass"])]
                for lo, hi in ((-1.42, -0.45), (-0.36, 0.18), (0.27, 1.42)):
                    pane(x, y, 0.416 * scale, lo * scale, hi * scale, 0.085, glass)
    surf.finish(model)


def panel_hotel(model, frame):
    """Light L-shaped hotel, recessed lobby, red vertical reveals and screened plant."""
    params = frame["params"]
    ring = frame["ring"]
    surface = _Surfaces()
    top, lobby = frame["height"], params["lobby_m"]
    levels = frame["floors"] - 1
    step = (top - lobby - 1.1) / levels
    side_list = _sides(ring)
    street = max(side_list, key=lambda s: s.length)
    surface.prism(ring, -0.9, lobby, "#364650", "#505356")
    surface.prism(ring, lobby, top, params["cladding"], "#6c7174")
    for side in side_list:
        n = max(2, round(side.length / params["bay_m"]))
        surface.wall(side, 0, 1, top - 0.16, top + 0.04, "#45494e", 0.03)
        surface.wall(side, 0, 1, lobby - 0.43, lobby, "#292f38", 0.09)
        for col in range(n):
            start = col / n
            surface.wall(side, start, (col + 0.09) / n, -0.1, lobby - 0.4, "#242833", 0.13)
            surface.wall(side, (col + 0.12) / n, (col + 0.96) / n, 0.32, lobby - 0.64, "#57727c", 0.025)
            for floor in range(levels):
                bottom = lobby + floor * step + 0.31
                upper = lobby + (floor + 1) * step - 0.28
                surface.wall(side, (col + 0.06) / n, (col + 0.96) / n, bottom, upper, "#969ea0", 0.04)
                surface.wall(side, (col + 0.1) / n, (col + 0.49) / n, bottom, upper, "#283541", 0.075)
                surface.wall(
                    side, (col + 0.14) / n, (col + 0.45) / n, bottom + 0.1, upper - 0.08, "#445964", 0.105
                )
                if (col + floor * 3) % 7 in (0, 4) and side.length > 18:
                    surface.wall(
                        side, (col + 0.78) / n, (col + 0.94) / n, bottom, upper, params["accent"], 0.12
                    )
    street.box(model, 0.33, 0.85, lobby - 0.61, [6.8, 0.26, 2.1], "#272f38")
    # Keep equipment inside the street wing, clear of the inner elbow.
    for fraction, length, depth, height in ((0.33, 10.5, 5.1, 1.55), (0.65, 5, 3.8, 1.05)):
        screen = [
            (street.at(fraction + u * length / street.length, -6.5 + v * depth))
            for u, v in ((-0.5, -0.5), (0.5, -0.5), (0.5, 0.5), (-0.5, 0.5))
        ]
        if not Polygon(ring).contains(Polygon(screen)):
            raise ValueError("Roof equipment lies outside the mapped wing")
        surface.prism(screen, top, top + height, "#555e61", "#a1aaac")
        for side in _sides(screen):
            for i in range(1, 4):
                base = top + height * i / 4
                surface.wall(side, 0, 1, base, base + 0.075, "#333d43", 0.025)
    surface.finish(model)
