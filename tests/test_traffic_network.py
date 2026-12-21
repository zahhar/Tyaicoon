# SPDX-License-Identifier: GPL-3.0-or-later
import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock

from harness.traffic_network import _classify_control, access_only_exits, apply_signal_plans, compile_network


class NetworkTest(unittest.TestCase):
    def test_external_sign_codes_have_the_same_meaning_as_generic_tags(self):
        for code, tag, result in [("LT:204", "stop", "stop"), ("LT:203", "give_way", "yield")]:
            for value in (code, tag):
                self.assertEqual(_classify_control({"kind": "sign", "code": value}), result)

    def setUp(self):
        self.bbox = [5.0, 53.0, 5.1, 53.1]
        self.vertices = {
            1: (5.01, 53.01),
            2: (5.02, 53.01),
            3: (5.03, 53.01),
            4: (5.02, 53.02),
            5: (5.02, 53.0),
            6: (5.04, 53.01),
            7: (5.02, 53.01),
            8: (5.02, 53.03),
            9: (5.02, 53.015),
            10: (5.05, 53.02),
        }
        self.edges = [
            [10, 4, 0, [1, 2]],
            [11, 4, 0, [2, 3, 6]],
            [12, 4, 0, [2, 4]],
            [13, 4, 0, [2, 5]],
            [14, 4, 0, [7, 8]],
            [15, 1, 1, [9, 4]],
        ]
        self.features = [
            dict(
                id=f"road-{way}",
                properties=dict(kind="road", osmId=way, highway="secondary", motorDirections=[True, False]),
                geometry=dict(type="LineString", coordinates=[self.vertices[n] for n in refs]),
            )
            for way, _, _, refs in self.edges
        ]

    def point(self, ref, kind, **properties):
        return dict(
            id=f"{kind}-{ref}",
            properties=dict(kind=kind, osmId=ref, **properties),
            geometry=dict(type="Point", coordinates=self.vertices[ref]),
        )

    def compile(self, *points, **options):
        return compile_network(
            self.bbox,
            self.vertices,
            self.edges,
            options.pop("rules", []),
            options.pop("barriers", {}),
            self.features + list(points),
            **options,
        )

    def test_import_controller_program_with_receipt_and_synthetic_fallback(self):
        traffic = self.compile(self.point(2, "regulated"))
        key = traffic["controls"][0]["controller"]
        with TemporaryDirectory() as folder:
            path = Path(folder) / "plans.json"
            path.write_text(json.dumps({key: {"mode": "flashing"}, "outside": {"mode": "off"}}))
            context = Mock()
            context.config = {
                "traffic_signal_plans": dict(
                    key="traffic/plans.json",
                    url="https://example.test/plans",
                    period="2026-12-04",
                    publisher="Fixture",
                    terms="Synthetic test data",
                )
            }
            context.fetch.return_value = path
            apply_signal_plans(context, traffic)
            context.fetch.assert_called_once_with("traffic/plans.json", "https://example.test/plans")
            self.assertEqual(traffic["signalPlans"], {key: {"mode": "flashing"}})
            receipt = traffic["provenance"]["phasePlans"]
            self.assertEqual((receipt["matched"], receipt["supplied"]), (1, 2))
            self.assertEqual(len(receipt["sha256"]), 64)

    def test_graph_uses_shared_nodes_and_obeys_explicit_turn_rule(self):
        rules = [dict(id=20, modes=4, via=2, ways=[10, 13], rule="only_right_turn")]
        traffic = self.compile(rules=rules)
        incoming = {lane["id"] for lane in traffic["lanes"] if lane["way"] == 10}
        outgoing = {lane["id"] for lane in traffic["lanes"] if lane["way"] == 13}
        moves = [m for m in traffic["movements"] if m["from"] in incoming]
        self.assertEqual({m["to"] for m in moves}, outgoing)
        self.assertEqual({m["turn"] for m in moves}, {"right"})
        self.assertNotIn(15, {lane["way"] for lane in traffic["lanes"]})
        self.assertEqual(traffic["turnRestrictions"], rules)
        self.assertFalse(any(m["via"] == 7 for m in traffic["movements"]))

    def test_crossing_needs_topological_connection_and_splits_lane(self):
        traffic = self.compile(
            self.point(2, "regulated"), self.point(3, "crossing"), self.point(9, "crossing")
        )
        signal = traffic["controls"][0]
        self.assertEqual(signal["kind"], "signal")
        self.assertEqual(len(signal["lanes"]), 1)
        self.assertEqual(traffic["stats"]["boundCrossings"], 1)
        crossed = next(m for m in traffic["movements"] if m["via"] == 3)
        self.assertEqual(crossed["crossings"], ["crossing-3"])
        self.assertTrue(any(m.get("control") == signal["id"] for m in traffic["movements"]))

    def test_unresolved_or_ambiguous_sign_does_not_change_movements(self):
        self.edges[3] = [13, 4, 4, [2, 5]]
        self.features[3]["properties"]["motorDirections"] = [True, True]
        traffic = self.compile(
            self.point(2, "sign", code="give_way", direction="both"),
            self.point(3, "sign", code="stop", direction="Unknown"),
        )
        self.assertTrue(all(not c["lanes"] for c in traffic["controls"]))

    def test_bridge_centerline_is_drivable_and_keeps_its_deck(self):
        self.features[0]["properties"].update(kind="bridge", bridge=True, deck_outline_id="deck")
        traffic = self.compile()
        approach = next(l for l in traffic["lanes"] if l["way"] == 10)
        self.assertEqual(approach["deck"], "deck")
        self.assertTrue(any(m["from"] == approach["id"] for m in traffic["movements"]))

    def test_right_turn_markings_allow_upstream_cross_way_continuation(self):
        traffic = self.compile(
            self.point(2, "crossing"),
            edge_metadata={10: {"turn:lanes": "right"}, 11: {"turn:lanes": "right"}},
        )
        lanes = {lane["id"]: lane for lane in traffic["lanes"]}
        departing_10 = [m for m in traffic["movements"] if lanes[m["from"]]["way"] == 10]
        self.assertEqual({lanes[m["to"]]["way"] for m in departing_10}, {13})
        self.edges = [row for row in self.edges if row[0] not in {12, 13}]
        traffic = self.compile(
            self.point(2, "crossing"),
            edge_metadata={10: {"turn:lanes": "right"}, 11: {"turn:lanes": "right"}},
        )
        lanes = {lane["id"]: lane for lane in traffic["lanes"]}
        self.assertTrue(
            any(lanes[m["from"]]["way"] == 10 and lanes[m["to"]]["way"] == 11 for m in traffic["movements"])
        )

    def test_markings_and_lane_speed_preserve_evidence(self):
        self.features[0]["properties"].update(lanes=2, width=6, maxspeed="40")
        traffic = self.compile(edge_metadata={10: {"turn:lanes": "left|through;right"}})
        lanes = [l for l in traffic["lanes"] if l["way"] == 10]
        self.assertEqual([l["speedKph"] for l in lanes], [40, 40])
        self.assertEqual([l["offsetM"] for l in lanes], [-1.5, 1.5])
        self.assertEqual([l["speedEvidence"] for l in lanes], ["Observed", "Observed"])
        self.assertEqual({m["turn"] for m in traffic["movements"] if m["from"] == lanes[0]["id"]}, {"left"})
        self.assertEqual(
            {m["turn"] for m in traffic["movements"] if m["from"] == lanes[1]["id"]}, {"through", "right"}
        )

    def test_counted_bus_lane_is_transit_with_derived_evidence(self):
        self.features[0]["properties"].update(lanes=2, width=6.4, transitLanes=[1], transitLanesFromCount=[1])
        lanes = sorted((l for l in self.compile()["lanes"] if l["way"] == 10), key=lambda l: l["order"])
        self.assertEqual(
            [(l["offsetM"], l.get("transit", False)) for l in lanes], [(-1.6, False), (1.6, True)]
        )
        self.assertIn("Derived", lanes[1]["transitEvidence"])
        self.assertNotIn("transitEvidence", lanes[0])
        # A lane array is mapped evidence: transit without the derived note.
        self.features[0]["properties"].update(transitLanesFromCount=[])
        mapped = [l for l in self.compile()["lanes"] if l["way"] == 10 and l.get("transit")]
        self.assertEqual([("transitEvidence" in l) for l in mapped], [False])

    def test_contraflow_bus_lane_is_not_a_general_lane(self):
        # have one lane, on the right half of the carriageway; the other half is the trolleybuses' contraflow lane.
        self.features[0]["properties"].update(lanes=2, width=6.4)
        traffic = self.compile(
            edge_metadata={10: {"oneway": "yes", "lanes:forward": "1", "lanes:backward": "1"}}
        )
        lanes = [l for l in traffic["lanes"] if l["way"] == 10]
        self.assertEqual([(l["direction"], l["offsetM"]) for l in lanes], [("forward", 1.6)])
        # Without the directional counts every lane of a one-way road is a general lane, as before.
        traffic = self.compile(edge_metadata={10: {"oneway": "yes"}})
        self.assertEqual([l["offsetM"] for l in traffic["lanes"] if l["way"] == 10], [-1.6, 1.6])
        self.features[0]["properties"].update(contraflowBusLanes=1)
        traffic = self.compile(edge_metadata={10: {"oneway": "yes"}})
        self.assertEqual([l["offsetM"] for l in traffic["lanes"] if l["way"] == 10], [1.6])

    def test_local_access_classification_preserves_residential_routes_and_restrictions(self):
        # A residential spur from a main road is local access; a loop remains
        # available as an ordinary residential route, and explicit private access
        # stays attached to the observed lane.
        self.edges.extend([[20, 4, 0, [4, 10]], [21, 4, 0, [8, 9]]])
        self.features.extend(
            [
                dict(
                    id="road-20",
                    properties=dict(
                        kind="road", osmId=20, highway="residential", motorDirections=[True, False]
                    ),
                    geometry=dict(type="LineString", coordinates=[self.vertices[n] for n in [4, 10]]),
                ),
                dict(
                    id="road-21",
                    properties=dict(kind="road", osmId=21, highway="service", motorDirections=[True, False]),
                    geometry=dict(type="LineString", coordinates=[self.vertices[n] for n in [8, 9]]),
                ),
            ]
        )
        traffic = self.compile(edge_metadata={21: {"access": "private"}})
        roles = {lane["way"]: lane["trafficRole"] for lane in traffic["lanes"]}
        self.assertEqual(roles[20], "local-access")
        self.assertEqual(roles[21], "restricted-access")
        restricted = next(lane for lane in traffic["lanes"] if lane["way"] == 21)
        self.assertEqual(restricted["access"], "private")

    def test_connected_residential_corridor_remains_local_through(self):
        self.edges.extend([[20, 4, 0, [1, 3]]])
        self.features.append(
            dict(
                id="road-20",
                properties=dict(kind="road", osmId=20, highway="residential", motorDirections=[True, False]),
                geometry=dict(type="LineString", coordinates=[self.vertices[n] for n in [1, 3]]),
            )
        )
        traffic = self.compile()
        lane = next(lane for lane in traffic["lanes"] if lane["way"] == 20)
        self.assertEqual(lane["trafficRole"], "local-through")

    def test_midway_junction_prunes_only_the_terminal_residential_segment(self):
        self.edges.extend([[20, 4, 0, [4, 3, 10]]])
        self.features.append(
            dict(
                id="road-20",
                properties=dict(kind="road", osmId=20, highway="residential", motorDirections=[True, False]),
                geometry=dict(type="LineString", coordinates=[self.vertices[n] for n in [4, 3, 10]]),
            )
        )
        traffic = self.compile()
        roles = {
            tuple(lane["coordinates"]): lane["trafficRole"]
            for lane in traffic["lanes"]
            if lane["way"] == 20 and lane["direction"] == "forward"
        }
        self.assertIn("local-through", roles.values())
        self.assertIn("local-access", roles.values())

    def test_scene_boundary_prevents_false_cul_de_sac_classification(self):
        self.vertices[10] = (5.05, 53.02)
        self.edges.extend([[20, 4, 0, [4, 10]]])
        self.features.append(
            dict(
                id="road-20",
                properties=dict(kind="road", osmId=20, highway="residential", motorDirections=[True, False]),
                geometry=dict(type="LineString", coordinates=[self.vertices[n] for n in [4, 10]]),
            )
        )
        from shapely.geometry import box

        traffic = self.compile(coverage=box(5.0, 53.0, 5.05, 53.1))
        lane = next(lane for lane in traffic["lanes"] if lane["way"] == 20)
        self.assertEqual(lane["trafficRole"], "local-through")


if __name__ == "__main__":
    unittest.main()


class DeckWidthTest(unittest.TestCase):
    setUp, point, compile = NetworkTest.setUp, NetworkTest.point, NetworkTest.compile

    def test_a_way_on_a_landmark_deck_lays_its_lanes_across_the_decks_carriageway(self):
        # Example bridge: the deck ways are tagged width=24, lanes=5 (the whole deck with its walkways); the landmark
        # draws a 16.5 m carriageway. Lanes from the OSM width sit 4.8 m apart (outer centre 9.6 m off the way, a
        # 2.55 m body 2.6 m beyond the drawn edge); from the deck they sit 3.3 m apart, centres 0, 3.3 and 6.6 m.
        from harness.traffic_network import landmark_deck_widths

        configs = [
            (
                "sample",
                {
                    "landmarks": [
                        {
                            "id": "river-span",
                            "osm_bridge_way": "11",
                            "road_deck": {
                                "additional_ways": ["10"],
                                "walkways": [],
                                "carriageway_width_m": 16.5,
                            },
                        }
                    ]
                },
            )
        ]
        widths = landmark_deck_widths(configs)
        self.assertEqual(widths[11][0], 16.5)
        self.assertIn("sample.json river-span road_deck", widths[10][1])
        for f in self.features:
            if f["properties"]["osmId"] in (10, 11):
                f["properties"].update(width=24.0, lanes=5, motorDirections=[True, True])
        self.edges = [[w, 4, 4, refs] if w in (10, 11) else [w, f, b, refs] for w, f, b, refs in self.edges]
        before = {abs(l["offsetM"]) for l in self.compile()["lanes"] if l["way"] == 11}
        after = {
            abs(l["offsetM"]) for l in self.compile(deck_widths_by_way=widths)["lanes"] if l["way"] == 11
        }
        self.assertEqual(sorted(before), [0.0, 4.8, 9.6])
        self.assertEqual(sorted(after), [0.0, 3.3, 6.6])
        self.assertLess(max(after) + 2.55 / 2, 16.5 / 2)  # the outer body inside the drawn carriageway
        # a way not on a deck keeps its own width
        other = {
            abs(l["offsetM"]) for l in self.compile(deck_widths_by_way=widths)["lanes"] if l["way"] == 12
        }
        self.assertEqual(other, {abs(l["offsetM"]) for l in self.compile()["lanes"] if l["way"] == 12})

    def test_a_deck_wider_than_the_mapped_carriageway_moves_no_lane_outward(self):
        for f in self.features:
            if f["properties"]["osmId"] == 12:
                f["properties"].update(width=9.6, lanes=3)
        plain = {abs(l["offsetM"]) for l in self.compile()["lanes"] if l["way"] == 12}
        wide = {
            abs(l["offsetM"])
            for l in self.compile(
                deck_widths_by_way={
                    12: (10.5, "test"),
                }
            )["lanes"]
            if l["way"] == 12
        }
        self.assertEqual(plain, wide)


class DrivewayTest(unittest.TestCase):
    """A fictional one-way road with two lanes marked `through|right` for the junction with a side street (103). A
    driveway joins it 70 m before that junction (102). The markings describe the junction, not the driveway (#45)."""

    vertices = {101: (5.01, 53.05), 102: (5.02, 53.05), 103: (5.021, 53.05), 104: (5.03, 53.05),
                105: (5.02, 53.049), 106: (5.021, 53.04)}

    def compile(self, rules=(), roads=None):
        roads = roads or [(30, "secondary", [101, 102, 103, 104], [True, False], dict(lanes=2, width=6)),
                          (31, "service", [102, 105], [True, True], {}),
                          (32, "secondary", [103, 106], [True, True], {})]
        features = [dict(id=f"road-{way}", geometry=dict(type="LineString", coordinates=[self.vertices[n] for n in refs]),
                         properties=dict(kind="road", osmId=way, highway=highway, motorDirections=directions, **extra))
                    for way, highway, refs, directions, extra in roads]
        edges = [[way, 4, 0, refs] for way, _, refs, _, _ in roads]
        return compile_network([5.0, 53.0, 5.1, 53.1], self.vertices, edges, list(rules), {}, features,
                               edge_metadata={30: {"turn:lanes": "through|right"}})

    def moves(self, traffic, node):
        lanes = {lane["id"]: lane for lane in traffic["lanes"]}
        out = {}
        for m in traffic["movements"]:
            a, b = lanes[m["from"]], lanes[m["to"]]
            if a["way"] == 30 and a["to"] == node:
                out.setdefault(a["order"], set()).add((b["way"], m["turn"]))
        return out

    def test_a_marked_lane_keeps_its_street_past_a_driveway(self):
        traffic = self.compile()
        self.assertEqual(next(l for l in traffic["lanes"] if l["way"] == 31)["trafficRole"], "local-access")
        at_driveway = self.moves(traffic, 102)
        # The lane marked `through` goes on; the one marked `right` goes on or turns into the driveway.
        self.assertEqual(at_driveway[0], {(30, "through")})
        self.assertEqual(at_driveway[1], {(30, "through"), (31, "right")})
        # At the junction the markings hold: the right lane turns only right.
        self.assertEqual(self.moves(traffic, 103), {0: {(30, "through")}, 1: {(32, "right")}})
        self.assertEqual(access_only_exits(traffic["lanes"], traffic["movements"]), [])

    def test_an_explicit_restriction_still_sends_the_lane_into_the_driveway_and_is_listed(self):
        traffic = self.compile([dict(id=40, modes=4, via=102, ways=[30, 31], rule="only_right_turn")])
        self.assertEqual(self.moves(traffic, 102), {1: {(31, "right")}})
        listed = access_only_exits(traffic["lanes"], traffic["movements"])
        self.assertEqual([(r["way"], r["node"], r["to"]) for r in listed], [(30, 102, [31])])

    def test_a_marked_lane_onto_another_road_with_fewer_lanes_stays_turn_only(self):
        # The review's case in #74: way 30 ends at 102; straight on is another road with one lane, and the right turn
        # is a residential dead end (local access). Nothing shows the right lane going on, so its marking holds.
        traffic = self.compile(roads=[(30, "secondary", [101, 102], [True, False], dict(lanes=2, width=6)),
                                      (32, "secondary", [102, 104], [True, False], dict(lanes=1, width=3.5)),
                                      (31, "residential", [102, 105], [True, True], {})])
        self.assertEqual(next(l for l in traffic["lanes"] if l["way"] == 31)["trafficRole"], "local-access")
        self.assertEqual(self.moves(traffic, 102), {0: {(32, "through")}, 1: {(31, "right")}})
