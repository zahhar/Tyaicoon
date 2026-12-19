# SPDX-License-Identifier: GPL-3.0-or-later
import argparse
import json
import tempfile
import unittest
from pathlib import Path

from harness.context import BuildContext
from harness.stages import ALL, Pipeline, StageError, StageStore, value_hash


def toy_pipeline():
    pipeline = Pipeline("toy")

    @pipeline.stage("a", version=1, writes=("x",))
    def a(context, s, args):
        rules = json.loads(context.reference("rules.json").read_text())
        s["x"] = {"value": rules["scale"] * context.config["k"]}
        context.records["toy-receipt"] = {"key": "toy-receipt", "sha256": "0" * 64}

    @pipeline.stage("b", version=1, reads=("x",), writes=("y",))
    def b(context, s, args):
        s["y"] = [s["x"]["value"] + 1]

    @pipeline.stage("c", version=1, writes=("z",))
    def c(context, s, args):
        s["z"] = context.config.get("other", 0) * 2 + getattr(args, "bonus", 0)

    @pipeline.stage("scene", version=1, reads=(ALL,), writes=(ALL,))
    def scene_stage(context, s, args):
        scene = s.scene()
        scene["total"] = scene["y"][0] + scene["z"]
        s.absorb(scene)

    return pipeline


class StageRegistryTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.configs = root / "configs"
        self.configs.mkdir()
        (self.configs / "rules.json").write_text('{"scale": 3}')
        self.sources = root / "sources"
        self.store_root = root / "stages"
        self.config = dict(
            id="toy", title="Toy", bbox=[5.0, 53.0, 5.1, 53.1], k=2, other=5, _directory=str(self.configs)
        )

    def tearDown(self):
        self.temp.cleanup()

    def run_once(self, pipeline=None, args=None, config=None):
        context = BuildContext(dict(config or self.config), self.sources)
        state = {}
        rows = (pipeline or toy_pipeline()).run(
            context, state, args or argparse.Namespace(bonus=1), store=StageStore(self.store_root)
        )
        return state, {r["name"]: r["hit"] for r in rows}, context

    def test_bbox_property_tracks_the_frame_when_an_area_keeps_its_id(self):
        pipeline = Pipeline("bounds")

        @pipeline.stage("footprints", version=1, writes=("north",))
        def footprints(context, s, args):
            s["north"] = context.bbox[3]

        self.run_once(pipeline)
        self.assertTrue(self.run_once(pipeline)[1]["footprints"])
        moved = dict(self.config, bbox=[5.0, 53.0, 5.1, 53.11])
        state, hits, _ = self.run_once(pipeline, config=moved)
        self.assertFalse(hits["footprints"])
        self.assertEqual(state["north"], 53.11)
        self.assertTrue(self.run_once(pipeline, config=moved)[1]["footprints"])

    def test_warm_run_hits_every_stage_and_restores_the_same_state(self):
        cold, hits, cold_context = self.run_once()
        self.assertEqual(hits, dict(a=False, b=False, c=False, scene=False))
        warm, hits, warm_context = self.run_once()
        self.assertEqual(hits, dict(a=True, b=True, c=True, scene=True))
        self.assertEqual(value_hash(cold), value_hash(warm))
        self.assertEqual(warm["total"], 3 * 2 + 1 + 5 * 2 + 1)
        self.assertEqual(warm_context.records, cold_context.records)

    def test_a_config_key_reruns_only_the_stages_that_read_it_and_their_dependants(self):
        self.run_once()
        _, hits, _ = self.run_once(config=dict(self.config, other=6))
        self.assertEqual(hits, dict(a=True, b=True, c=False, scene=False))
        _, hits, _ = self.run_once(config=dict(self.config, unrelated="new"))
        self.assertEqual(hits, dict(a=True, b=True, c=True, scene=True))

    def test_an_opened_file_and_an_argument_are_recorded_dependencies(self):
        self.run_once()
        (self.configs / "rules.json").write_text('{"scale": 4}')
        state, hits, _ = self.run_once()
        self.assertEqual(hits, dict(a=False, b=False, c=True, scene=False))
        self.assertEqual(state["x"]["value"], 8)
        _, hits, _ = self.run_once(args=argparse.Namespace(bonus=2))
        self.assertEqual(hits, dict(a=True, b=True, c=False, scene=False))

    def test_a_referenced_file_outside_the_profile_folder_is_a_dependency_too(self):
        # A study keeps its catalogue next to, not inside, the folder of the profile that names it by an absolute path.
        outside = Path(self.temp.name) / "study" / "catalogue.json"
        outside.parent.mkdir()
        outside.write_text('{"colour": "red"}')
        pipeline = Pipeline("outside")

        @pipeline.stage("catalogue", version=1, writes=("colour",))
        def catalogue(context, s, args):
            s["colour"] = json.loads(context.reference(str(outside)).read_text())["colour"]

        config = dict(self.config)
        self.assertEqual(self.run_once(pipeline, config=config)[0]["colour"], "red")
        self.assertTrue(self.run_once(pipeline, config=config)[1]["catalogue"])
        outside.write_text('{"colour": "green"}')
        state, hits, _ = self.run_once(pipeline, config=config)
        self.assertFalse(hits["catalogue"], "an edit to the file must rerun the stage")
        self.assertEqual(state["colour"], "green")
        self.assertTrue(self.run_once(pipeline, config=config)[1]["catalogue"])

    def test_unchanged_output_keeps_downstream_hits(self):
        self.run_once()
        # Same product k * scale, different inputs: a reruns, its output hash is the same, b stays cached.
        (self.configs / "rules.json").write_text('{"scale": 6}')
        _, hits, _ = self.run_once(config=dict(self.config, k=1))
        self.assertEqual(hits, dict(a=False, b=True, c=True, scene=True))

    def test_undeclared_writes_reads_and_context_fields_fail(self):
        pipeline = Pipeline("bad")

        @pipeline.stage("first", version=1, writes=("x",))
        def first(context, s, args):
            s["x"] = [1]

        @pipeline.stage("sneaky", version=1, reads=("x",), writes=("y",))
        def sneaky(context, s, args):
            s["x"].append(2)
            s["y"] = 1

        with self.assertRaisesRegex(StageError, "undeclared slots: \\['x'\\]"):
            self.run_once(pipeline)

        pipeline = Pipeline("bad-read")

        @pipeline.stage("reader", version=1, writes=("y",))
        def reader(context, s, args):
            s["y"] = s["x"]

        with self.assertRaisesRegex(StageError, "Undeclared read"):
            self.run_once(pipeline)

        pipeline = Pipeline("bad-context")

        @pipeline.stage("setter", version=1)
        def setter(context, s, args):
            context.flag = {1, 2}

        with self.assertRaisesRegex(StageError, "context fields: \\['flag'\\]"):
            self.run_once(pipeline)

    def test_declared_context_fields_are_restored_on_a_hit(self):
        pipeline = Pipeline("fields")

        @pipeline.stage("setter", version=1, context_fields=("flag",))
        def setter(context, s, args):
            context.flag = {1, 2}

        self.run_once(pipeline)
        _, hits, context = self.run_once(pipeline)
        self.assertTrue(hits["setter"])
        self.assertEqual(context.flag, {1, 2})

    def test_prune_keeps_the_last_runs_and_drops_older_entries(self):
        self.run_once()
        store = StageStore(self.store_root)
        store.record_run("toy")
        (self.configs / "rules.json").write_text('{"scale": 5}')
        for _ in range(2):
            context = BuildContext(dict(self.config), self.sources)
            store = StageStore(self.store_root)
            toy_pipeline().run(context, {}, argparse.Namespace(bonus=1), store=store)
            store.record_run("toy")
        before = len(list(self.store_root.glob("*/*/*/*.json.gz")))
        result = StageStore(self.store_root).prune(cap=0)
        after = list(self.store_root.glob("*/*/*/*.json.gz"))
        self.assertEqual(result["removed"], before - len(after))
        self.assertEqual(len(after), 4)  # one entry per stage of the last two (identical) runs
        _, hits, _ = self.run_once()
        self.assertTrue(all(hits.values()))

    def test_code_that_ran_is_a_recorded_dependency(self):
        from harness import stages

        pipeline = Pipeline("code")

        @pipeline.stage("family", version=1, writes=("family",))
        def family(context, s, args):
            from harness.building_fabric import family_for

            s["family"] = family_for("estate", "apartments", 30, 900)

        _, hits, _ = self.run_once(pipeline)
        entry = next(self.store_root.glob("toy/family/*/*.deps.json"))
        code = json.loads(entry.read_text())["code"]
        self.assertIn("building_fabric", code)
        self.assertNotIn("street_atlas", code)
        self.assertNotIn("buildings", code)
        _, hits, _ = self.run_once(pipeline)
        self.assertTrue(hits["family"])
        original = stages._module_sources["building_fabric"]
        stages._module_sources["building_fabric"] = original + "\n# edited\n"
        try:
            _, hits, _ = self.run_once(pipeline)
            self.assertFalse(hits["family"])
        finally:
            stages._module_sources["building_fabric"] = original

    def test_store_refuses_a_root_inside_the_project(self):
        from harness.context import ROOT

        with self.assertRaises(ValueError):
            StageStore(ROOT / "generated" / "stages")
