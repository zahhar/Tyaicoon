# SPDX-License-Identifier: GPL-3.0-or-later
"""A plastered town house of a fictional town: window rows, pilasters, a cornice, a door, a shaped gable with a clock, a gable
roof of tile courses and a belfry; plus the rubble courses of a round tower tier."""

import unittest
from math import hypot

from harness.architecture import Model
from harness.landmark_generic import tiered_tower
from harness.landmark_house import baroque_profile, town_house

RING = [[-5, -7], [5, -7], [5, 7], [-5, 7], [-5, -7]]   # 10 m east-west, 14 m north-south
WALL, TRIM, ROOF = "#e0c98f", "#a9a8a0", "#5b4f4a"


def params(**override):
    base = {
        "bearing_deg": 0, "width_u_m": 14, "width_v_m": 10, "eave_m": 15, "wall": WALL, "trim": TRIM,
        "corners": {"kind": "pilaster", "width_m": 0.8, "color": "#b4b3ab", "faces": ["u+"]},
        "cornice": {"height_m": 0.8, "projection_m": 0.5, "color": "#9c9b93", "faces": ["u+"]},
        "windows": [{"face": "u+", "sill_m": 4, "height_m": 2.2, "width_m": 1.1, "axes_m": [2.5, 7.5],
                     "frame": {"color": TRIM, "width_m": 0.2}, "glass": "#44545e", "bars": {"color": "#f0eee6", "rows": 2}}],
        "door": {"face": "u+", "s_m": 5, "width_m": 1.4, "height_m": 2.6, "color": "#33291f"},
        "roof": {"kind": "gable", "ridge_axis": "u", "rise_m": 4, "overhang_m": 0.4, "color": ROOF, "alt": "#665b56"},
        "gable": {"face": "u+", "baroque": {"foot_h_m": 0.5, "shoulder_s_m": 2, "shoulder_h_m": 2.5, "peak_h_m": 4.5}, "trim": "#8f8e86",
                  "trim_m": 0.3, "thickness_m": 0.4,
                  "clock": {"s_m": 5, "y_m": 2.4, "dial_m": 2.6, "inner": "#34566f", "gold": "#d8b24c"}, "finial": {"height_m": 1.2}},
        "belfry": {"at_m": [-2, 0], "half_m": 0.8, "height_m": 2, "cap": {"kind": "onion", "height_m": 2.4, "color": "#5f8f80"}},
    }
    base.update(override)
    return base


def build(p, ring=RING):
    model = Model()
    town_house(model, dict(ring=ring, id="building-test", height=15, anchors={}, params=p))
    return model


def meshes(model, color=None):
    return [p for p in model.parts if p["kind"] == "mesh" and (color is None or p["color"] == color)]


def vertices(model, color=None):
    return [v for p in meshes(model, color) for v in p["vertices"]]


class TownHouse(unittest.TestCase):
    def test_walls_start_below_the_ground_and_the_shaped_gable_is_the_highest_wall(self):
        model = build(params())
        walls = vertices(model, WALL)
        self.assertAlmostEqual(min(v[1] for v in walls), -1.5, delta=1e-6)
        self.assertAlmostEqual(max(v[1] for v in walls), 15 + 4.5, delta=1e-6)

    def test_the_roof_is_in_two_shades_of_tile_courses_and_reaches_the_ridge(self):
        model = build(params())
        self.assertTrue(vertices(model, ROOF) and vertices(model, "#665b56"))
        roof = vertices(model, ROOF) + vertices(model, "#665b56")
        self.assertAlmostEqual(max(v[1] for v in roof), 15 + 4, delta=1e-6)
        self.assertLess(min(v[1] for v in roof), 15, msg="the eaves overhang below the wall top")

    def test_the_roof_stops_behind_the_shaped_gable_and_overhangs_a_plain_end(self):
        # bearing 0: u is north (-z); the shaped gable is the north face at z = -7, the plain end at z = +7
        roof = vertices(build(params()), ROOF) + vertices(build(params()), "#665b56")
        self.assertGreaterEqual(min(v[2] for v in roof), -7 + 0.4)
        self.assertAlmostEqual(max(v[2] for v in roof), 7 + 0.15, delta=1e-6)

    def test_a_clock_and_a_belfry_cap_are_drawn(self):
        model = build(params())
        colours = {p["color"] for p in meshes(model)}
        self.assertTrue({"#34566f", "#d8b24c", "#5f8f80"} <= colours)
        green = vertices(model, "#5f8f80")
        self.assertAlmostEqual(sum(v[0] for v in green) / len(green), 0.0, delta=3.0)
        self.assertGreater(max(v[1] for v in green), 15 + 4 + 2 + 2, msg="the cap stands on the belfry shaft on the ridge")

    def test_windows_are_flat_decals_in_front_of_the_wall(self):
        glass = vertices(build(params()), "#44545e")
        self.assertTrue(glass)
        self.assertTrue(all(v[2] < -7.0 for v in glass), "the glass stands out of the north wall at z = -7")

    def test_hip_roofs_close_on_four_sides(self):
        model = build(params(roof={"kind": "hip", "rise_m": 3, "overhang_m": 0.3, "color": ROOF, "alt": ROOF}, gable=None, belfry=None))
        roof = vertices(model, ROOF)
        self.assertAlmostEqual(max(v[1] for v in roof), 15 + 3, delta=1e-6)
        self.assertGreater(len({round(v[0] > 0) + 2 * round(v[2] > 0) for v in roof}), 3)
        self.assertEqual(model.massing["body"]["roof"], "hip")

    def test_baroque_profile_runs_from_foot_to_foot_over_the_peak(self):
        prof = baroque_profile(10, {"foot_h_m": 0.5, "shoulder_s_m": 2, "shoulder_h_m": 3, "peak_h_m": 5})
        self.assertAlmostEqual(prof[0][1], 0.5)
        self.assertAlmostEqual(prof[-1][1], 0.5)
        self.assertAlmostEqual(max(h for _, h in prof), 5)
        self.assertAlmostEqual(prof[-1][0], 10)
        self.assertTrue(all(prof[i][0] <= prof[i + 1][0] + 1e-9 for i in range(len(prof) - 1)))

    def test_missing_parts_and_unknown_faces_are_named(self):
        p = params()
        p.pop("eave_m")
        with self.assertRaisesRegex(ValueError, "eave_m"):
            build(p)
        with self.assertRaisesRegex(ValueError, "face"):
            build(params(bands=[{"y_m": 3, "height_m": 0.2, "color": TRIM, "faces": ["north"]}]))
        with self.assertRaisesRegex(ValueError, "roof kind"):
            build(params(roof={"kind": "mansard"}))

    def test_a_compass_bearing_turns_the_frame(self):
        a = build(params(bearing_deg=90, gable=None, belfry=None, door=None, windows=[], corners=None, cornice=None))
        xs = [v[0] for v in vertices(a, WALL)]
        self.assertAlmostEqual(max(xs) - min(xs), 14, delta=0.2, msg="u points east: the 14 m side runs east-west")


class RubbleCourses(unittest.TestCase):
    def tower(self, **tier):
        model = Model()
        base = {"plan": "round", "width_m": 7, "height_m": 12, "color": "#b0a691"}
        base.update(tier)
        tiered_tower(model, dict(ring=[[-4, -4], [4, -4], [4, 4], [-4, 4], [-4, -4]], id="x", height=14, anchors={},
                                 params={"round_sides": 20, "towers": [{"tiers": [base], "cap": {"kind": "flat", "height_m": 0, "color": "#999999"}}]}))
        return model

    def test_rows_of_stones_stand_just_outside_the_tier(self):
        model = self.tower(courses={"colors": ["#c6bdaa", "#8f8672"], "seed": 3, "min_m": 0.4, "max_m": 0.7})
        stones = [v for p in meshes(model) for v in p["vertices"]]
        radii = [hypot(v[0], v[2]) for v in stones]
        self.assertGreater(min(radii), 3.5 * 0.99)
        self.assertLess(max(radii), 3.5 + 0.06)
        self.assertEqual({p["color"] for p in meshes(model)}, {"#c6bdaa", "#8f8672"})
        self.assertAlmostEqual(max(v[1] for v in stones), 12, delta=0.05)

    def test_courses_need_colours(self):
        with self.assertRaisesRegex(ValueError, "colors"):
            self.tower(courses={"colors": []})

    def test_a_tier_without_courses_is_unchanged(self):
        self.assertEqual(meshes(self.tower()), [])


if __name__ == "__main__":
    unittest.main()
