# SPDX-License-Identifier: GPL-3.0-or-later
"""The construction profile key (fictional URLs)."""

import unittest

from harness.construction import compile_construction

SPEC = {"sources": [{"kind": "tiefbau", "url": "https://sites.example/rest/Tiefbau"}, {"kind": "hochbau", "url": "https://sites.example/rest/Hochbau"}],
        "link": "https://sites.example/"}


class ConstructionProfileTest(unittest.TestCase):
    def test_two_feeds_and_a_page_become_a_versioned_section(self):
        section = compile_construction(SPEC)
        self.assertEqual(section["version"], 1)
        self.assertEqual([s["kind"] for s in section["sources"]], ["tiefbau", "hochbau"])
        self.assertEqual(section["link"], "https://sites.example/")

    def test_only_https_feeds_of_a_known_kind_are_accepted(self):
        for bad, message in [({"sources": [{"kind": "tiefbau", "url": "http://x.example/a"}]}, "https"),
                             ({"sources": [{"kind": "roads", "url": "https://x.example/a"}]}, "kind"),
                             ({"sources": []}, "one to four"), ({"sources": SPEC["sources"], "link": "ftp://x"}, "https"),
                             ({"sources": SPEC["sources"], "file": "a"}, "unknown keys"), ("x", "object")]:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                compile_construction(bad)


if __name__ == "__main__":
    unittest.main()
