# SPDX-License-Identifier: GPL-3.0-or-later
"""A sectioned hall: sections along the long axis with their own roofs, arcade, windows and a clock (fictional hall)."""

import unittest

from harness.architecture import Model
from harness.landmark_sections import sectioned_hall

# A 14 m by 40 m hall, long side along z; the south end is at z = +20, the street lies to the east (bearing 90).
RING = [[-7, -20], [7, -20], [7, 20], [-7, 20], [-7, -20]]
ANCHORS = {"south_end": [0, 24], "north_end": [0, -24]}
DARK, ARCH, GLASS, CLOCK_RIM = "#2e2c29", "#2e2c29", "#3b4248", "#38393b"


def params(**override):
    base = {
        "start_at": "south_end", "street_bearing_deg": 90,
        "sections": [
            {"from_m": 0, "to_m": 16, "height_m": 8, "wall": "#a9a59c", "trim": "#d8d2c2",
             "cornice": {"height_m": 0.6, "overhang_m": 0.5, "color": "#b9b4a8"},
             "roof": {"kind": "gable", "rise_m": 2, "overhang_m": 0.5, "color": "#a65a3c"},
             "street": {"windows": [{"sill_m": 4.5, "height_m": 2, "width_m": 1.4, "bay_m": 3.2, "color": GLASS}]},
             "rail": {"windows": [{"sill_m": 4.5, "height_m": 2, "width_m": 1.4, "bay_m": 3.2, "color": GLASS}]}},
            {"from_m": 16, "to_m": 28, "height_m": 12, "wall": "#d8c9a2", "quoins": {"width_m": 0.8, "color": "#e4dbc0"},
             "roof": {"kind": "hip", "rise_m": 3, "overhang_m": 0.5, "color": "#a65a3c"}},
            {"from_m": 28, "to_m": 40, "height_m": 8, "wall": "#b3ad98",
             "roof": {"kind": "gable", "rise_m": 2.4, "color": "#a65a3c"},
             "street": {"arcade": {"bay_m": 3.5, "width_m": 2.4, "height_m": 5, "color": ARCH, "surround": "#e2d9be"}}},
        ],
        "clocks": [{"s_m": 1, "side": "street", "from_y_m": 4, "to_y_m": 9, "width_m": 3, "depth_m": 2, "color": "#a39e93", "dial_m": 2}],
    }
    base.update(override)
    return base


def build(p):
    model = Model()
    sectioned_hall(model, dict(ring=RING, id="building-test", height=12, anchors=ANCHORS, params=p))
    return model


def triangles(model, color):
    out = []
    for part in model.parts:
        if part["kind"] == "mesh" and part["color"] == color:
            v = part["vertices"]
            out += [[v[i] for i in face] for face in part["faces"]]
    return out


def normal(tri):
    (x0, y0, z0), (x1, y1, z1), (x2, y2, z2) = tri
    ax, ay, az, bx, by, bz = x1 - x0, y1 - y0, z1 - z0, x2 - x0, y2 - y0, z2 - z0
    return (ay * bz - az * by, az * bx - ax * bz, ax * by - ay * bx)


class SectionedHall(unittest.TestCase):
    def test_openings_face_out_of_their_own_wall(self):
        model = build(params())
        arches = triangles(model, ARCH)
        self.assertEqual(len(arches), 2 * 9, "two arches of eleven points each")
        for tri in arches:
            n = normal(tri)
            self.assertGreater(n[0], 0, "arcade faces east, towards the street")
            self.assertAlmostEqual(n[2], 0, delta=1e-6)
            self.assertAlmostEqual(tri[0][0], 7 + 0.06, delta=1e-3)
        windows = triangles(model, GLASS)
        east = [t for t in windows if t[0][0] > 0]
        west = [t for t in windows if t[0][0] < 0]
        self.assertTrue(east and west and len(east) == len(west))
        self.assertTrue(all(normal(t)[0] > 0 for t in east) and all(normal(t)[0] < 0 for t in west))

    def test_the_arcade_fits_its_section_in_even_bays(self):
        model = build(params())
        tris = triangles(model, ARCH)
        # 12 m section, bay 3.5 m, margin half a bay: (12 - 3.5) / 3.5 -> 2 arches, each an arch outline of 10 vertices
        zs = sorted({round(min(v[2] for v in t), 2) for t in tris})
        self.assertGreaterEqual(len(zs), 2)
        s = [20 - z for z in (min(v[2] for t in tris for v in t), max(v[2] for t in tris for v in t))]
        self.assertGreater(min(s), 28 + 1.0)
        self.assertLess(max(s), 40 - 1.0)

    def test_roofs_and_the_clock_are_drawn_and_the_far_city_hears_of_the_pavilion(self):
        model = build(params())
        colours = {p["color"] for p in model.parts if p["kind"] == "mesh"}
        self.assertTrue({"#a65a3c", "#d8c9a2", "#b3ad98", "#a9a59c", "#a39e93", "#f3f1ea", CLOCK_RIM} <= colours)
        tops = max(v[1] for p in model.parts if p["kind"] == "mesh" and p["color"] == "#a65a3c" for v in p["vertices"])
        self.assertAlmostEqual(tops, 12 + 3, delta=1e-6)
        massing = getattr(model, "massing", None)
        if massing is not None:
            self.assertEqual(massing["verticals"][0]["top"], "pyramid")

    def test_a_band_carries_lettering_that_reads_from_the_street(self):
        sections = params()["sections"]
        sections[2]["street"]["bands"] = [{"from_y_m": 5.6, "to_y_m": 6.6, "color": "#8f8a7c",
                                           "text": {"value": "BAHNHOF", "color": "#4a463c"}, "height_m": 0.5}]
        model = build(params(sections=sections))
        (letters,) = [p for p in model.parts if p["kind"] == "fascia-letters"]
        self.assertEqual((letters["text"], letters["height"]), ("BAHNHOF", 0.5))
        # on the east wall the letters face east: yaw = atan2(nx, nz) with the normal (1, 0)
        self.assertAlmostEqual(letters["yaw"], 1.5708, delta=1e-3)
        self.assertAlmostEqual(letters["center"][0], 7 + 0.16, delta=1e-3)
        self.assertAlmostEqual(letters["center"][1], 6.1, delta=1e-6)
        self.assertAlmostEqual(letters["center"][2], 20 - 34, delta=1e-6, msg="centred on its section")

    def test_the_clock_dial_can_face_back_along_the_street(self):
        clock = dict(params()["clocks"][0], dial_face="start")
        model = build(params(clocks=[clock]))
        dial = triangles(model, "#f3f1ea")
        self.assertGreater(len(dial), 10)
        for tri in dial:
            n = normal(tri)
            self.assertGreater(n[2], 0, "the dial faces south, towards the start of the axis")
            self.assertAlmostEqual(abs(n[0]) + abs(n[1]), 0, delta=1e-6)
            self.assertTrue(all(abs(v[2] - 19.08) < 1e-3 for v in tri))
            self.assertTrue(all(abs(v[0] - 8) < 1.3 for v in tri), "centred on the cube, 1 m out from the wall plus half its depth")

    def test_bad_parameters_are_named(self):
        for change, message in (
            ({"start_at": "nowhere"}, "unknown anchor"),
            ({"sections": [dict(params()["sections"][0], to_m=60)]}, "inside the"),
            ({"sections": params()["sections"][:1] * 2}, "overlap"),
            ({"sections": [dict(params()["sections"][0], roof={"kind": "dome", "color": "#000"})]}, "roof kind"),
            ({"sections": [dict(params()["sections"][0], street={"windows": [{"sill_m": 7, "height_m": 3, "width_m": 1, "bay_m": 3, "color": GLASS}]})]}, "above the section"),
            ({"street_bearing_deg": None}, "street_bearing_deg"),
        ):
            p = params(**change)
            if change.get("street_bearing_deg", 0) is None:
                p.pop("street_bearing_deg")
            with self.assertRaisesRegex((ValueError, KeyError), message):
                build(p)


if __name__ == "__main__":
    unittest.main()
