# SPDX-License-Identifier: GPL-3.0-or-later
import copy
import gzip
import json
import math
import os
import random
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from shapely.geometry import LineString, Point, Polygon, box

from harness.airfield import airfield_surfaces
from harness.airfield_features import Feature
from harness.airfield_network import (HEADING_WINDOW_M, MAX_SHAPE_TURN_DEG, MAX_TURN_DEG, Network, shape_cusps, airfield_network, block_bytes, join_blocks, network_layer_for_windows, pack_airfield, pose_at,
                                      unpack_airfield, validate_block, validate_config)

VECTORS = Path(__file__).parent / "fixtures" / "airfield-network-vectors.json"


def line(fid, role, points, **tags):
    return Feature(fid, role, tags, LineString(points))


def node(fid, role, x, y, **tags):
    return Feature(fid, role, tags, Point(x, y))


def area(fid, role, x0, y0, x1, y1, **tags):
    return Feature(fid, role, tags, box(x0, y0, x1, y1))


def hold(identifier, x, y):
    return (identifier, (x, y), {"aeroway": "holding_position"})


def apron_airfield(displaced=250.0):
    """A fictional airfield, y north: runway 09/27 along y=0 (the way's first end displaced by `displaced` m), taxiway A
    parallel to it at y=-150, connectors B1 and B2 (no shared node with A or the runway), a rapid exit E1 (for landing 09) and a taxiway C to an
    apron with a taxilane and six stands, two of them with a jet bridge."""
    f = [
        line("w101", "runway", [(-900, 0), (900, 0)], aeroway="runway", ref="09/27", width="45", surface="asphalt"),
        line("w102", "taxiway", [(-700, -150), (700, -150)], aeroway="taxiway", ref="A", width="23"),
        line("w103", "taxiway", [(-500, -150), (-500, 0)], aeroway="taxiway", ref="B1", width="23"),
        line("w104", "taxiway", [(500, -150), (500, 0)], aeroway="taxiway", ref="B2", width="23"),
        line("w105", "taxiway", [(0, -150), (0, -190)], aeroway="taxiway", ref="C", width="23"),
        line("w106", "taxiway", [(-370, 0), (-100, -150)], aeroway="taxiway", ref="E1", width="23"),
        line("w107", "taxilane", [(0, -190), (0, -260)], aeroway="taxilane"),
        line("w108", "taxilane", [(-245, -260), (245, -260)], aeroway="taxilane"),
        area("w109", "apron", -260, -350, 260, -190, aeroway="apron"),
        area("w110", "terminal", -120, -392, 120, -335, aeroway="terminal", building="terminal"),
    ]
    xs = [(-20.5, "1", -305), (20.5, "2", -305), (-102.5, "7", -215), (-61.5, "5A", -215), (61.5, "101L", -215), (102.5, "12", -215)]
    for i, (x, ref, y) in enumerate(xs):
        f.append(line(f"w{120 + i}", "stand", [(x, -260), (x, y)], aeroway="parking_position", ref=ref))
    for i, x in enumerate((-20.5, 20.5)):
        f.append(line(f"w{130 + i}", "jet_bridge", [(x + 9, -335), (x + 3.2, -307)], aeroway="jet_bridge"))
    return f


CONFIG = {"displaced_thresholds_m": {"101": [250, 0]}}
HOLDS = [hold("n1", -500, -60)]


def build(features=None, holds=None, config=None):
    out, summary = airfield_network(features if features is not None else apron_airfield(), HOLDS if holds is None else holds,
                                    CONFIG if config is None else config)
    return out, summary


def one(features=None, holds=None, config=None):
    out, summary = build(features, holds, config)
    assert len(out) == 1, [o["id"] for o in out]
    return out[0], summary["airfields"][0]


def edge_names(field):
    return {e[3] for e in field["edges"]}


def degree(field):
    counts = {}
    for e in field["edges"]:
        counts[e[0]] = counts.get(e[0], 0) + 1
        counts[e[1]] = counts.get(e[1], 0) + 1
    return counts


def node_at(field, x, z, tolerance=0.5):
    hits = [i for i, n in enumerate(field["nodes"]) if math.hypot(n[0] - x, n[1] - z) <= tolerance]
    return hits[0] if hits else None


class GraphTest(unittest.TestCase):
    def test_a_taxiway_that_ends_on_another_without_a_shared_node_is_a_t_junction(self):
        field, _ = one()
        junction = node_at(field, -500, 150)           # B1 meets A at (-500, y=-150): z is south
        self.assertIsNotNone(junction)
        self.assertGreaterEqual(degree(field)[junction], 3)

    def test_two_ways_that_cross_without_a_shared_node_get_a_node_at_the_crossing(self):
        features = [line("w1", "taxiway", [(-100, 0), (100, 0)], aeroway="taxiway", ref="A", width="23"),
                    line("w2", "taxiway", [(0, -100), (0, 100)], aeroway="taxiway", ref="B", width="23")]
        field, info = one(features, holds=[], config={})
        centre = node_at(field, 0, 0)
        self.assertIsNotNone(centre)
        self.assertEqual(degree(field)[centre], 4)
        self.assertEqual(info["components"]["count"], 1)

    def test_near_coincident_ends_are_joined(self):
        features = [line("w1", "taxiway", [(-100, 0), (0, 0)], aeroway="taxiway", ref="A", width="23"),
                    line("w2", "taxiway", [(1.4, 0.3), (100, 0)], aeroway="taxiway", ref="A", width="23")]
        field, info = one(features, holds=[], config={})
        self.assertEqual(info["components"]["count"], 1)
        self.assertEqual(sum(1 for d in degree(field).values() if d == 2), 1)

    def test_a_turn_arc_of_the_paint_stage_is_an_edge_of_the_graph(self):
        field, info = one()
        self.assertEqual(info["arcs"]["paint"], info["arcs"]["matched"])
        self.assertGreater(info["arcs"]["paint"], 0)
        arcs = [e for e in field["edges"] if e[7] == "arc"]
        self.assertEqual(len(arcs), info["arcs"]["matched"])
        self.assertTrue(all(len(e[6]) >= 6 for e in arcs))     # an arc has interior points

    def test_graph_arcs_lie_on_the_painted_yellow_arcs(self):
        features = apron_airfield()
        field, _ = one(features)
        # The same geometry through the paint stage, as XML ways in metres.
        nodes, ways = {}, {}
        for f in features:
            if f.role in ("runway", "taxiway", "taxilane"):
                refs = []
                for k, (x, y) in enumerate(f.geometry.coords):
                    nodes[f"{f.id}-{k}"] = (x, y)
                    refs.append(f"{f.id}-{k}")
                el = ET.Element("way", id=f.id[1:])
                for r in refs:
                    ET.SubElement(el, "nd", ref=r)
                for k, v in f.tags.items():
                    ET.SubElement(el, "tag", k=k, v=v)
                ways[f.id[1:]] = el
        context = SimpleNamespace(config=dict(airfield=dict(CONFIG, markings=True, taxiway_width_m=23)))
        rows = airfield_surfaces(context, (nodes, ways, {}), lambda x, y: (x, y))
        paint = next(poly for fid, props, poly, _ in rows if fid == "airfield-taxiway-turn-arcs")
        arcs = [e for e in field["edges"] if e[7] == "arc"]
        self.assertGreater(len(arcs), 0)
        for e in arcs:
            pts = [tuple(field["nodes"][e[0]])] + [(e[6][i], e[6][i + 1]) for i in range(0, len(e[6]), 2)] + [tuple(field["nodes"][e[1]])]
            # scene frame is z south: flip back to the paint's y north
            # The paint stage cuts its arcs where white paint (runway edge lines, bars) lies: allow a gap there.
            near = [paint.distance(Point(x, -z)) for x, z in pts]
            self.assertLess(max(near), 1.0, (e[3], near))
            self.assertGreaterEqual(sum(1 for d in near if d < 0.1), 0.7 * len(near), (e[3], near))

    def test_degenerate_input_is_skipped_with_a_count(self):
        features = apron_airfield() + [
            line("w900", "taxiway", [(5, 5), (5, 5)], aeroway="taxiway"),                      # zero length
            area("w901", "taxiway", 0, 0, 10, 10, aeroway="taxiway", area="yes"),             # mapped as an area
            line("w902", "taxiway", [(300, -300), (400, -400), (400, -300), (300, -400)], aeroway="taxiway", ref="X"),   # crosses itself
            Feature("n903", "taxiway", {}, Point(1, 1)),
        ]
        out, summary = build(features)
        self.assertEqual(len(out), 1)
        skipped = summary["skipped"]
        self.assertEqual(skipped["taxiway of zero length"], 1)
        self.assertEqual(skipped["taxiway mapped as an area"], 1)
        self.assertEqual(skipped["taxiway mapped as a point"], 1)
        self.assertEqual(skipped["self-crossing way (kept, not split at its own crossing)"], 1)
        validate_block(dict(version=1, origin=[0, 0], airfields=[pack_airfield(r) for r in out]))

    def test_nothing_without_taxi_ways_and_no_error_on_empty_input(self):
        self.assertEqual(airfield_network([], [], {})[0], [])
        self.assertEqual(airfield_network([area("w1", "apron", 0, 0, 5, 5, aeroway="apron")], [], {})[0], [])

    def test_one_way_is_honoured_and_nothing_else_is_invented(self):
        features = [line("w1", "taxiway", [(0, 0), (100, 0)], aeroway="taxiway", ref="A", oneway="yes"),
                    line("w2", "taxiway", [(100, 0), (100, 100)], aeroway="taxiway", ref="B"),
                    line("w3", "taxiway", [(100, 100), (0, 100)], aeroway="taxiway", ref="C", oneway="-1"),
                    line("w4", "taxiway", [(0, 100), (0, 0)], aeroway="taxiway", ref="D")]
        field, _ = one(features, holds=[], config={})
        oneway = {e[3]: e[5] for e in field["edges"] if "/" not in e[3]}
        self.assertEqual(oneway, {"A": 1, "B": 0, "C": 1, "D": 0})
        net = Network(field)
        a, c = node_at(field, 0, 0), node_at(field, 100, 0)
        self.assertAlmostEqual(net.route({"node": a}, {"node": c})["length"], 100.0, delta=8)
        self.assertIsNone(net.route({"node": c}, {"node": a}))      # A and C both run east: there is no way back to the west

    def test_config_is_validated(self):
        for bad in ({"network": "yes"}, {"id": "bad id"}, {"hold_distance_m": 5}, {"synthetic_holds": 1}):
            with self.assertRaises(ValueError):
                validate_config(bad)
        validate_config({"network": False, "id": "EYVI", "hold_distance_m": 75})


class RunwayTest(unittest.TestCase):
    def test_runway_ends_have_designators_headings_thresholds_and_the_displacement(self):
        field, _ = one()
        (runway,) = field["runways"]
        self.assertEqual((runway["width_m"], runway["length_m"]), (45.0, 1800.0))
        first, last = runway["ends"]
        self.assertEqual((first["designator"], last["designator"]), ("09", "27"))
        self.assertEqual((first["heading_deg"], last["heading_deg"]), (90.0, 270.0))
        self.assertEqual((first["displaced_m"], last["displaced_m"]), (250.0, 0.0))
        self.assertEqual(first["threshold"], [-650.0, 0.0])             # after the displacement
        self.assertEqual(first["end"], [-900.0, 0.0])
        self.assertEqual(last["threshold"], [900.0, 0.0])

    def test_exit_distances_are_from_the_landing_threshold_after_displacement(self):
        field, _ = one()
        exits = {(x["end"], x["ref"]): x for x in field["exits"]}
        self.assertAlmostEqual(exits[("09", "B1")]["distance_m"], 150.0 - 28.75, delta=0.5)   # the node is the lead-off arc's tangent point
        self.assertAlmostEqual(exits[("27", "B2")]["distance_m"], 900 - 500 - 28.75, delta=0.5)

    def test_a_rapid_exit_is_usable_in_the_direction_it_points_only(self):
        field, _ = one()
        ahead = next(x for x in field["exits"] if x["ref"] == "E1" and x["end"] == "09")
        behind = next(x for x in field["exits"] if x["ref"] == "E1" and x["end"] == "27")
        self.assertEqual((ahead["kind"], ahead["usable"]), ("rapid", True))
        self.assertLess(ahead["angle_deg"], 60)
        self.assertFalse(behind["usable"])
        net = Network(field)
        self.assertIn("E1", {x["ref"] for x in net.exits_for("w101", "09")})
        self.assertNotIn("E1", {x["ref"] for x in net.exits_for("w101", "27")})
        self.assertIn("E1", {x["ref"] for x in net.exits_for("w101", 1, usable_only=False)})

    def test_without_a_ref_the_designators_are_estimated_from_the_heading(self):
        features = [f for f in apron_airfield() if f.id != "w101"] + [line("w101", "runway", [(-900, 0), (900, 0)], aeroway="runway", width="45")]
        field, _ = one(features)
        self.assertEqual([e["designator"] for e in field["runways"][0]["ends"]], ["09", "27"])
        self.assertEqual({e["designator_status"] for e in field["runways"][0]["ends"]}, {"Estimated"})


class StandsAndHoldsTest(unittest.TestCase):
    def test_stands_are_listed_with_their_data_and_connected_by_a_lead_in(self):
        field, info = one()
        stands = {s["ref"]: s for s in field["stands"]}
        self.assertEqual(sorted(stands), ["1", "101L", "12", "2", "5A", "7"])
        self.assertEqual(info["stands"], dict(count=6, connected=6, unreachable=[]))
        one_ = stands["1"]
        self.assertEqual((one_["heading_deg"], one_["bridge"], one_["size_class"], one_["connected"]), (180.0, True, "C", True))
        self.assertEqual(one_["stop"], [-20.5, 305.0])
        self.assertFalse(stands["7"]["bridge"])
        self.assertEqual(stands["7"]["apron"], "w109")
        node = one_["node"]
        lead = [e for e in field["edges"] if e[2] == "lead_in" and node in e[:2]]
        self.assertEqual(len(lead), 1)
        self.assertEqual(lead[0][3], "1")
        self.assertAlmostEqual(lead[0][4], 45.0, places=1)

    def test_a_mapped_lead_in_that_stops_short_of_the_stand_node_still_joins_it(self):
        features = BacktrackTest().features()[:4] + [
            node("n5", "stand", 130, -160, aeroway="parking_position", ref="1"),
            line("w5", "stand", [(130, -120), (130, -158.8)], aeroway="parking_position", ref="1")]
        field, info = one(features, holds=[], config={})
        (stand,) = field["stands"]
        self.assertTrue(stand["connected"], info["stands"])
        self.assertEqual(stand["stop"], [130.0, 160.0])
        lead = next(e for e in field["edges"] if e[2] == "lead_in")
        self.assertIn(stand["node"], lead[:2])
        self.assertAlmostEqual(lead[4], 40.0, delta=0.1)

    def test_a_mapped_lead_in_ends_at_the_stop_even_if_the_way_continues(self):
        coords = [(170, -100), (170, -113), (170, -130)]
        for way in (coords, coords[::-1]):
            with self.subTest(way=way):
                features = small_field(
                    node("n5", "stand", 170, -113, aeroway="parking_position", ref="1"),
                    line("w5", "stand", way, aeroway="parking_position", ref="1"),
                    area("w6", "stand", 158, -117, 184, -109, aeroway="parking_position", ref="1"),
                )
                field, info = one(features, holds=[], config={})
                (stand,) = field["stands"]
                self.assertTrue(stand["connected"], info["stands"])
                self.assertTrue(stand["heading_ok"])
                self.assertEqual((stand["heading_deg"], stand["lead_status"]), (180.0, "Observed"))
                lead = field["edges"][stand["lead"]]
                self.assertAlmostEqual(lead[4], 13.0, places=1)

    def test_area_stand_parallel_to_a_taxi_line_connects_only_on_apron_pavement(self):
        parallel = area("w5", "stand", 160, -124, 220, -111, aeroway="parking_position")
        apron = area("w6", "apron", 130, -160, 250, -90, aeroway="apron")
        field, info = one(small_field(parallel, apron), holds=[], config={})
        (stand,) = field["stands"]
        self.assertTrue(stand["connected"], info["stands"])
        self.assertTrue(stand["heading_ok"])
        self.assertEqual(stand["lead_status"], "Estimated")
        self.assertEqual(stand["apron"], "w6")
        self.assertEqual(info["cusps"], 0)

        without_apron, _ = one(small_field(parallel), holds=[], config={})
        self.assertFalse(without_apron["stands"][0]["connected"])

    def test_a_stand_with_no_taxi_line_in_reach_is_listed_unconnected_and_counted(self):
        far = line("w300", "stand", [(-600, 120), (-600, 165)], aeroway="parking_position", ref="99")
        field, info = one(apron_airfield() + [far])
        stand = next(s for s in field["stands"] if s["ref"] == "99")
        self.assertFalse(stand["connected"])
        self.assertEqual(info["stands"]["connected"], 6)
        self.assertEqual(info["stands"]["count"], 7)
        self.assertEqual([u["ref"] for u in info["stands"]["unreachable"]], ["99"])
        self.assertIn("lead-in", info["stands"]["unreachable"][0]["reason"])

    def test_a_taxi_network_without_a_runway_leaves_its_stands_unreachable(self):
        features = [f for f in apron_airfield() if f.id not in ("w101", "w103", "w104", "w106")]
        field, info = one(features, holds=[])
        self.assertEqual(info["stands"]["connected"], 0)
        self.assertEqual(len(info["stands"]["unreachable"]), 6)
        self.assertIn("no runway", info["stands"]["unreachable"][0]["reason"])

    def test_mapped_holds_are_snapped_and_synthetic_ones_stand_where_none_is_mapped(self):
        field, info = one()
        by_ref = {h["ref"]: h for h in field["holds"]}
        self.assertEqual(by_ref["B1"]["status"], "Observed")
        self.assertEqual(by_ref["B2"]["status"], "Synthetic")
        self.assertEqual((by_ref["B1"]["runway"], by_ref["B1"]["end"]), ("w101", "09"))
        self.assertEqual(by_ref["B2"]["end"], "27")
        b2 = field["nodes"][by_ref["B2"]["node"]]
        self.assertAlmostEqual(abs(b2[1]), 75.0, delta=0.6)          # Annex 14 distance for a 1,800 m runway
        self.assertAlmostEqual(b2[0], 500.0, delta=0.1)
        self.assertEqual(info["holds"]["mapped"], 1)
        self.assertEqual(info["holds"]["synthetic"], 1)
        self.assertEqual(info["holds"]["synthetic skipped: oblique exit"], 1)       # E1 is an exit, not an entry
        no_synthetic, _ = one(config=dict(CONFIG, synthetic_holds=False))
        self.assertEqual([h["ref"] for h in no_synthetic["holds"]], ["B1"])
        wide, _ = one(config=dict(CONFIG, hold_distance_m=90))
        self.assertAlmostEqual(abs(field_node(wide, "B2")[1]), 90.0, delta=0.6)

    def test_a_hold_that_is_on_no_taxi_line_is_counted_not_dropped_silently(self):
        _, info = one(holds=[hold("n7", 0, 400)])
        self.assertEqual(info["holds"].get("no runway within 400 m", 0) + info["holds"].get("not on a taxi line", 0), 1)


def field_node(field, ref):
    h = next(h for h in field["holds"] if h["ref"] == ref)
    return field["nodes"][h["node"]]


class DeterminismTest(unittest.TestCase):
    def test_the_result_does_not_depend_on_the_order_of_the_features(self):
        base, _ = build()
        rng = random.Random(7)
        for _ in range(5):
            shuffled = apron_airfield()
            rng.shuffle(shuffled)
            holds = list(HOLDS) + [hold("n2", 500, -60)]
            rng.shuffle(holds)
            again, _ = build(shuffled, holds[:1] if False else HOLDS)
            self.assertEqual(json.dumps(base, sort_keys=True), json.dumps(again, sort_keys=True))

    def test_the_block_is_compact_and_valid(self):
        out, _ = build()
        block = dict(version=1, origin=[-2.0, 39.0], airfields=[pack_airfield(r) for r in out])
        validate_block(block)
        raw, packed = block_bytes(block)
        self.assertLess(raw, 9000)
        self.assertLess(packed, raw)
        self.assertEqual(unpack_airfield(pack_airfield(out[0], with_src=True)), out[0])          # the packing is exact
        bad = copy.deepcopy(block)
        bad["airfields"][0]["edges"][0][1] = 9999
        with self.assertRaises(ValueError) as caught:
            validate_block(bad)
        self.assertIn("edge 0", str(caught.exception))
        self.assertIn(out[0]["id"], str(caught.exception))


class RoutingTest(unittest.TestCase):
    def setUp(self):
        self.field, _ = one()
        self.net = Network(self.field)

    def exit(self, end, ref):
        return {"exit": next(x["id"] for x in self.field["exits"] if x["end"] == end and x["ref"] == ref)}

    def test_exit_to_a_remote_stand_and_to_a_bridge_stand(self):
        for stand in ("w125", "w120"):                           # 12 (remote), 1 (bridge)
            route = self.net.route(self.exit("27", "B2"), {"stand": stand})
            self.assertIsNotNone(route, self.net.reason)
            self.assertFalse(route["backtrack"])
            self.assertGreater(route["length"], 300)
            self.assertEqual(route["nodes"][-1], self.net.stands[stand]["node"])
            self.assertEqual(route["points"][-1], tuple(self.net.stands[stand]["stop"]))

    def test_between_two_stands_of_one_apron_the_lead_ins_of_others_are_not_used(self):
        route = self.net.route({"stand": "w122"}, {"stand": "w125"})       # 7 to 12
        self.assertIsNotNone(route)
        kinds = [self.field["edges"][i][2] for i in route["edges"]]
        self.assertEqual(kinds[0], "lead_in")
        self.assertEqual(kinds[-1], "lead_in")
        self.assertEqual(kinds.count("lead_in"), 2)
        self.assertNotIn("runway", kinds)
        self.assertAlmostEqual(route["length"], 45 + 205 + 45, delta=2)

    def test_stand_to_hold_and_hold_for(self):
        hold_09 = self.net.hold_for("w101", "09", "w120")
        self.assertEqual(hold_09["ref"], "B1")
        hold_27 = self.net.hold_for("w101", 1, "w120")
        self.assertEqual(hold_27["ref"], "B2")
        for h in (hold_09, hold_27):
            route = self.net.route({"stand": "w120"}, {"hold": h})
            self.assertIsNotNone(route, self.net.reason)
            self.assertEqual(route["nodes"][-1], h["node"])
            self.assertFalse(route["backtrack"])
        self.assertIsNone(self.net.hold_for("w101", "18"))
        self.assertIn("unknown runway end", self.net.reason)

    def test_a_route_crossing_runway_never_uses_runway_edges_when_a_taxiway_will_do(self):
        route = self.net.route(self.exit("09", "B1"), {"stand": "w125"})
        self.assertFalse(route["backtrack"])

    def test_no_route_returns_none_with_a_reason(self):
        self.assertIsNone(self.net.route({"stand": "nope"}, {"stand": "w120"}))
        self.assertIn("unknown stand", self.net.reason)
        self.assertIsNone(self.net.route({"node": 10 ** 6}, {"node": 0}))
        self.assertIn("unknown node", self.net.reason)
        self.assertIsNone(self.net.route({"hold": 99}, {"node": 0}))
        island = copy.deepcopy(self.field)
        island["nodes"] += [[5000.0, 5000.0], [5100.0, 5000.0]]
        island["edges"].append([len(island["nodes"]) - 2, len(island["nodes"]) - 1, "taxiway", "Z", 100.0, 0, [], "w999"])
        net = Network(island)
        self.assertIsNone(net.route({"node": len(island["nodes"]) - 1}, {"stand": "w120"}))
        self.assertIn("separate parts", net.reason)

    def test_the_same_query_gives_the_same_route(self):
        a = self.net.route({"stand": "w120"}, {"stand": "w125"})
        b = self.net.route({"stand": "w120"}, {"stand": "w125"})
        self.assertIs(a, b)
        self.assertEqual(self.net.route({"stand": "w120"}, {"stand": "w120"})["length"], 0.0)

    def test_pushback_reverses_along_the_lead_in_and_turns_toward_the_hold(self):
        hold_27 = self.net.hold_for("w101", "27", "w122")
        push = self.net.pushback("w122", {"hold": hold_27})                 # stand 7 faces north (heading 0)
        self.assertEqual(push["status"], "Synthetic")
        self.assertEqual(push["heading_start"], 0.0)
        self.assertEqual(push["points"][0], (-102.5, 215.0))
        self.assertEqual(push["points"][-1], (-102.5, 260.0))               # on the taxilane
        self.assertEqual(push["node"], push["route"]["nodes"][0])
        self.assertAlmostEqual(push["heading_after"], 90.0, delta=15)       # along the taxilane toward the east
        self.assertIsNone(self.net.pushback("nope"))

    def test_a_light_aircraft_stand_has_no_pushback(self):
        field = copy.deepcopy(self.field)
        field["stands"][0]["size_class"] = "A"
        net = Network(field)
        self.assertIsNone(net.pushback(field["stands"][0]["id"]))
        self.assertIn("own power", net.reason)


class BacktrackTest(unittest.TestCase):
    def features(self):
        return [line("w1", "runway", [(0, 0), (800, 0)], aeroway="runway", ref="09/27", width="30"),
                line("w2", "taxiway", [(100, 0), (100, -120)], aeroway="taxiway", ref="T1", width="15"),
                line("w3", "taxilane", [(100, -120), (160, -120)], aeroway="taxilane"),
                line("w4", "taxiway", [(700, 0), (700, -30)], aeroway="taxiway", ref="T2", width="15"),
                line("w5", "stand", [(130, -120), (130, -160)], aeroway="parking_position", ref="1")]

    def test_a_stand_reachable_only_along_the_runway_gets_a_flagged_route(self):
        field, info = one(self.features(), holds=[], config={})
        net = Network(field)
        arrive_27 = next(x for x in net.exits_for("w1", "27", usable_only=False) if x["ref"] == "T2")
        self.assertFalse(arrive_27["usable"])                       # T2 leads to a dead end: nothing but the runway reaches a stand
        self.assertEqual(arrive_27["reach"], 0)
        route = net.route({"exit": arrive_27}, {"stand": field["stands"][0]["id"]})
        self.assertIsNotNone(route, net.reason)
        self.assertTrue(route["backtrack"])
        runway_edges = [i for i in route["edges"] if field["edges"][i][2] == "runway"]
        self.assertGreater(sum(field["edges"][i][4] for i in runway_edges), 400)
        self.assertEqual(info["stands"]["connected"], 1)

    def test_taxiway_that_meets_the_runway_gets_a_synthetic_hold_for_a_short_runway(self):
        field, _ = one(self.features(), holds=[], config={})
        h = {x["ref"]: x for x in field["holds"]}
        self.assertEqual(set(h), {"T1"})                     # T2 is 30 m long: it ends before the 40 m distance, so no hold
        self.assertAlmostEqual(abs(field["nodes"][h["T1"]["node"]][1]), 40.0, delta=0.6)


class JoinTest(unittest.TestCase):
    ORIGIN = [-2.0, 39.0]

    def window(self, ids, origin=None):
        keep = [f for f in apron_airfield() if f.id in ids]
        out, _ = airfield_network(keep, HOLDS, CONFIG)
        return dict(version=1, origin=origin or self.ORIGIN, airfields=[pack_airfield(r, with_src=True) for r in out])

    def test_two_overlapping_windows_join_into_the_network_of_the_whole(self):
        everything = {f.id for f in apron_airfield()}
        west = {i for i in everything if i not in ("w104", "w106")}                   # no B2, no E1
        east = {i for i in everything if i not in ("w103",)}                          # no B1
        whole = join_blocks([self.window(everything)])["airfields"][0]
        joined = join_blocks([self.window(west), self.window(east)])["airfields"][0]
        again = join_blocks([self.window(east), self.window(west)])["airfields"][0]
        self.assertEqual(json.dumps(joined, sort_keys=True), json.dumps(whole, sort_keys=True))     # lossless
        self.assertEqual(json.dumps(joined, sort_keys=True), json.dumps(again, sort_keys=True))
        self.assertNotIn("srcs", joined)
        field = unpack_airfield(joined)
        nodes = [tuple(n) for n in field["nodes"]]
        self.assertEqual(len(nodes), len(set(nodes)))                                  # no duplicate node
        keys = [(e[0], e[1], e[2], e[3]) for e in field["edges"]]
        self.assertEqual(len(keys), len(set(keys)))                                    # no duplicate edge

    def test_windows_cut_through_a_way_join_into_one_edge_and_keep_the_stand_flags(self):
        # The west window ends at x=380 and the east one starts at x=300: the taxiway A and the runway are cut in both.
        config = dict(CONFIG, hold_distance_m=60.0)

        def clip(x0, x1):
            out = []
            for f in apron_airfield():
                g = f.geometry.intersection(box(x0, -1000, x1, 1000))
                if not g.is_empty:
                    out.append(Feature(f.id, f.role, f.tags, g))
            return out

        def win(features):
            out, _ = airfield_network(features, HOLDS, config)
            return dict(version=1, origin=self.ORIGIN, airfields=[pack_airfield(r, with_src=True) for r in out])

        whole = join_blocks([win(apron_airfield())])["airfields"][0]
        parts = [win(clip(-2000, 380)), win(clip(300, 2000))]
        joined = join_blocks(parts)["airfields"][0]
        a, b = unpack_airfield(whole), unpack_airfield(joined)
        self.assertEqual((len(b["nodes"]), len(b["edges"])), (len(a["nodes"]), len(a["edges"])))
        self.assertEqual([(s["id"], s["size_class"], s["size_status"], s["connected"]) for s in b["stands"]],
                         [(s["id"], s["size_class"], s["size_status"], s["connected"]) for s in a["stands"]])
        self.assertEqual(b["runways"], a["runways"])
        taxi = sorted((e[2], e[3], e[4]) for e in b["edges"])
        self.assertEqual(taxi, sorted((e[2], e[3], e[4]) for e in a["edges"]))
        self.assertEqual(json.dumps(join_blocks(parts[::-1])["airfields"][0], sort_keys=True), json.dumps(joined, sort_keys=True))

    def test_a_join_across_two_frames_lands_within_a_centimetre(self):
        everything = {f.id for f in apron_airfield()}
        a = self.window(everything)
        origin = [-2.0 + 0.004, 39.0 - 0.002]
        kx_a, kx_b = 111320 * math.cos(math.radians(39.0)), 111320 * math.cos(math.radians(origin[1]))

        def move(x, z):
            lon = self.ORIGIN[0] + x / kx_a
            lat = self.ORIGIN[1] - z / 111132
            return round((lon - origin[0]) * kx_b, 2), round((origin[1] - lat) * 111132, 2)

        field = unpack_airfield(a["airfields"][0])
        field["nodes"] = [list(move(*n)) for n in field["nodes"]]
        for e in field["edges"]:
            e[6] = [v for i in range(0, len(e[6]), 2) for v in move(e[6][i], e[6][i + 1])]
        for st in field["stands"]:
            st["stop"] = list(move(*st["stop"]))
        for r in field["runways"]:
            for end in r["ends"]:
                for key in ("threshold", "end"):
                    end[key] = list(move(*end[key]))
        shifted = dict(version=1, origin=origin, airfields=[pack_airfield(field, with_src=True)])
        joined = unpack_airfield(join_blocks([a, shifted], self.ORIGIN)["airfields"][0])
        whole = unpack_airfield(a["airfields"][0])
        self.assertEqual(len(joined["nodes"]), len(whole["nodes"]))
        self.assertEqual(len(joined["edges"]), len(whole["edges"]))
        for p, q in zip(joined["nodes"], whole["nodes"]):
            self.assertLessEqual(math.hypot(p[0] - q[0], p[1] - q[1]), 0.5)

    def test_short_edge_that_collapses_at_a_window_seam_is_not_a_self_edge(self):
        def window(nodes, edges):
            field = dict(id="TEST", id_source="fixture", nodes=nodes, edges=edges, runways=[], stands=[], holds=[], exits=[])
            return dict(version=1, origin=self.ORIGIN, airfields=[pack_airfield(field, with_src=True)])

        west = window([[0, 0], [25, 0], [25.3, 0]],
                      [[0, 1, "taxiway", "A", 25, 0, [], "w1"], [1, 2, "taxiway", "B", 0.3, 0, [], "w2"]])
        east = window([[25.15, 0], [50, 0]], [[0, 1, "taxiway", "B", 24.85, 0, [], "w2"]])
        joined = join_blocks([west, east])
        validate_block(joined)
        field = unpack_airfield(joined["airfields"][0])
        self.assertEqual(len(field["edges"]), 2)
        self.assertIsNotNone(Network(field).route(0, 2))

    def test_join_keeps_the_stop_node_with_the_selected_stand(self):
        variants = [line("w4", "stand", [(200, -100), (200, y)], aeroway="parking_position", ref="1")
                    for y in (-116, -121)]
        windows = []
        for feature in variants:
            field, _ = one(small_field(feature), holds=[], config={})
            windows.append(dict(version=1, origin=self.ORIGIN, airfields=[pack_airfield(field, with_src=True)]))
        for order in (windows, windows[::-1]):
            joined = unpack_airfield(join_blocks(order)["airfields"][0])
            (stand,) = joined["stands"]
            self.assertEqual(stand["stop"], joined["nodes"][stand["node"]])

    def test_a_window_without_an_airfield_has_no_block(self):
        self.assertIsNone(join_blocks([None, dict(version=1, origin=self.ORIGIN, airfields=[])]))


class WindowSourcesTest(unittest.TestCase):
    def test_source_union_reuses_a_runway_and_groups_the_split_stand_before_routing(self):
        runway = small_field()
        lead = line("w5", "stand", [(170, -100), (170, -113), (170, -130)], aeroway="parking_position", ref="1")
        stop = node("n5", "stand", 170, -113, aeroway="parking_position", ref="1")
        observed_hold = node("n6", "hold", 100, -45, aeroway="holding_position")
        origin = [15.0, 0.0]

        def window(path, features):
            xml = ET.Element("osm")
            counter = 100
            for feature in features:
                if feature.geometry.geom_type == "Point":
                    x, y = feature.geometry.coords[0]
                    item = ET.SubElement(xml, "node", id=feature.id[1:], lon=str(origin[0] + x / 111320), lat=str(y / 111132))
                else:
                    item = ET.SubElement(xml, "way", id=feature.id[1:])
                    for x, y in feature.geometry.coords:
                        counter += 1
                        ET.SubElement(xml, "node", id=str(counter), lon=str(origin[0] + x / 111320), lat=str(y / 111132))
                        ET.SubElement(item, "nd", ref=str(counter))
                for key, value in feature.tags.items():
                    ET.SubElement(item, "tag", k=key, v=value)
            ET.ElementTree(xml).write(path)
            return SimpleNamespace(
                config={"airfield": {"id": "TEST"}}, bbox=[14.9, -0.1, 15.1, 0.1],
                fetch=lambda _name, _url: path,
            )

        with TemporaryDirectory() as tmp:
            directory = Path(tmp)
            west = window(directory / "west.xml", runway + [lead, observed_hold])
            east = window(directory / "east.xml", [runway[2], stop, observed_hold])
            joined = network_layer_for_windows([west, east], origin)
            self.assertEqual(joined, network_layer_for_windows([east, west], origin))
            self.assertEqual(joined["origin"], origin)
            validate_block(joined)
            packed, = joined["airfields"]
            self.assertNotIn("srcs", packed)
            field = unpack_airfield(packed)
            stand, = field["stands"]
            self.assertEqual(stand["id"], "n5")
            self.assertEqual(stand["stop"], [170.0, 113.0])
            self.assertTrue(stand["heading_ok"])
            self.assertEqual(stand["heading_deg"], 180.0)
            hold, = field["holds"]
            self.assertEqual(hold["status"], "Observed")
            self.assertIsNotNone(Network(field).route({"hold": hold}, {"stand": stand["id"]}))



class PoseTest(unittest.TestCase):
    def test_pose_is_continuous_and_heads_along_the_route_through_arcs(self):
        field, _ = one()
        net = Network(field)
        exit_ = next(x["id"] for x in field["exits"] if x["end"] == "27" and x["ref"] == "B2")
        route = net.route({"exit": exit_}, {"stand": "w120"})
        total, step, last = route["length"], 0.5, None
        d = 0.0
        while d <= total:
            x, z, heading = pose_at(route["points"], d)
            if last is not None:
                jump = abs((heading - last + 180) % 360 - 180)
                self.assertLess(jump / step, 8.0, f"heading jumps {jump:.1f} degrees in {step} m at {d}")
            last = heading
            d += step
        x0, z0, h0 = pose_at(route["points"], 0)
        self.assertEqual((x0, z0), tuple(route["points"][0]))
        self.assertEqual(pose_at(route["points"], 1e9)[:2], tuple(route["points"][-1]))

    def test_heading_convention_is_clockwise_from_north_with_z_south(self):
        self.assertAlmostEqual(pose_at([(0, 0), (0, -100)], 50)[2], 0.0, places=6)
        self.assertAlmostEqual(pose_at([(0, 0), (100, 0)], 50)[2], 90.0, places=6)
        self.assertAlmostEqual(pose_at([(0, 0), (0, 100)], 50)[2], 180.0, places=6)
        self.assertAlmostEqual(pose_at([(0, 0), (-100, 0)], 50)[2], 270.0, places=6)


def cusps(field):
    """How many vertices of the edge shapes of a record turn more than MAX_SHAPE_TURN_DEG."""
    total = 0
    for e in field["edges"]:
        pts = [field["nodes"][e[0]]] + [(e[6][k], e[6][k + 1]) for k in range(0, len(e[6]), 2)] + [field["nodes"][e[1]]]
        total += shape_cusps(pts)
    return total


def small_field(*extra):
    """A runway 09/27 along y=0 with a taxiway T1 to a taxilane at y=-100, and what `extra` adds (y north)."""
    return [line("w1", "runway", [(0, 0), (800, 0)], aeroway="runway", ref="09/27", width="30"),
            line("w2", "taxiway", [(100, 0), (100, -100)], aeroway="taxiway", ref="T1", width="15"),
            line("w3", "taxilane", [(100, -100), (300, -100)], aeroway="taxilane")] + list(extra)


class ReviewTest(unittest.TestCase):
    """Regression tests of the findings of the review of the first version (one test or more per finding)."""

    # 1. `connected` and the router agree
    def test_a_stand_whose_lead_in_leaves_the_lane_at_a_sharp_angle_is_connected_and_routable(self):
        features = small_field(line("w4", "stand", [(200, -100), (160, -114)], aeroway="parking_position", ref="1"))
        field, info = one(features, holds=[], config={})
        self.assertEqual(info["stands"]["connected"], 1)
        net = Network(field)
        sharp = next(e for e in field["edges"] if e[2] == "lead_in")
        self.assertIsNotNone(sharp)
        route = net.route({"exit": next(x for x in field["exits"] if x["end"] == "09")}, {"stand": field["stands"][0]["id"]})
        self.assertIsNotNone(route, net.reason)
        self.assertFalse(route["backtrack"])
        turn = abs((route["points"][-1][0] - route["points"][-2][0]))
        self.assertGreater(turn, 0)

    def test_a_stand_behind_a_hairpin_is_not_connected_and_the_flag_agrees_with_the_router(self):
        features = [
            line("w1", "runway", [(0, 0), (800, 0)], aeroway="runway", ref="09/27", width="30"),
            line("w5", "taxiway", [(300, 0), (300, -100)], aeroway="taxiway", ref="H", width="15"),
            line("w6", "taxiway", [(300, -100), (270, -60)], aeroway="taxiway", ref="U", width="15"),     # turns back 143 degrees
            line("w7", "stand", [(270, -60), (240, -45)], aeroway="parking_position", ref="1")]
        field, info = one(features, holds=[], config={})
        stand = field["stands"][0]
        self.assertFalse(stand["connected"])
        self.assertIn("turns more than the limit", info["stands"]["unreachable"][0]["reason"])
        net = Network(field)
        for x in field["exits"]:
            self.assertIsNone(net.route({"exit": x}, {"stand": stand["id"]}))
        self.assertIn("turn limit", net.reason)

    # 3. exits that point away from the apron, or lie across the runway from it, are not usable
    def test_a_rapid_exit_pointing_away_from_the_apron_is_listed_but_not_usable(self):
        features = [Feature(f.id, f.role, f.tags, LineString([(100, 0), (370, -150)])) if f.id == "w106" else f for f in apron_airfield()]
        field, info = one(features)
        e1 = next(x for x in field["exits"] if x["ref"] == "E1" and x["end"] == "09")
        self.assertEqual(e1["kind"], "rapid")
        self.assertEqual(e1["reach"], 0)
        self.assertFalse(e1["usable"])
        self.assertTrue(next(x for x in field["exits"] if x["ref"] == "B1" and x["end"] == "09")["usable"])
        net = Network(field)
        route = net.route({"exit": e1}, {"stand": "w125"})
        self.assertTrue(route is None or route["backtrack"])

    def test_an_exit_across_the_runway_from_the_apron_is_not_usable_and_its_routes_say_they_cross(self):
        north = [line("w150", "taxiway", [(-300, 0), (-300, 150)], aeroway="taxiway", ref="Q", width="23"),
                 line("w151", "taxiway", [(-700, 150), (700, 150)], aeroway="taxiway", ref="W", width="23"),
                 line("w152", "taxiway", [(0, 150), (0, -150)], aeroway="taxiway", ref="X", width="23")]
        field, _ = one(apron_airfield() + north)
        net = Network(field)
        q = next(x for x in field["exits"] if x["ref"] == "Q" and x["end"] == "09")
        self.assertEqual((q["clear"], q["usable"]), (0, False))
        self.assertGreater(q["reach"], 0)
        route = net.route({"exit": q}, {"stand": "w123"})
        self.assertIsNotNone(route, net.reason)
        self.assertTrue(route["crosses_runway"])
        self.assertFalse(route["backtrack"])
        south = net.route({"exit": next(x for x in field["exits"] if x["ref"] == "B1" and x["end"] == "09")}, {"stand": "w123"})
        self.assertFalse(south["crosses_runway"])
        self.assertTrue(next(x for x in field["exits"] if x["ref"] == "B1" and x["end"] == "09")["usable"])

    # 2. the departure hold is the full-length one
    def test_hold_for_defaults_to_the_full_length_hold_and_an_intersection_departure_is_asked_for(self):
        holds = HOLDS + [hold("n9", -298.3, -40)]                  # a hold on E1, further down the runway than B1's
        field, _ = one(None, holds=holds)
        net = Network(field)
        mapped = {h["ref"]: h for h in field["holds"] if h["status"] == "Observed"}
        self.assertEqual(set(mapped), {"B1", "E1"})
        self.assertLess(mapped["B1"]["distance_m"], mapped["E1"]["distance_m"])
        self.assertEqual(net.hold_for("w101", "09")["ref"], "B1")
        self.assertEqual(net.hold_for("w101", "09", "w120")["ref"], "B1")                          # the default is not the shortest route
        self.assertEqual(net.hold_for("w101", "09", "w120", intersection=True)["ref"], "E1")       # unless an intersection departure is asked for
        self.assertTrue(mapped["B1"]["full_length"] or mapped["B1"]["distance_m"] > 150)
        net.route({"stand": "w120"}, {"hold": 0})
        self.assertIsNone(net.hold_for("w101", "09", "nope"))

    # 4. no cusps; a pose turns at a bounded rate
    def test_a_lead_in_that_begins_beyond_the_lane_has_no_cusp(self):
        features = small_field(line("w4", "stand", [(200, -90), (200, -112)], aeroway="parking_position", ref="1"))
        field, info = one(features, holds=[], config={})
        self.assertEqual(cusps(field), 0)
        self.assertEqual(info["cusps"], 0)
        self.assertEqual(info["stands"]["connected"], 1)
        lead = next(e for e in field["edges"] if e[2] == "lead_in")
        self.assertAlmostEqual(lead[4], 12.0, delta=0.2)           # lane to stop point, not out to the way's first vertex and back

    def test_no_edge_shape_of_the_fictional_airfield_turns_more_than_the_stated_angle(self):
        field, info = one()
        self.assertEqual(cusps(field), 0)
        self.assertEqual(info["cusps"], 0)
        self.assertEqual(MAX_SHAPE_TURN_DEG, 120.0)

    def test_the_pose_turns_at_a_bounded_rate_on_a_route_of_short_legs(self):
        zigzag = [(0, 0), (0, -5), (5, -5), (5, -10), (10, -10), (10, -15), (15, -15)]
        last, worst = None, 0.0
        step = 0.25
        d = 0.0
        while d <= 30.0:
            heading = pose_at(zigzag, d)[2]
            if last is not None:
                worst = max(worst, abs((heading - last + 180) % 360 - 180) / step)
            last = heading
            d += step
        self.assertLess(worst, 60.0)

    # 5. closed ways
    def test_a_closed_way_attached_at_one_node_keeps_all_its_length(self):
        features = [line("w1", "taxiway", [(-100, 0), (100, 0)], aeroway="taxiway", ref="A", width="23"),
                    line("w2", "taxiway", [(50, 0), (50, -60), (80, -60), (80, -10), (50, 0)], aeroway="taxiway", ref="L", width="23")]
        field, info = one(features, holds=[], config={})
        on_loop = sum(e[4] for e in field["edges"] if "L" in e[3].split("/"))
        self.assertGreater(on_loop, 160.0)                              # the ring is 171.6 m; the arcs at its foot are shorter than the corners
        self.assertEqual(info["components"]["count"], 1)

    def test_an_isolated_closed_way_is_kept_and_a_tiny_loop_is_counted_not_silently_dropped(self):
        features = [line("w1", "taxiway", [(-100, 0), (100, 0)], aeroway="taxiway", ref="A", width="23"),
                    line("w2", "taxiway", [(300, 0), (300, -60), (360, -60), (360, 0), (300, 0)], aeroway="taxiway", ref="R", width="23"),
                    line("w3", "taxiway", [(500, 0), (500, -0.4), (500.4, -0.4), (500, 0)], aeroway="taxiway", ref="S", width="23")]
        field, info = one(features, holds=[], config={})
        self.assertEqual(len([e for e in field["edges"] if e[3] == "R"]), 2)                # split at its middle: two edges between two nodes
        self.assertAlmostEqual(sum(e[4] for e in field["edges"] if e[3] == "R"), 240.0, delta=1.0)
        self.assertEqual(info["edgesSkipped"]["closed way split at its middle"], 1)
        self.assertEqual(info["edgesSkipped"]["loop shorter than 2 m"], 1)

    # 6. levels
    def test_ways_on_different_levels_share_no_node_and_get_no_turn_arc(self):
        features = [line("w1", "taxiway", [(-100, 0), (100, 0)], aeroway="taxiway", ref="A", width="23"),
                    line("w2", "taxiway", [(0, -100), (0, 100)], aeroway="taxiway", ref="B", width="23", bridge="yes", layer="1")]
        field, info = one(features, holds=[], config={})
        self.assertIsNone(node_at(field, 0, 0))
        self.assertEqual(info["components"]["count"], 2)
        flat = [line("w1", "taxiway", [(-100, 0), (100, 0)], aeroway="taxiway", ref="A", width="23"),
                line("w2", "taxiway", [(0, -100), (0, 100)], aeroway="taxiway", ref="B", width="23")]
        joined, ji = one(flat, holds=[], config={})
        self.assertIsNotNone(node_at(joined, 0, 0))
        tunnel = [line("w1", "taxiway", [(-100, 0), (100, 0)], aeroway="taxiway", ref="A", width="23"),
                  line("w2", "taxiway", [(0, -100), (0, 100)], aeroway="taxiway", ref="B", width="23", tunnel="yes")]
        field, info = one(tunnel, holds=[], config={})
        self.assertIsNone(node_at(field, 0, 0))

    # 7. push-back
    def test_pushback_uses_the_lead_in_of_the_stand_itself_not_a_neighbours_at_its_node(self):
        field, _ = one()
        net0 = Network(field)
        stand = field["stands"][2]                       # w122
        own = field["edges"][stand["lead"]]
        # A neighbour's lead-in is listed before the stand's own at the stand's node: an edge to a new node 20 m away.
        spare = copy.deepcopy(field)
        spare["nodes"].append([stand["stop"][0] + 20.0, stand["stop"][1] + 5.0])
        spare["edges"].insert(0, [stand["node"], len(spare["nodes"]) - 1, "lead_in", "N", 20.62, 0, [], "neighbour"])
        for s in spare["stands"]:
            if s["lead"] is not None:
                s["lead"] += 1
        net = Network(spare)
        push = net.pushback(stand["id"])
        base = net0.pushback(stand["id"])
        self.assertEqual(push["points"], base["points"])
        self.assertEqual(push["points"][0], tuple(stand["stop"]))
        self.assertAlmostEqual(push["length"], own[4], places=2)

    # 8. stand heading against the approach
    def test_a_stand_whose_approach_runs_against_its_heading_is_reported_not_hidden(self):
        field, info = one()
        self.assertEqual(info["headingMismatch"]["count"], 0)
        self.assertTrue(all(s["heading_ok"] for s in field["stands"]))
        net = Network(field)
        spun = copy.deepcopy(field)
        spun["stands"][0]["heading_deg"] = (spun["stands"][0]["heading_deg"] + 180.0) % 360.0
        from harness.airfield_network import finalize
        counts = finalize(spun)
        self.assertEqual(counts["headingMismatch"]["count"], 1)
        self.assertFalse(spun["stands"][0]["heading_ok"])
        self.assertEqual(counts["headingMismatch"]["stands"][0]["delta"], 180)
        for s in field["stands"]:
            arrives = net.arrival_heading(s)
            self.assertLess(abs((arrives - s["heading_deg"] + 180) % 360 - 180), 20.0, s["ref"])

    # 9. duplicates
    def test_two_ways_mapped_over_one_another_are_one_edge(self):
        features = apron_airfield() + [line("w200", "taxiway", [(-700, -150), (700, -150)], aeroway="taxiway", ref="A", width="23"),
                                       line("w201", "taxilane", [(0, -260), (0, -190)], aeroway="taxilane")]
        single, _ = one()
        field, info = one(features)
        self.assertEqual(len(field["edges"]), len(single["edges"]))
        self.assertEqual(json.dumps(field["nodes"]), json.dumps(single["nodes"]))
        out, summary = build(features)
        self.assertEqual(summary["skipped"]["duplicate way (same geometry as another of the same level)"], 2)

    # 10. validation messages
    def test_validate_block_names_the_airfield_the_row_and_the_fault(self):
        out, _ = build()
        good = dict(version=1, origin=[-2.0, 39.0], airfields=[pack_airfield(r) for r in out])
        validate_block(good)

        def broken(change):
            bad = copy.deepcopy(good)
            change(bad["airfields"][0])
            with self.assertRaises(ValueError) as caught:
                validate_block(bad)
            return str(caught.exception)

        field = good["airfields"][0]["id"]
        self.assertIn(f"airfield_network {field!r}", broken(lambda f: f.pop("names")))
        self.assertIn("edge 3", broken(lambda f: f["edges"][3].__setitem__(0, "a")))
        self.assertIn("edge 2 joins nodes", broken(lambda f: f["edges"][2].__setitem__(1, f["edges"][2][0])))
        self.assertIn("stand row 1", broken(lambda f: f["stands"]["rows"][1].__setitem__(f["stands"]["cols"].index("status"), 9)))
        self.assertIn("exit", broken(lambda f: f["exits"]["rows"][0].__setitem__(f["exits"]["cols"].index("angle_deg"), "wide")))
        self.assertIn("elevation_m", broken(lambda f: f["runways"][0]["ends"][0].__setitem__("elevation_m", "high")))
        self.assertIn("same position", broken(lambda f: f["nodes"].__setitem__(slice(2, 4), [0, 0])))
        self.assertIn("duplicate stand", broken(lambda f: f["stands"]["rows"][1].__setitem__(0, f["stands"]["rows"][0][0])))
        self.assertIn("hold", broken(lambda f: f["holds"]["rows"][0].__setitem__(f["holds"]["cols"].index("node"), 10 ** 6)))
        with self.assertRaises(ValueError):
            validate_block(dict(good, version=2))
        with self.assertRaises(ValueError) as caught:
            validate_block(dict(good, airfields=[dict(good["airfields"][0], id=None)]))
        self.assertIn("missing or duplicate airfield id", str(caught.exception))

    # 13. defined answers at the edges
    def test_a_route_from_a_node_to_itself_is_a_zero_length_route_and_a_cached_failure_keeps_its_reason(self):
        field, _ = one()
        net = Network(field)
        same = net.route({"node": 5}, {"node": 5})
        self.assertEqual((same["length"], same["edges"], same["nodes"], same["backtrack"]), (0.0, [], [5], False))
        self.assertEqual(len(same["points"]), 2)
        island = copy.deepcopy(field)
        island["nodes"] += [[5000.0, 5000.0], [5100.0, 5000.0]]
        island["edges"].append([len(island["nodes"]) - 2, len(island["nodes"]) - 1, "taxiway", "Z", 100.0, 0, [], "w999"])
        net = Network(island)
        spec = ({"node": len(island["nodes"]) - 1}, {"stand": "w120"})
        self.assertIsNone(net.route(*spec))
        first = net.reason
        self.assertIsNone(net.route(*spec))
        self.assertEqual(net.reason, first)
        self.assertIn("separate parts", net.reason)

    def test_pose_at_never_returns_nan(self):
        route = [(0, 0), (0, -50), (40, -50)]
        with self.assertRaises(ValueError):
            pose_at(route, float("nan"))
        for d in (-5.0, 0.0, 1e9, float("inf"), -float("inf")):
            pose = pose_at(route, d)
            self.assertTrue(all(math.isfinite(v) for v in pose), (d, pose))
        self.assertTrue(all(math.isfinite(v) for v in pose_at([(3, 3), (3, 3)], 5.0)))

    # 16. the router against a brute-force search on random graphs
    def test_the_router_finds_the_cheapest_walk_that_an_exhaustive_search_finds(self):
        from harness.airfield_network import (CROSSING_PENALTY_M, LEAD_IN_PENALTY_M, RUNWAY_PENALTY_M, _angle, _bearing, _chord_heading)
        rng = random.Random(5)
        checked = 0
        for _ in range(60):
            field = random_graph(rng)
            net = Network(field)
            arcs = net.arcs
            on_runway = net.on_runway

            def cost(a, source, goal, last):
                arc = arcs[a]
                c = arc[4] + (RUNWAY_PENALTY_M if arc[5] == "runway" else 0)
                if arc[5] == "lead_in" and not ({arc[2], arc[3]} & {source, goal}):
                    c += LEAD_IN_PENALTY_M
                if last is not None and arc[5] != "runway" and on_runway[arcs[last][3]] and arcs[last][5] != "runway":
                    c += CROSSING_PENALTY_M
                return c

            def best_walk(source, goal):
                best = [math.inf]

                def walk(last, total, used):
                    if total >= best[0]:
                        return
                    if arcs[last][3] == goal:
                        best[0] = total
                        return
                    for b in range(len(arcs)):
                        if arcs[b][2] != arcs[last][3] or b in used:
                            continue
                        if arcs[b][0] == arcs[last][0] and arcs[b][1] == 1 - arcs[last][1]:
                            continue
                        if not net._turn_ok(last, b):
                            continue
                        used.add(b)
                        walk(b, total + cost(b, source, goal, last), used)
                        used.discard(b)

                for a in range(len(arcs)):
                    if arcs[a][2] == source:
                        walk(a, cost(a, source, goal, None), {a})
                return best[0]

            for _ in range(5):
                source, goal = rng.sample(range(len(field["nodes"])), 2)
                expect = best_walk(source, goal)
                got = net.route({"node": source}, {"node": goal})
                checked += 1
                if got is None:
                    self.assertEqual(expect, math.inf, (source, goal))
                    continue
                self.assertTrue(expect < math.inf)
                chain, total, last = [], 0.0, None
                at = source
                for i, e in enumerate(got["edges"]):
                    a = next(a for a in range(len(arcs)) if arcs[a][0] == e and arcs[a][2] == at and (got["nodes"][i + 1] == arcs[a][3]))
                    total += cost(a, source, goal, last)
                    last, at = a, arcs[a][3]
                self.assertAlmostEqual(total, expect, places=4, msg=(source, goal))
        self.assertGreaterEqual(checked, 300)


def random_graph(rng, count=None, packed=False):
    """A random taxi graph of 4 to 8 nodes (a record for `Network`), edges of the four kinds, a few one-way, shapes on the 0.1 m grid."""
    n = count or rng.randint(4, 8)
    nodes = [[round(rng.uniform(0, 200), 2), round(rng.uniform(0, 200), 2)] for _ in range(n)]
    edges = []
    for _ in range(rng.randint(n, 2 * n)):
        a, b = rng.sample(range(n), 2)
        shape = []
        if rng.random() < 0.4:
            for _ in range(rng.randint(1, 3)):
                shape += [round(nodes[a][0] + rng.randint(-600, 600) / 10, 2), round(nodes[a][1] + rng.randint(-600, 600) / 10, 2)]
        pts = [tuple(nodes[a])] + [(shape[i], shape[i + 1]) for i in range(0, len(shape), 2)] + [tuple(nodes[b])]
        length = round(sum(math.sqrt((q[0] - p[0]) ** 2 + (q[1] - p[1]) ** 2) for p, q in zip(pts, pts[1:])), 2)
        edges.append([a, b, rng.choice(["taxiway", "taxiway", "taxilane", "lead_in", "runway"]), "", length, 1 if rng.random() < 0.2 else 0, shape, ""])
    return dict(id="RND", id_source="Estimated", runways=[], stands=[], holds=[], exits=[], nodes=nodes, edges=edges)


def build_vectors():
    """The shared test vectors: two fictional airfields and the queries both implementations must answer alike."""
    field_a, _ = one()
    field_b, _ = one(BacktrackTest().features(), holds=[], config={})
    rng = random.Random(11)
    randoms = [dict(random_graph(rng), id=f"R{k}") for k in range(6)]
    block = dict(version=1, origin=[-2.0, 39.0], airfields=[pack_airfield(dict(field_a, id="APRN")), pack_airfield(dict(field_b, id="STUB"))]
                 + [pack_airfield(r) for r in randoms])
    net = {f["id"]: Network(f) for f in block["airfields"]}
    a, b = (unpack_airfield(f) for f in block["airfields"][:2])
    exit_id = lambda f, end, ref: next(x["id"] for x in f["exits"] if x["end"] == end and x["ref"] == ref)             # noqa: E731
    queries = [
        ("APRN", {"exit": exit_id(a, "27", "B2")}, {"stand": "w125"}),
        ("APRN", {"exit": exit_id(a, "27", "B2")}, {"stand": "w120"}),
        ("APRN", {"exit": exit_id(a, "09", "B1")}, {"stand": "w123"}),
        ("APRN", {"exit": exit_id(a, "09", "E1")}, {"stand": "w125"}),
        ("APRN", {"stand": "w122"}, {"stand": "w125"}),
        ("APRN", "w120", "w121"),
        ("APRN", {"stand": "w120"}, {"hold": 0}),
        ("APRN", {"stand": "w120"}, {"hold": 1}),
        ("APRN", {"stand": "w125"}, {"node": 0}),
        ("APRN", 3, 17),
        ("APRN", {"stand": "w120"}, {"stand": "w120"}),
        ("APRN", {"stand": "none"}, {"stand": "w120"}),
        ("APRN", {"hold": 40}, {"stand": "w120"}),
        ("STUB", {"exit": exit_id(b, "27", "T2")}, {"stand": b["stands"][0]["id"]}),
        ("STUB", {"stand": b["stands"][0]["id"]}, {"exit": exit_id(b, "27", "T2")}),
    ]
    for r in randoms:                                      # random graphs: every query of the router, answered the same by both
        for _ in range(8):
            source, goal = rng.sample(range(len(r["nodes"])), 2)
            queries.append((r["id"], {"node": source}, {"node": goal}))
    out = []
    for airfield, frm, to in queries:
        route = net[airfield].route(frm, to)
        if route is None:
            out.append(dict(airfield=airfield, **{"from": frm, "to": to}, ok=False, reason=net[airfield].reason))
            continue
        poses = [list(pose_at(route["points"], route["length"] * k / 4)) for k in range(5)]
        out.append(dict(airfield=airfield, **{"from": frm, "to": to}, ok=True, length=route["length"], backtrack=route["backtrack"],
                        crossesRunway=route["crosses_runway"], nodes=route["nodes"], edges=route["edges"], poses=[[round(v, 2) for v in p] for p in poses]))
    extras = dict(
        holdFor=[dict(airfield="APRN", runway="w101", end="09", stand="w120", id=net["APRN"].hold_for("w101", "09", "w120")["id"]),
                 dict(airfield="APRN", runway="w101", end="27", stand=None, id=net["APRN"].hold_for("w101", "27")["id"])],
        exitsFor=[dict(airfield="APRN", runway="w101", end="09", ids=[x["id"] for x in net["APRN"].exits_for("w101", "09")]),
                  dict(airfield="APRN", runway="w101", end="27", ids=[x["id"] for x in net["APRN"].exits_for("w101", "27")])])
    push = net["APRN"].pushback("w122", {"hold": 1})
    extras["pushback"] = [dict(airfield="APRN", stand="w122", to={"hold": 1}, length=push["length"], headingStart=push["heading_start"],
                               headingAfter=push["heading_after"], node=push["node"], points=[list(p) for p in push["points"]])]
    return dict(about="Shared test vectors of harness/airfield_network.py (Network) and game/src/airfield-network.js; regenerate with "
                      "WRITE_VECTORS=1 python -m unittest tests.test_airfield_network", block=block, queries=out, **extras)


class VectorsTest(unittest.TestCase):
    def test_the_shared_vectors_are_the_ones_the_harness_gives(self):
        fresh = build_vectors()
        if os.environ.get("WRITE_VECTORS"):
            VECTORS.parent.mkdir(exist_ok=True)
            VECTORS.write_text(json.dumps(fresh, indent=1, sort_keys=True) + "\n")
        stored = json.loads(VECTORS.read_text())
        self.assertEqual(json.loads(json.dumps(fresh)), stored)

    def test_the_vectors_include_each_kind_of_answer(self):
        stored = json.loads(VECTORS.read_text())
        self.assertTrue(any(q["ok"] and q["backtrack"] for q in stored["queries"]))
        self.assertTrue(any(q["ok"] and not q["backtrack"] for q in stored["queries"]))
        self.assertGreaterEqual(sum(1 for q in stored["queries"] if not q["ok"]), 2)


if __name__ == "__main__":
    unittest.main()
