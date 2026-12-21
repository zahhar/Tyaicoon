# SPDX-License-Identifier: GPL-3.0-or-later
import unittest

from harness.geo import NorthFrame
from harness.transit_corridors import check_service, corridor, splice


class TransitCorridorsTests(unittest.TestCase):
    def setUp(self):
        self.a, self.b, self.c, self.d = [[0.0001 * i, 0] for i in range(4)]
        self.frame = NorthFrame(0, 0)
        self.spec = dict(name="test", ways=[1, -2], start=self.a, end=self.c)
        self.ways = {
            1: dict(geometry=dict(coordinates=[self.a, self.b]), properties={"oneway": "yes"}),
            2: dict(geometry=dict(coordinates=[self.c, self.b]), properties={}),
        }

    def test_exact_join_and_distance(self):
        path = corridor(self.ways, self.spec)
        self.assertEqual(path, [self.a, self.b, self.c])
        updated, audit = splice(
            self.frame, [[*self.a, 0], [0.0001, 0.00004, 12], [*self.c, 24], [*self.d, 35]], self.spec, path
        )
        self.assertEqual([p[:2] for p in updated], [self.a, self.b, self.c, self.d])
        self.assertTrue(all(b[2] > a[2] for a, b in zip(updated, updated[1:])))
        self.assertEqual(audit["to_m"], 24)
        self.assertLess(audit["delta_m"], 0)

    def test_one_way_and_disconnected_chain(self):
        self.ways[2]["properties"]["oneway"] = "yes"
        with self.assertRaisesRegex(ValueError, "one-way"):
            corridor(self.ways, self.spec)
        self.ways[2]["geometry"]["coordinates"] = [self.c, self.d]
        with self.assertRaisesRegex(ValueError, "junction"):
            corridor(self.ways, self.spec)

    def test_missing_and_ambiguous_endpoints(self):
        for line in ([self.a, self.b, self.d], [self.a, self.b, self.a, self.c]):
            with self.assertRaises(ValueError):
                splice(self.frame, [[*p, i] for i, p in enumerate(line)], self.spec, [self.a, self.c])

    def test_call_order_is_preserved(self):
        pattern = dict(shape="s", stops=["a", "c"], matches=[[0, 0], [22, 0]])
        service = dict(stops={}, trips=[], patterns=[pattern], shapes={"s": [[*self.a, 0], [*self.c, 22]]})
        self.assertEqual(check_service(service, service, {"s"}, self.frame), 2)
        for bad in [dict(matches=[[11, 0], [3, 0]]), dict(matches=[None, [22, 0]]), dict(stops=["c", "a"])]:
            with self.assertRaises(ValueError):
                check_service(service, dict(service, patterns=[dict(pattern, **bad)]), {"s"}, self.frame)

    def test_closed_way_returns_to_shared_node(self):
        south, north = [0.0002, -0.0002], [0.0002, 0.0002]
        self.ways[3] = dict(
            geometry=dict(coordinates=[self.b, south, north, self.b]), properties={"oneway": "yes"}
        )
        spec = dict(self.spec, ways=[1, 3, -2])
        self.assertEqual(corridor(self.ways, spec), [self.a, self.b, south, north, self.b, self.c])
        with self.assertRaisesRegex(ValueError, "one-way"):
            corridor(self.ways, dict(spec, ways=[1, -3, -2]))

    def test_reviewed_turn_must_stay_local(self):
        spec = dict(self.spec, start=self.b, end=self.b, ways=[2], turn=[self.c])
        self.assertEqual(corridor(self.ways, spec), [self.b, self.c, self.b])
        with self.assertRaisesRegex(ValueError, "envelope"):
            corridor(self.ways, dict(spec, turn=[[1, 1]]))
        with self.assertRaisesRegex(ValueError, "two-way"):
            corridor(self.ways, dict(spec, ways=[1]))

    def test_recover_unmatched_stop_but_never_drop_one(self):
        pattern = dict(shape="s", stops=["a", "c"], matches=[None, [22, 0]])
        old = dict(stops={}, trips=[], patterns=[pattern], shapes={"s": [[*self.a, 0], [*self.c, 22]]})
        new = dict(old, patterns=[dict(pattern, matches=[[0, 0], [22, 0]])])
        self.assertEqual(check_service(old, new, {"s"}, self.frame), 2)
        with self.assertRaises(ValueError):
            check_service(new, old, {"s"}, self.frame)
        with self.assertRaises(ValueError):
            check_service(
                old, dict(new, patterns=[dict(pattern, matches=[[0, 0], [23, 0]])]), {"s"}, self.frame
            )
