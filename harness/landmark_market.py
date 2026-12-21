# SPDX-License-Identifier: GPL-3.0-or-later
"""Market pavilions, glazed aisles, metal halls and kiosk rows on mapped footprints."""

from math import ceil, hypot

from shapely.geometry import Polygon

from .landmark_next import _sides, _Surfaces

_ROOF_METAL = "#b4b9bf"
_FASCIA = "#e3e5e3"
_POST = "#6d7276"
_SHADE = "#4b4843"
_PANEL = "#eef0ef"
_GLAZING = "#9db0bb"
_CLADDING = "#cfd2d0"
_AWNINGS = ("#c4553f", "#3f7a5c", "#d4a640", "#3f6a8f", "#b9b3a6", "#8a4e6c")


def _axes(ring):
    """Rectangle corners (a, b, c, d) with a->b along the long side."""
    box = list(Polygon(ring).minimum_rotated_rectangle.exterior.coords)[:4]
    if hypot(box[1][0] - box[0][0], box[1][1] - box[0][1]) < hypot(
        box[2][0] - box[1][0], box[2][1] - box[1][1]
    ):
        box = box[1:] + box[:1]
    return box


def _lerp(p, q, t):
    return (p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t)


def _grid(box, u, v):
    """Point at fraction u along the long side and v across it."""
    a, b, c, d = box
    return _lerp(_lerp(a, b, u), _lerp(d, c, u), v)


def _stalls(surface, ring, eave, colours=_AWNINGS, inset=0.7):
    """Shaded open stalls under a canopy: posts, a dark interior and a band of awnings on each side."""
    inner = Polygon(ring).buffer(-inset, join_style="mitre")
    if inner.is_empty or inner.geom_type != "Polygon":
        inner = Polygon(ring)
    surface.prism(list(inner.exterior.coords), 0, eave - 0.9, _SHADE, _SHADE)
    for k, side in enumerate(_sides(ring)):
        bays = max(1, round(side.length / 3.2))
        for i in range(bays):
            surface.wall(
                side,
                (i + 0.08) / bays,
                (i + 0.92) / bays,
                2.05,
                2.55,
                colours[(i + 2 * k) % len(colours)],
                inset - 0.35,
            )
        for i in range(bays + 1):
            t = i / bays
            a, b = side.at(max(0, t - 0.12 / side.length)), side.at(min(1, t + 0.12 / side.length))
            surface.face(_POST, [(a[0], 0, a[1]), (b[0], 0, b[1]), (b[0], eave, b[1]), (a[0], eave, a[1])])
        surface.wall(side, 0, 1, eave - 0.55, eave, _FASCIA, 0.02)


def _pyramid(surface, box, eave, rise):
    apex = _grid(box, 0.5, 0.5)
    corners = list(box) + [box[0]]
    for p, q in zip(corners, corners[1:]):
        surface.face(_ROOF_METAL, [(p[0], eave, p[1]), (q[0], eave, q[1]), (apex[0], eave + rise, apex[1])])


def market_pyramids(model, frame):
    """One or more square pyramid roofs over open stalls; params.cols x params.rows modules."""
    surface = _Surfaces()
    params = frame.get("params", {})
    cols, rows = params.get("cols", 1), params.get("rows", 1)
    eave, rise = params.get("eave_m", 4.0), params.get("rise_m", 3.2)
    ring = frame["ring"]
    _stalls(surface, ring, eave)
    box = _axes(ring)
    for i in range(cols):
        for j in range(rows):
            cell = [
                _grid(box, i / cols, j / rows),
                _grid(box, (i + 1) / cols, j / rows),
                _grid(box, (i + 1) / cols, (j + 1) / rows),
                _grid(box, i / cols, (j + 1) / rows),
            ]
            _pyramid(surface, cell, eave, rise)
    surface.finish(model)


def _gable(surface, box, eave, ridge, slope_colour):
    """Gable roof with the ridge along the long side; returns nothing, adds the end triangles."""
    a, b, c, d = box
    m0, m1 = _lerp(a, d, 0.5), _lerp(b, c, 0.5)
    for p, q in ((a, b), (d, c)):
        surface.face(
            slope_colour,
            [(p[0], eave, p[1]), (q[0], eave, q[1]), (m1[0], ridge, m1[1]), (m0[0], ridge, m0[1])],
        )
    for p, q, m in ((a, d, m0), (b, c, m1)):
        surface.face(_CLADDING, [(p[0], eave, p[1]), (q[0], eave, q[1]), (m[0], ridge, m[1])])


def market_glazed_hall(model, frame):
    """Low aisle hall: stall fronts below light cladding, white roof panels between translucent bands."""
    surface = _Surfaces()
    params = frame.get("params", {})
    eave, ridge = params.get("eave_m", 4.2), params.get("ridge_m", 5.4)
    ring = frame["ring"]
    for k, side in enumerate(_sides(ring)):
        bays = max(1, round(side.length / 3.0))
        surface.wall(side, 0, 1, 2.6, eave, _CLADDING)
        for i in range(bays):
            surface.wall(
                side, i / bays, (i + 1) / bays, 0, 2.6, _AWNINGS[(i + k) % len(_AWNINGS)] if i % 2 else _SHADE
            )
        surface.wall(side, 0, 1, 2.45, 2.75, _FASCIA, 0.05)
    box = _axes(ring)
    a, b, c, d = box
    length = hypot(b[0] - a[0], b[1] - a[1])
    # Default panel spacing: about 6 m of white sheet, then a 1.6 m translucent band.
    steps = max(1, ceil(length / 7.6))
    for slope, (near, far) in enumerate(((0.0, 0.5), (1.0, 0.5))):
        for i in range(steps):
            u0, u1 = i / steps, (i + 1) / steps
            split = u0 + (u1 - u0) * 0.79
            for s0, s1, colour in ((u0, split, _PANEL), (split, u1, _GLAZING)):
                for v0, v1, tone in (
                    (near, near + (far - near) * 0.78, colour),
                    (near + (far - near) * 0.78, far, _GLAZING),
                ):
                    h0 = eave + (ridge - eave) * abs(v0 - near) / 0.5
                    h1 = eave + (ridge - eave) * abs(v1 - near) / 0.5
                    p, q, r, t = (
                        _grid(box, s0, v0),
                        _grid(box, s1, v0),
                        _grid(box, s1, v1),
                        _grid(box, s0, v1),
                    )
                    surface.face(
                        tone, [(p[0], h0, p[1]), (q[0], h0, q[1]), (r[0], h1, r[1]), (t[0], h1, t[1])]
                    )
    for p, q in ((a, d), (b, c)):
        m = _lerp(p, q, 0.5)
        surface.face(_CLADDING, [(p[0], eave, p[1]), (q[0], eave, q[1]), (m[0], ridge, m[1])])
    surface.finish(model)


def market_hall(model, frame):
    """Long metal-clad sales hall with a clerestory band, wide doors and a grey gable roof."""
    surface = _Surfaces()
    params = frame.get("params", {})
    eave, ridge = params.get("eave_m", 5.0), params.get("ridge_m", 7.6)
    ring = frame["ring"]
    surface.prism(ring, -0.3, eave, _CLADDING, _CLADDING)
    for side in _sides(ring):
        if side.length < 4:
            continue
        surface.wall(side, 0.02, 0.98, eave - 1.7, eave - 0.7, "#5a666d", 0.04)
        doors = max(1, round(side.length / 18))
        for i in range(doors):
            centre = (i + 0.5) / doors
            half = min(0.45 / doors, 1.6 / side.length)
            surface.wall(side, centre - half, centre + half, 0, 2.9, "#3f4549", 0.05)
        surface.wall(side, 0, 1, 0, 0.45, "#8f948f", 0.06)
    _gable(surface, _axes(ring), eave, ridge, params.get("roof", "#8e959c"))
    surface.finish(model)


def market_kiosks(model, frame):
    """Row of single-storey kiosks: coloured shutters and awnings along the long sides, a light flat roof."""
    surface = _Surfaces()
    params = frame.get("params", {})
    height = params.get("height_m", 3.0)
    roof = params.get("roof", "#dcdad2")
    colours = params.get("colours", _AWNINGS)
    ring = frame["ring"]
    surface.prism(ring, -0.2, height, "#d8d4c8", roof)
    for k, side in enumerate(_sides(ring)):
        bays = max(1, round(side.length / 2.8))
        for i in range(bays):
            colour = colours[(i * 3 + k) % len(colours)]
            surface.wall(side, (i + 0.06) / bays, (i + 0.94) / bays, 0.25, 2.2, colour, 0.04)
            surface.wall(side, (i + 0.02) / bays, (i + 0.98) / bays, 2.3, 2.7, colour, 0.35)
    surface.finish(model)
