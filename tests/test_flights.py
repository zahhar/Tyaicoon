# SPDX-License-Identifier: GPL-3.0-or-later
"""End-to-end offline fixtures. All locations, calls and operator codes are fictional."""

import gzip
import io
import json
import tarfile
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from harness import flight_archive, municipal
from harness.flight_history import read_points
from harness.flights import _clean, local_window, path_profiles


def trace(day, start=36000, call="ZZZ42"):
    points = []
    for i, (lon, alt) in enumerate([(9.97, 750), (9.98, 550), (9.99, 290), (10.001, "ground")]):
        points.append([start + 10 * i, 45, lon, alt, 140, 90, 0, -900, {"flight": call} if i == 0 else None])
    return {
        "timestamp": datetime(day.year, day.month, day.day, tzinfo=UTC).timestamp(),
        "icao": "abc123",
        "r": "AB-TEST",
        "t": "T123",
        "trace": points,
    }


class FlightTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.day = date(2025, 1, 6)
        self.week = self.root / "flights.json"
        self.ref = self.root / "flights-reference.json"
        self.inventory = self.root / "airports.json"

        def end(name, lon, heading):
            return dict(
                designator=dict(value=name),
                threshold=dict(value=[lon, 45]),
                true_heading_deg=dict(value=heading),
            )

        airport = dict(
            icao=dict(value="ZZZZ"),
            elevation_m=dict(value=0),
            reference_point=dict(value=[10, 45]),
            runways=[dict(ends=[end("09", 10, 90), end("27", 10.03, 270)])],
        )
        self.inventory.write_text(json.dumps({"version": 1, "airports": [airport]}))
        self.base = [
            "flights",
            str(Path(__file__).resolve().parents[1] / "examples" / "harbor" / "area.json"),
            "--airport",
            "ZZZZ",
            "--airports",
            str(self.inventory),
            "--cache",
            str(self.root / "cache"),
            "--from",
            str(self.day),
            "--to",
            str(self.day),
        ]

    def archive(self, day, records):
        tag = flight_archive._tag(day)
        name = tag + ".tar"
        body = io.BytesIO()
        with tarfile.open(fileobj=body, mode="w") as tar:
            for i, record in enumerate(records):
                raw = gzip.compress(json.dumps(record).encode())
                info = tarfile.TarInfo(f"./traces/00/trace_full_{i}.json")
                info.size = len(raw)
                tar.addfile(info, io.BytesIO(raw))
        folder = self.root / "cache" / str(day)
        folder.mkdir(parents=True)
        (folder / name).write_bytes(body.getvalue())
        prefix = "https://github.com/adsblol/globe_history_2025/releases/"
        size = len(body.getvalue())
        meta = dict(
            date=str(day),
            repo="globe_history_2025",
            license="ODbL-1.0",
            url=prefix + "tag/" + tag,
            bytes=size,
            parts=[dict(name=name, bytes=size, url=prefix + "download/" + tag + "/" + name)],
        )
        (folder / "manifest.json").write_text(json.dumps(meta))

    def run_cli(self, args, fail=False):
        output = io.StringIO()
        with (
            redirect_stdout(output),
            redirect_stderr(output),
            patch.object(flight_archive, "_request", side_effect=AssertionError),
        ):
            if fail:
                with self.assertRaises(SystemExit) as stopped:
                    municipal.main(args)
                self.assertEqual(stopped.exception.code, 1)
            else:
                municipal.main(args)
        return output.getvalue()

    def test_offline_roundtrip_and_tampering(self):
        self.archive(self.day, [dict(trace(self.day, 36000 + i * 60), icao=f"a0000{i}") for i in range(5)])
        self.run_cli(self.base)
        expected = (self.week.read_bytes(), self.ref.read_bytes())
        self.run_cli(self.base)
        self.assertEqual(expected, (self.week.read_bytes(), self.ref.read_bytes()))
        for secret in (b"ZZZ42", b"AB-TEST", b"a00001", b"abc123"):
            self.assertNotIn(secret, b"".join(expected))
        data = json.loads(expected[0])
        self.assertEqual(data["totals"]["movements"], 5)
        self.assertEqual(data["hourly"][0]["arrivals"][10], 5)
        self.assertIsNone(data["hourly"][0]["arrivals"][9])
        self.assertEqual(data["hourly"][0]["departures"][10], 0)
        self.assertIn(9, data["missing_local_hours"][str(self.day)])
        self.assertEqual(list(json.loads(expected[1])["hours"]), ["0/10"])
        self.run_cli(["check-flights", str(self.week), "--exact"])
        self.week.write_text(json.dumps({**data, "flights": data["flights"][:-1]}))
        self.assertIn("profile mismatch", self.run_cli(["check-flights", str(self.week), "--exact"], True))
        self.week.write_bytes(expected[0])
        self.assertIsNone(data["hourly"][1]["arrivals"])
        self.assertEqual(data["runway_shares_monthly"], {"2025-01": {"09": 1}})
        self.assertTrue(data["paths"])
        flight = data["flights"][0]
        self.assertEqual(flight["airline"], "ZZZ")
        self.assertEqual(flight["status"]["origin"], "missing")
        self.assertEqual(flight["destination"], "ZZZZ")
        self.run_cli(["check-flights", str(self.week)])
        self.assertIn("Incomplete", self.run_cli(["check-flights", str(self.week), "--require-week"], True))
        for row in data["flights"]:
            row["minute"] += 60
        self.week.write_text(json.dumps(data))
        self.assertIn("profile mismatch", self.run_cli(["check-flights", str(self.week)], True))

    def test_track_outage_omits_empty_dates_and_hours(self):
        day2 = self.day + timedelta(days=1)
        self.archive(self.day, [trace(self.day)])
        self.archive(day2, [dict(trace(day2), trace=[])])
        self.run_cli(self.base + ["--to", str(day2)])
        week = json.loads(self.week.read_bytes())
        self.assertEqual(week["missing_local_hours"][str(day2)], list(range(24)))
        self.assertEqual(list(week["history"]["daily"]), [str(self.day)])
        self.assertEqual(week["coverage"], "partial")
        self.run_cli(["check-flights", str(self.week), "--exact"])

    def test_missing_coverage_does_not_pass(self):
        self.assertIn("manifest", self.run_cli(self.base, True))
        self.archive(self.day, [dict(trace(self.day), trace=[])])
        self.assertIn("No movements", self.run_cli(self.base, True))
        self.assertEqual(json.loads(self.week.read_bytes())["status"], "missing")
        self.assertIn("No observed", self.run_cli(["check-flights", str(self.week)], True))

    def test_join_across_utc_midnight(self):
        previous = self.day - timedelta(days=1)
        left, right = trace(previous, 86380), trace(self.day, -20)
        left["trace"] = left["trace"][:2]
        right["trace"] = right["trace"][2:]
        self.archive(previous, [left])
        self.archive(self.day, [right])
        self.run_cli(self.base + ["--time-zone", "Europe/Paris"])
        self.assertEqual(json.loads(self.week.read_bytes())["flights"][0]["minute"], 60)

    def test_repeated_blocked_calls_and_late_registration_do_not_leak(self):
        for flag in (1, 2, 4, 8):
            data = trace(self.day, call="ZZZ42")
            data["trace"][-1][8] = {"dbFlags": flag}
            self.assertTrue(all(p["callsign"] is None for p in read_points(data, [10, 45], 0, 2e9)))
        data = trace(self.day, call="ZZZ42")
        data["trace"][-1][8] = {"r": "ZZ-Z42"}
        self.assertTrue(all(p["callsign"] is None for p in read_points(data, [10, 45], 0, 2e9)))

    def test_repeated_track_calls_require_a_verified_operator_to_publish(self):
        for i in range(3):
            day = self.day + timedelta(days=i)
            self.archive(day, [trace(day, call="ZZZ42"), dict(trace(day, call="PRV55"), icao="abc555")])
        args = self.base[:-1] + [str(day)]
        self.run_cli(args)
        for out in (self.week, self.ref):
            self.assertNotIn("PRV55", out.read_text())
            self.assertNotIn("ZZZ42", out.read_text())
        self.run_cli(args + ["--public-operator", "ZZZ"])
        self.assertIn("ZZZ42", self.week.read_text())
        self.assertNotIn("PRV55", self.week.read_text())
        self.assertNotIn("ZZZ42", self.ref.read_text())
        self.run_cli(["check-flights", str(self.week), "--exact"])

    def test_privacy_and_readsb_fields(self):
        for call in ("ABTEST", "ABC123", "N12345", "ZZZ42"):
            data = trace(self.day, call=call)
            pts = list(read_points(data, [10, 45], 0, 2e9))
            self.assertEqual(pts[-1]["callsign"], call if call == "ZZZ42" else None)
            self.assertEqual(pts[0]["type"], "T123")
            self.assertAlmostEqual(pts[0]["altitude_m"], 228.6)
            self.assertTrue(pts[-1]["ground"])
        data["dbFlags"] = 8
        self.assertIsNone(next(read_points(data, [10, 45], 0, 2e9))["callsign"])
        self.assertEqual(
            path_profiles([dict(direction="arrival", runway="09", path=[[0, 0, 0], [500, 0, 30]])]), []
        )

    def test_local_midnight_dst_and_repeated_calls(self):
        zone = ZoneInfo("Europe/Paris")
        for dt, hours in ((date(2025, 3, 30), 23), (date(2025, 10, 26), 25)):
            days, start, stop = local_window(dt, dt, zone)
            self.assertEqual(stop - start, hours * 3600)
            self.assertEqual(days, [dt - timedelta(days=1), dt])
        events = [
            dict(
                timestamp=datetime(2025, 10, 26, h, tzinfo=UTC).timestamp(),
                callsign="ZZZ42",
                type="T123",
                direction="arrival",
                runway="09",
            )
            for h in (0, 1, 23)
        ]
        rows = _clean(events, zone)
        self.assertEqual(
            [(r["date"], r["minute"]) for r in rows],
            [("2025-10-26", 120), ("2025-10-26", 120), ("2025-10-27", 0)],
        )
        self.assertIsNone(rows[0]["callsign"])
        self.assertEqual(
            _clean(events + [dict(events[0], timestamp=events[0]["timestamp"] - 86400)], zone)[0]["callsign"],
            "ZZZ42",
        )

    def test_default_eight_weeks_and_independent_mix_failure(self):
        rows = []
        days = [str(self.day - timedelta(days=i)) for i in range(56)]
        for day in days:
            for minute in [15, 30, 480, 500, 1180]:
                rows.append(dict(date=day, minute=minute, direction="arrival", airline="ZZZ", type="T123"))
        path = self.root / "reported.json"
        path.write_text(
            json.dumps(
                dict(
                    version=1,
                    airport="ZZZZ",
                    timeZone="UTC",
                    mode="reported",
                    days=days,
                    source=dict(
                        date=str(self.day),
                        url="https://example.org/stats",
                        license="CC0",
                        attribution="Example",
                    ),
                    flights=rows,
                )
            )
        )
        self.run_cli(self.base[:-4] + ["--to", str(self.day), "--table", str(path)])
        week = json.loads(self.week.read_bytes())
        self.assertEqual(week["from"], days[-1])
        self.assertEqual(week["totals"]["movements"], 35)
        self.assertIn(
            "168 reference hours", self.run_cli(["check-flights", str(self.week), "--require-week"])
        )
        for row in week["flights"]:
            row["type"] = "T124"
        self.week.write_text(json.dumps(week))
        self.assertIn("type distance", self.run_cli(["check-flights", str(self.week)], True))

    def test_recurring_board_service_exports_derived_time_and_missing_fields(self):
        path = self.root / "table.json"
        days = [str(self.day + timedelta(weeks=i)) for i in range(4)]
        table = dict(
            version=1,
            airport="ZZZZ",
            timeZone="UTC",
            mode="scheduled",
            days=days,
            source=dict(date=days[0], url="https://example.org/board", license="CC0", attribution="Example"),
            flights=[
                dict(date=day, minute=490 + i, direction="arrival", flight_number="ZZ92")
                for i, day in enumerate(days)
            ],
        )
        path.write_text(json.dumps(table))
        self.run_cli(self.base[:-1] + [days[-1], "--table", str(path)])
        (flight,) = json.loads(self.week.read_bytes())["flights"]
        self.assertEqual((flight["minute"], flight["flight_number"]), (492, "ZZ92"))
        self.assertEqual(flight["status"]["minute"], "Derived")
        self.assertEqual(flight["status"]["origin"], "missing")
        self.run_cli(["check-flights", str(self.week), "--exact"])

    def test_timetable_is_separate_and_uses_only_declared_facts(self):
        path = self.root / "table.json"
        table = dict(
            version=1,
            airport="ZZZZ",
            timeZone="UTC",
            mode="scheduled",
            days=[str(self.day)],
            local_hours=[5],
            source=dict(
                date=str(self.day), url="https://example.org/board", license="CC0", attribution="Example"
            ),
            flights=[
                dict(
                    date=str(self.day),
                    minute=354,
                    direction="departure",
                    other_airport="ZZZY",
                    flight_number="ZZ92",
                    registration="AB-TEST",
                )
            ],
        )
        path.write_text(json.dumps(table))
        self.run_cli(self.base + ["--table", str(path)])
        data = json.loads(self.week.read_bytes())
        self.assertEqual(data["mode"], "scheduled")
        self.assertIsNone(data["hourly"][0]["departures"][6])
        self.assertEqual(data["hourly"][0]["departures"][5], 1)
        flight = data["flights"][0]
        self.assertEqual(
            (flight["minute"], flight["destination"], flight["flight_number"]), (354, "ZZZY", "ZZ92")
        )
        self.assertIsNone(flight["runway"])
        self.assertNotIn("AB-TEST", self.week.read_text())
        self.run_cli(["check-flights", str(self.week)])

    def test_board_labels_are_separate_and_used_only_as_mix_fallback(self):
        path = self.root / "table.json"
        base = dict(date=str(self.day), minute=354, direction="departure")
        table = dict(
            version=1,
            airport="ZZZZ",
            timeZone="UTC",
            mode="scheduled",
            days=[str(self.day)],
            source=dict(
                date=str(self.day), url="https://example.org/board", license="CC0", attribution="Example"
            ),
            flights=[
                dict(**base, airline_name="Example Air", other_iata="ZYX"),
                dict(**base, airline="ZZZ", airline_name="Board Brand", other_airport="ZZZY"),
            ],
        )
        path.write_text(json.dumps(table))
        self.run_cli(self.base + ["--table", str(path)])
        data = json.loads(self.week.read_bytes())
        flights = data["flights"]
        named = next(f for f in flights if f.get("airline_name") == "Example Air")
        self.assertIsNone(named["airline"])
        self.assertIsNone(named["destination"])
        self.assertEqual(named["other_iata"], "ZYX")
        self.assertNotIn("airline_name", named.get("status", {}))
        self.assertEqual(data["fields"]["airline_name"]["status"], "Observed")
        reference = json.loads(self.ref.read_bytes())
        self.assertEqual(dict(reference["weekdays"]["0"]["airline"]), {"name:Example Air": 1, "ZZZ": 1})
        self.run_cli(["check-flights", str(self.week)])
        named["airline_name"] = "Changed Air"
        self.week.write_text(json.dumps(data))
        self.assertIn("airline distance", self.run_cli(["check-flights", str(self.week), "--mix", "0"], True))

    def test_invalid_board_labels_and_iata_rejected(self):
        path = self.root / "table.json"
        table = dict(
            version=1,
            airport="ZZZZ",
            timeZone="UTC",
            mode="scheduled",
            days=[str(self.day)],
            source=dict(
                date=str(self.day), url="https://example.org/board", license="CC0", attribution="Example"
            ),
            flights=[],
        )
        for fields in (
            dict(airline_name="Air\nName"),
            dict(airline_name="Air\x00Name"),
            dict(airline_name=" "),
            dict(airline_name=42),
            dict(other_iata="AB1"),
        ):
            with self.subTest(fields=fields):
                table["flights"] = [dict(date=str(self.day), minute=354, direction="departure", **fields)]
                path.write_text(json.dumps(table))
                self.assertIn("Invalid table field", self.run_cli(self.base + ["--table", str(path)], True))
