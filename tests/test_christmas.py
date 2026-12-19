# SPDX-License-Identifier: GPL-3.0-or-later
"""The christmas profile key: radio stations and decoration places (fictional values)."""

import unittest

from harness.christmas import compile_christmas

BBOX = [8.63, 47.69, 8.64, 47.70]
STATION = {"name": "Fictional Radio", "url": "https://radio.example/stream.mp3"}


class ChristmasProfileTest(unittest.TestCase):
    def test_a_profile_becomes_a_versioned_section(self):
        section = compile_christmas({"stations": [dict(STATION, homepage="https://radio.example/")],
                                     "places": [{"kind": "tree", "lon": 8.635, "lat": 47.695, "height_m": 9}]}, BBOX)
        self.assertEqual(section["version"], 1)
        self.assertEqual(section["stations"][0]["homepage"], "https://radio.example/")
        self.assertEqual(section["places"][0], {"kind": "tree", "lon": 8.635, "lat": 47.695, "height_m": 9.0})

    def test_without_stations_or_places_the_mode_still_has_a_section(self):
        self.assertEqual(compile_christmas({}), {"version": 1, "stations": [], "places": []})

    def test_a_station_must_be_a_web_stream(self):
        for url in ["file:///music/song.mp3", "ftp://radio.example/x", "/static/song.mp3", "radio.example/x", "", None]:
            with self.subTest(url=url), self.assertRaisesRegex(ValueError, "stations"):
                compile_christmas({"stations": [{"name": "X", "url": url}]})

    def test_a_place_needs_a_known_kind_and_a_spot_inside_the_district(self):
        with self.assertRaisesRegex(ValueError, "kind"):
            compile_christmas({"places": [{"kind": "sleigh", "lon": 8.635, "lat": 47.695}]}, BBOX)
        with self.assertRaisesRegex(ValueError, "outside the district"):
            compile_christmas({"places": [{"kind": "tree", "lon": 9.0, "lat": 47.695}]}, BBOX)
        with self.assertRaisesRegex(ValueError, "lon and lat"):
            compile_christmas({"places": [{"kind": "tree"}]}, BBOX)

    def test_sizes_and_unknown_keys_are_checked(self):
        with self.assertRaisesRegex(ValueError, "radius_m"):
            compile_christmas({"places": [{"kind": "rink", "lon": 8.635, "lat": 47.695, "radius_m": 500}]}, BBOX)
        with self.assertRaisesRegex(ValueError, "unknown keys"):
            compile_christmas({"stations": [dict(STATION, file="song.mp3")]})
        with self.assertRaisesRegex(ValueError, "unknown keys"):
            compile_christmas({"music_file": "song.mp3"})


if __name__ == "__main__":
    unittest.main()
