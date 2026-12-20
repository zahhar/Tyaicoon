# SPDX-License-Identifier: GPL-3.0-or-later
"""Generic, data-driven church silhouettes: tiered towers and domes on drums.

Every dimension, colour, tier plan and cap kind comes from the architecture entry's `params`; nothing here is specific
to one city. A recipe replaces the target building, so it can also draw the building's body (`params.body`): walls on
the mapped footprint with a flat, gable or hip roof over the footprint's oriented rectangle.

Local frame (harness/architecture.py): metres, x east, z south, y up from the footprint's ground. Anchors named in the
entry give tower and dome positions; without one a part stands on the footprint centroid (the frame origin).
"""

from math import asin, atan2, cos, hypot, pi, sin

from shapely.geometry import Polygon
from shapely.geometry.polygon import orient

from .gabled_hall import hall_recipe
from .landmark_next import _Surfaces

SINK_M = 1.5  # walls and towers that start at ground level reach this far below it, as other recipes do
PLAN_SIDES = {"square": 4, "octagon": 8}
CAP_KINDS = {"spire", "cone", "pyramid", "dome", "onion", "lantern", "baroque", "flat"}
DOME_PROFILES = {"hemisphere", "onion", "pointed"}
ROOF_KINDS = {"flat", "gable", "hip"}
EXTENT_KEYS = {"start_m", "end_m", "width_m", "offset_m"}
FRONT_TOPS = {"flat", "pediment", "stepped", "curved"}


def _require(mapping, key, where):
    if key not in mapping:
        raise ValueError(f"{where}: missing '{key}'")
    return mapping[key]


def _orientation(ring):
    """Angle of the long side of the footprint's oriented rectangle (radians, local x towards local z)."""
    rectangle = list(Polygon(ring).minimum_rotated_rectangle.exterior.coords)
    sides = [(rectangle[i], rectangle[i + 1]) for i in range(4)]
    (ax, az), (bx, bz) = max(sides, key=lambda s: hypot(s[1][0] - s[0][0], s[1][1] - s[0][1]))
    return atan2(bz - az, bx - ax), rectangle[:4]


def _position(frame, spec, where):
    at = spec.get("at")
    if at is None:
        return 0.0, 0.0
    if at not in frame["anchors"]:
        raise ValueError(f"{where}: unknown anchor '{at}'")
    return tuple(frame["anchors"][at])


def _yaw(frame, spec):
    """Model yaw (rotation about y, as `_Side.yaw`) from `yaw_deg` or the footprint's long side."""
    if "yaw_deg" in spec:
        return -spec["yaw_deg"] * pi / 180
    angle, _ = _orientation(frame["ring"])
    return -angle


def _prism_radius(plan, width):
    """Circumradius of a regular plan whose across-flats width is `width` (round: radius)."""
    sides = PLAN_SIDES.get(plan)
    return width / 2 if sides is None else width / (2 * cos(pi / sides))


def _plan(plan, where, round_sides):
    if plan == "round":
        return round_sides, 0.0
    if plan not in PLAN_SIDES:
        raise ValueError(f"{where}: plan must be square, octagon or round, got {plan!r}")
    sides = PLAN_SIDES[plan]
    return sides, pi / sides  # turn a vertex-first regular polygon so its flats face the axes


def _cap(model, x, z, y, width, yaw, cap, where, round_sides):
    """Draw a cap of `kind` standing on level y over a plan of `width`; return its top level."""
    kind = _require(cap, "kind", where)
    if kind not in CAP_KINDS:
        raise ValueError(f"{where}: cap kind must be one of {sorted(CAP_KINDS)}, got {kind!r}")
    height, color = float(_require(cap, "height_m", where)), _require(cap, "color", where)
    support, width = width, float(cap.get("width_m", width))
    r = width / 2
    # A shell wider than what it stands on is a closed hemisphere (an eave), not a sphere whose lower half would
    # hang below the support in a sawtooth; a shell no wider stays the sphere it always was.
    overhang = width > support + 1e-6
    if kind == "flat":
        return y
    if kind in {"spire", "cone", "pyramid"}:
        sides = 4 if kind == "pyramid" else int(cap.get("sides", 8))
        turn = pi / 4 if kind == "pyramid" else pi / sides
        model.cylinder(
            (x, y + height / 2, z),
            0,
            _prism_radius("square", width) if kind == "pyramid" else r,
            height,
            color,
            sides=sides,
            yaw=yaw + turn,
        )
        return y + height
    if kind == "dome":
        _shell(model, x, y, z, width, height, color, round_sides, overhang)
        return y + height
    if kind == "onion":
        _onion(model, x, z, y, r, height, color, round_sides)
        return y + height
    if kind == "lantern":
        # A short open lantern on a dome: dome (45 %), lantern drum (30 %), small dome (25 %).
        _shell(model, x, y, z, width, 0.45 * height, color, round_sides, overhang)
        lantern_color = cap.get("lantern_color", color)
        model.cylinder(
            (x, y + 0.45 * height + 0.15 * height, z),
            0.25 * width,
            0.25 * width,
            0.3 * height,
            lantern_color,
            sides=8,
            yaw=yaw + pi / 8,
        )
        model.sphere((x, y + 0.75 * height, z), (0.5 * width, 0.5 * height, 0.5 * width), color, sides=12)
        return y + height
    # baroque: a bell-shaped helm (35 %), an open lantern (30 %) and a small onion (35 %)
    _shell(model, x, y, z, width, 0.35 * height, color, round_sides, overhang)
    lantern_color = cap.get("lantern_color", color)
    model.cylinder(
        (x, y + 0.35 * height + 0.15 * height, z),
        0.22 * width,
        0.22 * width,
        0.3 * height,
        lantern_color,
        sides=8,
        yaw=yaw + pi / 8,
    )
    _onion(model, x, z, y + 0.65 * height, 0.24 * width, 0.35 * height, color, 12)
    return y + height


def _shell(model, x, y, z, width, rise, color, sides, overhang):
    """A dome shell of `rise` on level y: a sphere centred there, or with an overhang a closed hemisphere mesh of
    `sides` around and max(3, sides // 4) rings (sides × rings + 2 vertices)."""
    if not overhang:
        model.sphere((x, y, z), (width, 2 * rise, width), color, sides=sides)
        return
    rings, r = max(3, sides // 4), width / 2
    vertices = [(x, y, z)]
    for i in range(rings):
        lat = pi / 2 * i / rings
        vertices += [
            (
                x + r * cos(lat) * sin(2 * pi * j / sides),
                y + rise * sin(lat),
                z + r * cos(lat) * cos(2 * pi * j / sides),
            )
            for j in range(sides)
        ]
    vertices.append((x, y + rise, z))
    top, faces = len(vertices) - 1, []
    ring = lambda i, j: 1 + i * sides + j % sides  # noqa: E731
    for j in range(sides):
        faces.append((0, ring(0, j + 1), ring(0, j)))
        for i in range(rings - 1):
            faces += [
                (ring(i, j), ring(i, j + 1), ring(i + 1, j + 1)),
                (ring(i, j), ring(i + 1, j + 1), ring(i + 1, j)),
            ]
        faces.append((ring(rings - 1, j), ring(rings - 1, j + 1), top))
    model.mesh(vertices, faces, color)


def _hollow(model, x, z, low, high, outer, inner, sides, color):
    """A round wall ring open at the middle: outer and inner walls and a flat top between them (a drum around a
    lower court or platform, a gasholder frame, an arena rim). The body or a lower tier closes the middle."""
    vertices = [
        (x + r * sin(2 * pi * j / sides), y, z + r * cos(2 * pi * j / sides))
        for r, y in ((outer, low), (outer, high), (inner, low), (inner, high))
        for j in range(sides)
    ]
    ob, ot, ib, it = ((lambda k: lambda j: k * sides + j % sides)(k) for k in range(4))
    faces = []
    for j in range(sides):
        faces += [(ob(j), ob(j + 1), ot(j + 1)), (ob(j), ot(j + 1), ot(j))]
        faces += [(ib(j), it(j + 1), ib(j + 1)), (ib(j), it(j), it(j + 1))]
        faces += [(ot(j), ot(j + 1), it(j + 1)), (ot(j), it(j + 1), it(j))]
    model.mesh(vertices, faces, color)


def _onion(model, x, z, y, r, height, color, round_sides):
    model.sphere((x, y + 0.3 * height, z), (2.24 * r, 0.6 * height, 2.24 * r), color, sides=round_sides)
    model.cylinder((x, y + 0.75 * height, z), 0, 0.55 * r, 0.5 * height, color, sides=8)


def _finial(model, x, z, y, finial):
    if not finial:
        return y
    height, color = float(finial["height_m"]), finial["color"]
    model.beam((x, y, z), (x, y + height, z), float(finial.get("radius_m", 0.08)), color, sides=4)
    if finial.get("orb_m"):
        orb = float(finial["orb_m"])
        model.sphere((x, y + 0.2 * height, z), (orb, orb, orb), color, sides=8)
    if finial.get("cross"):
        arm = height * 0.4
        model.box((x, y + 0.72 * height, z), (arm, 0.1, 0.1), color, yaw=float(finial.get("cross_yaw", 0)))
    return y + height


def _tier_openings(model, x, z, low, high, radius_flat, sides, turn, yaw, openings):
    """Dark recesses centred on each face of a regular tier, or on `count` evenly spaced faces (a round plan's)."""
    width, height = float(openings["width_m"]), float(openings["height_m"])
    level = low + float(openings.get("sill_m", (high - low - height) / 2)) + height / 2
    count = int(openings.get("count", 0))
    faces = sorted({round(i * sides / count) % sides for i in range(count)}) if count else range(sides)
    for k in faces:
        # three.js places vertex k at angle 2πk/n from +z, turning towards +x; face k lies between k and k+1.
        angle = 2 * pi * (k + 0.5) / sides + turn + yaw
        fx, fz = sin(angle), cos(angle)
        cx, cz = x + fx * (radius_flat + 0.03), z + fz * (radius_flat + 0.03)
        model.box((cx, level, cz), (width, height, 0.12), openings["color"], yaw=angle)


def _courses(model, x, z, low, high, r_low, r_high, sides, turn, courses, where):
    """Rows of rubble on a round or polygonal tier: every face of the prism gets one stone per row, in a random shade of
    `colors` and a random row height of `min_m` to `max_m`; the gaps between rows show the tier's own (darker) colour.

    {"colors": ["#b8b09c", ...], "seed"?: 1, "min_m"?: 0.35, "max_m"?: 0.8, "step_m"?: 0.03 (how far the stones stand out)}.
    """
    from .landmark_sections import _outward
    from .landmark_tower import _random

    colors = list(courses.get("colors") or [])
    if not colors:
        raise ValueError(f"{where}: courses need a list of colors")
    draw = _random(courses.get("seed", 1))
    low_m, high_m = float(courses.get("min_m", 0.35)), float(courses.get("max_m", 0.8))
    out = float(courses.get("step_m", 0.03))
    surfaces = _Surfaces()
    angle = lambda k: 2 * pi * k / sides + turn
    radius = lambda y: r_low + (r_high - r_low) * (y - low) / ((high - low) or 1) + out
    y = max(low, 0.0)
    while y < high - 0.05:
        height = min(low_m + (high_m - low_m) * draw(), high - y)
        for k in range(sides):
            a0, a1 = angle(k), angle(k + 1)
            r0, r1 = radius(y), radius(y + height)
            points = [
                (x + r0 * sin(a0), y + 0.02, z + r0 * cos(a0)),
                (x + r0 * sin(a1), y + 0.02, z + r0 * cos(a1)),
                (x + r1 * sin(a1), y + height - 0.02, z + r1 * cos(a1)),
                (x + r1 * sin(a0), y + height - 0.02, z + r1 * cos(a0)),
            ]
            mid = (a0 + a1) / 2
            surfaces.face(colors[int(draw() * len(colors)) % len(colors)], _outward(points, (sin(mid), 0.0, cos(mid))))
        y += height
    surfaces.finish(model)


def _timber(model, x, z, low, high, radius, sides, turn, timber, where):
    """Half-timbering on a polygonal tier: posts at the corners and in the middle of each face, rails along the top and the foot,
    and two braces from the corners up to the middle post, as beams just outside the wall.

    {"color": "#8d3a2e", "radius_m"?: 0.11, "inset_m"?: 0.06}; `radius` is the circumradius of the plan."""
    if sides < 3:
        raise ValueError(f"{where}: timber needs a polygonal plan")
    color = timber["color"]
    r = float(timber.get("radius_m", 0.11))
    out = float(timber.get("inset_m", 0.06))
    corner = lambda k: (x + (radius + out) * sin(2 * pi * k / sides + turn), z + (radius + out) * cos(2 * pi * k / sides + turn))  # noqa: E731
    for k in range(sides):
        (ax, az), (bx, bz) = corner(k), corner(k + 1)
        mx, mz = (ax + bx) / 2, (az + bz) / 2
        model.beam((ax, low, az), (ax, high, az), r * 1.2, color, sides=4)
        model.beam((mx, low, mz), (mx, high, mz), r, color, sides=4)
        model.beam((ax, low + 0.12, az), (bx, low + 0.12, bz), r, color, sides=4)
        model.beam((ax, high - 0.12, az), (bx, high - 0.12, bz), r, color, sides=4)
        model.beam((ax, low + 0.12, az), (mx, high - 0.12, mz), r * 0.8, color, sides=4)
        model.beam((bx, low + 0.12, bz), (mx, high - 0.12, mz), r * 0.8, color, sides=4)


def _pitched(surfaces, a, b, c, d, eave_m, top_m, kind, roof_color, end_color):
    """Gable or hip roof over the rectangle a-b-c-d (a→b and d→c run along the ridge)."""
    mid_ad = ((a[0] + d[0]) / 2, (a[1] + d[1]) / 2)
    mid_bc = ((b[0] + c[0]) / 2, (b[1] + c[1]) / 2)
    if kind == "gable":
        r0, r1 = mid_ad, mid_bc
    else:
        inset = min(hypot(d[0] - a[0], d[1] - a[1]) / 2, hypot(b[0] - a[0], b[1] - a[1]) / 2)
        ux, uz = (b[0] - a[0]), (b[1] - a[1])
        length = hypot(ux, uz)
        ux, uz = ux / length * inset, uz / length * inset
        r0, r1 = (mid_ad[0] + ux, mid_ad[1] + uz), (mid_bc[0] - ux, mid_bc[1] - uz)
    eave = lambda p: (p[0], eave_m, p[1])  # noqa: E731
    ridge = lambda p: (p[0], top_m, p[1])  # noqa: E731
    surfaces.face(roof_color, [eave(a), eave(b), ridge(r1), ridge(r0)])
    surfaces.face(roof_color, [eave(c), eave(d), ridge(r0), ridge(r1)])
    end_color = roof_color if kind == "hip" else end_color
    surfaces.face(end_color, [eave(d), eave(a), ridge(r0)])
    surfaces.face(end_color, [eave(b), eave(c), ridge(r1)])


def _long_first(corners, ridge="long"):
    a, b, c, d = corners
    if hypot(b[0] - a[0], b[1] - a[1]) < hypot(c[0] - b[0], c[1] - b[1]):
        a, b, c, d = b, c, d, a  # a→b is a long side
    if ridge == "short":
        a, b, c, d = b, c, d, a
    return a, b, c, d


def _declare_body(model, height, roof):
    massing = getattr(model, "massing", None)
    if massing is not None:
        rise = float(roof.get("height_m", 0)) if roof.get("kind", "flat") != "flat" else 0.0
        massing["body"] = dict(height_m=height, roof=roof.get("kind", "flat"), rise_m=rise)


def _declare_vertical(model, **vertical):
    massing = getattr(model, "massing", None)
    if massing is not None:
        massing.setdefault("verticals", []).append(vertical)


def _body(model, frame, body, where, params=None):
    """Walls on the footprint and a roof over its oriented rectangle, or over a nave of its own extent.

    Without `roof.start_m/end_m/width_m/offset_m`, `front` or `wings` the body is exactly as before: the walls of the
    whole footprint at one height and the roof over its oriented rectangle. With them see `_nave_body`.
    """
    height, color = float(_require(body, "height_m", where)), _require(body, "color", where)
    roof = body.get("roof", {"kind": "flat", "color": color})
    kind = roof.get("kind", "flat")
    if kind not in ROOF_KINDS:
        raise ValueError(f"{where}: roof kind must be flat, gable or hip, got {kind!r}")
    _declare_body(model, height, roof)
    if "front" in body or "wings" in body or EXTENT_KEYS & set(roof):
        _nave_body(model, frame, body, where, params or {})
        return
    surfaces = _Surfaces()
    ring = frame["ring"]
    if kind == "flat":
        surfaces.prism(ring, -SINK_M, height, color, _require(roof, "color", where))
        surfaces.finish(model)
        return
    surfaces.prism(ring, -SINK_M, height, color, color)  # closed at the eaves under the pitched roof
    rise, roof_color = float(_require(roof, "height_m", where)), _require(roof, "color", where)
    _, corners = _orientation(ring)
    a, b, c, d = _long_first(corners, roof.get("ridge", "long"))
    _pitched(surfaces, a, b, c, d, height, height + rise, kind, roof_color, roof.get("gable_color", color))
    surfaces.finish(model)


class _Axis:
    """The nave axis: s along the ridge from the front end inwards, c across it (positive to the right of a viewer
    facing the front). The front end is the end of the oriented rectangle nearer the `front.at` anchor(s), else the
    mean of the tower anchors, else the rectangle's first short side."""

    def __init__(self, frame, body, params, where):
        ring = frame["ring"]
        _, corners = _orientation(ring)
        a, b, c, d = _long_first(corners, body.get("roof", {}).get("ridge", "long"))
        mid_ad = ((a[0] + d[0]) / 2, (a[1] + d[1]) / 2)
        mid_bc = ((b[0] + c[0]) / 2, (b[1] + c[1]) / 2)
        self.length = hypot(mid_bc[0] - mid_ad[0], mid_bc[1] - mid_ad[1])
        self.width = hypot(d[0] - a[0], d[1] - a[1])
        front, back = mid_ad, mid_bc
        names = (body.get("front") or {}).get("at") or [
            t["at"] for t in params.get("towers") or [] if t.get("at")
        ]
        names = [names] if isinstance(names, str) else list(names)
        if names:
            points = [_position(frame, {"at": name}, where + " front") for name in names]
            px, pz = sum(p[0] for p in points) / len(points), sum(p[1] for p in points) / len(points)
            if hypot(px - mid_bc[0], pz - mid_bc[1]) < hypot(px - mid_ad[0], pz - mid_ad[1]):
                front, back = mid_bc, mid_ad
        self.fx, self.fz = front
        self.ux, self.uz = (back[0] - front[0]) / self.length, (back[1] - front[1]) / self.length
        self.vx, self.vz = -self.uz, self.ux
        self.yaw = atan2(-self.vz, self.vx)  # a box's local x runs across the nave, its local z along it

    def xz(self, s, c):
        return (self.fx + self.ux * s + self.vx * c, self.fz + self.uz * s + self.vz * c)

    def at(self, s, c, y):
        x, z = self.xz(s, c)
        return (x, y, z)

    def rectangle(self, s0, s1, c0, c1):
        return [self.xz(s0, c0), self.xz(s1, c0), self.xz(s1, c1), self.xz(s0, c1)]


def _polygons(geometry):
    if geometry.is_empty:
        return []
    return list(geometry.geoms) if hasattr(geometry, "geoms") else [geometry]


def _nave_body(model, frame, body, where, params):
    """A nave with its own roof extent, a front wall and lower wings.

    roof: {"kind", "height_m", "color", "gable_color"?, "ridge"?, "start_m"?: 0, "end_m"?: 0, "width_m"?: rectangle
    width, "offset_m"?: 0}: the pitched roof covers s ∈ [start, length − end] and the given width about the offset;
    start it behind the front towers so they stand clear of it. The nave walls are the footprint inside
    s ∈ [0, length − end] and that width, at `height_m`. Every other substantial piece of the footprint is a wing:
    `wings`: {"height_m"?: body height, "color"?: body colour, "roof"?: {"kind": "flat"|"gable"|"hip", "color",
    "height_m"}} (each piece pitched over its own oriented rectangle). A small dome or tower over a wing is a
    `towers` entry of its own.
    front: {"height_m", "color", "depth_m"?: 2, "setback_m"?: 0, "width_m"?: roof width, "offset_m"?: roof offset,
    "top": {"kind": "flat"|"pediment"|"stepped"|"curved", "height_m", "color"?, "width_m"?, "steps"?: 3,
    "segments"?: 8}?, "openings": [{"width_m", "height_m", "sill_m", "across_m": [..], "color"}]?}: a wall across
    the nave at the front end, from the ground (sunk) to `height_m`, crowned by its top profile.
    """
    height, color = float(body["height_m"]), body["color"]
    roof = body.get("roof", {"kind": "flat", "color": color})
    kind = roof.get("kind", "flat")
    axis = _Axis(frame, body, params, where)
    start, end = float(roof.get("start_m", 0)), float(roof.get("end_m", 0))
    width, offset = float(roof.get("width_m", axis.width)), float(roof.get("offset_m", 0))
    if not 0 <= start < axis.length - end:
        raise ValueError(f"{where}: roof start_m and end_m leave no nave on a {axis.length:.1f} m axis")
    c0, c1 = offset - width / 2, offset + width / 2
    footprint = Polygon(frame["ring"]).buffer(0)
    nave_cut = Polygon(axis.rectangle(-1.0, axis.length - end, c0, c1))
    sign = 1 if Polygon(frame["ring"]).exterior.is_ccw else -1
    wings = [
        p for p in _polygons(footprint.difference(nave_cut)) if p.area >= 1.0 and not p.buffer(-0.4).is_empty
    ]
    nave = footprint
    for wing in wings:
        nave = nave.difference(wing)
    surfaces = _Surfaces()
    top_color = color if kind != "flat" else _require(roof, "color", where)
    for piece in _polygons(nave):
        if piece.area >= 0.5:
            surfaces.prism(list(orient(piece, sign=sign).exterior.coords), -SINK_M, height, color, top_color)
    if kind != "flat":
        rise, roof_color = float(_require(roof, "height_m", where)), _require(roof, "color", where)
        a, b, c, d = axis.rectangle(start, axis.length - end, c0, c1)
        _pitched(
            surfaces, a, b, c, d, height, height + rise, kind, roof_color, roof.get("gable_color", color)
        )
    wing_spec = body.get("wings") or {}
    w_height, w_color = float(wing_spec.get("height_m", height)), wing_spec.get("color", color)
    w_roof = wing_spec.get("roof", {"kind": "flat", "color": w_color})
    w_kind = w_roof.get("kind", "flat")
    if w_kind not in ROOF_KINDS:
        raise ValueError(f"{where} wings: roof kind must be flat, gable or hip, got {w_kind!r}")
    for piece in wings:
        ring = list(orient(piece, sign=sign).exterior.coords)
        if w_kind == "flat":
            surfaces.prism(ring, -SINK_M, w_height, w_color, _require(w_roof, "color", where + " wings"))
            continue
        surfaces.prism(ring, -SINK_M, w_height, w_color, w_color)
        rise = float(_require(w_roof, "height_m", where + " wings"))
        corners = list(piece.minimum_rotated_rectangle.exterior.coords)[:4]
        a, b, c, d = _long_first(corners, w_roof.get("ridge", "long"))
        _pitched(
            surfaces,
            a,
            b,
            c,
            d,
            w_height,
            w_height + rise,
            w_kind,
            w_roof["color"],
            w_roof.get("gable_color", w_color),
        )
    if front := body.get("front"):
        _front(model, surfaces, axis, front, width, offset, where + " front")
    surfaces.finish(model)


def _front(model, surfaces, axis, front, nave_width, nave_offset, where):
    height, color = float(_require(front, "height_m", where)), _require(front, "color", where)
    depth, s0 = float(front.get("depth_m", 2.0)), float(front.get("setback_m", 0))
    width, offset = float(front.get("width_m", nave_width)), float(front.get("offset_m", nave_offset))
    x, z = axis.xz(s0 + depth / 2, offset)
    model.box((x, (height - SINK_M) / 2, z), (width, height + SINK_M, depth), color, yaw=axis.yaw)
    if top := front.get("top"):
        t_kind = _require(top, "kind", where + " top")
        if t_kind not in FRONT_TOPS:
            raise ValueError(f"{where}: top kind must be one of {sorted(FRONT_TOPS)}, got {t_kind!r}")
        rise, t_color = float(_require(top, "height_m", where + " top")), top.get("color", color)
        t_width = float(top.get("width_m", width))
        if t_kind == "stepped":
            steps = int(top.get("steps", 3))
            for k in range(steps):
                w = t_width * (steps - k) / steps
                x, z = axis.xz(s0 + depth / 2, offset)
                model.box(
                    (x, height + (k + 0.5) * rise / steps, z), (w, rise / steps, depth), t_color, yaw=axis.yaw
                )
        elif t_kind in {"pediment", "curved"}:
            n = 1 if t_kind == "pediment" else int(top.get("segments", 8))
            if t_kind == "pediment":
                outline = [
                    (offset - t_width / 2, height),
                    (offset, height + rise),
                    (offset + t_width / 2, height),
                ]
            else:
                outline = [
                    (offset - t_width / 2 * cos(pi * k / n), height + rise * sin(pi * k / n))
                    for k in range(n + 1)
                ]
            for s in (s0, s0 + depth):
                surfaces.face(t_color, [axis.at(s, c, y) for c, y in outline])
            for (ca, ya), (cb, yb) in zip(outline, outline[1:]):
                surfaces.face(
                    t_color,
                    [
                        axis.at(s0, ca, ya),
                        axis.at(s0, cb, yb),
                        axis.at(s0 + depth, cb, yb),
                        axis.at(s0 + depth, ca, ya),
                    ],
                )
    openings = front.get("openings") or []
    for row in [openings] if isinstance(openings, dict) else openings:
        w, h, sill = float(row["width_m"]), float(row["height_m"]), float(row.get("sill_m", 0))
        for across in row.get("across_m", [0]):
            x, z = axis.xz(s0 - 0.04, offset + float(across))
            model.box((x, sill + h / 2, z), (w, h, 0.12), row["color"], yaw=axis.yaw)


def tiered_tower(model, frame):
    """One or more towers of stacked tiers with a cap and a finial, optionally on a body.

    params: {"body": {...}?, "towers": [{"at": anchor?, "base_m": 0, "yaw_deg"?: ..., "tiers": [...], "cap": {...},
    "finial": {...}?}], plus any tower key at the top level as a default for every tower}.
    A tier: {"plan": "square"|"octagon"|"round", "width_m", "height_m", "color", "top_width_m"?,
    "cornice": {"height_m", "overhang_m", "color"}?, "openings": {"width_m", "height_m", "color", "sill_m"?}?,
    "inner_width_m"?: a round ring open in the middle, e.g. a drum's rim around a lower platform (cap "flat"),
    "courses": {"colors": [...], "seed"?, "min_m"?, "max_m"?}?: rows of rubble stones of random shade over the tier,
    "timber": {"color", "radius_m"?}?: half-timbering (posts, rails, braces) on a polygonal tier}.
    """
    params = frame.get("params") or {}
    where = f"tiered_tower {frame['id']}"
    if body := params.get("body"):
        _body(model, frame, body, where + " body", params)
    _towers(model, frame, params, where)
    if params.get("domes"):
        _domes(model, frame, params, where)


def domed_drum(model, frame):
    """One or more domes on drums, with optional ribs, lantern, crown and finial, optionally on a body and with towers.

    params: {"body": {...}?, "domes": [{"at": anchor?, "base_m", "drum": {"plan": "round"|"octagon", "width_m",
    "height_m", "color"}, "dome": {"profile": "hemisphere"|"onion"|"pointed", "height_m", "color",
    "ribs": {"count", "color", "segments"?}?}, "lantern": {"width_m", "height_m", "color", "cap": {...}?}?,
    "crown": {"height_m", "width_m", "arches", "color", "orb_m"?}?, "finial": {...}?}], "towers": [...]?} with towers
    as in tiered_tower, for a church with both.
    """
    params = frame.get("params") or {}
    where = f"domed_drum {frame['id']}"
    if body := params.get("body"):
        _body(model, frame, body, where + " body", params)
    _domes(model, frame, params, where)
    if params.get("towers"):
        _towers(model, frame, params, where)


def _towers(model, frame, params, where):
    defaults = {k: v for k, v in params.items() if k in {"tiers", "cap", "finial", "base_m", "yaw_deg", "at"}}
    towers = params.get("towers") or [{}]
    round_sides = int(params.get("round_sides", 16))
    for index, own in enumerate(towers):
        tower = {**defaults, **own}
        label = f"{where} tower {index}"
        tiers = _require(tower, "tiers", label)
        if not tiers:
            raise ValueError(f"{label}: at least one tier")
        x, z = _position(frame, tower, label)
        yaw = _yaw(frame, tower)
        level = float(tower.get("base_m", 0))
        for number, tier in enumerate(tiers):
            tier_where = f"{label} tier {number}"
            sides, turn = _plan(_require(tier, "plan", tier_where), tier_where, round_sides)
            width, height = (
                float(_require(tier, "width_m", tier_where)),
                float(_require(tier, "height_m", tier_where)),
            )
            top_width = float(tier.get("top_width_m", width))
            low = level - SINK_M if number == 0 and level == 0 else level
            high = level + height
            if "inner_width_m" in tier:
                inner = float(tier["inner_width_m"])
                if tier["plan"] != "round" or not 0 < inner < min(width, top_width) or "openings" in tier:
                    raise ValueError(f"{tier_where}: inner_width_m needs a round plan, a smaller width and no openings")
                _hollow(model, x, z, low, high, top_width / 2, inner / 2, sides, tier["color"])
                level, last_width = high, top_width
                continue
            model.cylinder(
                (x, (low + high) / 2, z),
                _prism_radius(tier["plan"], top_width),
                _prism_radius(tier["plan"], width),
                high - low,
                _require(tier, "color", tier_where),
                sides=sides,
                yaw=yaw + turn,
            )
            if courses := tier.get("courses"):
                _courses(model, x, z, low, high, _prism_radius(tier["plan"], width), _prism_radius(tier["plan"], top_width),
                         sides, yaw + turn, courses, tier_where)
            if timber := tier.get("timber"):
                _timber(model, x, z, level, high, _prism_radius(tier["plan"], top_width), sides, yaw + turn, timber, tier_where)
            if openings := tier.get("openings"):
                if tier["plan"] == "round" and not openings.get("count"):
                    raise ValueError(f"{tier_where}: openings on a round plan need a count")
                flat = min(width, top_width) / 2 * (cos(pi / sides) if tier["plan"] == "round" else 1)
                _tier_openings(model, x, z, level, high, flat, sides, turn, yaw, openings)
            if cornice := tier.get("cornice"):
                c_height = float(cornice["height_m"])
                c_width = top_width + 2 * float(cornice.get("overhang_m", 0.2))
                model.cylinder(
                    (x, high - c_height / 2, z),
                    _prism_radius(tier["plan"], c_width),
                    _prism_radius(tier["plan"], c_width),
                    c_height,
                    cornice["color"],
                    sides=sides,
                    yaw=yaw + turn,
                )
            level, last_width = high, top_width
        cap = _require(tower, "cap", label)
        # A square pyramid already applies the corner turn in _cap.
        cap_yaw = yaw if cap.get("kind") == "pyramid" else yaw + turn
        level = _cap(model, x, z, level, last_width, cap_yaw, cap, label, round_sides)
        _declare_vertical(
            model,
            x=x,
            z=z,
            plan=tiers[0]["plan"],
            width_m=float(tiers[0]["width_m"]),
            base_m=float(tower.get("base_m", 0)),
            top_m=level,
            top=cap["kind"],
            yaw=yaw,
        )
        _finial(model, x, z, level, tower.get("finial"))


def _domes(model, frame, params, where):
    round_sides = int(params.get("round_sides", 20))
    domes = _require(params, "domes", where)
    for index, dome_spec in enumerate(domes):
        label = f"{where} dome {index}"
        x, z = _position(frame, dome_spec, label)
        yaw = _yaw(frame, dome_spec)
        base = float(_require(dome_spec, "base_m", label))
        drum = _require(dome_spec, "drum", label)
        plan = drum.get("plan", "round")
        sides, turn = _plan(plan, label + " drum", round_sides)
        width, d_height = float(_require(drum, "width_m", label)), float(_require(drum, "height_m", label))
        low = base - SINK_M if base == 0 else base
        # A round drum turns with the dome's sphere (three.js puts sphere vertex 0 a quarter turn from cylinder
        # vertex 0), so the drum's top ring is the dome's equator and nothing of the dome's lower half shows.
        d_yaw = -pi / 2 if plan == "round" else yaw + turn
        if plan == "round" and max(4, -(-sides // 2)) % 2:
            raise ValueError(
                f"{label}: round_sides {sides} leaves the dome without an equator ring; use a multiple of 4"
            )
        model.cylinder(
            (x, (low + base + d_height) / 2, z),
            _prism_radius(plan, width),
            _prism_radius(plan, width),
            base + d_height - low,
            _require(drum, "color", label),
            sides=sides,
            yaw=d_yaw,
        )
        level = base + d_height
        if openings := drum.get("openings"):
            if plan == "round" and not openings.get("count"):
                raise ValueError(f"{label} drum: openings on a round plan need a count")
            flat = width / 2 * (cos(pi / sides) if plan == "round" else 1)
            o_turn, o_yaw = (0.0, d_yaw) if plan == "round" else (turn, yaw)
            _tier_openings(model, x, z, base, level, flat, sides, o_turn, o_yaw, openings)
        if cornice := drum.get("cornice"):
            c_height = float(cornice["height_m"])
            c_radius = _prism_radius(plan, width + 2 * float(cornice.get("overhang_m", 0.3)))
            model.cylinder(
                (x, level - c_height / 2, z),
                c_radius,
                c_radius,
                c_height,
                cornice["color"],
                sides=sides,
                yaw=d_yaw,
            )
        dome = _require(dome_spec, "dome", label)
        profile = dome.get("profile", "hemisphere")
        if profile not in DOME_PROFILES:
            raise ValueError(f"{label}: dome profile must be one of {sorted(DOME_PROFILES)}, got {profile!r}")
        r, height, color = width / 2, float(_require(dome, "height_m", label)), _require(dome, "color", label)
        if profile == "hemisphere":
            model.sphere((x, level, z), (width, 2 * height, width), color, sides=round_sides)
        elif profile == "onion":
            _onion(model, x, z, level, r, height, color, round_sides)
        else:
            model.sphere((x, level, z), (width, 1.4 * height, width), color, sides=round_sides)
            model.cylinder((x, level + 0.775 * height, z), 0, 0.45 * r, 0.45 * height, color, sides=8)
        if ribs := dome.get("ribs"):
            _ribs(model, x, z, level, r, height, profile, ribs, yaw, dome_spec.get("lantern"))
        level += height
        if lantern := dome_spec.get("lantern"):
            l_width, l_height = float(lantern["width_m"]), float(lantern["height_m"])
            model.cylinder(
                (x, level + l_height / 2 - 0.2, z),
                l_width / 2,
                l_width / 2,
                l_height + 0.4,
                lantern["color"],
                sides=8,
                yaw=yaw + pi / 8,
            )
            if openings := lantern.get("openings"):
                _tier_openings(
                    model, x, z, level, level + l_height, l_width / 2 * cos(pi / 8), 8, pi / 8, yaw, openings
                )
            level += l_height
            if cap := lantern.get("cap"):
                level = _cap(model, x, z, level, l_width, yaw + pi / 8, cap, label + " lantern", 12)
        if crown := dome_spec.get("crown"):
            level = _crown(model, x, z, level, crown, yaw)
        _declare_vertical(
            model, x=x, z=z, plan=plan, width_m=width, base_m=base, top_m=level, top=profile, yaw=yaw
        )
        _finial(model, x, z, level, dome_spec.get("finial"))


def _profile_radius(profile, r, height, t):
    """Radius of the dome at height fraction t (0 at the drum, 1 at the top of the shell)."""
    if profile == "hemisphere":
        return r * max(0.0, 1 - t * t) ** 0.5
    if profile == "pointed":
        s = min(1.0, t / 0.7)
        return r * max(0.0, 1 - s * s) ** 0.5 if t < 0.7 else 0.45 * r * (1 - t) / 0.3
    bulb = 1.12 * r * max(0.0, 1 - ((t - 0.3) / 0.3) ** 2) ** 0.5 if t <= 0.6 else 0
    return max(bulb, 0.55 * r * (1 - t) / 0.5 if t >= 0.5 else 0)


def _rib_stops(profile, segments, top):
    if profile == "hemisphere":  # even in angle, so every chord bends equally
        return [sin(asin(top) * k / segments) for k in range(segments + 1)]
    return [top * k / segments for k in range(segments + 1)]


def _ribs(model, x, z, level, r, height, profile, ribs, yaw, lantern=None):
    """Raised ribs on the dome: one mesh, a triangular ridge per rib following the true profile.

    The ridge stands `0.03 m + the chords' sagitta` off the surface, so neither the dome's facets nor the rib's own
    chords hide it. ribs: {"count", "color", "segments"?: 8, "radius_m"?: 0.14 (half the ridge's base),
    "top"?: fraction of the dome's height where the ribs stop (default 0.95, or under the lantern)}.
    Vertices: 3 × (segments + 1) per rib.
    """
    count, color, segments = int(ribs["count"]), ribs["color"], int(ribs.get("segments", 8))
    half = float(ribs.get("radius_m", 0.14))
    top = float(ribs.get("top", 0.95))
    if lantern and profile == "hemisphere" and "top" not in ribs:
        top = min(top, (1 - min(1.0, float(lantern["width_m"]) / 2 / r) ** 2) ** 0.5 + 0.02)
    stops = _rib_stops(profile, segments, top)
    curve = [(_profile_radius(profile, r, height, t), t * height) for t in stops]
    sag = 0.0
    for (ra, ya), (rb, yb), ta, tb in zip(curve, curve[1:], stops, stops[1:]):
        length = hypot(rb - ra, yb - ya) or 1.0
        nx, ny = (yb - ya) / length, -(rb - ra) / length  # outward normal of the chord
        for i in range(1, 6):
            t = ta + (tb - ta) * i / 6
            sag = max(sag, (_profile_radius(profile, r, height, t) - ra) * nx + (t * height - ya) * ny)
    lift = 0.03 + sag
    normals = []
    for i, (rr, yy) in enumerate(curve):
        (ra, ya), (rb, yb) = curve[max(0, i - 1)], curve[min(len(curve) - 1, i + 1)]
        length = hypot(rb - ra, yb - ya) or 1.0
        normals.append(((yb - ya) / length, -(rb - ra) / length))
    vertices, faces = [], []
    for k in range(count):
        angle = 2 * pi * k / count + yaw
        fx, fz = sin(angle), cos(angle)
        first = len(vertices)
        for (rr, yy), (nr, ny) in zip(curve, normals):
            cr, cy = rr + nr * lift, yy + ny * lift
            centre = (x + fx * cr, level + cy, z + fz * cr)
            vertices.append((centre[0] + fz * half, centre[1], centre[2] - fx * half))
            vertices.append(
                (
                    centre[0] + fx * nr * 1.2 * half,
                    centre[1] + ny * 1.2 * half,
                    centre[2] + fz * nr * 1.2 * half,
                )
            )
            vertices.append((centre[0] - fz * half, centre[1], centre[2] + fx * half))
        for i in range(segments):
            l0, t0, r0 = first + 3 * i, first + 3 * i + 1, first + 3 * i + 2
            l1, t1, r1 = l0 + 3, t0 + 3, r0 + 3
            faces += [(l0, l1, t1), (l0, t1, t0), (t0, t1, r1), (t0, r1, r0)]
    model.mesh(vertices, faces, color)


def _crown(model, x, z, level, crown, yaw):
    """A closed crown: a band and arches meeting at an orb, optionally over a solid core (as on a crowned dome).

    crown: {"height_m", "width_m", "arches", "color", "orb_m"?, "arch_radius_m"?: 0.07, "band_m"?: 0.25 × height,
    "core": {"color", "width_m"?: 0.84 × width, "height_m"?: 0.8 × height, "sides"?: 16}?}.
    """
    height, width, color = float(crown["height_m"]), float(crown["width_m"]), crown["color"]
    band = float(crown.get("band_m", 0.25 * height))
    arch = float(crown.get("arch_radius_m", 0.07))
    if core := crown.get("core"):
        c_width, c_height = (
            float(core.get("width_m", 0.84 * width)),
            float(core.get("height_m", 0.8 * height)),
        )
        model.sphere(
            (x, level + 0.45 * height, z),
            (c_width, c_height, c_width),
            core["color"],
            sides=int(core.get("sides", 16)),
        )
    model.cylinder((x, level + band / 2, z), width / 2, width / 2, band, color, sides=16)
    apex = (x, level + 0.85 * height, z)
    for k in range(int(crown["arches"])):
        angle = 2 * pi * k / int(crown["arches"]) + yaw
        fx, fz = sin(angle), cos(angle)
        rim = (x + fx * width / 2, level + band, z + fz * width / 2)
        bulge = (x + fx * width * 0.42, level + 0.62 * height, z + fz * width * 0.42)
        model.beam(rim, bulge, arch, color, sides=4)
        model.beam(bulge, apex, arch, color, sides=4)
    orb = float(crown.get("orb_m", 0.15 * width))
    model.sphere((x, level + 0.85 * height + orb / 2, z), (orb, orb, orb), color, sides=8)
    return level + 0.85 * height + orb


MASSING_TOP = {
    "spire": "pyramidal",
    "cone": "conical",
    "pyramid": "pyramidal",
    "dome": "dome",
    "onion": "onion",
    "lantern": "dome",
    "baroque": "onion",
    "flat": "flat",
    "hemisphere": "dome",
    "pointed": "conical",
}
MASSING_BODY = {"flat": "flat", "gable": "gabled", "hip": "hipped"}
from .landmark_construction import construction_site  # noqa: E402  (generic, declares its body)
from .landmark_heritage import heritage_block  # noqa: E402  (generic, declares its own massing)
from .landmark_hotel import street_hotel  # noqa: E402
from .landmark_measured import measured_massing  # noqa: E402  (generic, declares its parts)
from .landmark_retail import retail_store  # noqa: E402  (generic, declares its own massing)
from .landmark_church import gothic_church  # noqa: E402
from .landmark_sections import sectioned_hall  # noqa: E402
from .landmark_house import town_house  # noqa: E402
from .landmark_tower import gate_tower  # noqa: E402
from .landmark_works import arcaded_walkway, composite, curtain_wall, river_vessel, vine_rows  # noqa: E402

GENERIC = {
    "gabled_hall": hall_recipe,
    "tiered_tower": tiered_tower,
    "domed_drum": domed_drum,
    "heritage_block": heritage_block,
    "measured_massing": measured_massing,
    "construction_site": construction_site,
    "street_hotel": street_hotel,
    "retail_store": retail_store,
    "sectioned_hall": sectioned_hall,
    "gothic_church": gothic_church,
    "gate_tower": gate_tower,
    "town_house": town_house,
    "composite": composite,
    "vine_rows": vine_rows,
    "curtain_wall": curtain_wall,
    "arcaded_walkway": arcaded_walkway,
    "river_vessel": river_vessel,
}


def massing_proxy(spec, polygon, project):
    """The far-city proxy of a building drawn by a generic recipe, from the model itself.

    spec: the architecture entry; polygon: the footprint in the city's metric frame (x east, z south); project:
    (lon, lat) -> (x, z) in that frame. Runs the recipe on a frame about the footprint's centroid and returns pieces
    {polygon, height, roof} for the massing encoder: the footprint at the body's roof top with the body's roof kind,
    and each tower and dome as a regular prism (4, 8 or 12 sides) at its anchor up to its cap or lantern top (the
    finial left out), roofed pyramidal, conical, dome or onion as its cap. None for any other recipe or a model
    that declares nothing. The building's own height_m (a top height) is never extruded over the whole footprint.
    """
    from shapely.affinity import rotate, translate
    from shapely.geometry import Polygon as _Polygon

    from .architecture import Model

    if spec.get("recipe") not in GENERIC:
        return None
    centre = polygon.centroid
    cx, cz = centre.x, centre.y
    ring = [(x - cx, z - cz) for x, z in polygon.exterior.coords]
    anchors = {}
    for name, (lon, lat) in (spec.get("anchors") or {}).items():
        x, z = project(lon, lat)
        anchors[name] = (x - cx, z - cz)
    model = Model()
    GENERIC[spec["recipe"]](
        model, dict(ring=ring, anchors=anchors, params=spec.get("params") or {}, id=spec["target"], height=0)
    )
    declared = model.massing
    if not declared:
        return None
    pieces = []
    if body := declared.get("body"):
        pieces.append(
            dict(
                polygon=polygon,
                height=body["height_m"] + body["rise_m"],
                roof=MASSING_BODY.get(body["roof"], "flat"),
            )
        )
    for part in declared.get("parts", []):
        pieces.append(
            dict(polygon=translate(_Polygon(part["ring"]), cx, cz), height=part["height_m"], roof="flat")
        )
    for v in declared.get("verticals", []):
        sides = {"square": 4, "octagon": 8}.get(v["plan"], 12)
        radius = v["width_m"] / (2 * cos(pi / sides))
        outline = _Polygon(
            [
                (radius * sin(2 * pi * (k + 0.5) / sides), radius * cos(2 * pi * (k + 0.5) / sides))
                for k in range(sides)
            ]
        )
        outline = rotate(outline, -v["yaw"], origin=(0, 0), use_radians=True)
        pieces.append(
            dict(
                polygon=translate(outline, cx + v["x"], cz + v["z"]),
                height=v["top_m"],
                roof=MASSING_TOP.get(v["top"], "flat"),
            )
        )
    return pieces


def part_vertices(part):
    """Vertices of a part in model coordinates."""
    kind = part["kind"]
    if kind == "box":
        return 24
    if kind in {"cylinder", "beam"}:
        n = part["sides"]
        caps = (part.get("top", part.get("radius", 1)) > 0) + (part.get("bottom", part.get("radius", 1)) > 0)
        return 2 * (n + 1) + caps * (2 * n + 1)
    if kind == "sphere":
        n = part["sides"]
        return (n + 1) * (max(4, -(-n // 2)) + 1)
    if kind == "mesh":
        return len(part["vertices"])
    raise ValueError(f"Unknown part kind {kind}")


def model_vertices(parts):
    return sum(part_vertices(p) for p in parts)
