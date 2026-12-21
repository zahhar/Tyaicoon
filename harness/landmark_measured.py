# SPDX-License-Identifier: GPL-3.0-or-later
"""Generic measured massing: volumes on outlines with measured heights or fitted sloping roofs.

For towers and composite blocks whose cadastral footprint groups several volumes (a podium carrying two towers, a
block of several roof levels), each volume is a part with its own ring, given as anchor names. Every value comes from
`params`; nothing is specific to one building:

    {"fill": {"height_m": 23.6, "facade": "bands", "color": "#8a9497"},
     "parts": [{"ring": ["t0", "t1", ...], "base_m": 20, "facade": "curtain", "color": "#4f7383",
                "top": {"height_m": 61}}
               | "top": {"plane": {"origin": "t0", "z0_m": 84.1, "rise_per_m": 0.18, "bearing_deg": 310}, "min_m": 82, "max_m": 87}}]}

`fill` draws the whole host footprint (with its courtyards) as the lowest level. A plane gives the roof height at a
point as z0 + rise x distance along the bearing (degrees clockwise from north) from the origin anchor, clamped to
min/max. `roof_color` (default #5d6468) colours a part's or the fill's roof. Facades: `curtain` (glass with floor spandrels and mullions), `bands` (ribbon windows) or `plain`. The model
declares every part for the far city, so the towers keep their height in the massing level.
Local frame as in harness/architecture.py: metres, x east, z south, y up.
"""

from math import cos, radians, sin

from shapely import constrained_delaunay_triangles
from shapely.geometry import Polygon
from shapely.geometry.polygon import orient

from .landmark_next import _Side, _Surfaces
from .geo import polygon_rings as _rings

SINK_M = 1.5
FLOOR_M = 3.6


def _height_fn(top, anchors):
    if "plane" not in top:
        return lambda x, z: top["height_m"]
    plane = top["plane"]
    ox, oz = anchors[plane["origin"]]
    dx, dz = sin(radians(plane["bearing_deg"])), -cos(radians(plane["bearing_deg"]))
    low, high = top.get("min_m", -1e9), top.get("max_m", 1e9)
    return lambda x, z: min(
        high, max(low, plane["z0_m"] + plane["rise_per_m"] * ((x - ox) * dx + (z - oz) * dz))
    )


def _volume(surface, polygon, base, height, facade, colour, roof="#5d6468"):
    for ring in _rings(polygon):
        for a, b in zip(ring, ring[1:]):
            if a == b:
                continue
            side = _Side(a, b)
            ha, hb = height(*a), height(*b)
            surface.face(colour, [(a[0], base, a[1]), (b[0], base, b[1]), (b[0], hb, b[1]), (a[0], ha, a[1])])
            top = min(ha, hb)
            if facade == "curtain":
                level = base + FLOOR_M
                while level < top - 0.4:
                    surface.wall(side, 0, 1, level - 0.45, level, "#33474f", 0.03)
                    level += FLOOR_M
                bays = max(1, round(side.length / 3.0))
                for i in range(1, bays):
                    t = i / bays
                    surface.wall(
                        side,
                        t - 0.07 / side.length,
                        t + 0.07 / side.length,
                        base + 0.3,
                        top - 0.2,
                        "#a3b1b5",
                        0.04,
                    )
            elif facade == "bands":
                level = base + 1.0
                while level < top - 1.2:
                    surface.wall(side, 0.02, 0.98, level, level + 1.5, "#4a5a61", 0.03)
                    level += FLOOR_M
    for triangle in constrained_delaunay_triangles(polygon).geoms:
        points = list(orient(triangle, sign=-1).exterior.coords)[:3]
        surface.face(roof, [(x, height(x, z) + 0.02, z) for x, z in points])


def measured_massing(model, frame):
    params, anchors = frame["params"], frame.get("anchors", {})
    surface = _Surfaces()
    declared = []
    if fill := params.get("fill"):
        polygon = Polygon(frame["ring"], frame.get("courtyards") or [])
        polygon = polygon if polygon.is_valid else polygon.buffer(0)
        for piece in polygon.geoms if polygon.geom_type == "MultiPolygon" else [polygon]:
            _volume(
                surface,
                piece,
                -SINK_M,
                lambda x, z: fill["height_m"],
                fill.get("facade", "plain"),
                fill.get("color", "#8a9497"),
                fill.get("roof_color", "#5d6468"),
            )
        declared.append(dict(ring=list(frame["ring"]), height_m=fill["height_m"]))
    for index, part in enumerate(params.get("parts", [])):
        ring = [tuple(anchors[name]) for name in part["ring"]]
        polygon = Polygon(ring)
        if not polygon.is_valid or polygon.area < 1:
            raise ValueError(f"{frame['id']}: measured_massing part {index} has an invalid ring")
        height = _height_fn(part["top"], anchors)
        base = part.get("base_m", 0) or -SINK_M
        _volume(
            surface,
            polygon,
            base,
            height,
            part.get("facade", "curtain"),
            part.get("color", "#4f7383"),
            part.get("roof_color", "#5d6468"),
        )
        top = max(height(x, z) for x, z in ring)
        declared.append(dict(ring=ring, height_m=round(top, 2)))
    surface.finish(model)
    model.massing["parts"] = declared


RECIPES = {"measured_massing": measured_massing}
