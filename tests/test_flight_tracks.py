# SPDX-License-Identifier: GPL-3.0-or-later
"""Fictional runway tracks, expressed in local metres for readable fixtures."""

import math
import unittest

from harness.flight_tracks import detect_movements, runway_ends
from harness.geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

LAT, LON = 45.0, 10.0


def position(east, north):
    return [LON + east / metres_per_degree_lon(LAT), LAT + north / METRES_PER_DEGREE_LAT]


def runway(a, b, heading, names):
    return dict(
        ends=[
            dict(
                threshold=dict(value=position(*a)),
                true_heading_deg=dict(value=heading),
                designator=dict(value=names[0]),
                elevation_m=dict(value=100),
            ),
            dict(
                threshold=dict(value=position(*b)),
                true_heading_deg=dict(value=(heading + 180) % 360),
                designator=dict(value=names[1]),
                elevation_m=dict(value=100),
            ),
        ]
    )


AIRPORT = dict(
    elevation_m=dict(value=100),
    runways=[
        runway((0, 0), (2000, 0), 90, ("09", "27")),
        runway((5000, 0), (5000, 2000), 0, ("36", "18")),
    ],
)
# The second runway's first end is its southern end, so use 36 (north) as a fictional label.


def point(t, along, cross, agl, origin=(0, 0), heading=90, ground=False, track=True, **extra):
    angle = math.radians(heading)
    east = origin[0] + along * math.sin(angle) + cross * math.cos(angle)
    north = origin[1] + along * math.cos(angle) - cross * math.sin(angle)
    lon, lat = position(east, north)
    return dict(
        timestamp=t,
        lon=lon,
        lat=lat,
        altitude_m=None if agl is None else agl + 100,
        ground=ground,
        track=heading if track else None,
        callsign="TST123",
        type="A320",
        **extra,
    )


def arrival(origin, heading, start=0, cross=0):
    return [
        point(start + i * 10, x, cross, h, origin, heading, ground=(h == 0))
        for i, (x, h) in enumerate([(-3000, 220), (-1500, 110), (-500, 35), (0, 0)])
    ]


def departure(origin, heading, start=0, cross=0):
    return [
        point(start + i * 10, x, cross, h, origin, heading, ground=(h == 0))
        for i, (x, h) in enumerate([(1800, 0), (2400, 45), (3400, 130), (5000, 240)])
    ]


class FlightTracksTest(unittest.TestCase):
    def test_pressure_offset_with_confirmed_ground_report(self):
        points = [
            point(0, -3000, 0, 120),
            point(10, -1500, 0, 70),
            point(20, -250, 0, -15),
            point(28, 320, 0, -65),
        ]
        self.assertEqual(detect_movements(AIRPORT, points), [])
        events = detect_movements(AIRPORT, points + [point(37, 900, 0, 0, ground=True)])
        self.assertEqual([(e["direction"], e["runway"]) for e in events], [("arrival", "09")])

    def test_both_ends_of_two_runways(self):
        for origin, heading, name in [
            ((0, 0), 90, "09"),
            ((2000, 0), 270, "27"),
            ((5000, 0), 0, "36"),
            ((5000, 2000), 180, "18"),
        ]:
            for direction, track in [
                ("arrival", arrival(origin, heading)),
                ("departure", departure(origin, heading)),
            ]:
                with self.subTest(name=name, direction=direction):
                    events = detect_movements(AIRPORT, track)
                    self.assertEqual([(e["direction"], e["runway"]) for e in events], [(direction, name)])
                    self.assertEqual(events[0]["callsign"], "TST123")
                    self.assertTrue(all(v % 10 == 0 for p in events[0]["path"] for v in p))

    def test_touch_and_go_and_no_duplicate(self):
        track = arrival((0, 0), 90) + departure((0, 0), 90, start=40)
        events = detect_movements(AIRPORT, track)
        self.assertEqual(
            [(e["direction"], e["runway"]) for e in events], [("arrival", "09"), ("departure", "09")]
        )
        self.assertEqual(events, detect_movements(AIRPORT, track))

    def test_go_around_and_overflight(self):
        go = [
            point(i * 10, x, 0, h)
            for i, (x, h) in enumerate(
                [(-3000, 220), (-1500, 110), (-500, 35), (-200, 30), (500, 110), (1500, 200)]
            )
        ]
        level = [point(i * 10, x, 0, 150) for i, x in enumerate([-3000, -1500, 0, 2000, 3500])]
        self.assertEqual(detect_movements(AIRPORT, go), [])
        self.assertEqual(detect_movements(AIRPORT, level), [])

    def test_shallow_go_around_and_low_overflight(self):
        for floor in (10, 25):
            track = [
                point(i * 10, x, 0, h)
                for i, (x, h) in enumerate(
                    [(-3000, 220), (-1500, 110), (-500, 40), (0, floor), (500, 80), (1500, 160), (3000, 250)]
                )
            ]
            self.assertEqual(detect_movements(AIRPORT, track), [])
        track = [point(i * 10, x, 130, 20) for i, x in enumerate([-3000, -1500, 0, 2000, 3500])]
        track += [point(60, 4000, 1000, 150), point(70, 3000, 2000, 250)]
        self.assertEqual(detect_movements(AIRPORT, track), [])

    def test_long_runway_wait_does_not_repeat_arrival(self):
        track = arrival((0, 0), 90)
        track += [point(40 + i * 10, 10 + i * 5, 0, 0, ground=True) for i in range(25)]
        self.assertEqual(
            [(e["direction"], e["runway"]) for e in detect_movements(AIRPORT, track)], [("arrival", "09")]
        )

    def test_full_path_and_usable_ends(self):
        track = [
            point(i * 10, x, 0, h, ground=(h == 0))
            for i, (x, h) in enumerate(
                [(-7900, 600), (-6000, 450), (-4000, 300), (-2000, 150), (-500, 35), (0, 0)]
            )
        ]
        event = detect_movements(AIRPORT, track)[0]
        self.assertEqual(event["path"][0][0], -7900)
        self.assertEqual(event["path"][-1][0], 0)
        self.assertEqual([e["runway"] for e in runway_ends(AIRPORT)], ["09", "27", "36", "18"])
        self.assertEqual(runway_ends(dict(runways=[])), [])

    def test_gaps_and_missing_height(self):
        track = arrival((0, 0), 90)
        track[-1]["timestamp"] += 121
        self.assertEqual(detect_movements(AIRPORT, track), [])
        track = arrival((0, 0), 90)
        for p in track:
            p["ground"] = False
            p["altitude_m"] = None
        self.assertEqual(detect_movements(AIRPORT, track), [])
        self.assertEqual(detect_movements(dict(runways=AIRPORT["runways"]), track), [])

    def test_helicopter_and_off_axis(self):
        track = arrival((0, 0), 90)
        for p in track:
            p["category"] = "A7"
        self.assertEqual(detect_movements(AIRPORT, track), [])
        self.assertEqual(detect_movements(AIRPORT, arrival((0, 0), 90, cross=300)), [])

    def test_rotorcraft_metadata_excludes_entire_track(self):
        cases = [("type", t) for t in ("EC45", "BK17", "B105", "S61", "NH90", "MI26", "H2T")]
        cases += [
            ("category", "a7"),
            ("description", "Eurocopter EC-145"),
            ("description", "Rotorcraft"),
            ("description", "H2T"),
        ]
        for field, value in cases:
            track = arrival((0, 0), 90)
            track[-1][field] = value
            with self.subTest(field=field, value=value):
                self.assertEqual(detect_movements(AIRPORT, track), [])
        track = arrival((0, 0), 90)
        for p in track:
            p["description"] = "Airbus A320"
        self.assertEqual(len(detect_movements(AIRPORT, track)), 1)

    def test_duplicate_and_shuffled_timestamps(self):
        track = arrival((0, 0), 90)
        expected = detect_movements(AIRPORT, track)
        duplicate = dict(track[-1], ground=False, altitude_m=None)
        noisy = [track[2], duplicate, track[0], track[3], track[1], track[2]]
        self.assertEqual(detect_movements(AIRPORT, noisy), expected)
        self.assertEqual(detect_movements(AIRPORT, list(reversed(noisy))), expected)

    def test_parallel_nearest_and_heading_inference(self):
        airport = dict(
            elevation_m=100,
            runways=[
                runway((0, 0), (2000, 0), 90, ("09L", "27R")),
                runway((0, 250), (2000, 250), 90, ("09R", "27L")),
            ],
        )
        track = arrival((0, 250), 90)
        for p in track:
            p["track"] = None
        events = detect_movements(airport, track)
        self.assertEqual([(e["direction"], e["runway"]) for e in events], [("arrival", "09R")])

    def test_wrong_heading_and_missing_elevation(self):
        track = arrival((0, 0), 90)
        for p in track:
            p["track"] = 270
        self.assertEqual(detect_movements(AIRPORT, track), [])
        airport = dict(
            runways=[
                dict(
                    ends=[
                        dict(threshold=position(0, 0), true_heading_deg=90, designator="09"),
                        dict(threshold=position(2000, 0), true_heading_deg=270, designator="27"),
                    ]
                )
            ]
        )
        self.assertEqual(detect_movements(airport, arrival((0, 0), 90)), [])


if __name__ == "__main__":
    unittest.main()
