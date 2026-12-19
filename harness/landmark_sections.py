# SPDX-License-Identifier: GPL-3.0-or-later
"""Generic sectioned hall: a long building drawn as a row of sections along the footprint's long axis.

A station, a market hall or a terrace is often one mapped footprint made of parts that differ in height, roof, walls and
facade: a tall pavilion with a hipped roof at each end of a lower arcaded hall, a later wing with a flat band of windows.
Each section has its own walls, roof (gable, hip or flat), cornice, quoins and plinth. The two long walls carry
openings: a row of arches (an arcade), rows of windows, a frieze band. A clock cube can stand out from one wall.

Beyond sections and clocks, a hall can carry (all optional, see docs/BUILD.md "Sectioned hall"):
`hood` on a window row (a pediment over each window), `keystone` on an arcade, `dentils` on a cornice (a row of brackets),
`balustrade` on a flat-roofed section, `start_wall` / `end_wall` openings and lettering on a section's two short walls,
`extension: true` on a section that continues past the end of the mapped footprint, and `porticos` (a projecting bay with a
door, a pediment and a clock).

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

    def point(self, s, step, y):
        return self.axis.at(s, self.c + self.sign * step, y)

    def face(self, surfaces, color, outline, step=FACE_STEP_M):
        """`outline`: [(s, y)] drawn flat on the wall, a little in front of it."""
        points = [self.point(s, step, y) for s, y in outline]
        surfaces.face(color, _outward(points, self.normal))


class _EndWall:
    """A short wall across the axis at `s`; positions along it run from the -c edge (`u` = 0) to the +c edge."""

    def __init__(self, axis, s, sign):
        self.axis, self.s, self.sign, self.c = axis, s, sign, axis.c_min
        self.normal = (axis.ux * sign, 0.0, axis.uz * sign)
        self.width = axis.c_max - axis.c_min

    def point(self, u, step, y):
        return self.axis.at(self.s + self.sign * step, self.axis.c_min + u, y)

    def face(self, surfaces, color, outline, step=FACE_STEP_M):
        points = [self.point(u, step, y) for u, y in outline]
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


def pad_of(arcade):
    return float(arcade.get("surround_m", 0.3)) if arcade.get("surround") else 0.0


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
            if arcade.get("keystone"):
                top = spring + half + pad_of(arcade)
                wall.face(surfaces, arcade.get("keystone_color", arcade.get("surround", trim)),
                          [(c - 0.22, top - 0.55), (c + 0.22, top - 0.55), (c + 0.3, top + 0.12), (c - 0.3, top + 0.12)], FACE_STEP_M * 2)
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
            if hood := row.get("hood"):
                pad = float(frame.get("width_m", 0.22)) if frame else 0.0
                top, reach = sill + height + pad, width / 2 + pad + 0.22
                colour = hood.get("color", trim) if isinstance(hood, dict) else trim
                wall.face(surfaces, colour, _rect(c, reach, top, top + 0.28), FACE_STEP_M * 0.5)
                wall.face(surfaces, colour, [(c - reach, top + 0.28), (c + reach, top + 0.28), (c, top + 0.28 + reach * 0.55)], FACE_STEP_M * 0.5)
                wall.face(surfaces, colour, _rect(c, reach - 0.1, sill - pad - 0.22, sill - pad), FACE_STEP_M * 0.5)


def _lettering(model, wall, text, s, y, height):
    """Block letters (the game's fascia lettering) centred at s on a wall, reading left to right from the street."""
    from .business_signs import letters_width

    nx, nz = wall.normal[0], wall.normal[2]
    # the reader looks against the normal; their right-hand side is (nz, -nx) in the x/z plane
    right = (nz, -nx)
    along = right[0] * wall.axis.ux + right[1] * wall.axis.uz
    x, _, z = wall.point(s, FACE_STEP_M * 4, y)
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
    _dial(surfaces, place, normal, centre_h, centre_y, radius, spec)


def _dial(surfaces, place, normal, centre_h, centre_y, radius, spec):
    """A clock face of radius `radius`: rim, dial, twelve ticks and two hands. `place(h, y, step)` maps a point on the face
    (h to the viewer's right, y up) and its distance in front of the wall to a position."""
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


def _dentils(surfaces, wall, section, cornice, dentils):
    """A row of small brackets on the wall just under the cornice band."""
    s0, s1 = float(section["from_m"]), float(section["to_m"])
    top = float(section["height_m"]) - float(cornice["height_m"])
    every, size = float(dentils.get("every_m", 0.7)), float(dentils.get("size_m", 0.3))
    drop = float(dentils.get("drop_m", 0.34))
    s = s0 + every
    while s + size < s1 - every + 1e-9:
        wall.face(surfaces, dentils["color"], [(s, top - drop), (s + size, top - drop), (s + size, top), (s, top)], FACE_STEP_M * 0.75)
        s += every


def _rail(surfaces, a, b, inset, thick, low, high, color, sign):
    """A thin straight bar along the edge a-b, `inset` metres inside it."""
    dx, dz = b[0] - a[0], b[1] - a[1]
    length = hypot(dx, dz)
    if length < 0.2:
        return
    ux, uz = dx / length, dz / length
    nx, nz = -uz * sign, ux * sign          # towards the inside of a ring wound with `sign`
    corners = [(a[0] + nx * inset, a[1] + nz * inset), (b[0] + nx * inset, b[1] + nz * inset),
               (b[0] + nx * (inset + thick), b[1] + nz * (inset + thick)), (a[0] + nx * (inset + thick), a[1] + nz * (inset + thick))]
    surfaces.prism(list(orient(Polygon(corners), sign=sign).exterior.coords), low, high, color, color)


def _balustrade(surfaces, piece, base, spec, sign, axis):
    """Rails and balusters along the edges of a flat roof. `sides`: any of "street_side", "rail_side", "ends" are chosen by
    `edges` (default all edges of the plan)."""
    height, colour = float(spec.get("height_m", 1.1)), spec["color"]
    pitch, inset = float(spec.get("pitch_m", 0.5)), float(spec.get("inset_m", 0.25))
    ring = list(orient(piece, sign=sign).exterior.coords)
    for a, b in zip(ring, ring[1:]):
        length = hypot(b[0] - a[0], b[1] - a[1])
        if length < 0.6:
            continue
        along = abs((b[0] - a[0]) * axis.ux + (b[1] - a[1]) * axis.uz) / length
        edge = "long" if along > 0.7 else "end"
        if spec.get("edges", "all") not in ("all", edge):
            continue
        _rail(surfaces, a, b, inset - 0.05, 0.3, base, base + 0.22, colour, sign)
        _rail(surfaces, a, b, inset - 0.05, 0.3, base + height - 0.2, base + height, colour, sign)
        count = max(1, int(length / pitch))
        ux, uz = (b[0] - a[0]) / length, (b[1] - a[1]) / length
        nx, nz = -uz * sign, ux * sign
        for k in range(count):
            f = (k + 0.5) / count * length
            cx, cz = a[0] + ux * f + nx * (inset + 0.1), a[1] + uz * f + nz * (inset + 0.1)
            half = 0.085
            post = [(cx - ux * half - nx * half, cz - uz * half - nz * half), (cx + ux * half - nx * half, cz + uz * half - nz * half),
                    (cx + ux * half + nx * half, cz + uz * half + nz * half), (cx - ux * half + nx * half, cz - uz * half + nz * half)]
            surfaces.prism(list(orient(Polygon(post), sign=sign).exterior.coords), base + 0.22, base + height - 0.2, colour, colour)


def _portico(surfaces, axis, street, rail, spec, sign, where):
    """A bay that stands out of a long wall: a box up to `height_m`, a door arch, a pediment above with a clock in it."""
    wall = street if spec.get("side", "street") == "street" else rail
    s, width, depth = float(_require(spec, "s_m", where)), float(_require(spec, "width_m", where)), float(_require(spec, "depth_m", where))
    top = float(_require(spec, "height_m", where))
    color, trim = _require(spec, "color", where), spec.get("trim", spec["color"])
    c0, c1 = wall.c, wall.c + wall.sign * depth
    lo, hi = s - width / 2, s + width / 2
    footprint = Polygon([axis.xz(lo, c0), axis.xz(hi, c0), axis.xz(hi, c1), axis.xz(lo, c1)])
    ring = list(orient(footprint, sign=sign).exterior.coords)
    surfaces.prism(ring, -SINK_M, top, color, spec.get("top_color", trim))
    _band(surfaces, footprint, top - float(spec.get("cornice_m", 0.5)), top, trim, 0.16, sign)
    front = _Wall(axis, c1, wall.sign)
    if door := spec.get("door"):
        dw, dh = float(door["width_m"]), float(door["height_m"])
        half, spring = dw / 2, dh - dw / 2
        pad = float(door.get("surround_m", 0.3))
        if door.get("surround"):
            front.face(surfaces, door["surround"], _arch(s, half + pad, 0.0, spring), FACE_STEP_M * 0.5)
        front.face(surfaces, door["color"], _arch(s, half, 0.0, spring), FACE_STEP_M * 1.5)
    for side in (-1, 1):  # pilasters either side of the front
        if spec.get("pilasters", True):
            px = s + side * (width / 2 - 0.45)
            front.face(surfaces, trim, _rect(px, 0.3, 0.0, top - 0.5), FACE_STEP_M * 0.5)
    if pediment := spec.get("pediment"):
        rise, over = float(pediment["rise_m"]), float(pediment.get("overhang_m", 0.25))
        a, b = axis.xz(lo - over, c0), axis.xz(lo - over, c1 + wall.sign * over)
        c_, d = axis.xz(hi + over, c1 + wall.sign * over), axis.xz(hi + over, c0)
        _pitched = _lazy_pitched()
        _pitched(surfaces, a, b, c_, d, top, top + rise, "gable", pediment.get("color", color), pediment.get("gable_color", color))
        if clock := pediment.get("clock"):
            radius = float(clock["dial_m"]) / 2
            plane = _Wall(axis, c1 + wall.sign * over, wall.sign)

            def place(h, y, step):  # right-hand side of a viewer facing the wall is +s on a +c wall
                return plane.point(s + h * wall.sign, step, y)

            _dial(surfaces, place, plane.normal, 0.0, top + float(clock.get("y_m", rise * 0.36)), radius, clock)


def _lazy_pitched():
    from .landmark_generic import _pitched

    return _pitched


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
        extension = bool(section.get("extension"))
        if not 0 <= s0 < s1 or (s1 > axis.length + 0.5 and not extension):
            raise ValueError(f"{label}: from_m and to_m must lie inside the {axis.length:.1f} m axis (or set extension)")
        if extension and s0 < axis.length - 0.5:
            raise ValueError(f"{label}: an extension starts at or beyond the end of the footprint ({axis.length:.1f} m)")
        if previous_end is not None and s0 < previous_end - 0.01:
            raise ValueError(f"{label}: sections must not overlap")
        previous_end = s1
        height, wall_color = float(_require(section, "height_m", label)), _require(section, "wall", label)
        roof = section.get("roof", {"kind": "flat", "color": wall_color})
        kind = roof.get("kind", "flat")
        if kind not in ROOFS:
            raise ValueError(f"{label}: roof kind must be gable, hip or flat, got {kind!r}")
        if extension:
            plan = Polygon([axis.xz(s0, axis.c_min), axis.xz(s1, axis.c_min), axis.xz(s1, axis.c_max), axis.xz(s0, axis.c_max)])
        else:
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
            if kind == "flat" and (balustrade := section.get("balustrade")):
                _balustrade(surfaces, piece, height, balustrade, sign, axis)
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
            if (cornice := section.get("cornice")) and cornice.get("dentils"):
                _dentils(surfaces, wall, section, cornice, cornice["dentils"])
        for key, edge_s, edge_sign in (("start_wall", s0, -1), ("end_wall", s1, 1)):
            if spec := section.get(key):
                wall = _EndWall(axis, edge_s, edge_sign)
                pseudo = dict(section, from_m=0.0, to_m=wall.width)
                _openings(surfaces, wall, pseudo, spec, f"{label} {key}", model)
        length = s1 - s0
        if kind != "hip" and (biggest is None or length > biggest[0]):
            biggest = (length, height, roof)
        if kind == "hip" and length < 24:
            centre = axis.xz((s0 + s1) / 2, (axis.c_min + axis.c_max) / 2)
            _declare_vertical(model, x=centre[0], z=centre[1], plan="square", width_m=float(min(length, axis.c_max - axis.c_min)), base_m=0.0,
                              top_m=height + float(roof.get("rise_m", 0)), top="pyramid", yaw=-atan2(axis.uz, axis.ux))
    street, rail = _Wall(axis, street_c, street_sign), _Wall(axis, rail_c, -street_sign)
    for number, portico in enumerate(params.get("porticos", [])):
        _portico(surfaces, axis, street, rail, portico, sign, f"{where} portico {number}")
    for clock in params.get("clocks", []):
        _clock(surfaces, axis, street, rail, clock, f"{where} clock")
    if biggest:
        _declare_body(model, biggest[1], dict(biggest[2], height_m=biggest[2].get("rise_m", 0)))
    surfaces.finish(model)
