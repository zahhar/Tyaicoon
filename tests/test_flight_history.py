# SPDX-License-Identifier: GPL-3.0-or-later
"""Malformed readsb trace and local coverage regression tests."""

import io
import json
import tarfile
import unittest
from contextlib import contextmanager
from datetime import UTC, date, datetime
from unittest.mock import patch
from zoneinfo import ZoneInfo

from harness.flight_history import _traces, observations, read_points


def trace(**extra):
    return dict(
        timestamp=1736121600,
        icao="abc123",
        t="A320",
        trace=[
            [3600, 45, 10, "ground", 10, 90, 0, 0, {"flight": "ZZZ42"}],
            [7200, 45, 10, 500, 100, 90, 0, 0, None],
        ],
        **extra,
    )


def archive(rows):
    stream = io.BytesIO()
    with tarfile.open(fileobj=stream, mode="w") as tar:
        for i, row in enumerate(rows):
            raw = row if isinstance(row, bytes) else json.dumps(row).encode()
            info = tarfile.TarInfo(f"traces/trace_{i}.json")
            info.size = len(raw)
            tar.addfile(info, io.BytesIO(raw))
    stream.seek(0)
    return stream


class FlightHistoryTest(unittest.TestCase):
    def test_bad_headers_and_flags_are_rejected(self):
        missing = trace()
        del missing["timestamp"]
        bad_position = trace()
        bad_position["trace"][1][6] = "2"
        for row in (missing, trace(dbFlags="8"), trace(dbFlags=-1), bad_position, [], {}):
            with self.subTest(row=row), self.assertRaises(ValueError):
                list(read_points(row, (10, 45), 0, 2e9))

    def test_archive_skips_and_counts_bad_traces(self):
        missing = trace()
        del missing["timestamp"]
        stats = dict(traces=0, nearby_traces=0, bad_traces=0)
        rows = [missing, trace(dbFlags="8"), b"broken json", trace()]
        result = list(_traces(archive(rows), (10, 45), 0, 2e9, stats))
        self.assertEqual(len(result), 1)
        self.assertEqual(stats, dict(traces=4, nearby_traces=1, bad_traces=3))

    def test_description_and_category_follow_trace_updates(self):
        row = trace()
        row["desc"] = "Eurocopter helicopter"
        row["category"] = "A7"
        row["trace"][1][8] = {"desc": "Helicopter", "category": "A7"}
        points = list(read_points(row, (10, 45), 0, 2e9))
        self.assertEqual(points[0]["description"], "EUROCOPTER HELICOPTER")
        self.assertEqual(points[1]["description"], "HELICOPTER")
        self.assertEqual(points[1]["category"], "A7")

    def test_hours_include_airborne_and_ground_reports_in_local_zone(self):
        day = date(2025, 1, 6)
        row = trace()
        row["timestamp"] = datetime(2025, 1, 6, tzinfo=UTC).timestamp()

        @contextmanager
        def open_day(*args):
            yield archive([row, trace(dbFlags="bad")])

        airport = dict(reference_point=dict(value=[10, 45]), runways=[])
        with (
            patch(
                "harness.flight_history.flight_archive.manifest", return_value=dict(url="fixture", bytes=1)
            ),
            patch("harness.flight_history.flight_archive.open_day", open_day),
        ):
            _, sources = observations(
                airport, [day], None, row["timestamp"], row["timestamp"] + 86400, ZoneInfo("Europe/Paris")
            )
        self.assertEqual(sources[0]["local_hours_with_reports"], {"2025-01-06": [2, 3]})
        self.assertEqual(sources[0]["local_days_with_ground_reports"], ["2025-01-06"])
        self.assertEqual(sources[0]["bad_traces"], 1)


if __name__ == "__main__":
    unittest.main()
