# SPDX-License-Identifier: GPL-3.0-or-later
"""Generic heritage block: plastered walls on the mapped footprint, storey windows, a cornice and a roof that follows
any outline, courtyards included.

The roof is a distance field: every point rises with its distance to the nearest wall, up to `roof.max_rise_m`. That is
exactly a hipped roof of one pitch on a convex plan and a sensible one on wings, L and U plans and around courtyards; a
deep plan gets a flat top where the rise reaches its cap. Rings of the inward buffer at `RING_STEP_M` carry the facets,
so the triangles stay planar and the vertex count grows with the perimeter, not the area.

Every value comes from `params`; nothing is specific to one building or city:

    {"height_m": 12, "storeys": 3, "color": "#e8dcc2", "trim": "#f4eee2", "base": {"height_m": 1.2, "color": "#cfc4ae"},
     "windows": {"bay_m": 3.4, "width_m": 1.2, "height_m": 1.8, "color": "#46525a", "arched": false,
                 "arch": "pointed"},
     "roof": {"pitch_deg": 33, "max_rise_m": 5, "color": "#a6533c", "top_color": "#8f4a37"},
     "walls": [{"line": ["w0", "w1", "w2"], "height_m": 3, "thickness_m": 0.5, "colors": ["#c8c2b6", "#d4553f"]}]}

With `"arched": true` a window gets a head as tall as half its width: a pointed one (the default) or, with
`"arch": "round"`, a semicircle of ARCH_STEPS segments.

`domes` and `towers` take the entries of the generic `domed_drum` and `tiered_tower` recipes (harness/landmark_generic.py)
and stand on this body. `walls` are free-standing walls along anchor polylines (for example the roofless cells of a courtyard). Local frame as in
harness/architecture.py: metres, x east, z south, y up.
"""

from math import cos, pi, radians, sin, tan

from shapely import constrained_delaunay_triangles
from shapely.geometry import Point, Polygon

from .landmark_next import _Side, _Surfaces
from .geo import polygon_rings as _rings

RING_STEP_M = 0.9
ARCH_STEPS = 8  # segments of a round window head
SINK_M = 1.5


def _parts(geometry):
    if geometry.is_empty:
        return []
    return (
        list(geometry.geoms) if geometry.geom_type in ("MultiPolygon", "GeometryCollection") else [geometry]
    )


def _walls(surface, polygon, params, anchors=None):
    height = params["height_m"]
    colour, trim = params["color"], params.get("trim", params["color"])
    storeys = max(1, int(params.get("storeys", round(height / 3.4))))
    windows = params.get("windows", {})
    base = params.get("base")
    for ring in _rings(polygon):
        for a, b in zip(ring, ring[1:]):
            if a == b:
                continue
            side = _Side(a, b)
            surface.wall(side, 0, 1, -SINK_M, height, colour)
            surface.wall(side, 0, 1, height - 0.55, height, trim, 0.12)
            if base:
                surface.wall(side, 0, 1, -SINK_M, base["height_m"], base["color"], 0.05)
            murals = params.get("murals")
            if murals and anchors and murals.get("toward") in anchors:
                tx, tz = anchors[murals["toward"]]
                mx, mz = side.at(0.5)
                if (tx - mx) * side.nx + (tz - mz) * side.nz > 0 and side.length >= 2.2:
                    # Large painted panels face the named point (a courtyard): street art instead of windows.
                    colours = murals["colors"]
                    panels = max(1, round(side.length / murals.get("panel_m", 3.5)))
                    for i in range(panels):
                        surface.wall(
                            side,
                            i / panels,
                            (i + 1) / panels,
                            0.3,
                            height - 0.75,
                            colours[(i * 7 + round(mx + mz)) % len(colours)],
                            0.06,
                        )
                    continue
            if side.length < 2.2 or not windows:
                continue
            bays = max(1, round(side.length / windows.get("bay_m", 3.4)))
            width = min(windows.get("width_m", 1.2), side.length / bays * 0.6)
            tall = windows.get("height_m", 1.8)
            floor = (height - 0.7) / storeys
            for storey in range(storeys):
                sill = base["height_m"] + 0.3 if base and storey == 0 else storey * floor + floor * 0.32
                top = min(sill + tall, storey * floor + floor * 0.92, height - 0.7)
                if top - sill < 0.5:
                    continue
                for i in range(bays):
                    centre = (i + 0.5) / bays
                    half = width / 2 / side.length
                    surface.wall(
                        side,
                        centre - half - 0.12 / side.length,
                        centre + half + 0.12 / side.length,
                        sill - 0.12,
                        top + 0.12,
                        trim,
                        0.05,
                    )
                    surface.wall(
                        side, centre - half, centre + half, sill, top, windows.get("color", "#46525a"), 0.07
                    )
                    if windows.get("arched"):
                        a0, a1 = side.at(centre - half, 0.07), side.at(centre + half, 0.07)
                        if windows.get("arch", "pointed") == "round":
                            # A semicircle over the opening, its radius half the window's width.
                            steps = ARCH_STEPS
                            points = [(a0[0], top, a0[1])]
                            for k in range(1, steps):
                                angle = pi * k / steps
                                x, z = side.at(centre - half * cos(angle), 0.07)
                                points.append((x, top + width / 2 * sin(angle), z))
                            points.append((a1[0], top, a1[1]))
                            surface.face(windows.get("color", "#46525a"), points)
                        else:
                            mid = side.at(centre, 0.07)
                            surface.face(
                                windows.get("color", "#46525a"),
                                [(a0[0], top, a0[1]), (a1[0], top, a1[1]), (mid[0], top + width * 0.5, mid[1])],
                            )


def _roof(surface, polygon, height, roof):
    pitch = tan(radians(roof.get("pitch_deg", 33)))
    rise_cap = roof.get("max_rise_m", 6.0)
    depth = rise_cap / pitch
    colour, top_colour = roof["color"], roof.get("top_color", roof["color"])
    boundary = polygon.boundary

    def lift(x, z):
        return height + min(boundary.distance(Point(x, z)), depth) * pitch

    levels = [polygon]
    distance = 0.0
    while distance + RING_STEP_M < depth:
        distance += RING_STEP_M
        inner = polygon.buffer(-distance, join_style="mitre", mitre_limit=10)
        if inner.is_empty or inner.area < 0.5:
            break
        levels.append(inner)
    for outer, inner in zip(levels, levels[1:] + [None]):
        terrace = outer if inner is None else outer.difference(inner)
        flat_top = inner is None and distance + RING_STEP_M >= depth
        for piece in _parts(terrace):
            if piece.geom_type != "Polygon" or piece.area < 0.05:
                continue
            for triangle in _parts(constrained_delaunay_triangles(piece)):
                points = list(triangle.exterior.coords)[:3]
                surface.face(top_colour if flat_top else colour, [(x, lift(x, z), z) for x, z in points])


def _free_walls(surface, frame, walls):
    for wall in walls:
        points = [frame["anchors"][name] for name in wall["line"]]
        height, half = wall.get("height_m", 3.0), wall.get("thickness_m", 0.5) / 2
        colours = wall.get("colors", ["#c8c2b6"])
        for k, (a, b) in enumerate(zip(points, points[1:])):
            side = _Side(a, b)
            colour = colours[k % len(colours)]
            for offset in (-half, half):
                surface.wall(side, 0, 1, -SINK_M, height, colour, offset)
            p, q = side.at(0, -half), side.at(1, -half)
            r, s = side.at(1, half), side.at(0, half)
            surface.face(
                "#bdb7aa",
                [(p[0], height, p[1]), (q[0], height, q[1]), (r[0], height, r[1]), (s[0], height, s[1])],
            )


def heritage_block(model, frame):
    params = frame["params"]
    for key in ("height_m", "color", "roof"):
        if key not in params:
            raise ValueError(f"{frame['id']}: heritage_block needs params.{key}")
    surface = _Surfaces()
    polygon = Polygon(frame["ring"], frame.get("courtyards") or [])
    if not polygon.is_valid:
        polygon = polygon.buffer(0)
    for piece in _parts(polygon):
        _walls(surface, piece, params, frame.get("anchors"))
        _roof(surface, piece, params["height_m"], params["roof"])
    _free_walls(surface, frame, params.get("walls", []))
    surface.finish(model)
    # Domes and towers of the generic church recipes stand on this body (a church with windows and a footprint roof).
    if params.get("domes") or params.get("towers"):
        from .landmark_generic import _domes, _towers

        if params.get("domes"):
            _domes(model, frame, params, f"heritage_block {frame['id']}")
        if params.get("towers"):
            _towers(model, frame, params, f"heritage_block {frame['id']}")
    whole = polygon.buffer(0)
    inradius = 2 * whole.area / whole.length if whole.length else 0
    rise = min(
        params["roof"].get("max_rise_m", 6.0), tan(radians(params["roof"].get("pitch_deg", 33))) * inradius
    )
    model.massing["body"] = dict(height_m=params["height_m"], roof="hip", rise_m=round(rise, 2))


RECIPES = {"heritage_block": heritage_block}
