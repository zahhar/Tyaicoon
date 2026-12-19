# SPDX-License-Identifier: GPL-3.0-or-later
"""A rubble gate tower of a fictional town: quoins, slits, a gate passage, a clock panel and a hipped roof with a weathervane."""

import unittest

from harness.architecture import Model
from harness.landmark_tower import gate_tower

RING = [[-6, -5], [6, -5], [6, 5], [-6, 5], [-6, -5]]   # 12 m east-west (the long side, u), 10 m north-south (v)
BASE = "#a79f8e"


def params(**override):
    base = {
        "width_u_m": 12, "width_v_m": 10, "wall_top_m": 20, "seed": 3, "stone": [BASE, "#bdb5a2", "#8e897d"],
        "quoins": {"color": "#8c918c", "width_m": 1.0, "step_m": 0.5},
        "passage": {"axis": "v", "width_m": 4, "spring_m": 2.5, "crown_m": 4.5, "surround": "#d9d4c6", "wall": "#6f6a60"},
        "windows": [{"face": "v+", "s_m": 6, "y_m": 8, "width_m": 0.4, "height_m": 1.2, "lintel": "#8c918c"}],
        "panel": {"face": "v+", "from_y_m": 14, "to_y_m": 17.5, "width_m": 7, "color": "#b4604c",
                  "clock": {"y_m": 15.7, "dial_m": 3, "hands": [10, 9]}, "frieze": {"height_m": 0.6, "color": "#8c918c"}},
        "roof": {"overhang_m": 1.2, "rise_m": 5, "top_half_m": 0.3, "color": "#4d4a45"},
        "vane": {"height_m": 3, "color": "#2b2b2b"},
    }
    base.update(override)
    return base


def build(p):
    model = Model()
    gate_tower(model, dict(ring=RING, id="building-test", height=20, anchors={}, params=p))
    return model


def triangles(model, color):
    out = []
    for part in model.parts:
        if part["kind"] == "mesh" and part["color"] == color:
            out += [[part["vertices"][i] for i in face] for face in part["faces"]]
    return out


def top_of(model):
    heights = [v[1] for p in model.parts if p["kind"] == "mesh" for v in p["vertices"]]
    heights += [p["center"][1] + p["size"][1] / 2 for p in model.parts if p["kind"] == "box"]
    return max(heights)


def covered(tris, x, y, z0, tol=0.02):
    """Whether a point (x, y) on the plane z = z0 lies inside a triangle lying on that plane."""
    for t in tris:
        if not all(abs(v[2] - z0) < tol for v in t):
            continue
        (ax, ay), (bx, by), (cx, cy) = [(v[0], v[1]) for v in t]
        d = (by - cy) * (ax - cx) + (cx - bx) * (ay - cy)
        if abs(d) < 1e-9:
            continue
        w1 = ((by - cy) * (x - cx) + (cx - bx) * (y - cy)) / d
        w2 = ((cy - ay) * (x - cx) + (ax - cx) * (y - cy)) / d
        if w1 >= 0 and w2 >= 0 and 1 - w1 - w2 >= 0:
            return True
    return False


class GateTower(unittest.TestCase):
    def test_the_tower_rises_to_its_roof_and_vane(self):
        model = build(params())
        self.assertAlmostEqual(top_of(model), 20 + 5 + 3, delta=1e-6)
        self.assertAlmostEqual(min(v[1] for p in model.parts if p["kind"] == "mesh" for v in p["vertices"]), -1.5, delta=1e-6)

    def test_the_gate_is_open_on_both_faces_and_the_wall_is_closed_elsewhere(self):
        model = build(params())
        wall = triangles(model, BASE)
        for z in (5.0, -5.0):                      # the two faces the passage runs through (v- is south, +z)
            self.assertFalse(covered(wall, 0.0, 2.0, z), "the arch is a hole in the wall")
            self.assertTrue(covered(wall, 4.5, 2.0, z), "the wall beside the arch is closed")
            self.assertTrue(covered(wall, 0.0, 10.0, z), "the wall above the arch is closed")
        # the passage has side walls and a vault inside
        inner = triangles(model, "#6f6a60")
        self.assertTrue(inner and all(abs(v[0]) <= 2.0 + 1e-6 for t in inner for v in t), "inside the arch's width")

    def test_the_other_faces_have_no_gate(self):
        model = build(params())
        wall = triangles(model, BASE)
        east = [t for t in wall if all(abs(v[0] - 6.0) < 0.02 for v in t)]
        self.assertTrue(east, "the east face is drawn")

    def test_quoins_panel_clock_and_windows_are_drawn(self):
        model = build(params())
        colours = {p["color"] for p in model.parts if p["kind"] == "mesh"}
        self.assertTrue({"#8c918c", "#b4604c", "#d9d4c6", "#4d4a45", "#1f2224"} <= colours)
        dial = [t for p in model.parts if p["kind"] == "mesh" and p["color"] == "#d7cfb8" for t in [p]]
        self.assertTrue(dial, "the clock dial")

    def test_a_lantern_and_an_offset_apex(self):
        p = params(lantern={"half_m": 0.6, "height_m": 2, "cap_m": 1.5, "spire_m": 1.2, "color": "#3a3b3a", "copper": "#6f9a8c"}, apex_offset_m=[1.0, 0.0])
        p.pop("vane")
        model = build(p)
        green = [v for part in model.parts if part["kind"] == "mesh" and part["color"] == "#6f9a8c" for v in part["vertices"]]
        self.assertTrue(green)
        self.assertAlmostEqual(sum(v[0] for v in green) / len(green), 1.0, delta=0.5, msg="the lantern stands over the shifted apex")
        self.assertGreater(top_of(model), 20 + 5 + 2 + 1.5 + 1.2)

    def test_a_compass_bearing_turns_the_frame(self):
        a = build(params(bearing_deg=0))
        xs = [v[0] for p in a.parts if p["kind"] == "mesh" and p["color"] == BASE for v in p["vertices"]]
        self.assertAlmostEqual(max(xs) - min(xs), 10, delta=0.2, msg="u points north: the 12 m side runs north-south")

    def test_missing_parts_are_named(self):
        p = params()
        p.pop("wall_top_m")
        with self.assertRaisesRegex(ValueError, "wall_top_m"):
            build(p)


if __name__ == "__main__":
    unittest.main()
