# SPDX-License-Identifier: GPL-3.0-or-later
import json
import shutil

from test_cli import CityCommands

from harness.context import ROOT
from harness.presentation import credit_reel, intro_board


class Presentation(CityCommands):
    def test_author_build_verify_and_package(self):
        src = self.root / "source"
        shutil.copytree(ROOT / "examples/orchard", src)
        area = src / "area.json"
        self.build(area)
        district = self.output / "orchard"
        self.assertIn("building-osm-way-109", self.cli("intro", district, "--list"))
        intro, credits = src / "intro.json", src / "credits.json"
        self.cli(
            "intro",
            district,
            "--target",
            "building-osm-way-109",
            "--out",
            intro,
            "--greeting",
            "05:00=Good morning",
            "--greeting",
            "17:00=Good evening",
        )
        self.cli(
            "credits", district, "--out", credits, "--author", "Example team", "--card", "Research=Library",
            "--city-repository", "https://example.org/orchard",
        )
        self.cli("credits", district, "--out", credits, "--author", "Other team", success=False)
        area.write_text(
            json.dumps(json.loads(area.read_text()) | dict(intro_file=intro.name, credits_file=credits.name))
        )
        self.build(area, "--tiles")
        tiles = self.output / "orchard-tiles"
        staged = self.root / "site"
        self.cli("package", tiles, "--out", staged)
        manifest = json.loads((staged / "generated" / tiles.name / "scene.json").read_text())
        data = manifest["presentation"]
        opening = data["intro"]["opening"]
        self.assertAlmostEqual(opening["shots"][0]["landmark"]["height_m"], 9.6)
        self.assertEqual(opening["greetings"][1]["text"], "Good evening")
        self.assertEqual(data["credits"]["cards"][0], ["Research", "Library"])
        self.assertEqual(data["credits"]["author"], "Example team")
        self.assertEqual(data["credits"]["cityRepository"], "https://example.org/orchard")
        self.assertNotIn("cityLicense", data["credits"])
        self.assertNotIn(str(src), json.dumps(data))
        self.assertFalse(any(staged.rglob("progress.json")))
        profile = json.loads(intro.read_text())
        profile["title"] = "School Square"
        intro.write_text(json.dumps(profile))
        self.build(area, "--tiles")
        self.assertEqual(
            json.loads((tiles / "scene.json").read_text())["presentation"]["intro"]["opening"]["title"],
            "School Square",
        )

    def test_credits_do_not_publish_private_fields_or_unsafe_links(self):
        scene = dict(title="Alder")
        config = dict(version=1, author="Crew", role="Design", cards=[["Team", "Artist"]], private="scratch")
        linked = ["Traffic", "Example", "https://example.org/profile"]
        self.assertEqual(credit_reel(scene, config | dict(cards=[linked]))["cards"], [linked])
        with self.assertRaises(ValueError):
            credit_reel(scene, config | dict(cards=[["Team", "Artist", "javascript:void(0)"]]))
        self.assertNotIn("private", credit_reel(scene, config))
        self.assertNotIn("cityRepository", credit_reel(scene, config))
        for bad in (
            dict(authorUrl="javascript:void(0)"),
            dict(authorUrl="https://foo@example.org"),
            dict(cityRepository="http://example.org/unsafe"),
            dict(cityRepository="https://foo@example.org"),
            dict(cityLicense="unspecified"),
            dict(cards=[]),
            dict(cards=["A"]),
            dict(author=""),
        ):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                credit_reel(scene, config | bad)

    def test_invalid_intro(self):
        self.build("harbor")
        scene = json.loads((self.output / "harbor" / "scene.json").read_text())
        sample = json.loads((ROOT / "examples/harbor/intro.json").read_text())
        self.assertAlmostEqual(intro_board(scene, sample)["opening"]["shots"][0]["landmark"]["height_m"], 45)
        for changes in (
            dict(shots=[]),
            dict(shots=[{"target": "missing"}]),
            dict(shots=[sample["shots"][0] | dict(distance=0)]),
            dict(greetings={"26:00": "Hi"}),
            dict(absence_days=-1),
            dict(greetings={}),
            dict(title=""),
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                intro_board(scene, sample | changes)
        with self.assertRaisesRegex(ValueError, "clock"):
            intro_board(scene | {"clock": {}}, sample)
