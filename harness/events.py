# SPDX-License-Identifier: GPL-3.0-or-later
"""The `events` profile key: a city's agenda of the day, shown in the game as marks on the buildings (docs/BUILD.md).

    "events": {"url": "https://bff.example.ch/api/agenda/", "query": {"lang": "de", "region": "town"},
               "timezone": "Europe/Zurich", "source": {"name": "example.ch", "url": "https://example.ch"}}

The agenda is a JSON object `{"events": [...]}`; each event has `title`, `start_time` and `end_time` (UTC, ISO 8601),
`lat` and `lng` (null: not shown), `address`, `organizer` and `details_url`. Browsers cannot read most agendas directly (no
cross-origin permission), so the game asks the server that serves it, at /live/events.json. `Agenda` fetches the
configured URL for today only (`from_date` and `to_date` are both today's date in the profile's time zone), keeps the answer
for a few minutes and returns it with that date. The game never sends an address to fetch: the profile alone decides what
is requested, so the endpoint is not an open proxy.
"""

import json
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .radio import text, web_url

LIVE_PATH = "/live/events.json"
KEEP_SECONDS = 600
TIMEOUT_SECONDS = 15


def compile_events(spec):
    """The scene's `events` section from the profile value."""
    if not isinstance(spec, dict):
        raise ValueError("events must be an object with url and timezone")
    extra = set(spec) - {"url", "query", "timezone", "source"}
    if extra:
        raise ValueError(f"events: unknown keys {sorted(extra)}")
    url = web_url(spec.get("url"), "events.url")
    if not url.startswith("https://"):
        raise ValueError("events.url must be an https URL")
    zone = text(spec.get("timezone"), "events.timezone")
    try:
        ZoneInfo(zone)
    except (ZoneInfoNotFoundError, ValueError):
        raise ValueError(f"events.timezone: unknown time zone {zone!r}") from None
    query = spec.get("query", {})
    if not isinstance(query, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in query.items()):
        raise ValueError("events.query must map names to strings")
    if {"from_date", "to_date"} & set(query):
        raise ValueError("events.query: from_date and to_date are set to today by the server")
    section = dict(version=1, url=url, query=dict(query), timezone=zone)
    if "source" in spec:
        source = spec["source"]
        if not isinstance(source, dict) or set(source) - {"name", "url"}:
            raise ValueError("events.source must be an object with name and url")
        section["source"] = dict(name=text(source.get("name"), "events.source.name"), url=web_url(source.get("url"), "events.source.url"))
    return section


def today(section, now=None):
    """Today's date (YYYY-MM-DD) in the profile's time zone."""
    return (now or datetime.now(ZoneInfo(section["timezone"]))).astimezone(ZoneInfo(section["timezone"])).strftime("%Y-%m-%d")


def request_url(section, date):
    query = dict(section.get("query", {}), from_date=date, to_date=date)
    return section["url"] + ("&" if "?" in section["url"] else "?") + urllib.parse.urlencode(query)


class Agenda:
    """Today's events of one city, fetched at most every KEEP_SECONDS and kept when a fetch fails."""

    def __init__(self, section, fetch=None, clock=time.monotonic, now=None):
        self.section, self.clock, self.now = section, clock, now
        self.fetch = fetch or self._fetch
        self.lock = threading.Lock()
        self.cached = None  # (date, fetched at, events)

    @staticmethod
    def _fetch(url):
        request = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "tyaicoon-game"})
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            return json.loads(response.read().decode("utf-8"))

    def json(self):
        """The body for /live/events.json: {"date": "...", "events": [...]}; an empty list when nothing could be read."""
        date = today(self.section, self.now() if self.now else None)
        with self.lock:
            if not self.cached or self.cached[0] != date or self.clock() - self.cached[1] > KEEP_SECONDS:
                try:
                    events = self.fetch(request_url(self.section, date)).get("events", [])
                    if not isinstance(events, list):
                        raise ValueError("the agenda has no events list")
                    self.cached = (date, self.clock(), events)
                except (OSError, ValueError, urllib.error.URLError, AttributeError):
                    # keep an earlier answer of the same day; a failed first fetch is tried again at the next request
                    if not self.cached or self.cached[0] != date:
                        return json.dumps(dict(date=date, events=[], error="unavailable")).encode()
            return json.dumps(dict(date=date, events=self.cached[2])).encode()
