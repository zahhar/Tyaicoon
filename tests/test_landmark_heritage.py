# SPDX-License-Identifier: GPL-3.0-or-later
import unittest

from shapely.geometry import Polygon

from harness.architecture import Model
from harness.landmark_generic import massing_proxy
from harness.landmark_heritage import heritage_block

L_PLAN = [(0, 0), (40, 0), (40, 12), (12, 12), (12, 30), (0, 30), (0, 0)]
PARAMS = dict(
    height_m=10,
    storeys=3,
    color="#e8dcc2",
    trim="#f4eee2",
    windows=dict(bay_m=3.4),
    roof=dict(pitch_deg=35, max_rise_m=5, color="#a6533c"),
)


def build(ring, params, courtyards=(), anchors=None):
    model = Model()
    heritage_block(
        model, dict(ring=ring, courtyards=list(courtyards), id="test", anchors=anchors or {}, params=params)
    )
    return model


def heights(model):
    return [v[1] for part in model.parts for v in part["vertices"]]


class HeritageBlockTest(unittest.TestCase):
    def test_roof_rises_from_the_eave_and_stays_under_its_cap(self):
        ys = heights(build(L_PLAN, PARAMS))
        self.assertAlmostEqual(min(y for y in ys if y > 0 and y >= 9.99), 10, places=2)
        self.assertLessEqual(max(ys), 15 + 1e-6)
        self.assertGreater(max(ys), 13.5)  # a 12 m wing at 35 degrees rises about 4.2 m

    def test_courtyard_walls_and_a_flat_top_on_a_deep_plan(self):
        outer = [(0, 0), (50, 0), (50, 40), (0, 40), (0, 0)]
        hole = [(10, 10), (40, 10), (40, 30), (10, 30), (10, 10)]
        model = build(
            outer,
            dict(PARAMS, roof=dict(pitch_deg=35, max_rise_m=2, color="#a6533c", top_color="#777777")),
            [hole],
        )
        self.assertIn("#777777", {p["color"] for p in model.parts})
        self.assertAlmostEqual(max(heights(model)), 12, places=6)

    def test_murals_replace_windows_on_the_courtyard_side(self):
        params = dict(PARAMS, murals=dict(toward="yard", colors=["#c4553f", "#3f7a5c"]))
        model = build(L_PLAN, params, anchors={"yard": (25, 22)})
        self.assertTrue({"#c4553f", "#3f7a5c"} <= {p["color"] for p in model.parts})

    def test_round_window_heads_are_semicircles(self):
        glass = "#123456"
        windows = dict(bay_m=3.4, width_m=1.2, height_m=1.8, color=glass, arched=True)
        pointed = build(L_PLAN, dict(PARAMS, windows=windows))
        round_ = build(L_PLAN, dict(PARAMS, windows=dict(windows, arch="round")))

        def glass_part(model):
            return next(p for p in model.parts if p["color"] == glass)

        # Same window bodies; each head grows from one triangle to ARCH_STEPS of them.
        self.assertGreater(len(glass_part(round_)["faces"]), len(glass_part(pointed)["faces"]))
        self.assertAlmostEqual(max(v[1] for v in glass_part(round_)["vertices"]),
                               max(v[1] for v in glass_part(pointed)["vertices"]), places=6)
        self.assertEqual(build(L_PLAN, dict(PARAMS, windows=windows)).parts, pointed.parts)

    def test_far_city_proxy_is_a_hipped_body(self):
        spec = dict(recipe="heritage_block", target="test", params=PARAMS)
        pieces = massing_proxy(spec, Polygon(L_PLAN), lambda lon, lat: (lon, lat))
        self.assertEqual(pieces[0]["roof"], "hipped")
        self.assertGreater(pieces[0]["height"], 10)


if __name__ == "__main__":
    unittest.main()
