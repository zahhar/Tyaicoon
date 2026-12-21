# SPDX-License-Identifier: GPL-3.0-or-later
"""`./city refine` carries the viewer geometry settings into the manifest it writes (docs/REFINE.md)."""
import hashlib
import json
from pathlib import Path
import tempfile
import unittest

from harness import scene_tiles as tiles
from harness.context import write_json
from harness.visible_city import assemble, read
from test_scene_tiles import ORIGIN, synthetic

SETTINGS = {"roof_detail": "exact", "strip_tolerance_m": 0.01, "landmark_tiers": True}


class GeometryCarry(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.base = self.root / "base"
        atlas = self.base / "port"
        atlas.mkdir(parents=True)
        scene = synthetic()
        house = scene["buildings"]["features"][0]
        self.host = house["id"]
        house["properties"]["activity"] = {"condition": "under construction"}
        write_json(atlas / "block.json", scene)
        detail = dict(id="block", scene="block.json", title=scene["title"], bbox=scene["bbox"],
                      sha256=hashlib.sha256((atlas / "block.json").read_bytes()).hexdigest())
        write_json(atlas / "scene.json", dict(version=2, kind="street-atlas", title="Port",
                                             bbox=scene["bbox"], details=[detail]))
        sources, extra = tiles.sources_for(atlas / "scene.json")
        self.export(self.base / "port-tiles", sources, extra)
        write_json(self.root / "sites.json", dict(sites=[dict(disposition="status", condition="complete",
                   targets=[self.host], evidence="Synthetic inspection")]))
        # The city configuration the settings may name; only its geometry block is read.
        write_json(self.root / "city.json", dict(id="port", geometry=SETTINGS))
        self.config = self.root / "settings.json"

    def export(self, directory, sources, extra, **options):
        return tiles.export(sources, directory, ORIGIN, **extra, **options)

    def settings(self, **keys):
        write_json(self.config, dict(city="port", profiles=dict(sites="sites.json"), **keys))
        return self.config

    def manifest(self, out):
        return read(out / "port-tiles" / "scene.json")

    def files(self, root):
        return {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}

    def test_without_the_key_the_manifest_is_what_it_was(self):
        first = assemble(self.settings(), self.base, self.root / "first")
        self.assertNotIn("geometry", self.manifest(first))
        self.assertNotIn("_geometry", read(first / "evidence.json"))
        # A base that already has a block keeps it untouched when the settings say nothing.
        manifest = self.manifest(self.base)
        manifest["geometry"] = dict(sorted(SETTINGS.items()))
        write_json(self.base / "port-tiles" / "scene.json", manifest)
        second = assemble(self.settings(), self.base, self.root / "second")
        self.assertEqual(self.manifest(second)["geometry"], dict(sorted(SETTINGS.items())))
        self.assertNotIn("_geometry", read(second / "evidence.json"))

    def test_the_block_or_the_named_configuration_gives_what_the_export_writes(self):
        sources, extra = tiles.sources_for(self.base / "port" / "scene.json")
        exported = self.export(self.root / "exported", sources, extra, geometry=SETTINGS)["geometry"]
        by_block = assemble(self.settings(geometry=SETTINGS), self.base, self.root / "block")
        by_name = assemble(self.settings(geometry="city.json"), self.base, self.root / "named")
        self.assertEqual(self.manifest(by_block)["geometry"], exported)
        self.assertEqual(self.manifest(by_name)["geometry"], exported)
        self.assertEqual(self.files(by_block), self.files(by_name) | {
            Path("evidence.json"): (by_block / "evidence.json").read_bytes()})
        evidence = read(by_name / "evidence.json")["_geometry"]
        self.assertEqual((evidence["source"], evidence["before"], evidence["changed"]), ("city.json", None, True))
        self.assertEqual(evidence["after"], exported)
        # The pass still ran, and the layer index lists the new global layer.
        self.assertEqual(len(read(by_name / "audit.json")["changed"]), 1)
        self.assertIn("geometry", self.manifest(by_name)["layers"]["global"])

    def test_bad_settings_stop_the_run_before_anything_is_written(self):
        write_json(self.root / "nogeometry.json", dict(id="port"))
        for value, error in [
            ({"roof_detail": "grid2"}, "Invalid geometry.roof_detail"),
            ({"unknown": 1}, "Unknown geometry setting"),
            ({"landmark_tiers": False}, "Invalid geometry.landmark_tiers"),
            ("missing.json", "no city configuration"),
            ("nogeometry.json", "has no geometry block"),
            ([SETTINGS], "geometry must be"),
        ]:
            with self.assertRaisesRegex(ValueError, error):
                assemble(self.settings(geometry=value), self.base, self.root / "bad")
            self.assertFalse((self.root / "bad").exists())

    def test_a_run_with_no_other_effect_writes_the_manifest_and_a_second_run_is_a_noop(self):
        manifest = self.manifest(self.base)
        manifest.setdefault("metrics", {})["tile_geometry"] = dict(leaves={})
        manifest["facts"] = dict(file="facts/manifest.json", sha256="0" * 64, built="then")
        manifest["hlod"] = dict(format=1, generator="g", parents={})
        write_json(self.base / "port-tiles" / "scene.json", manifest)
        before = self.files(self.base)
        write_json(self.config, dict(city="port", profiles={}, geometry="city.json"))
        first = assemble(self.config, self.base, self.root / "first")
        self.assertEqual(self.files(self.base), before)
        after = self.manifest(first)
        self.assertEqual(after["geometry"], dict(sorted(SETTINGS.items())))
        # What measured the old settings and the digest the facts were built from go; baked parents stay valid.
        self.assertNotIn("tile_geometry", after["metrics"])
        self.assertNotIn("facts", after)
        self.assertEqual(after["hlod"], manifest["hlod"])
        rest = lambda m: {k: v for k, v in m.items() if k not in ("geometry", "layers", "facts", "metrics")}  # noqa: E731
        self.assertEqual(rest(after), rest(manifest))
        # Every leaf and the atlas are the baseline's own bytes.
        written = self.files(first)
        for path, data in before.items():
            if path != Path("port-tiles", "scene.json"):
                self.assertEqual(written[path], data, path)
        self.assertEqual(read(first / "audit.json")["changed"], [])
        self.assertEqual(read(first / "evidence.json")["_geometry"]["changed"], True)
        self.assertEqual(self.files(first), self.files(assemble(self.config, self.base, self.root / "again")))
        # Refining the output with the same settings changes nothing, and writes nothing.
        with self.assertRaisesRegex(ValueError, "Nothing changed.*geometry settings"):
            assemble(self.config, first, self.root / "second")
        self.assertFalse((self.root / "second").exists())

    def test_the_passes_and_the_block_together_and_an_empty_block_drops_it(self):
        first = assemble(self.settings(geometry="city.json"), self.base, self.root / "first")
        # Same settings on the refined output: the pass has nothing left to do either.
        with self.assertRaisesRegex(ValueError, "Nothing changed"):
            assemble(self.settings(geometry="city.json"), first, self.root / "second")
        # Another block replaces it (sorted, as the export writes it); an empty one removes it.
        write_json(self.config, dict(city="port", profiles={}, geometry={"strip_tolerance_m": 0.02}))
        replaced = assemble(self.config, first, self.root / "replaced")
        self.assertEqual(self.manifest(replaced)["geometry"], {"strip_tolerance_m": 0.02})
        write_json(self.config, dict(city="port", profiles={}, geometry={}))
        dropped = assemble(self.config, replaced, self.root / "dropped")
        self.assertNotIn("geometry", self.manifest(dropped))
        self.assertNotIn("geometry", self.manifest(dropped)["layers"]["global"])
        evidence = read(dropped / "evidence.json")["_geometry"]
        self.assertEqual((evidence["before"], evidence["after"]), ({"strip_tolerance_m": 0.02}, None))
        # Without the key and without passes there is nothing to run.
        write_json(self.config, dict(city="port", profiles={}))
        with self.assertRaisesRegex(ValueError, "Unknown building pass"):
            assemble(self.config, first, self.root / "none")

    def test_the_manifest_is_valid_json_the_viewer_can_read(self):
        out = assemble(self.settings(geometry=SETTINGS), self.base, self.root / "first")
        text = (out / "port-tiles" / "scene.json").read_text()
        self.assertEqual(json.loads(text)["geometry"]["roof_detail"], "exact")


if __name__ == "__main__":
    unittest.main()
