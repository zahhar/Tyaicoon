# SPDX-License-Identifier: GPL-3.0-or-later
"""The events profile key and the server's agenda of the day (fictional URLs)."""

import json
import unittest
from datetime import datetime, timezone

from harness.events import Agenda, compile_events, request_url, today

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

    def test_the_date_is_today_in_the_cities_zone_for_both_ends(self):
        section = compile_events(SPEC)
        late = datetime(2026, 12, 20, 23, 30, tzinfo=timezone.utc)  # already the 21st in Zurich
        self.assertEqual(today(section, late), "2026-12-21")
        url = request_url(section, "2026-12-20")
        self.assertIn("from_date=2026-12-20", url)
        self.assertIn("to_date=2026-12-20", url)
        self.assertIn("lang=de", url)


class AgendaTest(unittest.TestCase):
    def agenda(self, answers, now=datetime(2026, 12, 20, 12, 0, tzinfo=timezone.utc)):
        calls, ticks = [], [0.0]

        def fetch(url):
            calls.append(url)
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        agenda = Agenda(compile_events(SPEC), fetch=fetch, clock=lambda: ticks[0], now=lambda: now)
        return agenda, calls, ticks

    def test_the_answer_is_kept_for_a_few_minutes_and_carries_the_date(self):
        agenda, calls, ticks = self.agenda([{"events": [{"title": "A"}]}, {"events": [{"title": "B"}]}])
        first = json.loads(agenda.json())
        self.assertEqual((first["date"], first["events"][0]["title"]), ("2026-12-20", "A"))
        ticks[0] = 60
        self.assertEqual(json.loads(agenda.json())["events"][0]["title"], "A")
        self.assertEqual(len(calls), 1)
        ticks[0] = 700
        self.assertEqual(json.loads(agenda.json())["events"][0]["title"], "B")

    def test_a_failed_fetch_keeps_the_last_answer_of_the_day_and_an_empty_list_before_any(self):
        agenda, _, ticks = self.agenda([OSError("down"), {"events": [{"title": "A"}]}, OSError("down")])
        self.assertEqual(json.loads(agenda.json())["events"], [])
        self.assertEqual(json.loads(agenda.json())["events"][0]["title"], "A")
        ticks[0] = 700
        self.assertEqual(json.loads(agenda.json())["events"][0]["title"], "A", "the earlier answer of today stays")

    def test_an_answer_without_a_list_is_not_kept(self):
        agenda, _, _ = self.agenda([{"events": "oops"}])
        self.assertEqual(json.loads(agenda.json())["events"], [])


if __name__ == "__main__":
    unittest.main()
