# SPDX-License-Identifier: GPL-3.0-or-later
import json
from concurrent.futures import ThreadPoolExecutor

from test_cli import CityCommands

from harness.tracker import record


class Tracker(CityCommands):
    def test_start_resume_and_backlog(self):
        study = self.root / "study"
        self.cli("research", "start", "Test", "--country", "Fictional", "--out", study)
        path = study / "progress.json"
        self.assertEqual(json.loads(path.read_text())["tasks"]["brief"]["status"], "active")
        self.cli("track", study, "brief", "--status", "done", "--evidence", "BRIEF.md")
        self.cli(
            "track",
            study,
            "terrain",
            "--status",
            "blocked",
            "--progress",
            "2/3",
            "--note",
            "Vertical datum | missing",
            "--next",
            "Ask the surveyor",
        )
        self.cli(
            "track", study, "east-bank", "--label", "Review east bank", "--next", "Check library archive"
        )
        self.cli("track", study, "transit", "--status", "skipped", "--note", "No routes in this area")
        result = self.cli("track", study)
        self.assertIn("1/16 planned tasks complete", result)
        self.assertIn("1 in backlog", result)
        self.assertIn("Ask the surveyor", result)
        self.assertIn("Vertical datum \\| missing", result)
        self.cli(
            "track", study, "terrain", "--status", "done", "--progress", "3/3", "--evidence", "terrain.md"
        )
        self.cli("track", study, "east-bank", "--status", "active", "--note", "Found a photo")
        log = json.loads(self.cli("track", study, "--json"))
        self.assertEqual(len(log["history"]), 7)
        self.assertEqual(log["tasks"]["east-bank"]["status"], "active")
        (study / "PROGRESS.md").unlink()
        self.assertIn("2/17 planned tasks complete", self.cli("track", study))
        self.assertIn("Check library archive", (study / "PROGRESS.md").read_text())

    def test_registration_reminder_after_launch_including_existing_studies(self):
        data = record(self.root, city="Harbor", task="brief", note="Keep this")
        self.assertIn("registry", data["tasks"])
        self.assertNotIn("After launch", self.cli("track", self.root))
        del data["tasks"]["registry"]
        path = self.root / "progress.json"
        path.write_text(json.dumps(data))
        self.cli("track", self.root, "release", "--status", "done", "--evidence", "launch.md")
        self.assertIn("After launch", self.cli("track", self.root))
        self.assertNotIn("registry", json.loads(path.read_text())["tasks"])
        self.cli("track", self.root, "registry", "--status", "skipped", "--note", "Local only")
        self.assertNotIn("After launch", self.cli("track", self.root))

    def test_existing_tracker_can_opt_in_to_water_without_losing_history(self):
        data = record(self.root, city="Old town", task="brief", note="Keep this")
        del data["tasks"]["water"]
        path = self.root / "progress.json"
        path.write_text(json.dumps(data))
        self.assertEqual(record(self.root), data)
        after = record(self.root, task="water", status="active", note="Survey")
        self.assertEqual(after["history"][:-1], data["history"])
        self.assertEqual(after["tasks"]["water"]["status"], "active")
        self.assertEqual(after["tasks"]["terrain"], data["tasks"]["terrain"])

    def test_bad_update_cannot_replace_the_log(self):
        self.cli("track", self.root, "--init", "Sample")
        before = (self.root / "progress.json").read_bytes()
        for args in [
            ("--init", "again"),
            ("intro", "--status", "done"),
            ("brief", "--status", "skipped"),
            ("brief", "--progress", "3/2"),
            ("brief", "--progress", "2/3", "--status", "done", "--evidence", "proof"),
            ("unknown", "--note", "Something"),
            ("brief", "--label", "overwrite"),
        ]:
            with self.subTest(args=args):
                self.cli("track", self.root, *args, success=False)
                self.assertEqual(before, (self.root / "progress.json").read_bytes())

    def test_parallel_notes_are_retained(self):
        record(self.root, city="Study")
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda i: record(self.root, task="details", note=f"Site {i}"), range(12)))
        data = record(self.root)
        self.assertEqual(len(data["history"]), 12)
        self.assertEqual({e["note"] for e in data["history"]}, {f"Site {i}" for i in range(12)})
