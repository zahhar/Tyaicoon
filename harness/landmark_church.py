# SPDX-License-Identifier: GPL-3.0-or-later
"""Generic Gothic basilica: a nave with side aisles, a polygonal choir and a square side tower, drawn from measurements.

Everything is given in metres in the church's own frame (docs/BUILD.md, "Church"): the origin is the centroid of the mapped
footprint, `u` runs along the footprint's long axis towards the east end (the side with the choir), `v` across it to the left
of a viewer who looks east (north on a church that points east), `y` up from the ground. Values come from `params`; nothing is
specific to one church. The tower may stand outside the mapped footprint (a tower that the map leaves out is common).

    {"wall": "#ece9e0", "roof": "#74594b", "stone": "#9b9a93", "glass": "#364048",
     "nave":   {"from_m": -26.8, "to_m": 14.5, "centre_m": -0.2, "half_width_m": 6.6, "eave_m": 16.9, "ridge_m": 24.4,
                "windows": {"every_m": 6.8, "sill_m": 13.2, "height_m": 3.0, "width_m": 1.3}},
     "aisles": [{"side": "south", "from_m": -26.8, "to_m": 21.3, "wall_m": -16.0, "eave_m": 7.5, "top_m": 12.4,
                 "windows": {"every_m": 6.8, "sill_m": 2.6, "height_m": 3.4, "width_m": 1.3}}, ...],
     "choir":  {"from_m": 14.5, "to_m": 24.1, "centre_m": 0.9, "half_width_m": 5.4, "apse_centre_m": 26.3, "apse_faces": 5,
                "eave_m": 15.2, "ridge_m": 20.4,
                "windows": {"sill_m": 3.4, "height_m": 7.6, "width_m": 2.4, "mullions": 2}, "buttress": {...}},
     "porch":  {"side": "south", "u_m": -9, "width_m": 4.4, "depth_m": 2.6, "height_m": 3.8},
     "tower":  {"u_m": 18.9, "v_m": 9.75, "width_m": 11.6, "wall_top_m": 44.8, "corbel_band": {...}, "parapet": {...},
                "roof": {...}, "lantern": {...}, "spire": {...}, "turrets": ["south-west", "north-east"],
                "clocks": [{"face": "south", "y_m": 33.5, "dial_m": 4.8}], "belfry": {...}, "string_course_m": [...]}}

Faces are flat colours of the model. Window glass is dark with stone mullions; clocks use the dial of the sectioned hall.
"""

from math import atan2, cos, hypot, pi, sin, sqrt

from shapely.geometry import Polygon
from shapely.geometry.polygon import orient

from .landmark_next import _Surfaces
from .landmark_sections import _arch, _dial, _outward, _rect

SINK_M = 1.5
STEP = 0.04


def _require(mapping, key, where):
    if key not in mapping:
        raise ValueError(f"{where}: missing '{key}'")
    return mapping[key]


class _Frame:
    """The church's frame: u along the long axis (east end first), v to the left, over the footprint's centroid."""

    def __init__(self, ring):
        polygon = Polygon(ring)
        corners = list(polygon.minimum_rotated_rectangle.exterior.coords)[:4]
        (a, b) = max(((corners[i], corners[(i + 1) % 4]) for i in range(4)), key=lambda e: hypot(e[1][0] - e[0][0], e[1][1] - e[0][1]))
        length = hypot(b[0] - a[0], b[1] - a[1])
        ax, az = (b[0] - a[0]) / length, (b[1] - a[1]) / length
        if ax < 0:
            ax, az = -ax, -az
        self.ax, self.az = ax, az
        self.vx, self.vz = az, -ax            # to the left of a viewer looking along +u when z points south
        self.sign = 1 if polygon.exterior.is_ccw else -1
        self.yaw = -atan2(az, ax)

    def xz(self, u, v):
        return (self.ax * u + self.vx * v, self.az * u + self.vz * v)

    def at(self, u, v, y):
        x, z = self.xz(u, v)
        return [x, y, z]


class _Plane:
    """A vertical wall from uv point p0 towards p1 whose outside is the unit uv direction `out`."""

    def __init__(self, frame, p0, p1, out):
        self.frame, self.p0 = frame, p0
        self.length = hypot(p1[0] - p0[0], p1[1] - p0[1])
        self.d = ((p1[0] - p0[0]) / self.length, (p1[1] - p0[1]) / self.length)
        self.out = out
        ox, oz = frame.xz(*out)
        self.normal = (ox, 0.0, oz)
        # the viewer looks against the normal; their right-hand side is (nz, -nx) in the x/z plane
        rx, rz = oz, -ox
        dx, dz = frame.xz(*self.d)
        self.flip = 1 if dx * rx + dz * rz >= 0 else -1  # +1: s grows to the viewer's right

    def at(self, s, y, step=0.0):
        u = self.p0[0] + self.d[0] * s + self.out[0] * step
        v = self.p0[1] + self.d[1] * s + self.out[1] * step
        return self.frame.at(u, v, y)

    def face(self, surfaces, color, outline, step=STEP):
        surfaces.face(color, _outward([self.at(s, y, step) for s, y in outline], self.normal))

    def centre(self):
        return self.length / 2


def _pointed(c, half, low, spring, rise=None, steps=6):
    """A pointed (equilateral) arch outline: (s, y) points from the lower left round to the lower right."""
    rise = rise if rise is not None else half * 1.73
    left = [(c - half, low), (c + half, low), (c + half, spring)]
    r = 2 * half
    # right arc centred at the left springer, left arc at the right springer
    for k in range(1, steps + 1):
        a = k / steps * (pi / 3)
        left.append((c - half + r * cos(a), spring + r * sin(a)))
    for k in range(steps - 1, 0, -1):
        a = k / steps * (pi / 3)
        left.append((c + half - r * cos(a), spring + r * sin(a)))
    left.append((c - half, spring))
    return left


class _Church:
    def __init__(self, model, frame, params):
        self.model, self.frame, self.params = model, _Frame(frame["ring"]), params
        self.surfaces = _Surfaces()
        self.wall = params.get("wall", "#ece9e0")
        self.roof = params.get("roof", "#74594b")
        self.stone = params.get("stone", "#9b9a93")
        self.glass = params.get("glass", "#364048")
        self.bars = params.get("bars", "#cfcabd")

    # --- solids -----------------------------------------------------------------------------------------------------------
    def quad(self, color, pts, inside):
        """A flat face whose front looks away from the interior point `inside` (uv + y)."""
        p = [self.frame.at(*q) if len(q) == 3 else q for q in pts]
        centre = [sum(c) / len(p) for c in zip(*p)]
        x0, y0, z0 = p[0]; x1, y1, z1 = p[1]; x2, y2, z2 = p[2]
        n = ((y1 - y0) * (z2 - z0) - (z1 - z0) * (y2 - y0), (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0), (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0))
        ins = self.frame.at(*inside)
        if sum(n[i] * (centre[i] - ins[i]) for i in range(3)) < 0:
            p = p[::-1]
        self.surfaces.face(color, p)

    def roof_face(self, color, pts):
        """A roof slope: its front looks up."""
        p = [self.frame.at(*q) for q in pts]
        x0, y0, z0 = p[0]; x1, y1, z1 = p[1]; x2, y2, z2 = p[2]
        ny = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0)
        self.surfaces.face(color, p if ny >= 0 else p[::-1])

    def prism(self, ring_uv, low, high, walls, top):
        pts = [self.frame.xz(u, v) for u, v in ring_uv]
        poly = Polygon(pts).buffer(0)
        self.surfaces.prism(list(orient(poly, sign=self.frame.sign).exterior.coords), low, high, walls, top)

    # --- parts ------------------------------------------------------------------------------------------------------------
    def nave(self):
        n = _require(self.params, "nave", "church")
        u0, u1, cv, hw = float(n["from_m"]), float(n["to_m"]), float(n.get("centre_m", 0.0)), float(n["half_width_m"])
        eave, ridge = float(n["eave_m"]), float(n["ridge_m"])
        over = float(n.get("overhang_m", 0.35))
        slope = (ridge - eave) / hw
        inside = (0.5 * (u0 + u1), cv, eave * 0.5)
        for side in (-1, 1):
            v = cv + side * hw
            # wall below the eave, and the roof over it
            self.quad(self.wall, [(u0, v, -SINK_M), (u1, v, -SINK_M), (u1, v, eave), (u0, v, eave)], inside)
            ev = cv + side * (hw + over)
            self.roof_face(self.roof, [(u0 - over, ev, eave - over * slope), (u1 + 0.05, ev, eave - over * slope), (u1 + 0.05, cv, ridge), (u0 - over, cv, ridge)])
        for u in (u0, u1):
            gable = [(u, cv - hw, -SINK_M), (u, cv + hw, -SINK_M), (u, cv + hw, eave), (u, cv, ridge), (u, cv - hw, eave)]
            self.quad(self.wall, gable, (0.5 * (u0 + u1), cv, eave * 0.5))
        self.nave_spec = (u0, u1, cv, hw, eave, ridge)
        self.windows_along(n.get("windows"), u0, u1, cv + hw, +1, eave_cap=eave)
        self.windows_along(n.get("windows"), u0, u1, cv - hw, -1, eave_cap=eave)
        gw = n.get("west_window")
        if gw:
            plane = _Plane(self.frame, (u0, cv + hw), (u0, cv - hw), (-1, 0))
            c, half = plane.centre(), float(gw["width_m"]) / 2
            plane.face(self.surfaces, self.stone, _pointed(c, half + 0.3, float(gw["sill_m"]) - 0.3, float(gw["sill_m"]) + float(gw["height_m"]) - 2.4 * half), 0.02)
            plane.face(self.surfaces, self.glass, _pointed(c, half, float(gw["sill_m"]), float(gw["sill_m"]) + float(gw["height_m"]) - 2.4 * half), 0.05)

    def aisle(self, spec):
        side = -1 if spec["side"] == "south" else 1
        u0, u1 = float(spec["from_m"]), float(spec["to_m"])
        vw, eave, top = float(spec["wall_m"]), float(spec["eave_m"]), float(spec["top_m"])
        nave = self.nave_spec
        vn = nave[2] + side * nave[3]          # the nave wall the roof leans on
        inside = (0.5 * (u0 + u1), 0.5 * (vw + vn), eave * 0.5)
        self.quad(self.wall, [(u0, vw, -SINK_M), (u1, vw, -SINK_M), (u1, vw, eave), (u0, vw, eave)], inside)
        over = 0.3
        ve = vw + side * over
        slope = (top - eave) / abs(vn - vw)
        self.roof_face(self.roof, [(u0 - over, ve, eave - over * slope), (u1, ve, eave - over * slope), (u1, vn, top), (u0 - over, vn, top)])
        for u in (u0, u1):
            end = [(u, vw, -SINK_M), (u, vn, -SINK_M), (u, vn, top), (u, vw, eave)]
            self.quad(self.wall, end, (0.5 * (u0 + u1), 0.5 * (vw + vn), top * 0.4))
        self.windows_along(spec.get("windows"), u0, u1, vw, side, eave_cap=eave)
        for d in spec.get("dormers", []):
            self.dormer(float(d["u_m"]), side, vw, vn, eave, top, d)

    def dormer(self, u, side, vw, vn, eave, top, spec):
        """A small gabled dormer window in a lean-to roof."""
        t = float(spec.get("along", 0.45))
        v = vw + (vn - vw) * t
        y = eave + (top - eave) * t
        w, h = float(spec.get("width_m", 1.3)), float(spec.get("height_m", 1.4))
        out = side
        front = v + out * 0.0
        base = (u - w / 2, u + w / 2)
        top_y = y + h
        # front wall (facing outwards, towards the eave side)
        self.quad(self.wall, [(base[0], front, y), (base[1], front, y), (base[1], front, top_y), (base[0], front, top_y)], (u, v - out * 0.5, y + h / 2))
        self.quad(self.glass, [(base[0] + 0.2, front + out * 0.04, y + 0.2), (base[1] - 0.2, front + out * 0.04, y + 0.2), (base[1] - 0.2, front + out * 0.04, top_y - 0.2), (base[0] + 0.2, front + out * 0.04, top_y - 0.2)], (u, v - out * 0.5, y + h / 2))
        back = v - out * 1.3
        ridge_y = top_y + 0.5
        self.roof_face(self.roof, [(base[0] - 0.15, front + out * 0.25, top_y), (u, front + out * 0.25, ridge_y), (u, back, ridge_y + 0.8), (base[0] - 0.15, back, top_y + 0.4)])
        self.roof_face(self.roof, [(base[1] + 0.15, front + out * 0.25, top_y), (u, front + out * 0.25, ridge_y), (u, back, ridge_y + 0.8), (base[1] + 0.15, back, top_y + 0.4)])

    def windows_along(self, spec, u0, u1, v, side, eave_cap):
        if not spec:
            return
        plane = _Plane(self.frame, (u0, v), (u1, v), (0, side))
        every, sill, height, width = float(spec["every_m"]), float(spec["sill_m"]), float(spec["height_m"]), float(spec["width_m"])
        skip = [float(x) for x in spec.get("skip_u_m", [])]
        margin = float(spec.get("margin_m", every / 2))
        n = max(1, int((u1 - u0 - 2 * margin) // every) + 1)
        for k in range(n):
            u = u0 + margin + k * every
            if any(abs(u - s) < width + 1 for s in skip):
                continue
            c = u - u0
            half = width / 2
            spring = sill + height - 2.0 * half * 0.866
            top_cap = sill + height
            if top_cap > eave_cap - 0.2:
                spring -= top_cap - (eave_cap - 0.2)
            plane.face(self.surfaces, self.stone, _pointed(c, half + 0.22, sill - 0.2, spring - 0.1), 0.02)
            plane.face(self.surfaces, self.glass, _pointed(c, half, sill, spring), 0.05)
            plane.face(self.surfaces, self.bars, _rect(c, 0.04, sill, spring + 0.3), 0.07)

    def choir(self):
        c = _require(self.params, "choir", "church")
        u0, u1, cv, hw = float(c["from_m"]), float(c["to_m"]), float(c["centre_m"]), float(c["half_width_m"])
        eave, ridge = float(c["eave_m"]), float(c["ridge_m"])
        uc = float(c["apse_centre_m"])
        faces = int(c.get("apse_faces", 5))
        # the apse: half of a regular polygon around (uc, cv) with across-flats width 2 hw; its first and last faces
        # continue the straight walls
        sides = 2 * (faces - 1)
        R = hw / cos(pi / sides)
        step = 2 * pi / sides
        apse = [(uc + R * cos(pi / 2 + step / 2 - step * k), cv + R * sin(pi / 2 + step / 2 - step * k)) for k in range(faces + 1)]
        self.apse = apse
        # straight bay walls
        inside = (0.5 * (u0 + apse[0][0]), cv, eave * 0.5)
        for side in (-1, 1):
            v = cv + side * hw
            ua = apse[0][0] if side > 0 else apse[-1][0]
            self.quad(self.wall, [(u0, v, -SINK_M), (ua, v, -SINK_M), (ua, v, eave), (u0, v, eave)], inside)
        # apse walls
        centre = (uc, cv, eave * 0.5)
        for a, b in zip(apse, apse[1:]):
            self.quad(self.wall, [(a[0], a[1], -SINK_M), (b[0], b[1], -SINK_M), (b[0], b[1], eave), (a[0], a[1], eave)], centre)
        # roof: two slopes over the straight bay and the ridge's end over the apse; fans round it
        ru = float(c.get("ridge_end_m", uc + 1.0))
        for side in (-1, 1):
            ev = cv + side * hw
            ua = apse[0][0] if side > 0 else apse[-1][0]
            self.roof_face(self.roof, [(u0, ev, eave), (ua, ev, eave), (ru, cv, ridge), (u0, cv, ridge)])
        top = (ru, cv, ridge)
        for a, b in zip(apse, apse[1:]):
            self.roof_face(self.roof, [(a[0], a[1], eave), (b[0], b[1], eave), top])
        # the gable of the nave above the choir roof is the nave's end wall
        # windows on the apse faces and on the straight south wall
        spec = c.get("windows")
        if spec:
            for i, (a, b) in enumerate(zip(apse, apse[1:])):
                if i in spec.get("faces", [1, 2, 3]):
                    mid = ((a[0] + b[0]) / 2 - uc, (a[1] + b[1]) / 2 - cv)
                    norm = hypot(*mid)
                    out = (mid[0] / norm, mid[1] / norm)
                    plane = _Plane(self.frame, a, b, out)
                    self.window(plane, spec)
        bu = c.get("buttress")
        if bu:
            for a in apse[1:-1] if bu.get("inner_only") else apse:
                out = (a[0] - uc, a[1] - cv)
                n = hypot(*out) or 1
                self.buttress((a[0], a[1]), (out[0] / n, out[1] / n), bu, eave)
        self.choir_spec = (u0, uc, cv, hw, eave, ridge, ru)
        # east gable wall of the nave above the choir roof is drawn by the nave; the gable's wall colour is the nave's

    def window(self, plane, spec):
        c = plane.centre()
        width, sill, height = float(spec["width_m"]), float(spec["sill_m"]), float(spec["height_m"])
        half = width / 2
        spring = sill + height - half * 1.73
        plane.face(self.surfaces, self.stone, _pointed(c, half + 0.3, sill - 0.3, spring - 0.1), 0.02)
        plane.face(self.surfaces, self.glass, _pointed(c, half, sill, spring), 0.05)
        n = int(spec.get("mullions", 1))
        for k in range(1, n + 1):
            x = c - half + width * k / (n + 1)
            plane.face(self.surfaces, self.bars, _rect(x, 0.05, sill, spring + 1.0 * half), 0.07)
        # a transom of tracery: one horizontal bar and a small circle at the head
        plane.face(self.surfaces, self.bars, _rect(c, half, spring - 0.05, spring + 0.05), 0.07)

    def buttress(self, at, out, spec, eave):
        w, d, h = float(spec.get("width_m", 0.9)), float(spec.get("depth_m", 1.2)), float(spec.get("height_m", eave - 1.5))
        # a pier standing out of the wall at the vertex, with a sloping top
        tx, ty = -out[1], out[0]
        corners = [(at[0] + tx * w / 2, at[1] + ty * w / 2), (at[0] - tx * w / 2, at[1] - ty * w / 2),
                   (at[0] - tx * w / 2 + out[0] * d, at[1] - ty * w / 2 + out[1] * d), (at[0] + tx * w / 2 + out[0] * d, at[1] + ty * w / 2 + out[1] * d)]
        self.prism(corners, -SINK_M, h, self.stone, self.stone)

    def porch(self):
        p = self.params.get("porch")
        if not p:
            return
        side = -1 if p["side"] == "south" else 1
        u, w, d, h = float(p["u_m"]), float(p["width_m"]), float(p["depth_m"]), float(p["height_m"])
        aisle = next(a for a in self.params["aisles"] if a["side"] == p["side"])
        v = float(aisle["wall_m"])
        plane = _Plane(self.frame, (u - w / 2, v), (u + w / 2, v), (0, side))
        # door
        door = float(p.get("door_width_m", 2.4)), float(p.get("door_height_m", 3.6))
        c = plane.centre()
        plane.face(self.surfaces, self.stone, _pointed(c, door[0] / 2 + 0.3, 0.0, door[1] - door[0] * 0.866, ), 0.02)
        plane.face(self.surfaces, p.get("door", "#4a3426"), _pointed(c, door[0] / 2, 0.0, door[1] - door[0] * 0.866), 0.06)
        # steps
        self.prism([(u - w / 2, v + side * 0.0), (u + w / 2, v + side * 0.0), (u + w / 2, v + side * 1.6), (u - w / 2, v + side * 1.6)], -SINK_M, 0.35, self.stone, self.stone)
        # timber canopy: a lean-to roof on two brackets
        roof = p.get("roof", self.roof)
        y0, y1 = h, h - 0.9
        wing = 0.5
        self.roof_face(roof, [(u - w / 2 - wing, v + side * 0.1, y0), (u + w / 2 + wing, v + side * 0.1, y0), (u + w / 2 + wing, v + side * d, y1), (u - w / 2 - wing, v + side * d, y1)])
        self.quad(p.get("timber", "#5a4030"), [(u - w / 2 - wing, v + side * d, y1), (u + w / 2 + wing, v + side * d, y1), (u + w / 2 + wing, v + side * d, y1 - 0.25), (u - w / 2 - wing, v + side * d, y1 - 0.25)], (u, v + side * 0.5, y1 - 1))

    # --- tower ------------------------------------------------------------------------------------------------------------
    def tower(self):
        t = self.params.get("tower")
        if not t:
            return
        cu, cv, w = float(t["u_m"]), float(t["v_m"]), float(t["width_m"])
        top = float(t["wall_top_m"])
        stone = t.get("stone", "#bdb9ac")
        band = t.get("band", "#a9a59a")
        half = w / 2
        ring = [(cu - half, cv - half), (cu + half, cv - half), (cu + half, cv + half), (cu - half, cv + half)]
        self.prism(ring, -SINK_M, top, stone, stone)
        faces = {"south": ((cu - half, cv - half), (cu + half, cv - half), (0, -1)), "east": ((cu + half, cv - half), (cu + half, cv + half), (1, 0)),
                 "north": ((cu + half, cv + half), (cu - half, cv + half), (0, 1)), "west": ((cu - half, cv + half), (cu - half, cv - half), (-1, 0))}
        planes = {k: _Plane(self.frame, a, b, o) for k, (a, b, o) in faces.items()}
        for y in t.get("string_courses_m", []):
            for plane in planes.values():
                plane.face(self.surfaces, band, [(0, y), (w, y), (w, y + 0.45), (0, y + 0.45)], 0.12)
        # masonry courses: thin dark joints round the shaft, so the rubble does not read as one flat plane
        joint = t.get("joint", "#8f8b80")
        step_m = float(t.get("course_m", 1.1))
        y = float(t.get("courses_from_m", 12.0))
        while y < top - 0.3:
            for plane in planes.values():
                plane.face(self.surfaces, joint, [(0, y), (w, y), (w, y + 0.05), (0, y + 0.05)], 0.06)
            y += step_m
        bel = t.get("belfry")
        if bel:
            for plane in planes.values():
                self.belfry_windows(plane, bel)
        for slit in t.get("slits", []):
            plane = planes[slit["face"]]
            c = float(slit.get("s_m", w / 2))
            plane.face(self.surfaces, self.glass, _pointed(c, 0.25, float(slit["y_m"]), float(slit["y_m"]) + 1.2), 0.05)
        for clock in t.get("clocks", []):
            plane = planes[clock["face"]]
            radius = float(clock["dial_m"]) / 2
            y = float(clock["y_m"])

            def place(h, yy, step, plane=plane):
                return plane.at(plane.centre() + h * plane.flip, yy, 0.1 + step)

            _dial(self.surfaces, place, plane.normal, 0.0, y, radius, dict(clock, rim=clock.get("rim", "#c79b2e"), dial=clock.get("dial", "#a8432a")))
        # corbelled parapet: a projecting band with dark arched recesses, merlons on top
        cb = t.get("corbel_band", {})
        proj = float(cb.get("projection_m", 0.8))
        y_band0, y_band1 = top, top + float(cb.get("height_m", 1.3))
        hb = half + proj
        outer = [(cu - hb, cv - hb), (cu + hb, cv - hb), (cu + hb, cv + hb), (cu - hb, cv + hb)]
        self.prism(outer, y_band0, y_band1, cb.get("color", band), cb.get("color", band))
        bp = {"south": _Plane(self.frame, (cu - hb, cv - hb), (cu + hb, cv - hb), (0, -1)), "east": _Plane(self.frame, (cu + hb, cv - hb), (cu + hb, cv + hb), (1, 0)),
              "north": _Plane(self.frame, (cu + hb, cv + hb), (cu - hb, cv + hb), (0, 1)), "west": _Plane(self.frame, (cu - hb, cv + hb), (cu - hb, cv - hb), (-1, 0))}
        arch_w = float(cb.get("arch_m", 1.1))
        for plane in bp.values():
            n = int(plane.length // (arch_w * 1.5))
            for k in range(n):
                c = (k + 0.5) * plane.length / n
                plane.face(self.surfaces, cb.get("recess", "#3a3733"), _arch(c, arch_w / 2, y_band0 + 0.15, y_band1 - arch_w / 2 - 0.1, steps=5), 0.03)
        # merlons
        pt = t.get("parapet", {})
        ph = float(pt.get("height_m", 1.4))
        merlon = float(pt.get("merlon_m", 1.0))
        gap = float(pt.get("gap_m", 0.7))
        for plane in bp.values():
            n = max(1, int(plane.length // (merlon + gap)))
            pitch = plane.length / n
            for k in range(n):
                s0 = k * pitch + gap / 2
                s1 = s0 + pitch - gap
                u0 = plane.p0[0] + plane.d[0] * s0; v0 = plane.p0[1] + plane.d[1] * s0
                u1 = plane.p0[0] + plane.d[0] * s1; v1 = plane.p0[1] + plane.d[1] * s1
                ox, oy = plane.out
                th = 0.5
                self.prism([(u0, v0), (u1, v1), (u1 - ox * th, v1 - oy * th), (u0 - ox * th, v0 - oy * th)], y_band1, y_band1 + ph, cb.get("color", band), cb.get("color", band))
        # the roof floor inside the parapet and the pyramid
        rf = t.get("roof", {})
        base_y = y_band1 + 0.15
        rh = float(rf.get("half_base_m", half - 0.3))
        rise = float(rf.get("rise_m", 7.6))
        top_half = float(rf.get("top_half_m", 1.3))
        ry = base_y + rise
        roof_color = rf.get("color", self.roof)
        base = [(cu - rh, cv - rh), (cu + rh, cv - rh), (cu + rh, cv + rh), (cu - rh, cv + rh)]
        apex = [(cu - top_half, cv - top_half), (cu + top_half, cv - top_half), (cu + top_half, cv + top_half), (cu - top_half, cv + top_half)]
        for i in range(4):
            j = (i + 1) % 4
            self.roof_face(roof_color, [(base[i][0], base[i][1], base_y), (base[j][0], base[j][1], base_y), (apex[j][0], apex[j][1], ry), (apex[i][0], apex[i][1], ry)])
        self.roof_face(roof_color, [(a[0], a[1], ry) for a in apex])
        # lantern, cap and spire
        lt = t.get("lantern", {})
        lh = float(lt.get("height_m", 2.8))
        lw = top_half
        self.prism([(cu - lw, cv - lw), (cu + lw, cv - lw), (cu + lw, cv + lw), (cu - lw, cv + lw)], ry, ry + lh, lt.get("color", "#2e302f"), lt.get("color", "#2e302f"))
        cap_y = ry + lh
        cap_h = float(lt.get("cap_m", 3.4))
        green = t.get("copper", "#6f9a8c")
        cb_half = lw + 0.25
        capring = [(cu - cb_half, cv - cb_half), (cu + cb_half, cv - cb_half), (cu + cb_half, cv + cb_half), (cu - cb_half, cv + cb_half)]
        mid = [(cu - 0.45, cv - 0.45), (cu + 0.45, cv - 0.45), (cu + 0.45, cv + 0.45), (cu - 0.45, cv + 0.45)]
        for i in range(4):
            j = (i + 1) % 4
            self.roof_face(green, [(capring[i][0], capring[i][1], cap_y), (capring[j][0], capring[j][1], cap_y), (mid[j][0], mid[j][1], cap_y + cap_h), (mid[i][0], mid[i][1], cap_y + cap_h)])
        spire_h = float(t.get("spire_height_m", 6.0))
        needle = 0.45
        tip = (cu, cv, cap_y + cap_h + spire_h)
        for i in range(4):
            j = (i + 1) % 4
            self.roof_face(green, [(mid[i][0] * 1, mid[i][1] * 1, cap_y + cap_h), (mid[j][0], mid[j][1], cap_y + cap_h), tip])
        self.tower_top = tip[2]
        # finial: a small gold sphere is a mesh of the model; use a short box instead
        self.model.box(self.frame.at(cu, cv, tip[2] + 0.2), [0.35, 0.5, 0.35], t.get("gold", "#c9a42c"), yaw=self.frame.yaw)
        for name in t.get("turrets", []):
            self.turret(name, cu, cv, half, top, t)
        self.tower_spec = (cu, cv, w, ry)

    def belfry_windows(self, plane, spec):
        y0, h = float(spec["sill_m"]), float(spec["height_m"])
        width = float(spec.get("width_m", 1.6))
        c = plane.centre()
        half = width / 2
        spring = y0 + h - half * 1.73
        plane.face(self.surfaces, self.stone, _pointed(c, half + 0.3, y0 - 0.3, spring - 0.1), 0.1)
        plane.face(self.surfaces, self.glass, _pointed(c, half, y0, spring), 0.14)
        plane.face(self.surfaces, self.bars, _rect(c, 0.05, y0, spring + half), 0.16)

    def turret(self, name, cu, cv, half, top, t):
        sx = 1 if "east" in name else -1
        sy = 1 if "north" in name else -1
        x = cu + sx * (half + 0.1)
        y = cv + sy * (half + 0.1)
        r = float(t.get("turret_radius_m", 0.95))
        y0 = top - 1.2
        y1 = top + 4.6
        sides = 6
        ring = [(x + r * cos(2 * pi * k / sides + pi / 6), y + r * sin(2 * pi * k / sides + pi / 6)) for k in range(sides)]
        stone = t.get("stone", "#bdb9ac")
        self.prism(ring, y0, y1, stone, stone)
        cone = t.get("turret_roof", "#59606a")
        tip = (x, y, y1 + 3.6)
        for i in range(sides):
            j = (i + 1) % sides
            self.roof_face(cone, [(ring[i][0], ring[i][1], y1), (ring[j][0], ring[j][1], y1), tip])
        self.model.box(self.frame.at(x, y, y1 + 3.7), [0.18, 0.45, 0.18], t.get("gold", "#c9a42c"), yaw=self.frame.yaw)

    # --- whole church ---------------------------------------------------------------------------------------------------
    def build(self):
        from .landmark_generic import _declare_body, _declare_vertical

        self.nave()
        for aisle in self.params.get("aisles", []):
            self.aisle(aisle)
        self.choir()
        self.porch()
        self.tower()
        self.surfaces.finish(self.model)
        u0, u1, cv, hw, eave, ridge = self.nave_spec
        _declare_body(self.model, eave, dict(kind="gable", height_m=ridge - eave))
        t = self.params.get("tower")
        if t:
            x, z = self.frame.xz(float(t["u_m"]), float(t["v_m"]))
            top = self.tower_spec[3]
            _declare_vertical(self.model, x=x, z=z, plan="square", width_m=float(t["width_m"]), base_m=0.0, top_m=top, top="pyramid", yaw=self.frame.yaw)


def gothic_church(model, frame):
    """A basilica with aisles, a polygonal choir and a tower, from `params` (see the module docstring)."""
    params = frame.get("params") or {}
    _Church(model, frame, params).build()
