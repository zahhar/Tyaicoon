# SPDX-License-Identifier: GPL-3.0-or-later
"""A fictional town supplies a use register, a second building table and a paged source."""

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

from shapely.geometry import Point, box, mapping

from harness import register_records, registered_use, spinta
from harness.activity import compile_activity


class TownRegister(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.osm = self.root / "map.osm"
        self.osm.write_text(
            '<osm><node id="4" lon="0.5" lat="0.5"><tag k="shop" v="bakery"/>'
            '<tag k="level" v="0"/><tag k="opening_hours" v="24/7"/></node></osm>'
        )
        self.profile = self.root / "fabric.json"
        self.profile.write_text(json.dumps({"activity_file": "activity.json"}))
        self.uses = {"residential": [1], "service": [2], "retail": [3]}
        (self.root / "activity.json").write_text(json.dumps({"registered_uses": self.uses}))

    def test_build_and_refinement_share_the_register_but_activity_requires_agreement(self):
        def row(x, key, code):
            return (
                Point(x, 0.5),
                key,
                dict(record=key, code=code, label="sample", source="register", date="2025-01-01"),
            )

        features = [
            dict(
                id=i,
                geometry=mapping(box(i, 0, i + 1, 1)),
                properties={"footprint_source": "map", "_activity_tags": {"building": kind}},
            )
            for i, kind in enumerate(("yes", "yes", "office"))
        ]
        scene = dict(buildings=dict(features=features), metrics={})
        rows = [
            row(0.5, "a", 1),
            row(1, "boundary", 3),
            row(1.5, "shed", 2),
            row(1.5, "shop", 3),
            row(2.5, "mapped", 1),
        ]
        hints = registered_use.registered_use_by_feature(features, self.uses, rows)
        self.assertEqual([hints[i]["use"] for i in range(3)], ["residential", "retail", "residential"])

        def enrich(context, scene, config, owner):
            registered_use.attach_registered_uses(features, config["registered_uses"], rows, owner)

        context = SimpleNamespace(
            config={"building_fabric_file": self.profile.name}, reference=self.root.joinpath
        )
        compile_activity(context, scene, osm_snapshot=(self.osm, "2025-02-01"), enrich=enrich)
        props = [feature["properties"] for feature in features]
        self.assertEqual([p["activity"]["use"] for p in props], ["mixed", "unknown", "office"])
        self.assertEqual(props[0]["buildingLight"], dict(profile="residential", groundHours="24/7"))
        self.assertEqual(
            scene["metrics"]["building_activity"]["ambiguous"], [dict(record="boundary", candidates=[0, 1])]
        )

        props[2]["use_hint"] = {"use": "office"}

        @registered_use.with_registered_use
        def review(scene, path):
            self.assertEqual([p["use_hint"]["use"] for p in props], ["residential", "retail", "office"])
            raise RuntimeError("interrupted")

        with self.assertRaisesRegex(RuntimeError, "interrupted"):
            review(scene, self.profile)
        self.assertEqual([p.get("use_hint") for p in props], [None, None, {"use": "office"}])

    def test_no_register_uses_the_ordinary_osm_source(self):
        context = SimpleNamespace(
            config=dict(osm_file=self.osm.name, source={"date": "2025-02-02"}), reference=self.root.joinpath
        )
        scene = dict(buildings=dict(features=[]), metrics={})
        compile_activity(context, scene)
        self.assertEqual(scene["metrics"]["building_activity"]["osm_snapshot"], "2025-02-02")

    def test_only_unique_records_supply_observed_materials(self):
        config = dict(
            wall_codes={"brick": [7]},
            finish_codes={},
            renovated=dict(
                pre_cutoff_year=2010,
                energy_classes=[],
                external_finish_codes=[],
                criteria_need_pre_cutoff=["reconstruction"],
            ),
        )
        signature = dict(floors=2, year=1960, gross=18000, living=12000)
        building = dict(
            signature,
            key="lot",
            group="residential",
            floor_area=180,
            energy=None,
            recon_end=None,
            recon_start=None,
            heat=None,
        )
        match = dict(
            signature, wall=7, finish=None, footprint=90, energy=None, recon_start=None, recon_end=2016
        )
        for first, second in (([building], [match, match]), ([building, building], [match])):
            self.assertEqual(register_records.fingerprint_join(first, second)[0], {})
        joined, counts = register_records.fingerprint_join([building], [match])
        self.assertEqual(counts["residential: unique"], 1)
        records, _ = register_records.facts_records(
            config, [building], {"lot": (0.25, 0.25)}, joined, source_id="town", block_min_floors=3
        )
        self.assertEqual(records[0]["status"], {"wall": "Observed", "renovated": "Estimated"})
        self.assertEqual(records[0]["renovated_year"], 2016)
        self.assertEqual(records[0]["source"], "town")
        scene = self.root / "scene.json"
        scene.write_text(json.dumps({"buildings": {"features": [{"geometry": mapping(box(0, 0, 1, 1))}]}}))
        self.assertEqual(register_records.scene_coverage(records, scene)["footprints with wall"], 1)

    def test_spinta_pages_retry_and_offline_verification(self):
        spec = dict(
            key="tables/lots.gz",
            dataset="lots",
            name="Lots",
            select=["name"],
            filter=['area="Town"'],
            expect_rows=[2, 2],
            portal="https://example.test/town",
        )
        config = dict(
            pulls={"lots": spec},
            api="https://example.test/",
            page_size=2,
            attempts=2,
            delay_seconds=0,
            licence="test",
            licence_status="fictional",
        )
        fetch = Mock(
            side_effect=[
                b"retry",
                b'{"_data":[{"count()":2}]}',
                b'{"_data":[{"_id":"a","name":"One"},{"_id":"b","name":"Two"}]}',
                b'{"_data":[]}',
            ]
        )
        receipts = spinta.ensure(self.root, config, fetch=fetch, sleep=Mock(), log=Mock())
        self.assertIn("_id%3E%22b%22", fetch.call_args.args[0])
        self.assertEqual(receipts, spinta.ensure(self.root, config, offline=True, fetch=fetch, log=Mock()))
        self.assertEqual(fetch.call_count, 4)
        self.assertEqual(spinta.read_rows(self.root, spec), [{"name": "One"}, {"name": "Two"}])
        (self.root / spec["key"]).write_bytes(b"damaged")
        with self.assertRaises(spinta.PullError):
            spinta.read_rows(self.root, spec)
        with self.assertRaises(ValueError):
            spinta.cached(self.root, dict(spec, key="../outside.gz"))
