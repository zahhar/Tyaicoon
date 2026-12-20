# SPDX-License-Identifier: GPL-3.0-or-later
"""The events profile key and the server's agenda of the day (fictional URLs)."""

import json
import unittest
from datetime import datetime, timezone

from harness.events import Forward, compile_events, today

SPEC = {"url": "https://agenda.example/api/agenda/", "query": {"lang": "de", "region": "town"}, "timezone": "Europe/Zurich",
        "source": {"name": "agenda.example", "url": "https://agenda.example"}}


class EventsProfileTest(unittest.TestCase):
    def test_a_profile_becomes_a_versioned_section(self):
        section = compile_events(SPEC)
        self.assertEqual(section["version"], 1)
        self.assertEqual(section["timezone"], "Europe/Zurich")
        self.assertEqual(section["source"]["name"], "agenda.example")

    def test_only_https_a_known_zone_and_no_dates_of_its_own(self):
        for bad, message in [(dict(SPEC, url="http://agenda.example/"), "https"), (dict(SPEC, timezone="Mars/Olympus"), "time zone"),
                             (dict(SPEC, query={"from_date": "2026-01-01"}), "today"), (dict(SPEC, extra=1), "unknown keys"),
                             (dict(SPEC, query={"lang": 1}), "strings"), ("x", "object")]:
            with self.subTest(message=message), self.assertRaisesRegex(ValueError, message):
                compile_events(bad)

    def test_a_proxy_path_must_be_a_path_of_the_pages_own_host(self):
        self.assertEqual(compile_events(dict(SPEC, proxy="/api/events/"))["proxy"], "/api/events/")
        for bad in ["https://x.example/api/", "api/events/", "/api/events", "/../etc/", 3]:
            with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "proxy"):
                compile_events(dict(SPEC, proxy=bad))

    def test_today_is_the_date_in_the_cities_zone(self):
        section = compile_events(SPEC)
        late = datetime(2026, 12, 20, 23, 30, tzinfo=timezone.utc)  # already the 21st in Zurich
        self.assertEqual(today(section, late), "2026-12-21")


class ForwardTest(unittest.TestCase):
    def forward(self, answers):
        calls, ticks = [], [0.0]

        def fetch(url):
            calls.append(url)
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return json.dumps(answer).encode()

        return Forward(compile_events(SPEC), fetch=fetch, clock=lambda: ticks[0]), calls, ticks

    def test_only_the_profile_parameters_and_the_two_dates_go_on_and_the_answer_is_kept_a_while(self):
        forward, calls, ticks = self.forward([{"events": [1]}, {"events": [2]}])
        query = "to_date=2026-12-20&from_date=2026-12-20&lang=de&region=town&token=secret"
        self.assertEqual(json.loads(forward.get(query)), {"events": [1]})
        self.assertNotIn("token", calls[0])
        ticks[0] = 60
        self.assertEqual(json.loads(forward.get(query)), {"events": [1]})
        self.assertEqual(len(calls), 1)
        ticks[0] = 700
        self.assertEqual(json.loads(forward.get(query)), {"events": [2]})

    def test_a_failure_keeps_the_last_answer_and_gives_none_before_any(self):
        forward, _, ticks = self.forward([OSError("down"), {"events": [1]}, OSError("down")])
        self.assertIsNone(forward.get("from_date=2026-12-20"))
        self.assertEqual(json.loads(forward.get("from_date=2026-12-20")), {"events": [1]})
        ticks[0] = 700
        self.assertEqual(json.loads(forward.get("from_date=2026-12-20")), {"events": [1]})


if __name__ == "__main__":
    unittest.main()
