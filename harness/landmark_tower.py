# SPDX-License-Identifier: GPL-3.0-or-later
"""Generic rubble tower of a town wall: a square shaft with corner quoins, slit windows, an optional gate passage, an optional
clock panel, an overhanging hipped roof and a lantern or weathervane on top.

Everything is given in metres in the tower's own frame: the origin is the centroid of the mapped footprint, `u` runs along the
footprint's long side (or along `bearing_deg`, a compass bearing, when given) and `v` to the left of a viewer looking along +u.
The four faces are named `u+`, `u-`, `v+` and `v-` by the direction they look. Nothing is specific to one tower.

    {"width_u_m": 11.5, "width_v_m": 10.3, "wall_top_m": 26.2, "bearing_deg": null,
     "stone": ["#b8b09c", "#a59f90", "#8f8b80"], "quoins": {"color": "#8a8f8a", "width_m": 0.9, "step_m": 0.5},
     "passage": {"axis": "v", "width_m": 5.4, "spring_m": 2.8, "crown_m": 5.5, "surround": "#d8d3c6"},
     "windows": [{"face": "v+", "s_m": 5.7, "y_m": 9.0, "width_m": 0.5, "height_m": 1.1, "lintel": "#8a8f8a", "fan": "#a59f90"}],
     "door": {"face": "u-", "s_m": 8.0, "width_m": 1.3, "height_m": 2.3},
     "panel": {"face": "v+", "from_y_m": 22.2, "to_y_m": 26.0, "width_m": 7.9, "color": "#b0604a",
               "clock": {"y_m": 23.8, "dial_m": 3.3}, "frieze": {"height_m": 0.7, "color": "#8a8f8a"}},
     "roof": {"overhang_m": 1.2, "rise_m": 5.8, "top_half_m": 0.3, "color": "#4f4a44", "alt": "#5a544d", "course_m": 0.5,
              "lower": {"to_half_m": 2.6, "rise_m": 3.6}},
     "lantern": {"height_m": 3.0, "half_m": 0.8, "color": "#2e302f", "cap_m": 2.0, "copper": "#6f9a8c", "spire_m": 2.0},
     "vane": {"height_m": 3.7, "color": "#2b2b2b"}, "apex_offset_m": [0, 0]}

`s_m` is the distance along a face from its left end as seen from outside. The shaft is drawn in rows of stones of random size so
that it reads as rubble masonry; the rows are fixed by `seed`.
"""

from math import atan2, cos, radians, sin

from shapely import constrained_delaunay_triangles
from shapely.geometry import Polygon, box

from .landmark_church import SINK_M, _Frame, _Plane, _pointed
from .landmark_next import _Surfaces
from .landmark_sections import _arch, _dial, _outward, _rect


def _require(mapping, key, where):
    if key not in mapping:
        raise ValueError(f"{where}: missing '{key}'")
    return mapping[key]


def _random(seed):
    state = (int(seed) * 2654435761 + 12345) & 0xFFFFFFFF or 1

    def draw():
        nonlocal state
        state = (state * 1664525 + 1013904223) & 0xFFFFFFFF
        return state / 4294967296

    return draw


FACES = {"u+", "u-", "v+", "v-"}


class _Tower:
    def __init__(self, model, frame, params):
        self.model, self.params = model, params
        self.frame = _Frame(frame["ring"])
        if (bearing := params.get("bearing_deg")) is not None:
            b = radians(float(bearing))
            self.frame.ax, self.frame.az = sin(b), -cos(b)
            self.frame.vx, self.frame.vz = self.frame.az, -self.frame.ax
            self.frame.yaw = -atan2(self.frame.az, self.frame.ax)
        self.surfaces = _Surfaces()
        self.wu = float(_require(params, "width_u_m", "tower"))
        self.wv = float(_require(params, "width_v_m", "tower"))
        self.top = float(_require(params, "wall_top_m", "tower"))
        self.stone = list(params.get("stone", ["#b8b09c", "#a59f90", "#8f8b80"]))
        self.random = _random(params.get("seed", 7))
        hu, hv = self.wu / 2, self.wv / 2
        # faces from outside: s runs to the viewer's right
        self.planes = {
            "v-": _Plane(self.frame, (-hu, -hv), (hu, -hv), (0, -1)),
            "u+": _Plane(self.frame, (hu, -hv), (hu, hv), (1, 0)),
            "v+": _Plane(self.frame, (hu, hv), (-hu, hv), (0, 1)),
            "u-": _Plane(self.frame, (-hu, hv), (-hu, -hv), (-1, 0)),
        }

    # --- helpers -------------------------------------------------------------------------------------------------------
    def polygon(self, plane, color, outline, holes=(), step=0.0):
        """A wall piece with holes, triangulated in the plane's (s, y) and mapped onto it."""
        poly = Polygon(outline, [list(h) for h in holes]).buffer(0)
        if poly.is_empty:
            return
        for tri in constrained_delaunay_triangles(poly).geoms:
            pts = list(tri.exterior.coords)[:-1]
            self.surfaces.face(color, _outward([plane.at(s, y, step) for s, y in pts], plane.normal))

    def roof_quad(self, color, pts, up=True):
        p = [self.frame.at(*q) for q in pts]
        x0, y0, z0 = p[0]; x1, y1, z1 = p[1]; x2, y2, z2 = p[2]
        ny = (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0)
        self.surfaces.face(color, p if (ny >= 0) == up else p[::-1])

    def roof_strips(self, color, pts):
        """A roof quad (eave edge first, then the upper edge) in rows of two shades when the roof has an `alt` colour."""
        r = self.params["roof"]
        alt = r.get("alt")
        if not alt:
            self.roof_quad(color, pts)
            return
        a0, a1, b1, b0 = pts
        slope = sum((b0[i] - a0[i]) ** 2 for i in range(3)) ** 0.5
        n = max(1, round(slope / float(r.get("course_m", 0.5))))
        lerp = lambda p, q, t: tuple(p[i] + (q[i] - p[i]) * t for i in range(3))  # noqa: E731
        for i in range(n):
            t0, t1 = i / n, (i + 1) / n
            self.roof_quad(alt if i % 2 else color, [lerp(a0, b0, t0), lerp(a1, b1, t0), lerp(a1, b1, t1), lerp(a0, b0, t1)])

    def prism(self, ring_uv, low, high, walls, top):
        from shapely.geometry.polygon import orient

        pts = [self.frame.xz(u, v) for u, v in ring_uv]
        self.surfaces.prism(list(orient(Polygon(pts).buffer(0), sign=self.frame.sign).exterior.coords), low, high, walls, top)

    def length(self, face):
        return self.planes[face].length

    # --- shaft ---------------------------------------------------------------------------------------------------------
    def hole_for(self, face):
        """The (s, y) outline of the gate arch on `face`, or None."""
        p = self.params.get("passage")
        if not p:
            return None
        axis = p.get("axis", "v")
        if face not in (("v+", "v-") if axis == "v" else ("u+", "u-")):
            return None
        w, spring, crown = float(p["width_m"]), float(p["spring_m"]), float(p["crown_m"])
        c = self.length(face) / 2 + float(p.get("offset_m", 0))
        pts = _arch(c, w / 2, 0.0, spring, steps=10)
        # a round arch whose crown is `crown_m`: stretch the half circle
        scale = (crown - spring) / (w / 2)
        return [(s, y if y <= spring else spring + (y - spring) * scale) for s, y in pts]

    def shaft(self):
        for face, plane in self.planes.items():
            L = plane.length
            outline = [(0, -SINK_M), (L, -SINK_M), (L, self.top), (0, self.top)]
            hole = self.hole_for(face)
            base = self.stone[0]
            self.polygon(plane, base, outline, [hole] if hole else [], 0.0)
        # the roof floor so that the walls are closed from above
        hu, hv = self.wu / 2, self.wv / 2
        self.prism([(-hu, -hv), (hu, -hv), (hu, hv), (-hu, hv)], self.top - 0.3, self.top, self.stone[0], self.stone[0])
        self.passage()

    def passage(self):
        """The gate: the arch on both faces opens into a tunnel, its side walls and a vault drawn from inside."""
        p = self.params.get("passage")
        if not p:
            return
        axis = p.get("axis", "v")
        face_a, face_b = ("v-", "v+") if axis == "v" else ("u-", "u+")
        pa, pb = self.planes[face_a], self.planes[face_b]
        outline = self.hole_for(face_a)
        c = pa.length / 2 + float(p.get("offset_m", 0))
        wall = p.get("wall", self.stone[0])
        spring = float(p["spring_m"])

        def at(s, y, k):
            """A point in the passage: s across (as on face a), y up, k from face a (0) to face b (1)."""
            base, far = pa.at(s, y, 0.0), pb.at(pa.length - s, y, 0.0)
            return [base[i] + (far[i] - base[i]) * k for i in range(3)]

        axis_point = [(a + b) / 2 for a, b in zip(pa.at(c, spring * 0.5, 0), pb.at(pa.length - c, spring * 0.5, 0))]
        for a, b in zip(outline, outline[1:] + outline[:1]):
            if a[1] <= 1e-6 and b[1] <= 1e-6:
                continue                      # the doorstep between the two feet is the ground
            quad = [at(a[0], a[1], 0), at(b[0], b[1], 0), at(b[0], b[1], 1), at(a[0], a[1], 1)]
            centre = [sum(q[i] for q in quad) / 4 for i in range(3)]
            x0, y0, z0 = quad[0]; x1, y1, z1 = quad[1]; x2, y2, z2 = quad[2]
            nrm = ((y1 - y0) * (z2 - z0) - (z1 - z0) * (y2 - y0), (z1 - z0) * (x2 - x0) - (x1 - x0) * (z2 - z0), (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0))
            if sum(nrm[i] * (axis_point[i] - centre[i]) for i in range(3)) < 0:
                quad = quad[::-1]
            self.surfaces.face(wall, quad)
        sur = p.get("surround")
        if sur:
            pad = float(p.get("surround_m", 0.45))
            for face in (face_a, face_b):
                hole = self.hole_for(face)
                outer = list(Polygon(hole).buffer(pad, join_style=1).exterior.coords)
                self.polygon(self.planes[face], sur, outer, [hole], 0.03)

    def rubble(self):
        """Rows of stones of random size and shade over every face, avoiding the gate arch, the panel and the windows."""
        quoin = self.params.get("quoins", {})
        qw = float(quoin.get("width_m", 0.9))
        keep_out = {}
        for face in self.planes:
            shapes = []
            hole = self.hole_for(face)
            if hole:
                shapes.append(Polygon(hole).buffer(self.params.get("passage", {}).get("surround_m", 0.45) + 0.1))
            panel = self.params.get("panel")
            if panel and panel["face"] == face:
                L = self.length(face)
                pw = float(panel["width_m"])
                shapes.append(box(L / 2 - pw / 2 - 0.1, float(panel["from_y_m"]) - 0.1, L / 2 + pw / 2 + 0.1, float(panel["to_y_m"]) + float(panel.get("frieze", {}).get("height_m", 0)) + 0.2))
            for w in self.params.get("windows", []):
                if w["face"] == face:
                    s, y = float(w["s_m"]), float(w["y_m"])
                    shapes.append(box(s - float(w["width_m"]) / 2 - 0.7, y - 0.6, s + float(w["width_m"]) / 2 + 0.7, y + float(w["height_m"]) + 2.0))
            d = self.params.get("door")
            if d and d["face"] == face:
                s = float(d["s_m"])
                shapes.append(box(s - float(d["width_m"]) / 2 - 0.4, 0, s + float(d["width_m"]) / 2 + 0.4, float(d["height_m"]) + 0.8))
            keep_out[face] = shapes
        rows_from = float(self.params.get("rubble_from_m", 0.0))
        for face, plane in self.planes.items():
            L = plane.length
            y = rows_from
            while y < self.top - 0.1:
                h = 0.38 + 0.4 * self.random()
                h = min(h, self.top - y)
                s = qw * 0.8
                while s < L - qw * 0.8:
                    w = 0.45 + 0.95 * self.random()
                    w = min(w, L - qw * 0.8 - s)
                    if w < 0.15:
                        break
                    stone = box(s, y, s + w, y + h)
                    if not any(stone.intersects(k) for k in keep_out[face]):
                        color = self.stone[1 + int(self.random() * (len(self.stone) - 1))] if len(self.stone) > 1 else self.stone[0]
                        plane.face(self.surfaces, color, [(s + 0.03, y + 0.03), (s + w - 0.03, y + 0.03), (s + w - 0.03, y + h - 0.03), (s + 0.03, y + h - 0.03)], 0.02)
                    s += w
                y += h

    def quoins(self):
        q = self.params.get("quoins")
        if not q:
            return
        qw, step = float(q.get("width_m", 0.9)), float(q.get("step_m", 0.5))
        for face, plane in self.planes.items():
            L = plane.length
            k = 0
            y = 0.0
            while y < self.top - 0.2:
                h = min(step, self.top - y)
                long = qw * (1.0 if k % 2 == 0 else 0.62)
                for left in (True, False):
                    x0, x1 = (0, long) if left else (L - long, L)
                    plane.face(self.surfaces, q["color"], [(x0, y + 0.02), (x1, y + 0.02), (x1, y + h - 0.02), (x0, y + h - 0.02)], 0.05)
                y += h
                k += 1

    def windows(self):
        for w in self.params.get("windows", []):
            plane = self.planes[w["face"]]
            s, y, ww, hh = float(w["s_m"]), float(w["y_m"]), float(w["width_m"]), float(w["height_m"])
            glass = w.get("color", "#1f2224")
            lintel = w.get("lintel")
            if lintel:
                plane.face(self.surfaces, lintel, _rect(s, ww / 2 + 0.55, y - 0.25, y + hh + 0.25), 0.04)
                plane.face(self.surfaces, lintel, _rect(s, 0.3, y - 0.55, y + hh + 0.6), 0.04)
            plane.face(self.surfaces, glass, _rect(s, ww / 2, y, y + hh), 0.08)
            fan = w.get("fan")
            if fan:
                # a relieving arch above: a half disc of light stone with a darker rim
                plane.face(self.surfaces, fan, _arch(s, ww / 2 + 0.9, y + hh + 0.6, y + hh + 0.6, steps=8), 0.05)
        d = self.params.get("door")
        if d:
            plane = self.planes[d["face"]]
            s, ww, hh = float(d["s_m"]), float(d["width_m"]), float(d["height_m"])
            plane.face(self.surfaces, d.get("surround", "#8a8f8a"), _arch(s, ww / 2 + 0.3, 0.0, hh - ww / 2), 0.04)
            plane.face(self.surfaces, d.get("color", "#2a211c"), _arch(s, ww / 2, 0.0, hh - ww / 2), 0.08)

    def panel(self):
        p = self.params.get("panel")
        if not p:
            return
        plane = self.planes[p["face"]]
        L = plane.length
        pw, y0, y1 = float(p["width_m"]), float(p["from_y_m"]), float(p["to_y_m"])
        plane.face(self.surfaces, p.get("color", "#b0604a"), _rect(L / 2, pw / 2, y0, y1), 0.04)
        frame = p.get("frame", "#8a8f8a")
        for a, b in ((y0 - 0.2, y0), (y1, y1 + 0.2)):
            plane.face(self.surfaces, frame, _rect(L / 2, pw / 2 + 0.2, a, b), 0.05)
        for side in (-1, 1):
            plane.face(self.surfaces, frame, _rect(L / 2 + side * (pw / 2 + 0.1), 0.1, y0 - 0.2, y1 + 0.2), 0.05)
        fr = p.get("frieze")
        if fr:
            hf = float(fr.get("height_m", 0.7))
            plane.face(self.surfaces, fr["color"], _rect(L / 2, pw / 2 + 0.3, y1 + 0.2, y1 + 0.2 + hf), 0.06)
            n = int(pw // 0.9)
            for k in range(n):
                x = L / 2 - pw / 2 + (k + 0.5) * pw / n
                plane.face(self.surfaces, fr.get("bracket", "#6f6b62"), _rect(x, 0.17, y1 + 0.2 + hf * 0.15, y1 + 0.2 + hf * 0.9), 0.1)
        clock = p.get("clock")
        if clock:
            radius = float(clock["dial_m"]) / 2

            def place(h, yy, step):
                return plane.at(L / 2 + h * plane.flip, yy, 0.09 + step)

            _dial(self.surfaces, place, plane.normal, 0.0, float(clock["y_m"]), radius, dict(clock, rim=clock.get("rim", "#5d6b73"), dial=clock.get("dial", "#d7cfb8")))

    # --- roof ----------------------------------------------------------------------------------------------------------
    def roof(self):
        r = _require(self.params, "roof", "tower")
        hu, hv = self.wu / 2, self.wv / 2
        over = float(r.get("overhang_m", 1.0))
        au, av = (float(x) for x in self.params.get("apex_offset_m", [0, 0]))
        color = r.get("color", "#6c4f44")
        base_y = self.top
        stages = []
        low = r.get("lower")
        total = float(r["rise_m"])
        top_half = float(r.get("top_half_m", 0.3))
        if low:
            mid_half = float(low["to_half_m"])
            stages = [(float(low["rise_m"]), mid_half), (total - float(low["rise_m"]), top_half)]
        else:
            stages = [(total, top_half)]
        scale_u = (hu + over) / (hv + over)
        # each stage is a frustum between two rectangles of half sizes (a_u, a_v) -> (b_u, b_v), the apex offset growing with height
        y = base_y
        cur = (hu + over, hv + over, 0.0, 0.0)
        for rise, half in stages:
            frac = half / (min(hu, hv) + over)
            nxt_u, nxt_v = (hu + over) * frac, (hv + over) * frac
            k = (y + rise - base_y) / total
            off_u, off_v = au * k, av * k
            a = [(-cur[0] + cur[2], -cur[1] + cur[3]), (cur[0] + cur[2], -cur[1] + cur[3]), (cur[0] + cur[2], cur[1] + cur[3]), (-cur[0] + cur[2], cur[1] + cur[3])]
            b = [(-nxt_u + off_u, -nxt_v + off_v), (nxt_u + off_u, -nxt_v + off_v), (nxt_u + off_u, nxt_v + off_v), (-nxt_u + off_u, nxt_v + off_v)]
            for i in range(4):
                j = (i + 1) % 4
                self.roof_strips(color, [(a[i][0], a[i][1], y), (a[j][0], a[j][1], y), (b[j][0], b[j][1], y + rise), (b[i][0], b[i][1], y + rise)])
            cur = (nxt_u, nxt_v, off_u, off_v)
            y += rise
        top_square = [(-cur[0] + cur[2], -cur[1] + cur[3]), (cur[0] + cur[2], -cur[1] + cur[3]), (cur[0] + cur[2], cur[1] + cur[3]), (-cur[0] + cur[2], cur[1] + cur[3])]
        self.roof_quad(color, [(p[0], p[1], y) for p in top_square])
        # eaves: the underside of the overhang, a dark soffit
        soffit = r.get("soffit", "#3b2e27")
        self.roof_quad(soffit, [(-hu - over, -hv - over, base_y - 0.02), (hu + over, -hv - over, base_y - 0.02), (hu + over, hv + over, base_y - 0.02), (-hu - over, hv + over, base_y - 0.02)], up=False)
        self.apex = (cur[2], cur[3], y)
        self.top_half = (cur[0], cur[1])

    def finial(self):
        cu, cv, y = self.apex
        lt = self.params.get("lantern")
        if lt:
            half = float(lt.get("half_m", 0.8))
            h = float(lt.get("height_m", 3.0))
            ring = [(cu - half, cv - half), (cu + half, cv - half), (cu + half, cv + half), (cu - half, cv + half)]
            self.prism(ring, y, y + h, lt.get("color", "#2e302f"), lt.get("color", "#2e302f"))
            # dark openings on the four sides
            for (a, b, o) in (((cu - half, cv - half), (cu + half, cv - half), (0, -1)), ((cu + half, cv - half), (cu + half, cv + half), (1, 0)),
                              ((cu + half, cv + half), (cu - half, cv + half), (0, 1)), ((cu - half, cv + half), (cu - half, cv - half), (-1, 0))):
                pl = _Plane(self.frame, a, b, o)
                pl.face(self.surfaces, lt.get("opening", "#101112"), _rect(pl.length / 2, half * 0.45, y + h * 0.2, y + h * 0.85), 0.03)
            cap = float(lt.get("cap_m", 2.0))
            green = lt.get("copper", "#6f9a8c")
            cap_ring = [(cu - half - 0.2, cv - half - 0.2), (cu + half + 0.2, cv - half - 0.2), (cu + half + 0.2, cv + half + 0.2), (cu - half - 0.2, cv + half + 0.2)]
            tip = (cu, cv, y + h + cap)
            for i in range(4):
                j = (i + 1) % 4
                self.roof_quad(green, [(cap_ring[i][0], cap_ring[i][1], y + h), (cap_ring[j][0], cap_ring[j][1], y + h), tip])
            top = y + h + cap
            spire = float(lt.get("spire_m", 0))
            if spire:
                self.model.box(self.frame.at(cu, cv, top + spire / 2), [0.12, spire, 0.12], lt.get("gold", "#c9a42c"), yaw=self.frame.yaw)
                top += spire
            self.model.box(self.frame.at(cu, cv, top + 0.2), [0.3, 0.4, 0.3], lt.get("gold", "#c9a42c"), yaw=self.frame.yaw)
            self.tip = top + 0.4
        vane = self.params.get("vane")
        if vane:
            h = float(vane.get("height_m", 3.5))
            color = vane.get("color", "#2b2b2b")
            self.model.box(self.frame.at(cu, cv, y + h / 2), [0.1, h, 0.1], color, yaw=self.frame.yaw)
            self.model.box(self.frame.at(cu, cv + 0.0, y + h * 0.85), [0.9, 0.55, 0.06], color, yaw=self.frame.yaw)
            self.tip = y + h

    def gallery(self):
        """A timber storey under the eaves: a dark band that stands out of the wall, with small openings."""
        g = self.params.get("gallery")
        if not g:
            return
        proj, h = float(g.get("projection_m", 0.45)), float(g.get("height_m", 1.6))
        hu, hv = self.wu / 2 + proj, self.wv / 2 + proj
        self.prism([(-hu, -hv), (hu, -hv), (hu, hv), (-hu, hv)], self.top - h, self.top, g.get("color", "#5a3f33"), g.get("color", "#5a3f33"))
        hu2, hv2 = self.wu / 2 + proj, self.wv / 2 + proj
        planes = {"v-": _Plane(self.frame, (-hu2, -hv2), (hu2, -hv2), (0, -1)), "u+": _Plane(self.frame, (hu2, -hv2), (hu2, hv2), (1, 0)),
                  "v+": _Plane(self.frame, (hu2, hv2), (-hu2, hv2), (0, 1)), "u-": _Plane(self.frame, (-hu2, hv2), (-hu2, -hv2), (-1, 0))}
        n = int(g.get("openings", 4))
        for pl in planes.values():
            for k in range(n):
                x = (k + 0.5) * pl.length / n
                pl.face(self.surfaces, g.get("opening", "#17110d"), _rect(x, 0.25, self.top - h * 0.8, self.top - h * 0.3), 0.03)

    def build(self):
        from .landmark_generic import _declare_body

        self.shaft()
        if self.params.get("rubble", True):
            self.rubble()
        self.quoins()
        self.windows()
        self.panel()
        self.gallery()
        self.roof()
        self.finial()
        self.surfaces.finish(self.model)
        r = self.params["roof"]
        _declare_body(self.model, self.top, dict(kind="hip", height_m=float(r["rise_m"])))


def gate_tower(model, frame):
    """A rubble tower with quoins, slits, an optional gate passage and clock panel and a hipped roof, from `params`."""
    _Tower(model, frame, frame.get("params") or {}).build()
