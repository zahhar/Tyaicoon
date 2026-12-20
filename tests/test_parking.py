# SPDX-License-Identifier: GPL-3.0-or-later
"""The parking profile key (fictional values)."""

import unittest

from harness.parking import compile_parking

BBOX = [8.63, 47.69, 8.65, 47.70]
SPEC = {"endpoint": "https://parking.example/live", "link": "https://parking.example/",
        "houses": [{"key": "north", "title": "Car park North", "lon": 8.64, "lat": 47.695, "address": "Main street 1"}]}


class ParkingProfileTest(unittest.TestCase):
    def test_houses_endpoint_and_page_become_a_versioned_section(self):
        section = compile_parking(SPEC, BBOX)
        self.assertEqual((section["version"], section["endpoint"], section["link"]), (1, "https://parking.example/live", "https://parking.example/"))
        self.assertEqual(section["houses"][0]["key"], "north")

    def test_bad_values_are_refused(self):
        house = SPEC["houses"][0]
        for bad, message in [(dict(SPEC, endpoint="http://x.example/live"), "https"), (dict(SPEC, link="ftp://x.example"), "http\\(s\\)"),
                             (dict(SPEC, houses=[]), "one to twelve"), (dict(SPEC, houses=[house, house]), "twice"),
                             (dict(SPEC, houses=[dict(house, lon=9.9)]), "outside"), (dict(SPEC, houses=[dict(house, lat="x")]), "lon and lat"),
                             (dict(SPEC, houses=[dict(house, extra=1)]), "must be an object"), (dict(SPEC, file="a"), "unknown keys"), ("x", "object")]:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                compile_parking(bad, BBOX)


if __name__ == "__main__":
    unittest.main()
