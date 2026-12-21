# SPDX-License-Identifier: GPL-3.0-or-later
"""Lightweight facade patterns on unmodified mapped perimeters."""

from shapely.geometry import Polygon

from .landmark_next import _sides, _Surfaces


def _shell(frame):
    if frame.get("courtyards"):
        raise ValueError("A courtyard needs a roof with interior rings")
    ring, top, p = frame["ring"], frame["height"], frame["params"]
    rows = p.get("rows") or frame["floors"]
    if not rows or rows < 1 or top / rows < 2:
        raise ValueError("Invalid floor spacing")
    surf = _Surfaces()
    surf.prism(ring, -p.get("skirt_m", 1), top, p["wall"], p["roof"])
    return surf, _sides(ring), rows, top / rows


def perimeter_bays(model, frame):
    """Tall multi-light industrial windows, or a recessed entrance between two wings."""
    p, top = frame["params"], frame["height"]
    surf, sides, rows, rise = _shell(frame)
    entrance = frame.get("anchors", {}).get("entrance")
    front = None
    if entrance:
        front = min(sides, key=lambda s: sum((x - y) ** 2 for x, y in zip(s.at(0.5), entrance)))
        if front.length < 10:
            raise ValueError("Entrance frontage too narrow")
    for side in sides:
        surf.wall(side, 0, 1, top - 0.35, top + 0.04, p["trim"], 0.065)
        if side is front:
            surf.wall(side, 0, 1, 0, rise, p["glass"], 0.04)
            surf.wall(side, 0, 1, rise, top - 0.35, p["infill"], 0.09)
            for i in range(6):
                side.box(model, (i + 0.5) / 6, 0.35, rise / 2, [0.8, rise, 0.8], p["trim"])
            side.box(model, 0.5, 0.76, rise, [side.length, 0.36, 1.6], p["trim"])
            continue
        if side.length < 2.8:
            continue
        count = max(1, round(side.length / p["bay_m"]))
        for i in range(count):
            for r in range(rows):
                bottom, upper = (r + 0.22) * rise, (r + 0.83) * rise
                surf.wall(side, (i + 0.14) / count, (i + 0.86) / count, bottom, upper, p["glass"], 0.04)
                for j in range(1, p["lights"]):
                    u = (i + 0.14 + 0.72 * j / p["lights"]) / count
                    surf.wall(side, u, u + 0.09 / side.length, bottom, upper, p["mullion"], 0.07)
    surf.finish(model)


def panel_point_block(model, frame):
    """Rectangular apartment block with stacked corner loggias and roof stairwell."""
    surf, sides, rows, rise = _shell(frame)
    p, top = frame["params"], frame["height"]
    if len(sides) != 4:
        raise ValueError("Four sides required for the paired loggias")
    longest = max(s.length for s in sides)
    for s in sides:
        wide = s.length > 0.85 * longest
        if not wide:
            surf.wall(s, 0, 1, 0, top, p["end_wall"], 0.02)
        for i in range(rows):
            y = i * rise
            spans = [(0.29, 0.71)] if wide else [(0.437, 0.52)]
            balconies = [(0.015, 0.285), (0.715, 0.985)] if wide else [(0.015, 0.39)]
            for a, b in spans:
                surf.wall(s, a, b, y + 0.88, y + rise - 0.48, p["glass"], 0.06)
                if wide:
                    for part in range(1, 6):
                        x = a + (b - a) * part / 6
                        surf.wall(s, x, x + 0.006, y + 0.88, y + rise - 0.48, p["wall"], 0.08)
            for a, b in balconies:
                surf.wall(s, a, b, y + 0.38, y + rise - 0.14, p["shade"], 0.06)
                for part in range(3):
                    surf.wall(
                        s,
                        a + (b - a) * (part + 0.04) / 3,
                        a + (b - a) * (part + 0.96) / 3,
                        y + 1.02,
                        y + rise - 0.23,
                        p["glass"],
                        0.09,
                    )
                if i:
                    s.box(model, (a + b) / 2, 0.28, y + 0.49, [(b - a) * s.length, 0.92, 0.64], p["balcony"])
        surf.wall(s, 0, 1, top - 0.22, top + 0.02, p["end_wall"], 0.05)
    # Shrink about the centre, retaining the actual rotation of the footprint.
    outline = Polygon(frame["ring"])
    cx, cz = outline.centroid.coords[0]
    core = [(cx + 0.29 * (x - cx), cz + 0.29 * (z - cz)) for x, z in frame["ring"]]
    if not outline.covers(Polygon(core)):
        raise ValueError("Stairwell outside roof")
    surf.prism(core, top, top + 1.6, p["end_wall"], p["roof"])
    # Retain the game's per-household night schedule on the apartment glazing.
    start = len(model.parts)
    surf.finish(model)
    for part in model.parts[start:]:
        if part["kind"] == "mesh" and part["color"] == p["glass"]:
            part["illumination"] = "window"


def glazed_highrise(model, frame):
    """Faceted glass curtain wall and stacked balconies on the broad return."""
    surf, sides, rows, rise = _shell(frame)
    p, top = frame["params"], frame["height"]
    balcony = max(sides, key=lambda s: s.length)
    for s in sides:
        bays = max(1, round(s.length / p["bay_m"]))
        for j in range(bays):
            surf.wall(s, j / bays, (j + 0.94) / bays, 0, top - 0.24, p["panes"][j % len(p["panes"])], 0.035)
        for i in range(rows):
            y = rise * i
            surf.wall(s, 0, 1, y, y + 0.13, p["rail"], 0.07)
            if s is balcony and i >= p["podium_rows"]:
                s.box(model, 0.19, 0.57, y + 0.1, [s.length * 0.32, 0.22, 1.34], p["rail"])
                surf.wall(s, 0.03, 0.35, y + 0.21, y + 1.1, p["shade"], 1.2)
        surf.wall(s, 0, 1, top - 0.25, top + 0.06, p["rail"], 0.05)
    surf.finish(model)
