# SPDX-License-Identifier: GPL-3.0-or-later
"""Exercise the author export with fictional cities and an offline registry snapshot."""

import copy
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

from harness.airfield_network import pack_airfield
from harness.city_card import MAX_INDEX_BYTES, snapshot, validate_card
from harness.context import ROOT

REVISION = "0123456789abcdef0123456789abcdef01234567"
AIRPORT = {"icao": "XXAH", "name": "Fictional Harbor Airport", "lon": -3.2, "lat": 53.1, "iata": "XAH"}
TRAVEL = {"id": "fictional-harbor", "name": "Fictional Harbor", "play": "https://example.org/harbor/",
          "airports": [AIRPORT], "preview": "https://example.org/images/harbor.png?v=1", "credits": "Harbor team"}


def card(**updates):
    return {"version": 1, **copy.deepcopy(TRAVEL), "engine": REVISION, **updates}


class CityCard(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        folder = Path(temp.name)
        self.config = folder / "city-config.json"
        self.scene = folder / "scene.json"
        self.index = folder / "index.json"
        self.output = folder / "dist"
        self.entries = folder / "cities"
        self.write(self.config, {"travel": TRAVEL})
        self.write(self.index, {"version": 1, "cities": []})
        self.scene_for(1)

    def write(self, file, value):
        file.write_text(json.dumps(value), encoding="utf-8")

    def scene_for(self, version, fields=None):
        if fields is None:
            field = {"id": "XXAH", "id_source": "Synthetic", "nodes": [], "edges": [], "stands": [],
                     "holds": [], "exits": [], "runways": [{"id": "r1", "length_m": 2600, "width_m": 45,
                     "ends": [{"threshold": [0, -1300], "heading_deg": 180}]}]}
            if version == 3:
                field = pack_airfield(field)
            fields = [field]
        self.write(self.scene, {"version": version, "airfield_network": {"origin": [-3.2, 53.1], "airfields": fields}})

    def export(self, *, success=True, engine=REVISION):
        args = [ROOT / "city", "city-card", self.config, "--scene", self.scene.parent, "--out", self.output,
                "--index", self.index, "--entry", self.entries]
        if engine is not None:
            args += ["--engine", engine]
        result = subprocess.run(args, cwd=ROOT, capture_output=True, text=True)
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        return result.stderr

    def test_export_is_repeatable_and_keeps_registry_editions(self):
        orchard = card(id="orchard", play="https://example.org/orchard/")
        coast = card(id="coast", play="https://example.org/coast/")
        checked = "2026-12-20T23:00:00Z"
        self.write(self.index, {"version": 1, "checkedAt": checked, "cities": [orchard, coast]})
        self.export()
        paths = (self.output / "city.json", self.output / "cities.json", self.entries / "fictional-harbor.json")
        self.assertEqual([json.loads(path.read_text()) for path in paths],
                         [card(), {"version": 1, "checkedAt": checked, "cities": [coast, orchard]}, card()])
        plain = [path.read_bytes() for path in paths]
        self.scene_for(3)
        self.export()
        self.assertEqual([path.read_bytes() for path in paths], plain)

    def test_missing_airport_or_runway_stops_export(self):
        self.scene_for(3, [{"id": "XXAH", "runways": []}, {"id": "XXZZ", "runways": [{}]}])
        self.assertIn("XXAH", self.export(success=False))
        self.assertFalse(self.output.exists())

    def test_requires_available_runway_length_and_width(self):
        end = {"threshold": [0, -1000], "heading_deg": 360, "displaced_m": 200}
        runway = {"id": "r1", "length_m": 1999, "width_m": 30, "ends": [end]}
        field = {"id": "XXAH", "runways": [runway]}
        self.scene_for(1, [field])
        self.assertIn("A320-capable runway", self.export(success=False))
        runway.update(length_m=2000, width_m=29)
        self.scene_for(1, [field])
        self.assertIn("A320-capable runway", self.export(success=False))
        runway.update(width_m=30)
        self.scene_for(1, [field])
        self.export()

    def test_rejects_misplaced_airport_when_scene_frame_is_known(self):
        self.write(self.config, {"travel": {**TRAVEL, "airports": [{**AIRPORT, "lon": -3.2, "lat": 54.0}]}})
        self.assertIn("more than 10 km", self.export(success=False))

    def test_bounds_index_size_before_reading(self):
        self.index.write_bytes(b" " * (MAX_INDEX_BYTES + 1))
        self.assertIn("exceeds 2,000,000 bytes", self.export(success=False))
        self.assertFalse(self.output.exists())

    def test_rejects_registry_collisions_and_invalid_cards_before_writing(self):
        for cities in ([card(id="other")], [card(), card(play="https://example.net/")], [card(version=True)]):
            with self.subTest(cities=cities):
                self.write(self.index, {"version": 1, "cities": cities})
                self.export(success=False)
                self.assertFalse(self.output.exists())

    def test_unconfigured_city_writes_nothing(self):
        self.write(self.config, {})
        self.assertIn("travel", self.export(success=False))
        self.assertFalse(self.output.exists())

    def test_schema_rejects_bad_urls_codes_and_coordinates(self):
        for bad in (
            card(id="Capital"), card(id="a" * 49), card(name=" "), card(engine="bad"),
            card(name="name\u202e"), card(airports=[]),
            card(play="https://example.org/harbor"), card(play="https://example.org/harbor/?"),
            card(play="https://example.org/harbor/#"), card(play="https://example.org/harbor/../"),
            card(play="https://localhost/"), card(play="https://example.org:443/"),
            card(play="https://test:secret@example.org/"), card(play="https://127.0.0.1/"),
            card(play="https://xn--viln-pna.example.org/"),
            card(preview="http://example.org/"), card(airports=[AIRPORT, AIRPORT]),
            card(airports=[{**AIRPORT, "icao": "xxah"}]), card(airports=[{**AIRPORT, "iata": "123"}]),
            card(airports=[{**AIRPORT, "lat": 91}]), card(airports=[{**AIRPORT, "lon": float("nan")}]),
            card(airports=[{**AIRPORT, "lat": True}]),
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                validate_card(bad)

    def test_gateway_modes_and_versions(self):
        gateway = {"mode": "train", "code": "COAST-1", "name": "Fictional Station", "lat": 53.1, "lon": -3.2}
        for mode in ("train", "bus", "ship"):
            item = {**gateway, "mode": mode}
            for airports in (None, [], [AIRPORT]):
                entry = card(version=2, gateways=[item])
                if airports is None:
                    del entry["airports"]
                else:
                    entry["airports"] = airports
                validate_card(entry)
        validate_card(card(version=2, gateways=[gateway, {**gateway, "mode": "bus"}]))
        for changes in ({"mode": "air"}, {"code": "lt-vno"}, {"code": "A--B"}, {"code": "A" * 25},
                        {"name": ""}, {"name": "A" * 101}, {"lat": True}, {"lon": float("nan")},
                        {"lat": 91}, {"extra": 1}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                validate_card(card(version=2, gateways=[{**gateway, **changes}]))
        for entry in (card(version=2, airports=[], gateways=[]), card(gateways=[gateway]),
                      card(version=2, gateways=[gateway, gateway]),
                      card(version=2, gateways=[{**gateway, "code": str(n)} for n in range(129)])):
            with self.assertRaises(ValueError):
                validate_card(entry)
        with self.assertRaises(ValueError):
            snapshot({"version": 1, "cities": [card(version=2, gateways=[gateway])]}, card())

    def test_hosted_and_submitted_cards_share_the_utf8_budget(self):
        stations = [{"mode": "train", "code": f"{n:024d}", "name": "𠮷" * 100, "lat": 53.1, "lon": -3.2}
                    for n in range(128)]
        travel = {**TRAVEL, "gateways": stations}
        self.write(self.config, {"travel": travel})
        self.export()
        hosted = (self.output / "city.json").read_bytes()
        self.assertLessEqual(len(hosted), 65536)
        entry = self.entries / "fictional-harbor.json"
        self.assertEqual(hosted, entry.read_bytes())
        travel["preview"] = "https://example.org/" + "a" * 1900
        travel["credits"] = "𠮷" * 240
        for station in stations:
            station.update(lat=53.12345678912345, lon=-3.12345678912345)
        self.write(self.config, {"travel": travel})
        self.assertIn("65,536", self.export(success=False))
        self.assertEqual(hosted, (self.output / "city.json").read_bytes())
        self.assertEqual(hosted, entry.read_bytes())

    def test_station_only_export_and_legacy_projection(self):
        gateway = {"mode": "train", "code": "COAST-1", "name": "Fictional Station", "lat": 53.1, "lon": -3.2}
        station = card(version=2, id="station", play="https://example.org/station/", gateways=[gateway])
        del station["airports"]
        mixed = card(version=2, id="mixed", play="https://example.org/mixed/", gateways=[gateway])
        old = card(id="old", play="https://example.org/old/")
        self.write(self.config, {"travel": {"id": "fictional-harbor", "name": "Fictional Harbor",
                                           "play": TRAVEL["play"], "gateways": [gateway]}})
        self.write(self.scene, {"version": 3})
        self.write(self.index, {"version": 2, "cities": [station, mixed, old]})
        self.export()
        self.assertNotIn("airports", json.loads((self.output / "city.json").read_text()))
        legacy = json.loads((self.output / "cities.json").read_text())
        self.assertEqual(legacy["version"], 1)
        self.assertEqual([x["id"] for x in legacy["cities"]], ["mixed", "old"])
        for entry in legacy["cities"]:
            validate_card(entry)
            self.assertNotIn("gateways", entry)
        modern = json.loads((self.output / "index-v2.json").read_text())
        self.assertEqual(modern["cities"], [mixed, old, station])
