# SPDX-License-Identifier: GPL-3.0-or-later
"""The business signs' copy of the game's facade layout: wall strips and the ground-floor strip."""

import unittest

from harness.business_signs import SHOP_OPENINGS, SHOP_UPPER, WINDOW_ROWS, ground_strip, wall_strips


def old_layout(props):
    """The layout before the shopfront family: one storey height for every level, rows from WINDOW_ROWS."""
    height = float(props.get("height_m") or props.get("height") or 12.0)
    fabric = props.get("fabric") or {}
    family, flat = fabric.get("family", "default"), fabric.get("roof") == "flat"
    plant = not props.get("roof_plan") and flat and height > 7 and family in ("office", "panel", "hall")
    cap, sill = min(0.25, height * 0.06), min(height * 0.08, 0.48)
    eave = height - (0.8 if plant else 0.0) if flat else height * 0.85
    wall_top = eave - cap
    floors = props.get("floors")
    levels = max(1, int(floors) if floors else round((wall_top - sill) / (6.5 if family == "hall" else 3.25)))
    storey = (wall_top - sill) / levels
    y0, y1 = WINDOW_ROWS.get(family, WINDOW_ROWS["default"])
    old_strips = dict(
        parapet=(wall_top - storey * y0 / 128, eave),
        between=(wall_top - storey - storey * y0 / 128, wall_top - storey * y1 / 128) if levels > 1 else None,
        glass=(wall_top - storey * y1 / 128, wall_top - storey * y0 / 128),
        glazed=family == "office",
        family=family,
        storey=storey,
    )
    lo = sill + storey - storey * y0 / 128
    hi = sill + 2 * storey - storey * y1 / 128 if levels > 1 else eave
    return old_strips, (lo, hi)


def building(family, height, floors=None, roof="flat"):
    return dict(height_m=height, floors=floors, fabric=dict(family=family, roof=roof))


def shop_storeys(height, floors=None):
    """The shop floor and the storeys above it of a flat-roofed shopfront, by the game's formulas (building-fabric.js)."""
    cap, sill = min(0.25, height * 0.06), min(height * 0.08, 0.48)
    wall_top = height - cap
    levels = max(1, floors or round((wall_top - sill - 0.8) / 3.25))
    storey = (wall_top - sill) / levels
    ground = (
        max(storey, min(storey * 1.25, 4.2, wall_top - sill - 2.7 * (levels - 1)))
        if levels > 1
        else wall_top - sill
    )
    return sill, wall_top, levels, ground


class OtherFamiliesKeepTheirLayout(unittest.TestCase):
    def assertSame(self, got, want, key=""):
        """Equal up to the float rounding of summing the storeys from the ground instead of down from the wall top."""
        if isinstance(want, tuple):
            self.assertEqual(len(got), len(want), key)
            for a, b in zip(got, want):
                self.assertAlmostEqual(a, b, places=9, msg=key)
        elif isinstance(want, float):
            self.assertAlmostEqual(got, want, places=9, msg=key)
        else:
            self.assertEqual(got, want, key)

    def test_every_other_family_matches_the_layout_before_the_shopfront(self):
        for family in (*WINDOW_ROWS, "service", "canopy", "school"):
            for height in (3, 5.5, 7, 9, 12, 16, 22, 40):
                for floors in (None, 1, 3, 5):
                    for roof in ("flat", "gabled"):
                        props = building(family, height, floors, roof)
                        strips, ground = old_layout(props)
                        got = wall_strips(props)
                        with self.subTest(family=family, height=height, floors=floors, roof=roof):
                            for key, value in strips.items():
                                self.assertSame(got[key], value, key)
                            self.assertSame(ground_strip(props), ground)


class Shopfront(unittest.TestCase):
    def test_a_two_storey_shop_has_a_taller_ground_floor_and_its_sign_strip_is_the_fascia(self):
        props = building("shopfront", 7.0, None)
        sill, wall_top, levels, ground = shop_storeys(7.0)
        self.assertEqual(levels, 2)
        self.assertGreater(ground, (wall_top - sill) / levels)
        lo, hi = ground_strip(props)
        top = sill + ground
        self.assertAlmostEqual(lo, top - ground * 32 / 128)
        self.assertAlmostEqual(hi, top - ground * 12 / 128)
        self.assertGreater(lo, top - ground * SHOP_OPENINGS[0] / 128)

    def test_strips_never_cross_a_ground_floor_or_upper_window(self):
        for height in (3.4, 4.5, 6, 7, 8.5, 10, 12, 15, 20):
            for floors in (None, 1, 2, 3, 4):
                props = building("shopfront", height, floors)
                sill, wall_top, levels, ground = shop_storeys(height, floors)
                strips, (lo, hi) = wall_strips(props), ground_strip(props)
                upper = (wall_top - sill - ground) / (levels - 1) if levels > 1 else 0
                shop_top = sill + ground
                shop_window_top = shop_top - ground * SHOP_OPENINGS[0] / 128
                shop_window_bottom = shop_top - ground * SHOP_OPENINGS[1] / 128
                with self.subTest(height=height, floors=floors):
                    # The sign strip is the fascia: above the shop windows, below the shop floor's top.
                    self.assertGreaterEqual(lo, shop_window_top - 1e-9)
                    self.assertLessEqual(hi, shop_top + 1e-9)
                    self.assertLess(lo, hi)
                    if levels == 1:
                        self.assertAlmostEqual(strips["parapet"][0], shop_window_top)
                        self.assertIsNone(strips["between"])
                        continue
                    top_window_top = wall_top - upper * SHOP_UPPER[0] / 128
                    top_window_bottom = wall_top - upper * SHOP_UPPER[1] / 128
                    self.assertAlmostEqual(strips["parapet"][0], top_window_top)
                    self.assertAlmostEqual(strips["between"][1], top_window_bottom)
                    # The strip between the top rows starts above the storey below's windows, wherever that is.
                    below_top = (
                        shop_window_top if levels == 2 else wall_top - upper - upper * SHOP_UPPER[0] / 128
                    )
                    self.assertAlmostEqual(strips["between"][0], below_top)
                    self.assertGreater(strips["between"][0], shop_window_bottom)
                    # The fascia is below the first upper window.
                    first_upper_bottom = shop_top + upper - upper * SHOP_UPPER[1] / 128
                    self.assertLessEqual(hi, first_upper_bottom + 1e-9)

    def test_a_pitched_shop_uses_its_approximate_eave_and_never_a_plant_allowance(self):
        flat = wall_strips(building("shopfront", 8.0, 2, "flat"))
        pitched = wall_strips(building("shopfront", 8.0, 2, "gabled"))
        self.assertEqual(flat["parapet"][1], 8.0)
        self.assertAlmostEqual(pitched["parapet"][1], 8.0 * 0.85)
        self.assertFalse(flat["glazed"])


if __name__ == "__main__":
    unittest.main()
