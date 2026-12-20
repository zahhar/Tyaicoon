# SPDX-License-Identifier: GPL-3.0-or-later
import unittest

from harness.wildlife import compile_wildlife

RING = [[8.639, 47.697], [8.640, 47.697], [8.640, 47.696]]
HERD = {"id": "moat", "species": "fallow_deer", "count": 9, "stags": 2, "name": "Moat", "enclosure": RING}


class Wildlife(unittest.TestCase):
    def test_a_herd_is_validated_and_rounded(self):
        out = compile_wildlife({"herds": [HERD]}, bbox=[8.63, 47.69, 8.65, 47.70])
        self.assertEqual(out["version"], 1)
        self.assertEqual(out["herds"][0]["count"], 9)
        self.assertEqual(out["herds"][0]["enclosure"][0], [8.639, 47.697])

    def test_bad_input_is_named(self):
        for bad, message in (
            (dict(HERD, species="dragon"), "species"),
            (dict(HERD, count=0), "count"),
            (dict(HERD, stags=20), "stags"),
            (dict(HERD, enclosure=RING[:2]), "enclosure"),
            (dict(HERD, enclosure=RING + [[9.0, 47.697]]), "outside the district"),
            (dict(HERD, speed=3), "unknown keys"),
            (dict(HERD, id=""), "id"),
        ):
            with self.assertRaisesRegex(ValueError, message):
                compile_wildlife({"herds": [bad]}, bbox=[8.63, 47.69, 8.65, 47.70])
        with self.assertRaisesRegex(ValueError, "unique"):
            compile_wildlife({"herds": [HERD, HERD]})
        with self.assertRaisesRegex(ValueError, "unknown keys"):
            compile_wildlife({"herds": [], "zoo": 1})


if __name__ == "__main__":
    unittest.main()
