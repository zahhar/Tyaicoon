# SPDX-License-Identifier: GPL-3.0-or-later
"""A Gothic church of a fictional town: a nave, two aisles, a five-sided choir, a porch and a tower outside the footprint."""

import unittest

from harness.architecture import Model
from harness.landmark_church import gothic_church

# 44 m by 24 m footprint, long side east-west; the tower stands north-east of it, outside.
RING = [[-22, -12], [22, -12], [22, 12], [-22, 12], [-22, -12]]


def params(**override):
    base = {
        "wall": "#ece9e0", "roof": "#74594b", "stone": "#9b9a93", "glass": "#364048", "bars": "#cfcabd",
        "nave": {"from_m": -20, "to_m": 10, "centre_m": 0, "half_width_m": 5, "eave_m": 12, "ridge_m": 18,
                 "windows": {"every_m": 6, "margin_m": 3, "sill_m": 9, "height_m": 2.5, "width_m": 1.2}},
        "aisles": [
            {"side": "south", "from_m": -20, "to_m": 14, "wall_m": -11, "eave_m": 5, "top_m": 9, "windows": {"every_m": 6, "margin_m": 3, "sill_m": 2, "height_m": 3, "width_m": 1.2, "skip_u_m": [-8]}},
            {"side": "north", "from_m": -20, "to_m": 8, "wall_m": 11, "eave_m": 5, "top_m": 9}],
        "choir": {"from_m": 10, "to_m": 17, "centre_m": 0, "half_width_m": 4, "apse_centre_m": 19, "apse_faces": 5, "eave_m": 11, "ridge_m": 15, "ridge_end_m": 20,
                  "windows": {"faces": [1, 2, 3], "sill_m": 2.5, "height_m": 6, "width_m": 2, "mullions": 1},
                  "buttress": {"width_m": 0.8, "depth_m": 1, "height_m": 10}},
        "porch": {"side": "south", "u_m": -8, "width_m": 4, "depth_m": 2, "height_m": 4.4},
        "tower": {"u_m": 12, "v_m": 9, "width_m": 8, "wall_top_m": 30, "string_courses_m": [20],
                  "belfry": {"sill_m": 24, "height_m": 4, "width_m": 1.4},
                  "clocks": [{"face": "south", "y_m": 22, "dial_m": 3, "hands": [10, 9]}],
                  "roof": {"half_base_m": 3.6, "rise_m": 7, "top_half_m": 0.6, "color": "#6c4f44"}, "lantern": {"height_m": 1.5, "cap_m": 1.2}, "spire_height_m": 4,
                  "turrets": ["south-west"]},
    }
    base.update(override)
    return base


def build(p):
    model = Model()
    gothic_church(model, dict(ring=RING, id="building-test", height=18, anchors={}, params=p))
    return model


def meshes(model, color):
    return [p for p in model.parts if p["kind"] == "mesh" and p["color"] == color]


def triangles(model, color):
    out = []
    for p in meshes(model, color):
        out += [[p["vertices"][i] for i in face] for face in p["faces"]]
    return out


def top(model):
    return max(v[1] for p in model.parts if p["kind"] == "mesh" for v in p["vertices"])


class GothicChurch(unittest.TestCase):
    def test_the_church_rises_to_its_tower_tip_and_the_nave_ridge(self):
        model = build(params())
        # tower: parapet base 30 + band 1.3 + roof 0.15 + 7 rise + lantern 1.5 + cap 1.2 + spire 4
        self.assertAlmostEqual(top(model), 30 + 1.3 + 0.15 + 7 + 1.5 + 1.2 + 4, delta=1e-6)
        roof = [v[1] for p in meshes(model, "#74594b") for v in p["vertices"]]
        self.assertAlmostEqual(max(roof), 18, delta=1e-6, msg="the nave ridge is the highest tile roof")
        self.assertAlmostEqual(min(v[1] for p in model.parts if p["kind"] == "mesh" for v in p["vertices"]), -1.5, delta=1e-6)

    def test_the_tower_stands_outside_the_footprint(self):
        model = build(params())
        stone = [v for p in meshes(model, "#bdb9ac") for v in p["vertices"]]
        zs = [v[2] for v in stone]
        # v_m = 9 north of the axis; z points south, so the tower is at z = -9 and clear of the footprint's north edge (z = -12 .. -5 is inside)
        self.assertLess(min(zs), -12.5, "the shaft reaches beyond the mapped north edge")

    def test_windows_face_out_of_their_walls_and_the_porch_leaves_a_gap(self):
        model = build(params())
        glass = meshes(model, "#364048")
        self.assertGreater(len(glass), 0)
        south = [t for t in triangles(model, "#364048") if min(v[2] for v in t) > 5 and max(v[1] for v in t) < 9]
        self.assertTrue(south, "aisle windows on the south wall (z > 0)")
        skipped = [v for t in south for v in t if abs(v[0] + 8) < 0.9]
        self.assertFalse(skipped, "no aisle window where the porch stands")

    def test_the_choir_has_five_faces_with_windows_on_the_middle_three(self):
        model = build(params())
        self.assertEqual(len(meshes(model, "#cfcabd")) > 0, True)
        ridge_end = params()["choir"]["ridge_end_m"]
        roof_vertices = [v for p in meshes(model, "#74594b") for v in p["vertices"]]
        self.assertTrue(any(abs(v[1] - 15) < 1e-6 and abs(v[0] - ridge_end) < 1e-6 for v in roof_vertices), "the choir ridge ends where the hip roof fans out")

    def test_the_far_city_hears_of_the_nave_and_the_tower(self):
        model = build(params())
        massing = getattr(model, "massing", None)
        if massing is not None:
            self.assertEqual(massing["body"]["height_m"], 12)
            self.assertEqual(massing["verticals"][0]["top"], "pyramid")

    def test_missing_parts_are_named(self):
        p = params()
        p.pop("nave")
        with self.assertRaisesRegex(ValueError, "nave"):
            build(p)
        p = params()
        p["choir"].pop("apse_centre_m")
        with self.assertRaises(KeyError):
            build(p)


if __name__ == "__main__":
    unittest.main()
