# SPDX-License-Identifier: GPL-3.0-or-later
"""Exercise the same junction check on a small, generated road and timetable."""

import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from harness.junction_review import check
from harness.transit_junctions import GAME_BODIES, shape_hash, trolleybus_shapes


class JunctionReviewTest(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        points = [[0, 0, 0], [0.0001, 0, 11.13]]
        ring = [[-0.001, -0.001], [0.001, -0.001], [0.001, 0.001], [-0.001, 0.001]]
        (self.root / "scene.json").write_text(
            json.dumps({"tiles": [], "liveTransit": {"file": "schedule.json"}})
        )
        (self.root / "network.json").write_text(json.dumps({"lanes": [{"id": "1:a", "to": 8}]}))
        self.transit = dict(
            shapes={"loop": points}, patterns=[{"shape": "loop"}], trips=[["run", "A", "bus", "Pier", 0, []]]
        )
        self.connector = {
            "id": "a",
            "from": "1:a",
            "to": "2:b",
            "points": points,
            "status": "ok",
            "radiusM": None,
            "envelope": {key: ring for key in GAME_BODIES},
        }
        self.junction = dict(
            nodes=[8], area={"ring": ring}, approaches=[{"lane": "1:a", "source": "derived"}]
        )
        self.data = dict(
            network="network.json",
            connectors=[self.connector],
            junctions=[self.junction],
            sequences={"loop": [[1, "forward", 0, 6], [2, "forward", 6, 11.13]]},
            shapeHashes={"loop": shape_hash(points)},
        )

    def review(self):
        (self.root / "schedule.json").write_text(json.dumps(self.transit))
        return check(self.root, self.data, log=lambda line: None)

    def test_stale_timetable(self):
        self.data["shapeHashes"]["loop"] = "stale"
        self.assertFalse(self.review()[0])
        self.transit["shapes"].clear()
        self.assertFalse(self.review()[0])

    def test_missing_stop_line(self):
        passed, figures = self.review()
        self.assertTrue(passed)
        self.assertEqual(figures["corners_outside"], 0)
        self.junction["approaches"].clear()
        self.assertFalse(self.review()[0])

    def test_rig_must_fit_the_envelope(self):
        self.connector["envelope"]["18"] = [[0, 0], [0.0001, 0], [0.0001, 0.0001]]
        passed, figures = self.review()
        self.assertFalse(passed)
        self.assertGreater(figures["corners_outside"], 0)

    def test_wire_check_uses_trip_mode_and_optional_host_marker(self):
        self.assertEqual(trolleybus_shapes(self.transit, marker="oo"), {"loop"})
        self.assertEqual(trolleybus_shapes(self.transit), set())
        self.transit["trips"][0][2] = "trolleybus"
        self.assertFalse(self.review()[0])
        self.connector["trolleyWire"] = True
        self.assertTrue(self.review()[0])
