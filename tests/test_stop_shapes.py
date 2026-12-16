# SPDX-License-Identifier: GPL-3.0-or-later
"""A feed without shapes.txt gets routed shapes, so its buses can drive (fictional L-shaped street)."""

import tempfile
import unittest
from importlib.util import find_spec
from pathlib import Path
from zipfile import ZipFile

# Two-way residential street from west to a corner, then north; a footway shortcut buses may not use.
OSM = """<?xml version="1.0" encoding="UTF-8"?>
<osm version="0.6">
  <node id="1" lat="53.0000" lon="5.0000"/>
  <node id="2" lat="53.0000" lon="5.0030"/>
  <node id="3" lat="53.0020" lon="5.0030"/>
  <way id="10"><nd ref="1"/><nd ref="2"/><nd ref="3"/><tag k="highway" v="residential"/></way>
  <way id="11"><nd ref="1"/><nd ref="3"/><tag k="highway" v="footway"/></way>
</osm>
"""
BBOX = [4.9990, 52.9990, 5.0060, 53.0030]
TABLES = {
    "calendar": "service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n"
    "wd,1,1,1,1,1,0,0,20260101,20261231\n",
    "routes": "route_id,route_short_name,route_type\nr1,1,700\n",  # extended GTFS type: bus service
    "trips": "route_id,service_id,trip_id,trip_headsign\nr1,wd,t1,North\nr1,wd,t2,Field\n",
    "stops": "stop_id,stop_name,stop_lat,stop_lon\n"
    "a,West,53.00005,5.0002\nb,Corner,53.00005,5.0027\nc,North,53.0018,5.00305\nd,Field,53.0025,5.0055\n",
    "stop_times": "trip_id,arrival_time,departure_time,stop_id,stop_sequence\n"
    "t1,08:00:00,08:00:00,a,1\nt1,08:01:00,08:01:00,b,2\nt1,08:02:00,08:02:00,c,3\n"
    "t2,09:00:00,09:00:00,a,1\nt2,09:01:00,09:01:00,c,2\nt2,09:02:00,09:02:00,d,3\n",
}


@unittest.skipUnless(find_spec("osmium"), "requires requirements-city.txt")
class StopShapes(unittest.TestCase):
    def build(self):
        from harness.live_transit import service
        from harness.stop_shapes import derive

        with tempfile.TemporaryDirectory() as folder:
            osm, feed = Path(folder) / "district.osm", Path(folder) / "gtfs.zip"
            osm.write_text(OSM)
            with ZipFile(feed, "w") as z:
                for name, text in TABLES.items():
                    z.writestr(f"{name}.txt", text)
            original = service(str(feed), "x", "2026-12-16", "u", "t")
            return original, derive(original, osm, BBOX)

    def test_routed_shape_follows_the_street_round_the_corner(self):
        original, derived = self.build()
        self.assertEqual(original["shapes"], {})
        self.assertEqual(len(original["unmatched"]), 6)
        pattern = derived["patterns"][derived["trips"][0][4]]
        shape = derived["shapes"][pattern["shape"]]
        # The bus turns at the corner node instead of cutting along the footway.
        self.assertTrue(any(abs(lon - 5.003) < 1e-6 and abs(lat - 53.0) < 1e-6 for lon, lat, _ in shape))
        self.assertTrue(all(match is not None for match in pattern["matches"]))
        metres = [m for *_, m in shape]
        self.assertEqual(metres, sorted(metres))
        self.assertGreater(metres[-1], 380)
        self.assertEqual(derived["derivedShapes"]["status"], "Derived")
        self.assertEqual(derived["trips"][0][2], "bus")

    def test_a_stop_beyond_the_network_is_drawn_straight_and_counted(self):
        _, derived = self.build()
        self.assertEqual(derived["derivedShapes"]["straightLegs"], 1)
        self.assertEqual(derived["derivedShapes"]["shapes"], 2)
        # The cached input schedule is left as it was.
        self.assertNotIn("derivedShapes", self.build()[0])


if __name__ == "__main__":
    unittest.main()
