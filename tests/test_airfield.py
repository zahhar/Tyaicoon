# SPDX-License-Identifier: GPL-3.0-or-later
import math
import random
import unittest
import xml.etree.ElementTree as ET
from types import SimpleNamespace

from shapely import union_all
from shapely.affinity import rotate, translate
from shapely.geometry import LineString, Point, Polygon, box

from harness.airfield import (AIMING_POINT_TABLE, YELLOW_LINE_M, white_line_width, yellow_line_width, GLYPHS, _designation, _glyph, airfield_surfaces, designators)
from harness.land_cover import disjoint_cover


def way(wid, refs, **tags):
    w = ET.Element("way", id=str(wid))
    for r in refs:
        ET.SubElement(w, "nd", ref=str(r))
    for k, v in tags.items():
        ET.SubElement(w, "tag", k=k, v=v)
    return w


class AirfieldTest(unittest.TestCase):
    def setUp(self):
        # Metric coordinates directly (to_metric is the identity): a 3 km runway, a taxiway and an apron.
        self.nodes = {"1": (0, 0), "2": (0, 3000), "3": (100, 1500), "4": (0, 1500),
                      "5": (200, 1000), "6": (400, 1000), "7": (400, 1300), "8": (200, 1300)}
        self.ways = {"10": way(10, [1, 2], aeroway="runway", width="50", surface="asphalt"),
                     "11": way(11, [3, 4], aeroway="taxiway"),
                     "12": way(12, [5, 6, 7, 8, 5], aeroway="apron")}

    def run_with(self, config, relations=None):
        context = SimpleNamespace(config=dict(airfield=config) if config is not None else {})
        return airfield_surfaces(context, (self.nodes, self.ways, relations or {}), lambda x, y: (x, y))

    def resolved(self, config, relations=None):
        """Visible metric area per feature after the land-cover resolver, with land_cover.py's -3 offset."""
        rows = sorted((prio - 3, poly.area, fid, props, poly) for fid, props, poly, prio in self.run_with(config, relations))
        return {row[2]: visible for row, visible in disjoint_cover(rows, [])}

    def test_runway_survives_an_apron_relation_drawn_over_it(self):
        # The synthetic apron relation covers the whole runway buffer: the runway asphalt and its paint must stay.
        self.nodes.update({"20": (-100, -50), "21": (300, -50), "22": (300, 3050), "23": (-100, 3050)})
        self.ways["30"] = way(30, [20, 21, 22, 23, 20])
        rel = ET.Element("relation", id="40")
        ET.SubElement(rel, "member", type="way", ref="30", role="outer")
        for k, v in dict(type="multipolygon", aeroway="apron").items():
            ET.SubElement(rel, "tag", k=k, v=v)
        out = self.resolved({"taxiway_width_m": 18, "markings": True}, {"40": rel})
        runway = {fid: (props, poly) for fid, props, poly, _ in self.run_with({"markings": True})}["airfield-way-10"][1]
        paint = sum(poly.area for fid, poly in out.items() if fid.startswith("airfield-way-10-"))
        self.assertGreater(paint, 4000)
        self.assertIn("airfield-way-10-aiming-point", out)
        lead_in = sum(out[f].intersection(runway).area for f in ("airfield-taxiway-markings", "airfield-taxiway-turn-arcs"))   # taxiway lines onto the runway
        self.assertAlmostEqual(out["airfield-way-10"].area + paint + lead_in, runway.area, delta=1)  # asphalt + all paint
        self.assertEqual(out["airfield-relation-40"].intersection(runway).area, 0)        # the apron stops at the runway
        self.assertNotIn("airfield-way-11", out)                                            # taxilane inside the apron
        self.assertGreater(out["airfield-taxiway-markings"].area, 0)                        # keeps its yellow line

    def test_surfaces_widths_and_precedence(self):
        out = {fid: (props, poly, prio) for fid, props, poly, prio in self.run_with({"taxiway_width_m": 18, "markings": False})}
        runway, taxiway, apron = out["airfield-way-10"], out["airfield-way-11"], out["airfield-way-12"]
        self.assertAlmostEqual(runway[1].area, 50 * 3000, delta=1)          # flat ends, mapped width
        self.assertIn("Observed", runway[0]["geometryStatus"])
        self.assertIn("Estimated", taxiway[0]["geometryStatus"])            # width from the configuration
        self.assertEqual(apron[0]["cover"], "concrete")
        self.assertLess(apron[2], taxiway[2])                               # the apron wins over taxilanes

    def test_markings_on_the_runway_and_taxiways(self):
        out = {fid: (props, poly) for fid, props, poly, _ in self.run_with({"markings": True})}
        marks = out["airfield-way-10-markings"][1]
        self.assertTrue(marks.within(out["airfield-way-10"][1].buffer(.01)))  # paint stays on the runway
        self.assertGreater(len(getattr(marks, "geoms", [marks])), 40)          # dashes, side stripes, thresholds
        self.assertEqual(out["airfield-taxiway-markings"][0]["cover"], "marking_yellow")

    def test_nothing_without_the_configuration(self):
        self.assertEqual(self.run_with(None), [])


def sym_diff(a, b):
    return a.symmetric_difference(b).area


class SceneHelpers(unittest.TestCase):
    """Builds fictional airfields from metric coordinates."""

    WIDTH = 45

    def scene(self, runways, extra_nodes=None, extra_ways=None, config=None, holding=None):
        """runways: [(way id, [(x, y) ...], tags)]; returns {feature id: (properties, polygon)}."""
        nodes, ways, n = {}, {}, 0
        for wid, points, tags in runways:
            refs = []
            for point in points:
                n += 1
                nodes[str(1000 + n)] = point
                refs.append(1000 + n)
            ways[str(wid)] = way(wid, refs, **tags)
        nodes.update(extra_nodes or {})
        ways.update(extra_ways or {})
        config = {"markings": True, **(config or {})}
        context = SimpleNamespace(config=dict(airfield=config))
        self.rows = airfield_surfaces(context, (nodes, ways, {}), lambda x, y: (x, y), holding)
        return {fid: (props, poly) for fid, props, poly, _ in self.rows}

    def runway(self, points, ref, wid=10, **tags):
        return (wid, points, dict(aeroway="runway", width=str(self.WIDTH), surface="asphalt", **({"ref": ref} if ref else {}), **tags))

    def designators_of(self, points, ref, **kwargs):
        return self.scene([self.runway(points, ref)], **kwargs)["airfield-way-10-designators"][1]



class RunwayPaintTest(SceneHelpers):
    """Designators, aiming point, touchdown zone, displaced threshold and hold bars, on fictional runways."""

    def test_south_to_north_runway_reads_01_at_the_south_end_and_19_at_the_north_end(self):
        paint = self.designators_of([(0, 0), (0, 2000)], "01/19")
        south = _designation("01", self.WIDTH, 48)[0]
        north = rotate(_designation("19", self.WIDTH, 48)[0], 180, origin=(0, 0))    # landing south, seen upright
        north = translate(north, 0, 2000)
        self.assertLess(sym_diff(paint.intersection(box(-50, -1, 50, 1000)), south), 0.01)
        self.assertLess(sym_diff(paint.intersection(box(-50, 1000, 50, 2001)), north), 0.01)

    def test_the_order_of_the_ref_and_the_drawing_direction_do_not_matter(self):
        reference = self.designators_of([(0, 0), (0, 2000)], "01/19")
        for points, ref in (([(0, 0), (0, 2000)], "19/01"), ([(0, 2000), (0, 0)], "01/19"), ([(0, 2000), (0, 0)], "19/01")):
            self.assertLess(sym_diff(self.designators_of(points, ref), reference), 0.01, (points, ref))

    def test_east_west_runway_and_parallel_letters(self):
        # Drawn west to east: 09 at the west end, seen from the west, so upright when rotated a quarter turn clockwise.
        left = self.designators_of([(0, 0), (2000, 0)], "09L/27R")
        west = rotate(_designation("09L", self.WIDTH, 48)[0], -90, origin=(0, 0))
        east = translate(rotate(_designation("27R", self.WIDTH, 48)[0], 90, origin=(0, 0)), 2000, 0)
        self.assertLess(sym_diff(left.intersection(box(-1, -50, 1000, 50)), west), 0.01)
        self.assertLess(sym_diff(left.intersection(box(1000, -50, 2001, 50)), east), 0.01)
        # The sister runway 100 m to the north is 09R/27L: the other letters at the same ends.
        right = self.designators_of([(0, 100), (2000, 100)], "09R/27L")
        self.assertLess(sym_diff(right.intersection(box(-1, 50, 1000, 150)),
                                 translate(rotate(_designation("09R", self.WIDTH, 48)[0], -90, origin=(0, 0)), 0, 100)), 0.01)
        self.assertGreater(sym_diff(left.intersection(box(-1, -50, 1000, 50)), translate(right.intersection(box(-1, 50, 1000, 150)), 0, -100)), 5)

    def test_oblique_runway_takes_the_designator_nearer_its_heading(self):
        self.assertEqual(designators("04/22", 40.0, 220.0), ("04", "22"))
        self.assertEqual(designators("04/22", 220.0, 40.0), ("22", "04"))
        self.assertEqual(designators("36/18", 355.0, 175.0), ("36", "18"))      # across north
        self.assertEqual(designators("9/27", 90.0, 270.0), ("09", "27"))
        self.assertIsNone(designators("09/27", 0.0, 180.0))                    # 90 degrees off: not trusted
        self.assertIsNone(designators("09", 90.0, 270.0))                      # a single value
        self.assertIsNone(designators(None, 90.0, 270.0))
        self.assertIsNone(designators("09/xx", 90.0, 270.0))

    def test_numerals_lie_inside_the_runway_beyond_the_bars_and_clear_of_other_paint(self):
        out = self.scene([self.runway([(0, 0), (0, 2000)], "01L/19R")])
        paint, runway = out["airfield-way-10-designators"][1], out["airfield-way-10"][1]
        self.assertTrue(paint.within(runway.buffer(.01)))
        minx, miny, maxx, maxy = paint.bounds
        self.assertGreaterEqual(miny, 36 + 12 - .01)                     # 12 m after the threshold bars end
        self.assertLessEqual(maxy, 2000 - 48 + .01)
        self.assertLess(maxx - minx, 12)                                  # two digits, centred on the centre line
        self.assertEqual(paint.intersection(out["airfield-way-10-markings"][1]).area, 0)   # no dash through the numerals
        self.assertEqual(out["airfield-way-10-designators"][0]["cover"], "marking")
        self.assertTrue(out["airfield-way-10-designators"][0]["materialStatus"].startswith("Derived"))
        self.assertIn("01L/19R", out["airfield-way-10-designators"][0]["markingRule"])
        # The letter lies between the bars and the number, on the near side: the lowest piece is the letter.
        letter = paint.intersection(box(-10, 0, 10, 48 + 9 + 1.5))
        self.assertAlmostEqual(letter.bounds[1], 48, delta=.01)
        self.assertGreater(paint.intersection(box(-10, 48 + 9 + 3 - .01, 10, 2000)).bounds[1], 48 + 9 + 2.9)

    def test_numerals_shrink_on_a_narrow_runway_but_stay_inside(self):
        narrow = (10, [(0, 0), (0, 1500)], dict(aeroway="runway", width="18", ref="01/19"))
        out = self.scene([narrow])
        south = out["airfield-way-10-designators"][1].intersection(box(-50, 0, 50, 750))
        height = south.bounds[3] - south.bounds[1]
        self.assertAlmostEqual(height, 9 * .6, delta=.01)
        self.assertTrue(out["airfield-way-10-designators"][1].within(out["airfield-way-10"][1].buffer(.01)))

    def test_every_character_is_a_valid_shape_in_its_box(self):
        shapes = {}
        for char in GLYPHS:
            shape = _glyph(char, 3.6, 9.0, 1.0)
            self.assertTrue(shape.is_valid and shape.area > 3, char)
            self.assertGreaterEqual(shape.bounds[0], -.001)
            self.assertGreaterEqual(shape.bounds[1], -.001)
            self.assertLessEqual(shape.bounds[2], 3.6 + .001)
            self.assertLessEqual(shape.bounds[3], 9.0 + .001)
            shapes[char] = shape
        self.assertEqual(set(GLYPHS), set("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ"))      # the runway characters and the stand font
        same = [(a, b) for a in shapes for b in shapes if a < b and sym_diff(shapes[a], shapes[b]) < .01]
        self.assertEqual(same, [])                                        # no two characters are one shape (6 and 9 differ in place)
        self.assertLess(sym_diff(_glyph("9", 3.6, 9, 1), rotate(_glyph("6", 3.6, 9, 1), 180, origin=(1.8, 4.5))), .01)

    def test_aiming_point_and_touchdown_zone_follow_the_table(self):
        for length, begin, size, stripe in ((2000, 300, 45, 6), (3000, 400, 60, 10)):
            out = self.scene([self.runway([(0, 0), (0, length)], "01/19")])
            aiming, runway = out["airfield-way-10-aiming-point"][1], out["airfield-way-10"][1]
            self.assertTrue(aiming.within(runway.buffer(.01)))
            parts = sorted(getattr(aiming, "geoms", [aiming]), key=lambda g: g.bounds[:2])
            self.assertEqual(len(parts), 4)                                       # a pair at each end
            south = [g for g in parts if g.bounds[3] < length / 2]
            for g in south:
                self.assertAlmostEqual(g.bounds[1], begin, delta=.01)
                self.assertAlmostEqual(g.bounds[3] - g.bounds[1], size, delta=.01)
                self.assertAlmostEqual(g.bounds[2] - g.bounds[0], stripe, delta=.01)
            self.assertAlmostEqual(min(g.bounds[0] for g in south if g.bounds[0] > 0), 9, delta=.01)   # 18 m between inner edges
            north = [g for g in parts if g.bounds[1] > length / 2]
            self.assertAlmostEqual(max(g.bounds[3] for g in north), length - begin, delta=.01)         # the same from the far end
        self.assertEqual([row[1] for row in AIMING_POINT_TABLE], [400.0, 300.0])

    def groups(self, zone, below):
        """{start of the group m: [(inner x, outer x) of each stripe on the east side]} for stripes under `below` m."""
        found = {}
        for g in zone.geoms:
            if g.bounds[3] < below and g.bounds[0] > 0:
                found.setdefault(round(g.bounds[1], 1), []).append((round(g.bounds[0], 2), round(g.bounds[2], 2)))
        return {k: sorted(v) for k, v in sorted(found.items())}

    def test_touchdown_zone_groups_of_3_3_2_2_1_1_every_150_m_without_the_one_at_the_aiming_point(self):
        out = self.scene([self.runway([(0, 0), (0, 2000)], "01/19")])
        zone = out["airfield-way-10-touchdown-zone"][1]
        south = self.groups(zone, 1000)
        # Four positions at 1,500-2,400 m with groups of 3, 2, 2, 1; 300 m is the aiming point, so 150, 450 and 600 remain.
        self.assertEqual(sorted(south), [150.0, 450.0, 600.0])
        self.assertEqual([len(v) for v in south.values()], [3, 2, 1])
        self.assertEqual(south[150.0], [(9.0, 10.8), (12.3, 14.1), (15.6, 17.4)])      # 1.8 m stripes, 1.5 m apart, inner edge 9 m
        self.assertEqual(south[450.0][0][0], 9.0)                                       # in line with the aiming point
        self.assertTrue(all(abs(g.bounds[3] - g.bounds[1] - 22.5) < .01 for g in zone.geoms))
        self.assertEqual(len(zone.geoms), 2 * 2 * (3 + 2 + 1))                          # both sides, both ends
        self.assertEqual(zone.intersection(out["airfield-way-10-aiming-point"][1]).area, 0)
        longer = self.scene([self.runway([(0, 0), (0, 3000)], "01/19")])["airfield-way-10-touchdown-zone"][1]
        groups = self.groups(longer, 1500)                                              # six positions; 450 m is within 50 m of the aiming point
        self.assertEqual({k: len(v) for k, v in groups.items()}, {150.0: 3, 300.0: 3, 600.0: 2, 750.0: 1, 900.0: 1})

    def test_touchdown_zone_stripes_stay_separate_and_inside_a_narrower_runway(self):
        narrow = (10, [(0, 0), (0, 2000)], dict(aeroway="runway", width="30", ref="01/19", surface="asphalt"))
        out = self.scene([narrow])
        zone, runway = out["airfield-way-10-touchdown-zone"][1], out["airfield-way-10"][1]
        self.assertTrue(zone.within(runway.buffer(.01)))
        self.assertLessEqual(zone.bounds[2], 15 - 2 + .01)                              # 2 m short of the edge
        stripes = self.groups(zone, 1000)[150.0]
        self.assertTrue(all(b[0] - a[1] > 1.4 for a, b in zip(stripes, stripes[1:])))

    def test_short_runways_get_designators_only_and_unpaved_ones_no_paint(self):
        for length in (1000, 1199):
            out = self.scene([(10, [(0, 0), (0, length)], dict(aeroway="runway", width="30", ref="01/19", surface="asphalt"))])
            self.assertIn("airfield-way-10-designators", out, length)
            self.assertNotIn("airfield-way-10-aiming-point", out, length)
            self.assertNotIn("airfield-way-10-touchdown-zone", out, length)
        for surface in ("grass", "dirt", "gravel", "unpaved"):
            out = self.scene([(10, [(0, 0), (0, 3000)], dict(aeroway="runway", width="30", ref="01/19", surface=surface))])
            self.assertEqual(sorted(out), ["airfield-way-10"], surface)         # the surface and nothing else
        out = self.scene([self.runway([(0, 0), (0, 1200)], "01/19")])
        self.assertIn("airfield-way-10-aiming-point", out)                      # 1,200 m is the first paved length with them
        self.assertEqual(len(out["airfield-way-10-touchdown-zone"][1].geoms), 16)   # groups of 3 at 150 m and 1 at 450 m (300 m is the aiming point), both sides, both ends

    def test_without_a_usable_ref_no_designators_and_the_rest_is_unchanged(self):
        base = self.scene([self.runway([(0, 0), (0, 2000)], None)])
        for ref in ("01", "garbage", "09/27"):                                    # single, unreadable, 90 degrees off
            out = self.scene([self.runway([(0, 0), (0, 2000)], ref)])
            self.assertNotIn("airfield-way-10-designators", out, ref)
            self.assertEqual(out["airfield-way-10-markings"][1].wkb, base["airfield-way-10-markings"][1].wkb)
        self.assertNotIn("airfield-way-10-designators", base)
        # Existing paint begins 60 m from the end when no designator stands there.
        self.assertGreaterEqual(base["airfield-way-10-markings"][1].intersection(box(-1, 0, 1, 2000)).bounds[1], 59.99)

    def test_nothing_changes_without_markings_or_the_block(self):
        runways = [self.runway([(0, 0), (0, 2000)], "01/19")]
        off = self.scene(runways, config=dict(markings=False))
        self.assertEqual(set(off), {"airfield-way-10"})
        nodes = {"1": (0, 0), "2": (0, 2000)}
        ways = {"10": way(10, [1, 2], aeroway="runway", width="45", ref="01/19", surface="asphalt")}
        context = SimpleNamespace(config={})
        self.assertEqual(airfield_surfaces(context, (nodes, ways, {}), lambda x, y: (x, y), {"5": {"aeroway": "holding_position"}}), [])

    def test_output_is_deterministic(self):
        runways = [self.runway([(0, 0), (0, 2000)], "01/19"), self.runway([(300, 0), (2300, 400)], "09L/27R", wid=11)]
        first, second = self.scene(runways), self.scene(list(reversed(runways)))
        self.assertEqual(list(first), sorted(first, key=list(first).index))
        self.assertEqual(sorted(first), sorted(second))
        self.assertEqual({k: v[1].wkb for k, v in first.items()}, {k: v[1].wkb for k, v in second.items()})
        self.assertEqual({k: v[0] for k, v in first.items()}, {k: v[0] for k, v in second.items()})

    def test_paint_never_double_counts_and_stays_on_the_runway(self):
        out = self.scene([self.runway([(0, 0), (0, 2000)], "01L/19R"), (11, [(0, 1000), (400, 1000)], dict(aeroway="taxiway"))],
                         config=dict(displaced_thresholds_m={"10": [250, 0]}))
        runway = out["airfield-way-10"][1]
        names = [f for f in out if f.startswith("airfield-way-10-")]
        self.assertEqual(set(names), {f"airfield-way-10-{n}" for n in ("markings", "designators", "aiming-point", "touchdown-zone", "displaced-threshold")})
        for name in names:
            self.assertTrue(out[name][1].within(runway.buffer(.01)), name)
        # Resolved with the land-cover rules: asphalt and all the paint add up to the runway.
        rows = sorted((prio - 3, poly.area, fid, props, poly) for fid, props, poly, prio in self.rows)
        visible = {row[2]: vis for row, vis in disjoint_cover(rows, [])}
        total = sum(v.intersection(runway).area for k, v in visible.items() if k.startswith("airfield-way-10")) + \
            sum(visible[f].intersection(runway).area for f in ("airfield-taxiway-markings", "airfield-taxiway-turn-arcs") if f in visible)
        self.assertAlmostEqual(total, runway.area, delta=1)

    def displaced(self, **kwargs):
        runways = [self.runway([(0, 0), (0, 2000)], "01/19")]
        return self.scene(runways, **kwargs)

    def check_displaced(self, out):
        runway = out["airfield-way-10"][1]
        bars = out["airfield-way-10-markings"][1]
        self.assertEqual(bars.intersection(box(-20, 0, 20, 305)).area, 0)           # no threshold bars before the threshold
        self.assertGreater(bars.intersection(box(-20, 306, 20, 336)).area, 100)     # they begin 6 m past it
        marks = out["airfield-way-10-displaced-threshold"][1]
        self.assertTrue(marks.within(runway.buffer(.01)))
        self.assertAlmostEqual(marks.bounds[3], 300, delta=.01)                     # the transverse bar at the threshold
        self.assertEqual(len(marks.geoms), 6)                                       # a bar and five arrows (one piece each)
        arrows = [g for g in marks.geoms if g.bounds[2] - g.bounds[0] < 10]
        self.assertEqual(len(arrows), 5)
        for g in arrows:
            self.assertAlmostEqual(g.bounds[3] - g.bounds[1], 45, delta=.01)
        self.assertAlmostEqual(max(g.bounds[3] for g in arrows), 294, delta=.01)
        # An arrowhead points to the threshold: it is wider near its base than at its tip.
        top = arrows[-1] if arrows[-1].bounds[1] > arrows[0].bounds[1] else arrows[0]
        self.assertGreater(top.intersection(box(-9, top.bounds[3] - 15, 9, top.bounds[3] - 14)).area,
                           top.intersection(box(-9, top.bounds[3] - 1, 9, top.bounds[3])).area * 3)
        designators_ = out["airfield-way-10-designators"][1]
        self.assertGreaterEqual(designators_.intersection(box(-50, 0, 50, 1000)).bounds[1], 348 - .01)   # moved with the threshold
        self.assertGreaterEqual(out["airfield-way-10-aiming-point"][1].intersection(box(-50, 0, 50, 1000)).bounds[1], 600 - .01)
        self.assertEqual(bars.intersection(box(-1, 300, 1, 365)).area, 0)           # the centre line waits for the numerals

    def test_displaced_threshold_from_an_overlapping_way(self):
        out = self.displaced(extra_nodes={"90": (0, 0), "91": (0, 300)},
                             extra_ways={"20": way(20, [90, 91], aeroway="runway", runway="displaced_threshold", width="45")})
        self.assertNotIn("airfield-way-20", out)               # its pavement is the runway's own
        self.assertNotIn("airfield-way-20-markings", out)
        self.check_displaced(out)

    def test_displaced_threshold_from_the_configuration(self):
        self.check_displaced(self.displaced(config=dict(displaced_thresholds_m={"10": [300, 0]})))

    def test_displaced_stretch_that_continues_the_runway_keeps_the_threshold_at_the_way_end(self):
        out = self.displaced(extra_nodes={"90": (0, -300), "91": (0, 0)},
                             extra_ways={"20": way(20, [90, 91], aeroway="runway", runway="displaced_threshold", width="45")})
        self.assertIn("airfield-way-20", out)                   # pavement of its own
        self.assertNotIn("airfield-way-20-markings", out)
        marks = out["airfield-way-10-displaced-threshold"][1]
        self.assertGreaterEqual(marks.bounds[1], -300 - .01)
        self.assertLessEqual(marks.bounds[3], 0 + .01)
        self.assertGreater(out["airfield-way-10-markings"][1].intersection(box(-20, 6, 20, 36)).area, 100)
        self.assertGreaterEqual(out["airfield-way-10-designators"][1].bounds[1], 48 - .01)

    def holding(self, taxiway, node, **tags):
        nodes = {"90": node}
        ways = {"30": way(30, [91, 92], aeroway="taxiway")}
        nodes.update({"91": taxiway[0], "92": taxiway[1]})
        runway = self.runway([(0, 0), (0, 2000)], "01/19")
        return self.scene([runway], extra_nodes=nodes, extra_ways=ways,
                          holding={"90": dict(aeroway="holding_position", **tags)})

    def test_holding_position_bars_pattern_a(self):
        out = self.holding([(-300, 500), (-40, 500)], (-80, 500))
        bars = out["airfield-holding-positions"][1]
        taxiway = out["airfield-way-30"][1]
        self.assertTrue(bars.within(taxiway.buffer(.01)))
        self.assertEqual(out["airfield-holding-positions"][0]["cover"], "marking_yellow")
        self.assertTrue(out["airfield-holding-positions"][0]["materialStatus"].startswith("Derived"))
        solid = bars.intersection(box(-81.1, 450, -80.1, 550))                  # on the side away from the runway
        dashed = bars.intersection(box(-79.9, 450, -78.9, 550))                 # on the runway side
        self.assertAlmostEqual(solid.area, 2 * .3 * 18, delta=.05)
        self.assertEqual(len(solid.geoms), 2)
        self.assertGreater(len(dashed.geoms), 8)
        self.assertLess(dashed.area, solid.area * .7)
        # Seen from the other side of the runway the pattern turns round: solid lines now lie to the east.
        east = self.holding([(300, 500), (40, 500)], (80, 500))["airfield-holding-positions"][1]
        self.assertAlmostEqual(east.intersection(box(80.1, 450, 81.1, 550)).area, 2 * .3 * 18, delta=.05)

    def test_holding_position_needs_a_runway_a_taxiway_and_the_runway_type(self):
        self.assertNotIn("airfield-holding-positions", self.holding([(-300, 500), (-40, 500)], (-80, 500), **{"holding_position:type": "intermediate"}))
        self.assertNotIn("airfield-holding-positions", self.holding([(-300, 500), (-40, 500)], (-80, 540)))      # off the taxiway
        self.assertNotIn("airfield-holding-positions", self.holding([(-3000, 500), (-1900, 500)], (-2000, 500)))   # no runway near
        self.assertIn("airfield-holding-positions", self.holding([(-300, 500), (-40, 500)], (-80, 500), **{"holding_position:type": "runway"}))

    def test_holding_nodes_are_read_from_the_extract(self):
        import tempfile
        from pathlib import Path
        from harness.airfield import holding_positions
        xml = ("<osm version='0.6'><node id='1' lon='0' lat='0'><tag k='aeroway' v='holding_position'/>"
               "<tag k='ref' v='A1'/></node><node id='2' lon='0' lat='1'><tag k='aeroway' v='navigationaid'/></node></osm>")
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "map.osm"
            path.write_text(xml)
            context = SimpleNamespace(config={"osm_file": "map.osm"}, reference=lambda name: path)
            self.assertEqual(holding_positions(context), {"1": {"aeroway": "holding_position", "ref": "A1"}})


def bent(kinks, length=2500.0):
    """Vertices of a fictional way from (0, 0) heading north, turning by each angle (degrees, positive to the east) at the
    given distances from the start: [(distance, turn)]."""
    x = y = head = 0.0
    points, previous = [(0.0, 0.0)], 0.0
    for at, turn in sorted(kinks) + [(length, 0.0)]:
        x, y = x + (at - previous) * math.sin(math.radians(head)), y + (at - previous) * math.cos(math.radians(head))
        points.append((x, y))
        head, previous = head + turn, at
    return points


def lateral(line, point):
    """Signed distance of a point from the line, positive to the left of the way's direction."""
    s = line.project(point)
    a, b = line.interpolate(max(0.0, s - 2.0)), line.interpolate(min(line.length, s + 2.0))
    dx, dy = b.x - a.x, b.y - a.y
    return ((point.x - a.x) * -dy + (point.y - a.y) * dx) / math.hypot(dx, dy)


def parts(geometry):
    return list(getattr(geometry, "geoms", [geometry]))


class BentRunwayTest(SceneHelpers):
    """A way that bends slightly gets the same paint on both sides of its centre line (a parallel offset of a bent way can
    come back as a MultiLineString, which used to drop that side)."""

    WIDTH = 45
    # The caller's runway: a 0.5 degree kink 30 m from one end and another in the middle.
    GENTLE = [(30.0, 0.5), (1250.0, -0.5)]
    # Kinks that put a vertex next to the edge of the threshold bars (35.5 m from the end) and a two metre last segment.
    AT_THE_BARS = [(2500.0 - 35.5, -0.5)]
    JOGGED_ENDS = [(47.61, -0.05), (2498.01, 0.05)]
    CASES = {"gentle": GENTLE, "at the bars": AT_THE_BARS, "jogged ends": JOGGED_ENDS, "straight": []}

    def paint(self, kinks, **kwargs):
        points = bent(kinks)
        out = self.scene([self.runway(points, "01/19", **kwargs)])
        return LineString(points), {name.replace("airfield-way-10-", ""): poly for name, (_, poly) in out.items()}, out

    @staticmethod
    def chord(line, end):
        """(origin, unit direction) of the end frame: the end point and the heading over the first or last 50 m."""
        a, b = (line.interpolate(0.0), line.interpolate(50.0)) if end == 0 else (line.interpolate(line.length), line.interpolate(line.length - 50.0))
        norm = math.hypot(b.x - a.x, b.y - a.y)
        return a, ((b.x - a.x) / norm, (b.y - a.y) / norm)

    def bars(self, marks, line, end):
        """The threshold bars at one end of the way: 30 x 1.8 m rectangles within 45 m of the end point."""
        end_point = Point(line.coords[0 if end == 0 else -1])
        found = [g for g in parts(marks) if g.distance(end_point) < 45 and abs(g.minimum_rotated_rectangle.area - 54.0) < 1.5]
        self.assertTrue(all(abs(g.area - 54.0) < .5 for g in found))
        return found

    def test_both_ends_get_every_threshold_bar_and_each_side_mirrors_the_other(self):
        _, reference, _ = self.paint([])
        straight = [len(self.bars(reference["markings"], LineString(bent([])), end)) for end in (0, 1)]
        self.assertEqual(straight[0], straight[1])
        self.assertGreaterEqual(straight[0], 10)
        for name, kinks in self.CASES.items():
            line, marks, _ = self.paint(kinks)
            for end in (0, 1):
                found = self.bars(marks["markings"], line, end)
                self.assertEqual(len(found), straight[end], (name, end))
                origin, d = self.chord(line, end)
                frame = lambda g: -(g.centroid.x - origin.x) * d[1] + (g.centroid.y - origin.y) * d[0]   # lateral in the end frame
                sides = sorted(frame(g) for g in found)
                left, right = [v for v in sides if v > 0], [-v for v in reversed([v for v in sides if v < 0])]
                self.assertEqual(len(left), len(right), (name, end))
                self.assertEqual(len(left) + len(right), straight[end], (name, end))
                for a, b in zip(left, right):
                    self.assertAlmostEqual(a, b, delta=1e-6, msg=(name, end))
                for g in found:                                                   # and no more than the bend off the way's own centre line
                    self.assertAlmostEqual(abs(frame(g)), abs(lateral(line, g.centroid)), delta=.3, msg=(name, end))

    def test_threshold_bars_stand_on_the_chord_of_the_designation_heading(self):
        line, marks, _ = self.paint(self.GENTLE)
        for end in (0, 1):
            found = self.bars(marks["markings"], line, end)
            ends = (line.interpolate(0.0), line.interpolate(50.0)) if end == 0 else (line.interpolate(line.length), line.interpolate(line.length - 50.0))
            dx, dy = ends[1].x - ends[0].x, ends[1].y - ends[0].y
            norm = math.hypot(dx, dy)
            for g in found:
                rectangle = list(g.minimum_rotated_rectangle.exterior.coords)[:4]
                (x0, y0), (x1, y1) = rectangle[0], rectangle[1]
                edge = (x1 - x0, y1 - y0) if math.hypot(x1 - x0, y1 - y0) > 10 else (rectangle[2][0] - x1, rectangle[2][1] - y1)
                self.assertAlmostEqual(abs(edge[0] * dx + edge[1] * dy) / (math.hypot(*edge) * norm), 1.0, places=6)
                v = (g.centroid.x - ends[0].x) * dx / norm + (g.centroid.y - ends[0].y) * dy / norm
                self.assertAlmostEqual(v, 21.0, delta=.1)                      # 6 m in, 30 m long

    def test_side_stripes_cover_the_whole_length_on_both_sides(self):
        for name, kinks in self.CASES.items():
            line, marks, _ = self.paint(kinks)
            for side in (1, -1):
                covered, samples = 0, 0
                for k in range(0, 251):
                    s = min(line.length, k * 10.0 + (.5 if k in (0, 250) else 0))
                    a, b = line.interpolate(max(0, s - 2)), line.interpolate(min(line.length, s + 2))
                    d = (b.x - a.x, b.y - a.y)
                    n = math.hypot(*d)
                    p = line.interpolate(s)
                    spot = Point(p.x - side * d[1] / n * 21.5, p.y + side * d[0] / n * 21.5)
                    samples += 1
                    covered += marks["markings"].distance(spot) < .45
                self.assertEqual(covered, samples, (name, side))

    def test_a_stripe_that_comes_back_in_parts_is_drawn_not_dropped(self):
        from harness.airfield import _offset_stripe

        line = LineString(bent(self.JOGGED_ENDS))
        self.assertEqual(line.parallel_offset(21.5, "right").geom_type, "MultiLineString")      # the case that used to vanish
        for offset in (21.5, -21.5):
            drawn = _offset_stripe(line, offset, .9, 0, line.length)
            self.assertTrue(drawn)
            self.assertGreater(sum(g.area for g in drawn), .9 * (line.length - 3), offset)
            self.assertTrue(all(g.geom_type == "Polygon" and g.is_valid for g in drawn))

    def test_aiming_point_and_touchdown_zone_are_symmetric_and_follow_the_centre_line(self):
        _, reference, _ = self.paint([])
        straight_line = LineString(bent([]))
        for name in ("aiming-point", "touchdown-zone"):
            expected = [len(parts(reference[name])), sorted(round(lateral(straight_line, g.centroid), 1) for g in parts(reference[name]))]
            for case, kinks in self.CASES.items():
                line, marks, _ = self.paint(kinks)
                found = parts(marks[name])
                self.assertEqual(len(found), expected[0], (name, case))
                sides = [lateral(line, g.centroid) for g in found]
                self.assertEqual(sum(v > 0 for v in sides), sum(v < 0 for v in sides), (name, case))
                self.assertEqual(sorted(round(abs(v), 1) for v in sides), sorted(round(abs(v), 1) for v in expected[1]), (name, case))
                for g, v in zip(found, sides):                                # on the centre line, however far from the end
                    self.assertGreater(abs(v), 1.0)
                    self.assertAlmostEqual(g.minimum_rotated_rectangle.area, g.area, delta=.01)

    def test_a_straight_runway_is_painted_as_before(self):
        # Rectangles in the end frame are the old parallel offsets of the stretch of centre line, on a straight way.
        from shapely.ops import substring

        from harness.airfield import _threshold

        line = LineString([(0, 0), (0, 2500)])
        for at_start, shift in ((True, 0.0), (False, 0.0), (True, 300.0), (False, 120.0)):
            first, last = 6.0 + shift, 36.0 + shift
            centre = substring(line, *((first, last) if at_start else (2500 - last, 2500 - first)))
            old = []
            for k in range(8):
                for sign in (1, -1):
                    off = sign * (3.0 + 3.6 * k + .9)
                    if off * sign <= 45 / 2 - 3:
                        old.append(centre.parallel_offset(abs(off), "left" if sign > 0 else "right").buffer(.9, cap_style="flat"))
            self.assertLess(sym_diff(union_all(old), union_all(_threshold(line, 45, at_start, shift))), 1e-6, (at_start, shift))

    def test_the_edge_lights_run_the_whole_length_on_both_sides(self):
        from harness.airfield_lights import Runway, airfield_lights

        for name, kinks in self.CASES.items():
            line = LineString(bent(kinks))
            lights, _ = airfield_lights([Runway("10", line, 45, {"lit": "yes", "surface": "asphalt"})], [], [], {}, (-5000, -5000, 5000, 7000))
            edge = {side: sorted((l for l in lights if l["id"].startswith(f"rwe-r10-{side}")), key=lambda l: line.project(Point(l["x"], l["y"])))
                    for side in ("l", "r")}
            self.assertEqual(len(edge["l"]), len(edge["r"]), name)
            self.assertEqual(len(edge["l"]), 2500 // 60, name)
            for side, sign in (("l", 1), ("r", -1)):
                along = [line.project(Point(l["x"], l["y"])) for l in edge[side]]
                self.assertLess(along[0], 60.0, name)                              # from the first 60 m (the pattern is centred) ...
                self.assertGreater(along[-1], 2500 - 60.0, name)                  # ... to the last
                self.assertLess(max(b - a for a, b in zip(along, along[1:])), 61.0, name)
                for l in edge[side]:
                    self.assertAlmostEqual(lateral(line, Point(l["x"], l["y"])), sign * 23.5, delta=.15, msg=name)


class JunctionTest(SceneHelpers):
    """Fillets and turn arcs at taxiway junctions, on fictional geometry (taxiway width 18 m, fillet 13.5 m, turn 22.5 m)."""

    FILLET_AREA = 13.5 ** 2 * (1 - math.pi / 4)
    ARC_AREA = 22.5 * math.pi / 2 * YELLOW_LINE_M

    def taxiway(self, wid, points, **tags):
        return (wid, points, dict(aeroway="taxiway", **tags))

    def pavement(self):
        return union_all([poly for fid, (props, poly) in self.out.items() if props["cover"] in ("asphalt", "concrete")
                          and not fid.startswith("airfield-fillets")] or [box(0, 0, 0, 0)])

    def build(self, runways, **kwargs):
        self.out = self.scene(runways, **kwargs)
        return self.out

    def fillet_area(self):
        return self.out["airfield-fillets"][1].area if "airfield-fillets" in self.out else 0.0

    def arcs(self):
        return self.out["airfield-taxiway-turn-arcs"][1] if "airfield-taxiway-turn-arcs" in self.out else box(0, 0, 0, 0)

    def test_t_junction_rounds_both_inner_corners_and_adds_two_turn_arcs(self):
        out = self.build([self.taxiway(1, [(-300, 0), (300, 0)]), self.taxiway(2, [(0, 0), (0, 300)])])
        fillets = out["airfield-fillets"]
        self.assertAlmostEqual(fillets[1].area, 2 * self.FILLET_AREA, delta=1.0)
        self.assertEqual(len(fillets[1].geoms), 2)
        self.assertEqual(fillets[1].intersection(self.pavement()).area, 0)        # only grass is added
        self.assertEqual(fillets[0]["materialStatus"], "Estimated")
        self.assertIn("0.75", fillets[0]["fillet"])
        # Each inner corner sits at (+-9, 9); the arc touches both edges 13.5 m from it.
        self.assertTrue(fillets[1].intersects(Point(9.5, 9.5)) and fillets[1].intersects(Point(-9.5, 9.5)))
        self.assertFalse(fillets[1].intersects(Point(30, 9.5)))
        arcs = self.arcs()
        self.assertAlmostEqual(arcs.area, 2 * self.ARC_AREA, delta=6)                # two quarter turns; the flat ends overlap at the tangent point
        self.assertAlmostEqual(arcs.bounds[0], -22.5, delta=.05)              # tangent to the line 22.5 m from the junction
        self.assertAlmostEqual(arcs.bounds[3], 22.5, delta=.05)
        self.assertEqual(out["airfield-taxiway-turn-arcs"][0]["cover"], "marking_yellow")
        self.assertTrue(out["airfield-taxiway-turn-arcs"][0]["materialStatus"].startswith("Derived"))
        straight = out["airfield-taxiway-markings"][1]
        self.assertTrue(straight.contains(Point(0, 100)) and straight.contains(Point(100, 0)))   # the straight lines stay

    def test_l_junction_and_crossing(self):
        self.build([self.taxiway(1, [(0, 0), (300, 0)]), self.taxiway(2, [(0, 0), (0, 300)])])
        self.assertAlmostEqual(self.fillet_area(), self.FILLET_AREA, delta=.5)       # one inner corner; the outer stays square
        self.assertAlmostEqual(self.arcs().area, self.ARC_AREA, delta=1)
        self.build([self.taxiway(1, [(-300, 0), (300, 0)]), self.taxiway(2, [(0, -300), (0, 300)])])
        self.assertAlmostEqual(self.fillet_area(), 4 * self.FILLET_AREA, delta=1.5)
        self.assertAlmostEqual(self.arcs().area, 4 * self.ARC_AREA, delta=20)

    def arc_covered(self, centre, radius, start, end, white):
        """Whether the arc drawn independently here is painted, except where white paint lies over it."""
        points = [(centre[0] + radius * math.cos(math.radians(a)), centre[1] + radius * math.sin(math.radians(a)))
                  for a in [start + (end - start) * i / 60 for i in range(61)]]
        expected = LineString(points).buffer(YELLOW_LINE_M / 2, cap_style="flat")
        return expected.difference(self.arcs().union(white).buffer(.05)).area, expected

    def white(self):
        return union_all([poly for fid, (props, poly) in self.out.items() if props["cover"] == "marking"])

    def test_oblique_exit_from_a_runway_gets_fillets_and_a_gentle_lead_off_arc_tangent_to_the_runway(self):
        runway = self.runway([(0, 0), (0, 2000)], None, wid=10)
        exit_ = self.taxiway(11, [(0, 1000), (212, 1212)])
        out = self.build([runway, exit_])
        fillets, rw = out["airfield-fillets"][1], out["airfield-way-10"][1]
        self.assertEqual(fillets.intersection(rw).area, 0)                            # the runway polygon is untouched
        self.assertGreater(fillets.area, self.FILLET_AREA)
        # One arc, the 45 degree turn off to the south at the high-speed exit radius of 275 m, tangent to the centre
        # line (x = 0) 275 x tan(22.5 deg) = 114 m before the junction. The 135 degree turn back is not drawn.
        missing, expected = self.arc_covered((275, 1000 - 275 * math.tan(math.radians(22.5))), 275, 135, 180, self.white())
        self.assertLess(missing, 2.0)
        self.assertLess(self.arcs().difference(expected.buffer(.1)).area, 2.0)       # nothing else
        # The straight taxiway line stops at the runway edge; the arc carries the paint onto the runway.
        self.assertLess(out["airfield-taxiway-markings"][1].intersection(rw).area, 1.0)
        self.assertGreater(self.arcs().intersection(rw).area, 50)
        self.assertTrue(self.arcs().within(union_all([self.pavement(), fillets]).buffer(.1)))      # painted on pavement the exit is given

    def test_right_angle_exit_gets_lead_on_and_lead_off_arcs_in_both_directions(self):
        self.build([self.runway([(0, 0), (0, 2000)], None, wid=10), self.taxiway(11, [(300, 1000), (0, 1000)])])
        for centre, start, end in (((22.5, 977.5), 90, 180), ((22.5, 1022.5), 180, 270)):   # tangent to the runway centre line
            missing, expected = self.arc_covered(centre, 22.5, start, end, self.white())
            self.assertLess(missing, 2.0)
            self.assertGreater(self.arcs().intersection(expected.buffer(.1)).area, 10)

    def test_lead_off_arcs_keep_off_the_white_markings(self):
        runway = self.runway([(0, 0), (0, 2000)], "01/19", wid=10)
        out = self.build([runway, self.taxiway(11, [(300, 100), (0, 100)])])            # ends on the centre line, in the numerals
        white = union_all([poly for fid, (props, poly) in out.items() if props["cover"] == "marking"])
        self.assertEqual(self.arcs().intersection(white).area, 0)
        self.assertEqual(out["airfield-taxiway-markings"][1].intersection(white).area, 0)

    def test_parallel_taxiways_are_not_bridged(self):
        out = self.build([self.taxiway(1, [(-300, 0), (300, 0)]), self.taxiway(2, [(-300, 40), (300, 40)])])
        self.assertNotIn("airfield-fillets", out)
        self.assertNotIn("airfield-taxiway-turn-arcs", out)
        out = self.build([self.taxiway(1, [(-300, 0), (300, 0)]), self.taxiway(2, [(-300, 40), (300, 40)]),
                          self.taxiway(3, [(0, 0), (0, 40)])])                         # a connector between them
        self.assertEqual(out["airfield-fillets"][1].intersection(box(30, -20, 300, 60)).area, 0)   # nothing away from it
        self.assertLess(self.fillet_area(), 4 * 2 * self.FILLET_AREA)

    def test_mapped_arcs_add_no_duplicate_arcs_and_the_pocket_between_them_is_filled(self):
        def quarter(wid, sign):
            points = [(sign * 60 * (1 - math.cos(math.radians(a))), 60 - 60 * math.sin(math.radians(a))) for a in range(0, 91, 10)]
            return self.taxiway(wid, [(round(x, 3), round(y, 3)) for x, y in points])
        # The connector comes south to (0, 60); two mapped arcs bend east and west into the taxiway along y = 0.
        out = self.build([self.taxiway(1, [(-300, 0), (300, 0)]), self.taxiway(2, [(0, 300), (0, 60)]), quarter(3, 1), quarter(4, -1)])
        self.assertNotIn("airfield-taxiway-turn-arcs", out)                           # the map already curves there
        holes = [Polygon(r) for g in getattr(self.pavement(), "geoms", [self.pavement()]) for r in g.interiors]
        self.assertTrue(holes and max(h.area for h in holes) < 1000)
        fillets = out["airfield-fillets"][1]
        for hole in holes:
            self.assertTrue(fillets.buffer(.01).contains(hole.buffer(-.05)))
        self.assertEqual(fillets.intersection(self.pavement()).area, 0)

    def test_a_large_pocket_stays_grass(self):
        # A square ring of taxiways 200 m on a side meeting at its corners: the 180 x 180 m island is not a pocket.
        ring = [self.taxiway(1, [(0, 0), (200, 0)]), self.taxiway(2, [(200, 0), (200, 200)]),
                self.taxiway(3, [(200, 200), (0, 200)]), self.taxiway(4, [(0, 200), (0, 0)])]
        out = self.build(ring)
        self.assertFalse(out["airfield-fillets"][1].intersects(Point(100, 100)))     # only the four inner corners
        out = self.build(ring, config=dict(pocket_max_m2=1e6))
        self.assertTrue(out["airfield-fillets"][1].contains(Point(100, 100)))

    def test_switches_and_radii(self):
        lines = [self.taxiway(1, [(-300, 0), (300, 0)]), self.taxiway(2, [(0, 0), (0, 300)])]
        self.build(lines, config=dict(markings=False))
        self.assertAlmostEqual(self.fillet_area(), 2 * self.FILLET_AREA, delta=1.0)    # fillets do not need markings
        self.assertNotIn("airfield-taxiway-turn-arcs", self.out)
        self.build(lines, config=dict(fillets=False))
        self.assertNotIn("airfield-fillets", self.out)
        self.assertIn("airfield-taxiway-turn-arcs", self.out)                             # arcs are paint, not a fillet
        self.build(lines, config=dict(fillet_radius_m=20, turn_radius_m=30))
        self.assertAlmostEqual(self.fillet_area(), 2 * 20 ** 2 * (1 - math.pi / 4), delta=1.5)
        self.assertAlmostEqual(self.arcs().bounds[3], 30, delta=.05)
        self.build(lines, config=dict(fillet_radius_m=0))
        self.assertNotIn("airfield-fillets", self.out)

    def test_short_branches_shrink_the_curves(self):
        self.build([self.taxiway(1, [(-300, 0), (300, 0)]), self.taxiway(2, [(0, 0), (0, 20)])])   # 20 m stub
        self.assertLess(self.arcs().bounds[3], 12)                                            # at most half the stub
        self.assertLess(self.fillet_area(), 2 * self.FILLET_AREA)

    def test_fillets_and_arcs_never_double_count_and_are_deterministic(self):
        runway = self.runway([(0, 0), (0, 2000)], "01/19", wid=10)
        layout = [runway, self.taxiway(11, [(0, 1000), (212, 1212)]), self.taxiway(12, [(300, 100), (300, 800)]),
                  self.taxiway(13, [(300, 400), (0, 400)]), self.taxiway(14, [(0, 400), (-300, 400)])]
        out = self.build(layout)
        rows = sorted((prio - 3, poly.area, fid, props, poly) for fid, props, poly, prio in self.rows)
        visible = {row[2]: vis for row, vis in disjoint_cover(rows, [])}
        self.assertAlmostEqual(sum(v.area for v in visible.values()), union_all([r[4] for r in rows]).area, delta=1)
        self.assertEqual(visible["airfield-fillets"].intersection(out["airfield-way-10"][1]).area, 0)
        first = {k: v[1].wkb for k, v in out.items()}
        second = {k: v[1].wkb for k, v in self.build(list(reversed(layout))).items()}
        self.assertEqual(first, second)
        priorities = {fid: prio for fid, _, _, prio in self.rows}
        self.assertGreater(priorities["airfield-fillets"], priorities["airfield-way-10"])
        self.assertGreater(priorities["airfield-fillets"], priorities["airfield-way-11"])

    def test_nothing_changes_without_taxiway_junctions(self):
        out = self.build([self.runway([(0, 0), (0, 2000)], "01/19", wid=10)])
        self.assertFalse([f for f in out if "fillet" in f or "turn-arcs" in f])

    def test_an_arc_is_one_clean_polygon_as_wide_as_the_straight_line(self):
        # The L junction has one arc. At 1.6 px/m a 0.6 m line swung between 30 and 80 percent of a texel along a curve
        # (dotted); 1.25 m, two texels, does not. The straight line shares the width.
        self.build([self.taxiway(1, [(0, 0), (300, 0)]), self.taxiway(2, [(0, 0), (0, 300)])])
        arc = self.arcs()
        self.assertEqual(arc.geom_type, "Polygon")
        self.assertTrue(arc.is_valid and not arc.interiors)
        centreline = LineString([(22.5 - 22.5 * math.cos(math.radians(a)), 22.5 - 22.5 * math.sin(math.radians(a))) for a in range(0, 91, 3)])
        core = arc.buffer(-(YELLOW_LINE_M / 2 - .06))
        for s in range(1, int(centreline.length) - 1):
            self.assertTrue(core.contains(centreline.interpolate(s)), s)        # the full width all along the curve
        straight = self.out["airfield-taxiway-markings"][1]
        self.assertAlmostEqual(straight.intersection(box(100, -5, 110, 5)).area, 10 * YELLOW_LINE_M, delta=.01)
        self.assertGreaterEqual(YELLOW_LINE_M, 2 * .625)

    def test_the_straight_line_stops_where_the_exit_arc_takes_over(self):
        out = self.build([self.runway([(0, 0), (0, 2000)], None, wid=10), self.taxiway(11, [(0, 1000), (212, 1212)])])
        straight, arcs = out["airfield-taxiway-markings"][1], self.arcs()
        tangent = 275 * math.tan(math.radians(22.5))
        along = lambda s: Point(1000 * 0 + s / math.sqrt(2), 1000 + s / math.sqrt(2))
        for s in (10, 40, 80, tangent - 3):
            self.assertFalse(straight.buffer(-.01).contains(along(s)) or straight.contains(along(s)), s)    # replaced by the arc
        self.assertTrue(straight.contains(along(tangent + 3)) and straight.contains(along(tangent + 60)))
        self.assertLess(straight.intersection(arcs).area, 3.0)                       # no doubled stretch beyond the tangent point

    def test_same_cover_airfield_parcels_leave_no_gaps_between_them(self):
        runway = self.runway([(0, 0), (0, 2000)], "01/19", wid=10)
        layout = [runway, self.taxiway(11, [(0, 1000), (212, 1212)]), self.taxiway(12, [(300, 100), (300, 800)]),
                  self.taxiway(13, [(300, 400), (0, 400)]), self.taxiway(14, [(0, 400), (-300, 400)])]
        self.build(layout)
        rows = sorted((prio - 3, poly.area, fid, props, poly) for fid, props, poly, prio in self.rows)
        visible = [vis for _, vis in disjoint_cover(rows, [])]
        merged, original = union_all(visible), union_all([r[4] for r in rows])
        self.assertLess(original.difference(merged).area, .05)                          # the resolver leaves no hairline
        self.assertLess(len(getattr(merged, "geoms", [merged])), 3)
        # The faint seam the game showed along the end caps came from antialiasing the parcels' shared edges
        # (game/src/land-cover.js AIRFIELD_BLEED_PX), not from a gap: the parcels are disjoint and cover the union.
        self.assertAlmostEqual(sum(v.area for v in visible), merged.area, delta=.05)

    def test_line_widths_are_fixed_unless_the_area_declares_a_raster(self):
        ident = lambda x, y: (x, y)
        for context in (SimpleNamespace(bbox=(0, 0, 3000, 800)), SimpleNamespace(bbox=(0, 0, 900, 700)), SimpleNamespace()):
            self.assertEqual(yellow_line_width(context, ident, {}), YELLOW_LINE_M)      # the area's size does not matter
            self.assertEqual(white_line_width(context, ident, {}), .9)
        context = SimpleNamespace()
        self.assertAlmostEqual(yellow_line_width(context, ident, {"raster_px_per_m": 0.5}), 4.0)       # opt-in: two texels
        self.assertAlmostEqual(white_line_width(context, ident, {"raster_px_per_m": 0.5}), .9 / .625 * 2)
        self.assertEqual(yellow_line_width(context, ident, {"raster_px_per_m": 1.6}), YELLOW_LINE_M)
        for bad in (0, -1, "1.6", True):
            with self.assertRaises(ValueError):
                yellow_line_width(context, ident, {"raster_px_per_m": bad})

    def test_a_wide_area_draws_the_same_paint_as_a_small_one(self):
        runway = self.runway([(0, 0), (0, 2000)], "01/19", wid=10)
        small = self.scene([runway], config={})
        context = SimpleNamespace(config=dict(airfield={"markings": True}), bbox=(0, 0, 3000, 800))
        nodes = {"a": (0, 0), "b": (0, 2000)}
        rows = airfield_surfaces(context, (nodes, {"10": way(10, ["a", "b"], aeroway="runway", width=str(self.WIDTH), surface="asphalt", ref="01/19")}, {}), lambda x, y: (x, y))
        for fid, _, poly, _ in rows:
            self.assertEqual(poly.wkb, small[fid][1].wkb, fid)

class FilletCoverTest(SceneHelpers):
    """A fillet is the pavement it joins: its cover follows the neighbouring parcels, never fills a mapped island, and
    a turn arc is not drawn where a third way already follows the curve (fictional geometry, taxiway width 18 m)."""

    def surfaces(self, ways, extra_nodes, relations=None, config=None):
        nodes, mapped = dict(extra_nodes), {}
        for wid, points, tags in ways:
            refs = []
            for point in points:
                nodes[f"n{len(nodes)}"] = point
                refs.append(f"n{len(nodes) - 1}")
            mapped[str(wid)] = way(wid, refs, **tags)
        context = SimpleNamespace(config=dict(airfield={"markings": True, "taxiway_width_m": 18, **(config or {})}))
        rows = airfield_surfaces(context, (nodes, mapped, relations or {}), lambda x, y: (x, y))
        return {fid: (props, poly) for fid, props, poly, _ in rows}

    def taxiway(self, wid, points, **tags):
        return (wid, points, dict(aeroway="taxiway", **tags))

    def fillet_covers(self, out):
        return {props["cover"]: poly for fid, (props, poly) in out.items() if fid.startswith("airfield-fillets")}

    def test_a_fillet_beside_an_apron_edge_is_the_aprons_concrete(self):
        # An asphalt connector runs from the main taxiway (y = -40) 30 m into a concrete apron whose edge is y = -22: the
        # corner fillets (y from -31 to -17.5) are cut by that edge.
        apron = (9, [(-300, -22), (300, -22), (300, 300), (-300, 300), (-300, -22)], dict(aeroway="apron", surface="concrete"))
        out = self.surfaces([self.taxiway(1, [(-300, -40), (300, -40)], surface="asphalt"),
                             self.taxiway(2, [(0, -40), (0, -10)], surface="asphalt"), apron], {})
        covers = self.fillet_covers(out)
        self.assertIn("concrete", covers)
        self.assertNotIn("asphalt", covers)                          # no dark patch beside the apron
        self.assertTrue(covers["concrete"].intersects(Point(12, -28)))
        self.assertEqual(covers["concrete"].intersection(out["airfield-way-9"][1]).area, 0)      # never over the apron itself

    def test_branches_of_different_surface_give_the_fillet_the_larger_neighbours_cover(self):
        def covers(main, branch):
            return set(self.fillet_covers(self.surfaces([self.taxiway(1, [(-300, 0), (300, 0)], surface=main),
                                                         self.taxiway(2, [(0, 0), (0, 300)], surface=branch)], {})))
        self.assertEqual(covers("concrete", "asphalt"), {"concrete"})    # the 600 m taxiway outweighs the 300 m branch
        self.assertEqual(covers("asphalt", "concrete"), {"asphalt"})
        self.assertEqual(covers("asphalt", "asphalt"), {"asphalt"})

    def test_an_island_the_map_leaves_unpaved_is_not_a_pocket(self):
        nodes = {"a": (-300, 100), "b": (300, 100), "c": (300, 400), "d": (-300, 400), "e": (30, 215), "f": (60, 215),
                 "g": (60, 245), "h": (30, 245)}
        ways = {"1": way(1, ["a", "b", "c", "d", "a"]), "2": way(2, ["e", "f", "g", "h", "e"])}
        relation = ET.Element("relation", id="5")
        ET.SubElement(relation, "member", type="way", ref="1", role="outer")
        ET.SubElement(relation, "member", type="way", ref="2", role="inner")
        for k, v in dict(type="multipolygon", aeroway="apron").items():
            ET.SubElement(relation, "tag", k=k, v=v)
        mapped = {"10": way(10, ["t1", "t2"], aeroway="taxiway"), "11": way(11, ["t3", "t2"], aeroway="taxiway")}
        nodes.update({"t1": (-300, 200), "t2": (0, 200), "t3": (0, -100)})
        mapped["10"] = way(10, ["t1", "t2", "t4"], aeroway="taxiway")
        nodes["t4"] = (300, 200)
        context = SimpleNamespace(config=dict(airfield={"markings": True, "taxiway_width_m": 18}))
        rows = airfield_surfaces(context, (nodes, {**ways, **mapped}, {"5": relation}), lambda x, y: (x, y))
        out = {fid: (props, poly) for fid, props, poly, _ in rows}
        apron = out["airfield-relation-5"][1]
        self.assertTrue(any(part.interiors for part in getattr(apron, "geoms", [apron])))     # the island is a mapped inner ring
        for fid, (_, poly) in out.items():
            if fid.startswith("airfield-fillets"):
                self.assertFalse(poly.intersects(Point(45, 230)), fid)          # the island stays grass

    def test_no_turn_arc_where_a_third_way_follows_the_curve(self):
        arc = [(22.5 - 22.5 * math.cos(math.radians(a)), 22.5 - 22.5 * math.sin(math.radians(a)))
               for a in range(0, 91, 5)]
        straight = [self.taxiway(1, [(0, 0), (300, 0)]), self.taxiway(2, [(0, 0), (0, 300)])]
        self.assertIn("airfield-taxiway-turn-arcs", self.surfaces(straight, {}))
        mapped = self.surfaces(straight + [self.taxiway(3, [(round(x, 3), round(y, 3)) for x, y in reversed(arc)])], {})
        self.assertNotIn("airfield-taxiway-turn-arcs", mapped)


class ReviewFixesTest(SceneHelpers):
    """Regression tests for the defects found in review: each fails on the code it was written against."""

    def runway_at(self, wid, x, length=2000, ref="01/19", **tags):
        return (wid, [(x, 0), (x, length)], dict(aeroway="runway", width=str(self.WIDTH), surface="asphalt",
                                                 **({"ref": ref} if ref else {}), **tags))

    def test_every_runway_gets_the_same_paint_whatever_its_order_or_id(self):
        for ids in ((10, 20), ("9", "10"), (9, 10)):
            out = self.scene([self.runway_at(ids[0], 0), self.runway_at(ids[1], 1000)])
            for suffix in ("markings", "designators", "aiming-point", "touchdown-zone"):
                a, b = out[f"airfield-way-{ids[0]}-{suffix}"][1], out[f"airfield-way-{ids[1]}-{suffix}"][1]
                self.assertAlmostEqual(a.area, b.area, places=3, msg=(ids, suffix))
            stripe = out[f"airfield-way-{ids[1]}-markings"][1].intersection(box(1000 + self.WIDTH / 2 - 3, 900, 1000 + self.WIDTH / 2, 1000))
            self.assertAlmostEqual(stripe.area / 100, .9, delta=.01)             # 0.9 m side stripes on the second runway too

    def test_unconnected_taxiway_ends_that_nearly_coincide_do_not_break_junctions(self):
        out = self.scene([(1, [(0, 0), (100, 0)], dict(aeroway="taxiway")), (2, [(100, 1), (100, 100)], dict(aeroway="taxiway"))])
        self.assertIn("airfield-way-1", out)
        out = self.scene([(1, [(0, 0), (100, 0)], dict(aeroway="taxiway")), (2, [(100, 1), (100, 100)], dict(aeroway="taxiway")),
                          (3, [(100.5, 0), (200, 0)], dict(aeroway="taxiway"))])
        self.assertIn("airfield-way-3", out)

    def test_very_short_runways_and_degenerate_ways_are_surface_only_or_marked_without_errors(self):
        for points in ([(0, 0), (0, 0)], [(0, 0), (0, .04)], [(0, 0), (0, .5)], [(0, 0), (0, 5)], [(0, 0), (0, 30)], [(0, 0), (0, 71)]):
            out = self.scene([(10, points, dict(aeroway="runway", width="30", ref="01/19", surface="asphalt")),
                              (11, [(40, 0), (40, 0)], dict(aeroway="taxiway"))], holding={})
            for fid, (props, poly) in out.items():
                self.assertTrue(poly.is_valid and not poly.is_empty, (points, fid))
            self.assertNotIn("airfield-way-10-designators", out, points)
            self.assertNotIn("airfield-way-10-aiming-point", out, points)
        out = self.scene([(10, [(0, 0), (0, 71)], dict(aeroway="runway", width="30", surface="asphalt"))])
        self.assertLess(out["airfield-way-10-markings"][1].area, 200)            # side stripes only: bars would overlap under 72 m
        out = self.scene([(10, [(0, 0), (0, 80)], dict(aeroway="runway", width="30", surface="asphalt"))])
        self.assertGreater(out["airfield-way-10-markings"][1].area, 600)        # two sets of bars once they fit

    def test_displaced_threshold_config_errors_name_the_key_and_the_way(self):
        runway = self.runway([(0, 0), (0, 2000)], "01/19")
        for bad in (None, "300", [300, None], [300], 300, ["a", 1], [True, 0], [-5, 0], [float("nan"), 0], [300, 0, 1]):
            with self.assertRaises(ValueError) as caught:
                self.scene([runway], config={"displaced_thresholds_m": {"10": bad}})
            self.assertIn("displaced_thresholds_m", str(caught.exception), bad)
            self.assertIn("way 10", str(caught.exception), bad)
        with self.assertRaises(ValueError):
            self.scene([runway], config={"displaced_thresholds_m": [300, 0]})
        out = self.scene([runway], config={"displaced_thresholds_m": {"10": [300, 0], "99": [5, 5]}})
        self.assertIn("airfield-way-10-displaced-threshold", out)

    def test_an_oblique_taxiway_leaves_no_straight_yellow_on_the_runway(self):
        # 20 degrees to the runway, ending on its centre line.
        out = self.scene([self.runway([(0, 0), (0, 2000)], "01/19"), (11, [(-150, 588), (0, 1000)], dict(aeroway="taxiway"))])
        runway = out["airfield-way-10"][1]
        self.assertGreater(out["airfield-taxiway-markings"][1].area, 100)
        self.assertLess(out["airfield-taxiway-markings"][1].intersection(runway).area, .5)

    def test_designators_need_room_between_the_thresholds(self):
        for length, drawn in ((50, False), (90, False), (120, False), (130, True), (300, True)):
            out = self.scene([(10, [(0, 0), (0, length)], dict(aeroway="runway", width="30", ref="01/19", surface="asphalt"))])
            self.assertEqual("airfield-way-10-designators" in out, drawn, length)
            if drawn:
                runway, marks = out["airfield-way-10"][1], out["airfield-way-10-designators"][1]
                self.assertTrue(marks.within(runway.buffer(.01)), length)           # never past the end
                self.assertGreater(marks.bounds[1], 48 - .01)                        # beyond the threshold bars
                self.assertLess(marks.bounds[3], length - 48 + .01)

    def test_a_runway_drawn_as_an_area_is_surface_only(self):
        ring = [(0, 0), (30, 0), (30, 2000), (0, 2000), (0, 0)]
        out = self.scene([(10, ring, dict(aeroway="runway", width="30", ref="01/19", surface="asphalt"))])
        self.assertEqual(sorted(out), ["airfield-way-10"])
        self.assertAlmostEqual(out["airfield-way-10"][1].area, 30 * 2000, delta=1)           # the area itself, not a band along its ring

    def test_a_tiny_jog_at_the_runway_end_does_not_turn_the_designation(self):
        clean = self.scene([self.runway([(0, 0), (0, 2000)], "01/19")])["airfield-way-10-designators"][1]
        jog = self.scene([self.runway([(0, 0), (.1, 0), (.1, 2000)], "01/19")])["airfield-way-10-designators"][1]
        self.assertAlmostEqual(jog.bounds[0], clean.bounds[0] + .1, delta=.3)
        self.assertAlmostEqual(jog.bounds[3], clean.bounds[3], delta=.3)
        self.assertAlmostEqual(jog.area, clean.area, delta=1)

    def test_seeded_lattice_scenes_never_raise_and_stay_valid(self):
        rng = random.Random(20260101)
        for scene in range(36):
            ways, step = [], 40
            point = lambda: (rng.randint(0, 9) * step, rng.randint(0, 9) * step)
            for wid in range(1, rng.randint(3, 8)):
                kind = rng.choice(["runway", "taxiway", "taxiway", "apron"])
                points = [point() for _ in range(rng.randint(2, 4))]
                if kind == "apron":
                    points = [point() for _ in range(3)]
                    points.append(points[0])
                tags = dict(aeroway=kind)
                if rng.random() < .6:
                    tags["surface"] = rng.choice(["asphalt", "concrete", "grass", "dirt", "paved"])
                if rng.random() < .5:
                    tags["width"] = str(rng.choice([10, 18, 30, 45]))
                if kind == "runway" and rng.random() < .7:
                    tags["ref"] = rng.choice(["01/19", "09/27", "04L/22R", "x"])
                    if rng.random() < .2:
                        tags["runway"] = "displaced_threshold"
                ways.append((wid, points, tags))
            out = self.scene(ways, config=rng.choice([{}, {"fillets": False}, {"fillet_radius_m": 10}, {"markings": False}]))
            self.assertTrue(out, scene)
            for fid, (props, poly) in out.items():
                self.assertTrue(poly.is_valid and not poly.is_empty, (scene, fid))
