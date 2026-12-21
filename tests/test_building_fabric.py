# SPDX-License-Identifier: GPL-3.0-or-later
"""Ordinary building fabric: the rule engine, the generic forms and the review command, on a fictional town."""

import hashlib
import io
import itertools
import json
import math
import random
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace

from shapely.geometry import Polygon, box
from test_cli import CityCommands

from harness import fabric_review
from harness.building_fabric import (
    Profile,
    assign_fabric,
    fabric_decision,
    fabric_metrics,
    fabric_preview,
    family_for,
    load_profile,
    use_of,
)
from harness.building_form import classify_footprints, classify_forms, thresholds
from harness.city_classify import roof_finish, seed_for
from harness.osm_attributes import mapped_year

# The decision tree before the rules moved into data (harness/fabric_rules.json), kept here as the oracle.
RESIDENTIAL = {"apartments", "residential", "dormitory", "house", "detached", "terrace", "semidetached_house"}


def old_family_for(context, kind, height, area):
    if kind in {"roof", "carport"}:
        return "canopy"
    if kind in {"garage", "garages", "shed", "service", "hut", "outbuilding"} or area < 28:
        return "service"
    if kind in {"warehouse", "industrial", "hangar", "supermarket", "retail", "train_station"}:
        return "hall"
    if kind in {"office", "commercial", "hotel"} and (context == "office" or height >= 20):
        return "office"
    if context == "timber" and height <= 11 and area < 320:
        return "timber"
    if context in {"estate", "timber"} and (height >= 13 or kind == "apartments"):
        return "panel"
    if context == "office" and (height >= 15 or area >= 500):
        return "plaster" if kind in RESIDENTIAL else "office"
    if context in {"market", "station", "estate"} and height < 14 and area >= 450 and kind != "apartments":
        return "hall"
    return "plaster" if context in {"historic", "avenue"} else "brick"


def old_fabric_decision(district, props):
    family = old_family_for(
        district, props.get("building_type"), props["height_m"], props["footprint_area_m2"]
    )
    wall = props.get("finish", {}).get("wall_material")
    if family not in {"service", "canopy"}:
        family = {"wood": "timber", "glass": "office", "plaster": "plaster", "brick": "brick"}.get(
            wall, family
        )
    roof = props.get("roof_shape")
    if not roof:
        roof = {"timber": "gabled", "brick": "gabled", "plaster": "hipped", "service": "shed"}.get(
            family, "flat"
        )
        if family in {"brick", "plaster"} and (
            props["height_m"] >= 21 or district in {"estate", "market", "office"}
        ):
            roof = "flat"
    return {"family": family, "context": district, "roof": roof}


def small_shop(kind, height, area, status=None):
    """The one deliberate difference from the old tree: a mapped retail footprint under 400 m2 is a shopfront when its
    height is under 9 m, or when the height is only an estimate (status Estimated or Synthetic) of under 13 m."""
    estimated = status in {"Estimated", "Synthetic"} and height < 13
    return kind in {"retail", "supermarket"} and area >= 28 and area < 400 and (height < 9 or estimated)


CONTEXTS = ["mixed", "historic", "avenue", "estate", "timber", "office", "market", "station", "harbour"]
KINDS = [
    None,
    "yes",
    "roof",
    "carport",
    "garage",
    "shed",
    "warehouse",
    "industrial",
    "hangar",
    "supermarket",
    "retail",
    "train_station",
    "office",
    "commercial",
    "hotel",
    "apartments",
    "residential",
    "house",
    "terrace",
    "church",
]
HEIGHTS = [3, 9, 11, 13, 14, 15, 20, 21, 40]
AREAS = [10, 27.9, 28, 100, 319, 320, 399.9, 400, 449, 450, 500, 1200]
WALLS = [None, "wood", "glass", "plaster", "brick", "stone"]


def props(kind="house", height=8.0, area=120.0, **extra):
    return dict(building_type=kind, height_m=height, footprint_area_m2=area, **extra)


class BuiltInRules(unittest.TestCase):
    def test_family_matches_the_old_decision_tree_except_for_small_shops(self):
        for context, kind, height, area in itertools.product(CONTEXTS, KINDS, HEIGHTS, AREAS):
            expected = (
                "shopfront" if small_shop(kind, height, area) else old_family_for(context, kind, height, area)
            )
            self.assertEqual(family_for(context, kind, height, area), expected, (context, kind, height, area))

    def test_family_matches_the_old_decision_tree_for_every_height_status(self):
        profile = Profile()
        for status, context, kind, height, area in itertools.product(
            (None, "Observed", "Derived", "Estimated", "Synthetic"), CONTEXTS[::2], KINDS, HEIGHTS, AREAS[::2]
        ):
            source = props(kind, height, area, height_status=status) if status else props(kind, height, area)
            expected = (
                "shopfront"
                if small_shop(kind, height, area, status)
                else old_family_for(context, kind, height, area)
            )
            got = fabric_decision(context, source, profile=profile)["family"]
            self.assertEqual(got, expected, (status, context, kind, height, area))

    def test_decision_matches_the_old_one_with_walls_and_roofs(self):
        profile = Profile()
        for context, kind, height, area, wall in itertools.product(
            CONTEXTS, KINDS[::3], HEIGHTS[::2], AREAS[::2], WALLS
        ):
            for roof in (None, "gabled"):
                source = props(
                    kind, height, area, roof_shape=roof, finish={"wall_material": wall} if wall else {}
                )
                got = fabric_decision(context, source, profile=profile)
                if small_shop(kind, height, area) and wall not in {"wood", "glass", "plaster", "brick"}:
                    self.assertEqual(got["family"], "shopfront")
                    continue
                old = old_fabric_decision(context, source)
                self.assertEqual({k: got[k] for k in old}, old, (context, kind, height, area, wall, roof))

    def test_every_built_in_decision_names_its_rule_and_evidence(self):
        for context, kind in itertools.product(CONTEXTS, KINDS):
            fabric = fabric_decision(context, props(kind))
            self.assertTrue(fabric["rule"])
            self.assertIn(fabric["evidence"], {"Observed", "Derived", "Estimated", "Synthetic"})
            self.assertEqual(fabric.get("review", False), fabric["rule"] == "fallback-brick")
        self.assertEqual(fabric_decision("mixed", props("house"))["rule"], "fallback-brick")
        wall = fabric_decision("mixed", props("house", finish={"wall_material": "wood"}))
        self.assertEqual(
            (wall["family"], wall["rule"], wall["evidence"]), ("timber", "wall-wood", "Observed")
        )
        shop = fabric_decision("mixed", props("retail", 5, 150))
        self.assertEqual(
            (shop["family"], shop["rule"], shop["evidence"]), ("shopfront", "shop-small", "Derived")
        )
        self.assertEqual(fabric_decision("mixed", props("retail", 5, 900))["family"], "hall")
        self.assertEqual(fabric_decision("historic", props("house"))["rule"], "context-plaster")

    def test_missing_height_or_area_does_not_fail_a_rule(self):
        fabric = fabric_decision("mixed", dict(building_type="retail"))
        self.assertEqual(fabric["family"], "hall")


def decide(document, context="mixed", area_id=None, form=None, identifier="building-1", **extra):
    return load_profile(document).decide(area_id, context, props(**extra), form, identifier)


def rule(name, when=None, family="plaster", evidence="Estimated", **more):
    item = dict(id=name, family=family, evidence=evidence, **more)
    if when is not None:
        item["when"] = when
    return item


class RuleOperators(unittest.TestCase):
    def fires(self, when, **extra):
        form = extra.pop("form", None)
        context = extra.pop("context", "mixed")
        document = dict(
            rules=[rule("probe", when, "hall")],
            eras=[dict(id="old", to=1950), dict(id="new", **{"from": 1951})],
            zones=[dict(context="harbour", bbox=[0, 0, 1, 1])],
        )
        return decide(document, context=context, form=form, **extra)["rule"] == "probe"

    def test_list_membership_for_each_fact(self):
        self.assertTrue(self.fires(dict(kind=["shed", "house"])))
        self.assertTrue(self.fires(dict(kind="house")))
        self.assertFalse(self.fires(dict(kind=["shed"])))
        self.assertTrue(self.fires(dict(use=["retail"]), use_hint=dict(use="retail")))
        self.assertFalse(self.fires(dict(use=["retail"]), use_hint=dict(use="office")))
        self.assertTrue(self.fires(dict(context=["harbour"]), context="harbour"))
        self.assertTrue(self.fires(dict(wall=["brick"]), finish=dict(wall_material="brick")))
        self.assertTrue(self.fires(dict(form=["row"]), form=dict(form="row")))
        self.assertTrue(self.fires(dict(era=["old"]), year_built=1920))
        self.assertFalse(self.fires(dict(era=["old"]), year_built=1990))

    def test_ranges_are_inclusive_pairs_with_open_ends(self):
        for pair, value, expected in (
            ([None, 9], 9, True),
            ([None, 9], 9.1, False),
            ([9, None], 9, True),
            ([9, None], 8.9, False),
            ([5, 9], 7, True),
            ([5, 9], 10, False),
        ):
            self.assertEqual(self.fires(dict(height_m=pair), height=value), expected, (pair, value))
        self.assertTrue(self.fires(dict(area_m2=[100, 200]), area=100))
        self.assertTrue(self.fires(dict(floors=[1, 2]), floors=2))
        self.assertTrue(self.fires(dict(year=[1990, None]), year_built=1990))
        self.assertTrue(
            self.fires(
                dict(depth_m=[None, 16], length_m=[40, None]), form=dict(form="slab", depth_m=12, length_m=60)
            )
        )
        self.assertFalse(
            self.fires(
                dict(depth_m=[None, 16], length_m=[40, None]), form=dict(form="slab", depth_m=12, length_m=30)
            )
        )

    def test_bound_objects_allow_exclusive_edges(self):
        self.assertFalse(self.fires(dict(area_m2=dict(lt=28)), area=28))
        self.assertTrue(self.fires(dict(area_m2=dict(lt=28)), area=27.9))
        self.assertFalse(self.fires(dict(area_m2=dict(gt=28)), area=28))
        self.assertTrue(self.fires(dict(area_m2=dict(gte=28, lte=30)), area=30))

    def test_not_lists_pass_when_the_fact_is_missing_or_other(self):
        self.assertTrue(self.fires(dict(not_kind=["shed"])))
        self.assertFalse(self.fires(dict(not_kind=["house"])))
        self.assertTrue(self.fires(dict(not_use=["retail"])))
        self.assertTrue(self.fires(dict(not_kind=["apartments"]), kind=None))

    def test_all_conditions_must_hold(self):
        self.assertTrue(self.fires(dict(kind=["house"], height_m=[5, 9], context=["mixed"])))
        self.assertFalse(self.fires(dict(kind=["house"], height_m=[9, 12])))

    def test_a_missing_fact_fails_any_condition_that_needs_it(self):
        self.assertFalse(self.fires(dict(year=[1990, None])))
        self.assertFalse(self.fires(dict(year=[None, 2100])))
        self.assertFalse(self.fires(dict(era=["old", "new"])))
        self.assertFalse(self.fires(dict(form=["block"])))
        self.assertFalse(self.fires(dict(depth_m=[None, 99])))
        self.assertFalse(self.fires(dict(use=["retail"])))
        self.assertFalse(self.fires(dict(wall=["brick"])))
        self.assertFalse(self.fires(dict(floors=[1, 9])))
        self.assertFalse(self.fires(dict(kind=["house"]), kind=None))

    def test_use_comes_from_a_supplied_use_then_the_mapped_use_and_never_from_the_activity_stage(self):
        # The same order in a build (no activity yet) and in a pass over the finished scene.
        self.assertEqual(
            use_of(dict(activity=dict(use="office"), use_hint=dict(use="retail"), use="public")), "retail"
        )
        self.assertEqual(use_of(dict(use_hint=dict(use="retail"), use="public")), "retail")
        self.assertEqual(use_of(dict(use_hint=dict(use="unknown"), use="public")), "public")
        self.assertEqual(use_of(dict(activity=dict(use="office"), use="public")), "public")
        self.assertEqual(use_of(dict(use="public")), "public")
        self.assertIsNone(use_of(dict(use="unknown")))
        self.assertIsNone(use_of(dict(activity=dict(use="office"))))
        self.assertIsNone(use_of({}))
        # Without the stored `use` the use of the mapped type stands.
        self.assertEqual(use_of(dict(building_type="apartments")), "residential")
        self.assertIsNone(use_of(dict(building_type="no-such-type")))

    def test_eras_follow_the_profile_and_a_year_outside_every_era_has_none(self):
        profile = load_profile(
            dict(eras=[dict(id="early", to=1939), dict(id="mid", **{"from": 1940, "to": 1989})])
        )
        self.assertEqual(
            [profile.era_of(y) for y in (1900, 1939, 1940, 1989, 1990, None)],
            ["early", "early", "mid", "mid", None, None],
        )

    def test_first_match_wins_and_area_beats_city_beats_built_in(self):
        document = dict(
            rules=[
                rule("city-first", dict(kind=["house"]), "hall"),
                rule("city-second", dict(kind=["house"]), "office"),
            ],
            areas={"east": dict(default="mixed", rules=[rule("east-only", dict(kind=["house"]), "timber")])},
        )
        self.assertEqual(decide(document, area_id="east")["rule"], "east-only")
        self.assertEqual(decide(document, area_id="west")["rule"], "city-first")
        self.assertEqual(decide(document, kind="shed")["rule"], "service-kind")

    def test_the_rule_roof_beats_the_default_but_not_a_mapped_roof(self):
        document = dict(rules=[rule("flat-rule", dict(kind=["house"]), "brick", roof="flat")])
        self.assertEqual(decide(document)["roof"], "flat")
        self.assertEqual(decide(document, roof_shape="hipped")["roof"], "hipped")
        self.assertEqual(decide({}, kind="house")["roof"], "gabled")

    def test_a_shopfront_without_a_mapped_roof_is_flat_in_every_context(self):
        for context in CONTEXTS:
            with self.subTest(context=context):
                shop = decide({}, context, kind="retail", height=7, area=150)
                self.assertEqual((shop["family"], shop["roof"]), ("shopfront", "flat"))
        document = dict(
            variants=dict(parade=dict(family="shopfront", palette=["#d3c6ab"])),
            rules=[
                dict(id="parade-rule", when=dict(kind=["terrace"]), variant="parade", evidence="Estimated")
            ],
        )
        for context in ("historic", "timber", "estate"):
            self.assertEqual(decide(document, context, kind="terrace", height=8)["roof"], "flat")
        self.assertEqual(decide({}, kind="retail", height=7, area=150, roof_shape="gabled")["roof"], "gabled")
        pitched = dict(rules=[rule("pitched-shop", dict(kind=["kiosk"]), "shopfront", roof="hipped")])
        self.assertEqual(decide(pitched, kind="kiosk")["roof"], "hipped")

    def test_dropping_the_built_in_rules_needs_a_fallback(self):
        with self.assertRaisesRegex(ValueError, "fallback"):
            load_profile(dict(builtin_rules=False, rules=[rule("only", dict(kind=["house"]))]))
        document = dict(
            builtin_rules=False, rules=[rule("only", dict(kind=["house"])), rule("rest", None, "brick")]
        )
        self.assertEqual(decide(document, kind="retail")["rule"], "rest")


class ProfileValidation(unittest.TestCase):
    def rejects(self, document, text):
        with self.assertRaisesRegex(ValueError, text):
            load_profile(document)

    def test_errors_name_the_rule(self):
        self.rejects(dict(rules=[rule("typo", dict(kinds=["house"]))]), "'typo'.*unknown condition 'kinds'")
        self.rejects(
            dict(rules=[dict(id="extra", family="brick", evidence="Derived", colour="red")]),
            "'extra'.*unknown key",
        )
        self.rejects(dict(rules=[rule("fam", None, "castle")]), "'fam'.*unknown family")
        self.rejects(
            dict(rules=[dict(id="var", variant="none", evidence="Derived")]), "'var'.*unknown variant"
        )
        self.rejects(
            dict(rules=[dict(id="both", family="brick", variant="x", evidence="Derived")]),
            "'both'.*exactly one",
        )
        self.rejects(dict(rules=[dict(id="neither", evidence="Derived")]), "'neither'.*exactly one")
        self.rejects(dict(rules=[rule("ev", None, evidence="Guess")]), "'ev'.*evidence")
        self.rejects(dict(rules=[rule("roof", None, roof="spire")]), "'roof'.*unknown roof")
        self.rejects(dict(rules=[rule("form", dict(form=["tower"]))]), "'form'.*unknown form")
        self.rejects(dict(rules=[rule("era", dict(era=["late"]))]), "'era'.*unknown era")
        self.rejects(dict(rules=[rule("range", dict(height_m=[9]))]), "'range'.*\\[from, to\\]")
        self.rejects(dict(rules=[rule("empty", dict(height_m=[9, 5]))]), "'empty'.*empty")
        self.rejects(dict(rules=[rule("text", dict(area_m2=["a", None]))]), "'text'.*numbers")
        self.rejects(dict(rules=[rule("ctx", dict(context=["nowhere"]))]), "'ctx'.*never assigned")
        self.rejects(dict(rules=[rule("dup"), rule("dup")]), "'dup'.*twice")
        self.rejects(dict(rules=[rule("canopy-kind")]), "'canopy-kind'.*twice")
        self.rejects(dict(rules=[rule("x")], areas={"a": dict(rules=[rule("x")])}), "'x'.*twice")
        self.rejects(dict(rules=[{"family": "brick", "evidence": "Derived"}]), "text id")

    def test_variants_zones_eras_and_thresholds_are_checked(self):
        self.rejects(dict(variants={"v": dict(family="castle")}), "variant 'v'.*unknown family")
        self.rejects(dict(variants={"v": dict(family="brick", palette=["red"])}), "palette")
        self.rejects(dict(variants={"v": dict(family="brick", mood="grey")}), "variant 'v'")
        self.rejects(dict(zones=[dict(context="a")]), "bbox or a polygon")
        self.rejects(
            dict(zones=[dict(context="a", bbox=[0, 0, 1, 1], polygon=[[0, 0], [1, 0], [1, 1]])]),
            "bbox or a polygon",
        )
        self.rejects(dict(zones=[dict(context="a", bbox=[1, 0, 0, 1])]), "inverted")
        self.rejects(dict(zones=[dict(context="a", polygon=[[0, 0], [1, 1]])]), "three")
        self.rejects(dict(zones=[dict(context="a", polygon=[[0, 0], [1, 1], [1, 0], [0, 1]])]), "valid area")
        self.rejects(dict(eras=[dict(id="a", to=1900), dict(id="a")]), "defined twice")
        self.rejects(dict(eras=[dict(id="a", **{"from": 1950, "to": 1900})]), "ends before")
        self.rejects(dict(forms=dict(skyscraper_m=300)), "Unknown form threshold")
        self.rejects(dict(forms=dict(small_area_m2="big")), "finite number")
        self.rejects([], "JSON object")

    def test_other_keys_of_the_file_belong_to_other_loaders(self):
        load_profile(
            dict(
                education_file="education.json",
                activity_file="activity.json",
                areas={"a": dict(default="mixed")},
            )
        )

    def test_a_context_assigned_by_the_host_can_be_named_in_a_rule(self):
        document = dict(rules=[rule("host", dict(context=["quarter"]))])
        self.rejects(document, "never assigned")
        Profile(document, "massing", contexts={"quarter"})


class HeightStatus(unittest.TestCase):
    """A height the build only guessed must not decide that a small shop is a hall."""

    def family(self, height, status, area=150, kind="retail"):
        extra = dict(height_status=status) if status else {}
        return fabric_decision("mixed", props(kind, height, area, **extra))

    def test_a_small_shop_of_unmeasured_height_is_a_shopfront(self):
        for status in ("Estimated", "Synthetic"):
            for height in (3.2, 9.6, 12.8):
                fabric = self.family(height, status)
                self.assertEqual(
                    (fabric["family"], fabric["rule"], fabric["evidence"]),
                    ("shopfront", "shop-small" if height < 9 else "shop-small-unmeasured", "Derived"),
                    (status, height),
                )

    def test_a_measured_height_keeps_the_nine_metre_gate(self):
        for status in ("Observed", "Derived", None):
            self.assertEqual(self.family(9.6, status)["family"], "hall", status)
            self.assertEqual(self.family(8.9, status)["rule"], "shop-small", status)

    def test_an_estimate_does_not_make_a_big_or_tall_building_a_shop(self):
        self.assertEqual(self.family(12.8, "Synthetic", area=500)["family"], "hall")
        self.assertEqual(self.family(16.0, "Estimated")["family"], "hall")
        self.assertEqual(self.family(9.6, "Synthetic", kind="warehouse")["family"], "hall")

    def test_height_status_is_a_fact_a_rule_can_read(self):
        document = dict(rules=[rule("guess", dict(height_status=["Synthetic"]), "hall")])
        self.assertEqual(decide(document, height_status="Synthetic")["rule"], "guess")
        self.assertNotEqual(decide(document, height_status="Observed")["rule"], "guess")
        self.assertNotEqual(decide(document)["rule"], "guess")  # a missing status fails the condition
        measured = dict(rules=[rule("sure", dict(not_height_status=["Estimated", "Synthetic"]), "hall")])
        self.assertEqual(decide(measured, height_status="Derived")["rule"], "sure")
        self.assertEqual(decide(measured)["rule"], "sure")
        self.assertNotEqual(decide(measured, height_status="Estimated")["rule"], "sure")
        with self.assertRaisesRegex(ValueError, "'bad'.*unknown height status 'Guessed'"):
            load_profile(dict(rules=[rule("bad", dict(height_status=["Guessed"]))]))


class DisableRules(unittest.TestCase):
    def rejects(self, document, text):
        with self.assertRaisesRegex(ValueError, text):
            load_profile(document)

    def test_a_disabled_built_in_rule_no_longer_decides(self):
        self.assertEqual(decide({}, "historic", kind="house")["rule"], "context-plaster")
        document = dict(disable_rules=["context-plaster"])
        self.assertEqual(decide(document, "historic", kind="house")["rule"], "fallback-brick")
        # the other built-in rules still run, in their order
        self.assertEqual(decide(document, "historic", kind="shed")["rule"], "service-kind")

    def test_a_city_rule_can_replace_a_disabled_rule_under_its_id(self):
        document = dict(
            disable_rules=["context-plaster"],
            rules=[
                rule(
                    "context-plaster", dict(context=["historic"], kind=["house"]), "brick", evidence="Derived"
                )
            ],
        )
        fabric = decide(document, "historic", kind="house")
        self.assertEqual((fabric["rule"], fabric["family"]), ("context-plaster", "brick"))
        self.rejects(dict(rules=[rule("context-plaster")]), "'context-plaster'.*twice")

    def test_a_disabled_rule_is_dropped_without_guard_lists(self):
        # without disable_rules a city rule meant to take the place of panel-apartments must guard its kinds
        document = dict(
            disable_rules=["panel-apartments", "panel-tall"],
            rules=[rule("estate-slab", dict(context=["estate"], form=["slab"]), "panel")],
        )
        slab = dict(form="slab", depth_m=12, length_m=60)
        block = dict(form="block", depth_m=30, length_m=40)
        self.assertEqual(
            decide(document, "estate", form=slab, kind="apartments", height=16)["rule"], "estate-slab"
        )
        self.assertEqual(
            decide(document, "estate", form=block, kind="apartments", height=16)["family"], "brick"
        )
        self.assertEqual(decide({}, "estate", form=block, kind="apartments", height=16)["family"], "panel")

    def test_an_area_can_disable_rules_for_itself_only(self):
        document = dict(areas={"quay": dict(disable_rules=["context-plaster"], default="historic")})
        self.assertEqual(decide(document, "historic", area_id="quay", kind="house")["rule"], "fallback-brick")
        self.assertEqual(
            decide(document, "historic", area_id="other", kind="house")["rule"], "context-plaster"
        )
        self.rejects(
            dict(areas={"quay": dict(disable_rules=["no-such-rule"])}), "area 'quay'.*'no-such-rule'"
        )

    def test_an_unknown_id_is_an_error_that_names_it(self):
        self.rejects(
            dict(disable_rules=["no-such-rule"]), "disable_rules names 'no-such-rule'.*not a built-in"
        )
        self.rejects(dict(disable_rules="context-plaster"), "disable_rules must be a list")
        self.rejects(dict(disable_rules=[3]), "disable_rules must be a list")
        # a city rule id is not a built-in one
        self.rejects(dict(disable_rules=["mine"], rules=[rule("mine")]), "'mine'.*not a built-in")
        self.rejects(
            dict(builtin_rules=False, disable_rules=["canopy-kind"], rules=[rule("rest", None)]),
            "'canopy-kind'",
        )

    def test_the_fallback_cannot_be_disabled_without_a_replacement(self):
        self.rejects(dict(disable_rules=["fallback-brick"]), "fallback")
        document = dict(
            disable_rules=["fallback-brick"], rules=[rule("rest", None, "hall", evidence="Synthetic")]
        )
        self.assertEqual(decide(document, kind="house")["rule"], "rest")
        self.rejects(dict(areas={"quay": dict(disable_rules=["fallback-brick"])}), "fallback in area 'quay'")


class Placement(unittest.TestCase):
    def rejects(self, document, text):
        with self.assertRaisesRegex(ValueError, text):
            load_profile(document)

    def test_a_rule_placed_after_a_built_in_rule_leaves_that_rule_and_the_ones_before_it_alone(self):
        # a city rule normally comes first; placed after wall-brick it respects the service kinds and the mapped walls
        first = rule("shop-mine", dict(use=["retail"]), "hall")
        placed = dict(first, id="shop-placed", after="wall-brick")
        use = dict(use_hint=dict(use="retail"))
        walled = dict(use, finish=dict(wall_material="brick"))
        self.assertEqual(decide(dict(rules=[first]), kind="shed", **use)["rule"], "shop-mine")
        self.assertEqual(decide(dict(rules=[placed]), kind="shed", **use)["rule"], "service-kind")
        self.assertEqual(decide(dict(rules=[placed]), kind="house", **walled)["rule"], "wall-brick")
        self.assertEqual(decide(dict(rules=[placed]), kind="house", **use)["rule"], "shop-placed")
        # and it still comes before the built-in rules that follow
        self.assertEqual(
            decide(dict(rules=[placed]), kind="retail", height=5, area=150, **use)["rule"], "shop-placed"
        )

    def test_rules_at_one_place_keep_their_order_area_before_city(self):
        document = dict(
            rules=[
                rule("city-a", dict(kind=["house"]), after="canopy-kind"),
                rule("city-b", dict(kind=["house"]), after="canopy-kind"),
            ],
            areas={"east": dict(rules=[rule("east-a", dict(kind=["house"]), "hall", after="canopy-kind")])},
        )
        self.assertEqual(decide(document, area_id="east", kind="house")["rule"], "east-a")
        self.assertEqual(decide(document, area_id="west", kind="house")["rule"], "city-a")
        plain = dict(rules=[rule("first", dict(kind=["house"]), "hall")])
        plain["rules"].append(rule("later", dict(kind=["house"]), after="canopy-kind"))
        self.assertEqual(decide(plain, kind="house")["rule"], "first")

    def test_a_disabled_rule_keeps_its_place_for_the_rules_after_it(self):
        document = dict(
            disable_rules=["service-small"],
            rules=[rule("tiny-shed", dict(area_m2=dict(lt=28)), "hall", after="service-small")],
        )
        self.assertEqual(decide(document, kind="house", area=20)["rule"], "tiny-shed")
        self.assertEqual(decide(document, kind="shed", area=20)["rule"], "service-kind")

    def test_an_unknown_place_is_an_error_that_names_it(self):
        self.rejects(dict(rules=[rule("lost", after="no-such-rule")]), "'lost'.*after names 'no-such-rule'")
        self.rejects(dict(rules=[rule("mine"), rule("other", after="mine")]), "'other'.*after names 'mine'")
        self.rejects(
            dict(builtin_rules=False, rules=[rule("a", after="canopy-kind"), rule("z")]), "'a'.*after names"
        )
        self.rejects(dict(areas={"x": dict(rules=[rule("lost", after="nope")])}), "'lost'.*after")


class Notes(unittest.TestCase):
    def test_zones_and_rules_accept_a_note_and_a_source(self):
        document = dict(
            zones=[
                dict(context="park-edge", bbox=[0, 0, 1, 1], note="Hand-drawn", source="Survey 2026-12-01"),
                dict(context="wide", polygon=[[0, 0], [2, 0], [2, 2]], note="Sketch"),
            ],
            areas={"north": dict(zones=[dict(context="estate", bbox=[0, 0, 1, 1], source="Plan")])},
            rules=[
                rule(
                    "noted", dict(kind=["house"]), note="Why: the old quarter", reference="Survey 2026-12-01"
                )
            ],
        )
        profile = load_profile(document)
        self.assertEqual(
            (profile.zones[0].note, profile.zones[0].source), ("Hand-drawn", "Survey 2026-12-01")
        )
        self.assertEqual(profile.areas["north"]["zones"][0].source, "Plan")
        self.assertEqual(decide(document, kind="house")["rule"], "noted")
        self.assertEqual(profile.context_of(None, 0.5, 0.5), "park-edge")

    def test_a_note_or_a_source_must_be_text(self):
        for bad in (
            dict(zones=[dict(context="a", bbox=[0, 0, 1, 1], note=3)]),
            dict(zones=[dict(context="a", bbox=[0, 0, 1, 1], source=["x"])]),
            dict(rules=[rule("n", dict(kind=["house"]), note=["x"])]),
        ):
            with self.assertRaisesRegex(ValueError, "must be text"):
                load_profile(bad)
        with self.assertRaisesRegex(ValueError, "unknown zone key 'comment'"):
            load_profile(dict(zones=[dict(context="a", bbox=[0, 0, 1, 1], comment="x")]))


class AttachedFact(unittest.TestCase):
    def test_attached_and_slab_forms_are_facts_a_rule_can_read(self):
        chain = forms_of(*[(f"s{i}", rectangle(60 * i, 0, 60, 12), 16) for i in range(2)])["s0"]
        lone = forms_of(("s", rectangle(0, 0, 60, 12), 16))["s"]
        document = dict(
            rules=[
                rule("joined-slab", dict(form=["slab"], attached=[True]), "panel"),
                rule("lone-slab", dict(form=["slab"], attached=[False]), "office"),
                rule("not-joined", dict(not_attached=[True], kind=["probe"]), "hall"),
            ]
        )
        self.assertEqual(decide(document, form=chain)["rule"], "joined-slab")
        self.assertEqual(decide(document, form=lone)["rule"], "lone-slab")
        self.assertEqual(decide(document, kind="probe", form=lone)["rule"], "lone-slab")
        self.assertEqual(decide(document, kind="probe", form=dict(form="block"))["rule"], "not-joined")
        # without forms the fact is missing: a list condition fails, a not_ list passes
        self.assertEqual(decide(document, kind="probe")["rule"], "not-joined")
        self.assertNotIn(decide(document)["rule"], {"joined-slab", "lone-slab"})
        self.assertTrue(load_profile(document).needs_forms)

    def test_attached_takes_true_and_false_only(self):
        for bad in (["yes"], [], 1, [1]):
            with self.assertRaisesRegex(ValueError, "'att'.*true and false"):
                load_profile(dict(rules=[rule("att", dict(attached=bad))]))
        load_profile(dict(rules=[rule("ok", dict(attached=True))]))


class Latitude(unittest.TestCase):
    """The host context may have no bbox: forms are then measured at the latitude of the features themselves."""

    @staticmethod
    def scene(latitude):
        metre = 1 / 111132

        degrees = 1 / (111320 * math.cos(math.radians(latitude)))  # one metre of longitude at this latitude

        def strip(name, west):
            x0, y0, width = west * degrees, latitude, 60 * degrees
            ring = [
                [x0, y0],
                [x0 + width, y0],
                [x0 + width, y0 + 12 * metre],
                [x0, y0 + 12 * metre],
                [x0, y0],
            ]
            return dict(
                id=name,
                geometry=dict(type="Polygon", coordinates=[ring]),
                properties=dict(building_type="apartments", height_m=16, footprint_area_m2=720),
            )

        return dict(features=[strip("a", 0), strip("b", 60)])

    def test_assign_fabric_and_preview_work_without_a_bbox(self):
        document = dict(rules=[rule("chain-slab", dict(form=["slab"], attached=[True]), "panel")])
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "fabric.json"
            path.write_text(json.dumps(document))
            context = SimpleNamespace(
                config=dict(id="lindenmere", building_fabric_file="fabric.json"),
                reference=lambda name: Path(directory) / name,
            )
            for latitude in (0.0, 62.0):
                buildings = self.scene(latitude)
                found = assign_fabric(context, buildings, [])
                self.assertEqual(found, dict(panel=2), latitude)
                self.assertEqual({f["properties"]["fabric"]["form"] for f in buildings["features"]}, {"slab"})
                decided = fabric_preview(context, buildings)(buildings["features"][0])
                self.assertEqual((decided["rule"], decided["form"]), ("chain-slab", "slab"))
            # the bbox, when there is one, still decides the latitude
            with_bbox = SimpleNamespace(
                config=context.config, reference=context.reference, bbox=(0.0, 61.9, 0.1, 62.1)
            )
            self.assertEqual(assign_fabric(with_bbox, self.scene(62.0), []), dict(panel=2))

    def test_the_fallback_latitude_is_the_middle_of_the_features(self):
        from harness.building_fabric import _latitude

        buildings = self.scene(62.0)["features"]
        self.assertAlmostEqual(_latitude(SimpleNamespace(), buildings), 62.0, 3)
        self.assertEqual(_latitude(SimpleNamespace(bbox=(0, 10, 1, 20)), buildings), 15.0)
        self.assertEqual(_latitude(SimpleNamespace(), []), 0.0)


class Documentation(unittest.TestCase):
    def test_the_example_profile_in_the_build_guide_loads_and_decides(self):
        from harness.context import ROOT

        text = (ROOT / "docs" / "BUILD.md").read_text()
        block = text.split("A short fictional profile", 1)[1].split("```json\n", 1)[1].split("```", 1)[0]
        profile = load_profile(json.loads(block))
        row = dict(form="row", depth_m=10, length_m=6)
        old = dict(year_built=1925)
        self.assertEqual(
            profile.decide("lindenmere", "mixed", props("terrace", **old), row, "b-1")["variant"],
            "early-terrace",
        )
        shop = props("yes", 5, 100, use_hint=dict(use="retail"))
        self.assertEqual(profile.decide("lindenmere", "mixed", shop, None, "b-2")["rule"], "corner-shop")
        self.assertEqual(profile.context_of("lindenmere", 0.001, 0.001), "estate")
        self.assertEqual(profile.context_of("lindenmere", 0.00125, -0.0005), "timber")


class Zones(unittest.TestCase):
    document = dict(
        default_context="mixed",
        zones=[
            dict(context="park-edge", polygon=[[0.0, 0.0], [0.002, 0.0], [0.002, 0.002], [0.0, 0.002]]),
            dict(context="wide", bbox=[-1, -1, 1, 1]),
        ],
        areas={
            "north": dict(default="office", zones=[dict(context="estate", bbox=[0.0, 0.0, 0.0005, 0.0005])]),
            "south": dict(zones=[dict(context="timber", bbox=[0.0, 0.0, 0.0005, 0.0005])]),
        },
    )

    def test_area_zones_come_first_then_city_zones_then_the_default(self):
        profile = load_profile(self.document)
        self.assertEqual(profile.context_of("north", 0.0002, 0.0002), "estate")
        self.assertEqual(profile.context_of("north", 0.001, 0.001), "park-edge")
        self.assertEqual(profile.context_of("north", 0.5, 0.5), "wide")
        self.assertEqual(profile.context_of("north", 5, 5), "office")
        self.assertEqual(profile.context_of("south", 5, 5), "mixed")
        self.assertEqual(profile.context_of("south", 0.0002, 0.0002), "timber")
        self.assertEqual(profile.context_of("elsewhere", 0.001, 0.001), "park-edge")
        self.assertEqual(profile.context_of("elsewhere", 5, 5), "mixed")

    def test_a_polygon_zone_follows_its_outline_and_includes_the_edge(self):
        profile = load_profile(dict(zones=[dict(context="wedge", polygon=[[0, 0], [10, 0], [0, 10]])]))
        self.assertEqual(profile.context_of(None, 2, 2), "wedge")
        self.assertEqual(profile.context_of(None, 5, 5), "wedge")
        self.assertEqual(profile.context_of(None, 6, 6), "mixed")
        self.assertEqual(profile.context_of(None, 0, 0), "wedge")

    def test_bbox_zones_include_their_edges(self):
        profile = load_profile(dict(zones=[dict(context="a", bbox=[0, 0, 1, 1])], default_context="b"))
        self.assertEqual(
            [profile.context_of(None, x, y) for x, y in ((0, 0), (1, 1), (1.01, 1))], ["a", "a", "b"]
        )

    def test_an_unlisted_area_without_a_profile_is_mixed(self):
        self.assertEqual(Profile().context_of("any", 0, 0), "mixed")


class Variants(unittest.TestCase):
    document = dict(
        variants={
            "terrace": dict(
                family="plaster",
                label="Early terrace",
                palette=["#d4c3a3", "#C9B79A", "#bbbbbb"],
                roof="gabled",
            ),
            "plain": dict(family="brick"),
        },
        rules=[
            dict(id="terrace-rule", when=dict(kind=["terrace"]), variant="terrace", evidence="Estimated"),
            dict(id="plain-rule", when=dict(kind=["cottage"]), variant="plain", evidence="Estimated"),
        ],
    )

    def test_a_variant_gives_family_label_roof_and_a_palette_colour(self):
        fabric = decide(self.document, kind="terrace", identifier="building-osm-way-7")
        self.assertEqual(
            (fabric["family"], fabric["variant"], fabric["label"]), ("plaster", "terrace", "Early terrace")
        )
        self.assertEqual(fabric["roof"], "gabled")
        palette = ["#d4c3a3", "#c9b79a", "#bbbbbb"]
        self.assertEqual(fabric["wall_color"], palette[seed_for("building-osm-way-7") % 3])

    def test_the_colour_depends_on_the_id_only(self):
        first = [decide(self.document, kind="terrace", identifier=f"b-{n}")["wall_color"] for n in range(30)]
        again = [
            decide(self.document, kind="terrace", identifier=f"b-{n}", height=30)["wall_color"]
            for n in range(30)
        ]
        self.assertEqual(first, again)
        self.assertGreater(len(set(first)), 1)
        self.assertTrue(all(c.startswith("#") and len(c) == 7 and c == c.lower() for c in first))

    def test_no_palette_no_label_and_no_id_leave_those_keys_out(self):
        plain = decide(self.document, kind="cottage")
        self.assertEqual((plain["family"], plain["variant"]), ("brick", "plain"))
        self.assertNotIn("label", plain)
        self.assertNotIn("wall_color", plain)
        self.assertNotIn("wall_color", decide(self.document, kind="terrace", identifier=None))

    def test_a_variant_roof_is_the_default_but_the_rule_roof_wins(self):
        document = dict(
            self.document,
            rules=[
                dict(
                    id="r", when=dict(kind=["terrace"]), variant="terrace", roof="flat", evidence="Estimated"
                )
            ],
        )
        self.assertEqual(decide(document, kind="terrace")["roof"], "flat")
        self.assertEqual(decide(self.document, kind="terrace", roof_shape="hipped")["roof"], "hipped")


def rectangle(x, y, width, depth):
    return box(x, y, x + width, y + depth)


def forms_of(*items, overrides=None):
    return classify_footprints([(n, p, h) for n, p, h in items], thresholds(overrides))


class Forms(unittest.TestCase):
    def test_each_form_on_a_tiny_fixture(self):
        row = [rectangle(200 + 6 * i, 0, 6, 10) for i in range(3)]
        court = Polygon(
            rectangle(0, 100, 50, 50).exterior.coords, [rectangle(15, 115, 20, 20).exterior.coords]
        )
        found = forms_of(
            ("detached", rectangle(0, 0, 8, 10), 6),
            *[(f"row{i}", p, 7) for i, p in enumerate(row)],
            ("court", court, 15),
            ("slab", rectangle(0, 300, 60, 12), 16),
            ("tower", rectangle(0, 400, 20, 20), 40),
            ("box", rectangle(0, 500, 50, 40), 8),
            ("block", rectangle(0, 600, 40, 30), 15),
        )
        self.assertEqual(
            {k: v["form"] for k, v in found.items()},
            dict(
                detached="detached",
                row0="row",
                row1="row",
                row2="row",
                court="perimeter",
                slab="slab",
                tower="point",
                box="big-box",
                block="block",
            ),
        )

    def test_depth_and_length_are_the_rotated_rectangle_sides(self):
        found = forms_of(("slab", rectangle(0, 0, 60, 12), 16))
        self.assertEqual((found["slab"]["depth_m"], found["slab"]["length_m"]), (12.0, 60.0))

    def test_a_tilted_slab_is_still_a_slab(self):
        from shapely import affinity

        slab = affinity.rotate(rectangle(0, 0, 60, 12), 37, origin=(0, 0))
        self.assertEqual(forms_of(("s", slab, 16))["s"]["form"], "slab")

    def test_a_polygon_with_a_hole_is_a_perimeter_block_even_when_alone(self):
        ring = Polygon(rectangle(0, 0, 40, 40).exterior.coords, [rectangle(10, 10, 20, 20).exterior.coords])
        self.assertEqual(forms_of(("ring", ring, 12))["ring"]["form"], "perimeter")
        tiny_hole = Polygon(
            rectangle(0, 0, 40, 40).exterior.coords, [rectangle(10, 10, 2, 2).exterior.coords]
        )
        self.assertEqual(forms_of(("tiny", tiny_hole, 20))["tiny"]["form"], "block")

    def test_buildings_sharing_a_wall_form_a_block_edge_but_corners_and_gaps_do_not(self):
        wall = forms_of(("a", rectangle(0, 0, 30, 12), 12), ("b", rectangle(30, 0, 30, 12), 12))
        self.assertEqual({v["form"] for v in wall.values()}, {"perimeter"})
        corner = forms_of(("a", rectangle(0, 0, 30, 12), 12), ("b", rectangle(30, 12, 30, 12), 12))
        self.assertEqual({v["form"] for v in corner.values()}, {"block"})
        gap = forms_of(("a", rectangle(0, 0, 30, 12), 12), ("b", rectangle(33, 0, 30, 12), 12))
        self.assertEqual({v["form"] for v in gap.values()}, {"block"})
        small_gap = forms_of(("a", rectangle(0, 0, 30, 12), 12), ("b", rectangle(30.2, 0, 30, 12), 12))
        self.assertEqual({v["form"] for v in small_gap.values()}, {"perimeter"})

    def test_slabs_end_to_end_are_slabs_and_attached(self):
        chain = [(f"s{i}", rectangle(60 * i, 0, 60, 12), 16) for i in range(3)]
        found = forms_of(*chain)
        self.assertEqual({v["form"] for v in found.values()}, {"slab"})
        self.assertEqual({v["attached"] for v in found.values()}, {True})
        # the same slab alone is a slab that is not attached
        alone = forms_of(chain[0])
        self.assertEqual((alone["s0"]["form"], alone["s0"]["attached"]), ("slab", False))
        # a tilted chain, with a gap under the wall gap, is the same
        from shapely import affinity

        tilted = [(n, affinity.rotate(p, 31, origin=(0, 0)), h) for n, p, h in chain]
        self.assertEqual({v["form"] for v in forms_of(*tilted).values()}, {"slab"})

    def test_a_slab_sharing_its_long_side_stays_perimeter(self):
        found = forms_of(("a", rectangle(0, 0, 60, 12), 16), ("b", rectangle(0, 12, 60, 12), 16))
        self.assertEqual({v["form"] for v in found.values()}, {"perimeter"})
        self.assertEqual({v["attached"] for v in found.values()}, {True})
        part = forms_of(("a", rectangle(0, 0, 60, 12), 16), ("b", rectangle(30, 12, 60, 12), 16))
        self.assertEqual({v["form"] for v in part.values()}, {"perimeter"})

    def test_a_slab_with_a_lower_annex_at_one_end_is_still_a_slab(self):
        found = forms_of(("slab", rectangle(0, 0, 60, 12), 16), ("annex", rectangle(60, 0, 12, 12), 4))
        self.assertEqual((found["slab"]["form"], found["annex"]["form"]), ("slab", "row"))

    def test_a_large_low_slab_in_a_chain_is_a_slab_not_a_big_box(self):
        found = forms_of(("a", rectangle(0, 0, 130, 12), 10), ("b", rectangle(130, 0, 130, 12), 10))
        self.assertEqual({v["form"] for v in found.values()}, {"slab"})

    def test_the_end_contact_limit_can_be_overridden(self):
        chain = [("a", rectangle(0, 0, 60, 12), 16), ("b", rectangle(60, 0, 60, 12), 16)]
        self.assertEqual({v["form"] for v in forms_of(*chain).values()}, {"slab"})
        strict = forms_of(*chain, overrides=dict(slab_end_contact_max_ratio=0.5))
        self.assertEqual({v["form"] for v in strict.values()}, {"perimeter"})

    def test_attached_means_a_shared_wall_whatever_the_form(self):
        court = Polygon(
            rectangle(0, 100, 50, 50).exterior.coords, [rectangle(15, 115, 20, 20).exterior.coords]
        )
        found = forms_of(
            ("lone", rectangle(0, 0, 8, 10), 6),
            ("a", rectangle(200, 0, 6, 10), 7),
            ("b", rectangle(206, 0, 6, 10), 7),
            ("court", court, 15),
            ("corner1", rectangle(400, 0, 30, 12), 12),
            ("corner2", rectangle(430, 12, 30, 12), 12),
        )
        self.assertEqual(
            {k: v["attached"] for k, v in found.items()},
            dict(lone=False, a=True, b=True, court=False, corner1=False, corner2=False),
        )

    def test_a_large_low_building_in_a_strip_is_still_a_big_box(self):
        found = forms_of(("a", rectangle(0, 0, 60, 30), 8), ("b", rectangle(60, 0, 60, 30), 8))
        self.assertEqual({v["form"] for v in found.values()}, {"big-box"})

    def test_missing_heights_never_make_a_tower_or_a_big_box(self):
        found = forms_of(("t", rectangle(0, 0, 20, 20), None), ("b", rectangle(100, 0, 50, 40), None))
        self.assertEqual({v["form"] for v in found.values()}, {"block"})

    def test_thresholds_can_be_overridden(self):
        items = [("b", rectangle(0, 0, 40, 30), 8)]
        self.assertEqual(forms_of(*items)["b"]["form"], "block")
        self.assertEqual(forms_of(*items, overrides=dict(big_box_min_area_m2=1000))["b"]["form"], "big-box")
        slab = [("s", rectangle(0, 0, 60, 20), 16)]
        self.assertEqual(forms_of(*slab)["s"]["form"], "block")
        self.assertEqual(forms_of(*slab, overrides=dict(slab_max_depth_m=25))["s"]["form"], "slab")

    def test_the_result_does_not_depend_on_the_input_order(self):
        items = [(f"r{i}", rectangle(6 * i, 0, 6, 10), 7) for i in range(5)] + [
            ("slab", rectangle(0, 50, 60, 12), 16),
            ("lone", rectangle(100, 100, 8, 8), 5),
        ]
        expected = forms_of(*items)
        for seed in range(5):
            shuffled = items[:]
            random.Random(seed).shuffle(shuffled)
            self.assertEqual(forms_of(*shuffled), expected)

    def test_scene_features_are_projected_to_metres_at_their_latitude(self):
        metre = 1 / 111320

        def feature(name, x, y, w, d, height):
            ring = [
                [x * metre, y * metre],
                [(x + w) * metre, y * metre],
                [(x + w) * metre, (y + d) * metre],
                [x * metre, (y + d) * metre],
                [x * metre, y * metre],
            ]
            return dict(
                id=name, geometry=dict(type="Polygon", coordinates=[ring]), properties=dict(height_m=height)
            )

        found = classify_forms([feature("slab", 0, 0, 60, 12, 16), feature("home", 100, 0, 8, 10, 6)], 0.0)
        self.assertEqual((found["slab"]["form"], found["home"]["form"]), ("slab", "detached"))


class Review(unittest.TestCase):
    def scene(self, directory):
        def feature(name, fabric, **extra):
            return dict(
                id=name,
                properties=dict(
                    building_type="house", height_m=7, footprint_area_m2=90, fabric=fabric, **extra
                ),
            )

        features = [
            feature(
                "b-1",
                dict(
                    family="brick",
                    context="mixed",
                    roof="gabled",
                    rule="fallback-brick",
                    evidence="Synthetic",
                    review=True,
                    form="detached",
                ),
                use_hint=dict(use="residential"),
            ),
            feature(
                "b-2",
                dict(family="shopfront", context="mixed", roof="flat", rule="shop-small", evidence="Derived"),
            ),
            feature(
                "b-3", dict(family="hall", context="mixed", roof="flat", rule="hall-kind", evidence="Derived")
            ),
            dict(id="b-4", properties=dict(building_type="church", height_m=20, footprint_area_m2=300)),
            dict(id="b-5", properties=dict(fabric=dict(family="brick", context="mixed", roof="gabled"))),
        ]
        path = Path(directory) / "scene.json"
        path.write_text(
            json.dumps(dict(version=1, buildings=dict(type="FeatureCollection", features=features)))
        )
        return path

    def run_review(self, path, *flags):
        output = io.StringIO()
        with redirect_stdout(output):
            code = fabric_review.command(
                SimpleNamespace(scene=str(path), strict="--strict" in flags, limit=50)
            )
        return code, output.getvalue()

    def test_counts_and_the_review_list(self):
        with tempfile.TemporaryDirectory() as directory:
            result = fabric_review.report(fabric_review.scene_features(self.scene(directory)))
        self.assertEqual(result["rules"], {"fallback-brick": 1, "hall-kind": 1, "shop-small": 1})
        self.assertEqual(result["evidence"], {"Derived": 2, "Synthetic": 1})
        self.assertEqual(result["families"], {"brick": 2, "hall": 1, "shopfront": 1})
        self.assertEqual(
            (result["buildings"], result["with_fabric"], result["without_fabric"], result["without_rule"]),
            (5, 4, 1, 1),
        )
        self.assertEqual(
            result["review"],
            [
                dict(
                    id="b-1",
                    kind="house",
                    use="residential",
                    height_m=7,
                    area_m2=90,
                    context="mixed",
                    form="detached",
                    rule="fallback-brick",
                )
            ],
        )

    def test_output_and_strict_exit_code(self):
        with tempfile.TemporaryDirectory() as directory:
            path = self.scene(directory)
            code, text = self.run_review(path)
            self.assertEqual(code, 0)
            self.assertIn("fallback-brick 1", text)
            self.assertIn("b-1, house, residential, 7, 90, mixed, detached", text)
            self.assertEqual(self.run_review(path, "--strict")[0], 1)
            scene = json.loads(path.read_text())
            del scene["buildings"]["features"][0]
            path.write_text(json.dumps(scene))
            self.assertEqual(self.run_review(path, "--strict")[0], 0)

    def test_an_atlas_is_read_through_its_detailed_districts(self):
        import gzip

        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            detail = json.dumps(json.loads(self.scene(directory).read_text())).encode()
            (folder / "north.json.gz").write_bytes(gzip.compress(detail))
            (folder / "scene.json").write_text(
                json.dumps(
                    dict(
                        version=3,
                        details=[dict(scene="north.json.gz", sha256=hashlib.sha256(detail).hexdigest())],
                    )
                )
            )
            self.assertEqual(self.run_review(folder / "scene.json", "--strict")[0], 1)

    def test_a_scene_without_buildings_is_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "scene.json"
            path.write_text(json.dumps(dict(version=3, tiles=[])))
            with self.assertRaisesRegex(ValueError, "district scene"):
                fabric_review.scene_features(path)

    def test_metrics_count_rules_and_evidence_beside_families(self):
        features = json.loads(
            json.dumps(
                [
                    dict(
                        properties=dict(
                            fabric=dict(family="brick", rule="fallback-brick", evidence="Synthetic")
                        )
                    ),
                    dict(properties=dict(fabric=dict(family="hall", rule="hall-kind", evidence="Derived"))),
                    dict(properties={}),
                ]
            )
        )
        self.assertEqual(
            fabric_metrics(features),
            dict(
                fabric_families=dict(brick=1, hall=1),
                fabric_rules={"fallback-brick": 1, "hall-kind": 1},
                fabric_evidence=dict(Derived=1, Synthetic=1),
            ),
        )


def town_osm():
    """A fictional town on the equator: every building shape the rules tell apart, in metres east and north."""
    nodes, ways, extra, counter = {}, [], [], itertools.count(1000)

    def node(x, y):
        key = (round(x, 3), round(y, 3))
        if key not in nodes:
            nodes[key] = next(counter)
        return nodes[key]

    def way(points, tags):
        ident = next(counter)
        refs = "".join(f'<nd ref="{node(*p)}"/>' for p in points + points[:1])
        body = "".join(f'<tag k="{k}" v="{v}"/>' for k, v in tags.items())
        ways.append(f'<way id="{ident}">{refs}{body}</way>')
        return ident

    def rect(x, y, w, d):
        return [(x, y), (x + w, y), (x + w, y + d), (x, y + d)]

    ids = {}
    ids["shop"] = way(rect(-150, -100, 10, 12), {"building": "retail", "height": "5"})
    ids["kiosk"] = way(rect(-130, -100, 4, 5), {"building": "yes", "shop": "kiosk"})
    ids["market"] = way(rect(-100, -100, 40, 45), {"building": "retail", "height": "7"})
    for n, year in enumerate(("1925-05-02", None, None)):
        tags = {"building": "terrace", "height": "7"} | ({"start_date": year} if year else {})
        ids[f"row{n}"] = way(rect(-150 + 6 * n, 0, 6, 10), tags)
    ids["tower"] = way(rect(100, 100, 20, 20), {"building": "apartments", "building:levels": "14"})
    ids["slab"] = way(rect(-100, 100, 60, 12), {"building": "apartments", "building:levels": "5"})
    outer, inner = way(rect(0, -150, 50, 50), {}), way(rect(15, -135, 20, 20), {})
    relation = (
        f'<relation id="900"><member type="way" ref="{outer}" role="outer"/>'
        f'<member type="way" ref="{inner}" role="inner"/><tag k="type" v="multipolygon"/>'
        '<tag k="building" v="apartments"/><tag k="building:levels" v="5"/></relation>'
    )
    ids["court"] = "relation/900"
    ids["cabin"] = way(
        rect(150, -100, 5, 6), {"building": "house", "building:material": "wood", "height": "4"}
    )
    ids["plain"] = way(rect(150, 0, 20, 20), {"building": "yes"})
    # Each way is wanted once as a building: the court's outline ways above carry no building tag.
    ids = {
        name: ident if isinstance(ident, str) else f"building-osm-way-{ident}" for name, ident in ids.items()
    }
    ids["court"] = "building-osm-relation-900"
    metre = 1 / 111320
    body = "".join(f'<node id="{i}" lon="{x * metre}" lat="{y * metre}"/>' for (x, y), i in nodes.items())
    xml = f'<?xml version="1.0"?><osm version="0.6">{body}{"".join(ways)}{relation}{"".join(extra)}</osm>'
    return xml, ids


class TownBuild(CityCommands):
    def project(self, profile=None):
        folder = self.root / "town"
        folder.mkdir()
        xml, self.ids = town_osm()
        (folder / "district.osm").write_text(xml)
        config = dict(
            id="lindenmere",
            title="Lindenmere",
            bbox=[-0.0025, -0.002, 0.0025, 0.002],
            osm_file="district.osm",
            source=dict(
                name="Fictional town extract",
                url="urn:tyaicoon:test:lindenmere",
                license="ODbL 1.0",
                date="2026-12-16",
                status="Observed",
            ),
        )
        if profile is not None:
            config["building_fabric_file"] = "fabric.json"
            (folder / "fabric.json").write_text(json.dumps(profile))
        (folder / "area.json").write_text(json.dumps(config))
        return folder / "area.json"

    def fabric_of(self):
        scene = json.loads((self.output / "lindenmere" / "scene.json").read_text())
        return scene, {f["id"]: f["properties"].get("fabric") for f in scene["buildings"]["features"]}

    def fabric(self, fabrics, name):
        return fabrics[self.ids[name]]

    def test_a_town_without_a_profile_uses_the_built_in_rules_and_forms(self):
        self.build(self.project())
        scene, fabrics = self.fabric_of()
        pick = lambda name: self.fabric(fabrics, name)  # noqa: E731
        self.assertEqual((pick("shop")["family"], pick("shop")["rule"]), ("shopfront", "shop-small"))
        self.assertEqual((pick("market")["family"], pick("market")["rule"]), ("hall", "hall-kind"))
        self.assertEqual((pick("kiosk")["family"], pick("kiosk")["rule"]), ("service", "service-small"))
        self.assertEqual((pick("cabin")["family"], pick("cabin")["evidence"]), ("timber", "Observed"))
        self.assertEqual(pick("plain")["review"], True)
        self.assertEqual(pick("row1")["form"], "row")
        self.assertEqual(pick("tower")["form"], "point")
        self.assertEqual(pick("slab")["form"], "slab")
        self.assertEqual(pick("court")["form"], "perimeter")
        self.assertEqual(pick("market")["form"], "big-box")
        metrics = scene["metrics"]["buildings"]
        self.assertEqual(sum(metrics["fabric_rules"].values()), len(scene["buildings"]["features"]))
        self.assertEqual(metrics["fabric_rules"]["shop-small"], 1)
        self.assertEqual(sum(metrics["fabric_evidence"].values()), len(scene["buildings"]["features"]))
        self.assertEqual(sum(metrics["fabric_families"].values()), len(scene["buildings"]["features"]))
        years = {f["properties"].get("year_built") for f in scene["buildings"]["features"]}
        self.assertEqual(years, {None, 1925})
        row0 = next(f for f in scene["buildings"]["features"] if f["id"] == self.ids["row0"])
        self.assertEqual(
            row0["properties"]["year_source"],
            "https://www.openstreetmap.org/"
            + self.ids["row0"].replace("building-osm-", "").replace("-", "/"),
        )

    def test_a_profile_adds_zones_eras_forms_and_variants_and_rebuilds_from_the_cache(self):
        profile = dict(
            eras=[dict(id="early", to=1939)],
            zones=[
                dict(
                    context="estate",
                    polygon=[[0.0008, 0.0008], [0.0012, 0.0008], [0.0012, 0.0012], [0.0008, 0.0012]],
                )
            ],
            variants={
                "early-row": dict(
                    family="plaster", label="Early row house", palette=["#d4c3a3", "#c9b79a"], roof="gabled"
                )
            },
            rules=[
                dict(
                    id="early-row",
                    when=dict(form=["row"], era=["early"]),
                    variant="early-row",
                    evidence="Estimated",
                ),
                dict(id="late-row", when=dict(form=["row"]), family="brick", evidence="Estimated"),
                dict(
                    id="plain-lot",
                    when=dict(kind=["yes"], form=["block"]),
                    family="plaster",
                    evidence="Estimated",
                ),
            ],
        )
        config = self.project(profile)
        self.build(config)
        scene, fabrics = self.fabric_of()
        # The year is on one terrace house only; era needs a year, so the other two fall to the later rule.
        early, other = self.fabric(fabrics, "row0"), self.fabric(fabrics, "row1")
        self.assertEqual(
            (early["rule"], early["variant"], early["label"]), ("early-row", "early-row", "Early row house")
        )
        self.assertIn(early["wall_color"], {"#d4c3a3", "#c9b79a"})
        self.assertEqual(other["rule"], "late-row")
        self.assertEqual(self.fabric(fabrics, "tower")["context"], "estate")
        self.assertEqual(self.fabric(fabrics, "tower")["rule"], "panel-tall")
        self.assertEqual(self.fabric(fabrics, "plain")["rule"], "plain-lot")
        self.assertEqual(self.fabric(fabrics, "shop")["rule"], "shop-small")
        first = (self.output / "lindenmere" / "scene.json").read_bytes()
        self.build(config)
        self.assertEqual((self.output / "lindenmere" / "scene.json").read_bytes(), first)
        self.assertEqual(json.loads((self.output / "lindenmere" / "stages.json").read_text())["runs"], 0)
        files = {
            name
            for deps in self.cache.rglob("architecture/*/*.deps.json")
            for name in json.loads(deps.read_text())["files"]
        }
        self.assertIn("root:harness/fabric_rules.json", files)
        self.assertIn("config:fabric.json", files)
        # Editing the rule file invalidates the architecture stage and nothing else needs to change.
        edited = json.loads((config.parent / "fabric.json").read_text())
        edited["rules"][2]["family"] = "hall"
        (config.parent / "fabric.json").write_text(json.dumps(edited))
        self.build(config)
        _, fabrics = self.fabric_of()
        self.assertEqual(self.fabric(fabrics, "plain")["family"], "hall")

    def test_a_broken_profile_stops_the_build_with_the_rule_id(self):
        config = self.project(dict(rules=[dict(id="bad-rule", family="castle", evidence="Derived")]))
        self.assertIn("bad-rule", self.build(config, success=False))

    def test_fabric_review_on_a_built_town(self):
        self.build(self.project())
        text = self.cli("fabric-review", self.output / "lindenmere" / "scene.json")
        self.assertIn("fallback-brick", text)
        self.assertIn("shop-small 1", text)
        self.cli("fabric-review", self.output / "lindenmere" / "scene.json", "--strict", success=False)

    def test_year_of_a_start_date(self):
        for value, expected in (
            ("1925", 1925),
            ("1925-05", 1925),
            ("1925-05-02", 1925),
            ("~1925", None),
            ("1925..1930", None),
            ("C19", None),
            ("0925", None),
            ("1925-13", None),
            ("", None),
            (None, None),
        ):
            self.assertEqual(
                mapped_year(dict(start_date=value) if value is not None else {}), expected, value
            )


class MassingLevel(unittest.TestCase):
    """The city massing level decides families through the same engine, from the city configuration."""

    def classify(self, profile=None, tags=None):
        from harness.city_massing import classify

        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            (folder / "massing.json").write_text(
                json.dumps(
                    dict(
                        roof_tone={},
                        facade_tone=dict(factor=1.0),
                        context=dict(
                            rules=[dict(building=["apartments"], context="estate", min_height_m=13)],
                            default="mixed",
                        ),
                    )
                )
            )
            config = dict(massing_file="massing.json")
            if profile is not None:
                (folder / "fabric.json").write_text(json.dumps(profile))
                config["building_fabric_file"] = "fabric.json"
            context = SimpleNamespace(config=config, reference=lambda name: folder / name)
            records = [
                dict(
                    id="shop", kind="retail", height=5, polygon=rectangle(0, 0, 10, 12), tags={}, detail=None
                ),
                dict(
                    id="hall",
                    kind="retail",
                    height=7,
                    polygon=rectangle(100, 0, 40, 45),
                    tags={},
                    detail=None,
                ),
                dict(
                    id="tower",
                    kind="apartments",
                    height=40,
                    polygon=rectangle(200, 0, 20, 20),
                    tags={},
                    detail=None,
                ),
                dict(
                    id="row0",
                    kind="house",
                    height=7,
                    polygon=rectangle(300, 0, 6, 10),
                    tags={"start_date": "1925"},
                    detail=None,
                ),
                dict(
                    id="row1", kind="house", height=7, polygon=rectangle(306, 0, 6, 10), tags={}, detail=None
                ),
                dict(
                    id="guess",
                    kind="retail",
                    height=9.6,
                    status="Synthetic",
                    polygon=rectangle(500, 0, 10, 12),
                    tags={},
                    detail=None,
                ),
                dict(
                    id="measured",
                    kind="retail",
                    height=9.6,
                    status="Observed",
                    polygon=rectangle(600, 0, 10, 12),
                    tags={},
                    detail=None,
                ),
                dict(
                    id="own",
                    kind="house",
                    height=7,
                    polygon=rectangle(400, 0, 6, 10),
                    tags={},
                    detail="north",
                    props=dict(height_m=7, fabric=dict(family="timber", context="mixed", roof="gabled")),
                ),
            ]
            for record in records:
                record["tags"] = dict(record["tags"], **(tags or {}).get(record["id"], {}))
            state = dict(_buildings=records)
            classify(context, state, None)
        return {record["id"]: out for record, out in zip(records, state["_classes"])}

    def test_a_city_without_a_profile_gets_the_built_in_rules_and_a_shopfront(self):
        found = self.classify()
        self.assertEqual(found["shop"]["family"], "shopfront")
        self.assertEqual(found["hall"]["family"], "hall")
        # the far city reads the status of a height too: an estimated 9.6 m does not make a small shop a hall
        self.assertEqual((found["guess"]["family"], found["measured"]["family"]), ("shopfront", "hall"))
        self.assertEqual((found["tower"]["family"], found["tower"]["context"]), ("panel", "estate"))
        self.assertEqual(found["row0"]["family"], "brick")
        self.assertEqual(found["own"]["family"], "timber")

    def test_city_rules_read_year_and_form_and_name_a_host_context(self):
        profile = dict(
            eras=[dict(id="early", to=1939)],
            variants={"early-row": dict(family="plaster", roof="hipped", palette=["#d4c3a3"])},
            rules=[
                dict(
                    id="early-row",
                    when=dict(form=["row"], era=["early"]),
                    variant="early-row",
                    evidence="Estimated",
                ),
                dict(
                    id="estate-tower",
                    when=dict(context=["estate"], form=["point"]),
                    family="office",
                    evidence="Estimated",
                ),
            ],
        )
        found = self.classify(profile)
        self.assertEqual((found["row0"]["family"], found["row0"]["roof"]), ("plaster", "hipped"))
        self.assertEqual(found["row1"]["family"], "brick")
        self.assertEqual(found["tower"]["family"], "office")
        self.assertEqual(found["shop"]["family"], "shopfront")

    def test_a_variant_colour_reaches_the_far_city_and_a_mapped_colour_still_wins(self):
        from harness.city_classify import far_tone, rgb

        profile = dict(
            eras=[dict(id="early", to=1939)],
            variants={
                "early-row": dict(family="plaster", palette=["#d4c3a3"]),
                "dark-tower": dict(family="office", palette=["#000000"]),
            },
            rules=[
                dict(
                    id="early-row",
                    when=dict(form=["row"], era=["early"]),
                    variant="early-row",
                    evidence="Estimated",
                ),
                dict(id="dark-tower", when=dict(form=["point"]), variant="dark-tower", evidence="Estimated"),
            ],
        )
        found = self.classify(profile)
        # A palette colour inside the far bounds is shown as chosen, and it is Derived, not Synthetic.
        self.assertEqual(
            (found["row0"]["wall_status"], found["row0"]["wall_rgb"]), ("Derived", rgb("#d4c3a3"))
        )
        self.assertEqual(found["row1"]["wall_status"], "Synthetic")
        # One outside the bounds is held to the far city's floor like a mapped colour (black reads dark grey).
        self.assertEqual(
            (found["tower"]["wall_status"], found["tower"]["wall_rgb"]), ("Derived", rgb("#333333"))
        )
        self.assertEqual(far_tone("#d4c3a3"), "#d4c3a3")
        self.assertEqual(far_tone("#D4C3A3"), "#d4c3a3")
        # A mapped colour on the building wins over the variant's palette.
        found = self.classify(profile, tags={"row0": {"building:colour": "#336699"}})
        self.assertEqual(
            (found["row0"]["wall_status"], found["row0"]["wall_rgb"]), ("Observed", rgb("#336699"))
        )
        # Without a profile no building has a variant colour.
        self.assertTrue(all(c["wall_status"] != "Derived" for c in self.classify().values()))


class RoofFinish(unittest.TestCase):
    """The far city ports building-fabric.js: a pitched shopfront roof is tiled like a plastered or brick one."""

    def test_a_pitched_shopfront_follows_the_tile_chance_of_plaster_and_brick(self):
        # Mirrored in game/tests/fabric-shopfront.test.js with the same ids and results.
        for identifier, finish in [("shop-1", "metal"), ("shop-2", "tile"), ("shop-6", "metal"), ("shop-8", "tile")]:
            seed = seed_for(identifier)
            for family in ("shopfront", "plaster", "brick"):
                self.assertEqual(roof_finish({}, family, "gabled", seed), finish, (identifier, family))
            self.assertEqual(roof_finish({}, "shopfront", "hipped", seed), finish)

    def test_flat_mapped_and_other_families_are_unchanged(self):
        seed = seed_for("shop-2")
        self.assertEqual(roof_finish({}, "shopfront", "flat", seed), "felt")
        self.assertEqual(roof_finish({"finish": {"roof_material": "metal"}}, "shopfront", "gabled", seed), "metal")
        self.assertEqual(roof_finish({"finish": {"roof_material": "roof_tiles"}}, "shopfront", "gabled", seed_for("shop-1")), "tile")
        self.assertEqual(roof_finish({"roof_plan": {"finish": "metal"}}, "shopfront", "gabled", seed), "metal")
        for family in ("timber", "panel", "office", "hall", "service"):
            self.assertEqual(roof_finish({}, family, "gabled", seed), "metal", family)
        self.assertEqual(roof_finish({}, "academic-court", "gabled", seed_for("shop-1")), "tile")


if __name__ == "__main__":
    unittest.main()
