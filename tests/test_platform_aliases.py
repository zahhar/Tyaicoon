# SPDX-License-Identifier: GPL-3.0-or-later
"""Fictional platform identification from names and measured positions."""
from unittest import TestCase

from harness.transit_lanes import platform_aliases


class MetricFrame:
    def to(self, point):
        return point


def platform(ident, xy, lanes, stop=None, name="Market"):
    return dict(id=ident, xy=xy, lanes=lanes, gtfsStopId=stop, name=name)


class PlatformAliasTest(TestCase):
    def aliases(self, platforms, stops):
        return platform_aliases(platforms, stops, MetricFrame(), 15)

    def test_untagged_observed_platform_and_duplicate_stop_ids(self):
        platforms = [platform("p", (0, 0), ["east"], "1"),
                     platform("q", (100, 0), ["west"])]
        stops = {"1": ["Market", 1, 0], "2": ["Market", 2, 0], "3": [" market ", 102, 0]}
        aliases = self.aliases(platforms, stops)
        self.assertNotIn("1", aliases)
        self.assertEqual(aliases["2"]["id"], "p")
        self.assertEqual(aliases["3"]["id"], "q")
        self.assertEqual(aliases["2"]["binding"], "Estimated")

    def test_do_not_guess_across_directions_or_names(self):
        platforms = [platform("p", (0, 0), ["east"], "1"),
                     platform("q", (8, 0), ["west"])]
        stops = {"1": ["Market", 0, 0], "2": ["Market", 4, 0],
                 "3": ["Other", 8, 0], "4": ["Market", 50, 0]}
        self.assertEqual(self.aliases(platforms, stops), {})

    def test_different_explicit_stop_must_be_colocated(self):
        platforms = [platform("p", (0, 0), ["east"], "1")]
        stops = {"1": ["Market", 0, 0], "2": ["Market", 9, 0]}
        self.assertEqual(self.aliases(platforms, stops), {})

    def test_equivalent_representations_and_conflicting_lanes(self):
        stops = {"2": ["Market", 1, 0]}
        platforms = [platform("p", (0, 0), ["east"]), platform("q", (0.5, 0), ["east"])]
        self.assertIn("2", self.aliases(platforms, stops))
        platforms[1]["lanes"] = ["west"]
        self.assertEqual(self.aliases(platforms, stops), {})
