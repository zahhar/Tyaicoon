# SPDX-License-Identifier: GPL-3.0-or-later
"""The window_art profile key (fictional values)."""

import unittest

from harness.window_art import compile_window_art

BBOX = [8.63, 47.69, 8.65, 47.70]


class WindowArtTest(unittest.TestCase):
    def test_a_word_becomes_an_entry(self):
        section = compile_window_art([{"text": "sh", "lon": 8.64, "lat": 47.695}], BBOX)
        self.assertEqual(section["entries"][0]["text"], "SH")
        self.assertEqual(section["version"], 1)

    def test_bad_words_and_places_are_refused(self):
        ok = {"text": "SH", "lon": 8.64, "lat": 47.695}
        for bad, message in [([], "one to eight"), ([dict(ok, text="TOOLONG")], "one to four"), ([dict(ok, text="S1")], "one to four"),
                             ([dict(ok, lon=9.5)], "outside"), ([dict(ok, lat="x")], "lon and lat"), ([dict(ok, extra=1)], "must be an object"),
                             ([dict(ok, storeys=2)], "storeys"), ("SH", "one to eight")]:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                compile_window_art(bad, BBOX)


if __name__ == "__main__":
    unittest.main()
