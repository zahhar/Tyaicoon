# SPDX-License-Identifier: GPL-3.0-or-later
"""What the stage cache records and checks, on fictional, local inputs."""

import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from test_cli import CityCommands

from harness import stages
from harness.context import ROOT


class FileDependencyTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        for name in ("profile", "sources", "shared", "library"):
            (self.root / name).mkdir()
            (self.root / name / "data.json").write_text("{}")

    def record(self, *opened):
        self.context = SimpleNamespace(
            cache=self.root / "sources",
            config={"_directory": str(self.root / "profile")},
            records={},
            fetch=lambda key: None,
        )
        with stages.Recorder(self.context) as recorder:
            for path in opened:
                with open(path) as stream:
                    stream.read()
            with open(self.context.reference("../shared/data.json")) as stream:
                stream.read()
        return stages.collect_dependencies(recorder, None)

    def rewrite(self, path, text):
        stat = path.stat()
        path.write_text(text)
        os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))

    def test_source_cache_files_are_never_hashed(self):
        source = self.root / "sources" / "data.json"
        with patch.object(stages, "_file_digest", wraps=stages._file_digest) as hashed:
            dependencies = self.record(source, self.root / "profile" / "data.json")
            self.assertTrue(stages.dependencies_hold(dependencies, self.context, None))
            self.assertNotIn(source, [Path(call.args[0]) for call in hashed.call_args_list])
        self.assertTrue(dependencies["files"]["cache:data.json"].startswith("size:2:mtime:"))
        stat = source.stat()
        os.utime(source, ns=(stat.st_atime_ns, stat.st_mtime_ns + 10**9))
        self.assertFalse(stages.dependencies_hold(dependencies, self.context, None))

    def test_profile_and_catalogue_edits_that_keep_size_and_timestamp_are_seen(self):
        for name in ("profile", "shared"):
            path = self.root / name / "data.json"
            dependencies = self.record(self.root / "profile" / "data.json")
            self.assertTrue(stages.dependencies_hold(dependencies, self.context, None))
            self.rewrite(path, "[]")
            self.assertFalse(stages.dependencies_hold(dependencies, self.context, None))

    def test_only_folders_the_profile_refers_to_are_recorded(self):
        dependencies = self.record(self.root / "library" / "data.json", self.root / "profile" / "data.json")
        self.assertEqual(set(dependencies["files"]), {"config:data.json", "config:../shared/data.json"})


class StageCacheTests(CityCommands):
    def misses(self, name):
        report = json.loads((self.output / name / "stages.json").read_bytes())
        return {row["name"] for row in report["stages"] if not row["hit"]}

    def test_source_reference_and_frame_changes(self):
        folder = self.root / "profile"
        folder.mkdir()
        data = self.root / "data"
        data.mkdir()
        osm = data / "district.osm"
        sample = ROOT / "examples" / "orchard"
        shutil.copyfile(sample / osm.name, osm)
        config = json.loads((sample / "area.json").read_text())
        config.update(osm_file="../data/district.osm", terrain_file="../ground.json", facts=True)
        profile = folder / "area.json"
        profile.write_text(json.dumps(config))
        grid = dict(bbox=config["bbox"], columns=2, rows=2, source="Synthetic", datum="Local")
        ground = self.root / "ground.json"
        ground.write_text(json.dumps(dict(grid, elevations=[1] * 4)))
        self.build(profile, "--tiles")
        self.build(profile, "--tiles")
        self.assertFalse(self.misses("orchard"))

        # Neither the byte count nor the modification time changes.
        stat = osm.stat()
        osm.write_bytes(osm.read_bytes().replace(b"Orchard School", b"Fiction School"))
        self.assertEqual(osm.stat().st_size, stat.st_size)
        os.utime(osm, ns=(stat.st_atime_ns, stat.st_mtime_ns))
        self.build(profile, "--tiles")
        scene = self.output / "orchard" / "scene.json"
        self.assertIn(b"Fiction School", scene.read_bytes())
        ground.write_text(json.dumps(dict(grid, elevations=[3] * 4)))
        self.build(profile, "--tiles")
        self.assertEqual(json.loads(scene.read_bytes())["terrain"]["elevations"], [3] * 4)
        profile.write_text(json.dumps(dict(config, tile_size_m=40)))
        self.build(profile, "--tiles")
        bundle = self.output / "orchard-tiles"
        self.assertEqual(json.loads((bundle / "scene.json").read_bytes())["tile_size_m"], 40)
        self.cli("verify", bundle, "--against", scene)

    def test_damaged_entries_are_recomputed(self):
        self.build("harbor")
        scene = self.output / "harbor" / "scene.json"
        expected = scene.read_bytes()
        entries = self.cache / ".stages" / "harbor"
        next(entries.glob("architecture/*/*.json.gz")).write_bytes(b"partial")
        next(entries.glob("terrain/*/*.deps.json")).write_text("{}")
        next(entries.glob("buildings/*/*.json.gz")).unlink()
        self.build("harbor")
        self.assertEqual(self.misses("harbor"), {"architecture", "terrain", "buildings"})
        self.assertEqual(scene.read_bytes(), expected)
        self.build("harbor")
        self.assertFalse(self.misses("harbor"))

    def test_damaged_run_list_does_not_stop_a_build(self):
        self.build("harbor")
        runs = self.cache / ".stages" / "runs" / "harbor.json"
        for text in ("[", "{}"):
            runs.write_text(text)
            self.build("harbor")
            self.assertEqual(len(json.loads(runs.read_bytes())), 1)


if __name__ == "__main__":
    unittest.main()
