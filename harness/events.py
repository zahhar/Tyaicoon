"""The `events` profile key: a city's agenda of the day, shown in the game as marks on the buildings (docs/BUILD.md).

    "events": {"url": "https://bff.example.ch/api/agenda/", "query": {"lang": "de", "region": "town"},
               "timezone": "Europe/Zurich", "proxy": "/api/events/",
               "source": {"name": "example.ch", "url": "https://example.ch"}}

The agenda is a JSON object `{"events": [...]}`; each event has `title`, `start_time` and `end_time` (UTC, ISO 8601),
`lat` and `lng` (null: not shown), `address`, `organizer` and `details_url`. The browser asks for it itself: today's date
(in the profile's time zone) as `from_date` and `to_date`, plus `query`. A browser may read an agenda directly only when its
server allows cross-origin reads. When it does not, `proxy` names a path on the page's own host (a Caddy `reverse_proxy` in
production, `Forward` below in `./city play`) that passes the request on unchanged; the browser's call and its parameters are the
same. Without `proxy` the browser calls `url` directly.
"""

import json
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from .radio import text, web_url

KEEP_SECONDS = 600
TIMEOUT_SECONDS = 15


def compile_events(spec):
    """The scene's `events` section from the profile value."""
    if not isinstance(spec, dict):
        raise ValueError("events must be an object with url and timezone")
    extra = set(spec) - {"url", "query", "timezone", "source", "proxy"}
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
    if "proxy" in spec:
        proxy = spec["proxy"]
        if not isinstance(proxy, str) or not re.fullmatch(r"/[a-z0-9][a-z0-9/_-]*/", proxy):
            raise ValueError("events.proxy must be a path on the page's own host such as /api/events/")
        section["proxy"] = proxy
    if "source" in spec:
        source = spec["source"]
        if not isinstance(source, dict) or set(source) - {"name", "url"}:
            raise ValueError("events.source must be an object with name and url")
        section["source"] = dict(name=text(source.get("name"), "events.source.name"), url=web_url(source.get("url"), "events.source.url"))
    return section


def today(section, now=None):
    """Today's date (YYYY-MM-DD) in the profile's time zone."""
    return (now or datetime.now(ZoneInfo(section["timezone"]))).astimezone(ZoneInfo(section["timezone"])).strftime("%Y-%m-%d")


class Forward:
    """`./city play` stands in for the production proxy: it passes the browser's request for the agenda on to the configured URL
    (only the profile's own parameters and the two dates are forwarded, so it is not an open proxy) and keeps each answer for
    KEEP_SECONDS. Production does the same with Caddy; see deploy/schaffhausen/Caddyfile."""

    def __init__(self, section, fetch=None, clock=time.monotonic):
        self.section, self.clock = section, clock
        self.fetch = fetch or self._fetch
        self.allowed = set(section.get("query", {})) | {"from_date", "to_date"}
        self.lock = threading.Lock()
        self.cached = {}

    @staticmethod
    def _fetch(url):
        request = urllib.request.Request(url, headers={"Accept": "application/json", "User-Agent": "tyaicoon-game"})
        with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:
            return response.read()

    def get(self, query_string):
        """The upstream body for the browser's query string, or None when it could not be read."""
        pairs = sorted((k, v) for k, v in urllib.parse.parse_qsl(query_string) if k in self.allowed)
        url = self.section["url"] + ("&" if "?" in self.section["url"] else "?") + urllib.parse.urlencode(pairs)
        with self.lock:
            kept = self.cached.get(url)
            if kept and self.clock() - kept[0] <= KEEP_SECONDS:
                return kept[1]
            try:
                body = self.fetch(url)
                json.loads(body)
            except (OSError, ValueError, urllib.error.URLError):
                return kept[1] if kept else None
            self.cached[url] = (self.clock(), body)
            return body
