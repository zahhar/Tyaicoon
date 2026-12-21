# SPDX-License-Identifier: GPL-3.0-or-later
import json
import pickle
import tempfile
import unittest
from pathlib import Path

from harness import stages
from harness.context import WHOLE_PROFILE, area, recording_profile_reads, unread_profile_keys


def fictional_profile(folder, **extra):
    """A small synthetic area profile in its own folder."""
    profile = dict(
        id="fictional-quay",
        title="Fictional Quay",
        bbox=[10.0, 50.0, 10.01, 50.01],
        osm_file="quay.osm",
        tile_size_m=125,
        **extra,
    )
    path = Path(folder) / "area.json"
    path.write_text(json.dumps(profile))
    return path


class ProfileReadsTest(unittest.TestCase):
    def test_lookups_are_recorded_present_or_absent(self):
        with tempfile.TemporaryDirectory() as folder, recording_profile_reads() as reads:
            profile = area(str(fictional_profile(folder)))
            profile.get("tile_size_m")
            profile.get("stories_file")
            "transit" in profile
        self.assertTrue({"id", "bbox", "title", "tile_size_m", "stories_file", "transit"} <= reads)
        self.assertNotIn("osm_file", reads)

    def test_outside_a_recording_area_returns_a_plain_dict(self):
        with tempfile.TemporaryDirectory() as folder:
            self.assertIs(type(area(str(fictional_profile(folder)))), dict)

    def test_a_copy_does_not_count_as_reading_every_key(self):
        with tempfile.TemporaryDirectory() as folder, recording_profile_reads() as reads:
            profile = area(str(fictional_profile(folder)))
            copied = dict(profile)
            restored = pickle.loads(pickle.dumps(profile))
        self.assertEqual(copied, restored)
        self.assertIs(type(restored), dict)
        self.assertNotIn("osm_file", reads)

    def test_a_misspelt_key_is_reported_with_the_key_the_code_asked_for(self):
        profile = {"id": "x", "_directory": "/tmp", "tile_size_mm": 125, "stories_flie": "s.json", "spare": 1}
        reads = {"id", "tile_size_m", "stories_file"}
        self.assertEqual(
            unread_profile_keys(profile, reads),
            [("tile_size_mm", "tile_size_m"), ("stories_flie", "stories_file"), ("spare", None)],
        )

    def test_private_and_derived_keys_are_not_reported(self):
        profile = {"id": "x", "_directory": "/tmp", "monuments_file": "m.json", "monuments": [], "road_views": []}
        self.assertEqual(unread_profile_keys(profile, {"id", "monuments_file"}), [])

    def test_reading_the_whole_profile_counts_as_reading_every_key(self):
        for read in (lambda p: p.items(), lambda p: p.keys(), lambda p: p.values()):
            with tempfile.TemporaryDirectory() as folder, recording_profile_reads() as reads:
                read(area(str(fictional_profile(folder, stories_flie="s.json"))))
            self.assertIn(WHOLE_PROFILE, reads)

    def test_nothing_is_reported_after_a_whole_profile_read(self):
        profile = {"id": "x", "tile_size_mm": 125, "spare": 1}
        self.assertEqual(unread_profile_keys(profile, {"id", WHOLE_PROFILE}), [])

    def test_the_marker_matches_the_stage_cache(self):
        self.assertEqual(WHOLE_PROFILE, stages.ALL)


class BuildWarningTest(unittest.TestCase):
    def build(self, *flags, **extra):
        """Build a copy of the orchard example with extra profile keys; return what it printed to stderr."""
        import os
        import subprocess
        import sys

        root = Path(__file__).resolve().parent.parent
        with tempfile.TemporaryDirectory() as folder:
            folder = Path(folder)
            profile = json.loads((root / "examples/orchard/area.json").read_text()) | extra
            (folder / "area.json").write_text(json.dumps(profile))
            (folder / "district.osm").symlink_to(root / "examples/orchard/district.osm")
            command = [sys.executable, "-m", "harness.cli", "build", str(folder / "area.json"), *flags]
            command += ["--output", str(folder / "generated")]
            env = dict(os.environ, CITY_CACHE=str(folder / "cache"))
            result = subprocess.run(command, cwd=root, env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            return result.stderr

    def test_a_build_without_tiles_reports_nothing(self):
        self.assertNotIn("Warning", self.build(stories_flie="stories.json"))

    def test_a_tiles_build_reports_a_misspelt_key(self):
        warnings = self.build("--tiles", stories_flie="stories.json")
        self.assertEqual(
            warnings, "Warning: build --tiles did not read the profile key 'stories_flie'. Did you mean 'stories_file'?\n"
        )


if __name__ == "__main__":
    unittest.main()
