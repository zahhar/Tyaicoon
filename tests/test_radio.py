# SPDX-License-Identifier: GPL-3.0-or-later
"""The radio profile key: local stations (fictional URLs)."""

import unittest

from harness.radio import compile_radio


class RadioProfileTest(unittest.TestCase):
    def test_stations_with_alternates_become_a_versioned_section(self):
        section = compile_radio({"stations": [{"name": "Radio Example", "url": "https://radio.example/live", "alternates": ["https://b.example/live"],
                                               "homepage": "https://radio.example/"}]})
        self.assertEqual(section["version"], 1)
        self.assertEqual(section["stations"][0]["alternates"], ["https://b.example/live"])

    def test_aliases_are_names_the_address_can_use(self):
        section = compile_radio({"stations": [{"name": "Radio Example", "url": "https://radio.example/live", "aliases": [" ex ", "example-fm"]}]})
        self.assertEqual(section["stations"][0]["aliases"], ["ex", "example-fm"])
        with self.assertRaisesRegex(ValueError, "aliases"):
            compile_radio({"stations": [{"name": "X", "url": "https://x/y", "aliases": "ex"}]})

    def test_an_empty_profile_is_an_empty_section(self):
        self.assertEqual(compile_radio({}), {"version": 1, "stations": []})

    def test_only_web_streams_are_accepted(self):
        for url in ["file:///music/a.mp3", "ftp://x/y", "/static/a.mp3", "", None]:
            with self.subTest(url=url), self.assertRaisesRegex(ValueError, "url"):
                compile_radio({"stations": [{"name": "X", "url": url}]})
        with self.assertRaisesRegex(ValueError, "alternates"):
            compile_radio({"stations": [{"name": "X", "url": "https://x/y", "alternates": ["ftp://z"]}]})

    def test_unknown_keys_and_too_many_stations_are_refused(self):
        with self.assertRaisesRegex(ValueError, "unknown keys"):
            compile_radio({"stations": [{"name": "X", "url": "https://x/y", "file": "a.mp3"}]})
        with self.assertRaisesRegex(ValueError, "unknown keys"):
            compile_radio({"music_file": "a.mp3"})
        with self.assertRaisesRegex(ValueError, "at most"):
            compile_radio({"stations": [{"name": f"S{i}", "url": "https://x/y"} for i in range(9)]})


if __name__ == "__main__":
    unittest.main()
