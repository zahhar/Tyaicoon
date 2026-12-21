# SPDX-License-Identifier: GPL-3.0-or-later
"""Exercise the same public commands as the README, with an empty private cache."""

import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from xml.etree import ElementTree
from zipfile import ZipFile

from test_live_transit_blocks import TABLES

from harness.context import ROOT


class CityCommands(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.output = self.root / "build"
        self.cache = self.root / "sources"

    def cli(self, *args, success=True):
        env = dict(os.environ, CITY_CACHE=str(self.cache), CITY_SOURCE_ROOTS="")
        result = subprocess.run(
            [ROOT / "city", *args], env=env, cwd=self.root, capture_output=True, text=True
        )
        self.assertEqual(result.returncode == 0, success, result.stdout + result.stderr)
        self.assertNotIn("Traceback", result.stderr)
        return result.stdout if success else result.stderr

    def build(self, area, *args, success=True):
        return self.cli("build", area, "--output", self.output, *args, success=success)


class LocalBuild(CityCommands):
    def test_synthetic_woodland_is_opt_in_and_needs_a_common_frame(self):
        sample = ROOT / "examples" / "orchard"
        config = json.loads((sample / "area.json").read_text())
        data = (sample / "district.osm").read_text().replace('v="meadow"', 'v="forest"')
        (self.root / "district.osm").write_text(data.replace('k="natural" v="tree"', 'k="amenity" v="bench"'))
        config.update(woodland_fill=True)
        path = self.root / "area.json"
        path.write_text(json.dumps(config))
        self.assertIn("woodland_origin", self.build(path, success=False))
        config.update(woodland_origin=[-2,39])
        path.write_text(json.dumps(config))
        self.build(path, "--tiles")
        scene = json.loads((self.output / "orchard" / "scene.json").read_text())
        self.assertGreater(scene["metrics"]["vegetation"]["syntheticCandidates"], 0)
        self.assertTrue(scene["vegetation"]["features"])
        for tree in scene["vegetation"]["features"]:
            self.assertEqual(tree["properties"]["evidence"]["position"], "Synthetic")
        self.cli("verify", self.output / "orchard-tiles", "--against", self.output / "orchard")

    def test_examples_are_reproducible_in_all_cache_modes(self):
        for name, buildings, trees in (("harbor", 41, 72), ("orchard", 7, 34)):
            folder = self.output / name
            tiles = self.output / (name + "-tiles")
            self.build(name, "--tiles", "--preview")
            scene = (folder / "scene.json").read_bytes()
            data = json.loads(scene)
            self.assertEqual(len(data["buildings"]["features"]), buildings)
            self.assertEqual(len(data["vegetation"]["features"]), trees)
            self.assertEqual(data["sources"][0]["status"], "Synthetic")
            self.assertNotIn(b"openstreetmap.org", scene)
            self.assertGreater(data["trafficNetwork"]["stats"]["lanes"], 0)
            self.assertGreater(len(ElementTree.parse(folder / "preview.svg").getroot()), 5)
            self.assertEqual(json.loads((folder / "stages.json").read_text())["hits"], 0)
            self.cli("verify", tiles, "--against", folder)
            hashes = {p.name: hashlib.sha256(p.read_bytes()).digest() for p in tiles.glob("*.json")}
            self.build(name, "--tiles", "--offline")
            self.assertEqual((folder / "scene.json").read_bytes(), scene)
            self.assertEqual(json.loads((folder / "stages.json").read_text())["runs"], 0)
            self.assertEqual(
                hashes, {p.name: hashlib.sha256(p.read_bytes()).digest() for p in tiles.glob("*.json")}
            )
            self.build(name, "--no-stage-cache")
            self.assertEqual((folder / "scene.json").read_bytes(), scene)

    def test_tampering_is_reported_for_tiles_and_sidecars(self):
        self.build("harbor", "--tiles")
        tiles = self.output / "harbor-tiles"
        data = json.loads((tiles / "scene.json").read_text())
        for name in (data["tiles"][0]["file"], data["tiles"][0]["props"], data["trafficNetwork"]["file"]):
            file = tiles / name
            old = file.read_bytes()
            file.write_bytes(old + b" ")
            self.assertIn("Checksum mismatch", self.cli("verify", tiles, success=False))
            file.write_bytes(old)

    def test_relative_paths_clock_and_rebuild_after_edit(self):
        project = self.root / "my district"
        shutil.copytree(ROOT / "examples" / "orchard", project)
        config = project / "area.json"
        opts = json.loads(config.read_text())
        opts.update(id="custom", title="Pine & <Plum>", terrain_file="elevations.json")
        grid = dict(
            bbox=opts["bbox"], columns=2, rows=2, elevations=[4, 5, 6, 7], source="Made up", datum="Local"
        )
        terrain = project / "elevations.json"
        terrain.write_text(json.dumps(grid))
        config.write_text(json.dumps(opts))
        self.build(config, "--preview", "--tiles")
        output = self.output / "custom"
        self.assertIn("Pine &amp; &lt;Plum&gt;", (output / "preview.svg").read_text())
        data = json.loads((output / "scene.json").read_text())
        self.assertEqual(data["clock"]["timeZone"], "UTC")
        self.assertEqual(data["terrain"]["elevations"], [4, 5, 6, 7])
        xml = project / opts["osm_file"]
        xml.write_text(xml.read_text().replace('v="Orchard School"', 'v="New School"'))
        self.build(config)
        self.assertIn("New School", (output / "scene.json").read_text())
        report = json.loads((output / "stages.json").read_text())
        self.assertTrue(0 < report["hits"] < len(report["stages"]))
        terrain.write_text(json.dumps(dict(grid, elevations=[0])))
        self.assertIn("elevation", self.build(config, success=False))

    def test_local_service_and_calendar_exceptions(self):
        project = self.root / "feed"
        shutil.copytree(ROOT / "examples" / "orchard", project)
        config = project / "area.json"
        opts = json.loads(config.read_text())
        opts["transit"] = dict(
            file="service.zip", date="2026-12-04", url="urn:demo:service", terms="Synthetic",
            realtime=dict(url="/api/vehicles", interval=20, attribution="Synthetic positions", onByDefault=True, ignored=1),
        )
        config.write_text(json.dumps(opts))
        with ZipFile(project / "service.zip", "w") as archive:
            for name, content in TABLES.items():
                if name != "calendar_dates":
                    archive.writestr(name + ".txt", content)
        self.build(config, "--tiles")
        folder = self.output / "orchard-tiles"
        service = json.loads((folder / "scene.json").read_text())["liveTransit"]
        self.assertEqual(len(json.loads((folder / service["file"]).read_text())["trips"]), 4)
        self.assertEqual(
            service["realtime"],
            dict(url="/api/vehicles", interval=20, attribution="Synthetic positions", onByDefault=True),
        )
        timetable = json.loads((folder / service["file"]).read_text())
        self.assertTrue(timetable["routes"])
        self.assertTrue({(row[1], row[2]) for row in timetable["trips"]} <= {tuple(v) for v in timetable["routes"].values()})
        site = self.root / "site"
        self.cli("package", folder, "--out", site)
        installed = site / "generated" / "orchard-tiles" / service["file"]
        self.assertEqual(installed.read_bytes(), (folder / service["file"]).read_bytes())

    def test_package_copies_only_verified_runtime_files(self):
        self.build("harbor", "--tiles")
        tiles = self.output / "harbor-tiles"
        site = self.root / "site"
        for stale in ("private.osm", ".env", "stages.json", "props-0-0-0123456789abcdef.json"):
            (tiles / stale).write_text("private")
        self.cli("package", tiles, "--out", site)
        staged = site / "generated" / tiles.name
        self.cli("verify", staged, "--against", self.output / "harbor")
        self.assertEqual({p.name for p in site.iterdir()}, {"index.html", "preview.svg", "generated"})
        self.assertIn("generated/harbor-tiles/scene.json", (site / "index.html").read_text())
        self.assertIn("Synthetic", (site / "index.html").read_text())
        self.assertGreater(len(ElementTree.parse(site / "preview.svg").getroot()), 5)
        self.assertTrue(all(p.read_bytes() != b"private" for p in staged.rglob("*") if p.is_file()))
        self.assertIn("already exists", self.cli("package", tiles, "--out", site, success=False))
        damaged = json.loads((tiles / "scene.json").read_text())["tiles"][0]["file"]
        (tiles / damaged).write_text("broken")
        other = self.root / "second"
        self.assertIn("Checksum mismatch", self.cli("package", tiles, "--out", other, success=False))
        self.assertFalse(other.exists())

    def test_reject_bad_config_and_target_collision(self):
        config = self.root / "area.json"
        config.write_text(json.dumps(dict(id="../oops", title="Oops", bbox=[0, 0, 1, 1])))
        self.assertIn("slug", self.build(config, success=False))
        self.build("harbor")
        folder = self.output / "harbor"
        self.assertIn("separate output", self.cli("export-tiles", folder, "--out", folder, success=False))
        self.cli("verify", folder)

    def test_fresh_osm_input_preserves_attribution_and_height_evidence(self):
        folder = self.root / "input"
        shutil.copytree(ROOT / "examples" / "orchard", folder)
        config = folder / "area.json"
        opts = json.loads(config.read_text())
        opts["source"] = dict(
            name="OpenStreetMap contributors",
            url="https://www.openstreetmap.org/copyright",
            license="ODbL 1.0",
            date="2026-12-16",
            status="Observed",
        )
        config.write_text(json.dumps(opts))
        self.build(config)
        data = json.loads((self.output / "orchard/scene.json").read_text())
        self.assertEqual(data["sources"][0], opts["source"])
        school = next(
            f["properties"]
            for f in data["buildings"]["features"]
            if f["properties"]["building_type"] == "school"
        )
        self.assertAlmostEqual(school["height_m"], 9.6)
        self.assertEqual(school["height_status"], "Estimated")
        self.assertEqual(school["fabric"]["family"], "brick")
        self.assertEqual(school["fabric"]["roof"], "gabled")
