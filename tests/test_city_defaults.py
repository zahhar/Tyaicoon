# SPDX-License-Identifier: GPL-3.0-or-later
"""The city's `defaults` block: what an ordinary building is when the map says nothing about it.

Unit checks of the block and of what the fabric rules and the height guess read from it, then three invented towns
of unlike shapes (tests/fictional_towns.py) built from map data, with and without the block."""

import json
import unittest

import fictional_towns as towns
from shapely.geometry import box
from test_cli import CityCommands

from harness.building_fabric import DEFAULT_ROOFS, Profile, fabric_decision
from harness.buildings import _estimated_height
from harness.city_footprints import osm_height
from harness.ordinary_defaults import BUILTIN, Defaults
from harness.ordinary_defaults import load as load_defaults


def props(kind="house", height=8.0, area=120.0, **extra):
    return dict(building_type=kind, height_m=height, footprint_area_m2=area, **extra)


def decide(document, context="mixed", **extra):
    return Profile(document).decide(None, context, props(**extra), None, "building-1")


class TheBlock(unittest.TestCase):
    def rejects(self, block, text):
        with self.assertRaises(ValueError) as error:
            Defaults(block, "profile")
        self.assertIn(text, str(error.exception))

    def test_without_a_block_the_built_in_values_stand(self):
        for block in (None, {}):
            defaults = Defaults(block)
            self.assertFalse(defaults.declared)
            self.assertEqual((defaults.family, defaults.variant, defaults.chimneys), (None, None, True))
            self.assertEqual(defaults.storey_height_m, 3.2)
            self.assertEqual(defaults.roof_of("timber"), "gabled")
            self.assertEqual(defaults.roof_of("canopy"), "flat")
        self.assertIs(load_defaults(type("Context", (), {"config": {}})()), BUILTIN)

    def test_the_built_in_guess_is_the_footprint_rule_the_engine_always_used(self):
        guess = {
            27.9: (3.2, "Garage or small-footprint massing rule"),
            28: (6.4, "Small-footprint massing rule"),
            114.9: (6.4, "Small-footprint massing rule"),
            115: (9.6, "Medium-footprint massing rule"),
            429.9: (9.6, "Medium-footprint massing rule"),
            430: (12.8, "Large-footprint massing rule"),
            5000: (12.8, "Large-footprint massing rule"),
        }
        for area, expected in guess.items():
            self.assertEqual(_estimated_height(area), expected, area)

    def test_a_guess_by_steps_reads_the_first_step_above_the_footprint(self):
        defaults = Defaults(
            {
                "height_guess": [
                    {"below_m2": 100, "height_m": 5},
                    {"below_m2": 300, "height_m": 7},
                    {"height_m": 9},
                ]
            }
        )
        self.assertEqual(
            [_estimated_height(a, defaults)[0] for a in (10, 99.9, 100, 299, 300, 9000)], [5, 5, 7, 7, 9, 9]
        )
        self.assertIn("defaults.height_guess", _estimated_height(10, defaults)[1])

    def test_a_block_that_is_not_understood_stops_the_build_with_the_key(self):
        self.rejects("brick", "expected an object")
        self.rejects({"colour": "red"}, "not 'colour'")
        self.rejects({"family": "castle"}, "unknown family 'castle'")
        self.rejects({"family": "brick", "variant": "row"}, "not both")
        self.rejects({"roof": "pointy"}, "unknown roof 'pointy'")
        self.rejects({"roof": {"castle": "flat"}}, "'castle', which is not a family")
        self.rejects({"roof": {}}, "roof must be")
        self.rejects({"roof_finish": "thatch"}, "unknown roof finish 'thatch'")
        self.rejects({"chimneys": "no"}, "chimneys must be true or false")
        self.rejects({"flat_roof_from_m": 0}, "flat_roof_from_m must be a height")
        self.rejects({"flat_roof_contexts": "estate"}, "flat_roof_contexts must be a list")
        self.rejects({"storey_height_m": 0.4}, "storey_height_m must be a number from 1.5 to 10")
        self.rejects({"storey_height_m": True}, "storey_height_m must be a number")
        self.rejects({"height_guess": []}, "height_guess must be a list")
        self.rejects(
            {"height_guess": [{"below_m2": 50, "height_m": 5}]}, "is the last and must have no below_m2"
        )
        self.rejects({"height_guess": [{"height_m": 5}, {"height_m": 6}]}, "needs below_m2")
        self.rejects(
            {
                "height_guess": [
                    {"below_m2": 100, "height_m": 5},
                    {"below_m2": 50, "height_m": 6},
                    {"height_m": 7},
                ]
            },
            "must be numbers that grow",
        )
        self.rejects(
            {"height_guess": [{"below_m2": 50, "height_m": 0}, {"height_m": 7}]}, "height above zero"
        )
        self.rejects(
            {"height_guess": [{"below_m2": 50, "height_m": 5, "cap": 1}, {"height_m": 7}]},
            "height_guess step 1",
        )

    def test_a_single_roof_name_is_every_family_but_the_canopy(self):
        defaults = Defaults({"roof": "flat", "roof_finish": "metal"})
        self.assertEqual({defaults.roof_of(f) for f in DEFAULT_ROOFS}, {"flat"})
        self.assertNotIn("canopy", defaults.roofs)
        self.assertEqual(set(defaults.roof_finishes.values()), {"metal"})
        self.assertNotIn("canopy", defaults.roof_finishes)

    def test_the_profile_checks_the_variant_a_block_names(self):
        with self.assertRaises(ValueError) as error:
            Profile({"defaults": {"variant": "row"}})
        self.assertIn("unknown variant 'row'", str(error.exception))
        with self.assertRaises(ValueError) as error:
            Profile(
                {
                    "builtin_rules": False,
                    "rules": [{"id": "all", "family": "hall", "evidence": "Synthetic"}],
                    "defaults": {"family": "timber"},
                }
            )
        self.assertIn("builtin_rules is false", str(error.exception))


class TheFallback(unittest.TestCase):
    def test_the_fallback_family_is_the_cities_and_says_so(self):
        for family, roof in (
            ("timber", "gabled"),
            ("plaster", "hipped"),
            ("rendered", "flat"),
            ("hall", "flat"),
        ):
            fabric = decide({"defaults": {"family": family}})
            self.assertEqual(
                (fabric["family"], fabric["rule"], fabric["roof"]), (family, f"fallback-{family}", roof)
            )
            self.assertEqual((fabric["evidence"], fabric.get("review")), ("Synthetic", True))
        plain = decide({})
        self.assertEqual(
            (plain["family"], plain["rule"], plain["roof"]), ("brick", "fallback-brick", "gabled")
        )

    def test_the_fallback_variant_gives_its_family_label_and_colour(self):
        document = {
            "variants": {"row": {"family": "shopfront", "label": "Shophouse row", "palette": ["#C46A4F"]}},
            "defaults": {"variant": "row"},
        }
        fabric = decide(document)
        self.assertEqual(
            (fabric["family"], fabric["rule"], fabric["variant"], fabric["label"]),
            ("shopfront", "fallback-row", "row", "Shophouse row"),
        )
        self.assertEqual(fabric["wall_color"], "#c46a4f")

    def test_a_rule_that_knows_the_building_still_wins_over_the_fallback(self):
        fabric = decide({"defaults": {"family": "timber"}}, kind="garage")
        self.assertEqual((fabric["family"], fabric["rule"]), ("service", "service-kind"))
        fabric = decide({"defaults": {"family": "timber"}}, finish={"wall_material": "brick"})
        self.assertEqual((fabric["family"], fabric["rule"]), ("brick", "wall-brick"))

    def test_the_built_in_rule_is_named_after_what_it_decides_for_disable_and_after(self):
        document = {
            "defaults": {"family": "timber"},
            "disable_rules": ["fallback-timber"],
            "rules": [{"id": "everything", "family": "hall", "evidence": "Synthetic"}],
        }
        self.assertEqual(decide(document)["rule"], "everything")
        with self.assertRaises(ValueError) as error:
            Profile({"defaults": {"family": "timber"}, "disable_rules": ["fallback-brick"]})
        self.assertIn("'fallback-brick', which is not a built-in rule", str(error.exception))


class TheRoof(unittest.TestCase):
    def test_the_cities_roof_replaces_the_built_in_one_of_a_family(self):
        document = {"defaults": {"family": "brick", "roof": {"brick": "hipped", "timber": "flat"}}}
        self.assertEqual(decide(document)["roof"], "hipped")
        self.assertEqual(decide(document, kind="garage")["roof"], "shed")  # a family the city did not name
        self.assertEqual(decide(document, finish={"wall_material": "wood"})["roof"], "flat")

    def test_brick_and_plaster_stay_flat_in_tall_blocks_and_some_contexts_until_the_city_says_otherwise(self):
        pitched = {"defaults": {"roof": {"brick": "hipped"}}}
        self.assertEqual(decide(pitched, height=20.9)["roof"], "hipped")
        self.assertEqual(decide(pitched, height=21)["roof"], "flat")
        self.assertEqual(decide(pitched, context="market")["roof"], "flat")
        self.assertEqual(decide({}, height=30)["roof"], "flat")
        never = {
            "defaults": {"roof": {"brick": "hipped"}, "flat_roof_from_m": None, "flat_roof_contexts": []}
        }
        self.assertEqual(decide(never, height=60, context="market")["roof"], "hipped")
        later = {"defaults": {"flat_roof_from_m": 30, "flat_roof_contexts": ["harbour"]}}
        self.assertEqual(decide(later, height=25)["roof"], "gabled")
        self.assertEqual(decide(later, height=30)["roof"], "flat")
        self.assertEqual(decide(later, context="harbour")["roof"], "flat")
        self.assertEqual(decide(later, context="market")["roof"], "gabled")

    def test_a_mapped_roof_and_a_rule_or_variant_roof_come_first(self):
        document = {
            "defaults": {"roof": "flat"},
            "rules": [
                {
                    "id": "barns",
                    "when": {"kind": ["barn"]},
                    "family": "hall",
                    "roof": "gabled",
                    "evidence": "Derived",
                }
            ],
        }
        self.assertEqual(decide(document, roof_shape="skillion")["roof"], "skillion")
        self.assertEqual(decide(document, kind="barn")["roof"], "gabled")
        document = {
            "variants": {"row": {"family": "plaster", "roof": "gambrel"}},
            "defaults": {"variant": "row", "roof": "flat"},
        }
        self.assertEqual(decide(document)["roof"], "gambrel")

    def test_a_rule_can_keep_the_roof_the_fallback_would_give(self):
        document = {
            "defaults": {"family": "rendered", "roof": {"rendered": "flat", "brick": "gabled"}},
            "rules": [
                {
                    "id": "mapped-brick",
                    "when": {"wall": ["brick"]},
                    "family": "brick",
                    "roof": "keep",
                    "evidence": "Observed",
                },
                {"id": "mapped-wood", "when": {"wall": ["wood"]}, "family": "timber", "evidence": "Observed"},
            ],
        }
        wall = lambda name: {"wall_material": name}
        kept = decide(document, finish=wall("brick"))
        self.assertEqual((kept["family"], kept["rule"], kept["roof"]), ("brick", "mapped-brick", "flat"))
        self.assertEqual(decide(document, finish=wall("brick"), roof_shape="hipped")["roof"], "hipped")
        # Without keep the family brings its own roof; the built-in wall rules are never asked.
        self.assertEqual(decide(document, finish=wall("wood"))["roof"], "gabled")

    def test_keep_without_defaults_is_the_built_in_fallback_roof(self):
        document = {
            "rules": [
                {
                    "id": "plastered",
                    "when": {"kind": ["villa"]},
                    "family": "plaster",
                    "roof": "keep",
                    "evidence": "Derived",
                }
            ]
        }
        self.assertEqual(decide(document, kind="villa")["roof"], "gabled")
        self.assertEqual(decide(document, kind="villa", height=25)["roof"], "flat")
        self.assertEqual(
            decide({"rules": [dict(document["rules"][0], roof="hipped")]}, kind="villa")["roof"], "hipped"
        )

    def test_keep_is_for_a_rule_and_not_for_a_variant(self):
        with self.assertRaises(ValueError) as error:
            Profile({"variants": {"row": {"family": "plaster", "roof": "keep"}}})
        self.assertIn("unknown roof 'keep'", str(error.exception))
        with self.assertRaises(ValueError):
            Profile({"rules": [{"id": "odd", "family": "plaster", "roof": "sloped", "evidence": "Derived"}]})


class TheRecord(unittest.TestCase):
    def test_only_what_a_city_declared_is_written(self):
        plain = decide({})
        self.assertEqual(set(plain), {"family", "context", "roof", "rule", "evidence", "review"})
        self.assertEqual(set(decide({"defaults": {"family": "brick"}})), set(plain))
        fabric = decide(
            {"defaults": {"chimneys": False, "roof_finish": {"brick": "metal"}, "storey_height_m": 3}}
        )
        self.assertEqual((fabric["chimney"], fabric["roof_finish"], fabric["storey_m"]), (False, "metal", 3))
        self.assertNotIn("roof_finish", decide({"defaults": {"roof_finish": {"plaster": "tile"}}}))
        self.assertEqual(set(decide({"defaults": {"chimneys": True}})), set(plain))

    def test_a_block_that_restates_the_built_in_values_decides_every_building_the_same_way(self):
        restated = {
            "defaults": {
                "family": "brick",
                "roof": dict(DEFAULT_ROOFS),
                "flat_roof_from_m": 21,
                "flat_roof_contexts": ["estate", "market", "office"],
                "chimneys": True,
                "height_guess": [
                    {"below_m2": 28, "height_m": 3.2},
                    {"below_m2": 115, "height_m": 6.4},
                    {"below_m2": 430, "height_m": 9.6},
                    {"height_m": 12.8},
                ],
            }
        }
        plain, same = Profile(), Profile(restated)
        for context in ("mixed", "historic", "estate", "office", "timber"):
            for kind in ("house", "garage", "retail", "office", "apartments", None):
                for height, area in ((3, 20), (8, 120), (25, 600), (14, 500)):
                    a = fabric_decision(context, props(kind, height, area), profile=plain)
                    b = fabric_decision(context, props(kind, height, area), profile=same)
                    self.assertEqual(a, b, (context, kind, height, area))


class TheCityLevel(unittest.TestCase):
    def test_the_massing_level_guesses_and_counts_storeys_as_the_district_does(self):
        record = lambda area, levels=None: dict(
            tags={"building:levels": levels} if levels else {}, polygon=box(0, 0, 10, area / 10)
        )
        self.assertEqual(
            osm_height(record(100), None), (6.4, "Synthetic", "Small-footprint massing rule", "area")
        )
        self.assertEqual(
            osm_height(record(100, "5"), None),
            (16.0, "Estimated", "Mapped storeys multiplied by 3.2 m", "levels"),
        )
        city = Defaults(
            {"storey_height_m": 3, "height_guess": [{"below_m2": 150, "height_m": 5}, {"height_m": 8}]}
        )
        self.assertEqual(osm_height(record(100), None, city)[:2], (5, "Synthetic"))
        self.assertEqual(osm_height(record(200), None, city)[:2], (8, "Synthetic"))
        self.assertEqual(
            osm_height(record(100, "5"), None, city),
            (15, "Estimated", "Mapped storeys multiplied by 3 m", "levels"),
        )
        self.assertEqual(osm_height(record(100), (4, "points"), city)[0], 12)


class Fictional(CityCommands):
    """Each town built from its map data, with the block, with a fabric file that leaves it out and with no file."""

    def built(self, name, how):
        folder = self.root / f"{name}-{how}"
        folder.mkdir(exist_ok=True)
        profile = None if how == "none" else towns.profile_of(name, with_defaults=how == "defaults")
        out = folder / "out"
        self.cli("build", towns.write(folder, name, profile), "--output", out, "--tiles")
        self.cli("verify", out / f"{name}-tiles", "--against", out / name)
        scene = json.loads((out / name / "scene.json").read_text())
        found = {f["id"]: f["properties"] for f in scene["buildings"]["features"]}
        render = {}
        for tile in (out / f"{name}-tiles").glob("tile-*.json"):
            for feature in json.loads(tile.read_text()).get("buildings", []):
                render[feature["id"]] = feature["properties"]
        return scene, found, render

    def check(self, found, expected):
        """expected: way number -> (family, rule, roof, height_m)."""
        for number, (family, rule, roof, height) in expected.items():
            fabric = found[towns.way_id(number)]
            actual = (
                fabric["fabric"]["family"],
                fabric["fabric"]["rule"],
                fabric["fabric"]["roof"],
                fabric["height_m"],
            )
            self.assertEqual(actual[:3], (family, rule, roof), number)
            self.assertAlmostEqual(actual[3], height, 6, number)

    def same_as_without_the_block(self, name):
        """The decisions of a fabric file with no `defaults` and of no file at all are the ones the engine made before."""
        _, with_file, _ = self.built(name, "file")
        scene, none, render = self.built(name, "none")
        for number, props in none.items():
            self.assertEqual(with_file[number]["height_m"], props["height_m"])
        for props in render.values():
            self.assertFalse(
                {"wall_color", "roof_finish", "chimney", "storey_m"} & set(props["fabric"]), props["fabric"]
            )
        return scene, none, with_file

    def test_a_detached_timber_suburb_is_timber_with_its_own_storeys_and_heights(self):
        scene, found, render = self.built("fern-close", "defaults")
        self.check(
            found,
            {
                2001: ("timber", "fallback-timber", "gabled", 5.6),
                2002: ("timber", "fallback-timber", "gabled", 5.6),
                2003: ("timber", "fallback-timber", "gabled", 8.4),
                2004: ("timber", "fallback-timber", "gabled", 5.6),  # two storeys of 2.8 m
                2005: ("service", "service-kind", "shed", 5.6),
                2006: ("shopfront", "shop-small", "flat", 8.4),
                2007: ("hall", "hall-kind", "flat", 8.4),
            },
        )
        self.assertEqual(found[towns.way_id(2004)]["height_method"], "Mapped storeys multiplied by 2.8 m")
        self.assertEqual(found[towns.way_id(2001)]["height_status"], "Synthetic")
        self.assertEqual(scene["metrics"]["buildings"]["fabric_rules"]["fallback-timber"], 4)
        for number, finish in ((2001, "felt"), (2003, "felt"), (2005, None), (2006, None)):
            fabric = found[towns.way_id(number)]["fabric"]
            self.assertEqual(fabric.get("roof_finish"), finish, number)
            self.assertEqual(fabric["storey_m"], 2.8)
            self.assertNotIn("chimney", fabric)
        # The detailed view reads the render file only.
        self.assertEqual(
            render[towns.way_id(2001)]["fabric"],
            {"family": "timber", "roof": "gabled", "roof_finish": "felt", "storey_m": 2.8},
        )

    def test_a_detached_timber_suburb_without_the_block_is_the_brick_town_it_always_was(self):
        scene, found, _ = self.same_as_without_the_block("fern-close")
        self.check(
            found,
            {
                2001: ("brick", "fallback-brick", "gabled", 6.4),
                2002: ("brick", "fallback-brick", "gabled", 9.6),
                2003: ("brick", "fallback-brick", "gabled", 9.6),
                2004: ("brick", "fallback-brick", "gabled", 6.4),
                2005: ("service", "service-kind", "shed", 6.4),
                2006: ("shopfront", "shop-small-unmeasured", "flat", 9.6),
                2007: ("hall", "hall-kind", "flat", 12.8),
            },
        )
        self.assertEqual(found[towns.way_id(2004)]["height_method"], "Mapped storeys multiplied by 3.2 m")
        self.assertEqual(scene["metrics"]["buildings"]["fabric_rules"]["fallback-brick"], 4)

    def test_a_flat_roofed_courtyard_town_is_rendered_flat_without_chimneys(self):
        scene, found, render = self.built("salt-court", "defaults")
        self.check(
            found,
            {
                3001: ("rendered", "fallback-rendered", "flat", 6.0),
                3002: ("rendered", "fallback-rendered", "flat", 6.0),
                3003: ("rendered", "fallback-rendered", "flat", 9.0),
                3004: ("rendered", "fallback-rendered", "flat", 6.0),
                3005: ("rendered", "fallback-rendered", "flat", 9.0),  # three storeys of 3 m
                3006: ("rendered", "fallback-rendered", "gabled", 6.0),  # a mapped roof shape still stands
            },
        )
        self.assertEqual(found[towns.way_id(3005)]["height_method"], "Mapped storeys multiplied by 3 m")
        for number in range(3001, 3007):
            self.assertIs(render[towns.way_id(number)]["fabric"]["chimney"], False)

    def test_a_flat_roofed_courtyard_town_without_the_block_is_the_brick_town_it_always_was(self):
        _, found, _ = self.same_as_without_the_block("salt-court")
        self.check(
            found,
            {
                3001: ("brick", "fallback-brick", "gabled", 6.4),
                3003: ("brick", "fallback-brick", "gabled", 9.6),
                3005: ("brick", "fallback-brick", "gabled", 9.6),
                3006: ("brick", "fallback-brick", "gabled", 9.6),
            },
        )

    def test_a_shophouse_and_tower_quarter_has_rows_in_a_variant_and_towers_by_rule(self):
        scene, found, render = self.built("lantern-row", "defaults")
        row = ("shopfront", "fallback-shophouse", "hipped")
        self.check(
            found,
            {
                4001: (*row, 10.2),
                4002: (*row, 10.2),
                4003: (*row, 10.2),
                4004: (*row, 10.2),  # three storeys of 3.4 m
                4005: ("panel", "tower-housing", "flat", 95.2),
                4006: ("office", "office-tall", "flat", 95),
            },
        )
        palette = towns.TOWNS["lantern-row"]["variants"]["shophouse"]["palette"]
        for number in range(4001, 4005):
            fabric = found[towns.way_id(number)]["fabric"]
            self.assertEqual(
                (fabric["variant"], fabric["label"], fabric["roof_finish"]),
                ("shophouse", "Shophouse row", "tile"),
            )
            self.assertIn(fabric["wall_color"], palette)
            self.assertEqual(
                render[towns.way_id(number)]["fabric"]["wall_color"],
                fabric["wall_color"],
                "the render file carries the colour",
            )
            self.assertEqual(render[towns.way_id(number)]["fabric"]["storey_m"], 3.4)
        self.assertNotIn("roof_finish", found[towns.way_id(4005)]["fabric"])
        self.assertEqual(scene["metrics"]["buildings"]["fabric_rules"]["fallback-shophouse"], 4)

    def test_a_shophouse_and_tower_quarter_without_the_block_is_the_brick_town_it_always_was(self):
        scene, found, with_rules = self.same_as_without_the_block("lantern-row")
        self.check(
            found,
            {
                4001: ("brick", "fallback-brick", "gabled", 6.4),
                4004: ("brick", "fallback-brick", "gabled", 9.6),
                4005: ("brick", "fallback-brick", "flat", 89.6),  # 28 storeys of 3.2 m
                4006: ("office", "office-tall", "flat", 95),
            },
        )
        # The same file with its variant and its rule, and no block, decides as before and for the tower by its rule.
        self.check(
            with_rules,
            {
                4001: ("brick", "fallback-brick", "gabled", 6.4),
                4005: ("panel", "tower-housing", "flat", 89.6),
                4006: ("office", "office-tall", "flat", 95),
            },
        )
        self.assertNotIn("fallback-shophouse", scene["metrics"]["buildings"]["fabric_rules"])

    def test_a_change_of_the_block_rebuilds_the_buildings_and_a_repeat_is_cached(self):
        folder, out = self.root / "cache", self.root / "cache" / "out"
        folder.mkdir()
        path = towns.write(folder, "salt-court", towns.profile_of("salt-court"))
        self.cli("build", path, "--output", out)
        scene = (out / "salt-court" / "scene.json").read_bytes()
        self.cli("build", path, "--output", out)
        self.assertEqual(json.loads((out / "salt-court" / "stages.json").read_text())["runs"], 0)
        self.assertEqual((out / "salt-court" / "scene.json").read_bytes(), scene)
        document = towns.profile_of("salt-court")
        document["defaults"]["height_guess"] = [{"height_m": 7.5}]
        towns.write(folder, "salt-court", document)
        self.cli("build", path, "--output", out)
        changed = json.loads((out / "salt-court" / "scene.json").read_text())
        heights = {f["id"]: f["properties"]["height_m"] for f in changed["buildings"]["features"]}
        self.assertEqual(heights[towns.way_id(3001)], 7.5)
        self.assertEqual(heights[towns.way_id(3005)], 9.0)  # mapped storeys
