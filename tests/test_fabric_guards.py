# SPDX-License-Identifier: GPL-3.0-or-later
"""Guards for reviewed buildings: reviewed contexts, the change table, reference places and the sample sheet.

The fixtures are fictional: a town called Lindenmere and a port with a joined atlas."""

import io
import itertools
import json
import random
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace

from shapely.geometry import Point
from test_building_fabric import CONTEXTS, KINDS, TownBuild

from harness import fabric_changes, fabric_reference, fabric_review
from harness.building_fabric import Profile, fabric_decision

REVIEWED = dict(
    zones=[dict(context="frontage", bbox=[-0.0014, -0.001, -0.0011, -0.0007], note="Checked on foot")],
    reviewed=dict(contexts=["frontage"], note="The frontage street was reviewed by hand"),
    rules=[
        dict(
            id="frontage-plaster",
            when=dict(context=["frontage"]),
            family="plaster",
            evidence="Estimated",
            after="context-plaster",
        )
    ],
)


def props(kind="house", height=8.0, area=120.0, **extra):
    return dict(building_type=kind, height_m=height, footprint_area_m2=area, **extra)


class ReviewedContexts(unittest.TestCase):
    """A reviewed context is closed: only a rule that names it, or one the profile lists, may decide there."""

    def decide(self, document, context, **extra):
        profile = Profile(document)
        return profile, profile.decide(None, context, props(**extra), identifier="b-1")

    def test_a_rule_that_does_not_name_the_context_is_skipped_and_the_zones_own_rule_decides(self):
        # A built-in rule (a mapped brick wall) would decide a house here; the rule placed after the built-in ones
        # would not be reached outside the reviewed context.
        finish = dict(finish=dict(wall_material="brick"))
        profile, fabric = self.decide(REVIEWED, "frontage", **finish)
        self.assertEqual((fabric["family"], fabric["rule"], fabric["context"]), ("plaster", "frontage-plaster", "frontage"))
        self.assertEqual(profile.skipped, {"wall-brick": 1})
        # The same building outside the zone is still decided by the built-in rule.
        other, fabric = self.decide(REVIEWED, "mixed", **finish)
        self.assertEqual((fabric["family"], fabric["rule"]), ("brick", "wall-brick"))
        self.assertEqual(other.skipped, {})

    def test_a_rule_the_profile_lists_may_decide_in_a_reviewed_context(self):
        document = dict(REVIEWED, reviewed=dict(contexts=["frontage"], allow=["wall-brick"]))
        profile, fabric = self.decide(document, "frontage", finish=dict(wall_material="brick"))
        self.assertEqual((fabric["family"], fabric["rule"], fabric["evidence"]), ("brick", "wall-brick", "Observed"))
        self.assertEqual(profile.skipped, {})
        # What is not listed is still refused: a retail type does not decide there.
        profile, fabric = self.decide(document, "frontage", kind="retail", height=5, area=100)
        self.assertEqual(fabric["rule"], "frontage-plaster")
        self.assertEqual(profile.skipped, {"hall-kind": 1, "shop-small": 1})

    def test_a_built_in_rule_that_names_the_context_still_decides(self):
        document = dict(REVIEWED, reviewed=dict(contexts=["office"]), zones=[], rules=[])
        profile = Profile(document)
        fabric = profile.decide(None, "office", props("office", 10, 200))
        self.assertEqual(fabric["rule"], "office-quarter")
        self.assertEqual(profile.skipped, {})

    def test_a_reviewed_context_without_a_rule_of_its_own_fails_with_a_message(self):
        profile = Profile(dict(REVIEWED, rules=[]))
        with self.assertRaisesRegex(ValueError, r"no rule may decide in the reviewed context 'frontage' for b-1"):
            profile.decide(None, "frontage", props(), identifier="b-1")
        self.assertEqual(profile.skipped, {"fallback-brick": 1})

    def test_without_a_reviewed_block_every_decision_is_the_same(self):
        plain = Profile(dict(zones=REVIEWED["zones"], rules=REVIEWED["rules"]))
        guarded = Profile(REVIEWED)
        for context, kind, height, area in itertools.product(
            [c for c in CONTEXTS if c != "frontage"], KINDS, (3, 14, 40), (10, 120, 1200)
        ):
            subject = props(kind, height, area)
            self.assertEqual(
                plain.decide(None, context, subject, identifier="b"),
                guarded.decide(None, context, subject, identifier="b"),
            )
        self.assertEqual(guarded.skipped, {})
        self.assertEqual(plain.reviewed_contexts, frozenset())
        # The facade is the same as the one a profile with no profile at all gives.
        self.assertEqual(fabric_decision("mixed", props()), Profile(REVIEWED).decide(None, "mixed", props()))

    def test_the_block_is_validated(self):
        for block, message in (
            ("frontage", "reviewed: expected an object"),
            (dict(contexts=["frontage"], zones=[]), "reviewed: expected an object.*not 'zones'"),
            (dict(), "contexts must list at least one context"),
            (dict(contexts="frontage"), "contexts must be a list of names"),
            (dict(contexts=["nowhere"]), "context 'nowhere' is never assigned by a zone or a default"),
            (dict(contexts=["frontage"], allow=["no-such-rule"]), "reviewed.allow names 'no-such-rule'"),
            (dict(contexts=["frontage"], note=3), "note must be text"),
        ):
            with self.assertRaisesRegex(ValueError, message):
                Profile(dict(REVIEWED, reviewed=block))
        # A rule that names a context nobody assigns is still refused, as before.
        with self.assertRaisesRegex(ValueError, "never assigned"):
            Profile(dict(rules=[dict(id="x", when=dict(context=["nowhere"]), family="brick", evidence="Estimated")]))
        # A built-in rule can be listed, a rule that is disabled cannot.
        Profile(dict(REVIEWED, reviewed=dict(contexts=["frontage"], allow=["wall-brick", "frontage-plaster"])))
        with self.assertRaisesRegex(ValueError, "reviewed.allow names 'shop-small'"):
            Profile(dict(REVIEWED, disable_rules=["shop-small"], reviewed=dict(contexts=["frontage"], allow=["shop-small"])))


class ReviewedTown(TownBuild):
    """A district build with a reviewed frontage: the count of refused decisions is in the metrics."""

    def test_the_build_counts_the_refused_decisions_and_a_plain_build_has_no_such_metric(self):
        config = self.project(REVIEWED)
        self.build(config)
        scene, fabrics = self.fabric_of()
        shop, kiosk = self.fabric(fabrics, "shop"), self.fabric(fabrics, "kiosk")
        self.assertEqual((shop["family"], shop["rule"], shop["context"]), ("plaster", "frontage-plaster", "frontage"))
        self.assertEqual((kiosk["family"], kiosk["rule"]), ("plaster", "frontage-plaster"))
        self.assertEqual(
            scene["metrics"]["buildings"]["fabric_reviewed_skipped"],
            {"hall-kind": 1, "service-small": 1, "shop-small": 1, "shop-small-unmeasured": 1},
        )
        # The market stands outside the zone and keeps its built-in rule.
        self.assertEqual(self.fabric(fabrics, "market")["rule"], "hall-kind")
        # Without the reviewed block the shop is a shop again, and no metric appears.
        plain = dict(REVIEWED)
        del plain["reviewed"]
        (config.parent / "fabric.json").write_text(json.dumps(plain))
        self.build(config)
        scene, fabrics = self.fabric_of()
        self.assertEqual(self.fabric(fabrics, "shop")["rule"], "shop-small")
        self.assertNotIn("fabric_reviewed_skipped", scene["metrics"]["buildings"])
        self.assertNotIn("reviewed", json.dumps(scene["metrics"]))

    def test_a_reference_file_in_the_configuration_gates_the_build(self):
        config = self.project(REVIEWED)
        folder = config.parent
        area = json.loads(config.read_text())
        area["fabric_reference_file"] = "reference.json"
        config.write_text(json.dumps(area))
        shop = self.ids["shop"]
        (folder / "reference.json").write_text(
            json.dumps(dict(version=1, buildings=[dict(id=shop, family="plaster"), dict(id="gone", family="brick")]))
        )
        self.build(config)
        scene, _ = self.fabric_of()
        self.assertEqual(
            scene["metrics"]["buildings"]["fabric_reference"],
            dict(mismatches=0, unmatched=[], not_rule_decided={}, partial=True),
        )
        (folder / "reference.json").write_text(json.dumps(dict(version=1, buildings=[dict(id=shop, family="shopfront")])))
        error = self.build(config, success=False)
        self.assertIn("differs from the reference places", error)
        self.assertIn(f"building, {shop}, shopfront, plaster, frontage-plaster", error)

    def test_fabric_review_reads_the_reference_from_the_area_configuration(self):
        config = self.project(REVIEWED)
        area = json.loads(config.read_text())
        area["fabric_reference_file"] = "reference.json"
        config.write_text(json.dumps(area))
        shop = self.ids["shop"]
        (config.parent / "reference.json").write_text(json.dumps(dict(version=1, buildings=[dict(id=shop, family="plaster")])))
        self.build(config)
        scene = self.output / "lindenmere" / "scene.json"
        text = self.cli("fabric-review", scene, "--area", config)
        self.assertIn("Reviewed contexts refused", text)
        self.assertIn("hall-kind 1, service-small 1, shop-small 1, shop-small-unmeasured 1", text)
        self.assertIn("Reference: every listed building and street matches", text)
        (config.parent / "reference.json").write_text(json.dumps(dict(version=1, buildings=[dict(id=shop, family="hall")])))
        self.cli("fabric-review", scene, "--area", config, success=False)
        self.cli("fabric-review", scene, "--reference", config.parent / "reference.json", "--area", config, success=False)


def scene_file(directory, features, architecture=()):
    path = Path(directory) / "scene.json"
    scene = dict(version=1, buildings=dict(type="FeatureCollection", features=features))
    if architecture:
        scene["architecture"] = [dict(target=ident) for ident in architecture]
    path.write_text(json.dumps(scene))
    return path


def building(ident, family, rule="wall-brick", street=None, context="mixed", **fabric):
    activity = dict(addresses=[dict(label=f"{street} 3")]) if street else {}
    return dict(
        id=ident,
        properties=dict(
            building_type="house", activity=activity, fabric=dict(family=family, rule=rule, context=context, **fabric)
        ),
    )


class ReferencePlaces(unittest.TestCase):
    def check(self, document, features, streets=None):
        reference = fabric_reference.load(document)
        check = fabric_reference.Check(reference, streets)
        for feature in features:
            check.see(feature["id"], feature["properties"])
        return check.result()

    def test_a_street_of_the_expected_families_matches_whatever_the_case_and_the_house_number(self):
        features = [
            building("b-1", "plaster", street="Linden Row"),
            building("b-2", "rendered", street="LINDEN  row"),
            building("b-3", "brick", street="Mill Lane"),
        ]
        document = dict(version=1, streets=[dict(street="linden row", family=["plaster", "rendered"], min=2)])
        self.assertEqual(self.check(document, features), ([], []))

    def test_a_mismatch_names_the_building_the_expected_and_actual_family_and_the_rule(self):
        features = [building("b-1", "plaster", street="Linden Row"), building("b-2", "brick", "fallback-brick", "Linden Row")]
        mismatches, unmatched = self.check(dict(version=1, streets=[dict(street="Linden Row", family="plaster")]), features)
        self.assertEqual(
            mismatches,
            [dict(id="b-2", place="street Linden Row", expected=["plaster"], actual="brick", rule="fallback-brick")],
        )
        self.assertEqual(unmatched, [])
        text = fabric_reference.render(mismatches, unmatched)
        self.assertIn("street Linden Row, b-2, plaster, brick, fallback-brick", text)

    def test_a_building_by_id_and_the_streets_of_a_facts_bundle(self):
        features = [building("building-1", "brick"), building("building-2", "hall")]
        document = dict(
            version=1, buildings=[dict(id="building-1", family="plaster")], streets=[dict(street="Mill Lane", family="brick")]
        )
        mismatches, unmatched = self.check(document, features, streets={"building-2": "Mill Lane"})
        self.assertEqual([(m["id"], m["actual"]) for m in mismatches], [("building-1", "brick"), ("building-2", "hall")])
        self.assertEqual(unmatched, [])

    def test_an_entry_that_matches_no_building_is_reported_and_min_counts_the_street(self):
        features = [building("b-1", "plaster", street="Linden Row")]
        document = dict(
            version=1,
            buildings=[dict(id="elsewhere", family="plaster")],
            streets=[dict(street="Linden Row", family="plaster", min=3), dict(street="Nowhere Road", family="brick")],
        )
        mismatches, unmatched = self.check(document, features)
        self.assertEqual(
            unmatched, ["building elsewhere matches no building", "street Nowhere Road matches no rule-decided building"]
        )
        self.assertEqual(
            mismatches,
            [dict(id="-", place="street Linden Row", expected="at least 3 buildings", actual="1 found", rule=None)],
        )
        self.assertIn("Warning: reference street Nowhere Road matches no rule-decided building", fabric_reference.render(mismatches, unmatched))
        self.assertIn("Error: reference", fabric_reference.render(mismatches, unmatched, strict=True))
        self.assertFalse(fabric_reference.failed([], unmatched, strict=False))
        self.assertTrue(fabric_reference.failed([], unmatched, strict=True))

    def test_a_building_entry_without_a_fabric_record_is_reported_as_unchecked_not_as_a_mismatch(self):
        features = [dict(id="b-1", properties=dict(building_type="church"))]
        mismatches, unmatched = self.check(dict(version=1, buildings=[dict(id="b-1", family="plaster")]), features)
        self.assertEqual(mismatches, [])
        self.assertEqual(unmatched, ["building b-1 has no fabric record (an own model, say), so its family is not checked"])
        self.assertTrue(fabric_reference.failed([], unmatched, strict=True))
        self.assertFalse(fabric_reference.failed([], unmatched, strict=False))
        # A building with an education record is compared with it, whatever decided it.
        school = building("b-2", "school", "education")
        self.assertEqual(self.check(dict(version=1, buildings=[dict(id="b-2", family="school")]), [school]), ([], []))
        mismatches, _ = self.check(dict(version=1, buildings=[dict(id="b-2", family="plaster")]), [school])
        self.assertEqual([(m["actual"], m["rule"]) for m in mismatches], [("school", "education")])

    def test_a_street_counts_only_the_buildings_the_rules_decided(self):
        pinned = building("b-roof", "hall", street="Linden Row")
        pinned["properties"]["roof_plan"] = dict(runs=[])
        features = [
            building("b-1", "plaster", street="Linden Row"),
            building("b-school", "school", "education", "Linden Row"),
            building("b-college", "university", "wall-brick", "Linden Row"),
            building("b-model", "hall", street="Linden Row"),
            dict(id="b-none", properties=dict(building_type="church", activity=dict(addresses=[dict(label="Linden Row 9")]))),
            pinned,
        ]
        reference = fabric_reference.load(dict(version=1, streets=[dict(street="Linden Row", family="plaster", min=1)]))
        check = fabric_reference.Check(reference)
        for feature in features:
            check.see(feature["id"], feature["properties"], model=feature["id"] == "b-model")
        mismatches, unmatched = check.result()
        self.assertEqual((mismatches, unmatched), ([], []))
        self.assertEqual(check.not_rule_decided(), {"Linden Row": 5})
        text = fabric_reference.render(mismatches, unmatched, skipped=check.not_rule_decided())
        self.assertIn("Not rule-decided, so not checked: Linden Row 5", text)
        # Nothing else on the street: it matched no rule-decided building.
        only = fabric_reference.Check(reference)
        only.see("b-model", features[3]["properties"], model=True)
        self.assertEqual(only.result()[1], ["street Linden Row matches no rule-decided building"])

    def test_every_family_a_scene_may_carry_can_be_listed(self):
        from harness.city_classify import WALL_PALETTES

        self.assertEqual(fabric_reference.FAMILIES, tuple(WALL_PALETTES))
        for family in ("school", "kindergarten", "university", "academic-court", "rendered", "canopy"):
            fabric_reference.load(dict(version=1, buildings=[dict(id="b", family=family)]))

    def test_a_street_entry_can_name_a_context_and_a_building_is_counted_once(self):
        old = building("b-old", "plaster", street="Linden Row", context="old-town")
        new = building("b-new", "brick", street="Linden Row", context="estate")
        features = [old, new]
        document = dict(
            version=1,
            streets=[
                dict(street="Linden Row", context="old-town", family="plaster"),
                dict(street="Linden Row", context=["estate", "market"], family="brick", min=1),
            ],
        )
        self.assertEqual(self.check(document, features), ([], []))
        # The same entries without a context would see both buildings and disagree on one of them.
        mismatches, _ = self.check(dict(version=1, streets=[dict(street="Linden Row", family="plaster")]), features)
        self.assertEqual([m["id"] for m in mismatches], ["b-new"])
        # A building that arrives twice (in two detail scenes) counts once towards `min`.
        document = dict(version=1, streets=[dict(street="Linden Row", family="plaster", min=2)])
        mismatches, _ = self.check(document, [old, old])
        self.assertEqual([(m["expected"], m["actual"]) for m in mismatches], [("at least 2 buildings", "1 found")])
        with self.assertRaisesRegex(ValueError, "listed twice for these contexts"):
            fabric_reference.load(dict(version=1, streets=[dict(street="A", context="x", family="brick")] * 2))

    def test_the_file_is_validated(self):
        for document, message in (
            ([], "expected an object with version 1"),
            (dict(version=1), "list at least one building or street"),
            (dict(version=1, extra=1), "unknown key 'extra'"),
            (dict(version=1, buildings=[dict(id="b", family="castle")]), "unknown family 'castle'"),
            (dict(version=1, buildings=[dict(id="b")]), "family must be a name"),
            (dict(version=1, buildings=[dict(id="b", family="brick"), dict(id="b", family="brick")]), "listed twice"),
            (dict(version=1, streets=[dict(street="A", family="brick", min=0)]), "min must be a whole number"),
            (dict(version=1, streets=[dict(street="A", family="brick", size=1)]), "expected an object with"),
            (dict(version=1, streets=[dict(street="A", family="brick"), dict(street=" a ", family="brick")]), "listed twice"),
        ):
            with self.assertRaisesRegex(ValueError, message):
                fabric_reference.load(document)

    def test_the_street_of_an_address_label_drops_the_house_number(self):
        self.assertEqual(fabric_reference.street_of_label("Linden Row 12A"), "Linden Row")
        self.assertEqual(fabric_reference.street_of_label("Linden Row"), "Linden Row")
        self.assertEqual(fabric_reference.street_of_label("Alder"), "Alder")

    def run_review(self, scene, **flags):
        output = io.StringIO()
        args = SimpleNamespace(scene=str(scene), strict=False, limit=50, **flags)
        with redirect_stdout(output):
            code = fabric_review.command(args)
        return code, output.getvalue()

    def test_fabric_review_fails_on_a_mismatch_and_only_in_strict_mode_on_an_unmatched_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            scene = scene_file(folder, [building("b-1", "plaster", street="Linden Row")])
            reference = folder / "reference.json"
            reference.write_text(json.dumps(dict(version=1, streets=[dict(street="Linden Row", family="plaster")])))
            code, text = self.run_review(scene, reference=str(reference))
            self.assertEqual(code, 0, text)
            self.assertIn("every listed building and street matches", text)
            reference.write_text(json.dumps(dict(version=1, streets=[dict(street="Linden Row", family="brick")])))
            code, text = self.run_review(scene, reference=str(reference))
            self.assertEqual(code, 1)
            self.assertIn("street Linden Row, b-1, brick, plaster, wall-brick", text)
            reference.write_text(json.dumps(dict(version=1, streets=[dict(street="Mill Lane", family="brick")])))
            self.assertEqual(self.run_review(scene, reference=str(reference))[0], 0)
            code, text = self.run_review(scene, reference=str(reference), strict_reference=True, whole=True)
            self.assertEqual(code, 1)
            self.assertIn("Error: reference street Mill Lane matches no rule-decided building", text)
            # Without the option the command is what it was.
            code, text = self.run_review(scene)
            self.assertEqual(code, 0)
            self.assertNotIn("Reference", text)

    def test_fabric_review_skips_the_buildings_with_an_own_model_in_the_street_check(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            features = [building("b-1", "plaster", street="Linden Row"), building("b-model", "hall", street="Linden Row")]
            scene = scene_file(folder, features, architecture=["b-model"])
            reference = folder / "reference.json"
            reference.write_text(json.dumps(dict(version=1, streets=[dict(street="Linden Row", family="plaster")])))
            code, text = self.run_review(scene, reference=str(reference))
            self.assertEqual(code, 0, text)
            self.assertIn("Not rule-decided, so not checked: Linden Row 1", text)

    def test_fabric_review_takes_the_streets_from_a_facts_bundle(self):
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            scene = scene_file(folder, [building("building-1", "plaster")])
            (folder / "facts-0-0.json").write_text(
                json.dumps(dict(things={"building-1": dict(street=dict(value=dict(name="Linden Row", key="k")))}))
            )
            reference = folder / "reference.json"
            reference.write_text(json.dumps(dict(version=1, streets=[dict(street="Linden Row", family="brick")])))
            code, text = self.run_review(scene, reference=str(reference), facts=str(folder))
            self.assertEqual(code, 1)
            self.assertIn("building-1, brick, plaster", text)
            with self.assertRaisesRegex(ValueError, "not both"):
                self.run_review(scene, reference=str(reference), area="x")


def members(count, prefix="b"):
    return [
        dict(id=f"{prefix}-{n:03d}", district="block", address=f"Linden Row {n}", lon=5.0 + n / 10000, lat=53.0)
        for n in range(count)
    ]


class Moves(unittest.TestCase):
    """The change table, the allowed transitions and the sample sheet, without an atlas."""

    def table(self, groups):
        changes = fabric_changes.Changes()
        for (context, before, after, rule), people in groups.items():
            for person in people:
                feature = dict(id=person["id"], properties=dict(activity=dict(addresses=[dict(label=person["address"])])))
                changes.record(
                    feature,
                    Point(person["lon"], person["lat"]),
                    dict(family=before, context="mixed"),
                    dict(family=after, context=context, rule=rule),
                    person["district"],
                )
        return changes

    def test_rows_group_by_context_old_and_new_family_and_rule(self):
        changes = self.table(
            {
                ("old", "hall", "shopfront", "shop-small"): members(3),
                ("old", "hall", "plaster", "old-quarter"): members(2, "c"),
            }
        )
        changes.record(dict(id="z", properties={}), Point(0, 0), dict(family="brick", context="mixed"), dict(family="brick", context="mixed"))
        rows = changes.rows()
        self.assertEqual([(r["from"], r["to"], r["rule"], r["count"]) for r in rows], [("hall", "plaster", "old-quarter", 2), ("hall", "shopfront", "shop-small", 3)])
        self.assertEqual(changes.other, 1)
        self.assertTrue(all(r["from_context"] == "mixed" and r["context"] == "old" for r in rows))

    def test_without_declared_transitions_nothing_fails(self):
        rows = self.table({("old", "hall", "shopfront", "shop-small"): members(3)}).rows()
        self.assertEqual(fabric_changes.judge(rows, fabric_changes.load_transitions(None)), (rows, []))

    def test_an_unlisted_transition_fails_and_a_listed_one_passes(self):
        rows = self.table({("old", "hall", "shopfront", "shop-small"): members(3)}).rows()
        for entries in ([], [dict(to="plaster")], [dict(rule="other")]):
            _, failures = fabric_changes.judge(rows, fabric_changes.load_transitions(entries))
            self.assertEqual([(f["count"], f["reason"]) for f in failures], [(3, "not allowed")], entries)
        for entry in (
            dict(to="shopfront"),
            dict(context="old", **{"from": "hall"}, to=["shopfront", "plaster"], rule="shop-small"),
            dict(from_context="mixed", rule=["shop-small", "x"]),
        ):
            rows, failures = fabric_changes.judge(rows, fabric_changes.load_transitions([entry]))
            self.assertEqual(failures, [], entry)
            self.assertEqual(rows[0]["entry"], 0)

    def test_max_limits_the_buildings_an_entry_allows(self):
        rows = self.table({("old", "hall", "shopfront", "shop-small"): members(3)}).rows()
        allowed = fabric_changes.load_transitions([dict(to="shopfront", max=2)])
        _, failures = fabric_changes.judge(rows, allowed)
        self.assertEqual([f["reason"] for f in failures], ["over its max of 2 (entry 0)"])
        _, failures = fabric_changes.judge(rows, fabric_changes.load_transitions([dict(to="shopfront", max=3)]))
        self.assertEqual(failures, [])
        # A row that does not fit the first entry may use the next one.
        _, failures = fabric_changes.judge(
            rows, fabric_changes.load_transitions([dict(to="shopfront", max=2), dict(rule="shop-small")])
        )
        self.assertEqual(failures, [])

    def test_a_transition_inside_a_reviewed_context_needs_an_entry_that_names_the_context(self):
        changes = self.table({("old", "hall", "shopfront", "shop-small"): members(3)})
        changes.reviewed = frozenset(["old"])
        rows = changes.rows()
        self.assertTrue(rows[0]["reviewed"])
        _, failures = fabric_changes.judge(rows, fabric_changes.load_transitions([dict(to="shopfront")]))
        self.assertEqual([f["reason"] for f in failures], ["inside a reviewed context and no entry names it"])
        _, failures = fabric_changes.judge(rows, fabric_changes.load_transitions([dict(to="shopfront", context="old")]))
        self.assertEqual(failures, [])
        # Leaving a reviewed context counts as well.
        changes = self.table({("new", "hall", "plaster", "x"): members(1)})
        changes.reviewed = frozenset(["mixed"])
        _, failures = fabric_changes.judge(changes.rows(), fabric_changes.load_transitions([dict(to="plaster")]))
        self.assertEqual(len(failures), 1)

    def test_the_settings_are_validated(self):
        for entries, message in (
            ({}, "must be a list"),
            ([dict(to="castle")], "unknown family 'castle'"),
            ([dict(max=-1)], "max must be a whole number"),
            ([dict(speed=1)], "expected an object with"),
            ([dict(rule=[])], "rule must be a name or a non-empty list"),
        ):
            with self.assertRaisesRegex(ValueError, message):
                fabric_changes.load_transitions(entries)
        for block, message in (
            (dict(min=0), "min must be a whole number"),
            (dict(seed=1.5), "seed must be"),
            (dict(colour=1), "expected an object with"),
            (dict(camera=dict(zoom=1)), "camera takes"),
            (dict(camera=dict(tilt_deg=95)), "tilt from 0 to 89"),
        ):
            with self.assertRaisesRegex(ValueError, message):
                fabric_changes.load_samples(block)
        self.assertEqual(fabric_changes.load_samples(None)["min"], 25)
        self.assertEqual(fabric_changes.load_samples(None)["size"], 20)

    def test_the_sample_is_seeded_sized_and_the_same_for_the_same_input(self):
        groups = {("old", "hall", "shopfront", "shop-small"): members(60), ("old", "hall", "plaster", "small"): members(24, "c")}
        changes = self.table(groups)
        settings = fabric_changes.load_samples(None)
        sheet = fabric_changes.samples(changes, settings)
        # Only the transition of at least 25 buildings is sampled, with 20 of them.
        self.assertEqual([(e["to"], e["count"], len(e["buildings"])) for e in sheet["transitions"]], [("shopfront", 60, 20)])
        chosen = [b["id"] for b in sheet["transitions"][0]["buildings"]]
        self.assertEqual(chosen, sorted(chosen))
        self.assertEqual(len(set(chosen)), 20)
        # The order the buildings arrive in does not matter, and neither does a second run.
        shuffled = {key: random.Random(1).sample(people, len(people)) for key, people in groups.items()}
        self.assertEqual(fabric_changes.samples(self.table(shuffled), settings), sheet)
        self.assertEqual(fabric_changes.samples(changes, settings), sheet)
        # Another seed gives another sample, a lower threshold takes in the smaller transition.
        other = fabric_changes.samples(changes, fabric_changes.load_samples(dict(seed="again")))
        self.assertNotEqual([b["id"] for b in other["transitions"][0]["buildings"]], chosen)
        self.assertEqual(len(fabric_changes.samples(changes, fabric_changes.load_samples(dict(min=24, size=5)))["transitions"]), 2)

    def test_each_sample_has_the_id_address_coordinates_and_a_game_camera_link(self):
        changes = self.table({("old", "hall", "shopfront", "shop-small"): members(30)})
        sheet = fabric_changes.samples(
            changes,
            fabric_changes.load_samples(dict(size=1, base_url="https://example.org/town/", camera=dict(distance_m=120.4, heading_deg=-10))),
        )
        entry = sheet["transitions"][0]["buildings"][0]
        self.assertEqual(set(entry), {"id", "district", "address", "lon", "lat", "cam", "link"})
        lon, lat = entry["lon"], entry["lat"]
        self.assertEqual(entry["cam"], f"{lon:.5f},{lat:.5f},120,350,55")
        self.assertEqual(entry["link"], f"https://example.org/town/?cam={entry['cam']}")
        self.assertEqual(entry["address"], f"Linden Row {int(round((lon - 5.0) * 10000))}")
        plain = fabric_changes.samples(changes, fabric_changes.load_samples(dict(size=1)))
        self.assertTrue(plain["transitions"][0]["buildings"][0]["link"].startswith("?cam="))
        text = fabric_changes.samples_markdown(sheet)
        self.assertIn("## hall to shopfront, rule shop-small, context mixed to old", text)
        self.assertIn(f"[{entry['cam']}](https://example.org/town/?cam={entry['cam']})", text)
        self.assertIn("No transition reached 99", fabric_changes.samples_markdown(fabric_changes.samples(changes, fabric_changes.load_samples(dict(min=99)))))


if __name__ == "__main__":
    unittest.main()
