# SPDX-License-Identifier: GPL-3.0-or-later
"""Generic sectioned hall: a long building drawn as a row of sections along the footprint's long axis.

A station, a market hall or a terrace is often one mapped footprint made of parts that differ in height, roof, walls and
facade: a tall pavilion with a hipped roof at each end of a lower arcaded hall, a later wing with a flat band of windows.
Each section has its own walls, roof (gable, hip or flat), cornice, quoins and plinth. The two long walls carry
openings: a row of arches (an arcade), rows of windows, a frieze band. A clock cube can stand out from one wall.

Every value comes from `params`; nothing is specific to one building or city. Metres, measured along the long axis from its
start (`s`) and across it (`c`, positive to the right of a viewer who looks along the axis from the start):

    {"start_at": "south_end",                     # anchor near the end where s = 0
     "street_bearing_deg": 123,                   # compass bearing the "street" long wall faces; the other is the "rail" wall
     "sections": [{"from_m": 0, "to_m": 36, "height_m": 8, "wall": "#a9a59c", "trim": "#d8d2c2",
                   "plinth": {"height_m": 0.9, "color": "#8d897f"},
                   "cornice": {"height_m": 0.7, "overhang_m": 0.6, "color": "#b9b4a8"},
                   "quoins": {"width_m": 0.9, "color": "#e4dbc0"},
                   "roof": {"kind": "gable", "rise_m": 2.2, "overhang_m": 0.6, "color": "#a65a3c"},
                   "street": {"windows": [{"sill_m": 0.5, "height_m": 3.6, "width_m": 2.2, "bay_m": 3.8, "color": "#3b4248"}],
                              "arcade": {"bay_m": 3.9, "width_m": 2.7, "height_m": 5.3, "color": "#2e2c29", "surround": "#e2d9be"},
                              "bands": [{"from_y_m": 5.6, "to_y_m": 6.8, "color": "#8f8a7c"}]},
                   "rail": {...}}],
     "clocks": [{"s_m": 2, "side": "street", "from_y_m": 4, "to_y_m": 9.6, "width_m": 3.6, "depth_m": 2.4,
                 "color": "#a39e93", "dial_m": 2.4, "hands": [10, 10]}]}

A window or arch row sits in bays of `bay_m` between `margin_m` (default one bay) from either end of the section; the bays are
spread evenly. `frame` (default trim colour at 0.22 m) is drawn around each window. `windows` take `arched: true`. Local
frame as in harness/architecture.py: metres, x east, z south, y up.
"""

from math import atan2, cos, degrees, floor, hypot, pi, radians, sin

from shapely.geometry import Polygon
from shapely.geometry.polygon import orient

from .landmark_next import _Surfaces

SINK_M = 1.5  # walls start this far below the ground, as the other recipes do


def _require(mapping, key, where):
    if key not in mapping:
        raise ValueError(f"{where}: missing '{key}'")
    return mapping[key]

ROOFS = {"gable", "hip", "flat"}
FACE_STEP_M = 0.04  # a flat opening stands this far in front of its wall, so it never fights the wall for the pixel


class _Axis:
    """Long axis of the footprint: s along it from the start, c across it, to the right of a viewer facing along s."""

    def __init__(self, frame, params, where):
        ring = frame["ring"]
        corners = list(Polygon(ring).minimum_rotated_rectangle.exterior.coords)[:4]
        sides = [(corners[i], corners[(i + 1) % 4]) for i in range(4)]
        (a, b) = max(sides, key=lambda p: hypot(p[1][0] - p[0][0], p[1][1] - p[0][1]))
        length = hypot(b[0] - a[0], b[1] - a[1])
        ux, uz = (b[0] - a[0]) / length, (b[1] - a[1]) / length
        start = _require(params, "start_at", where)
        if start not in frame["anchors"]:
            raise ValueError(f"{where}: unknown anchor '{start}' for start_at")
        sx, sz = frame["anchors"][start]
        # s = 0 at the end of the footprint nearer the anchor
        along = [(x * ux + z * uz) for x, z in ring]
        near_low = abs(sx * ux + sz * uz - min(along)) <= abs(sx * ux + sz * uz - max(along))
        if not near_low:
            ux, uz = -ux, -uz
            along = [-t for t in along]
        self.ux, self.uz = ux, uz
        self.vx, self.vz = -uz, ux
        self.s0 = min(along)
        self.length = max(along) - min(along)
        across = [(x * self.vx + z * self.vz) for x, z in ring]
        self.c_min, self.c_max = min(across), max(across)
        # compass bearing of the outward normal of the +c wall: x is east, -z is north
        self.bearing_plus = degrees(atan2(self.vx, -self.vz)) % 360

    def xz(self, s, c):
        t = self.s0 + s
        return (self.ux * t + self.vx * c, self.uz * t + self.vz * c)

    def at(self, s, c, y):
        x, z = self.xz(s, c)
        return (x, y, z)

    def s_of(self, x, z):
        return x * self.ux + z * self.uz - self.s0

    def c_of(self, x, z):
        return x * self.vx + z * self.vz

    def strip(self, s0, s1):
        return Polygon([self.xz(s0, self.c_min - 5), self.xz(s1, self.c_min - 5), self.xz(s1, self.c_max + 5), self.xz(s0, self.c_max + 5)])


def _outward(points, normal):
    """The polygon wound so that its front faces `normal` (x, y, z)."""
    (x0, y0, z0), (x1, y1, z1), (x2, y2, z2) = points[0], points[1], points[2]
    ax, ay, az, bx, by, bz = x1 - x0, y1 - y0, z1 - z0, x2 - x0, y2 - y0, z2 - z0
    n = (ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx)
    return points if n[0] * normal[0] + n[1] * normal[1] + n[2] * normal[2] >= 0 else points[::-1]


class _Wall:
    """One long wall of a section: where it stands and which way it faces."""

    def __init__(self, axis, c, sign):
        self.axis, self.c, self.sign = axis, c, sign
        self.normal = (axis.vx * sign, 0.0, axis.vz * sign)

    def face(self, surfaces, color, outline, step=FACE_STEP_M):
        """`outline`: [(s, y)] drawn flat on the wall, a little in front of it."""
        c = self.c + self.sign * step
        points = [self.axis.at(s, c, y) for s, y in outline]
        surfaces.face(color, _outward(points, self.normal))


def _bays(length, bay, margin):
    inner = length - 2 * margin
    n = max(1, floor(inner / bay + 1e-9)) if inner > 0 else 0
    return [margin + (i + 0.5) * inner / n for i in range(n)] if n else []


def _arch(centre, half, low, spring, steps=8):
    pts = [(centre - half, low), (centre + half, low), (centre + half, spring)]
    pts += [(centre + half * cos(pi * k / steps), spring + half * sin(pi * k / steps)) for k in range(1, steps)]
    pts += [(centre - half, spring)]
    return pts


def _rect(centre, half, low, high):
    return [(centre - half, low), (centre + half, low), (centre + half, high), (centre - half, high)]


def _openings(surfaces, wall, section, spec, where, model):
    s0, s1 = float(section["from_m"]), float(section["to_m"])
    trim = section.get("trim", section["wall"])
    for band in spec.get("bands", []):
        low, high = float(band["from_y_m"]), float(band["to_y_m"])
        wall.face(surfaces, band["color"], [(s0, low), (s1, low), (s1, high), (s0, high)], FACE_STEP_M * 0.5)
        if text := band.get("text"):
            _lettering(model, wall, text, (s0 + s1) / 2 + float(band.get("s_offset_m", 0)), (low + high) / 2, float(band.get("height_m", (high - low) * 0.5)))
    if arcade := spec.get("arcade"):
        bay, width, height = float(arcade["bay_m"]), float(arcade["width_m"]), float(arcade["height_m"])
        half, spring = width / 2, height - width / 2
        if spring <= 0:
            raise ValueError(f"{where}: arcade height_m must exceed its width_m")
        base = float(arcade.get("base_m", 0.0))
        for centre in _bays(s1 - s0, bay, float(arcade.get("margin_m", bay / 2))):
            c = s0 + centre
            if surround := arcade.get("surround"):
                pad = float(arcade.get("surround_m", 0.3))
                wall.face(surfaces, surround, _arch(c, half + pad, base, spring), FACE_STEP_M * 0.5)
            wall.face(surfaces, arcade["color"], _arch(c, half, base, spring), FACE_STEP_M * 1.5)
    for row in spec.get("windows", []):
        bay, width, height = float(row["bay_m"]), float(row["width_m"]), float(row["height_m"])
        sill = float(row["sill_m"])
        if sill + height > float(section["height_m"]) + 0.01:
            raise ValueError(f"{where}: a window row reaches {sill + height:.1f} m, above the section's wall height")
        frame = row.get("frame", {"color": trim, "width_m": 0.22})
        arched = bool(row.get("arched"))
        for centre in _bays(s1 - s0, bay, float(row.get("margin_m", bay))):
            c = s0 + centre
            if frame:
                pad = float(frame.get("width_m", 0.22))
                outline = _arch(c, width / 2 + pad, sill - pad, sill + height - width / 2) if arched else _rect(c, width / 2 + pad, sill - pad, sill + height + pad)
                wall.face(surfaces, frame["color"], outline, FACE_STEP_M * 0.5)
            outline = _arch(c, width / 2, sill, sill + height - width / 2) if arched else _rect(c, width / 2, sill, sill + height)
            wall.face(surfaces, row["color"], outline, FACE_STEP_M * 1.5)


def _lettering(model, wall, text, s, y, height):
    """Block letters (the game's fascia lettering) centred at s on a wall, reading left to right from the street."""
    from .business_signs import letters_width

    axis = wall.axis
    nx, nz = wall.normal[0], wall.normal[2]
    # the reader looks against the normal; their right-hand side is (nz, -nx) in the x/z plane
    right = (nz, -nx)
    along = right[0] * axis.ux + right[1] * axis.uz
    x, _, z = axis.at(s, wall.c + wall.sign * FACE_STEP_M * 4, y)
    model.parts.append(dict(kind="fascia-letters", text=text["value"], height=round(height, 3), color=text["color"],
                            center=[round(x, 4), round(y, 4), round(z, 4)], yaw=round(atan2(nx, nz), 5)))
    return along


def _band(surfaces, plan, low, high, color, grow, sign):
    """A horizontal band around a plan, standing `grow` metres out from its walls (a plinth, a cornice)."""
    outer = plan.buffer(grow, join_style=2)
    if outer.is_empty or outer.geom_type != "Polygon":
        return
    surfaces.prism(list(orient(outer, sign=sign).exterior.coords), low, high, color, color)


def _quoins(surfaces, wall, section):
    spec = section["quoins"]
    width, s0, s1 = float(spec["width_m"]), float(section["from_m"]), float(section["to_m"])
    height = float(section["height_m"])
    step = float(spec.get("step_m", 0.7))
    for edge, direction in ((s0, 1), (s1, -1)):
        count = int(height // step)
        for k in range(count):
            # alternate long and short blocks, so the corner reads as dressed stone
            w = width * (1.0 if k % 2 == 0 else 0.62)
            low, high = k * step + 0.02, (k + 1) * step - 0.02
            a, b = edge, edge + direction * w
            wall.face(surfaces, spec["color"], [(a, low), (b, low), (b, high), (a, high)], FACE_STEP_M * 0.5)


def _clock(surfaces, axis, plus, minus, spec, where):
    side = _require(spec, "side", where)
    wall = plus if side == "street" else minus
    s, width, depth = float(spec["s_m"]), float(spec["width_m"]), float(spec["depth_m"])
    low, high = float(spec["from_y_m"]), float(spec["to_y_m"])
    c0 = wall.c
    c1 = c0 + wall.sign * depth
    color = spec["color"]
    corners = [(s, c0), (s + width, c0), (s + width, c1), (s, c1)]

    def box_face(points, outward):
        surfaces.face(color, _outward(points, outward))

    # four sides and the top of the cube; the face towards the street carries the dial
    a, b, c_, d = [axis.xz(ss, cc) for ss, cc in corners]
    for p, q, n in ((a, b, (0, 0, 0)), (b, c_, (axis.ux, 0, axis.uz)), (c_, d, (axis.vx * wall.sign, 0, axis.vz * wall.sign)), (d, a, (-axis.ux, 0, -axis.uz))):
        if n == (0, 0, 0):
            continue
        box_face([(p[0], low, p[1]), (q[0], low, q[1]), (q[0], high, q[1]), (p[0], high, p[1])], n)
    box_face([(x, high, z) for x, z in (a, b, c_, d)], (0, 1, 0))
    box_face([(x, low, z) for x, z in (a, b, c_, d)], (0, -1, 0))
    # the dial: on the cube's street face, or on its end face (`dial_face`: "start") that looks back along the street
    centre_h, centre_y, radius = 0.0, (low + high) / 2, float(spec["dial_m"]) / 2
    if spec.get("dial_face") == "start":
        mid_c = (c0 + c1) / 2
        normal = (-axis.ux, 0.0, -axis.uz)

        def place(h, y, step):          # the viewer looks along +s, so their right-hand side is +c
            return axis.at(s - step, mid_c + h, y)
    else:
        normal = (axis.vx * wall.sign, 0.0, axis.vz * wall.sign)

        def place(h, y, step):          # the viewer looks against the wall's normal; right is +s on the +c wall
            return axis.at(s + width / 2 + h * wall.sign, c1 + wall.sign * step, y)
    rim = spec.get("rim", "#38393b")

    def disc(r, colour, step, n=24):
        pts = [place(centre_h + r * cos(2 * pi * k / n), centre_y + r * sin(2 * pi * k / n), step) for k in range(n)]
        surfaces.face(colour, _outward(pts, normal))

    disc(radius + 0.12, rim, FACE_STEP_M)
    disc(radius, spec.get("dial", "#f3f1ea"), FACE_STEP_M * 2)
    for k in range(12):
        angle = 2 * pi * k / 12
        r0, r1 = radius * (0.82 if k % 3 == 0 else 0.9), radius * 0.97
        w = radius * (0.05 if k % 3 == 0 else 0.03)
        ca, sa = cos(angle), sin(angle)
        quad = [(r0 * ca - w * sa, r0 * sa + w * ca), (r1 * ca - w * sa, r1 * sa + w * ca), (r1 * ca + w * sa, r1 * sa - w * ca), (r0 * ca + w * sa, r0 * sa - w * ca)]
        surfaces.face(rim, _outward([place(centre_h + h, centre_y + v, FACE_STEP_M * 3) for h, v in quad], normal))
    hours, minutes = spec.get("hands", [10, 10])
    for angle_deg, length, w in ((((hours % 12) + minutes / 60) * 30, 0.5, 0.07), (minutes * 6, 0.78, 0.045)):
        angle = radians(angle_deg)
        dx, dy = sin(angle), cos(angle)          # clockwise from twelve o'clock, looking at the dial
        px, py = -dy, dx
        l_, wr = radius * length, radius * w
        quad = [(-px * wr, -py * wr), (dx * l_ - px * wr, dy * l_ - py * wr), (dx * l_ + px * wr, dy * l_ + py * wr), (px * wr, py * wr)]
        surfaces.face(rim, _outward([place(centre_h + h, centre_y + v, FACE_STEP_M * 4) for h, v in quad], normal))


def sectioned_hall(model, frame):
    # landmark_generic registers this recipe, so it is imported here and not at the top of the module
    from .landmark_generic import _declare_body, _declare_vertical, _pitched

    params = frame.get("params") or {}
    where = f"sectioned_hall {frame['id']}"
    axis = _Axis(frame, params, where)
    footprint = Polygon(frame["ring"]).buffer(0)
    sign = 1 if footprint.exterior.is_ccw else -1
    # which long wall faces the street: the one whose outward normal is nearer the given compass bearing
    wanted = float(_require(params, "street_bearing_deg", where))
    difference = abs((axis.bearing_plus - wanted + 180) % 360 - 180)
    street_sign = 1 if difference <= 90 else -1
    street_c = axis.c_max if street_sign == 1 else axis.c_min
    rail_c = axis.c_min if street_sign == 1 else axis.c_max
    surfaces = _Surfaces()
    sections = _require(params, "sections", where)
    if not sections:
        raise ValueError(f"{where}: at least one section")
    previous_end = None
    biggest = None
    for number, section in enumerate(sections):
        label = f"{where} section {number}"
        s0, s1 = float(_require(section, "from_m", label)), float(_require(section, "to_m", label))
        if not 0 <= s0 < s1 <= axis.length + 0.5:
            raise ValueError(f"{label}: from_m and to_m must lie inside the {axis.length:.1f} m axis")
        if previous_end is not None and s0 < previous_end - 0.01:
            raise ValueError(f"{label}: sections must not overlap")
        previous_end = s1
        height, wall_color = float(_require(section, "height_m", label)), _require(section, "wall", label)
        roof = section.get("roof", {"kind": "flat", "color": wall_color})
        kind = roof.get("kind", "flat")
        if kind not in ROOFS:
            raise ValueError(f"{label}: roof kind must be gable, hip or flat, got {kind!r}")
        plan = footprint.intersection(axis.strip(s0, s1))
        pieces = [plan] if plan.geom_type == "Polygon" else list(getattr(plan, "geoms", []))
        for piece in pieces:
            if piece.is_empty or piece.area < 0.5:
                continue
            flat_top = roof.get("color", wall_color) if kind == "flat" else wall_color
            surfaces.prism(list(orient(piece, sign=sign).exterior.coords), -SINK_M, height, wall_color, flat_top)
            if plinth := section.get("plinth"):
                _band(surfaces, piece, -SINK_M, float(plinth["height_m"]), plinth["color"], 0.08, sign)
            if cornice := section.get("cornice"):
                _band(surfaces, piece, height - float(cornice["height_m"]), height, cornice["color"], float(cornice.get("overhang_m", 0.4)), sign)
        # roof over the section's own rectangle, with its overhang
        over = float(roof.get("overhang_m", 0.0))
        if kind != "flat":
            c_lo, c_hi = axis.c_min - over, axis.c_max + over
            a, b, c_, d = axis.xz(s0 - over, c_lo), axis.xz(s1 + over, c_lo), axis.xz(s1 + over, c_hi), axis.xz(s0 - over, c_hi)
            _pitched(surfaces, a, b, c_, d, height, height + float(_require(roof, "rise_m", label)), kind, _require(roof, "color", label),
                     roof.get("gable_color", wall_color))
        street, rail = _Wall(axis, street_c, street_sign), _Wall(axis, rail_c, -street_sign)
        for wall, key in ((street, "street"), (rail, "rail")):
            if spec := section.get(key):
                _openings(surfaces, wall, section, spec, f"{label} {key}", model)
            if section.get("quoins"):
                _quoins(surfaces, wall, section)
        length = s1 - s0
        if kind != "hip" and (biggest is None or length > biggest[0]):
            biggest = (length, height, roof)
        if kind == "hip" and length < 24:
            centre = axis.xz((s0 + s1) / 2, (axis.c_min + axis.c_max) / 2)
            _declare_vertical(model, x=centre[0], z=centre[1], plan="square", width_m=float(min(length, axis.c_max - axis.c_min)), base_m=0.0,
                              top_m=height + float(roof.get("rise_m", 0)), top="pyramid", yaw=-atan2(axis.uz, axis.ux))
    street, rail = _Wall(axis, street_c, street_sign), _Wall(axis, rail_c, -street_sign)
    for clock in params.get("clocks", []):
        _clock(surfaces, axis, street, rail, clock, f"{where} clock")
    if biggest:
        _declare_body(model, biggest[1], dict(biggest[2], height_m=biggest[2].get("rise_m", 0)))
    surfaces.finish(model)
