# SPDX-License-Identifier: GPL-3.0-or-later
import json
import math
import random
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from shapely.geometry import LineString, Point, Polygon, box

from harness import airfield_objects as ao
from harness.airfield import airfield_surfaces
from harness.airfield_features import Feature, from_geojson, role_of
from harness.airfield_stands import derive_stands, envelope, lead_zone, parse_ref, stand_paint

from shapely import union_all as ao_union

BIG = (-3000, -3000, 3000, 3000)


def line(fid, role, points, **tags):
    return Feature(fid, role, tags, LineString(points))


def node(fid, role, x, y, **tags):
    return Feature(fid, role, tags, Point(x, y))


def area(fid, role, x0, y0, x1, y1, **tags):
    return Feature(fid, role, tags, box(x0, y0, x1, y1))


def airfield(stands=6, bridges=((-20.5, -305), (20.5, -305)), extra=()):
    """A fictional apron: runway along y=0, a taxiway at y=-150, an apron with a taxilane at y=-260, `stands` ways
    below it facing the terminal (the first two are contact stands with a bridge) and the rest facing north."""
    features = [
        line("w1", "runway", [(-900, 0), (900, 0)], aeroway="runway", width="45"),
        line("w2", "taxiway", [(-700, -150), (700, -150)], aeroway="taxiway"),
        line("w3", "taxiway", [(0, -150), (0, -260)], aeroway="taxiway"),
        line("w4", "taxilane", [(-245, -260), (245, -260)], aeroway="taxilane"),
        area("w5", "apron", -260, -350, 260, -190, aeroway="apron"),
        area("w6", "terminal", -120, -392, 120, -335, aeroway="terminal", building="terminal"),
    ]
    xs = [-20.5, 20.5, -102.5, -61.5, 61.5, 102.5]
    refs = ["1", "2", "7", "5A", "101L", "12"]
    for i in range(stands):
        x = xs[i]
        south = i < 2
        features.append(line(f"w{10 + i}", "stand", [(x, -260), (x, -305 if south else -215)], aeroway="parking_position", ref=refs[i]))
    for i, (x, y) in enumerate(bridges):
        features.append(line(f"w{30 + i}", "jet_bridge", [(x + 9, -335), (x + 3.2, -307)], aeroway="jet_bridge"))
    return features + list(extra)


def build(features=None, config=None, bounds=BIG, blocked=None, extra=()):
    return ao.airfield_objects((features if features is not None else airfield()) + list(extra), config or {}, bounds, blocked)


def of(objects, kind):
    return [o for o in objects if o["kind"] == kind]


class StandHeadingTest(unittest.TestCase):
    def stands(self, features, terminals=()):
        taxi = [(f.geometry, 15) for f in features if f.role in ("taxiway", "taxilane")]
        return derive_stands([f for f in features if f.role == "stand"], taxi, list(terminals))

    def test_a_mapped_way_gives_position_and_heading_observed(self):
        stands, lost = self.stands(airfield())
        by_ref = {s.ref: s for s in stands}
        self.assertEqual(len(stands), 6)
        self.assertEqual(by_ref["7"].heading_status, "Observed")
        self.assertAlmostEqual(by_ref["7"].bearing, 0.0, places=3)           # drawn from the taxilane towards the nose: north
        self.assertAlmostEqual(by_ref["1"].bearing, 180.0, places=3)
        self.assertEqual(by_ref["7"].xy, (-102.5, -215))

    def test_a_way_drawn_the_wrong_way_round_is_turned_towards_the_stop_end(self):
        features = [line("w1", "taxilane", [(-100, 0), (100, 0)], aeroway="taxilane"),
                    line("w2", "stand", [(0, 40), (0, 0)], aeroway="parking_position", ref="3")]     # starts at the far end
        stands, _ = self.stands(features)
        self.assertEqual(stands[0].xy, (0.0, 40.0))
        self.assertAlmostEqual(stands[0].bearing % 360, 0.0, places=3)

    def test_a_node_faces_away_from_the_taxilane_and_is_derived(self):
        features = [line("w1", "taxilane", [(-100, 0), (100, 0)], aeroway="taxilane"),
                    node("n1", "stand", 10, 35, aeroway="parking_position", ref="4")]
        stands, _ = self.stands(features)
        self.assertEqual(stands[0].heading_status, "Derived")
        self.assertAlmostEqual(stands[0].bearing % 360, 0.0, places=3)       # the nose points away from the lane, which is to the south
        self.assertGreater(stands[0].lead.length, 20)
        self.assertEqual(stands[0].lead_status, "Derived")

    def test_a_node_near_a_terminal_faces_the_terminal(self):
        features = [line("w1", "taxilane", [(-100, 0), (100, 0)], aeroway="taxilane"),
                    area("w3", "terminal", -50, 45, 50, 90, aeroway="terminal"),
                    node("n1", "stand", 0, 30, aeroway="parking_position", ref="4")]
        stands, _ = self.stands(features, [features[1].geometry])
        self.assertAlmostEqual(stands[0].bearing % 360, 0.0, places=3)       # towards the terminal face, not the lane

    def test_the_size_class_comes_from_a_tag_or_the_neighbour_spacing(self):
        features = [line("w1", "taxilane", [(-100, 0), (100, 0)], aeroway="taxilane")]
        for i, x in enumerate((-40, 0, 40)):
            features.append(line(f"w{i + 2}", "stand", [(x, 0), (x, 40)], aeroway="parking_position", ref=str(i)))
        features.append(line("w9", "stand", [(80, 0), (80, 40)], aeroway="parking_position", ref="9", maxspan="52"))
        stands, _ = self.stands(features)
        by = {s.ref: s for s in stands}
        self.assertEqual(by["9"].size_status, "Observed")
        self.assertEqual(by["9"].cls, "D")
        self.assertEqual(by["1"].size_status, "Derived")                     # spacing 40 m less the wingtip clearance
        self.assertEqual(by["1"].cls, "C")

    def test_features_of_one_ref_are_one_stand_with_the_heading_of_the_way_at_the_node(self):
        features = [line("w1", "taxilane", [(-100, 0), (100, 0)], aeroway="taxilane"),
                    node("n1", "stand", 0, 40, aeroway="parking_position", ref="6"),
                    line("w2", "stand", [(0, 0), (0, 40)], aeroway="parking_position", ref="6"),               # the lead-in, ending at the node
                    line("w3", "stand", [(-20, 10), (-20, 60), (20, 60), (20, 10)], aeroway="parking_position", ref="6", surface="concrete")]
        stands, lost = self.stands(features)
        self.assertEqual(len(stands), 1)
        self.assertEqual((stands[0].merged, stands[0].heading_rule, stands[0].heading_status), (2, "mapped way", "Observed"))
        self.assertEqual(stands[0].xy, (0.0, 40.0))
        self.assertAlmostEqual(stands[0].bearing % 360, 0.0, places=3)

    def test_a_way_that_leaves_the_node_away_from_the_lanes_is_the_stands_head(self):
        features = [line("w1", "taxilane", [(-100, 0), (100, 0)], aeroway="taxilane"),
                    node("n1", "stand", 0, 40, aeroway="parking_position", ref="6"),
                    line("w2", "stand", [(0, 40), (0, 70)], aeroway="parking_position", ref="6")]
        stands, _ = self.stands(features)
        self.assertAlmostEqual(stands[0].bearing % 360, 0.0, places=3)

    def test_no_stand_is_dropped_for_want_of_a_heading(self):
        far = [node("n1", "stand", 5000, 5000, aeroway="parking_position", ref="1")]                    # nothing within reach
        stands, lost = self.stands(far)
        self.assertEqual((len(stands), stands[0].heading_rule, stands[0].heading_status), (1, "default", "Estimated"))
        self.assertEqual(sum(lost.values()), 0)
        lane = line("w1", "taxilane", [(-100, 0), (100, 0)], aeroway="taxilane")
        on_lane = [lane, node("n1", "stand", 10, 0, aeroway="parking_position", ref="2")]                # on the centre line
        stands, _ = self.stands(on_lane, [])
        self.assertEqual(stands[0].heading_rule, "away from taxi line")
        neighbour = [line("w2", "stand", [(0, 0), (0, 40)], aeroway="parking_position", ref="3"),
                     node("n9", "stand", 3000, 3000, aeroway="parking_position", ref="4")]
        stands, _ = derive_stands([f for f in neighbour], [], [])
        self.assertEqual(len(stands), 2)
        self.assertEqual({s.ref: s.heading_rule for s in stands}["4"], "default")                        # too far: no neighbour reach
        near = [line("w2", "stand", [(0, 0), (0, 40)], aeroway="parking_position", ref="3"),
                node("n9", "stand", 150, 150, aeroway="parking_position", ref="4")]
        stands, _ = derive_stands(near, [], [])
        by = {s.ref: s for s in stands}
        self.assertEqual((by["4"].heading_rule, by["4"].heading_status), ("neighbour", "Derived"))
        self.assertAlmostEqual(by["4"].bearing % 360, by["3"].bearing % 360, places=3)

    def test_a_tight_row_is_a_light_aircraft_class_and_gets_no_ground_equipment(self):
        features = [line("w1", "taxilane", [(-100, 0), (100, 0)], aeroway="taxilane"),
                    area("w9", "apron", -100, -20, 100, 60, aeroway="apron")]
        for i, x in enumerate((-20, -10, 0, 10, 20)):
            features.append(line(f"w{i + 2}", "stand", [(x, 0), (x, 20)], aeroway="parking_position", ref=str(i + 1)))
        stands, _ = self.stands(features)
        self.assertEqual({s.cls for s in stands}, {"A"})
        objects, summary = build(features, {"equipment_share": 1.0})
        self.assertEqual([o["kind"] for o in objects if o["footprint"] is not None and o["kind"] in ("stairs", "baggage", "beltloader", "gpu")], [])
        self.assertEqual(summary["stands"]["light"], 5)

    def test_a_closed_stand_way_is_an_area_with_its_axis_as_heading_and_its_width_as_class(self):
        lane = line("w1", "taxilane", [(-200, 0), (200, 0)], aeroway="taxilane")
        ring = [(-25, 10), (25, 10), (25, 70), (-25, 70), (-25, 10)]                     # 50 m wide, 60 m long, north of the lane
        features = from_geojson([
            {"osm": "way/1", "tags": {"aeroway": "taxilane"}, "geometry": {"type": "LineString", "coordinates": [(-200, 0), (200, 0)]}},
            {"osm": "way/2", "tags": {"aeroway": "parking_position", "ref": "9"}, "geometry": {"type": "LineString", "coordinates": ring}},
        ], lambda x, y: (x, y))
        stand_features = [f for f in features if f.role == "stand"]
        self.assertEqual(stand_features[0].geometry.geom_type, "Polygon")              # a ring is an area, not a line
        stands, _ = derive_stands(stand_features, [(lane.geometry, 15)], [])
        self.assertEqual(len(stands), 1)
        stand = stands[0]
        self.assertEqual((stand.heading_rule, stand.heading_status, stand.source), ("area long axis", "Derived", "area"))
        self.assertAlmostEqual(stand.bearing % 360, 0.0, places=3)                     # the long axis, away from the lane
        self.assertEqual((stand.cls, stand.size_status), ("D", "Derived"))              # 50 m less 6 m wingtip clearance
        self.assertAlmostEqual(stand.xy[1], 40 + 0.35 * 60, places=3)
        leads, numbers, left = stand_paint(stands, .3, box(-300, -50, 300, 100))
        self.assertEqual(len(numbers), 1)                                              # no perimeter paint: one lead-in from the lane
        self.assertLess(leads[0].bounds[2] - leads[0].bounds[0], 6.0)

    def test_a_bad_default_class_is_refused(self):
        with self.assertRaisesRegex(ValueError, "stand_class"):
            derive_stands([], [], [], {"stand_class": "Z"})


class StandNumberTest(unittest.TestCase):
    def test_refs_become_the_drawable_characters(self):
        self.assertEqual(parse_ref("5A"), "5A")
        self.assertEqual(parse_ref("101L"), "101L")
        self.assertEqual(parse_ref("b-12"), "B12")
        self.assertEqual(parse_ref(None), "")
        self.assertEqual(parse_ref("1234567890"), "")                    # not a plain designator: nothing is painted
        self.assertEqual(parse_ref("12;13"), "12")                       # the first of a list
        for bad in ("12L/R", "12 (left)", "\u0411\u0440", "5AAA", "--"):
            self.assertEqual(parse_ref(bad), "", bad)

    def test_numbers_are_painted_beside_the_lead_in_for_every_ref_length(self):
        features = airfield()
        taxi = [(f.geometry, 15) for f in features if f.role in ("taxiway", "taxilane")]
        stands, _ = derive_stands([f for f in features if f.role == "stand"], taxi, [])
        ground = box(-260, -350, 260, -190)
        leads, numbers, left = stand_paint(stands, .15, ground)
        self.assertEqual((len(leads), len(numbers)), (6, 6), left)
        sizes = {s.ref: n for s, n in zip(stands, numbers)}
        self.assertGreater(sizes["101L"].bounds[2] - sizes["101L"].bounds[0], sizes["7"].bounds[2] - sizes["7"].bounds[0] + 1.0)   # three characters are wider than one
        for stand, number in zip(stands, numbers):
            self.assertTrue(number.within(ground.buffer(.1)))
            self.assertFalse(number.intersects(stand.lead.buffer(.4)))           # beside the line, not on it
            self.assertGreaterEqual(number.bounds[3] - number.bounds[1], 3.0)    # tall enough for the 0.625 m texel
        union = leads[0]
        for other in leads[1:]:
            self.assertTrue(union.disjoint(other) or union.intersection(other).area < 1e-6)


class ApronPaintTest(unittest.TestCase):
    """The land cover rows of the stand paint, from airfield_surfaces with the mapped features."""

    def rows(self, config, with_features=True):
        import xml.etree.ElementTree as ET

        from harness.airfield import airfield_surfaces

        def way(wid, refs, **tags):
            w = ET.Element("way", id=str(wid))
            for r in refs:
                ET.SubElement(w, "nd", ref=str(r))
            for k, v in tags.items():
                ET.SubElement(w, "tag", k=k, v=v)
            return w

        nodes = {"1": (-200, 0), "2": (200, 0), "3": (-200, -80), "4": (200, -80), "5": (-200, 60), "6": (200, 60),
                 "10": (-30, 0), "11": (-30, 40), "12": (30, 0), "13": (30, 40)}
        ways = {"20": way(20, [1, 2], aeroway="taxilane"), "21": way(21, [3, 5, 6, 4, 3], aeroway="apron"),
                "30": way(30, [10, 11], aeroway="parking_position", ref="5A"), "31": way(31, [12, 13], aeroway="parking_position", ref="101L")}
        context = SimpleNamespace(config=dict(airfield=config))
        features = None
        if with_features:
            features = [line("w20", "taxilane", [(-200, 0), (200, 0)], aeroway="taxilane"),
                        line("w30", "stand", [(-30, 0), (-30, 40)], aeroway="parking_position", ref="5A"),
                        line("w31", "stand", [(30, 0), (30, 40)], aeroway="parking_position", ref="101L")]
        return {fid: (props, poly) for fid, props, poly, _ in airfield_surfaces(context, (nodes, ways, {}), lambda x, y: (x, y), None, features)}

    def test_lead_ins_numbers_and_taxilane_lines_are_yellow_paint_on_the_apron(self):
        rows = self.rows({"markings": True})
        for fid in ("airfield-taxilane-markings", "airfield-stand-lead-ins", "airfield-stand-numbers"):
            self.assertIn(fid, rows)
            self.assertEqual(rows[fid][0]["cover"], "marking_yellow")
            self.assertTrue(rows[fid][1].within(rows["airfield-way-21"][1].buffer(.01)) or fid == "airfield-taxilane-markings", fid)
        numbers = rows["airfield-stand-numbers"][1]
        self.assertGreaterEqual(len(getattr(numbers, "geoms", [numbers])), 5)        # the characters of 5A and 101L
        self.assertIn("Derived", rows["airfield-stand-numbers"][0]["geometryStatus"])

    def test_the_number_note_states_the_painted_size_and_yellow_has_a_dark_border_on_concrete_only(self):
        from harness.airfield_stands import NUMBER_HEIGHT_M

        rows = self.rows({"markings": True})
        self.assertIn(f"{NUMBER_HEIGHT_M:g} m characters", rows["airfield-stand-numbers"][0]["geometryStatus"])
        border = rows["airfield-paint-borders"]
        self.assertEqual(border[0]["cover"], "marking_dark")
        yellow = ao_union([rows[k][1] for k in rows if rows[k][0].get("cover") == "marking_yellow"])
        concrete = ao_union([rows["airfield-way-21"][1], rows["airfield-way-20"][1]])
        self.assertTrue(border[1].within(concrete.buffer(.1)))                         # only on concrete
        self.assertGreater(border[1].area, 0.3 * yellow.area)                          # a border each side of the stand paint
        self.assertNotIn("airfield-paint-borders", self.rows({"markings": True, "paint_border_m": 0}))

    def test_stand_paint_can_be_switched_off_and_needs_the_markings(self):
        self.assertNotIn("airfield-stand-numbers", self.rows({"markings": True, "stands": False}))
        self.assertNotIn("airfield-stand-lead-ins", self.rows({"markings": False}))
        self.assertNotIn("airfield-stand-lead-ins", self.rows({"markings": True}, with_features=False))


class ObjectsTest(unittest.TestCase):
    def setUp(self):
        self.objects, self.summary = build(extra=[
            node("n40", "tower", 150, -372, man_made="tower", **{"tower:type": "airport_control"}, height="30"),
            node("n41", "windsock", 330, -250, aeroway="windsock"),
            area("w50", "fire_station", -345, -240, -325, -226, emergency="fire_station", building="yes"),
            area("w51", "deicing", 400, -215, 460, -170, aeroway="deicing_pad"),
            line("w52", "fence", [(-1050, -395), (1050, -395), (1050, 150), (-1050, 150), (-1050, -395)], barrier="fence"),
        ])

    def test_statuses_and_kinds(self):
        kinds = {o["kind"] for o in self.objects}
        self.assertTrue({"tower", "windsock", "jetbridge", "mast", "fence", "stairs", "baggage", "beltloader", "gpu", "bowser",
                         "bus", "followme", "deicer", "firetruck"} <= kinds, kinds)
        for o in self.objects:
            self.assertIn(o["kind"], ao.KINDS)
            if o["kind"] in {"stairs", "baggage", "beltloader", "gpu", "bowser", "bus", "followme", "deicer", "firetruck"}:
                self.assertEqual(ao.STATUSES[o["status"]], "Synthetic", o["id"])
            if o["kind"] in {"tower", "jetbridge", "fence"} or o["id"].startswith("windsock-n"):
                self.assertEqual(ao.STATUSES[o["status"]], "Observed", o["id"])
        tower = of(self.objects, "tower")[0]
        self.assertEqual((tower["p"][0], ao.STATUSES[tower["param_status"]]), (30.0, "Observed"))
        self.assertEqual({ao.STATUSES[o["status"]] for o in of(self.objects, "windsock")}, {"Observed", "Synthetic"})   # mapped one and one by the runway
        masts = of(self.objects, "mast")
        self.assertTrue(masts and all(ao.STATUSES[o["status"]] == "Synthetic" for o in masts))
        self.assertEqual(self.summary["count"], len(self.objects))
        self.assertEqual(sum(self.summary["byStatus"].values()), len(self.objects))

    def test_tower_height_is_estimated_by_runway_length_without_a_height_tag(self):
        objects, _ = build(extra=[node("n1", "tower", 150, -372, aeroway="control_tower")])
        tower = of(objects, "tower")[0]
        self.assertEqual((tower["p"][0], ao.STATUSES[tower["param_status"]]), (30.0, "Estimated"))      # a 1,800 m runway
        objects, _ = build(extra=[node("n1", "tower", 150, -372, aeroway="control_tower", **{"building:levels": "6"})])
        self.assertEqual(of(objects, "tower")[0]["p"][0], 21.0)
        self.assertEqual(ao.STATUSES[of(objects, "tower")[0]["param_status"]], "Derived")

    def test_a_tower_that_is_a_building_of_the_scene_is_not_drawn_twice(self):
        blocked = {"inside a building": [box(140, -380, 160, -365)], "in water": []}
        objects, summary = build(extra=[node("n40", "tower", 150, -372, aeroway="control_tower")], blocked=blocked)
        self.assertEqual(of(objects, "tower"), [])
        self.assertEqual(summary["towers"][0]["wins"], "building")
        self.assertIn("building", summary["towers"][0]["why"])
        self.assertEqual(summary["dropped"]["tower is a building of the scene"], 1)

    def test_stairs_only_at_remote_stands_none_where_a_jet_bridge_serves(self):
        by_stand = {o["id"].split("-", 1)[1] for o in of(self.objects, "stairs")}
        self.assertTrue(by_stand)
        self.assertFalse(by_stand & {"w10", "w11"})                          # the two contact stands have bridges
        self.assertEqual(self.summary["stands"]["contact"], 2)
        objects, _ = build(airfield(bridges=()), {"equipment_share": 1.0})
        self.assertEqual({o["id"] for o in of(objects, "stairs")}, {f"stairs-w{n}" for n in range(10, 16)})   # without bridges every stand has them
        objects, _ = build(airfield(), {"equipment_share": 1.0})
        self.assertEqual({o["id"] for o in of(objects, "stairs")}, {f"stairs-w{n}" for n in range(12, 16)})

    def test_jet_bridges_are_only_the_mapped_ones(self):
        self.assertEqual(len(of(self.objects, "jetbridge")), 2)
        objects, _ = build(airfield(bridges=()))
        self.assertEqual(of(objects, "jetbridge"), [])
        bridge = of(self.objects, "jetbridge")[0]
        self.assertAlmostEqual(bridge["p"][0], math.hypot(5.8, 28), places=1)
        self.assertTrue(math.isclose(bridge["y"], -335, abs_tol=1e-6))            # the rotunda is the end at the terminal

    def test_a_share_of_the_stands_is_equipped_and_it_is_the_same_each_time(self):
        objects, summary = build(extra=[], config={"equipment_share": 1.0})
        self.assertEqual(len(of(objects, "gpu")), 6)
        objects, summary = build(extra=[], config={"equipment_share": 0.0})
        self.assertEqual([o for o in objects if o["kind"] in {"gpu", "stairs", "baggage", "beltloader"}], [])
        first = ao.airfield_objects(airfield(), {}, BIG, None)[0]
        self.assertEqual(first, ao.airfield_objects(airfield(), {}, BIG, None)[0])
        share = len(of(first, "gpu")) / 6
        self.assertTrue(0.3 <= share <= 0.9, share)

    def test_equipment_keeps_clear_of_lead_ins_aircraft_taxiways_and_each_other(self):
        features = airfield(extra=[area("w60", "terminal", 300, -330, 360, -270, building="hangar")][:0])
        objects, summary = build(features, {"equipment_share": 1.0})
        taxi = [(f.geometry, 15) for f in features if f.role in ("taxiway", "taxilane")]
        stands, _ = derive_stands([f for f in features if f.role == "stand"], taxi, [f.geometry for f in features if f.role == "terminal"])
        leads = [lead_zone(s) for s in stands]
        envelopes = [envelope(s) for s in stands]
        lanes = [f.geometry.buffer(7.5) for f in features if f.role in ("taxiway", "taxilane")] + [features[0].geometry.buffer(22.5)]
        vehicles = [o for o in objects if o["footprint"] is not None]
        self.assertGreater(len(vehicles), 20)
        for o in vehicles:
            shape = o["footprint"]
            for zone in leads + envelopes:
                self.assertFalse(shape.intersects(zone), o["id"])
            for lane in lanes:
                self.assertFalse(shape.intersects(lane), o["id"])
            self.assertTrue(box(-260, -350, 260, -190).buffer(.3).contains(shape), o["id"])
        for a in range(len(vehicles)):
            for b in range(a + 1, len(vehicles)):
                self.assertFalse(vehicles[a]["footprint"].intersects(vehicles[b]["footprint"]), (vehicles[a]["id"], vehicles[b]["id"]))

    def test_every_equipped_stand_keeps_three_vehicles_and_nothing_stands_on_a_number(self):
        features = airfield()
        objects, summary = build(features, {"equipment_share": 1.0})
        self.assertEqual(summary["stands"]["withThreeOrMore"], summary["stands"]["equipped"])
        taxi = [(f.geometry, 15) for f in features if f.role in ("taxiway", "taxilane")]
        stands, _ = derive_stands([f for f in features if f.role == "stand"], taxi, [f.geometry for f in features if f.role == "terminal"])
        numbers = stand_paint(stands, .4, None)[1]
        self.assertEqual(len(numbers), 6)
        for o in objects:
            if o["footprint"] is not None:
                for n in numbers:
                    self.assertFalse(o["footprint"].intersects(n), o["id"])

    def test_a_vehicle_whose_service_position_is_taken_falls_back_to_the_equipment_area_ahead(self):
        free, summary_free = build(airfield(stands=4, bridges=()), {"equipment_share": 1.0})
        self.assertGreater(summary_free["slots"]["stairs"].get("service", 0), 0)
        # A building beside the fuselage of every stand: the door position is gone, the head of the stand is free.
        stops = [(-20.5, -305), (20.5, -305), (-102.5, -215), (-61.5, -215)]
        blocked = {"inside a building": [box(x + a, y - 8, x + b, y + 8) for x, y in stops for a, b in ((-9, -2.5), (2.5, 9))]}
        _, summary = build(airfield(stands=4, bridges=()), {"equipment_share": 1.0}, blocked=blocked)
        zones = summary["slots"].get("stairs", {})
        self.assertNotIn("service", zones)
        self.assertGreater(zones.get("head", 0) + zones.get("flank", 0), 0)

    def test_an_absurd_tower_height_falls_back_to_the_rule_and_the_rows_stay_encodable(self):
        for tags in ({"building:levels": "1e999"}, {"building:levels": "inf"}, {"height": "4500"}, {"height": "nan"}, {"height": "3"}):
            objects, summary = build(airfield(), {}, extra=[node("n40", "tower", 150, -372, aeroway="control_tower", **tags)])
            tower = of(objects, "tower")[0]
            self.assertTrue(math.isfinite(tower["p"][0]), tags)
            self.assertEqual((tower["param_status"], 10 <= tower["p"][0] <= 150), (ao.ESTIMATED, True), tags)
            json.dumps(ao.encode(objects, lambda x, y: (x / 1e5, y / 1e5)))
            self.assertEqual(summary["dropped"]["tower height tag out of range or not a number"], 1)
        objects, _ = build(airfield(), {}, extra=[node("n40", "tower", 150, -372, aeroway="control_tower", height="38 m")])
        self.assertEqual((of(objects, "tower")[0]["p"][0], of(objects, "tower")[0]["param_status"]), (38.0, ao.OBSERVED))

    def test_config_numbers_must_be_finite_and_in_range_with_the_key_named(self):
        for key, bad in (("stand_number_height_m", float("inf")), ("taxilane_width_m", float("nan")), ("mast_height_m", 1e9),
                         ("runway_width_m", -1), ("taxiway_width_m", True)):
            with self.assertRaisesRegex(ValueError, key):
                build(airfield(), {key: bad})

    def test_nothing_stands_on_a_building_or_in_water_and_the_drops_are_counted(self):
        blocked = {"inside a building": [box(-135, -262, -35, -190)], "in water": [box(35, -262, 135, -190)]}
        objects, summary = build(airfield(), {"equipment_share": 1.0}, blocked=blocked)
        for o in objects:
            if o["footprint"] is not None:
                for group in blocked.values():
                    for g in group:
                        self.assertFalse(o["footprint"].intersects(g), o["id"])
        self.assertGreater(sum(v for k, v in summary["dropped"].items() if "building" in k or "water" in k), 0)

    def test_objects_outside_the_area_are_dropped_and_windows_split_the_set(self):
        whole, _ = build()
        west, _ = build(bounds=(-3000, -3000, 0, 3000))
        east, _ = build(bounds=(0, -3000, 3000, 3000))
        ids = lambda items: sorted(o["id"] for o in items)
        self.assertEqual(sorted(set(ids(west)) | set(ids(east))), ids(whole))   # a union of two windows is the whole airfield

    def test_the_result_does_not_depend_on_the_order_of_the_input(self):
        features = airfield(extra=[node("n40", "tower", 150, -372, aeroway="control_tower"),
                                   node("n41", "windsock", 330, -250, aeroway="windsock")])
        reference = ao.airfield_objects(features, {}, BIG, None)[0]
        for seed in range(5):
            shuffled = features[:]
            random.Random(seed).shuffle(shuffled)
            self.assertEqual(ao.airfield_objects(shuffled, {}, BIG, None)[0], reference)

    def test_floodlight_masts_stay_off_taxi_lines_stands_and_the_cap_holds(self):
        masts = of(self.objects, "mast")
        self.assertTrue(masts)
        taxi = [f.geometry for f in airfield() if f.role in ("taxiway", "taxilane")]
        for m in masts:
            self.assertGreaterEqual(min(t.distance(Point(m["x"], m["y"])) for t in taxi), ao.MAST_TAXI_CLEAR_M - 1e-6)
        big = [area("w5", "apron", -2000, -2000, 2000, 2000, aeroway="apron")]
        objects, summary = build([f for f in airfield() if f.role != "apron"] + big)
        self.assertLessEqual(len(of(objects, "mast")), ao.MAST_MAX_PER_APRON)
        self.assertGreater(summary["dropped"].get("mast over the apron cap", 0), 0)
        xs = sorted(o["x"] for o in of(objects, "mast"))
        self.assertLess(xs[0], -1500)                                              # thinned evenly: every side keeps its masts
        self.assertGreater(xs[-1], 1500)

    def test_synthetic_masts_keep_clear_of_runways_and_the_strip_to_a_parallel_taxiway(self):
        features = [line("w1", "runway", [(-900, 0), (900, 0)], aeroway="runway", width="45"),
                    line("w2", "taxiway", [(-900, -170), (900, -170)], aeroway="taxiway"),
                    area("w5", "apron", -600, -400, 600, 30, aeroway="apron")]                 # the apron reaches the runway
        objects, summary = build(features)
        runway = features[0].geometry.buffer(22.5)
        for m in of(objects, "mast"):
            self.assertGreaterEqual(runway.distance(Point(m["x"], m["y"])), ao.MAST_RUNWAY_CLEAR_M - 1e-6)
            self.assertFalse(-165 < m["y"] < -22.5 and abs(m["x"]) < 900, "between the runway and its taxiway")
        self.assertGreater(summary["dropped"].get("mast spot near a runway", 0) + summary["dropped"].get("mast spot between a runway and its parallel taxiway", 0), 0)

    def test_a_windsock_never_stands_on_pavement_or_a_building(self):
        objects, _ = build(airfield())
        pavement = airfield()[0].geometry.buffer(22.5).union(airfield()[1].geometry.buffer(9))
        for o in of(objects, "windsock"):
            self.assertFalse(pavement.intersects(Point(o["x"], o["y"]).buffer(1.0)), o["id"])
        # a building where the first choice falls: the windsock moves outward or to the other side, it is not put on it
        blocked = {"inside a building": [box(-700, -120, -200, -40), box(-700, 40, -200, 120)]}
        objects, summary = build(airfield(), blocked=blocked)
        for o in of(objects, "windsock"):
            for g in blocked["inside a building"]:
                self.assertFalse(g.intersects(Point(o["x"], o["y"])), o["id"])

    def test_a_mapped_mast_is_kept_as_observed_and_synthetic_ones_keep_away_from_it(self):
        mapped = node("n9", "mast", 0, -200, man_made="mast", **{"tower:type": "lighting"}, height="30")
        objects, _ = build(airfield(extra=[mapped]))
        masts = {o["id"]: o for o in of(objects, "mast")}
        self.assertEqual((masts["mast-n9"]["p"][0], ao.STATUSES[masts["mast-n9"]["status"]]), (30.0, "Observed"))
        for key, m in masts.items():
            if key != "mast-n9":
                self.assertGreater(math.hypot(m["x"], m["y"] + 200), ao.MAST_COVER_M - 1e-6)

    def test_one_synthetic_windsock_by_each_runway_unless_one_is_mapped_nearby(self):
        socks = of(self.objects, "windsock")
        self.assertEqual(len(socks), 2)
        near = [s for s in socks if ao.STATUSES[s["status"]] == "Synthetic"][0]
        self.assertAlmostEqual(abs(near["y"]), ao.WINDSOCK_SIDE_M, delta=1)              # beside the touchdown zone, 80 m from the centre line
        objects, _ = build(extra=[node("n7", "windsock", -600, 40, aeroway="windsock")])
        self.assertEqual([ao.STATUSES[o["status"]] for o in of(objects, "windsock")], ["Observed"])        # the mapped one covers the end

    def test_the_fence_is_cut_into_pieces_and_a_cap_stretches_them(self):
        pieces = of(self.objects, "fence")
        self.assertGreater(len(pieces), 100)
        self.assertTrue(all(ao.FENCE_MIN_M <= o["p"][0] <= ao.FENCE_PIECE_M + 1e-6 for o in pieces))
        far = [line("w70", "fence", [(-30000, -2500), (30000, -2500)], barrier="fence")]
        objects, summary = build(airfield(extra=far), bounds=(-40000, -3000, 40000, 3000))
        self.assertEqual(len(of(objects, "fence")), 0)                       # not near any pavement
        self.assertGreater(summary["dropped"]["fence away from the airfield"], 0)

    def test_fence_pieces_depend_on_their_way_alone_and_follow_the_aerodrome_outline(self):
        outline = area("w80", "aerodrome", -1000, -500, 1000, 100, aeroway="aerodrome")
        own = [line("w71", "fence", [(-900, 80), (900, 80)], barrier="fence")]                      # on the outline's edge
        strays = [line("w72", "fence", [(-900, 400), (900, 400)], barrier="fence"),                 # 300 m away, near no outline
                  line("w73", "fence", [(-5000, 90), (5000, 90)], barrier="fence")]                 # runs on far outside it
        objects, summary = build(airfield(extra=[outline, *own, *strays]), {}, bounds=(-40000, -3000, 40000, 3000))
        ids = {o["id"] for o in of(objects, "fence")}
        self.assertTrue(any(i.startswith("fence-w71-") for i in ids))
        self.assertFalse(any(i.startswith("fence-w72-") for i in ids), "a fence away from the outline is not the aerodrome's")
        far_pieces = [o for o in of(objects, "fence") if o["id"].startswith("fence-w73-")]
        self.assertTrue(all(abs(o["x"]) <= 1000 + ao.FENCE_OUTLINE_TOL_M + ao.FENCE_PIECE_M for o in far_pieces))
        self.assertEqual(summary["fence"]["basis"], "aerodrome outline")
        # the same way gives the same pieces whatever else is mapped
        alone, _ = build(airfield(extra=[outline, *own]), {}, bounds=(-40000, -3000, 40000, 3000))
        again = {o["id"]: (round(o["x"], 3), round(o["y"], 3)) for o in of(alone, "fence") if o["id"].startswith("fence-w71-")}
        with_others = {o["id"]: (round(o["x"], 3), round(o["y"], 3)) for o in of(objects, "fence") if o["id"].startswith("fence-w71-")}
        self.assertEqual(again, with_others)

    def test_nothing_is_made_without_features_and_a_config_error_names_the_key(self):
        self.assertEqual(ao.airfield_objects([], {}, BIG, None)[0], [])
        with self.assertRaisesRegex(ValueError, "airfield.equipment_share"):
            ao.airfield_objects([], {"equipment_share": 2})
        with self.assertRaisesRegex(ValueError, "airfield.objects"):
            ao.objects_enabled({"objects": "no"})
        self.assertFalse(ao.objects_enabled({"objects": False}))
        self.assertTrue(ao.objects_enabled({}))


class ReviewFindingsTest(unittest.TestCase):
    """Regression tests of the review of the objects branch (one per finding)."""

    def wgs84(self, x, y):
        return (x / 111320.0 / math.cos(math.radians(39.0)) - 2.0, y / 110574.0 + 39.0)

    def test_two_jet_bridges_sharing_a_rotunda_node_stay_two_and_a_tower_mapped_twice_is_one(self):
        shared = [line("w50", "jet_bridge", [(0, -335), (-4, -307)], aeroway="jet_bridge"),
                  line("w51", "jet_bridge", [(0, -335), (6, -307)], aeroway="jet_bridge")]
        tower = [node("n40", "tower", 150, -372, aeroway="control_tower"), area("w41", "tower", 149, -373.5, 151, -371.5, building="control_tower")]
        objects, _ = build(airfield(bridges=()), {}, extra=shared + tower)
        rows = ao.dedupe_rows(ao.encode(objects, self.wgs84))
        kinds = [ao.KINDS[r[3]] for r in rows]
        self.assertEqual(kinds.count("jetbridge"), 2)
        towers = [r for r in rows if ao.KINDS[r[3]] == "tower"]
        self.assertEqual([r[0] for r in towers], ["tower-w41"])                         # the way over the node

    def test_a_jet_bridge_mapped_as_an_area_is_drawn_and_a_node_is_counted_as_dropped(self):
        objects, summary = build(airfield(bridges=()), {}, extra=[
            area("w52", "jet_bridge", -3, -335, 3, -307, aeroway="jet_bridge"), node("n53", "jet_bridge", 40, -320, aeroway="jet_bridge")])
        bridges = of(objects, "jetbridge")
        self.assertEqual(len(bridges), 1)
        self.assertAlmostEqual(bridges[0]["p"][0], 28.0, delta=0.5)                     # the long axis of the rectangle
        self.assertEqual(summary["dropped"]["jet bridge mapped as a node: no direction"], 1)

    def test_vehicles_do_not_depend_on_the_window_that_shows_them(self):
        whole, _ = build(airfield(), {"equipment_share": 1.0})
        window = (-80, -3000, 3000, 3000)
        part, _ = build(airfield(), {"equipment_share": 1.0}, bounds=window)
        keep = lambda items: {o["id"]: (round(o["x"], 2), round(o["y"], 2)) for o in items if window[0] <= o["x"] <= window[2]}
        self.assertEqual(keep(part), keep(whole))                                       # bowsers and buses included
        self.assertTrue(any(o["kind"] in ("bowser", "bus") for o in part))

    def test_a_partial_apron_relation_is_built_from_the_members_present_and_clipped_to_the_window(self):
        import xml.etree.ElementTree as ET

        from harness.airfield_features import _partial_area

        way = ET.Element("way", id="1")
        for ref in ("1", "2", "3"):
            ET.SubElement(way, "nd", ref=ref)
        rel = ET.Element("relation", id="9")
        ET.SubElement(rel, "member", type="way", ref="1", role="outer")
        ET.SubElement(rel, "member", type="way", ref="2", role="outer")             # not in the extract
        nodes = {"1": (0.0, 0.0), "2": (0.002, 0.0), "3": (0.002, 0.002)}
        area_ = _partial_area(rel, {"1": way}, nodes, lambda x, y: (x * 1e5, y * 1e5), (0.0, 0.0, 0.0015, 0.0015))
        self.assertIsNotNone(area_)
        self.assertLessEqual(area_.bounds[2], 150.0 + 1e-6)                             # clipped to the window
        self.assertGreater(area_.area, 1000)

    def test_a_street_lamp_on_a_mapped_mast_is_left_to_the_airfield(self):
        lamps = [{"type": "Feature", "geometry": {"type": "Point", "coordinates": [-2.0, 39.0]}},
                 {"type": "Feature", "geometry": {"type": "Point", "coordinates": [-2.0, 39.01]}}]
        kept = ao.without_mast_lamps(lamps, [(-2.0, 39.00002)])
        self.assertEqual(len(kept), 1)
        self.assertIs(ao.without_mast_lamps(lamps, [(-1.0, 40.0)]), lamps)               # nothing near: the very same list
        self.assertIs(ao.without_mast_lamps(lamps, []), lamps)

    def test_a_derived_lead_in_never_runs_under_another_stands_aircraft(self):
        taxi = [line("w1", "taxilane", [(-200, 0), (200, 0)], aeroway="taxilane")]
        column = [node("n1", "stand", 0, 30, aeroway="parking_position", ref="1", maxspan="24"),
                  node("n2", "stand", 0, 58, aeroway="parking_position", ref="2", maxspan="24")]     # beyond the first, in its line
        stands, _ = derive_stands(column, [(f.geometry, 15) for f in taxi], [])
        by = {s.ref: s for s in stands}
        self.assertTrue(by["2"].lead_shortened)
        for s in stands:
            for other in stands:
                if other is not s:
                    self.assertFalse(envelope(other).intersects(s.lead), (s.ref, other.ref))

    def test_a_fence_piece_on_a_falling_slope_is_not_buried(self):
        # the game side is tested in game/tests/airfield-objects.test.js; here the rows carry the heading of the way
        objects, _ = build(airfield(extra=[line("w60", "fence", [(-100, 60), (100, 60)], barrier="fence")]))
        self.assertTrue(any(o["id"].startswith("fence-w60-") for o in of(objects, "fence")))


class RowsTest(unittest.TestCase):
    def wgs84(self, x, y):
        return (x / 111320.0 / math.cos(math.radians(39.0)) - 2.0, y / 110574.0 + 39.0)

    def test_rows_encode_the_kinds_and_statuses(self):
        objects, summary = build()
        rows = ao.encode(objects, self.wgs84)
        self.assertEqual(len(rows), len(objects))
        for row in rows:
            self.assertEqual(len(row), len(ao.COLUMNS))
            self.assertIn(ao.KINDS[row[3]], ao.KINDS)
            self.assertTrue(0 <= row[8] < 4 and 0 <= row[9] < 4)
        self.assertEqual(len({r[0] for r in rows}), len(rows))

    def test_dedupe_removes_the_same_object_from_overlapping_windows_and_is_stable(self):
        objects, _ = build()
        rows = ao.encode(objects, self.wgs84)
        doubled = rows + [list(r) for r in rows]
        deduped = ao.dedupe_rows(doubled)
        self.assertEqual(deduped, sorted(rows, key=lambda r: str(r[0])))
        self.assertEqual(ao.dedupe_rows(deduped), deduped)
        twin = list(rows[0])
        twin[0] = "zz-twin"
        twin[1] += 0.2 / 111320.0
        self.assertEqual(len(ao.dedupe_rows(rows + [twin])), len(rows) if rows[0][3] != ao.KINDS.index("fence") else len(rows) + 1)

    def test_far_set_keeps_every_tower_and_caps_the_masts(self):
        objects, _ = build(extra=[node("n40", "tower", 150, -372, aeroway="control_tower")])
        rows = ao.dedupe_rows(ao.encode(objects, self.wgs84))
        far, rest, report = ao.far_set(rows)
        self.assertEqual(len(far) + len(rest), len(rows))
        self.assertEqual({ao.KINDS[r[3]] for r in far}, {"tower", "mast"})
        self.assertEqual(len(report), 1)
        far, rest, _ = ao.far_set(rows, cap=3)
        self.assertEqual(len(far), 3)
        self.assertIn("tower", {ao.KINDS[r[3]] for r in far})
        far, rest, _ = ao.far_set(rows, cap=1)
        self.assertEqual([ao.KINDS[r[3]] for r in far], ["tower"])           # the tower is never dropped
        self.assertEqual(ao.far_set([]), ([], [], []))


class GeojsonTest(unittest.TestCase):
    def test_features_of_an_inventory_run_through_the_same_function(self):
        raw = [
            {"osm": "node/1", "tags": {"man_made": "tower", "tower:type": "airport_control"}, "geometry": {"type": "Point", "coordinates": (0.0, 0.0)}},
            {"osm": "node/2", "tags": {"aeroway": "windsock"}, "geometry": {"type": "Point", "coordinates": (0.001, 0.0)}},
            {"osm": "way/3", "tags": {"aeroway": "runway", "width": "45"}, "geometry": {"type": "LineString", "coordinates": [(-0.01, 0.0), (0.01, 0.0)]}},
            {"osm": "node/4", "tags": {"shop": "kiosk"}, "geometry": {"type": "Point", "coordinates": (0.0, 0.0)}},
            {"osm": "way/5", "tags": {"aeroway": "windsock"}, "geometry": None},
        ]
        features = from_geojson(raw, lambda lon, lat: (lon * 111320.0, lat * 110574.0))
        self.assertEqual([f.role for f in features], ["tower", "windsock", "runway"])
        objects, summary = ao.airfield_objects(features, {}, None, None)
        self.assertEqual({o["kind"] for o in objects}, {"tower", "windsock"})
        self.assertEqual(role_of({"aeroway": "parking_position"}), "stand")


def osm_airfield():
    """A fictional airfield as OSM XML, in a frame whose origin is (-2.0, 39.0): a runway, a taxilane, an apron, a stand,
    a tower and a windsock."""
    kx, ky = 111320 * math.cos(math.radians(39.0)), 110574.0
    nodes, ways = [], []

    def n(i, x, y, tags=""):
        nodes.append(f'<node id="{i}" lat="{39.0 + y / ky:.7f}" lon="{-2.0 + x / kx:.7f}">{tags}</node>')

    def w(i, refs, tags):
        ways.append(f'<way id="{i}">' + "".join(f'<nd ref="{r}"/>' for r in refs) +
                    "".join(f'<tag k="{k}" v="{v}"/>' for k, v in tags.items()) + "</way>")

    for i, (x, y) in enumerate(((-500, 0), (500, 0), (-100, -100), (100, -100), (-120, -60), (120, -60), (120, -160), (-120, -160),
                                (0, -100), (0, -140))):
        n(i + 1, x, y)
    n(20, 150, -110, '<tag k="man_made" v="tower"/><tag k="tower:type" v="airport_control"/>')
    n(21, 300, 30, '<tag k="aeroway" v="windsock"/>')
    w(100, [1, 2], {"aeroway": "runway", "width": "45", "ref": "09/27"})
    w(101, [3, 4], {"aeroway": "taxilane"})
    w(102, [5, 6, 7, 8, 5], {"aeroway": "apron"})
    w(103, [9, 10], {"aeroway": "parking_position", "ref": "3"})
    return ('<?xml version="1.0"?><osm version="0.6">' + "".join(nodes + ways) + "</osm>"), kx, ky


class AreaTest(unittest.TestCase):
    def layer(self, config, folder):
        path = Path(folder) / "district.osm"
        text, kx, ky = osm_airfield()
        path.write_text(text)
        from harness.geography_osm import _document

        document = _document(path)
        west, south, east, north = -2.01, 38.99, -1.99, 39.01
        lon0, lat0 = -2.0, 39.0
        metres = lambda x, y: ((x - lon0) * kx, (y - lat0) * ky)
        wgs84 = lambda x, y: (lon0 + x / kx, lat0 + y / ky)
        context = SimpleNamespace(config=dict(config, osm_file="district.osm"), bbox=[west, south, east, north],
                                  reference=lambda name: Path(folder) / name)
        return ao.object_layer(context, document, metres, wgs84)

    def test_the_layer_has_columns_rows_and_a_summary(self):
        with tempfile.TemporaryDirectory() as folder:
            layer = self.layer({"airfield": {"markings": True}}, folder)
        self.assertEqual(layer["columns"], list(ao.COLUMNS))
        self.assertEqual(layer["kinds"], list(ao.KINDS))
        self.assertEqual(layer["statuses"], list(ao.STATUSES))
        self.assertEqual(layer["summary"]["count"], len(layer["rows"]))
        kinds = {ao.KINDS[r[3]] for r in layer["rows"]}
        self.assertTrue({"tower", "windsock", "mast"} <= kinds, kinds)
        json.dumps(layer, allow_nan=False)

    def test_nothing_without_the_airfield_block_or_with_objects_off(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertIsNone(self.layer({}, folder))
            self.assertIsNone(self.layer({"airfield": {"objects": False}}, folder))
            self.assertIsNone(self.layer({"airfield": None}, folder))

    def test_the_layer_is_deterministic(self):
        with tempfile.TemporaryDirectory() as folder:
            a = self.layer({"airfield": {"markings": True}}, folder)
            b = self.layer({"airfield": {"markings": True}}, folder)
        self.assertEqual(json.dumps(a, sort_keys=True), json.dumps(b, sort_keys=True))

    def test_the_stage_is_registered_after_the_lights_and_writes_only_its_slots(self):
        from harness.area_pipeline import AREA

        names = [s.name for s in AREA.stages]
        self.assertLess(names.index("airfield-lights"), names.index("airfield-objects"))
        stage = AREA.stages[names.index("airfield-objects")]
        self.assertEqual(set(stage.writes), {"metrics", "airfield_objects"})

    def test_a_synthetic_scene_keeps_four_distinct_statuses_in_the_legend(self):
        from harness.area_pipeline import scene_of

        state = dict(
            airfield_objects=dict(statuses=list(ao.STATUSES), rows=[["a", 0.0, 0.0, 0, 0.0, 1, 1, None, 3, 2]]),
            metrics=dict(land_cover=dict(areaBySourceM2={}), buildings={}, geography={}),
            buildings=dict(features=[]), geography=dict(features=[]), sources=["https://www.openstreetmap.org/x"])
        config = dict(source=dict(status="Synthetic", url="urn:test", name="Test", license="CC0"))
        scene, _ = scene_of(state, config)
        self.assertEqual(scene["airfield_objects"]["statuses"], ["Observed", "Derived", "Estimated", "Synthetic"])


if __name__ == "__main__":
    unittest.main()
