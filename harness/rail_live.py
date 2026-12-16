# SPDX-License-Identifier: GPL-3.0-or-later
"""Live delays of a station's trains from a GTFS Realtime TripUpdates feed (docs/BUILD.md).

The Swiss open transport data platform publishes the feed at https://api.opentransportdata.swiss/la/gtfs-rt behind
an API key, limited to two requests a minute. The key stays on the machine that serves the game: `Poller` fetches the
feed at most every `min_interval` seconds, keeps the last good answer and offers it as a small JSON document of the
trips of one station, which the game reads from `/live/rail-delays.json`. The protocol buffer is decoded here without
a dependency, as far as the delay of a call needs it.

A feed update gives the delay at one stop; the delay carries to the stops after it until the next update
(the GTFS Realtime rule). An update at a stop wins over the carried delay. A trip the feed does not list has no
report, which says nothing about its punctuality. Delays are as published (tenths of a minute), not observed here.
"""

import gzip
import json
import os
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

URL = "https://api.opentransportdata.swiss/la/gtfs-rt"
KEY_ENVIRONMENT = "OPENTRANSPORTDATA_API_KEY"
KEY_FILE = Path("~/.config/tyaicoon/opentransportdata.key")
CANCELED, SKIPPED = 3, 1


def read_key(environ=os.environ, file=KEY_FILE):
    """The API key from the environment, else the first line of the key file; None when neither is set."""
    if value := environ.get(KEY_ENVIRONMENT, "").strip():
        return value
    try:
        text = file.expanduser().read_text().strip().splitlines()
    except OSError:
        return None
    return text[0].strip() if text and text[0].strip() else None


def _varints(data, at):
    value = shift = 0
    while True:
        byte = data[at]
        at += 1
        value |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return value, at
        shift += 7


def fields(data):
    """(number, wire type, value) of every field of one protocol buffer message. Groups are not used by the feed."""
    at = 0
    while at < len(data):
        key, at = _varints(data, at)
        number, wire = key >> 3, key & 7
        if wire == 0:
            value, at = _varints(data, at)
            if value >= 1 << 63:  # a negative int32/int64 is sent sign-extended
                value -= 1 << 64
        elif wire == 2:
            length, at = _varints(data, at)
            value, at = data[at:at + length], at + length
        elif wire == 1:
            value, at = data[at:at + 8], at + 8
        elif wire == 5:
            value, at = data[at:at + 4], at + 4
        else:
            raise ValueError(f"Unsupported protocol buffer wire type {wire}")
        yield number, wire, value


def _event(data):
    return {n: v for n, w, v in fields(data) if n in {1, 2} and w == 0}.get(1)


def decode(data):
    """{'timestamp', 'feed_version', 'trips': {trip_id: {original, canceled, stops: [(sequence, stop, arrival, departure, relationship)]}}}"""
    feed = {"timestamp": None, "feed_version": None, "trips": {}}
    for number, wire, value in fields(data):
        if number == 1 and wire == 2:
            for n, w, v in fields(value):
                if n == 3 and w == 0:
                    feed["timestamp"] = v
                elif n > 3 and w == 2 and v.isascii() and v.isdigit() and len(v) == 8:
                    feed["feed_version"] = v.decode()  # the platform's extension: the static feed it matches
        elif number == 2 and wire == 2:
            for n, w, v in fields(value):
                if n == 3 and w == 2:
                    trip = _trip_update(v)
                    if trip:
                        feed["trips"][trip.pop("trip_id")] = trip
    return feed


def _trip_update(data):
    trip = {"original": None, "canceled": False, "stops": []}
    trip_id = None
    for number, wire, value in fields(data):
        if number == 1 and wire == 2:
            for n, w, v in fields(value):
                if n == 1 and w == 2:
                    trip_id = v.decode()
                elif n == 4 and w == 0:
                    trip["canceled"] = v == CANCELED
                elif n == 8 and w == 2:
                    trip["original"] = v.decode()
        elif number == 2 and wire == 2:
            sequence = stop = arrival = departure = None
            relation = 0
            for n, w, v in fields(value):
                if n == 1 and w == 0:
                    sequence = v
                elif n == 2 and w == 2:
                    arrival = _event(v)
                elif n == 3 and w == 2:
                    departure = _event(v)
                elif n == 4 and w == 2:
                    stop = v.decode()
                elif n == 5 and w == 0:
                    relation = v
            trip["stops"].append((sequence, stop, arrival, departure, relation))
    if trip_id is None:
        return None
    trip["stops"].sort(key=lambda s: -1 if s[0] is None else s[0])
    return {"trip_id": trip_id, **trip}


def call_delay(trip, sequence):
    """(arrival delay, departure delay, skipped) in seconds at one stop of a listed trip; None where unknown."""
    arrival = departure = carried = None
    skipped = False
    for number, _, early, late, relation in trip["stops"]:
        if number is None or number > sequence:
            break
        if number == sequence:
            skipped = relation == SKIPPED
            arrival = early if early is not None else carried
            departure = late if late is not None else (early if early is not None else carried)
            return arrival, departure, skipped
        carried = late if late is not None else early if early is not None else carried
    return carried, carried, skipped


def station_delays(feed, calls):
    """{trip id: {'arrival', 'departure', 'canceled'}} for the calls whose trip the feed lists."""
    by_original = {t["original"]: t for t in feed["trips"].values() if t["original"]}
    result = {}
    for call in calls:
        update = feed["trips"].get(call["trip"]) or by_original.get(call.get("original"))
        if update is None or call.get("sequence") is None:
            continue
        arrival, departure, skipped = call_delay(update, call["sequence"])
        result[call["trip"]] = {"arrival": arrival, "departure": departure, "canceled": update["canceled"] or skipped}
    return result


def fetch(key, url=URL, timeout=20):
    request = urllib.request.Request(url, headers={
        "Authorization": "Bearer " + key, "User-Agent": "Tyaicoon-live/0.1", "Accept-Encoding": "gzip",
        "Content-Type": "application/octet-stream"})
    with urllib.request.urlopen(request, timeout=timeout) as response:
        body = response.read()
        return gzip.decompress(body) if response.headers.get("Content-Encoding") == "gzip" else body


class Poller:
    """Latest delays of one station, refreshed on demand at most every `min_interval` seconds."""

    def __init__(self, calls, key, *, url=URL, min_interval=35.0, opener=fetch, clock=time.time):
        self.calls, self.key, self.url, self.min_interval = calls, key, url, min_interval
        self.opener, self.clock, self.lock = opener, clock, threading.Lock()
        self.last = None
        self.document = self._document("no key" if not key else "waiting")

    def _document(self, status, message=None, feed=None, delays=None):
        return {"version": 1, "status": status, "message": message, "fetched": self.last,
                "feed_timestamp": feed and feed["timestamp"], "feed_version": feed and feed["feed_version"],
                "source": "opentransportdata.swiss GTFS-RT", "delays": delays or {}}

    def snapshot(self):
        with self.lock:
            now = self.clock()
            if not self.key or (self.last is not None and now - self.last < self.min_interval):
                return self.document
            self.last = now
            try:
                feed = decode(self.opener(self.key, self.url))
                self.document = self._document("ok", feed=feed, delays=station_delays(feed, self.calls))
            except urllib.error.HTTPError as error:
                self.document = self._document("error", f"HTTP {error.code}", delays=self.document["delays"])
            except (OSError, ValueError, IndexError) as error:
                self.document = self._document("error", type(error).__name__ + ": " + str(error)[:120],
                                               delays=self.document["delays"])
            return self.document

    def json(self):
        return json.dumps(self.snapshot(), separators=(",", ":")).encode()
