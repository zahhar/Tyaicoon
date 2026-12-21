# SPDX-License-Identifier: GPL-3.0-or-later
import json
import math
import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from types import SimpleNamespace

from shapely.geometry import LineString

from harness.airfield_lights import (
    ALS_LONG, ALS_SHORT, BLUE, COLOURS, COVER_REACH, EDGE_SPACING_M, GREEN, KINDS, NONE, PAPI_FIRST_M, PAPI_GAP_M, RED,
    TAXI_EDGE_SPACING_M, WHITE, YELLOW, Mapped, Runway, Taxiway, airfield_lights, centre_colour, light_layer, papi_offsets,
)

BIG = (-5000, -5000, 5000, 7000)


def runway(length=2000.0, **kw):
    """A fictional runway from (0, 0) north to (0, length), 45 m wide."""
    return Runway(kw.pop("key", "10"), LineString([(0, 0), (0, length)]), kw.pop("width", 45), kw.pop("tags", {}), **kw)


def of(lights, kind, prefix=None):
    return [l for l in lights if l["kind"] == kind and (prefix is None or l["id"].startswith(prefix))]


def colours(light):
    return COLOURS[light["fwd"]], COLOURS[light["back"]]


class RunwayLightsTest(unittest.TestCase):
    def build(self, length=2000.0, **kw):
        lights, summary = airfield_lights([runway(length, **kw)], [], [], {}, BIG)
        return lights, summary

    def test_edge_lights_every_60_m_on_both_edges_one_metre_outside(self):
        edge = of(self.build()[0], "rwe")
        for side, sign in (("l", -1), ("r", 1)):                     # left of a runway running north is west
            row = sorted((l for l in edge if l["id"].startswith(f"rwe-r10-{side}")), key=lambda l: l["y"])
            self.assertTrue(row)
            self.assertTrue(all(abs(l["x"] - sign * 23.5) < 1e-9 for l in row))
            gaps = {round(b["y"] - a["y"], 6) for a, b in zip(row, row[1:])}
            self.assertEqual(gaps, {60.0})
            self.assertAlmostEqual(row[0]["y"] + row[-1]["y"], 2000.0, places=6)    # the pattern is symmetric
        self.assertEqual(len(edge), 2 * (2000 // 60))
        self.assertTrue(all(l["status"] == 2 for l in edge))                       # Estimated

    def test_edge_lights_are_white_and_yellow_over_the_last_600_m_in_each_direction(self):
        for light in of(self.build()[0], "rwe"):
            fwd, back = colours(light)
            # back: seen from the start side, landing toward the far end: yellow over the last 600 m of the runway
            self.assertEqual(back, "yellow" if light["y"] > 1400 else "white")
            self.assertEqual(fwd, "yellow" if light["y"] < 600 else "white")

    def test_yellow_zone_is_the_last_third_of_a_short_runway(self):
        lights, _ = self.build(1200.0)
        for light in of(lights, "rwe"):
            self.assertEqual(colours(light)[1], "yellow" if light["y"] > 800 else "white")      # 1200 / 3 = 400 m

    def test_threshold_is_green_to_the_approach_and_red_to_the_runway_at_both_ends(self):
        rows = of(self.build()[0], "rwt")
        south = [l for l in rows if l["y"] == 0.0]
        north = [l for l in rows if l["y"] == 2000.0]
        self.assertGreaterEqual(len(south), 6)
        self.assertEqual(len(south), len(north))
        for light in south:       # seen from the south (approach, a pilot landing northward) green, from the runway red
            self.assertEqual(colours(light), ("red", "green"))          # fwd: seen from the north side
        for light in north:
            self.assertEqual(colours(light), ("green", "red"))
        self.assertAlmostEqual(min(l["x"] for l in south), -22.5)
        self.assertAlmostEqual(max(l["x"] for l in south), 22.5)

    def test_centre_line_only_on_long_runways_with_red_in_the_last_300_m(self):
        self.assertEqual(of(self.build(1790.0)[0], "rwc"), [])
        lights = of(self.build(2000.0)[0], "rwc")
        self.assertEqual(len(lights), 66)
        for light in lights:
            self.assertEqual(light["x"], 0.0)
            fwd, back = colours(light)
            self.assertEqual(back, "red" if 2000 - light["y"] <= 300 else colour_name(centre_colour(2000 - light["y"])))
            self.assertEqual(fwd, "red" if light["y"] <= 300 else colour_name(centre_colour(light["y"])))
        near_end = [l for l in lights if 2000 - l["y"] <= 300]
        self.assertTrue(near_end and all(colours(l)[1] == "red" for l in near_end))
        far = [l for l in lights if 2000 - l["y"] > 900]
        self.assertTrue(far and all(colours(l)[1] == "white" for l in far))

    def test_centre_line_alternates_red_and_white_from_900_to_300_m(self):
        band = [centre_colour(r) for r in range(330, 900, 30)]
        self.assertEqual(set(band), {RED, WHITE})
        self.assertTrue(all(a != b for a, b in zip(band, band[1:])))
        self.assertEqual(centre_colour(901), WHITE)
        self.assertEqual(centre_colour(300), RED)
        self.assertEqual(centre_colour(30), RED)

    def test_touchdown_zone_bars_only_from_1800_m_white_in_the_landing_direction_only(self):
        self.assertEqual(of(self.build(1790.0)[0], "tdz"), [])
        bars = of(self.build(2000.0)[0], "tdz")
        self.assertTrue(bars)
        south = [l for l in bars if "-0-" in l["id"]]            # landing northward, from the start end
        north = [l for l in bars if "-1-" in l["id"]]
        self.assertTrue(all(colours(l) == ("none", "white") for l in south))
        self.assertTrue(all(colours(l) == ("white", "none") for l in north))
        self.assertTrue(all(0 < l["y"] < 1000 for l in south))    # bars stop at the middle
        self.assertTrue(all(1000 < l["y"] < 2000 for l in north))
        self.assertEqual({round(abs(l["x"]), 1) for l in south}, {9.0, 10.5, 12.0})       # three lights each side
        self.assertEqual(sorted({l["y"] for l in south})[:3], [60.0, 120.0, 180.0])       # a pair of barrettes every 60 m
        self.assertEqual(len(south), 15 * 2 * 3)                                          # 900 m: 15 stations, 3 lights, 2 sides

    def test_touchdown_zone_stops_at_the_middle_of_the_landing_stretch_of_a_displaced_runway(self):
        lights, _ = airfield_lights([runway(2000.0, shifts=(400.0, 0.0))], [], [], {}, BIG)
        east = [l for l in of(lights, "tdz") if "-0-" in l["id"]]         # landing from the displaced threshold at 400 m
        self.assertTrue(east)
        self.assertTrue(all(400 < l["y"] < 400 + 1600 / 2 for l in east))

    def test_unlit_runways_get_nothing_and_lit_is_tag_then_length(self):
        for tags, length, lit, status in (({"lit": "no"}, 3000, False, "Observed"), ({"lit": "yes"}, 800, True, "Observed"),
                                          ({}, 1190, False, "Estimated"), ({}, 1200, True, "Estimated")):
            lights, summary = airfield_lights([runway(length, tags=tags)], [], [], {}, BIG)
            self.assertEqual(bool(lights), lit, (tags, length))
            self.assertEqual((summary["runways"][0]["lit"], summary["runways"][0]["litStatus"]), (lit, status))

    def test_displaced_threshold_moves_the_row_and_makes_the_displaced_edge_red_to_the_approach(self):
        lights, _ = airfield_lights([runway(2000.0, shifts=(300.0, 0.0))], [], [], {}, BIG)
        thresholds = of(lights, "rwt")
        green = [l for l in thresholds if l["y"] == 300.0]
        end = [l for l in thresholds if l["y"] == 0.0]
        self.assertTrue(green and end)
        self.assertTrue(all(colours(l) == ("none", "green") for l in green))        # threshold: green to the approach only
        self.assertTrue(all(colours(l) == ("red", "none") for l in end))             # runway end: red to the runway only
        for light in of(lights, "rwe"):
            if light["y"] < 300:
                self.assertEqual(colours(light)[1], "red")                           # from the approach side
            else:
                self.assertNotEqual(colours(light)[1], "red")
        for light in of(lights, "rwc"):                                              # centre line only for the opposite direction
            if light["y"] < 300:
                self.assertEqual(light["back"], NONE)
        # the approach lights and the PAPI follow the displaced threshold
        als = sorted(l["y"] for l in of(lights, "als", "als-r10-0-") if l["x"] == 0)
        self.assertEqual(als[-1], 300.0 - ALS_LONG["spacing"])
        papi = of(lights, "papi", "papi-r10-0-")
        self.assertTrue(all(abs(l["y"] - (300.0 + 300.0)) < 1e-6 for l in papi))     # 300 m: AIMING_POINT_TABLE below 2,400 m

    def test_ids_are_unique_and_the_output_is_deterministic(self):
        a = airfield_lights([runway()], [Taxiway("11", LineString([(100, 1000), (30, 1000)]), 23)], [], {}, BIG)
        b = airfield_lights([runway()], [Taxiway("11", LineString([(100, 1000), (30, 1000)]), 23)], [], {}, BIG)
        self.assertEqual(a, b)
        ids = [l["id"] for l in a[0]]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertEqual(set(l["kind"] for l in a[0]) - set(KINDS), set())


def colour_name(code):
    return COLOURS[code]


class ApproachLightsTest(unittest.TestCase):
    def test_a_short_runway_gets_420_m_at_60_m_with_a_crossbar_at_300_m(self):
        lights, _ = airfield_lights([runway(1500.0)], [], [], {}, BIG)
        south = of(lights, "als", "als-r10-0-")
        line = sorted(l["y"] for l in south if l["x"] == 0)
        self.assertEqual(line, [-60.0 * k for k in range(7, 0, -1)])
        bar = [l for l in south if abs(l["y"] + 300.0) < 1e-9]
        self.assertEqual(len(bar), 1 + 10)                                        # the centre light and five on each side
        self.assertEqual(max(abs(l["x"]) for l in bar), 15.0)
        self.assertEqual(ALS_SHORT["length"], 420.0)

    def test_a_long_runway_gets_900_m_at_30_m_with_crossbars_and_only_from_the_approach_side(self):
        lights, _ = airfield_lights([runway(2500.0)], [], [], {}, BIG)
        south = of(lights, "als", "als-r10-0-")
        centre = sorted(l["y"] for l in south if l["x"] == 0)
        self.assertEqual(len(centre), 30)
        self.assertEqual(centre[0], -900.0)
        self.assertEqual({round(l["y"]) for l in south if l["x"] != 0}, {-150, -300})
        self.assertTrue(all(colours(l) == ("none", "white") for l in south))       # seen from the south only
        north = of(lights, "als", "als-r10-1-")
        self.assertTrue(all(colours(l) == ("white", "none") for l in north))
        self.assertEqual(max(l["y"] for l in north), 2500.0 + 900.0)

    def test_nothing_far_outside_the_area_and_a_margin_of_25_m(self):
        bounds = (-200, -100, 200, 2100)
        lights, summary = airfield_lights([runway(2000.0)], [], [], {}, bounds)
        als = of(lights, "als")
        self.assertTrue(als)
        self.assertGreaterEqual(min(l["y"] for l in als), -100.0 - 25.0)
        self.assertLessEqual(max(l["y"] for l in als), 2100.0 + 25.0)
        self.assertGreater(summary["dropped"]["outside the area"], 0)


class PapiTest(unittest.TestCase):
    def units(self, **kw):
        lights, _ = airfield_lights([runway(**kw.pop("runway", {}))], [], [], kw.pop("config", {}), BIG)
        return lights

    def test_four_units_in_a_row_beside_the_aiming_point_with_the_highest_angle_nearest_the_runway(self):
        south = sorted(of(self.units(), "papi", "papi-r10-0-"), key=lambda l: l["id"])
        self.assertEqual(len(south), 4)
        self.assertEqual([l["y"] for l in south], [300.0] * 4)                    # AIMING_POINT_TABLE: 300 m below 2,400 m
        long_row = of(self.units(runway=dict(length=2500.0)), "papi", "papi-r10-0-")
        self.assertEqual({l["y"] for l in long_row}, {400.0})                    # and 400 m from 2,400 m
        self.assertEqual([round(l["x"], 6) for l in south], [-(22.5 + PAPI_FIRST_M + k * PAPI_GAP_M) for k in range(4)])
        self.assertEqual([l["angle"] for l in south], [3.5, 3.167, 2.833, 2.5])
        self.assertTrue(all(l["bearing"] == 0.0 and colours(l) == ("none", "white") for l in south))
        self.assertTrue(all((l["status"], l["angle_status"]) == (2, 1) for l in south))   # Estimated, Derived

    def test_the_left_of_an_approach_is_the_other_side_for_the_other_end(self):
        north = of(self.units(), "papi", "papi-r10-1-")
        self.assertTrue(all(l["x"] > 0 and abs(l["y"] - 1700.0) < 1e-6 and l["bearing"] == 180.0 for l in north))

    def test_glide_path_from_the_configuration(self):
        angles = [l["angle"] for l in sorted(of(self.units(config={"papi_deg": 3.5}), "papi", "papi-r10-0-"), key=lambda l: l["id"])]
        self.assertEqual(angles, [4.0, 3.667, 3.333, 3.0])

    def test_offsets_of_the_standard_settings(self):
        self.assertEqual([round(3.0 + o, 2) for o in papi_offsets(4)], [3.5, 3.17, 2.83, 2.5])
        self.assertEqual(papi_offsets(2), (0.25, -0.25))
        self.assertEqual(len(papi_offsets(3)), 3)

    def test_no_papi_on_a_short_or_unpaved_runway(self):
        self.assertEqual(of(self.units(runway=dict(length=1100.0, tags={"lit": "yes"})), "papi"), [])
        self.assertEqual(of(self.units(runway=dict(tags={"surface": "grass"})), "papi"), [])


class TaxiwayLightsTest(unittest.TestCase):
    def test_blue_edge_lights_on_a_taxiway_joining_a_lit_runway_omnidirectional(self):
        taxi = Taxiway("20", LineString([(30, 1000), (630, 1000)]), 23)            # 600 m straight, from the runway edge
        lights, _ = airfield_lights([runway()], [taxi], [], {}, BIG)
        edge = of(lights, "txe")
        self.assertTrue(edge)
        self.assertTrue(all(colours(l) == ("blue", "blue") for l in edge))
        for side, y in (("l", 1000 + 12.0), ("r", 1000 - 12.0)):
            row = sorted(l["x"] for l in edge if l["id"].startswith(f"txe-t20-") and l["id"].endswith(side))
            self.assertEqual({round(b - a, 6) for a, b in zip(row, row[1:])}, {60.0})
        self.assertEqual({round(abs(l["y"] - 1000), 6) for l in edge}, {12.0})

    def test_closer_lights_on_a_curve(self):
        arc = [(30 + 100 * math.sin(a / 40), 1000 + 100 - 100 * math.cos(a / 40)) for a in range(0, 70)]
        lights, _ = airfield_lights([runway()], [Taxiway("21", LineString(arc), 23)], [], {}, BIG)
        row = sorted((l["id"] for l in of(lights, "txe") if l["id"].endswith("l")), key=lambda i: int(i.split("-")[-1][:-1]))
        self.assertGreater(len(row), 8)                                              # ~170 m of curve at 15 m

    def test_taxiway_apart_from_a_lit_runway_or_beside_an_unlit_one_has_no_lights(self):
        far = Taxiway("22", LineString([(500, 1000), (800, 1000)]), 23)
        self.assertEqual(of(airfield_lights([runway()], [far], [], {}, BIG)[0], "txe"), [])
        near = Taxiway("23", LineString([(30, 1000), (300, 1000)]), 23)
        self.assertEqual(airfield_lights([runway(tags={"lit": "no"})], [near], [], {}, BIG)[0], [])

    def test_a_taxiway_joined_through_another_taxiway_is_lit_and_no_lights_on_the_runway(self):
        a = Taxiway("24", LineString([(30, 1000), (200, 1000)]), 23)
        b = Taxiway("25", LineString([(200, 1000), (200, 1200)]), 23)
        lights, _ = airfield_lights([runway()], [a, b], [], {}, BIG)
        self.assertTrue(of(lights, "txe", "txe-t25-"))
        crossing = Taxiway("26", LineString([(-300, 500), (300, 500)]), 23)        # crosses the runway
        lights, _ = airfield_lights([runway()], [crossing], [], {}, BIG)
        self.assertTrue(all(abs(l["x"]) > 22.5 for l in of(lights, "txe")))


class MappedTest(unittest.TestCase):
    def test_a_mapped_kind_replaces_the_rule_for_that_kind_only(self):
        mapped = [Mapped(f"{i}{side}", "rwe", [(side * 24.0, 100.0 * i)], {"navigationaid": "rwe"})
                  for i in range(21) for side in (-1, 1)]
        lights, summary = airfield_lights([runway()], [], mapped, {}, BIG)
        self.assertEqual({l["id"] for l in of(lights, "rwe")}, {f"rwe-n{i}{side}" for i in range(21) for side in (-1, 1)})
        self.assertTrue(all(l["status"] == 0 for l in of(lights, "rwe")))                 # Observed
        self.assertTrue(of(lights, "rwc") and of(lights, "rwt") and of(lights, "papi") and of(lights, "als"))
        by_id = {l["id"]: l for l in lights}
        self.assertEqual(colours(by_id["rwe-n3-1"]), ("yellow", "white"))                 # 300 m from the start: yellow seen from the far end
        self.assertEqual(summary["mapped"], 42)

    def test_mapped_edge_light_colours_follow_the_runway_position(self):
        mapped = [Mapped("1", "rwe", [(-24.0, 1900.0)]), Mapped("2", "rwe", [(-24.0, 100.0)])]
        lights, _ = airfield_lights([runway()], [], mapped, {}, BIG)
        by_id = {l["id"]: l for l in lights}
        self.assertEqual(colours(by_id["rwe-n1"]), ("white", "yellow"))
        self.assertEqual(colours(by_id["rwe-n2"]), ("yellow", "white"))

    def test_a_way_is_a_row_laid_out_at_the_rule_spacing_and_the_rule_leaves_the_rest(self):
        mapped = [Mapped("5", "rwe", [(24.0, 0.0), (24.0, 600.0)], row=True)]
        lights, _ = airfield_lights([runway()], [], mapped, {}, BIG)
        row = sorted(of(lights, "rwe", "rwe-w5-"), key=lambda l: l["y"])
        self.assertEqual([l["y"] for l in row], [60.0 * k for k in range(11)])
        self.assertTrue(all(l["x"] == 24.0 for l in row))
        right = of(lights, "rwe", "rwe-r10-r")                       # the rule leaves the mapped stretch of that side...
        self.assertTrue(right and all(l["y"] > 600 + COVER_REACH * EDGE_SPACING_M for l in right))
        self.assertEqual(len(of(lights, "rwe", "rwe-r10-l")), 33)     # ...and keeps the other side whole

    def test_mapped_threshold_ends_and_approach_lights_replace_only_their_end(self):
        mapped = [Mapped(str(i), "rwt", [(-9.0 + 9.0 * i, 0.0)]) for i in range(3)]
        mapped += [Mapped(f"a{k}", "als", [(0.0, -30.0 * k)]) for k in range(1, 31)]
        lights, _ = airfield_lights([runway()], [], mapped, {}, BIG)
        self.assertFalse(of(lights, "rwt", "rwt-r10-0"))
        self.assertTrue(of(lights, "rwt", "rwt-r10-1"))                                    # the other end keeps the rule
        self.assertFalse(of(lights, "als", "als-r10-0-"))
        self.assertTrue(of(lights, "als", "als-r10-1-"))
        by_id = {l["id"]: l for l in lights}
        self.assertEqual(colours(by_id["rwt-n1"]), ("red", "green"))
        self.assertEqual(colours(by_id["als-na3"]), ("none", "white"))

    def test_a_fallback_light_on_top_of_a_mapped_light_of_the_same_kind_is_dropped(self):
        # a mapped centre light of another runway side (not near a runway), on a rule's position
        mapped = [Mapped("9", "txe", [(30 + 60.0, 1000 + 12.0)])]
        taxi = Taxiway("20", LineString([(30, 1000), (630, 1000)]), 23)
        lights, summary = airfield_lights([runway()], [taxi], mapped, {}, BIG)
        # the mapped light belongs to the taxiway, whose rule is off only within COVER_REACH spacings of it
        rule = of(lights, "txe", "txe-t20")
        self.assertTrue(rule and all(abs(l["x"] - 90.0) > COVER_REACH * TAXI_EDGE_SPACING_M for l in rule))
        self.assertEqual(len(of(lights, "txe", "txe-n")), 1)
        far = [Mapped("9", "rwc", [(500.0, 960.0)])]               # a mapped centre light elsewhere: not on a rule's spot
        lights, _ = airfield_lights([runway()], [], far, {}, BIG)
        self.assertTrue(of(lights, "rwc", "rwc-r10-"))

    def test_mapped_papi_nodes_are_grouped_into_a_row_ordered_from_the_runway_with_the_tagged_angle(self):
        nodes = [Mapped(str(i), "papi", [(-(22.5 + 20 + 10 * k), 400.0)], {"papi:angle": "3.20"} if k == 2 else {})
                 for i, k in ((7, 3), (6, 1), (5, 2), (4, 0))]
        lights, summary = airfield_lights([runway()], [], nodes, {}, BIG)
        units = sorted(of(lights, "papi", "papi-n"), key=lambda l: -l["x"])             # nearest the runway first
        self.assertEqual([l["id"] for l in units], ["papi-n4", "papi-n6", "papi-n5", "papi-n7"])
        self.assertEqual([l["angle"] for l in units], [3.7, 3.367, 3.033, 2.7])           # 3.20 +- the offsets
        self.assertTrue(all((l["status"], l["angle_status"]) == (0, 0) for l in units))
        self.assertTrue(all(l["bearing"] == 0.0 and colours(l) == ("none", "white") for l in units))
        self.assertFalse(of(lights, "papi", "papi-r10-0"))                                # the rule gives way at that end
        self.assertTrue(of(lights, "papi", "papi-r10-1"))
        self.assertEqual([(p["end"], p["source"]) for p in summary["papi"]], [(0, "mapped"), (1, "rule")])

    def test_untagged_mapped_papi_uses_the_configured_path_and_is_derived(self):
        nodes = [Mapped(str(k), "papi", [(-(42.5 + 9 * k), 400.0)]) for k in range(4)]
        lights, _ = airfield_lights([runway()], [], nodes, {"papi_deg": 3.0}, BIG)
        units = sorted(of(lights, "papi", "papi-n"), key=lambda l: -l["x"])
        self.assertEqual([l["angle"] for l in units], [3.5, 3.167, 2.833, 2.5])
        self.assertTrue(all((l["status"], l["angle_status"]) == (0, 1) for l in units))   # position Observed, angle Derived

    def test_mapped_taxiway_lights_are_blue_or_green_and_stop_the_rule_on_that_taxiway(self):
        taxi = Taxiway("20", LineString([(30, 1000), (630, 1000)]), 23)
        mapped = [Mapped("1", "txc", [(300.0, 1000.0)]), Mapped("2", "txe", [(300.0, 1012.0)])]
        lights, _ = airfield_lights([runway()], [taxi], mapped, {}, BIG)
        by_id = {l["id"]: l for l in lights}
        self.assertEqual(colours(by_id["txc-n1"]), ("green", "green"))
        self.assertEqual(colours(by_id["txe-n2"]), ("blue", "blue"))
        self.assertEqual(by_id["txe-n2"]["bearing"], 90.0)
        self.assertTrue(all(abs(l["x"] - 300.0) > 100.0 for l in of(lights, "txe", "txe-t20")))     # off near the mapped lights only

    def test_mapped_centre_line_lights_stop_the_edge_rule_on_that_taxiway_only(self):
        centre = Taxiway("20", LineString([(30, 1000), (630, 1000)]), 23)
        other = Taxiway("21", LineString([(30, 1400), (630, 1400)]), 23)
        mapped = [Mapped(str(i), "txc", [(30.0 + 60.0 * i, 1000.0)]) for i in range(11)]       # the whole centre line
        lights, _ = airfield_lights([runway()], [centre, other], mapped, {}, BIG)
        self.assertEqual(of(lights, "txe", "txe-t20"), [])
        self.assertTrue(of(lights, "txe", "txe-t21"))
        self.assertEqual(len(of(lights, "txc")), 11)

    def test_a_rule_papi_outside_the_area_is_not_in_the_summary(self):
        _, summary = airfield_lights([runway()], [], [], {}, (-100, -100, 100, 1000))
        self.assertEqual([(p["way"], p["end"]) for p in summary["papi"]], [("10", 0)])

    def test_a_mapped_light_outside_the_area_is_dropped(self):
        lights, summary = airfield_lights([], [], [Mapped("1", "rwe", [(9000.0, 0.0)])], {}, BIG)
        self.assertEqual(lights, [])
        self.assertEqual(summary["dropped"], {"outside the area": 1})


# ------------------------------------------------------------------------------------------------ the area


OSM = """<?xml version='1.0' encoding='utf-8'?>
<osm version="0.6">
  <node id="1" lon="-2.0" lat="38.9990" />
  <node id="2" lon="-2.0" lat="39.0110" />
  <node id="3" lon="-1.9992" lat="39.0050" />
  <node id="4" lon="-1.9980" lat="39.0050" />
  <node id="5" lon="-1.9993" lat="39.0010"><tag k="aeroway" v="navigationaid" /><tag k="navigationaid" v="papi" /></node>
  <node id="6" lon="-1.9990" lat="39.0060"><tag k="aeroway" v="navigationaid" /><tag k="navigationaid" v="txe" /></node>
  <node id="7" lon="-1.9990" lat="39.0062"><tag k="aeroway" v="navigationaid" /><tag k="navigationaid" v="beacon" /></node>
  <way id="101"><nd ref="1" /><nd ref="2" /><tag k="aeroway" v="runway" /><tag k="ref" v="01/19" /><tag k="width" v="45" /><tag k="surface" v="asphalt" /></way>
  <way id="102"><nd ref="3" /><nd ref="4" /><tag k="aeroway" v="taxiway" /><tag k="width" v="23" /></way>
</osm>
"""


class AttributionTest(unittest.TestCase):
    """What a mapped light belongs to, what it switches off, and what the rules keep clear of (review of the lights)."""

    def test_a_mapped_light_off_the_pavement_belongs_to_no_runway_and_switches_nothing_off(self):
        lights, summary = airfield_lights([runway()], [], [Mapped("1", "rwe", [(100.0, 500.0)])], {}, BIG)
        self.assertEqual(summary["notNearARunway"], 1)
        self.assertEqual(len(of(lights, "rwe", "rwe-r10-")), 2 * (2000 // 60))           # the rule is whole

    def test_one_mapped_light_switches_the_rule_off_only_around_itself(self):
        lights, _ = airfield_lights([runway()], [], [Mapped("1", "rwe", [(-24.0, 1000.0)])], {}, BIG)
        left = of(lights, "rwe", "rwe-r10-l")
        self.assertTrue(left and all(abs(l["y"] - 1000.0) > COVER_REACH * EDGE_SPACING_M for l in left))
        self.assertEqual(len(of(lights, "rwe", "rwe-r10-r")), 33)                            # the other edge keeps its rule
        self.assertTrue(of(lights, "rwc", "rwc-r10-"))

    def test_mapped_lights_over_most_of_a_side_switch_its_rule_off_altogether(self):
        mapped = [Mapped(str(i), "rwe", [(-24.0, 100.0 * i)]) for i in range(21)]
        lights, _ = airfield_lights([runway()], [], mapped, {}, BIG)
        self.assertEqual(of(lights, "rwe", "rwe-r10-l"), [])
        self.assertEqual(len(of(lights, "rwe", "rwe-r10-r")), 33)

    def test_a_single_mapped_threshold_light_leaves_the_row_two_more_replace_it(self):
        lights, _ = airfield_lights([runway()], [], [Mapped("1", "rwt", [(0.0, 0.0)])], {}, BIG)
        self.assertTrue(of(lights, "rwt", "rwt-r10-0"))
        mapped = [Mapped(str(i), "rwt", [(-9.0 + 9.0 * i, 0.0)]) for i in range(3)]
        lights, _ = airfield_lights([runway()], [], mapped, {}, BIG)
        self.assertFalse(of(lights, "rwt", "rwt-r10-0"))

    def test_a_light_beside_the_neighbouring_runway_goes_to_that_runway(self):
        far = Runway("20", LineString([(300, 0), (300, 2000)]), 45, {})
        lights, summary = airfield_lights([runway(), far], [], [Mapped("1", "rwe", [(324.0, 1000.0)])], {}, BIG)
        self.assertEqual(summary["notNearARunway"], 0)
        self.assertEqual(len(of(lights, "rwe", "rwe-r10-l")), 33)      # runway 10 keeps both edges
        self.assertEqual(len(of(lights, "rwe", "rwe-r10-r")), 33)

    def papi(self, nodes, config=None):
        lights, summary = airfield_lights([runway()], [], nodes, config or {}, BIG)
        return sorted(of(lights, "papi", "papi-n"), key=lambda l: abs(l["x"])), summary

    def test_one_mapped_papi_node_is_the_centre_of_a_standard_row_of_four(self):
        units, summary = self.papi([Mapped("1", "papi", [(-60.0, 400.0)])])
        self.assertEqual([round(abs(l["x"]), 1) for l in units], [46.5, 55.5, 64.5, 73.5])    # 9 m apart, the node 60 m out the centre
        self.assertTrue(all(l["y"] == 400.0 and l["x"] < 0 for l in units))                   # across the runway, on the node's side
        self.assertEqual([l["angle"] for l in units], [3.5, 3.167, 2.833, 2.5])
        self.assertTrue(all((l["status"], l["angle_status"]) == (1, 1) for l in units))       # Derived from an Observed installation
        self.assertEqual([(p["units"], p["source"]) for p in summary["papi"] if p["source"] == "mapped"], [(4, "mapped")])
        self.assertEqual(summary["papi"][0]["built"], "from 1 mapped node")

    def test_a_built_row_keeps_15_m_from_the_runway_edge(self):
        units, _ = self.papi([Mapped("1", "papi", [(-30.0, 400.0)])])                          # the node too near: the row moves out
        self.assertEqual([round(abs(l["x"]), 1) for l in units], [37.5, 46.5, 55.5, 64.5])     # 22.5 + 15 for the first

    def test_two_or_three_nodes_that_span_the_row_are_its_extent_nearer_ones_a_single_installation(self):
        units, _ = self.papi([Mapped("1", "papi", [(-45.0, 400.0)]), Mapped("2", "papi", [(-72.0, 400.0)])])
        self.assertEqual([round(abs(l["x"]), 1) for l in units], [45.0, 54.0, 63.0, 72.0])     # 27 m apart: interpolated to four
        units, _ = self.papi([Mapped(str(k), "papi", [(-(45.0 + 13.5 * k), 400.0)]) for k in range(3)])
        self.assertEqual([round(abs(l["x"]), 1) for l in units], [45.0, 54.0, 63.0, 72.0])
        units, _ = self.papi([Mapped("1", "papi", [(-50.0, 400.0)]), Mapped("2", "papi", [(-60.0, 402.0)])])   # 10 m: one installation
        self.assertEqual(len(units), 4)
        self.assertEqual([round(abs(l["x"]), 1) for l in units], [41.5, 50.5, 59.5, 68.5])    # centred on their centroid (55 m)
        self.assertTrue(all(abs(l["y"] - 401.0) < 1e-6 for l in units))

    def test_four_mapped_nodes_stay_as_mapped_and_rows_on_both_sides_stay_two_bars_of_four(self):
        nodes = [Mapped(f"{side}", "papi", [(side * 60.0, 300.0)]) for side in (-1, 1)]
        units, summary = self.papi(nodes)
        self.assertEqual(len(units), 8)
        self.assertEqual(sorted((p["end"], p["units"]) for p in summary["papi"] if p["source"] == "mapped"), [(0, 4), (0, 4)])
        self.assertEqual(sorted({l["x"] < 0 for l in units}), [False, True])
        exact = [Mapped(str(k), "papi", [(-(37.5 + 9 * k), 400.0)]) for k in range(4)]
        units, summary = self.papi(exact)
        self.assertTrue(all(l["status"] == 0 for l in units))                                 # four nodes: Observed positions
        self.assertNotIn("built", summary["papi"][0])

    def test_papi_units_two_builds_and_ruled_apapi(self):
        units, _ = self.papi([Mapped("1", "papi", [(-60.0, 400.0)])], {"papi_units": 2})
        self.assertEqual([(round(abs(l["x"]), 1), l["angle"]) for l in units], [(55.5, 3.25), (64.5, 2.75)])
        lights, summary = airfield_lights([runway()], [], [], {"papi_units": 2}, BIG)
        rule = of(lights, "papi", "papi-r10-0-")
        self.assertEqual(len(rule), 2)
        self.assertEqual(sorted(l["angle"] for l in rule), [2.75, 3.25])
        for bad in (3, 1, "4", True, 4.5):
            with self.assertRaisesRegex(ValueError, "airfield.papi_units"):
                airfield_lights([runway()], [], [], {"papi_units": bad}, BIG)

    def test_two_mapped_papi_rows_on_the_two_sides_of_an_end_stay_two_rows(self):
        units = [Mapped(f"l{k}", "papi", [(-(22.5 + 15 + 9 * k), 300.0)]) for k in range(4)]
        units += [Mapped(f"r{k}", "papi", [(22.5 + 15 + 9 * k, 300.0)]) for k in range(4)]
        lights, summary = airfield_lights([runway()], [], units, {}, BIG)
        by_id = {l["id"]: l for l in lights}
        for side, sign in (("l", -1), ("r", 1)):
            angles = [by_id[f"papi-n{side}{k}"]["angle"] for k in range(4)]
            self.assertEqual(angles, [3.5, 3.167, 2.833, 2.5], side)                          # nearest the runway highest
        self.assertEqual([p["units"] for p in summary["papi"] if p["source"] == "mapped"], [4, 4])

    def test_rule_lights_keep_off_buildings_water_and_another_runways_pavement(self):
        from shapely.geometry import box
        blocked = {"inside a building": [box(-40, 100, 40, 200)], "in water": [box(-40, 1000, 40, 1100)]}
        lights, summary = airfield_lights([runway()], [], [], {}, BIG, blocked)
        self.assertTrue(all(not (100 <= l["y"] <= 200 or 1000 <= l["y"] <= 1100) for l in of(lights, "rwe") + of(lights, "rwc")))
        self.assertGreater(summary["dropped"]["inside a building"], 0)
        self.assertGreater(summary["dropped"]["in water"], 0)
        across = Runway("20", LineString([(-1000, 1000), (1000, 1000)]), 80, {})
        lights, summary = airfield_lights([runway(), across], [], [], {}, BIG)
        self.assertGreater(summary["dropped"]["on another runway"], 0)
        self.assertFalse([l for l in of(lights, "rwe", "rwe-r10-") if abs(l["y"] - 1000) < 40])
        self.assertTrue([l for l in of(lights, "rwe", "rwe-r20-") if abs(l["x"]) < 40] == [])       # nor the other's on this one

    def test_rule_lights_are_clipped_to_the_area(self):
        lights, summary = airfield_lights([runway()], [], [], {}, (-100, -100, 100, 1000))
        self.assertTrue(all(l["y"] <= 1000 and l["y"] >= -100 for l in lights))
        self.assertGreater(summary["dropped"]["outside the area"], 0)

    def test_config_keys_are_checked_with_one_error_naming_the_key(self):
        for key, value in (("papi_deg", 0.2), ("papi_deg", 12), ("papi_deg", "3"), ("papi_deg", True), ("lights", "yes"),
                           ("lights", 2), ("lit_min_length_m", -5)):
            with self.assertRaisesRegex(ValueError, f"airfield.{key}"):
                airfield_lights([runway()], [], [], {key: value}, BIG)
        airfield_lights([runway()], [], [], {"papi_deg": 3.2, "lights": True}, BIG)


class GuardTest(unittest.TestCase):
    """Rule lights follow the paint rules of airfield.py: nothing on grass, closed ways and scraps of a way."""

    def lights(self, line, tags=None, taxi=None):
        runway_ = Runway("10", LineString(line), 45, tags or {})
        return airfield_lights([runway_], [Taxiway("11", LineString([(100, 500), (30, 500)]), 23, taxi or {})], [], {}, BIG)

    def test_an_unpaved_runway_gets_no_rule_lights_even_when_tagged_lit(self):
        for surface in ("grass", "dirt", "gravel", "sand"):
            lights, summary = self.lights([(0, 0), (0, 2000)], tags={"surface": surface, "lit": "yes"})
            self.assertEqual(lights, [], surface)
            self.assertEqual(summary["runways"][0]["noRules"], "unpaved")
        lights, summary = self.lights([(0, 0), (0, 2000)], tags={"surface": "concrete"})
        self.assertTrue(lights)
        self.assertNotIn("noRules", summary["runways"][0])

    def test_a_closed_way_is_an_area_and_gets_no_rule_lights(self):
        ring = [(0, 0), (60, 0), (60, 1500), (0, 1500), (0, 0)]
        lights, summary = self.lights(ring, tags={"lit": "yes"})
        self.assertEqual(lights, [])
        self.assertEqual(summary["runways"][0]["noRules"], "closed way")

    def test_degenerate_and_very_short_runways_raise_nothing_and_light_nothing(self):
        for line in ([(0, 0), (0, 0)], [(0, 0), (0, 1e-9)], [(0, 0), (0, 0.04)], [(0, 0), (0, 40)], [(0, 0), (0, 99)]):
            try:
                runway_ = Runway("10", LineString(line), 45, {"lit": "yes"})
            except Exception:                                    # a degenerate line never reaches the rules (_line drops it)
                continue
            lights, summary = airfield_lights([runway_], [], [], {}, BIG)
            self.assertEqual(lights, [], line)
        lights, _ = self.lights([(0, 0), (0, 100)], tags={"lit": "yes"})
        self.assertTrue(lights)                                  # 100 m is the smallest runway the rules light

    def test_a_taxiway_on_an_unlit_or_unpaved_runway_gets_nothing_and_an_unpaved_taxiway_none_either(self):
        lights, _ = self.lights([(0, 0), (0, 2000)], tags={"surface": "grass", "lit": "yes"})
        self.assertEqual(of(lights, "txe"), [])
        lit, _ = self.lights([(0, 0), (0, 2000)])
        self.assertTrue(of(lit, "txe"))
        unpaved, _ = self.lights([(0, 0), (0, 2000)], taxi={"surface": "grass"})
        self.assertEqual(of(unpaved, "txe"), [])

    def test_ids_do_not_change_when_an_unrelated_way_is_added(self):
        a, _ = airfield_lights([runway(2000.0, key="10")], [], [], {}, BIG)
        other = Runway("20", LineString([(4000, 0), (4000, 2000)]), 45, {"surface": "grass"})
        b, _ = airfield_lights([runway(2000.0, key="10"), other], [], [], {}, BIG)
        self.assertEqual([l["id"] for l in a], [l["id"] for l in b])


class AreaTest(unittest.TestCase):
    def area(self, config, folder):
        path = Path(folder) / "district.osm"
        path.write_text(OSM)
        from harness.geography_osm import _document

        document = _document(path)
        west, south, east, north = -2.004, 38.998, -1.996, 39.012
        kx, ky = 111320 * math.cos(math.radians(39.005)), 111132
        lon0, lat0 = (west + east) / 2, (south + north) / 2
        metres = lambda x, y: ((x - lon0) * kx, (y - lat0) * ky)
        wgs84 = lambda x, y: (lon0 + x / kx, lat0 + y / ky)
        context = SimpleNamespace(config=dict(config, osm_file="district.osm"), bbox=[west, south, east, north],
                                  reference=lambda name: Path(folder) / name)
        return light_layer(context, document, metres, wgs84)

    def test_the_layer_has_columns_rows_and_a_summary(self):
        with tempfile.TemporaryDirectory() as folder:
            layer = self.area({"airfield": {"markings": True}}, folder)
        self.assertEqual(layer["columns"], ["id", "lon", "lat", "kind", "bearing", "fwd", "back", "angle", "status", "angleStatus"])
        self.assertEqual(layer["kinds"], list(KINDS))
        self.assertEqual(layer["summary"]["count"], len(layer["rows"]))
        ids = [row[0] for row in layer["rows"]]
        self.assertEqual(len(ids), len(set(ids)))
        by_kind = layer["summary"]["byKind"]
        for kind in ("rwe", "rwt", "als", "papi", "txe"):                           # 1.3 km: no centre line or touchdown zone
            self.assertIn(kind, by_kind)
        json.dumps(layer, allow_nan=False)
        self.assertIn("papi-n5-x0", ids)                                           # the mapped node, built out to four units
        row = next(r for r in layer["rows"] if r[0] == "papi-n5-x0")
        self.assertEqual((row[3], row[5], row[6], row[8], row[9]), (KINDS.index("papi"), 0, 1, 1, 1))
        self.assertEqual(layer["summary"]["mapped"], 5)                              # four PAPI units built from the node and the taxiway edge; the beacon is not a kind

    def test_a_synthetic_scene_keeps_three_distinct_statuses_in_the_legend(self):
        from harness.area_pipeline import scene_of

        state = dict(
            airfield_lights=dict(statuses=["Observed", "Derived", "Estimated"], rows=[["a", 0.0, 0.0, 0, 0.0, 1, 1, None, 2, None]]),
            metrics=dict(land_cover=dict(areaBySourceM2={}), buildings={}, geography={}),
            buildings=dict(features=[]), geography=dict(features=[]), sources=["https://www.openstreetmap.org/x"])
        config = dict(source=dict(status="Synthetic", url="urn:test", name="Test", license="CC0"))
        scene, _ = scene_of(state, config)
        self.assertEqual(scene["airfield_lights"]["statuses"], ["Observed", "Derived", "Estimated"])
        self.assertEqual(scene["sources"], ["urn:test"])                                   # the rest is still marked

    def test_nothing_without_the_airfield_block_or_with_lights_off(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertIsNone(self.area({}, folder))
            self.assertIsNone(self.area({"airfield": {"markings": True, "lights": False}}, folder))
            self.assertIsNone(self.area({"airfield": None}, folder))

    def test_the_layer_is_deterministic(self):
        with tempfile.TemporaryDirectory() as folder:
            a = self.area({"airfield": {}}, folder)
            b = self.area({"airfield": {}}, folder)
        self.assertEqual(json.dumps(a, sort_keys=True), json.dumps(b, sort_keys=True))


if __name__ == "__main__":
    unittest.main()
