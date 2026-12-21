# SPDX-License-Identifier: GPL-3.0-or-later
"""Research starts with leads. Source checks and map inventories have separate scopes."""

import json
import shutil

from test_cli import CityCommands

from harness.context import ROOT
from harness.preview import draw


class Research(CityCommands):
    def setUp(self):
        super().setUp()
        self.study = self.root / "study"
        self.start = (
            "research",
            "start",
            "Porto",
            "--country",
            "Portugal",
            "--district",
            "Ribeira",
            "--language",
            "Portuguese",
            "--out",
            self.study,
        )
        self.ledger = self.study / "sources.json"
        self.report = self.study / "review.json"

    def test_research_folder_is_resumable(self):
        self.cli(*self.start)
        before = self.ledger.read_bytes()
        self.assertIn("Ribeira", (self.study / "BRIEF.md").read_text())
        self.assertIn("already exists", self.cli(*self.start, success=False))
        self.assertEqual(before, self.ledger.read_bytes())
        self.cli("research", "review", self.study, "--area", "orchard")
        report = json.loads(self.report.read_text())
        self.assertEqual(report["counts"], {"lead": 17})
        self.assertTrue(
            {"water", "lidar", "road_fleet", "transit_fleet", "stories"}
            <= set(report["topics_without_input_or_reference"])
        )
        self.assertFalse(report["map_input_recorded"])
        tags = report["extract"]
        self.assertEqual(tags["source"]["status"], "Synthetic")
        self.assertEqual(tags["counts"]["buildings"], 7)
        self.assertEqual(tags["counts"]["building_school"], 1)
        school = next(row for row in tags["named_building_checks"] if row["name"] == "Orchard School")
        self.assertEqual(school["check"], ["height", "roof"])

    def test_review_checks_the_map_source_and_rejects_incomplete_inputs(self):
        self.cli(*self.start)
        doc = json.loads(self.ledger.read_text())
        record = doc["records"][0]
        record["use"] = "input"
        self.ledger.write_text(json.dumps(doc))
        review = ("research", "review", self.study)
        self.assertIn("publisher", self.cli(*review, success=False))
        self.assertFalse(self.report.exists())
        project = self.root / "district"
        shutil.copytree(ROOT / "examples" / "orchard", project)
        config = project / "area.json"
        area = json.loads(config.read_text())
        url = "https://www.openstreetmap.org/copyright"
        area["source"] = dict(
            name="OpenStreetMap contributors",
            url=url,
            license="ODbL 1.0",
            date="2026-03-01",
            status="Observed",
        )
        area["title"] = "Test & <district>"
        config.write_text(json.dumps(area))
        record.update(
            publisher="OpenStreetMap contributors",
            url=url,
            terms_url=url,
            terms="ODbL 1.0",
            snapshot="2026-03-01",
            checked_on="2026-03-02",
            coverage="Test window",
            crs="EPSG:4326",
            evidence="Observed",
            notes="Fictional data for a metadata test",
        )
        self.ledger.write_text(json.dumps(doc))
        self.cli(*review, "--area", config)
        self.assertTrue(json.loads(self.report.read_text())["map_input_recorded"])
        record["snapshot"] = "2026-02-01"
        self.ledger.write_text(json.dumps(doc))
        self.cli(*review, "--area", config)
        self.assertFalse(json.loads(self.report.read_text())["map_input_recorded"])
        self.build(config, "--tiles")
        self.cli("package", self.output / "orchard-tiles", "--out", self.root / "site")
        html = (self.root / "site" / "index.html").read_text()
        self.assertIn("© OpenStreetMap contributors", html)
        self.assertIn('href="' + url + '"', html)
        self.assertIn("Test &amp; &lt;district&gt;", html)

    def test_query_converts_bounds_and_requests_members(self):
        cmd = ("research", "query", "--bbox")
        query = self.cli(*cmd, "-8.6", "41.1", "-8.5", "41.2")
        self.assertIn("[bbox:41.1,-8.6,41.2,-8.5]", query)
        self.assertIn("(._;>;);", query)
        self.assertNotIn("relation[type=multipolygon][natural=water]", query)
        extended = self.cli(*cmd, "-8.6", "41.1", "-8.5", "41.2", "--water")
        self.assertIn("relation[type=multipolygon][natural=water]", extended)
        self.assertIn("nwr[amenity=ferry_terminal]", extended)
        self.assertIn("(._;>;);", extended)
        self.assertIn("Invalid WGS84", self.cli(*cmd, "2", "1", "1", "3", success=False))

    def test_inventory_and_incomplete_overpass_response(self):
        self.cli(*self.start)
        project = self.root / "district"
        shutil.copytree(ROOT / "examples" / "orchard", project)
        config = project / "area.json"
        path = project / "district.osm"
        path.write_text("""<osm><meta osm_base="2026-05-01T10:00:00Z"/>
          <node id="1"><tag k="amenity" v="fuel"/><tag k="brand" v="Test Oil"/></node>
          <node id="2"><tag k="amenity" v="fountain"/></node>
          <node id="4"><tag k="amenity" v="ferry_terminal"/></node>
          <way id="5"><tag k="natural" v="water"/><tag k="water" v="lake"/></way>
          <way id="3"><tag k="waterway" v="stream"/><tag k="tunnel" v="yes"/></way>
        </osm>""")
        cmd = ("research", "review", self.study, "--area", config)
        self.cli(*cmd)
        inventory = json.loads(self.report.read_text())["extract"]
        self.assertEqual(inventory["fuel_networks"], {"Test Oil": 1})
        self.assertEqual(inventory["counts"]["underground_channel"], 1)
        self.assertEqual(inventory["counts"]["fountain"], 1)
        self.assertEqual(inventory["counts"]["water_type_lake"], 1)
        self.assertEqual(inventory["counts"]["ferry_terminal_or_pier"], 1)
        self.assertEqual(inventory["osm_base"], "2026-05-01T10:00:00Z")
        self.assertFalse(json.loads(self.report.read_text())["snapshot_date_matches"])
        path.write_text("<osm><remark>runtime error</remark></osm>")
        self.assertIn("incomplete", self.cli(*cmd, success=False))
        self.assertIn("incomplete", self.build(config, success=False))

    def test_preview_hides_a_buried_stream(self):
        features = []
        scene = dict(
            title="Park",
            bbox=[0, 0, 0.001, 0.001],
            buildings=dict(features=[]),
            geography=dict(features=features),
        )
        empty = draw(scene)
        props = dict(kind="water", underground=True)
        features.append(
            dict(properties=props, geometry=dict(type="LineString", coordinates=[[0, 0], [0.001, 0.001]]))
        )
        self.assertEqual(draw(scene), empty)
        props["underground"] = False
        self.assertNotEqual(draw(scene), empty)
