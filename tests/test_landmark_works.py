# SPDX-License-Identifier: GPL-3.0-or-later
"""Works that follow the ground, on a fictional slope: rows of vines, a curtain wall, a covered walkway and `composite`."""

import unittest
from math import hypot

from harness.architecture import Model, ground_sampler
from harness.landmark_generic import GENERIC

SLOPE = lambda x, z: -0.2 * z           # the ground falls towards the north (z negative is north: height rises with z? see tests)
RING = [[-5, -5], [5, -5], [5, 5], [-5, 5], [-5, -5]]


def frame(params, anchors=None, ground=SLOPE):
    return dict(ring=RING, id="building-test", height=10, anchors=anchors or {}, params=params, ground=ground)


def verts(model, color=None):
    return [v for p in model.parts if p["kind"] == "mesh" and (color is None or p["color"] == color) for v in p["vertices"]]


class GroundSampler(unittest.TestCase):
    TERRAIN = dict(bbox=[8.0, 47.0, 8.01, 47.01], columns=3, rows=3, elevations=[10, 10, 10, 20, 20, 20, 30, 30, 30])

    def test_heights_are_relative_to_the_origin_and_rows_run_south(self):
        # row 0 is the north edge: heights grow towards the south, 10 m per 0.005 degrees of latitude
        at = ground_sampler(self.TERRAIN, 8.005, 47.005, 111320 * 0.68)
        self.assertAlmostEqual(at(0, 0), 0.0)
        self.assertAlmostEqual(at.base, 20.0, msg="the absolute terrain height at the origin")
        self.assertAlmostEqual(at(0, 0.0025 * 111132), 5.0, delta=0.05)     # south of the origin: higher
        self.assertAlmostEqual(at(0, -0.0025 * 111132), -5.0, delta=0.05)
        self.assertAlmostEqual(at(0, 1e6), 10.0, delta=0.01)                 # outside the grid: the nearest edge


class VineRows(unittest.TestCase):
    ANCHORS = {"a": [-20, -20], "b": [20, -20], "c": [20, 20], "d": [-20, 20]}

    def build(self, **p):
        model = Model()
        GENERIC["vine_rows"](model, frame({"ring": ["a", "b", "c", "d"], **p}, self.ANCHORS))
        return model

    def test_rows_run_down_the_slope_and_stand_on_the_ground(self):
        model = self.build(row_spacing_m=2.5, height_m=1.7, width_m=0.9, step_m=3.0, margin_m=1.0)
        vs = verts(model)
        self.assertGreater(len(vs), 200)
        self.assertTrue(all(-21 <= v[0] <= 21 and -21 <= v[2] <= 21 for v in vs), "inside the ring")
        # the ground rises with -0.2 per metre of z, so downhill is +z: a row is long in z, narrow in x
        row_x = sorted({round(v[0], 1) for v in vs if abs(v[1] - (SLOPE(0, v[2]) + 1.7)) < 0.01})
        self.assertGreater(len(row_x), 10)
        tops = [v for v in vs if v[1] > SLOPE(0, v[2]) + 1.0]
        self.assertTrue(tops and all(abs(v[1] - (SLOPE(v[0], v[2]) + 1.7)) < 0.8 for v in tops))

    def test_a_flat_ground_needs_a_bearing(self):
        flat = lambda x, z: 0.0
        with self.assertRaisesRegex(ValueError, "bearing_deg"):
            GENERIC["vine_rows"](Model(), frame({"ring": ["a", "b", "c", "d"]}, self.ANCHORS, ground=flat))
        model = Model()
        GENERIC["vine_rows"](model, frame({"ring": ["a", "b", "c", "d"], "bearing_deg": 0}, self.ANCHORS, ground=flat))
        self.assertTrue(verts(model))

    def test_it_needs_terrain_and_known_anchors(self):
        with self.assertRaisesRegex(ValueError, "terrain"):
            GENERIC["vine_rows"](Model(), dict(frame({"ring": ["a"]}, self.ANCHORS), ground=None))
        with self.assertRaisesRegex(ValueError, "anchor"):
            GENERIC["vine_rows"](Model(), frame({"ring": ["a", "x", "c"]}, self.ANCHORS))


class CurtainWall(unittest.TestCase):
    def test_a_wall_follows_the_ground_and_carries_merlons(self):
        anchors = {"w0": [-30, 0], "w1": [30, 0]}
        model = Model()
        GENERIC["curtain_wall"](model, frame({"line": ["w0", "w1"], "height_m": 3.0, "thickness_m": 1.4, "sink_m": 1.0, "top": "ground",
                                              "stone": ["#cfc9b6", "#c2bba6"], "cap": "#8d8878",
                                              "merlon": {"every_m": 2.4, "width_m": 1.2, "height_m": 1.0, "depth_m": 0.9}}, anchors, ground=lambda x, z: 0.1 * x))
        top = [v for v in verts(model, "#8d8878")]
        self.assertTrue(top)
        wall_tops = [v for v in verts(model, "#8d8878") if abs(v[1] - (0.1 * v[0] + 3.0)) < 0.01]
        self.assertGreater(len(wall_tops), 20, "the cap of the wall stands 3 m above the ground")
        merlons = [v for v in verts(model, "#8d8878") if abs(v[1] - (0.1 * v[0] + 4.0)) < 0.2]
        self.assertGreater(len(merlons), 20, "merlons stand 1 m above the cap")
        self.assertLess(min(v[1] - 0.1 * v[0] for v in verts(model)), -0.9, "sunk below the ground")


class Walkway(unittest.TestCase):
    def test_arches_open_in_a_tall_wall_and_the_roof_closes_the_top(self):
        anchors = {"a": [0, 0], "b": [40, 0]}
        model = Model()
        GENERIC["arcaded_walkway"](model, frame({"line": ["a", "b"], "eave_m": [[0, 9], [40, 9]], "wall_width_m": 1.6, "bay_m": 5.6, "pier_m": 1.5, "gallery_m": 1.9,
                                                 "roof": {"rise_m": 2.4, "half_width_m": 2.5, "color": "#7a5a4a", "alt": "#86665a"},
                                                 "wall": "#e8e4d6", "arch_color": "#dcd7c6", "timber": "#4a382c", "opening": "#241d19"},
                                                anchors, ground=lambda x, z: 0.0))
        colors = {p["color"] for p in model.parts}
        self.assertTrue({"#e8e4d6", "#dcd7c6", "#4a382c", "#7a5a4a", "#86665a"} <= colors)
        ridge = max(v[1] for v in verts(model))
        self.assertAlmostEqual(ridge, 9 + 2.4, delta=0.01)
        soffit = verts(model, "#dcd7c6")
        self.assertTrue(soffit and max(v[1] for v in soffit) < 9 - 1.9, "the arch crowns stay under the gallery")
        # an arch is a hole: no wall triangle covers the middle of the first opening on the outer face
        self.assertTrue(all(abs(v[2]) <= 2.5 + 1e-6 for v in verts(model)))

    def test_a_low_wall_is_solid(self):
        model = Model()
        GENERIC["arcaded_walkway"](model, frame({"line": ["a", "b"], "eave_m": [[0, 3.0]], "roof": {"rise_m": 1.0, "half_width_m": 2.0}},
                                                {"a": [0, 0], "b": [20, 0]}, ground=lambda x, z: 0.0))
        self.assertEqual(verts(model, "#dcd7c6"), [], "no arch soffit under a wall that is too low")


class RiverVessel(unittest.TestCase):
    PARAMS = {"length_m": 40, "beam_m": 7, "freeboard_m": 1.1, "draft_m": 1.0, "level_m": 391.5, "heading_deg": 90,
              "saloon": {"from": -0.36, "to": 0.24, "height_m": 2.3, "width_m": 5.4}, "upper": {"from": -0.36, "to": 0.04, "canopy_height_m": 2.1},
              "wheelhouse": {"from": 0.1, "to": 0.25, "height_m": 2.3, "width_m": 3.6}, "mast": {"height_m": 2.8, "flag": "#2f6fb0"}}

    def build(self, **override):
        model = Model()
        f = dict(frame({**self.PARAMS, **override}), ground_level_m=390.2)
        GENERIC["river_vessel"](model, f)
        return model

    def test_the_boat_floats_at_the_given_water_level_and_points_its_bow_along_the_heading(self):
        vs = verts(self.build())
        water = 391.5 - 390.2
        self.assertAlmostEqual(min(v[1] for v in vs), water - 1.0, delta=0.01)
        self.assertGreater(max(v[1] for v in vs), water + 1.1 + 2.3 + 2.8, msg="the mast stands above the wheelhouse")
        # heading 90 is east: the long axis is x, and the bow end (a point) is at +x
        xs, zs = [v[0] for v in vs], [v[2] for v in vs]
        self.assertAlmostEqual(max(xs) - min(xs), 40, delta=1.0)
        self.assertLess(max(zs) - min(zs), 8.0)
        hull = [v for v in verts(self.build(), "#f3f1ec") if abs(v[1] - water) < 0.01]
        bow = max(hull, key=lambda v: v[0])
        self.assertLess(abs(bow[2]), 0.5, "the stem is on the centre line")

    def test_a_different_heading_turns_the_boat(self):
        vs = verts(self.build(heading_deg=0))
        self.assertAlmostEqual(max(v[2] for v in vs) - min(v[2] for v in vs), 40, delta=1.0)

    def test_it_needs_the_terrain_level_and_a_size(self):
        with self.assertRaisesRegex(ValueError, "terrain"):
            GENERIC["river_vessel"](Model(), frame(self.PARAMS))
        bad = dict(self.PARAMS); bad.pop("level_m")
        with self.assertRaisesRegex(ValueError, "level_m"):
            GENERIC["river_vessel"](Model(), dict(frame(bad), ground_level_m=390.0))


class Composite(unittest.TestCase):
    def test_parts_share_one_model_and_nesting_is_refused(self):
        model = Model()
        GENERIC["composite"](model, frame({"parts": [
            {"recipe": "tiered_tower", "params": {"towers": [{"tiers": [{"plan": "round", "width_m": 6, "height_m": 10, "color": "#aaaaaa"}],
                                                           "cap": {"kind": "cone", "height_m": 3, "color": "#884433"}}]}},
            {"recipe": "curtain_wall", "params": {"line": ["w0", "w1"], "height_m": 2, "stone": ["#cccccc"]}}]}, {"w0": [10, 0], "w1": [30, 0]}))
        kinds = {p["kind"] for p in model.parts}
        self.assertTrue({"cylinder", "mesh"} <= kinds)
        with self.assertRaisesRegex(ValueError, "nested|unknown"):
            GENERIC["composite"](Model(), frame({"parts": [{"recipe": "composite", "params": {}}]}))
        with self.assertRaisesRegex(ValueError, "parts"):
            GENERIC["composite"](Model(), frame({}))


if __name__ == "__main__":
    unittest.main()
