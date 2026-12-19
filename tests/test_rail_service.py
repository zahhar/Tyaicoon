# SPDX-License-Identifier: GPL-3.0-or-later
"""Train calls routed to their platform track on a fictional two-track station (docs/BUILD.md)."""

import tempfile
import unittest
from importlib.util import find_spec
from pathlib import Path
from zipfile import ZipFile

# Two parallel east-west tracks about 11 m apart, running well beyond the district. Stop positions carry the
# platform reference; a siding branches off track 2 and must not be taken as a through route.
OSM = """<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="1" lat="0.0000" lon="-0.0040"/><node id="2" lat="0.0000" lon="-0.0005"/>
  <node id="3" lat="0.0000" lon="0.0000"><tag k="public_transport" v="stop_position"/><tag k="railway" v="stop"/><tag k="local_ref" v="1"/></node>
  <node id="4" lat="0.0000" lon="0.0005"/><node id="5" lat="0.0000" lon="0.0040"/>
  <node id="6" lat="0.0001" lon="-0.0040"/><node id="7" lat="0.0001" lon="-0.0005"/>
  <node id="8" lat="0.0001" lon="0.0000"><tag k="public_transport" v="stop_position"/><tag k="railway" v="stop"/><tag k="local_ref" v="2"/></node>
  <node id="9" lat="0.0001" lon="0.0005"/><node id="10" lat="0.0001" lon="0.0040"/>
  <way id="100"><nd ref="1"/><nd ref="2"/><nd ref="3"/><nd ref="4"/><nd ref="5"/><tag k="railway" v="rail"/></way>
  <way id="101"><nd ref="6"/><nd ref="7"/><nd ref="8"/><nd ref="9"/><nd ref="10"/><tag k="railway" v="rail"/></way>
</osm>
"""
BBOX = [-0.0015, -0.0005, 0.0015, 0.0006]
STOPS = (
    "stop_id,stop_name,stop_lat,stop_lon,parent_station,platform_code\n"
    "S,Mitte,0.00005,0.0,,\n"
    "S1,Mitte,0.0,0.0,S,1\nS2A,Mitte,0.0001,0.0,S,2A\nSX,Mitte,0.00005,0.0,S,\n"
    "W,Westen,0.0,-0.05,,\nE,Osten,0.0,0.05,,\n"
)
ROWS = [  # trip, stop, sequence, arrival, departure
    ("through", "W", 1, "09:50:00", "09:50:00"), ("through", "S1", 2, "10:00:00", "10:01:00"), ("through", "E", 3, "10:10:00", "10:10:00"),
    ("ends", "W", 1, "10:20:00", "10:20:00"), ("ends", "S2A", 2, "10:30:00", "10:30:00"),
    ("starts", "S2A", 1, "10:40:00", "10:40:00"), ("starts", "E", 2, "10:50:00", "10:50:00"),
    ("nogleis", "W", 1, "11:00:00", "11:00:00"), ("nogleis", "SX", 2, "11:10:00", "11:11:00"), ("nogleis", "E", 3, "11:20:00", "11:20:00"),
]


@unittest.skipUnless(find_spec("osmium"), "requires requirements-city.txt")
class RailService(unittest.TestCase):
    def run_service(self, rules=()):
        from harness.rail_service import service

        with tempfile.TemporaryDirectory() as folder:
            osm, feed = Path(folder) / "district.osm", Path(folder) / "gtfs.zip"
            osm.write_text(OSM)
            tables = {
                "agency": "agency_id,agency_name\na,Fictional Rail\n",
                "calendar": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
                "d,1,1,1,1,1,1,1,20260101,20261231\n",
                "routes": "route_id,agency_id,route_short_name,route_desc,route_type\nr,a,S7,S,2\nbus,a,9,,3\n",
                "trips": "route_id,service_id,trip_id,trip_headsign,trip_short_name,block_id\n"
                "r,d,through,Osten,100,\nr,d,ends,Mitte,200,B1\nr,d,starts,Osten,300,B1\nr,d,nogleis,Osten,400,\n"
                "bus,d,bus,Osten,,\n",
                "stops": STOPS,
                "stop_times": "trip_id,stop_id,stop_sequence,arrival_time,departure_time\n"
                + "".join(f"{t},{s},{n},{a},{d}\n" for t, s, n, a, d in ROWS)
                + "bus,S1,1,10:00:00,10:00:00\n",
            }
            with ZipFile(feed, "w") as z:
                for name, text in tables.items():
                    z.writestr(f"{name}.txt", text)
            spec = dict(date="2026-12-16", station="S", name="Mitte", url="u", terms="t", live={"url": "x"},
                        title="Bahnhof Mitte", buildings=["building-osm-way-1"],
                        consists=[dict(match=dict(line="S7"), name="Fictional unit", length_m=60)], platform_rules=list(rules))
            return service(osm, BBOX, spec, feed)

    def test_calls_are_routed_over_the_mapped_tracks_to_their_platform(self):
        d = self.run_service()
        calls = {c["trip"]: c for c in d["calls"]}
        self.assertEqual(set(calls), {"through", "ends", "starts", "nogleis"}, "buses are not trains")
        through = d["paths"][calls["through"]["path"]]
        line = through["line"]
        self.assertLess(line[0][0], -0.0010)
        self.assertGreater(line[-1][0], 0.0010)
        self.assertTrue(all(abs(lat) < 1e-9 for _, lat, _ in line), "track 1 only")
        self.assertAlmostEqual(calls["through"]["stop_m"], 0.5 * line[-1][2], delta=40)
        # A sector letter belongs to its track: 2A is track 2 (the northern one).
        arriving = d["paths"][calls["ends"]["path"]]["line"]
        self.assertTrue(all(abs(lat - 0.0001) < 1e-9 for _, lat, _ in arriving))
        self.assertEqual(calls["ends"]["platform"], "2A")
        self.assertEqual(through["tunnels"], [])

    def test_trains_that_start_or_end_here_stop_at_the_end_of_their_path(self):
        d = self.run_service()
        calls = {c["trip"]: c for c in d["calls"]}
        self.assertEqual(calls["starts"]["stop_m"], 0)
        ends = d["paths"][calls["ends"]["path"]]["line"]
        self.assertAlmostEqual(calls["ends"]["stop_m"], ends[-1][2], delta=1.0)

    def test_a_train_that_ends_hands_over_to_the_next_on_its_block(self):
        d = self.run_service()
        calls = d["calls"]
        ends = next(c for c in calls if c["trip"] == "ends")
        starts = calls[ends["continues"]]
        self.assertEqual(starts["trip"], "starts")
        self.assertEqual((ends["stands_until"], starts["stands_from"]), (starts["departure"], ends["arrival"]))
        self.assertEqual(d["coverage"]["turns"]["block"], 1)

    def test_an_unpublished_platform_is_kept_for_the_board_but_not_drawn(self):
        d = self.run_service()
        gap = next(c for c in d["calls"] if c["trip"] == "nogleis")
        self.assertNotIn("path", gap)
        self.assertEqual(gap["platform"], "")
        self.assertEqual(d["coverage"]["unplaced"], {"platform not published": 1})
        self.assertEqual(d["coverage"]["drawn"], 3)

    def test_a_host_rule_places_an_unpublished_platform_and_marks_it_as_estimated(self):
        d = self.run_service(rules=[dict(match=dict(trip="nogleis"), platform="2", evidence="Fictional note")])
        gap = next(c for c in d["calls"] if c["trip"] == "nogleis")
        self.assertEqual((gap["platform"], gap["platform_estimate"]), ("2", "Fictional note"))
        self.assertIn("path", gap)
        self.assertEqual(d["coverage"]["unplaced"], {})
        published = next(c for c in d["calls"] if c["trip"] == "through")
        self.assertNotIn("platform_estimate", published, "a published platform is never overridden")

    def test_consists_station_title_and_live_settings_are_carried_to_the_sidecar(self):
        d = self.run_service()
        self.assertEqual(next(c for c in d["calls"] if c["trip"] == "through")["consist"]["name"], "Fictional unit")
        self.assertEqual((d["title"], d["buildings"]), ("Bahnhof Mitte", ["building-osm-way-1"]))
        self.assertEqual(d["live"], {"url": "x"})
        self.assertEqual(d["calls"][0]["sequence"], 2)


class TurnaroundSectors(unittest.TestCase):
    """A long track holds two short trains at once; the one that ends must still be linked to the one that starts."""

    @staticmethod
    def call(platform, arrival=None, departure=None, line="S1", block=None):
        return dict(path=0, platform=platform, arrival=arrival, departure=departure, line=line, _block=block)

    def test_a_train_on_another_sector_of_the_track_is_not_in_the_way(self):
        from harness.rail_service import _turnarounds

        calls = [self.call("1D", arrival=1000), self.call("1A-C", departure=1100, line="S24"), self.call("1D", departure=1400)]
        turns = _turnarounds(calls, 3600)
        self.assertEqual(turns["same track"], 1)
        self.assertEqual(calls[0]["continues"], 2)
        self.assertEqual((calls[0]["stands_until"], calls[2]["stands_from"]), (1400, 1000))
        self.assertNotIn("continues", calls[1])

    def test_a_train_on_the_same_sector_still_blocks_the_link(self):
        from harness.rail_service import _turnarounds

        calls = [self.call("1D", arrival=1000), self.call("1", arrival=1100, departure=1200, line="IC"), self.call("1D", departure=1400)]
        self.assertEqual(_turnarounds(calls, 3600).get("same track", 0), 0)
        self.assertNotIn("continues", calls[0])

    def test_an_unlinked_end_and_start_on_one_track_follow_each_other_instead_of_overlapping(self):
        from harness.rail_service import _separate

        end = self.call("4AB", arrival=1000)
        start = self.call("4AB", departure=1220)
        other = self.call("2", departure=1100)
        calls = [end, start, other]
        self.assertEqual(_separate(calls, 40), 1)
        self.assertEqual(end["stands_until"], start["stands_from"])
        self.assertLessEqual(end["stands_until"], 1000 + 180)
        self.assertGreaterEqual(end["stands_until"] - end["arrival"], 40)
        self.assertGreaterEqual(start["departure"] - start["stands_from"], 40)
        self.assertNotIn("stands_from", other)
        far = [self.call("4AB", arrival=1000), self.call("4AB", departure=2000)]
        self.assertEqual(_separate(far, 40), 0, "an hour apart they never meet")

    def test_sector_codes(self):
        from harness.rail_service import _sectors, _share

        self.assertEqual(_sectors("1A-C"), {"A", "B", "C"})
        self.assertEqual(_sectors("4D"), {"D"})
        self.assertIsNone(_sectors("4"))
        self.assertTrue(_share("4", "4D") and _share("1A-C", "1B") and not _share("1A-C", "1D"))


if __name__ == "__main__":
    unittest.main()
