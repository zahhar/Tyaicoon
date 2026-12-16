# SPDX-License-Identifier: GPL-3.0-or-later
"""Delays of a station's trains from a GTFS Realtime feed (fictional trips; the feed is built by hand)."""

import urllib.error
import tempfile
import unittest
from pathlib import Path

from harness.rail_live import Poller, call_delay, decode, read_key, station_delays


def varint(value):
    value &= (1 << 64) - 1
    out = bytearray()
    while True:
        byte = value & 0x7F
        value >>= 7
        out.append(byte | (0x80 if value else 0))
        if not value:
            return bytes(out)


def number(n, value):
    return varint(n << 3) + varint(value)


def text(n, value):
    data = value.encode() if isinstance(value, str) else value
    return varint(n << 3 | 2) + varint(len(data)) + data


def stop(sequence, stop_id, arrival=None, departure=None, relation=None):
    body = number(1, sequence) + text(4, stop_id)
    if arrival is not None:
        body += text(2, number(1, arrival))
    if departure is not None:
        body += text(3, number(1, departure))
    if relation is not None:
        body += number(5, relation)
    return text(2, body)


def trip_update(trip_id, stops, original=None, relation=None):
    descriptor = text(1, trip_id) + (number(4, relation) if relation is not None else b"") + (
        text(8, original) if original else b"")
    return text(2, text(1, trip_id) + text(3, text(1, descriptor) + b"".join(stops)))


def feed(*entities, version="20261210", timestamp=1765900000):
    header = text(1, "2.0") + number(2, 0) + number(3, timestamp) + text(1001, version)
    return text(1, header) + b"".join(entities)


CALLS = [
    dict(trip="t-late", sequence=4, original="85:1_1"),
    dict(trip="t-carried", sequence=6),
    dict(trip="t-early", sequence=3),
    dict(trip="t-cancel", sequence=2),
    dict(trip="t-original", sequence=2, original="85:9_9"),
    dict(trip="t-none", sequence=2),
]
DATA = feed(
    trip_update("t-late", [stop(2, "a", departure=60), stop(4, "b", arrival=180, departure=240)], original="85:1_1"),
    trip_update("t-carried", [stop(3, "a", arrival=120, departure=120)]),
    trip_update("t-early", [stop(1, "a", departure=0), stop(3, "b", arrival=-60, departure=-30)]),
    trip_update("t-cancel", [stop(2, "a")], relation=3),
    trip_update("t-renamed", [stop(2, "a", departure=30)], original="85:9_9"),
)


class DecodeFeed(unittest.TestCase):
    def test_header_and_trips(self):
        parsed = decode(DATA)
        self.assertEqual((parsed["timestamp"], parsed["feed_version"]), (1765900000, "20261210"))
        self.assertEqual(set(parsed["trips"]), {"t-late", "t-carried", "t-early", "t-cancel", "t-renamed"})
        self.assertTrue(parsed["trips"]["t-cancel"]["canceled"])
        self.assertEqual(parsed["trips"]["t-renamed"]["original"], "85:9_9")

    def test_delays_at_a_call(self):
        delays = station_delays(decode(DATA), CALLS)
        self.assertEqual(delays["t-late"], dict(arrival=180, departure=240, canceled=False))
        self.assertEqual(delays["t-early"], dict(arrival=-60, departure=-30, canceled=False))
        self.assertTrue(delays["t-cancel"]["canceled"])
        self.assertNotIn("t-none", delays, "an unlisted trip has no report")

    def test_a_delay_carries_to_the_next_stops_until_the_next_update(self):
        trip = decode(DATA)["trips"]["t-carried"]
        self.assertEqual(call_delay(trip, 6), (120, 120, False))
        self.assertEqual(call_delay(trip, 2), (None, None, False), "nothing reported before the first update")
        late = decode(DATA)["trips"]["t-late"]
        self.assertEqual(call_delay(late, 3), (60, 60, False), "carried from the departure delay at stop 2")

    def test_a_trip_is_found_by_its_original_id_when_its_id_changed(self):
        delays = station_delays(decode(DATA), CALLS)
        self.assertEqual(delays["t-original"]["departure"], 30)

    def test_negative_delays_survive_the_sign_extended_encoding(self):
        self.assertEqual(station_delays(decode(DATA), CALLS)["t-early"]["arrival"], -60)


class PollerLimits(unittest.TestCase):
    def poller(self, outcomes, key="secret"):
        self.now, self.calls_made = 1000.0, []

        def opener(k, url):
            self.calls_made.append((k, url))
            result = outcomes.pop(0)
            if isinstance(result, Exception):
                raise result
            return result

        return Poller(CALLS, key, opener=opener, clock=lambda: self.now, min_interval=35)

    def test_at_most_one_request_per_interval_and_errors_keep_the_last_answer(self):
        poller = self.poller([DATA, urllib.error.HTTPError("u", 429, "Too Many", {}, None), DATA])
        first = poller.snapshot()
        self.assertEqual((first["status"], first["feed_version"]), ("ok", "20261210"))
        self.assertEqual(first["delays"]["t-late"]["departure"], 240)
        self.now += 10
        self.assertIs(poller.snapshot(), first)
        self.assertEqual(len(self.calls_made), 1)
        self.now += 30
        failed = poller.snapshot()
        self.assertEqual((failed["status"], failed["message"]), ("error", "HTTP 429"))
        self.assertEqual(failed["delays"], first["delays"], "the last good delays stay on the board")
        self.now += 36
        self.assertEqual(poller.snapshot()["status"], "ok")

    def test_without_a_key_nothing_is_requested(self):
        poller = self.poller([], key=None)
        self.assertEqual(poller.snapshot()["status"], "no key")
        self.assertEqual(self.calls_made, [])
        self.assertNotIn("secret", poller.json().decode())

    def test_the_key_is_never_part_of_the_document(self):
        self.assertNotIn("secret", self.poller([DATA]).json().decode())


class KeyLookup(unittest.TestCase):
    def test_environment_wins_over_the_file(self):
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder) / "key"
            file.write_text("from-file\n")
            self.assertEqual(read_key({"OPENTRANSPORTDATA_API_KEY": " from-env "}, file), "from-env")
            self.assertEqual(read_key({}, file), "from-file")
            self.assertIsNone(read_key({}, Path(folder) / "missing"))


if __name__ == "__main__":
    unittest.main()
