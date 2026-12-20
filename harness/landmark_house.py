# SPDX-License-Identifier: GPL-3.0-or-later
"""Generic town house: a plastered box with window rows, corner pilasters or quoins, bands and a cornice, a door, a pitched or
hipped roof of tile courses, an optional shaped gable with a clock, and an optional belfry on the ridge.

Everything is in metres in the house's own frame: the origin is the centroid of the mapped footprint; `u` runs along the long
side of the footprint or along `bearing_deg` (a compass bearing), `v` to the left of a viewer looking along +u. The faces are
`u+`, `u-`, `v+`, `v-` by the direction they look; on a face `s` runs from its left end to its right as seen from outside, and `y`
is the height above the ground at the footprint. Nothing here is specific to one house.

    {"bearing_deg": 193, "centre_m": [1.55, -1.8], "width_u_m": 13.9, "width_v_m": 8.4, "eave_m": 16.8,
     "wall": "#e3cd93", "trim": "#a9a8a0",
     "plinth": {"height_m": 0.9, "color": "#8e8b83"},
     "corners": {"kind": "pilaster", "width_m": 0.9, "color": "#a9a8a0", "faces": ["u+", "v+"]},
     "bands": [{"y_m": 4.2, "height_m": 0.25, "color": "#a9a8a0", "faces": ["u+"]}],
     "cornice": {"height_m": 0.9, "projection_m": 0.6, "color": "#a9a8a0", "faces": ["u+"]},
     "windows": [{"face": "u+", "sill_m": 5.0, "height_m": 2.5, "width_m": 1.2, "axes_m": [2.4, 5.7],
                  "frame": {"color": "#a9a8a0", "width_m": 0.22}, "glass": "#2c3338", "bars": {"color": "#f0eee6", "rows": 3},
                  "hood": {"height_m": 0.5, "color": "#a9a8a0"}}],
     "door": {"face": "u+", "s_m": 6.4, "width_m": 1.4, "height_m": 2.6, "arch": true, "surround": "#a9a8a0"},
     "roof": {"kind": "gable", "ridge_axis": "u", "rise_m": 5.0, "overhang_m": 0.4, "color": "#5b4f4a", "alt": "#675a54"},
     "gable": {"face": "u+", "baroque": {"shoulder_s_m": 1.5, "shoulder_h_m": 1.8, "peak_h_m": 4.6, "foot_h_m": 0.6},
               "trim": "#a9a8a0", "trim_m": 0.35, "thickness_m": 0.45,
               "windows": [{"s_m": 1.0, "y_m": 0.5, "width_m": 0.8, "height_m": 1.3}],
               "clock": {"s_m": 4.2, "y_m": 2.4, "dial_m": 3.1, "inner": "#35566e", "gold": "#d8b24c"},
               "finial": {"height_m": 1.4, "color": "#a9a8a0"}},
     "belfry": {"at_m": [3.4, -0.4], "half_m": 0.85, "height_m": 2.0, "color": "#d6d0c2", "cap": {"kind": "onion", "height_m": 2.6,
                "color": "#6f9a8c"}, "ball": "#d8b24c"}}
"""

from math import atan2, cos, hypot, pi, radians, sin

from shapely import constrained_delaunay_triangles
from shapely.geometry import Polygon
from shapely.geometry.polygon import orient

from .landmark_church import SINK_M, _Frame, _Plane
from .landmark_next import _sides, _Surfaces
from .landmark_sections import FACE_STEP_M, _arch, _dial, _outward, _rect
from .landmark_tower import _random, _require

FACES = ("u+", "u-", "v+", "v-")
ROOF_KINDS = {"gable", "hip", "flat"}


def baroque_profile(length, spec):
    """A shaped (Schweif-) gable outline as (s, height above the eave) points from the left foot to the right foot: a volute
    that rises in an S from `foot_h_m` to the shoulder at `shoulder_s_m`, then an arch to `peak_h_m` in the middle."""
    shoulder_s, shoulder_h = float(spec["shoulder_s_m"]), float(spec["shoulder_h_m"])
    peak, foot = float(spec["peak_h_m"]), float(spec.get("foot_h_m", 0.0))
    steps = int(spec.get("steps", 6))
    left = [(shoulder_s * k / steps, foot + (shoulder_h - foot) * (3 * (k / steps) ** 2 - 2 * (k / steps) ** 3)) for k in range(steps)]
    arc = [(shoulder_s + (length / 2 - shoulder_s) * k / (2 * steps), shoulder_h + (peak - shoulder_h) * sin(pi / 2 * k / (2 * steps)))
           for k in range(2 * steps + 1)]
    half = left + arc
    return half + [(length - s, h) for s, h in reversed(half[:-1])]


def stepped_profile(length, spec):
    """A crow-step gable outline as (s, height above the eave) points: `steps` steps up each side to `peak_h_m`, from `foot_h_m`."""
    steps, peak, foot = int(spec["steps"]), float(spec["peak_h_m"]), float(spec.get("foot_h_m", 0.0))
    dh, w = (peak - foot) / steps, length / 2 / steps
    half = []
    for i in range(steps):
        half += [(i * w, foot + i * dh), (i * w, foot + (i + 1) * dh)]
    half.append((length / 2, peak))
    return half + [(length - x, h) for x, h in reversed(half[:-1])]


class _EdgePlane:
    """A wall along one edge of the mapped footprint, with the interface of `_Plane`: `s` runs to the viewer's right."""

    def __init__(self, side):
        self.side, self.length = side, side.length
        self.normal = (side.nx, 0.0, side.nz)
        self.flip = 1

    def at(self, s, y, step=0.0):
        x, z = self.side.at(1 - s / self.length, step)
        return [x, y, z]

    def face(self, surfaces, color, outline, step=FACE_STEP_M):
        surfaces.face(color, _outward([self.at(s, y, step) for s, y in outline], self.normal))


class _House:
    def __init__(self, model, frame, params):
        self.model, self.params = model, params
        self.frame = _Frame(frame["ring"])
        if (bearing := params.get("bearing_deg")) is not None:
            b = radians(float(bearing))
            self.frame.ax, self.frame.az = sin(b), -cos(b)
            self.frame.vx, self.frame.vz = self.frame.az, -self.frame.ax
            self.frame.yaw = -atan2(self.frame.az, self.frame.ax)
        self.surfaces = _Surfaces()
        self.random = _random(params.get("seed", 5))
        self.eave = float(_require(params, "eave_m", "house"))
        self.wall = params.get("wall", "#e3cd93")
        self.trim = params.get("trim", "#a9a8a0")
        self.footprint = bool(params.get("footprint"))
        if self.footprint:
            self.ring = frame["ring"]
            self.planes = {f"e{i}": _EdgePlane(side) for i, side in enumerate(_sides(self.ring))}
            self.wu = self.wv = self.cu = self.cv = 0.0
        else:
            self.wu = float(_require(params, "width_u_m", "house"))
            self.wv = float(_require(params, "width_v_m", "house"))
            self.cu, self.cv = (float(x) for x in params.get("centre_m", [0, 0]))
            hu, hv, cu, cv = self.wu / 2, self.wv / 2, self.cu, self.cv
            self.planes = {
                "v-": _Plane(self.frame, (cu - hu, cv - hv), (cu + hu, cv - hv), (0, -1)),
                "u+": _Plane(self.frame, (cu + hu, cv - hv), (cu + hu, cv + hv), (1, 0)),
                "v+": _Plane(self.frame, (cu + hu, cv + hv), (cu - hu, cv + hv), (0, 1)),
                "u-": _Plane(self.frame, (cu - hu, cv + hv), (cu - hu, cv - hv), (-1, 0)),
            }
        roof = params.get("roof", {"kind": "flat"})
        self.roof_spec = roof
        self.kind = roof.get("kind", "hip" if self.footprint else "gable")
        if self.kind not in ROOF_KINDS or self.footprint and self.kind == "gable":
            raise ValueError(f"house roof kind must be one of {sorted(ROOF_KINDS - ({'gable'} if self.footprint else set()))}, got {self.kind!r}")
        self.ridge_axis = roof.get("ridge_axis", "u")
        if self.ridge_axis not in ("u", "v"):
            raise ValueError("house roof ridge_axis must be 'u' or 'v'")
        self.rise = float(roof.get("rise_m", roof.get("max_rise_m", 0))) if self.kind != "flat" else 0.0
        self.ends = [f for f in FACES if f[0] == self.ridge_axis] if self.kind == "gable" else []

    # --- helpers -------------------------------------------------------------------------------------------------------
    def polygon(self, plane, color, outline, step=0.0):
        poly = Polygon(outline).buffer(0)
        if poly.is_empty:
            return
        for tri in constrained_delaunay_triangles(poly).geoms:
            pts = list(tri.exterior.coords)[:-1]
            self.surfaces.face(color, _outward([plane.at(s, y, step) for s, y in pts], plane.normal))

    def decal(self, face, color, outline, step=FACE_STEP_M):
        self.planes[face].face(self.surfaces, color, outline, step)

    def faces_of(self, spec):
        faces = spec.get("faces") or list(self.planes)
        for f in faces:
            if f not in self.planes:
                raise ValueError(f"unknown face {f!r}")
        return faces

    def sloped(self, color, pts):
        """A roof quad or triangle wound to face up."""
        p = [self.frame.at(*q) for q in pts]
        x0, y0, z0 = p[0]; x1, y1, z1 = p[1]; x2, y2, z2 = p[2]
        ny = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0)
        self.surfaces.face(color, p if ny >= 0 else p[::-1])

    # --- walls ---------------------------------------------------------------------------------------------------------
    def gable_outline(self, face):
        plane = self.planes[face]
        length = plane.length
        spec = self.params.get("gable") or {}
        if spec.get("face") == face:
            if spec.get("profile"):
                prof = [(float(s), float(h)) for s, h in spec["profile"]]
            elif spec.get("baroque"):
                prof = baroque_profile(length, spec["baroque"])
            elif spec.get("stepped"):
                prof = stepped_profile(length, spec["stepped"])
            else:
                prof = None
            if prof:
                return [(s, self.eave + h) for s, h in prof]
        return [(0.0, self.eave), (length / 2, self.eave + self.rise), (length, self.eave)]

    def walls(self):
        for face, plane in self.planes.items():
            length = plane.length
            outline = [(0, -SINK_M), (length, -SINK_M)]
            if face in self.ends:
                top = self.gable_outline(face)
                outline += [(length, top[-1][1])] + [p for p in reversed(top)] + [(0, top[0][1])]
            else:
                outline += [(length, self.eave), (0, self.eave)]
            self.polygon(plane, self.wall, outline, 0.0)
        self.model_top_cap()

    def model_top_cap(self):
        """A flat lid at the eave so that a flat roof, or the gap under a hipped one, is closed."""
        if self.kind != "flat":
            return
        if self.footprint:
            self.surfaces.roof(list(orient(Polygon(self.ring).buffer(0), sign=-1).exterior.coords), self.eave, self.roof_spec.get("color", "#6f6b63"))
            return
        hu, hv, cu, cv = self.wu / 2, self.wv / 2, self.cu, self.cv
        roof = self.roof_spec.get("color", "#6f6b63")
        self.sloped(roof, [(cu - hu, cv - hv, self.eave), (cu + hu, cv - hv, self.eave), (cu + hu, cv + hv, self.eave), (cu - hu, cv + hv, self.eave)])

    def plinth(self):
        p = self.params.get("plinth")
        if not p:
            return
        for face, plane in self.planes.items():
            self.decal(face, p["color"], _rect(plane.length / 2, plane.length / 2, -SINK_M * 0.3, float(p["height_m"])), 0.04)

    def corners(self):
        c = self.params.get("corners")
        if not c:
            return
        width = float(c.get("width_m", 0.9))
        top = self.eave - float(self.params.get("cornice", {}).get("height_m", 0) if self.params.get("cornice") else 0)
        for face in self.faces_of(c):
            plane = self.planes[face]
            length = plane.length
            if c.get("kind", "pilaster") == "quoins":
                step = float(c.get("step_m", 0.55))
                k, y = 0, 0.0
                while y < top - 0.2:
                    h = min(step, top - y)
                    long = width * (1.0 if k % 2 == 0 else 0.62)
                    for x0, x1 in ((0, long), (length - long, length)):
                        self.decal(face, c["color"], [(x0, y + 0.02), (x1, y + 0.02), (x1, y + h - 0.02), (x0, y + h - 0.02)], 0.05)
                    y, k = y + h, k + 1
            else:
                for x0, x1 in ((0, width), (length - width, length)):
                    self.decal(face, c["color"], [(x0, -SINK_M * 0.3), (x1, -SINK_M * 0.3), (x1, top), (x0, top)], 0.05)
                    cap = c.get("capital_m")
                    if cap:
                        cap = float(cap)
                        self.decal(face, c.get("capital", c["color"]), [(x0 - 0.1, top - cap), (x1 + 0.1, top - cap), (x1 + 0.1, top), (x0 - 0.1, top)], 0.09)

    def bands(self):
        for band in self.params.get("bands", []):
            for face in self.faces_of(band):
                plane = self.planes[face]
                y, h = float(band["y_m"]), float(band["height_m"])
                self.decal(face, band["color"], _rect(plane.length / 2, plane.length / 2, y, y + h), 0.07)

    def cornice(self):
        c = self.params.get("cornice")
        if not c:
            return
        h, proj = float(c["height_m"]), float(c["projection_m"])
        for face in self.faces_of(c):
            plane = self.planes[face]
            length = plane.length
            ext = proj if c.get("wrap", True) else 0.0
            top = self.eave
            at = lambda s, y, k: plane.at(s, y, k)  # noqa: E731
            self.surfaces.face(c["color"], _outward([at(-ext, top, 0), at(length + ext, top, 0), at(length + ext, top, proj), at(-ext, top, proj)], (0, 1, 0)))
            self.surfaces.face(c["color"], _outward([at(-ext, top - h, proj), at(length + ext, top - h, proj), at(length + ext, top, proj), at(-ext, top, proj)], plane.normal))
            self.surfaces.face(self.trim if c.get("under") is None else c["under"],
                               _outward([at(-ext, top - h, 0), at(length + ext, top - h, 0), at(length + ext, top - h, proj), at(-ext, top - h, proj)], (0, -1, 0)))

    def windows(self):
        for spec in self.params.get("windows", []):
            faces = spec["face"] if isinstance(spec["face"], list) else [spec["face"]]
            w, h, sill = float(spec["width_m"]), float(spec["height_m"]), float(spec["sill_m"])
            frame_spec = spec.get("frame") or {}
            fw = float(frame_spec.get("width_m", 0.2))
            glass = spec.get("glass", "#2c3338")
            for face in faces:
                if face not in self.planes:
                    raise ValueError(f"unknown face {face!r}")
                if "axes_m" in spec:
                    axes = spec["axes_m"]
                else:
                    bay, margin = float(spec["bay_m"]), float(spec.get("margin_m", 1.2))
                    length = self.planes[face].length
                    count = int((length - 2 * margin) // bay) + 1 if length > 2 * margin + w else 0
                    start = (length - (count - 1) * bay) / 2 if count else 0
                    axes = [start + k * bay for k in range(count)]
                for s in axes:
                    self.window(face, float(s), sill, w, h, fw, frame_spec.get("color", self.trim), glass, spec)

    def window(self, face, s, sill, w, h, fw, frame, glass, spec, base=0.0):
        arch = spec.get("arch", False)
        hood = spec.get("hood")
        ledge = spec.get("ledge")
        if arch:
            r = w / 2
            self.decal(face, frame, _arch(s, r + fw, sill - fw, sill + h - r), 0.04 + base)
            self.decal(face, glass, _arch(s, r, sill, sill + h - r), 0.07 + base)
        else:
            self.decal(face, frame, _rect(s, w / 2 + fw, sill - fw, sill + h + fw), 0.04 + base)
            self.decal(face, glass, _rect(s, w / 2, sill, sill + h), 0.07 + base)
        lights = int(spec.get("lights", 1))
        if lights > 1:
            mw = float(spec.get("mullion_m", 0.14))
            for k in range(1, lights):
                x = s - w / 2 + w * k / lights
                self.decal(face, frame, _rect(x, mw / 2, sill, sill + h), 0.085 + base)
        bars = spec.get("bars")
        if bars and lights > 1:
            color, rows = bars.get("color", "#f0eee6"), int(bars.get("rows", 2))
            bw = float(bars.get("width_m", 0.04))
            for k in range(lights):
                x = s - w / 2 + w * (k + 0.5) / lights
                self.decal(face, color, _rect(x, bw / 2, sill, sill + h), 0.095 + base)
                for r in range(1, rows):
                    y = sill + h * r / rows
                    self.decal(face, color, _rect(x, w / lights / 2, y - bw / 2, y + bw / 2), 0.095 + base)
        elif bars:
            color, rows = bars.get("color", "#f0eee6"), int(bars.get("rows", 2))
            bw = float(bars.get("width_m", 0.05))
            self.decal(face, color, _rect(s, bw / 2, sill, sill + h - (w / 2 if arch else 0)), 0.09 + base)
            for k in range(1, rows):
                y = sill + h * k / rows
                self.decal(face, color, _rect(s, w / 2, y - bw / 2, y + bw / 2), 0.09 + base)
        if ledge:
            self.decal(face, ledge, _rect(s, w / 2 + fw + 0.12, sill - fw - 0.14, sill - fw), 0.06 + base)
        if hood:
            hh = float(hood["height_m"])
            top = sill + h + fw
            self.decal(face, hood["color"], [(s - w / 2 - fw - 0.1, top), (s + w / 2 + fw + 0.1, top), (s + w / 2 + fw * 0.4, top + hh), (s - w / 2 - fw * 0.4, top + hh)], 0.06 + base)
        shutters = spec.get("shutters")
        if shutters:
            for side in (-1, 1):
                self.decal(face, shutters, _rect(s + side * (w / 2 + fw + 0.25), 0.25, sill - fw, sill + h + fw), 0.05 + base)

    def rustication(self):
        """Courses of dressed stone blocks over the foot of a wall: `height_m`, `colors`, `course_m`, `block_m`, `gap_m`."""
        specs = self.params.get("rustication") or []
        for r in [specs] if isinstance(specs, dict) else specs:
            colors, height = list(r["colors"]), float(r["height_m"])
            course, block, gap = float(r.get("course_m", 0.55)), float(r.get("block_m", 1.2)), float(r.get("gap_m", 0.04))
            draw = _random(r.get("seed", 3))
            for face in self.faces_of(r):
                length = self.planes[face].length
                y = 0.0
                while y < height - 0.05:
                    h = min(course * (0.85 + 0.3 * draw()), height - y)
                    s0 = 0.0
                    while s0 < length - 0.05:
                        w = min(block * (0.7 + 0.6 * draw()), length - s0)
                        self.decal(face, colors[int(draw() * len(colors)) % len(colors)],
                                   [(s0 + gap, y + gap), (s0 + w - gap, y + gap), (s0 + w - gap, y + h - gap), (s0 + gap, y + h - gap)], 0.03)
                        s0 += w
                    y += h

    def door(self):
        doors = self.params.get("door")
        if not doors:
            return
        for d in [doors] if isinstance(doors, dict) else doors:
            self.one_door(d)

    def one_door(self, d):
        face = d["face"]
        s, w, h = float(d["s_m"]), float(d["width_m"]), float(d["height_m"])
        if d.get("arch", True):
            self.decal(face, d.get("surround", self.trim), _arch(s, w / 2 + 0.3, 0.0, h - w / 2), 0.04)
            self.decal(face, d.get("color", "#3a2c24"), _arch(s, w / 2, 0.0, h - w / 2), 0.08)
        else:
            self.decal(face, d.get("surround", self.trim), _rect(s, w / 2 + 0.3, 0.0, h + 0.3), 0.04)
            self.decal(face, d.get("color", "#3a2c24"), _rect(s, w / 2, 0.0, h), 0.08)
        cart = d.get("cartouche")
        if cart:
            ch, cw = float(cart.get("height_m", 0.9)), float(cart.get("width_m", w + 1.6))
            self.decal(face, cart.get("color", self.trim), [(s - cw / 2, h + 0.35), (s + cw / 2, h + 0.35), (s + cw * 0.3, h + 0.35 + ch), (s - cw * 0.3, h + 0.35 + ch)], 0.06)

    # --- gable ---------------------------------------------------------------------------------------------------------
    def gable(self):
        spec = self.params.get("gable")
        if not spec:
            return
        face = spec["face"]
        plane = self.planes[face]
        length = plane.length
        outline = self.gable_outline(face)
        trim_m = float(spec.get("trim_m", 0.0))
        trim = spec.get("trim", self.trim)
        thick = float(spec.get("thickness_m", 0.0))
        if trim_m:
            for (s0, y0), (s1, y1) in zip(outline, outline[1:]):
                if y0 <= self.eave + 1e-6 and y1 <= self.eave + 1e-6:
                    continue
                self.decal(face, trim, [(s0, y0 - trim_m), (s1, y1 - trim_m), (s1, y1), (s0, y0)], 0.05)
        if thick and (spec.get("baroque") or spec.get("profile") or spec.get("stepped")):
            back = [plane.at(s, y, -thick) for s, y in outline]
            front = [plane.at(s, y, 0.0) for s, y in outline]
            ds = self.frame.xz(*plane.d)
            for (a0, a1), (b0, b1) in zip(zip(front, front[1:]), zip(back, back[1:])):
                dy = a1[1] - a0[1]
                dh = hypot(a1[0] - a0[0], a1[2] - a0[2])
                if dh < 1e-6:
                    continue
                self.surfaces.face(trim, _outward([a0, a1, b1, b0], (-ds[0] * dy, dh, -ds[1] * dy)))
        for w in spec.get("windows", []):
            self.window(face, float(w["s_m"]), self.eave + float(w["y_m"]), float(w["width_m"]), float(w["height_m"]), float(w.get("frame_m", 0.18)),
                        w.get("frame", self.trim), w.get("glass", "#2c3338"), w)
        clock = spec.get("clock")
        if clock:
            radius = float(clock["dial_m"]) / 2
            s0 = float(clock.get("s_m", length / 2))
            yc = self.eave + float(clock["y_m"])

            def place(h, yy, step):
                return plane.at(s0 + h * plane.flip, yy, 0.09 + step)

            _dial(self.surfaces, place, plane.normal, 0.0, yc, radius, dict(clock, rim=clock.get("rim", "#2b2b2d"), dial=clock.get("dial", "#e6dcc0")))
            if clock.get("inner"):
                n = 24
                pts = [place(radius * 0.5 * cos(2 * pi * k / n), yc + radius * 0.5 * sin(2 * pi * k / n), FACE_STEP_M * 2.5) for k in range(n)]
                self.surfaces.face(clock["inner"], _outward(pts, plane.normal))
                if clock.get("gold"):
                    for dx, dy, r in ((0.0, 0.08, 0.13), (-0.2, 0.22, 0.07), (0.17, -0.12, 0.08)):
                        pts = [place(radius * (dx + r * cos(2 * pi * k / 10)), yc + radius * (dy + r * sin(2 * pi * k / 10)), FACE_STEP_M * 2.7) for k in range(10)]
                        self.surfaces.face(clock["gold"], _outward(pts, plane.normal))
            if clock.get("ball"):
                r = 0.28
                top = yc + radius + 0.6
                pts = [place(r * cos(2 * pi * k / 10), top + r * sin(2 * pi * k / 10), 0.0) for k in range(10)]
                self.surfaces.face(clock["ball"], _outward(pts, plane.normal))
        fin = spec.get("finial")
        if fin:
            peak = max(outline, key=lambda p: p[1])
            x, y, z = plane.at(peak[0], peak[1], -thick / 2 if thick else 0.0)
            h, color = float(fin["height_m"]), fin.get("color", trim)
            self.model.beam((x, y - 0.05, z), (x, y + h, z), 0.11, color, sides=6)
            self.model.sphere((x, y + h * 0.35, z), (0.55, 0.7, 0.55), color, sides=8)

    # --- roof ----------------------------------------------------------------------------------------------------------
    def roof_height(self, u, v):
        """The roof surface height above the ground at the box point (u, v)."""
        if self.kind == "flat":
            return self.eave
        if self.ridge_axis == "u":
            half, d = self.wv / 2, abs(v - self.cv)
        else:
            half, d = self.wu / 2, abs(u - self.cu)
        return self.eave + self.rise * max(0.0, 1 - d / half)

    def strips(self, a0, a1, b0, b1, color, alt, course):
        """The roof plane between the eave edge a0-a1 and the ridge edge b0-b1 ((u, v, y) points) in strips of two shades."""
        slope = hypot(hypot(b0[0] - a0[0], b0[1] - a0[1]), b0[2] - a0[2])
        n = max(1, round(slope / course))
        lerp = lambda p, q, t: tuple(p[i] + (q[i] - p[i]) * t for i in range(3))  # noqa: E731
        for i in range(n):
            t0, t1 = i / n, (i + 1) / n
            self.sloped(alt if i % 2 else color, [lerp(a0, b0, t0), lerp(a1, b1, t0), lerp(a1, b1, t1), lerp(a0, b0, t1)])

    def roof(self):
        if self.kind == "flat":
            return
        if self.footprint:
            from .landmark_heritage import _roof

            r = dict(self.roof_spec)
            r.setdefault("max_rise_m", self.rise or 6.0)
            r.setdefault("color", "#6c4f44")
            _roof(self.surfaces, Polygon(self.ring).buffer(0), self.eave, r)
            return
        r = self.roof_spec
        color, alt = r.get("color", "#6c4f44"), r.get("alt", r.get("color", "#6c4f44"))
        course = float(r.get("course_m", 0.5))
        over = float(r.get("overhang_m", 0.4))
        verge = float(r.get("verge_m", 0.15))
        hu, hv, cu, cv = self.wu / 2, self.wv / 2, self.cu, self.cv
        gable_spec = self.params.get("gable") or {}
        inset = {f: (float(gable_spec.get("thickness_m", 0.0)) + 0.05 if gable_spec.get("face") == f else -verge) for f in FACES}
        ridge_y = self.eave + self.rise
        if self.kind == "gable":
            if self.ridge_axis == "u":
                lo, hi = cu - hu + inset["u-"], cu + hu - inset["u+"]
                drop = over * self.rise / hv
                for sign in (-1, 1):
                    out = cv + sign * (hv + over)
                    self.strips((lo, out, self.eave - drop), (hi, out, self.eave - drop), (lo, cv, ridge_y), (hi, cv, ridge_y), color, alt, course)
            else:
                lo, hi = cv - hv + inset["v-"], cv + hv - inset["v+"]
                drop = over * self.rise / hu
                for sign in (-1, 1):
                    out = cu + sign * (hu + over)
                    self.strips((out, lo, self.eave - drop), (out, hi, self.eave - drop), (cu, lo, ridge_y), (cu, hi, ridge_y), color, alt, course)
            return
        # hip: the ridge runs along the longer side and is `ridge_m` long (the difference of the widths by default)
        ridge_half = float(r.get("ridge_m", abs(hu - hv) * 2)) / 2
        ey = self.eave - over * self.rise / min(hu, hv)
        rp = [(cu - ridge_half, cv), (cu + ridge_half, cv)] if hu >= hv else [(cu, cv - ridge_half), (cu, cv + ridge_half)]
        corners = [(cu - hu - over, cv - hv - over), (cu + hu + over, cv - hv - over), (cu + hu + over, cv + hv + over), (cu - hu - over, cv + hv + over)]
        near = lambda c: min(rp, key=lambda t: hypot(t[0] - c[0], t[1] - c[1]))  # noqa: E731
        for i in range(4):
            p, q = corners[i], corners[(i + 1) % 4]
            rp0, rp1 = near(p), near(q)
            self.strips((p[0], p[1], ey), (q[0], q[1], ey), (rp0[0], rp0[1], ridge_y), (rp1[0], rp1[1], ridge_y), color, alt, course)

    # --- ground floor arcade and oriel ---------------------------------------------------------------------------------
    def arcade(self):
        specs = self.params.get("arcade") or []
        for a in [specs] if isinstance(specs, dict) else specs:
            face = a["face"]
            plane = self.planes[face]
            s0, s1 = float(a.get("from_m", 0)), float(a.get("to_m", plane.length))
            n, pier, crown = int(a["count"]), float(a.get("pier_m", 1.0)), float(a["height_m"])
            width = ((s1 - s0) - pier * (n + 1)) / n
            if width < 0.8:
                raise ValueError(f"arcade on {face}: {n} openings do not fit between {s0} and {s1}")
            spring = crown - width / 2
            stone, ring, glass = a.get("color", self.trim), a.get("arch_color", a.get("color", self.trim)), a.get("opening", "#2a3036")
            for i in range(n + 1):
                x0 = s0 + (pier + width) * i
                self.decal(face, stone, [(x0, -SINK_M * 0.3), (x0 + pier, -SINK_M * 0.3), (x0 + pier, spring), (x0, spring)], 0.05)
            for i in range(n):
                c = s0 + pier * (i + 1) + width * (i + 0.5)
                self.decal(face, ring, _arch(c, width / 2 + float(a.get("ring_m", 0.2)), 0.0, spring), 0.045)
                self.decal(face, glass, _arch(c, width / 2, float(a.get("sill_m", 0.0)), spring), 0.075)
                if a.get("bars"):
                    self.decal(face, a["bars"], _rect(c, 0.03, float(a.get("sill_m", 0.0)), spring), 0.09)

    def _quad_out(self, points, centre, color):
        """A face whose front looks away from `centre`."""
        mx = sum(p[0] for p in points) / len(points) - centre[0]
        mz = sum(p[2] for p in points) / len(points) - centre[2]
        self.surfaces.face(color, _outward(points, (mx, 0.0, mz)))

    def oriel(self):
        specs = self.params.get("oriel") or []
        for o in [specs] if isinstance(specs, dict) else specs:
            face = o["face"]
            plane = self.planes[face]
            s, w = float(o["s_m"]), float(o["width_m"])
            y0, y1, proj = float(o["from_y_m"]), float(o["to_y_m"]), float(o.get("projection_m", 0.9))
            taper = float(o.get("taper_m", min(0.5, w * 0.15)))
            color, base_color = o.get("color", self.trim), o.get("base_color", o.get("color", self.trim))
            base_h = float(o.get("base_m", 0.9))
            centre = plane.at(s, (y0 + y1) / 2, proj / 2)

            def tube(low, high, shrink, col):
                wa, wb = s - w / 2, s + w / 2
                fa, fb = wa + taper + shrink, wb - taper - shrink
                f = lambda sv, y, k: plane.at(sv, y, k)  # noqa: E731
                self._quad_out([f(fa, low, proj), f(fb, low, proj), f(fb, high, proj), f(fa, high, proj)], centre, col)
                self._quad_out([f(wa, low, 0), f(fa, low, proj), f(fa, high, proj), f(wa, high, 0)], centre, col)
                self._quad_out([f(fb, low, proj), f(wb, low, 0), f(wb, high, 0), f(fb, high, proj)], centre, col)
                return fa, fb

            tube(y0 - base_h, y0, 0.0, base_color)
            tube(y0, y1, 0.0, color)
            fa, fb = s - w / 2 + taper, s + w / 2 - taper
            plane_at = plane.at
            rise = float(o.get("roof_rise_m", 1.4))
            roof = o.get("roof_color", "#4f6a60")
            apex = plane_at(s, y1 + rise, proj * 0.55)
            ring = [plane_at(s - w / 2 - 0.2, y1, -0.05), plane_at(fa - 0.1, y1, proj + 0.2), plane_at(fb + 0.1, y1, proj + 0.2), plane_at(s + w / 2 + 0.2, y1, -0.05)]
            for a, b in zip(ring, ring[1:]):
                self.surfaces.face(roof, self._up([a, b, apex]))
            wins = o.get("windows") or []
            for win in [wins] if isinstance(wins, dict) else wins:
                ww, hh = float(win["width_m"]), float(win["height_m"])
                for sv in win.get("axes_m", [s]):
                    self.window(face, float(sv), y0 + float(win.get("sill_m", 0.5)), ww, hh, float(win.get("frame_m", 0.12)),
                                win.get("frame", color), win.get("glass", "#44545e"), win, base=proj)
            if o.get("cartouche_color"):
                self.decal(face, o["cartouche_color"], _rect(s, w / 2 - taper - 0.3, y0 - base_h * 0.8, y0 - base_h * 0.2), 0.05 + proj)

    def _up(self, points):
        (x0, y0, z0), (x1, y1, z1), (x2, y2, z2) = points[0], points[1], points[2]
        ny = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0)
        return points if ny >= 0 else points[::-1]

    # --- dormers on a pitched roof ---------------------------------------------------------------------------------------
    def dormers(self):
        """Small gabled dormers on the eave slopes of a box house: {"faces": ["v+"], "axes_m": [s, ...], "width_m": 1.4, "height_m": 1.2,
        "inset_m": 1.2, "depth_m": 2.2, "color": roof colour, "glass": "#2b3a45", "frame": "#ece9e0"}. The front stands `inset_m` in from
        the wall line, on the slope; its sides run back `depth_m` and end in the roof."""
        spec = self.params.get("dormers")
        if not spec:
            return
        if self.footprint or self.kind != "gable":
            raise ValueError("dormers need a box house with a gable roof")
        half = (self.wv if self.ridge_axis == "u" else self.wu) / 2
        inset, depth = float(spec.get("inset_m", 1.2)), float(spec.get("depth_m", 2.2))
        w, h = float(spec.get("width_m", 1.4)), float(spec.get("height_m", 1.2))
        color, glass, frame = spec.get("color", self.roof_spec.get("color", "#6c4f44")), spec.get("glass", "#2b3a45"), spec.get("frame", "#ece9e0")
        slope = self.rise / half
        for face in spec.get("faces") or [f for f in self.planes if f not in self.ends]:
            if face not in self.planes or face in self.ends:
                raise ValueError(f"dormers go on an eave face, not on {face}")
            plane = self.planes[face]
            roof_at = lambda off: self.eave + slope * (-off) if off < 0 else self.eave        # noqa: E731  height of the slope `off` m in from the wall
            for s in spec["axes_m"]:
                s = float(s)
                front, back = -inset, -inset - depth
                y0, y1 = roof_at(front), roof_at(front) + h
                ridge = y1 + 0.45
                p = lambda t, y, off: plane.at(t, y, off)            # noqa: E731
                # front wall with the glazing
                self.surfaces.face(color, _outward([p(s - w / 2, y0, front), p(s + w / 2, y0, front), p(s + w / 2, y1, front), p(s - w / 2, y1, front)], plane.normal))
                self.surfaces.face(frame, _outward([p(s - w / 2 + 0.12, y0 + 0.15, front + 0.02), p(s + w / 2 - 0.12, y0 + 0.15, front + 0.02),
                                                    p(s + w / 2 - 0.12, y1 - 0.12, front + 0.02), p(s - w / 2 + 0.12, y1 - 0.12, front + 0.02)], plane.normal))
                self.surfaces.face(glass, _outward([p(s - w / 2 + 0.2, y0 + 0.22, front + 0.04), p(s + w / 2 - 0.2, y0 + 0.22, front + 0.04),
                                                    p(s + w / 2 - 0.2, y1 - 0.2, front + 0.04), p(s - w / 2 + 0.2, y1 - 0.2, front + 0.04)], plane.normal))
                # gable roof back to where it meets the main slope, and the cheeks
                yb = roof_at(back)
                for sign in (-1, 1):
                    t = s + sign * w / 2
                    self.surfaces.face(color, _outward([p(t, y0, front), p(t, y1, front), p(t, y1 + 0.0, back), p(t, yb, back)], self._side_normal(plane, sign)))
                    self.surfaces.face(color, self._up([p(t, y1, front), p(s, ridge, front), p(s, ridge + 0.0, back), p(t, y1, back)]))
                self.surfaces.face(color, self._up([p(s - w / 2, y1, front), p(s + w / 2, y1, front), p(s, ridge, front)]))

    @staticmethod
    def _side_normal(plane, sign):
        nx, _, nz = plane.normal
        return (-nz * sign, 0.0, nx * sign)

    # --- belfry --------------------------------------------------------------------------------------------------------
    def belfry(self):
        b = self.params.get("belfry")
        if not b:
            return
        u, v = (float(x) for x in b["at_m"])
        half, height = float(b.get("half_m", 0.85)), float(b["height_m"])
        base = self.roof_height(u, v) - 0.3
        color = b.get("color", "#d6d0c2")
        ring = [(u - half, v - half), (u + half, v - half), (u + half, v + half), (u - half, v + half)]
        pts = [self.frame.xz(*p) for p in ring]
        from shapely.geometry.polygon import orient

        self.surfaces.prism(list(orient(Polygon(pts).buffer(0), sign=self.frame.sign).exterior.coords), base, base + height, color, color)
        opening = b.get("opening", "#1d1a18")
        for (p0, p1, out) in ((ring[0], ring[1], (0, -1)), (ring[1], ring[2], (1, 0)), (ring[2], ring[3], (0, 1)), (ring[3], ring[0], (-1, 0))):
            pl = _Plane(self.frame, p0, p1, out)
            pl.face(self.surfaces, opening, _arch(pl.length / 2, half * 0.42, base + height * 0.18, base + height * 0.62, steps=6), 0.03)
        cap = b.get("cap") or {}
        top = base + height
        ch = float(cap.get("height_m", 2.4))
        cc = cap.get("color", "#6f9a8c")
        kind = cap.get("kind", "onion")
        eave = half + 0.12
        # a plate over the shaft, then the cap as a stack of rings (an onion bulges and narrows, a spire is a cone)
        profile = ([(1.0, 0.0), (1.28, 0.16), (1.35, 0.3), (1.18, 0.5), (0.7, 0.68), (0.34, 0.82), (0.16, 0.92), (0.0, 1.0)] if kind == "onion"
                   else [(1.15, 0.0), (0.0, 1.0)])
        rings = [(eave * rr, top + ch * hh) for rr, hh in profile]
        sides = 8
        for (r0, y0), (r1, y1) in zip(rings, rings[1:]):
            for k in range(sides):
                a0, a1 = 2 * pi * (k + 0.5) / sides, 2 * pi * (k + 1.5) / sides
                pu = lambda r, a: (u + r * cos(a), v + r * sin(a))  # noqa: E731
                quad = [self.frame.at(*pu(r0, a0), y0), self.frame.at(*pu(r0, a1), y0), self.frame.at(*pu(r1, a1), y1), self.frame.at(*pu(r1, a0), y1)]
                mid = (a0 + a1) / 2
                nx, nz = self.frame.xz(cos(mid), sin(mid))
                self.surfaces.face(cc, _outward(quad, (nx * (y1 - y0), r0 - r1, nz * (y1 - y0))))
        x, y, z = self.frame.at(u, v, top + ch)
        gold = b.get("ball", "#d8b24c")
        self.model.beam((x, y - 0.1, z), (x, y + 0.9, z), 0.06, gold, sides=4)
        self.model.sphere((x, y + 0.25, z), (0.3, 0.3, 0.3), gold, sides=8)

    def build(self):
        from .landmark_generic import _declare_body

        self.walls()
        self.plinth()
        self.rustication()
        self.corners()
        self.bands()
        self.cornice()
        self.arcade()
        self.windows()
        self.oriel()
        self.door()
        self.gable()
        self.roof()
        self.dormers()
        self.belfry()
        self.surfaces.finish(self.model)
        _declare_body(self.model, self.eave, dict(kind=self.kind, height_m=self.rise))


def town_house(model, frame):
    """A plastered town house with window rows, trim, a pitched roof and optionally a shaped gable and a belfry, from `params`."""
    _House(model, frame, frame.get("params") or {}).build()
