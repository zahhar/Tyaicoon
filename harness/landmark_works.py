# SPDX-License-Identifier: GPL-3.0-or-later
"""Works that follow the ground: rows of vines, a curtain wall and a covered walkway on arches, plus `composite`, which draws
several recipes into one model.

They need the terrain, so they read `frame["ground"](x, z)` (harness/architecture.py): the terrain height at local metres
(x east, z south of the model's origin) relative to the height at the origin. Anchors name the points they run between.

    composite   {"parts": [{"recipe": "gate_tower", "params": {...}}, ...]}  every part sees the same frame and anchors
    vine_rows   {"ring": ["a0", "a1", ...], "row_spacing_m": 2.2, "height_m": 1.7, "width_m": 0.9, "step_m": 3.0,
                 "bearing_deg"?: rows run this way (default: straight down the slope), "margin_m": 1.2,
                 "colors": ["#5f8f3a", "#6c9a42", "#557f35"]}
    curtain_wall {"line": ["w0", "w1", ...], "height_m": 6.5, "thickness_m": 1.4, "sink_m": 1.0, "top": "inner"|"outer"|"ground",
                 "stone": ["#cfc9b6", "#c2bba6"], "cap": "#8d8878", "merlon": {"every_m": 2.2, "width_m": 1.2, "height_m": 1.0, "depth_m": 0.9},
                 "course_m": 0.6}
    arcaded_walkway {"line": ["a", "b"], "eave_m": [[0, 11.0], [100, 4.5]], "wall_width_m": 1.4, "bay_m": 5.4, "pier_m": 1.4,
                 "gallery_m": 2.0, "roof": {"rise_m": 2.6, "half_width_m": 3.0, "color": "#7a5a4a", "alt": "#86665a", "course_m": 0.5},
                 "wall": "#e6e2d4", "timber": "#4a382c", "opening": "#2c2623", "arch_color": "#d9d4c4"}
"""

from math import atan2, cos, hypot, pi, sin

from shapely import constrained_delaunay_triangles
from shapely.geometry import LineString, Polygon
from shapely.geometry.polygon import orient

from .landmark_next import _Surfaces


def _require(mapping, key, where):
    if key not in mapping:
        raise ValueError(f"{where}: missing '{key}'")
    return mapping[key]


def _ground(frame, where):
    ground = frame.get("ground")
    if ground is None:
        raise ValueError(f"{where}: needs the scene's terrain (an area built with terrain_file)")
    return ground


def _anchors(frame, names, where):
    points = []
    for name in names:
        if name not in frame["anchors"]:
            raise ValueError(f"{where}: unknown anchor {name!r}")
        points.append(tuple(frame["anchors"][name]))
    return points


def _r(v):
    return round(float(v), 2)


def composite(model, frame):
    """Draw several recipes into the same model: {"parts": [{"recipe", "params"}, ...]}."""
    from .landmark_generic import GENERIC

    parts = _require(frame.get("params") or {}, "parts", f"composite {frame['id']}")
    for number, part in enumerate(parts):
        recipe = GENERIC.get(part.get("recipe"))
        if recipe is None or part["recipe"] == "composite":
            raise ValueError(f"composite {frame['id']} part {number}: unknown or nested recipe {part.get('recipe')!r}")
        recipe(model, dict(frame, params=part.get("params") or {}))


# --- rows of vines ------------------------------------------------------------------------------------------------------
def vine_rows(model, frame):
    where = f"vine_rows {frame['id']}"
    p = frame.get("params") or {}
    ground = _ground(frame, where)
    polygon = Polygon(_anchors(frame, _require(p, "ring", where), where)).buffer(0)
    polygon = polygon.buffer(-float(p.get("margin_m", 1.2)))
    if polygon.is_empty:
        raise ValueError(f"{where}: the ring is too small for its margin")
    spacing, height, width = float(p.get("row_spacing_m", 2.2)), float(p.get("height_m", 1.7)), float(p.get("width_m", 0.9))
    step = float(p.get("step_m", 3.0))
    colors = list(p.get("colors") or ["#5f8f3a", "#6c9a42", "#557f35"])
    cx, cz = polygon.centroid.coords[0]
    if p.get("bearing_deg") is not None:
        from math import radians

        b = radians(float(p["bearing_deg"]))
        d = (sin(b), -cos(b))
    else:
        gx = (ground(cx + 10, cz) - ground(cx - 10, cz)) / 20
        gz = (ground(cx, cz + 10) - ground(cx, cz - 10)) / 20
        length = hypot(gx, gz)
        if length < 1e-6:
            raise ValueError(f"{where}: flat ground needs a bearing_deg")
        d = (-gx / length, -gz / length)
    n = (-d[1], d[0])
    minx, minz, maxx, maxz = polygon.bounds
    reach = hypot(maxx - minx, maxz - minz)
    offsets = [(c[0] - cx) * n[0] + (c[1] - cz) * n[1] for c in polygon.exterior.coords]
    batches = {c: ([], []) for c in colors}
    k = 0
    o = min(offsets) + spacing / 2
    while o < max(offsets):
        line = LineString([(cx + n[0] * o - d[0] * reach, cz + n[1] * o - d[1] * reach),
                           (cx + n[0] * o + d[0] * reach, cz + n[1] * o + d[1] * reach)])
        cut = line.intersection(polygon)
        pieces = [] if cut.is_empty else list(cut.geoms) if hasattr(cut, "geoms") else [cut]
        for piece in pieces:
            if piece.geom_type != "LineString" or piece.length < 2 * step * 0.5:
                continue
            count = max(2, round(piece.length / step) + 1)
            vertices, faces = batches[colors[(k + (hash(round(o)) % 2)) % len(colors)]]
            first = len(vertices)
            for i in range(count):
                x, z = piece.interpolate(piece.length * i / (count - 1)).coords[0]
                y = ground(x, z)
                taper = 0.0 if 0 < i < count - 1 else 0.6
                vertices += [[_r(x - n[0] * width / 2), _r(y - 0.3), _r(z - n[1] * width / 2)],
                             [_r(x), _r(y + height * (1 - taper)), _r(z)],
                             [_r(x + n[0] * width / 2), _r(y - 0.3), _r(z + n[1] * width / 2)]]
            for i in range(count - 1):
                a, b = first + 3 * i, first + 3 * (i + 1)
                faces += [[a, b, b + 1], [a, b + 1, a + 1], [a + 1, b + 1, b + 2], [a + 1, b + 2, a + 2]]
        o += spacing
        k += 1
    for color, (vertices, faces) in batches.items():
        if faces:
            model.mesh(vertices, faces, color)
    if not any(f for _, f in batches.values()):
        raise ValueError(f"{where}: no rows fit in the ring")


# --- curtain wall -------------------------------------------------------------------------------------------------------
def curtain_wall(model, frame):
    where = f"curtain_wall {frame['id']}"
    p = frame.get("params") or {}
    ground = _ground(frame, where)
    line = _anchors(frame, _require(p, "line", where), where)
    height, thickness, sink = float(_require(p, "height_m", where)), float(p.get("thickness_m", 1.4)), float(p.get("sink_m", 1.0))
    top_rule = p.get("top", "inner")
    stone = list(p.get("stone") or ["#cfc9b6", "#c2bba6"])
    cap = p.get("cap", "#8d8878")
    course = float(p.get("course_m", 0.6))
    merlon = p.get("merlon")
    surfaces = _Surfaces()
    # sample the line every ~3 m
    samples = []
    for (ax, az), (bx, bz) in zip(line, line[1:]):
        length = hypot(bx - ax, bz - az)
        count = max(1, round(length / 3.0))
        for i in range(count):
            samples.append((ax + (bx - ax) * i / count, az + (bz - az) * i / count, (bx - ax) / length, (bz - az) / length))
    last = line[-1]
    ex, ez = samples[-1][2], samples[-1][3]
    samples.append((last[0], last[1], ex, ez))
    rows = []
    for x, z, dx, dz in samples:
        nx, nz = -dz, dx
        out = (x + nx * thickness / 2, z + nz * thickness / 2)
        inn = (x - nx * thickness / 2, z - nz * thickness / 2)
        gi, go = ground(*inn), ground(*out)
        base = {"inner": gi, "outer": go, "ground": ground(x, z)}[top_rule]
        rows.append((out, inn, go, gi, base + height, (nx, nz)))
    for i, (a, b) in enumerate(zip(rows, rows[1:])):
        color = stone[i % len(stone)]
        (oa, ia, goa, gia, ta, _), (ob, ib, gob, gib, tb, _) = a, b
        # outer face, inner face, top
        def quad(p0, p1, p2, p3, c):
            surfaces.face(c, [p0, p1, p2, p3])
        quad((oa[0], goa - sink, oa[1]), (ob[0], gob - sink, ob[1]), (ob[0], tb, ob[1]), (oa[0], ta, oa[1]), color)
        quad((ia[0], gia - sink, ia[1]), (ib[0], gib - sink, ib[1]), (ib[0], tb, ib[1]), (ia[0], ta, ia[1]), color)
        quad((oa[0], ta, oa[1]), (ob[0], tb, ob[1]), (ib[0], tb, ib[1]), (ia[0], ta, ia[1]), cap)
        # a lighter string course under the top and darker courses between: alternate shades by height
        steps = int((ta - min(goa, gia) + sink) // course)
        for s in range(1, steps, 2):
            y0, y1 = min(goa, gia) - sink + s * course, min(goa, gia) - sink + (s + 1) * course
            ya0, ya1 = min(y0, ta - 0.1), min(y1, ta - 0.1)
            if ya1 - ya0 < 0.05 or y0 < max(goa, gia) - 0.3:
                continue
            tone = stone[(i + s) % len(stone)]
            quad((oa[0] + 0.01 * rows[i][5][0], ya0, oa[1] + 0.01 * rows[i][5][1]), (ob[0] + 0.01 * rows[i + 1][5][0], ya0, ob[1] + 0.01 * rows[i + 1][5][1]),
                 (ob[0] + 0.01 * rows[i + 1][5][0], ya1, ob[1] + 0.01 * rows[i + 1][5][1]), (oa[0] + 0.01 * rows[i][5][0], ya1, oa[1] + 0.01 * rows[i][5][1]), tone)
    if merlon:
        every, mw, mh, md = (float(merlon.get(k, d)) for k, d in (("every_m", 2.2), ("width_m", 1.2), ("height_m", 1.0), ("depth_m", 0.9)))
        along = 0.0
        for (oa, ia, goa, gia, ta, na), (ob, ib, gob, gib, tb, nb) in zip(rows, rows[1:]):
            seg = hypot(ob[0] - oa[0], ob[1] - oa[1])
            t = (every - along) % every if along else 0.0
            while t + mw <= seg + 1e-6:
                for f0, f1 in ((t / seg, (t + mw) / seg),):
                    def at(f, side, y):
                        o, i2 = (oa, ia), (ob, ib)
                        px = o[0][0] + (i2[0][0] - o[0][0]) * f
                        pz = o[0][1] + (i2[0][1] - o[0][1]) * f
                        qx = o[1][0] + (i2[1][0] - o[1][0]) * f
                        qz = o[1][1] + (i2[1][1] - o[1][1]) * f
                        # side 0 = outer edge, 1 = depth md inwards from the outer edge
                        k = side * md / max(thickness, 1e-6)
                        return (px + (qx - px) * k, y, pz + (qz - pz) * k)
                    y0, y1 = ta + (tb - ta) * f0, ta + (tb - ta) * f1
                    pts = {(f, s): at(f, s, ta + (tb - ta) * f) for f in (f0, f1) for s in (0, 1)}
                    top = {k: (v[0], v[1] + mh, v[2]) for k, v in pts.items()}
                    c = stone[0]
                    surfaces.face(c, [pts[(f0, 0)], pts[(f1, 0)], top[(f1, 0)], top[(f0, 0)]])
                    surfaces.face(c, [pts[(f0, 1)], pts[(f1, 1)], top[(f1, 1)], top[(f0, 1)]])
                    surfaces.face(c, [pts[(f0, 0)], pts[(f0, 1)], top[(f0, 1)], top[(f0, 0)]])
                    surfaces.face(c, [pts[(f1, 0)], pts[(f1, 1)], top[(f1, 1)], top[(f1, 0)]])
                    surfaces.face(cap, [top[(f0, 0)], top[(f1, 0)], top[(f1, 1)], top[(f0, 1)]])
                t += every
            along = (along + seg) % every
    for color, (vertices, triangles) in surfaces.batches.items():
        model.mesh([[_r(v[0]), _r(v[1]), _r(v[2])] for v in vertices], triangles, color)


# --- covered walkway on arches --------------------------------------------------------------------------------------------
def arcaded_walkway(model, frame):
    where = f"arcaded_walkway {frame['id']}"
    p = frame.get("params") or {}
    ground = _ground(frame, where)
    (ax, az), (bx, bz) = _anchors(frame, _require(p, "line", where), where)
    length = hypot(bx - ax, bz - az)
    ux, uz = (bx - ax) / length, (bz - az) / length
    nx, nz = -uz, ux
    stations = sorted((float(s), float(h)) for s, h in _require(p, "eave_m", where))

    def eave(s):
        if s <= stations[0][0]:
            return stations[0][1]
        for (s0, h0), (s1, h1) in zip(stations, stations[1:]):
            if s <= s1:
                return h0 + (h1 - h0) * (s - s0) / (s1 - s0)
        return stations[-1][1]

    half = float(p.get("wall_width_m", 1.4)) / 2
    bay, pier = float(p.get("bay_m", 5.4)), float(p.get("pier_m", 1.4))
    gallery = float(p.get("gallery_m", 2.0))
    roof = _require(p, "roof", where)
    rise, roof_half = float(roof.get("rise_m", 2.6)), float(roof.get("half_width_m", 3.0))
    wall, timber = p.get("wall", "#e6e2d4"), p.get("timber", "#4a382c")
    opening, arch_color = p.get("opening", "#2c2623"), p.get("arch_color", "#d9d4c4")
    tile, tile_alt = roof.get("color", "#7a5a4a"), roof.get("alt", roof.get("color", "#7a5a4a"))
    course = float(roof.get("course_m", 0.5))
    min_opening = float(p.get("min_opening_m", 2.8))
    surfaces = _Surfaces()

    def at(s, side, y):
        return (ax + ux * s + nx * side, y, az + uz * s + nz * side)

    def g(s, side=0.0):
        x, _, z = at(s, side, 0)
        return ground(x, z)

    def eave_y(s):
        return g(s) + eave(s)

    def wall_top(s):
        return eave_y(s) - gallery

    def polygon_face(side, outline, color):
        poly = Polygon(outline).buffer(0)
        for tri in constrained_delaunay_triangles(poly).geoms:
            surfaces.face(color, [at(t, side, y) for t, y in list(tri.exterior.coords)[:-1]])

    segments = 8
    start = 0.0
    while start < length - 0.01:
        end = min(start + bay, length)
        a0, a1 = (start + pier / 2, end - pier / 2) if end - start > pier + 1.5 else (start, end)
        mid, width = (a0 + a1) / 2, a1 - a0
        crown = wall_top(mid) - 0.9
        arch = width > 1.5 and crown - g(mid) > min_opening
        for side in (-half, half):
            bottom = lambda t, side=side: g(t, side) - 1.0
            if arch:
                r = width / 2
                spring = crown - r
                curve = [(mid + r * cos(pi - pi * k / segments), spring + r * sin(pi * k / segments)) for k in range(segments + 1)]
                outline = [(start, bottom(start)), (a0, bottom(a0))] + curve + [(a1, bottom(a1)), (end, bottom(end)), (end, wall_top(end)), (start, wall_top(start))]
            else:
                outline = [(start, bottom(start)), (end, bottom(end)), (end, wall_top(end)), (start, wall_top(start))]
            polygon_face(side, outline, wall)
        if arch:
            for k in range(segments):
                (t0, y0), (t1, y1) = curve[k], curve[k + 1]
                surfaces.face(arch_color, [at(t0, -half, y0), at(t1, -half, y1), at(t1, half, y1), at(t0, half, y0)])
            for t in (a0, a1):
                surfaces.face(wall, [at(t, -half, g(t) - 1.0), at(t, half, g(t) - 1.0), at(t, half, spring), at(t, -half, spring)])
        start = end
    # the gallery: a dark timber band with slits on both faces, and the floor under it
    n = max(1, round(length / 2.0))
    for i in range(n):
        t0, t1 = length * i / n, length * (i + 1) / n
        for sgn in (-1, 1):
            side = sgn * (half + 0.15)
            surfaces.face(timber, [at(t0, side, wall_top(t0)), at(t1, side, wall_top(t1)), at(t1, side, eave_y(t1)), at(t0, side, eave_y(t0))])
            if i % 2 == 0:
                o0, o1 = t0 + 0.35 * (t1 - t0), t1 - 0.35 * (t1 - t0)
                lift = side + sgn * 0.02
                surfaces.face(opening, [at(o0, lift, eave_y(o0) - gallery * 0.8), at(o1, lift, eave_y(o1) - gallery * 0.8),
                                        at(o1, lift, eave_y(o1) - gallery * 0.35), at(o0, lift, eave_y(o0) - gallery * 0.35)])
        surfaces.face(timber, [at(t0, -half - 0.15, wall_top(t0)), at(t1, -half - 0.15, wall_top(t1)), at(t1, half + 0.15, wall_top(t1)), at(t0, half + 0.15, wall_top(t0))])
    # the roof: two slopes of tile courses from the eaves to the ridge, closed by a gable at each end
    rows = max(1, round(hypot(roof_half, rise) / course))
    for sgn in (-1, 1):
        for r in range(rows):
            f0, f1 = r / rows, (r + 1) / rows
            color = tile_alt if r % 2 else tile
            for i in range(n):
                t0, t1 = length * i / n, length * (i + 1) / n
                surfaces.face(color, [at(t0, sgn * roof_half * (1 - f0), eave_y(t0) - 0.4 + (rise + 0.4) * f0), at(t1, sgn * roof_half * (1 - f0), eave_y(t1) - 0.4 + (rise + 0.4) * f0),
                                      at(t1, sgn * roof_half * (1 - f1), eave_y(t1) - 0.4 + (rise + 0.4) * f1), at(t0, sgn * roof_half * (1 - f1), eave_y(t0) - 0.4 + (rise + 0.4) * f1)])
    for t in (0.0, length):
        surfaces.face(timber, [at(t, -roof_half, eave_y(t) - 0.4), at(t, roof_half, eave_y(t) - 0.4), at(t, 0, eave_y(t) + rise)])
    for color, (vertices, triangles) in surfaces.batches.items():
        model.mesh([[_r(v[0]), _r(v[1]), _r(v[2])] for v in vertices], triangles, color)
    from .landmark_generic import _declare_body

    _declare_body(model, 4.0, dict(kind="flat", height_m=0))
