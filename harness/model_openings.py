# SPDX-License-Identifier: GPL-3.0-or-later
"""Facade details in local metres and fractions of a wall side."""

from math import cos, pi, sin

from .model_surfaces import _GLASS, _sides


def _scaled(ring, scale):
    return [(x * scale, z * scale) for x, z in ring]


def _glazing(surfaces, side, bottom, top, rows, bay_width, edge=0.1, offset=0.03, palette=_GLASS):
    columns = max(1, round(side.length / bay_width))
    storey = (top - bottom) / rows
    for row in range(rows):
        low = bottom + storey * row
        for column in range(columns):
            a = (column + edge) / columns
            b = (column + 1 - edge) / columns
            lateral = 0.5 - 0.5 * cos(pi * (column + 0.5) / columns)
            sky = (row + 0.5) / rows
            reflection = 0.14 + 0.57 * sky + 0.21 * lateral + 0.06 * side.nz
            color = palette[round(reflection * (len(palette) - 1))]
            surfaces.wall(side, a, b, low + storey * 0.13, low + storey * 0.84, color, offset)


def _opening(surfaces, side, center, width, bottom, spring, color, offset):
    height = width * 0.56
    half = width / side.length / 2
    profile = [(center - half, bottom), (center + half, bottom)]
    profile.extend((center + half * cos(pi * i / 8), spring + height * sin(pi * i / 8)) for i in range(9))
    surfaces.face(color, [(x, y, z) for fraction, y in profile for x, z in [side.at(fraction, offset)]])


def _arch(s, side, at, width, foot, spring, color, offset):
    """Fill the rectangular opening and its semicircular fanlight as one face."""
    half = width / 2
    points = [(-half, foot), (half, foot)]
    points += [(half * cos(i * pi / 12), spring + half * sin(i * pi / 12)) for i in range(13)]
    vertices = []
    for dx, y in points:
        x, z = side.at(at + dx / side.length, offset)
        vertices.append((x, y, z))
    s.face(color, vertices)


def _pediment(s, side, at, width, low, rise, color, offset):
    points = []
    for dx, y in [(-width / 2, low), (width / 2, low), (0, low + rise)]:
        x, z = side.at(at + dx / side.length, offset)
        points.append((x, y, z))
    s.face(color, points)


def _window(s, side, at, w, low, h):
    for width, bottom, top, color, offset in [
        (w + 0.28, low - 0.12, low + h + 0.16, "#e1ddce", 0.065),
        (w, low, low + h, "#485159", 0.086),
        (0.065, low, low + h, "#a59b87", 0.1),
        (w, low + h * 0.65, low + h * 0.65 + 0.07, "#b2aa98", 0.101),
        (w + 0.45, low - 0.16, low, "#d4cfbe", 0.12),
    ]:
        s.wall(
            side, at - width / (2 * side.length), at + width / (2 * side.length), bottom, top, color, offset
        )


def _lancet(surface, side, u, width, sill, spring, tip, depth, colour):
    half = width / (2 * side.length)
    surface.wall(side, u - half, u + half, sill, spring, colour, depth)
    points = []
    for v, y in (
        (u - half, spring),
        (u - half * 0.78, spring + 0.45 * (tip - spring)),
        (u, tip),
        (u + half * 0.78, spring + 0.45 * (tip - spring)),
        (u + half, spring),
    ):
        x, z = side.at(v, depth)
        points.append((x, y, z))
    surface.face(colour, points)


def split_arch(surface, side, u, width, base, spring, color, depth):
    radius = width / 2
    fraction = radius / side.length
    surface.wall(side, u - fraction, u + fraction, base, spring, color, depth)
    points = []
    for i in range(13):
        angle = pi * i / 12
        x, z = side.at(u + cos(angle) * fraction, depth)
        points.append((x, spring + radius * sin(angle), z))
    surface.face(color, points)


def _casement(surfaces, wall, at, width, low, height, panes=2):
    half = width / (2 * wall.length)
    surfaces.wall(wall, at - half, at + half, low, low + height, "#dddcd5", 0.055)
    gap = 0.09 / wall.length
    for i in range(panes):
        a = at - half + i * 2 * half / panes
        b = a + 2 * half / panes
        surfaces.wall(wall, a + gap / 2, b - gap / 2, low + 0.09, low + height - 0.09, "#505e66", 0.075)


def _circle(surface, side, u, level, radius, color, offset):
    points = []
    for i in range(24):
        angle = 2 * pi * i / 24
        x, z = side.at(u + radius * cos(angle) / side.length, offset)
        points.append((x, level + radius * sin(angle), z))
    surface.face(color, points)


def _line(side, u, level, offset):
    x, z = side.at(u, offset)
    return [x, level, z]


def _panelled(surface, ring, low, high, wall, rib, band, rib_spacing):
    """Walls with vertical panel ribs and a band at the top and bottom, so a blank mass reads as a facade."""
    surface.prism(ring, low, high, wall, "#5b5f62")
    for side in _sides(ring):
        if side.length < 3:
            continue
        ribs = max(1, round(side.length / rib_spacing))
        for i in range(1, ribs):
            surface.wall(
                side,
                i / ribs - 0.18 / side.length,
                i / ribs + 0.18 / side.length,
                max(low, 0),
                high - 0.9,
                rib,
                0.05,
            )
        surface.wall(side, 0, 1, high - 0.9, high, band, 0.07)
        surface.wall(side, 0, 1, max(low, 0), max(low, 0) + 0.6, band, 0.06)


def _parapet(surface, ring, level, color="#e6e4dc"):
    # The pale coping that outlines every roof in the orthophoto.
    for side in _sides(ring):
        surface.wall(side, 0, 1, level, level + 0.55, color, -0.01)
        surface.wall(side, 0, 1, level, level + 0.55, color, -0.35)


def _cornice(surface, side, height, color):
    for drop, depth in ((0.48, 0.12), (0.21, 0.22)):
        surface.wall(side, 0, 1, height - drop, height - drop + 0.14, color, depth)


def _along(side, x, setback, height):
    u, v = side.at(x, setback)
    return (u, height, v)


def _band(surface, side, height, color, depth=0.16):
    surface.wall(side, 0, 1, height, height + 0.18, color, depth)


def _courtyard_gallery(surface, side, bays, low, top):
    # Recessed wall behind a projecting two-level arcade; open arch below its spandrel.
    panel = side.length / bays
    radius = min(panel * 0.42, (top - low) * 0.32)
    spring = top - radius - 0.34
    for i in range(bays):
        centre = (i + 0.5) / bays
        pier = 0.5 / bays - radius / side.length
        surface.wall(side, i / bays, i / bays + pier, low, top, "#ebe5d6", 1.22)
        surface.wall(side, (i + 1) / bays - pier, (i + 1) / bays, low, top, "#ebe5d6", 1.22)
        last = None
        for j in range(13):
            angle = pi * (1 - j / 12)
            u = centre + radius * cos(angle) / side.length
            x, z = side.at(u, 1.22)
            y = spring + radius * sin(angle)
            if last:
                a, b, c = last
                surface.face("#e7e1d1", [(a, b, c), (x, y, z), (x, top, z), (a, top, c)])
            last = x, y, z
    a, b, c, d = side.at(0), side.at(1), side.at(1, 1.3), side.at(0, 1.3)
    surface.face("#bdb9ac", [(x, top, z) for x, z in (a, b, c, d)])
    surface.wall(side, 0, 1, top, top + 0.15, "#d1c9b8", 1.3)
