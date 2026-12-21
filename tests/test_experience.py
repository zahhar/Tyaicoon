# SPDX-License-Identifier: GPL-3.0-or-later
import unittest

from harness import experience


class SeasonTest(unittest.TestCase):
    scene = {"bbox": [0, 0, 0.01, 0.01]}
    south = dict(spring="09-01", summer="12-01", autumn="03-01", winter="06-01")

    def test_calendar_is_optional_and_preserved_in_the_manifest(self):
        self.assertNotIn("seasons", experience.derive(self.scene))
        block = experience.derive(self.scene, {"seasons": self.south})
        experience.validate(block, self.scene)
        self.assertEqual(block["seasons"], self.south)
        self.assertEqual(block["origin"]["seasons"], "configured")

    def test_invalid_calendar(self):
        invalid = [None, {}, dict(self.south, fall="03-01")]
        for day in (3, "3-01", "02-29", "04-31", "W09-1", "06-01", "08-01"):
            invalid.append(dict(self.south, autumn=day))
        for starts in invalid:
            with self.subTest(starts=starts), self.assertRaisesRegex(ValueError, "experience.seasons"):
                experience.validate(experience.derive(self.scene, {"seasons": starts}), self.scene)
