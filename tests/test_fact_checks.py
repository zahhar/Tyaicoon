# SPDX-License-Identifier: GPL-3.0-or-later
"""Records of a building facts file are checked against the footprint, and the exterior decides before the structure.

The fixtures are fictional: a town called Lindenmere and a small joined atlas of a port. Each problem a first real city
showed is reproduced and prevented here: a record for a yard building laid over a whole street block, a record of a
one-storey wooden house on a five-storey block (and one with 14 storeys for a low house), and a structural wall read as
the exterior beside a recorded finish."""

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace

from shapely.geometry import box, mapping
from test_building_fabric import props, town_osm
from test_cli import CityCommands

from harness import fabric_reference, fabric_review
from harness.building_fabric import fabric_metrics, load_profile
from harness.building_facts import CHECK_DEFAULTS, Facts, resolve, scene_storeys

SOURCES = {
    "survey": {"name": "Lindenmere survey", "url": "https://example.org/survey", "licence": "CC0", "retrieved": "2026-12-01"},
    "register": {"name": "Lindenmere register", "url": "https://example.org/register", "check": False},
}


def lot(ident, corners, kind="apartments", height=15, area=1200, **extra):
    """A footprint in degrees with the properties the build gives it. The corners are (west, south, east, north)."""
    extra.setdefault("use", "residential")
    return dict(id=ident, geometry=mapping(box(*corners)), properties=props(kind, height, area, **extra))


def record(**fields):
    return dict(source="survey", **fields)


def facts_of(*records, sources=SOURCES, **document):
    return Facts(dict(version=1, sources=sources, records=list(records), **document), "test facts")


def block(**extra):
    """A large street block of 1,200 m2 and five mapped storeys."""
    return lot("block", (0, 0, 1, 1), floors=5, **extra)


def decide(found, feature, **kwargs):
    profile = load_profile(kwargs.pop("document", None))
    return profile.decide(None, "mixed", feature["properties"], None, feature["id"], found.get(feature["id"]))


class RecordFields(unittest.TestCase):
    def broken(self, message, *records, **document):
        with self.assertRaisesRegex(ValueError, message):
            facts_of(*records, **document)

    def test_a_record_may_carry_a_footprint_and_a_floor_area(self):
        entry = facts_of(
            record(id="a", wall="brick", floors=5, footprint_m2=240.5, floor_area_m2=1200, status=dict(footprint_m2="Estimated"))
        ).records[0]
        self.assertEqual(entry["sizes"]["footprint_m2"], dict(value=240.5, status="Estimated"))
        self.assertEqual(entry["sizes"]["floor_area_m2"], dict(value=1200, status="Observed"))
        # The sizes are not facts: they never reach the rules or `fabric.facts`.
        self.assertEqual(sorted(entry["facts"]), ["floors", "wall"])

    def test_sizes_are_validated_like_the_other_fields(self):
        self.broken(r"records\[0\]: footprint_m2 must be a number of square metres", record(id="a", wall="brick", footprint_m2="60"))
        self.broken(r"records\[0\]: footprint_m2 must be a number", record(id="a", wall="brick", footprint_m2=0))
        self.broken(r"records\[0\]: floor_area_m2 must be a number", record(id="a", wall="brick", floor_area_m2=True))
        self.broken(r"records\[0\]: floor_area_m2 must be a number", record(id="a", wall="brick", floor_area_m2=float("inf")))
        self.broken(r"records\[0\]: no fact", record(id="a", footprint_m2=60))
        self.broken(r"records\[0\]: unknown status 'Guess'", record(id="a", wall="brick", status=dict(footprint_m2="Guess")))
        self.broken(r"status must be an object keyed by fact names", record(id="a", wall="brick", status=dict(roof="Observed")))

    def test_the_checks_block_and_the_source_opt_out_are_validated(self):
        self.broken("checks: expected an object", record(id="a", wall="brick"), checks=[])
        self.broken("checks: expected an object", record(id="a", wall="brick"), checks=dict(speed=1))
        self.broken("area_ratio must be", record(id="a", wall="brick"), checks=dict(area_ratio=[2, 3]))
        self.broken("area_ratio must be", record(id="a", wall="brick"), checks=dict(area_ratio=[0.5]))
        self.broken("storeys_diff must be a whole number", record(id="a", wall="brick"), checks=dict(storeys_diff=1.5))
        self.broken("conflict_diff must be a whole number of at least 1", record(id="a", wall="brick"), checks=dict(conflict_diff=0))
        self.broken("storey_height_m must be a number", record(id="a", wall="brick"), checks=dict(storey_height_m=0))
        self.broken("enabled must be true or false", record(id="a", wall="brick"), checks=dict(enabled="no"))
        self.broken("source 'bad': check must be true or false", sources={"bad": dict(name="x", check="no")})
        facts = facts_of(record(id="a", wall="brick"), checks=dict(area_ratio=[0.25, 4], storeys_ratio=3))
        self.assertEqual(facts.checks, dict(CHECK_DEFAULTS, area_ratio=(0.25, 4), storeys_ratio=3))
        self.assertEqual(facts_of(record(id="a", wall="brick")).checks, CHECK_DEFAULTS)


class Documentation(unittest.TestCase):
    def test_the_example_of_the_record_checks_loads_and_does_what_the_guide_says(self):
        from harness.context import ROOT

        text = (ROOT / "docs" / "BUILD.md").read_text()
        block = text.split("#### Check the records", 1)[1].split("```json\n", 1)[1].split("```", 1)[0]
        facts = Facts(json.loads(block), "BUILD.md")
        self.assertEqual(facts.checks, CHECK_DEFAULTS)
        self.assertEqual(facts.records[0]["sizes"]["floor_area_m2"]["status"], "Derived")
        self.assertEqual(facts.sources["survey"]["check"], False)
        # The 380 m2 record fits a footprint of 400 m2 and not one of 2,000 m2.
        near = lot("a", (0.0010, 0.0008, 0.0012, 0.0010), area=400, floors=5)
        self.assertEqual(facts.match([near])[1]["matched"], 1)
        self.assertNotIn("rejected", facts.match([near])[1])
        far = lot("a", (0.0010, 0.0008, 0.0012, 0.0010), area=2000, floors=5)
        self.assertEqual(facts.match([far])[1]["rejected_by"], {"smaller-part": 1})
        # The built-in rules the guide names exist.
        from harness.building_fabric import builtin_rules

        ids = {rule.id for rule in builtin_rules()}
        guide = text.split("#### Check the records", 1)[1].split("### Choose the builders", 1)[0]
        for name in ("renovated-block", "wall-panel", "renovated-block-tall", "wall-panel-tall", "finish-wood", "finish-glass", "finish-plaster", "finish-brick", "wall-wood", "wall-glass", "wall-plaster", "wall-brick"):
            self.assertIn(name, ids)
            self.assertIn(name, guide)


class Plausibility(unittest.TestCase):
    """A matched record is applied only when it plausibly describes the footprint."""

    def match(self, features, *records, **document):
        return facts_of(*records, **document).match(features)

    def test_a_yard_building_inside_a_street_block_does_not_decide_the_block(self):
        # Problem: a register record for a garage of 60 m2 lay inside the outline of a block of 1,200 m2.
        features = [block()]
        garage = record(lon=0.5, lat=0.5, wall="wood", floors=1, footprint_m2=60, reference="register row 17")
        found, report = self.match(features, garage)
        self.assertEqual(found, {})
        self.assertEqual((report["records"], report["matched"], report["rejected"], report["buildings"]), (1, 1, 1, 0))
        self.assertEqual(report["rejected_by"], {"smaller-part": 1})
        self.assertEqual(
            report["rejected_records"],
            [
                dict(
                    id="block",
                    record="point 0.500000,0.500000",
                    reference="register row 17",
                    reason="smaller-part",
                    recorded=60.0,
                    scene=1200.0,
                    unit="m2",
                    basis="footprint",
                )
            ],
        )
        # The block is decided as if the record did not exist.
        self.assertEqual(decide(found, features[0]), decide({}, features[0]))
        # The same record on a building of about its own size is applied.
        small = lot("garage", (0, 0, 1, 1), kind="garage", height=3, area=55)
        found, report = self.match([small], garage)
        self.assertEqual(found["garage"]["wall"]["value"], "wood")
        self.assertNotIn("rejected", report)

    def test_a_record_of_a_one_storey_house_does_not_decide_a_five_storey_block(self):
        # Problem: a one-storey wooden house record matched a mapped five-storey block, which was drawn in timber.
        features = [block()]
        found, report = self.match(features, record(id="block", wall="wood", floors=1))
        self.assertEqual(found, {})
        self.assertEqual(report["rejected_by"], {"storeys": 1})
        self.assertEqual(
            (report["rejected_records"][0]["recorded"], report["rejected_records"][0]["scene"], report["rejected_records"][0]["unit"]),
            (1, 5, "storeys"),
        )
        self.assertNotEqual(decide(found, features[0])["family"], "timber")

    def test_a_record_that_claims_fourteen_storeys_for_a_low_house_is_rejected(self):
        # Problem: 14 storeys for a 9.6 m house of 140 m2. The height is a lidar one (Derived): about three storeys.
        house = lot("house", (0, 0, 1, 1), kind="house", height=9.6, area=140, height_status="Derived", use="residential")
        found, report = self.match([house], record(id="house", floors=14, wall="panel", footprint_m2=140))
        self.assertEqual((found, report["rejected_by"]), ({}, {"storeys": 1}))
        self.assertEqual((report["rejected_records"][0]["recorded"], report["rejected_records"][0]["scene"]), (14, 3))
        # A record of 14 storeys on a 45 m tower is fine, and a height that is only a massing guess says nothing.
        tower = lot("tower", (0, 0, 1, 1), height=45, area=400, height_status="Estimated")
        self.assertIn("tower", self.match([tower], record(id="tower", floors=14))[0])
        guess = lot("guess", (0, 0, 1, 1), kind="house", height=9.6, area=140, height_status="Synthetic")
        self.assertIn("guess", self.match([guess], record(id="guess", floors=14))[0])

    def test_the_tolerances(self):
        features = [lot("a", (0, 0, 1, 1), area=400, floors=5)]
        for floors, applied in ((3, True), (7, True), (6, True), (2, False), (1, False), (11, False)):
            found, _ = self.match(features, record(id="a", floors=floors))
            self.assertEqual("a" in found, applied, floors)
        # A footprint within the ratio band fits, outside it does not: smaller-part above it, larger below.
        for size, outcome in ((200, None), (800, None), (150, "smaller-part"), (850, "larger")):
            _, report = self.match(features, record(id="a", wall="brick", footprint_m2=size))
            self.assertEqual(report.get("rejected_records", [dict(reason=None)])[0]["reason"], outcome, size)
        # The file may widen the band and the storeys.
        _, report = self.match(
            features, record(id="a", wall="brick", footprint_m2=150), checks=dict(area_ratio=[0.25, 4])
        )
        self.assertNotIn("rejected", report)
        found, _ = self.match(features, record(id="a", floors=2), checks=dict(storeys_diff=3))
        self.assertIn("a", found)
        found, _ = self.match(features, record(id="a", floors=1), checks=dict(enabled=False))
        self.assertIn("a", found)

    def test_a_floor_area_gives_the_footprint_with_the_storeys_or_bounds_it_alone(self):
        features = [lot("a", (0, 0, 1, 1), area=400, floors=5)]
        # 500 m2 on five storeys is 100 m2 a storey: the footprint of 400 m2 is a block around it.
        _, report = self.match(features, record(id="a", wall="brick", floors=5, floor_area_m2=500))
        self.assertEqual(report["rejected_by"], {"smaller-part": 1})
        self.assertEqual((report["rejected_records"][0]["recorded"], report["rejected_records"][0]["scene"]), (100.0, 400.0))
        # 2,000 m2 on five storeys is 400 m2 a storey: it fits.
        self.assertIn("a", self.match(features, record(id="a", wall="brick", floors=5, floor_area_m2=2000))[0])
        self.assertEqual(report["rejected_records"][0]["basis"], "proxy")
        # A floor area alone cannot be smaller than the footprint by the (proxy) ratio, but may be as large as you like.
        _, report = self.match(features, record(id="a", wall="brick", floor_area_m2=100))
        self.assertEqual(report["rejected_by"], {"smaller-part": 1})
        self.assertEqual(report["rejected_by_basis"], {"proxy": 1})
        self.assertIn("a", self.match(features, record(id="a", wall="brick", floor_area_m2=150000))[0])
        # The footprint wins when both are given.
        self.assertIn("a", self.match(features, record(id="a", wall="brick", footprint_m2=400, floors=5, floor_area_m2=500))[0])

    def test_a_record_without_size_fields_or_storeys_is_applied_as_before(self):
        features = [block()]
        found, report = self.match(features, record(id="block", wall="wood", year_built=1930, renovated=True))
        self.assertEqual(sorted(found["block"]), ["renovated", "wall", "year_built"])
        self.assertEqual(sorted(report), ["ambiguous", "buildings", "matched", "outside", "records", "unmatched"])

    def test_the_area_falls_back_to_the_outline_when_the_scene_has_none(self):
        # About 111 m by 111 m near the equator.
        outline = dict(id="a", geometry=mapping(box(0, 0, 0.001, 0.001)), properties=dict(building_type="house"))
        _, report = self.match([outline], record(id="a", wall="brick", footprint_m2=60))
        self.assertEqual(report["rejected_by"], {"smaller-part": 1})
        self.assertAlmostEqual(report["rejected_records"][0]["scene"], 12300, delta=300)

    def test_a_small_record_beside_one_that_fits_is_a_part_and_does_not_override_the_building(self):
        features = [block()]
        found, report = self.match(
            features,
            record(id="block", wall="brick", footprint_m2=1100, floors=5, year_built=1971),
            record(lon=0.5, lat=0.5, wall="wood", floors=1, footprint_m2=60, year_built=1999),
            record(lon=0.6, lat=0.6, wall="glass", footprint_m2=40),
        )
        self.assertEqual(
            (found["block"]["wall"]["value"], found["block"]["year_built"]["value"]), ("brick", 1971)
        )
        self.assertEqual((report["matched"], report["rejected"], report["parts"]), (3, 2, 2))
        self.assertEqual(report["rejected_by"], {"smaller-part": 2})
        # Without one that fits they are rejected but not parts of anything the file described.
        _, alone = self.match(features, record(lon=0.5, lat=0.5, wall="wood", footprint_m2=60))
        self.assertNotIn("parts", alone)
        # The better record decides the facts even when the small one has the better status.
        found, _ = self.match(
            features,
            record(id="block", wall="brick", footprint_m2=1100, status=dict(wall="Estimated")),
            record(id="block", wall="wood", footprint_m2=60),
        )
        self.assertEqual(found["block"]["wall"]["value"], "brick")

    def test_an_id_match_is_checked_and_a_source_may_opt_out_only_for_observed_records_by_id(self):
        features = [block()]
        small = dict(wall="wood", footprint_m2=60)
        for fields, applied in (
            (dict(id="block", source="survey", **small), False),  # checked: the source does not opt out
            (dict(id="block", source="register", **small), True),  # `check: false` and everything Observed
            (dict(id="block", source="register", status=dict(wall="Estimated"), **small), False),  # not the strongest
            (dict(lon=0.5, lat=0.5, source="register", **small), False),  # a point is always checked
        ):
            found, report = Facts(dict(version=1, sources=SOURCES, records=[fields]), "test").match(features)
            self.assertEqual("block" in found, applied, fields)
            self.assertEqual(report.get("rejected", 0), 0 if applied else 1, fields)

    def test_the_counts_add_up(self):
        features = [block(), lot("far", (5, 5, 6, 6), area=400, floors=3)]
        _, report = self.match(
            features,
            record(id="block", wall="wood", footprint_m2=60),
            record(lon=5.5, lat=5.5, wall="brick", footprint_m2=380),
            record(lon=9, lat=9, wall="brick"),
        )
        self.assertEqual(
            report["records"], report["matched"] + report["unmatched"] + report["ambiguous"] + report["outside"]
        )
        self.assertEqual((report["matched"], report["rejected"], report["buildings"]), (2, 1, 1))


class Proxy(unittest.TestCase):
    """A footprint derived from the floor area is a proxy and gets a wider band; the list of rejections is capped."""

    def house(self, area=400):
        return [lot("a", (0, 0, 1, 1), kind="house", height=7, area=area, floors=2)]

    def match(self, features, *records, **document):
        return facts_of(*records, **document).match(features)

    def test_a_detached_house_at_two_to_three_times_the_proxy_is_kept_and_a_footprint_is_not(self):
        # 320 m2 of floor area on two storeys proxies a 160 m2 footprint: 400 m2 is 2.5 times that.
        found, report = self.match(self.house(), record(id="a", wall="brick", floors=2, floor_area_m2=320))
        self.assertIn("a", found)
        self.assertNotIn("rejected", report)
        # The same ratio against a recorded footprint is a part of the building.
        _, report = self.match(self.house(), record(id="a", wall="brick", floors=2, footprint_m2=160))
        self.assertEqual((report["rejected_by"], report["rejected_by_basis"]), ({"smaller-part": 1}, {"footprint": 1}))
        # Beyond the proxy band (400 / 100 = 4) it is rejected, and the row says the proxy was used.
        _, report = self.match(self.house(), record(id="a", wall="brick", floors=2, floor_area_m2=200))
        self.assertEqual((report["rejected_by"], report["rejected_by_basis"]), ({"smaller-part": 1}, {"proxy": 1}))
        self.assertEqual(report["rejected_records"][0]["basis"], "proxy")
        # Below the band the record describes something larger.
        _, report = self.match(self.house(100), record(id="a", wall="brick", floors=2, floor_area_m2=800))
        self.assertEqual(report["rejected_records"][0]["reason"], "larger")

    def test_the_proxy_band_is_a_setting(self):
        record_ = record(id="a", wall="brick", floors=2, floor_area_m2=200)
        _, report = self.match(self.house(), record_, checks=dict(proxy_area_ratio=[0.2, 5]))
        self.assertNotIn("rejected", report)
        # It does not move the band of a recorded footprint.
        _, report = self.match(
            self.house(), record(id="a", wall="brick", footprint_m2=100), checks=dict(proxy_area_ratio=[0.2, 5])
        )
        self.assertEqual(report["rejected_by_basis"], {"footprint": 1})
        for bad in ([3, 4], [0.5], "wide"):
            with self.assertRaisesRegex(ValueError, "proxy_area_ratio must be"):
                facts_of(record(id="a", wall="brick"), checks=dict(proxy_area_ratio=bad))

    def test_the_counts_by_basis_cover_the_storeys_too_and_add_up(self):
        features = [lot(f"b{n}", (n, 0, n + 1, 1), kind="house", height=7, area=400, floors=2) for n in range(3)]
        _, report = self.match(
            features,
            record(id="b0", wall="brick", floors=2, footprint_m2=100),
            record(id="b1", wall="brick", floors=2, floor_area_m2=100),
            record(id="b2", wall="brick", floors=9),
        )
        self.assertEqual(report["rejected"], 3)
        self.assertEqual(report["rejected_by_basis"], {"footprint": 1, "proxy": 1, "storeys": 1})
        self.assertEqual(sum(report["rejected_by"].values()), 3)

    def test_the_list_is_capped_by_a_setting_and_the_counts_are_always_complete(self):
        features = [lot(f"b{n}", (n, 0, n + 1, 1), area=1200) for n in range(4)]
        records = [record(id=f"b{n}", wall="wood", footprint_m2=60) for n in range(4)]
        _, report = self.match(features, *records, checks=dict(listed_rejections=2))
        self.assertEqual((report["rejected"], report["rejected_by"], report["rejected_unlisted"]), (4, {"smaller-part": 4}, 2))
        self.assertEqual(len(report["rejected_records"]), 2)
        _, report = self.match(features, *records, checks=dict(listed_rejections=0))
        self.assertEqual((report["rejected"], report["rejected_by_basis"], report["rejected_unlisted"]), (4, {"footprint": 4}, 4))
        self.assertNotIn("rejected_records", report)
        _, report = self.match(features, *records)
        self.assertNotIn("rejected_unlisted", report)
        self.assertEqual(CHECK_DEFAULTS["listed_rejections"], 1000)
        with self.assertRaisesRegex(ValueError, "listed_rejections must be a whole number of at least 0"):
            facts_of(record(id="a", wall="brick"), checks=dict(listed_rejections=-1))


class StoreysConflict(unittest.TestCase):
    """A record that is applied but disagrees with the scene about storeys is not silently preferred."""

    def entries(self, floors=3, mapped=5, **fields):
        feature = lot("a", (0, 0, 1, 1), area=400, floors=mapped, **fields)
        found, report = facts_of(record(id="a", wall="panel", floors=floors)).match([feature])
        return feature, found, report

    def test_the_conflict_is_exposed_with_both_values(self):
        feature, found, report = self.entries()
        self.assertEqual(found["a"]["floors"]["conflict"], dict(scene=5, basis="floors"))
        self.assertNotIn("rejected", report)
        fabric = decide(found, feature)
        self.assertEqual(
            fabric["facts"]["floors"],
            dict(value=3, status="Observed", source="survey", conflict=dict(scene=5, basis="floors")),
        )
        # A height gives the scene's storeys when nothing maps them.
        height = lot("a", (0, 0, 1, 1), area=400, height=19.2, height_status="Derived")
        found, _ = facts_of(record(id="a", floors=3)).match([height])
        self.assertEqual(found["a"]["floors"]["conflict"], dict(scene=6, basis="height"))

    def test_close_counts_are_no_conflict(self):
        for floors in (4, 5, 6):
            _, found, _ = self.entries(floors=floors)
            self.assertNotIn("conflict", found["a"]["floors"], floors)

    def test_the_storey_rules_stand_down_under_a_conflict_and_height_alone_decides(self):
        # Panel wall, recorded three storeys, mapped five: the contested storeys do not make a panel block.
        feature, found, _ = self.entries(height=6)
        fabric = decide(found, feature)
        self.assertEqual(fabric["rule"], "fallback-brick")
        # A measured height of 9 m or more is the scene's own evidence and still decides.
        feature, found, _ = self.entries(height=12)
        self.assertEqual(decide(found, feature)["rule"], "wall-panel-tall")
        # Without a conflict (four recorded against five mapped) the storeys decide as before.
        feature, found, _ = self.entries(floors=4, height=6)
        self.assertEqual(decide(found, feature)["rule"], "wall-panel")

    def test_a_renovated_block_by_storeys_also_stands_down(self):
        feature = lot("a", (0, 0, 1, 1), area=400, height=6, floors=5)
        found, _ = facts_of(record(id="a", renovated=True, floors=3)).match([feature])
        self.assertEqual(decide(found, feature)["rule"], "fallback-brick")
        tall = lot("a", (0, 0, 1, 1), area=400, height=12, floors=5)
        self.assertEqual(decide(found, tall)["rule"], "renovated-block-tall")

    def test_a_city_rule_may_condition_on_the_conflict(self):
        document = dict(
            rules=[dict(id="contested", when=dict(floors_conflict=[True]), family="plaster", evidence="Estimated", after="renovated-block-tall")]
        )
        feature, found, _ = self.entries()
        self.assertEqual(decide(found, feature, document=document)["rule"], "contested")
        feature, found, _ = self.entries(floors=5)
        self.assertNotEqual(decide(found, feature, document=document)["rule"], "contested")

    def test_a_conflict_the_scene_wins_is_not_reported(self):
        # The recorded storeys are weaker than the mapped ones, so they are not used and there is nothing to expose.
        feature = lot("a", (0, 0, 1, 1), area=400, floors=5)
        found, _ = facts_of(record(id="a", floors=3, wall="brick", status=dict(floors="Estimated"))).match([feature])
        self.assertNotIn("floors", resolve(feature["properties"], found["a"]))
        self.assertNotIn("floors", decide(found, feature)["facts"])

    def test_the_storeys_the_scene_gives(self):
        self.assertEqual(scene_storeys(dict(floors=5, height_m=30), "Observed"), (5, "floors"))
        self.assertEqual(scene_storeys(dict(height_m=9.6, height_status="Derived"), "Observed"), (3, "height"))
        self.assertEqual(scene_storeys(dict(height_m=1, height_status="Observed"), "Observed"), (1, "height"))
        self.assertIsNone(scene_storeys(dict(height_m=9.6), "Observed"))
        self.assertIsNone(scene_storeys(dict(height_m=9.6, height_status="Synthetic"), "Observed"))
        self.assertEqual(scene_storeys(dict(height_m=9.6, height_status="Synthetic"), "Synthetic"), (3, "height"))
        self.assertEqual(scene_storeys(dict(height_m=9.6, height_status="Estimated"), "Observed", 4.8), (2, "height"))


class Exterior(unittest.TestCase):
    """A recorded finish is the exterior; a recorded wall is the structure behind it."""

    def decide(self, entries, mapped_wall=None, document=None, **fields):
        extra = dict(finish=dict(wall_material=mapped_wall)) if mapped_wall else {}
        feature = lot("a", (0, 0, 1, 1), area=400, height=12, floors=4, **extra, **fields)
        found, _ = facts_of(record(id="a", **entries), checks={}).match([feature])
        return decide(found, feature, document=document)

    def test_a_brick_structure_with_a_plaster_finish_is_a_plastered_building(self):
        # Problem: a recorded wall (brick) was read as the exterior beside a recorded finish (plaster).
        fabric = self.decide(dict(wall="brick", finish="plaster"))
        self.assertEqual((fabric["family"], fabric["rule"], fabric["basis"]), ("plaster", "finish-plaster", "finish"))
        self.assertEqual(fabric["facts"]["wall"]["value"], "brick")
        self.assertEqual(self.decide(dict(wall="brick", finish="render"))["family"], "plaster")
        # The same building without a finish stays brick and says its wall is a structural fact.
        fabric = self.decide(dict(wall="brick"))
        self.assertEqual((fabric["family"], fabric["rule"], fabric["basis"]), ("brick", "wall-brick", "structure"))

    def test_the_evidence_is_the_status_of_the_finish(self):
        fabric = self.decide(dict(wall="brick", finish="plaster", status=dict(finish="Estimated")))
        self.assertEqual((fabric["rule"], fabric["evidence"]), ("finish-plaster", "Estimated"))
        # The weaker structural wall does not weaken what the finish decided.
        fabric = self.decide(dict(wall="brick", finish="plaster", status=dict(wall="Synthetic")))
        self.assertEqual((fabric["rule"], fabric["evidence"]), ("finish-plaster", "Observed"))

    def test_a_mapped_wall_gives_way_to_a_recorded_finish_too(self):
        fabric = self.decide(dict(finish="wood"), mapped_wall="brick")
        self.assertEqual((fabric["family"], fabric["rule"], fabric["basis"]), ("timber", "finish-wood", "finish"))
        # A finish that agrees with the mapped wall changes nothing but the rule that names it.
        self.assertEqual(self.decide(dict(finish="brick"), mapped_wall="brick")["family"], "brick")
        # A mapped wall alone is the map's own claim: no basis.
        self.assertNotIn("basis", self.decide(dict(year_built=1950), mapped_wall="brick"))

    def test_every_built_in_finish_decides(self):
        for finish, family in (("wood", "timber"), ("glass", "office"), ("plaster", "plaster"), ("brick", "brick")):
            self.assertEqual(self.decide(dict(finish=finish))["family"], family, finish)

    def test_a_finish_no_rule_takes_does_not_displace_the_wall_and_is_counted(self):
        # Sandstone cladding over brick in a city with no rule for sandstone: the wall still decides, as structure, and
        # the vocabulary gap is visible.
        fabric = self.decide(dict(wall="brick", finish="sandstone"))
        self.assertEqual((fabric["rule"], fabric["family"], fabric["basis"]), ("wall-brick", "brick", "structure"))
        self.assertEqual(fabric["facts"]["finish"], dict(value="sandstone", status="Observed", source="survey", unread=True))
        counts = fabric_metrics([dict(id="a", properties=dict(fabric=fabric)), dict(id="b", properties=dict(fabric=fabric))])
        self.assertEqual(counts["fabric_unread_finish"], dict(sandstone=2))
        # A finish a rule takes carries no flag.
        self.assertNotIn("unread", self.decide(dict(wall="brick", finish="plaster"))["facts"]["finish"])
        # A finish without a wall decides nothing the wall would have and is flagged all the same.
        self.assertTrue(self.decide(dict(finish="sandstone"))["facts"]["finish"]["unread"])

    def test_a_profile_that_takes_the_finish_makes_the_wall_stand_down(self):
        document = dict(
            rules=[dict(id="stone-clad", when=dict(finish=["sandstone"]), family="plaster", evidence="Estimated", after="office-tall")]
        )
        fabric = self.decide(dict(wall="brick", finish="sandstone"), document=document)
        self.assertEqual((fabric["rule"], fabric["basis"]), ("stone-clad", "finish"))
        self.assertNotIn("unread", fabric["facts"]["finish"])
        # A rule may read the derived fact: it is true once some rule of the profile names the finish.
        both = dict(
            rules=[
                dict(id="clad", when=dict(finish_differs=[True], wall=["brick"]), family="hall", evidence="Estimated", after="office-tall"),
                dict(id="never", when=dict(finish=["sandstone"], area_m2={"lt": 1}), family="hall", evidence="Estimated", after="office-tall"),
            ]
        )
        self.assertEqual(self.decide(dict(wall="brick", finish="sandstone"), document=both)["rule"], "clad")

    def test_a_finish_does_not_override_what_the_kind_says(self):
        # The finish rules stand after the kind-based rules: a mapped warehouse, shop, garage or office stays so.
        for kind, height, rule in (("warehouse", 8, "hall-kind"), ("garage", 3, "service-kind"), ("office", 25, "office-tall")):
            feature = lot("a", (0, 0, 1, 1), kind=kind, height=height, area=400)
            found, _ = facts_of(record(id="a", wall="brick", finish="plaster"), checks={}).match([feature])
            self.assertEqual(decide(found, feature)["rule"], rule, kind)
            found, _ = facts_of(record(id="a", finish="plaster"), checks={}).match([feature])
            self.assertEqual(decide(found, feature)["rule"], rule, kind)
        # An ordinary house with the same record is plastered.
        self.assertEqual(self.decide(dict(wall="brick", finish="plaster"))["rule"], "finish-plaster")

    def test_a_panel_wall_under_a_finish_is_not_a_panel_block(self):
        fabric = self.decide(dict(wall="panel", finish="plaster"))
        self.assertEqual((fabric["family"], fabric["rule"]), ("plaster", "finish-plaster"))
        self.assertEqual(self.decide(dict(wall="panel"))["rule"], "wall-panel")

    def test_older_files_get_no_basis_so_their_scenes_stay_as_they_were(self):
        feature = lot("a", (0, 0, 1, 1), area=400, height=12, floors=4)
        found, _ = facts_of(record(id="a", wall="brick")).match([feature])
        self.assertFalse(found["a"].traced)
        fabric = decide(found, feature)
        self.assertEqual(fabric["rule"], "wall-brick")
        self.assertNotIn("basis", fabric)
        # A `checks` block, a size or a finish make the file the checked form.
        for document, fields in ((dict(checks={}), {}), ({}, dict(finish="plaster")), ({}, dict(footprint_m2=400))):
            found, _ = facts_of(record(id="a", wall="brick", **fields), **document).match([feature])
            self.assertTrue(found["a"].traced, (document, fields))

    def test_the_basis_is_counted_in_the_metrics(self):
        fabrics = [
            self.decide(dict(wall="brick", finish="plaster")),
            self.decide(dict(wall="brick")),
            self.decide(dict(wall="brick")),
            self.decide(dict(year_built=1950)),
        ]
        counts = fabric_metrics([dict(id=str(i), properties=dict(fabric=f)) for i, f in enumerate(fabrics)])
        self.assertEqual(counts["fabric_basis"], dict(finish=1, structure=2))
        self.assertNotIn("fabric_basis", fabric_metrics([dict(id="x", properties=dict(fabric=dict(family="brick", rule="r", evidence="Observed")))]))


class Reference(unittest.TestCase):
    """A reference file of a whole city checked on one district."""

    def building(self, ident, family, street, rule="wall-brick"):
        return dict(
            id=ident,
            properties=dict(
                building_type="house",
                activity=dict(addresses=[dict(label=f"{street} 3")]),
                fabric=dict(family=family, rule=rule, context="mixed"),
            ),
        )

    def check(self, document, features, partial):
        check = fabric_reference.Check(fabric_reference.load(document), partial=partial)
        for feature in features:
            check.see(feature["id"], feature["properties"])
        return check, *check.result()

    def document(self):
        return dict(
            version=1,
            buildings=[dict(id="elsewhere", family="plaster")],
            streets=[
                dict(street="Linden Row", family="plaster", min=12),
                dict(street="Nowhere Road", family="brick", min=3),
                dict(street="Mill Lane", family="brick"),
            ],
        )

    def test_a_partial_check_compares_families_and_skips_min_and_the_entries_of_other_districts(self):
        features = [self.building("b-1", "plaster", "Linden Row", "x"), self.building("b-2", "plaster", "Linden Row", "x")]
        check, mismatches, unmatched = self.check(self.document(), features, partial=True)
        self.assertEqual((mismatches, unmatched), ([], []))
        self.assertEqual(check.min_not_checked(), [("Linden Row", 12), ("Nowhere Road", 3)])
        text = fabric_reference.render(mismatches, unmatched, False, None, check.min_not_checked(), True)
        self.assertIn("Not checked in a partial scene: min of Linden Row (12), Nowhere Road (3)", text)
        self.assertIn("every listed building and street matches (partial scene", text)
        self.assertFalse(fabric_reference.failed(mismatches, unmatched, strict=True))

    def test_a_partial_check_still_fails_on_a_wrong_family(self):
        features = [self.building("b-1", "brick", "Linden Row")]
        _, mismatches, _ = self.check(self.document(), features, partial=True)
        self.assertEqual([(m["id"], m["actual"]) for m in mismatches], [("b-1", "brick")])
        _, mismatches, _ = self.check(
            dict(version=1, buildings=[dict(id="b-1", family="plaster")]), features, partial=True
        )
        self.assertEqual(len(mismatches), 1)

    def test_a_whole_check_enforces_min_and_reports_the_entries_that_match_nothing(self):
        features = [self.building("b-1", "plaster", "Linden Row", "x")]
        check, mismatches, unmatched = self.check(self.document(), features, partial=False)
        self.assertEqual(check.min_not_checked(), [])
        self.assertEqual([(m["place"], m["actual"]) for m in mismatches], [("street Linden Row", "1 found"), ("street Nowhere Road", "0 found")])
        self.assertIn("building elsewhere matches no building", unmatched)
        self.assertIn("street Mill Lane matches no rule-decided building", unmatched)
        # The default is whole.
        default = fabric_reference.Check(fabric_reference.load(self.document()))
        self.assertFalse(default.partial)

    def run_review(self, scene, **flags):
        output = io.StringIO()
        with redirect_stdout(output):
            code = fabric_review.command(SimpleNamespace(scene=str(scene), strict=False, limit=50, **flags))
        return code, output.getvalue()

    def scene(self, folder, atlas=False):
        features = [self.building("b-1", "plaster", "Linden Row", "x"), self.building("b-2", "plaster", "Linden Row", "x")]
        scene = dict(version=1, buildings=dict(type="FeatureCollection", features=features))
        path = Path(folder) / "scene.json"
        if not atlas:
            path.write_text(json.dumps(scene))
            return path
        (Path(folder) / "detail-1.json").write_text(json.dumps(scene))
        path.write_text(json.dumps(dict(version=2, details=[dict(id="one", file="detail-1.json")])))
        return path

    def test_fabric_review_checks_a_single_scene_as_partial_and_an_atlas_whole(self):
        with tempfile.TemporaryDirectory() as folder:
            reference = Path(folder) / "reference.json"
            reference.write_text(json.dumps(self.document()))
            scene = self.scene(folder)
            code, text = self.run_review(scene, reference=str(reference), strict_reference=True)
            self.assertEqual(code, 0, text)
            self.assertIn("Not checked in a partial scene: min of Linden Row (12), Nowhere Road (3)", text)
            self.assertNotIn("Error: reference", text)
            # `--whole` treats the single scene as the whole city.
            code, text = self.run_review(scene, reference=str(reference), strict_reference=True, whole=True)
            self.assertEqual(code, 1)
            self.assertIn("at least 12 buildings, 2 found", text)
            self.assertIn("Error: reference street Mill Lane matches no rule-decided building", text)
            self.assertNotIn("partial scene", text)

    def test_the_summed_fact_records_of_an_atlas_add_the_counts_and_join_the_lists(self):
        row = lambda ident, reason: dict(id=ident, record="r", reference=None, reason=reason, recorded=1, scene=5, unit="storeys")  # noqa: E731
        total = fabric_review._sum_records(
            [
                dict(records=3, matched=2, rejected=1, rejected_by={"storeys": 1}, rejected_records=[row("b", "storeys")]),
                dict(records=2, matched=2, rejected=2, rejected_by={"storeys": 1, "larger": 1}, rejected_records=[row("a", "larger"), row("c", "storeys")]),
                dict(records=1, matched=1),
            ]
        )
        self.assertEqual((total["records"], total["matched"], total["rejected"]), (6, 5, 3))
        self.assertEqual(total["rejected_by"], {"storeys": 2, "larger": 1})
        self.assertEqual([r["id"] for r in total["rejected_records"]], ["a", "b", "c"])


class TownChecks(CityCommands):
    """The same checks in a build of the fictional town, the review command and a rebuild from the cache."""

    SURVEY = SOURCES["survey"]

    def project(self, records, reference=None, scope=None):
        folder = self.root / "town"
        folder.mkdir()
        xml, self.ids = town_osm()
        (folder / "district.osm").write_text(xml)
        (folder / "facts.json").write_text(json.dumps(dict(version=1, sources=SOURCES, records=records(self.ids))))
        config = dict(
            id="lindenmere",
            title="Lindenmere",
            bbox=[-0.0025, -0.002, 0.0025, 0.002],
            osm_file="district.osm",
            building_facts_file="facts.json",
            source=dict(name="Fictional town extract", url="urn:tyaicoon:test:lindenmere", license="ODbL 1.0", date="2026-12-16", status="Observed"),
        )
        if reference is not None:
            config["fabric_reference_file"] = "reference.json"
            (folder / "reference.json").write_text(json.dumps(reference(self.ids)))
        if scope:
            config["fabric_reference_scope"] = scope
        (folder / "area.json").write_text(json.dumps(config))
        return folder / "area.json"

    @staticmethod
    def point(x, y):
        return dict(lon=x / 111320, lat=y / 111320)

    def records(self, ids):
        return [
            # A garage of 60 m2 laid over the slab block (720 m2): its purpose and wall are not the block's.
            record(**self.point(-70, 106), wall="wood", floors=1, footprint_m2=60, reference="register row 17"),
            # A one-storey wooden house on the five-storey slab.
            record(id=ids["slab"], wall="wood", floors=1, reference="register row 18"),
            # A brick structure under a plaster finish on the tower, with the storeys it has.
            record(id=ids["tower"], wall="brick", finish="render", floors=14),
            # A house that fits its cabin.
            record(id=ids["cabin"], wall="wood", footprint_m2=28, floors=1),
        ]

    def built(self):
        scene = json.loads((self.output / "lindenmere" / "scene.json").read_text())
        return scene, {f["id"]: f for f in scene["buildings"]["features"]}

    def test_the_build_rejects_the_implausible_records_and_lets_the_exterior_decide(self):
        config = self.project(self.records)
        self.build(config)
        scene, buildings = self.built()
        fabric = lambda name: buildings[self.ids[name]]["properties"]["fabric"]  # noqa: E731
        self.assertNotEqual(fabric("slab")["family"], "timber")
        self.assertNotIn("facts", fabric("slab"))
        tower = fabric("tower")
        self.assertEqual((tower["family"], tower["rule"], tower["basis"]), ("plaster", "finish-plaster", "finish"))
        self.assertEqual((fabric("cabin")["rule"], fabric("cabin")["basis"]), ("wall-wood", "structure"))
        records = scene["metrics"]["buildings"]["fabric_fact_records"]
        self.assertEqual((records["records"], records["matched"], records["rejected"], records["buildings"]), (4, 4, 2, 2))
        self.assertEqual(records["rejected_by"], {"smaller-part": 1, "storeys": 1})
        self.assertNotIn("parts", records)
        self.assertEqual(
            sorted((row["reference"], row["reason"], row["recorded"], row["scene"]) for row in records["rejected_records"]),
            [("register row 17", "smaller-part", 60, 718.8), ("register row 18", "storeys", 1, 5)],
        )
        self.assertEqual(scene["metrics"]["buildings"]["fabric_basis"], dict(finish=1, structure=1))
        text = self.cli("fabric-review", self.output / "lindenmere" / "scene.json")
        self.assertIn("Fact records rejected (2: smaller-part 1, storeys 1; by basis footprint 1, storeys 1)", text)
        self.assertIn("register row 17, smaller-part, footprint, 60 m2, 718.8 m2", text)
        self.assertIn("register row 18, storeys, storeys, 1 storeys, 5 storeys", text)
        self.assertIn("Fact records: 4 in the file, 4 matched", text)

    def test_the_review_shows_the_finish_words_no_rule_takes(self):
        def records(ids):
            return [record(id=ids["tower"], wall="brick", finish="sandstone"), record(id=ids["cabin"], wall="wood", finish="plaster")]

        self.build(self.project(records))
        scene, buildings = self.built()
        tower = buildings[self.ids["tower"]]["properties"]["fabric"]
        self.assertEqual((tower["rule"], tower["basis"], tower["facts"]["finish"]["unread"]), ("wall-brick", "structure", True))
        self.assertEqual(scene["metrics"]["buildings"]["fabric_unread_finish"], dict(sandstone=1))
        text = self.cli("fabric-review", self.output / "lindenmere" / "scene.json")
        self.assertIn("Finish words no rule takes (buildings): sandstone 1", text)

    def test_a_rebuild_from_the_cache_is_the_same_and_the_check_settings_are_a_cache_dependency(self):
        config = self.project(self.records)
        self.build(config)
        first = (self.output / "lindenmere" / "scene.json").read_bytes()
        self.build(config)
        self.assertEqual((self.output / "lindenmere" / "scene.json").read_bytes(), first)
        self.assertEqual(json.loads((self.output / "lindenmere" / "stages.json").read_text())["runs"], 0)
        edited = json.loads((config.parent / "facts.json").read_text())
        edited["checks"] = dict(enabled=False)
        (config.parent / "facts.json").write_text(json.dumps(edited))
        self.build(config)
        scene, buildings = self.built()
        self.assertNotIn("rejected", scene["metrics"]["buildings"]["fabric_fact_records"])
        self.assertEqual(buildings[self.ids["slab"]]["properties"]["fabric"]["family"], "timber")

    def reference(self, ids):
        return dict(
            version=1,
            buildings=[dict(id=ids["tower"], family="plaster"), dict(id="building-osm-way-in-another-district", family="brick")],
            streets=[dict(street="Linden Row", family="plaster", min=40)],
        )

    def test_a_district_build_uses_the_reference_of_the_whole_city(self):
        config = self.project(self.records, reference=self.reference)
        self.build(config)
        scene, _ = self.built()
        self.assertEqual(
            scene["metrics"]["buildings"]["fabric_reference"],
            dict(mismatches=0, unmatched=[], not_rule_decided={}, partial=True, min_not_checked={"Linden Row": 40}),
        )

    def test_an_area_that_is_the_whole_city_can_keep_the_whole_check(self):
        config = self.project(self.records, reference=lambda ids: dict(version=1, streets=[dict(street="Linden Row", family="plaster")]), scope="city")
        # No building has an address, so the street matches nothing: reported, as before.
        self.build(config)
        scene, _ = self.built()
        self.assertEqual(scene["metrics"]["buildings"]["fabric_reference"]["unmatched"], ["street Linden Row matches no rule-decided building"])
        self.assertNotIn("partial", scene["metrics"]["buildings"]["fabric_reference"])
        area = json.loads(config.read_text())
        area["fabric_reference_scope"] = "county"
        config.write_text(json.dumps(area))
        self.assertIn("fabric_reference_scope", self.build(config, success=False))


class RefinePass(unittest.TestCase):
    """The `fabric` refine pass applies the same checks as the build."""

    def scene(self):
        old = dict(family="brick", context="mixed", roof="flat")
        features = [
            dict(id="lot", geometry=mapping(box(0, 0, 0.0002, 0.0002)), properties=dict(props("apartments", 15, 400, floors=5, use="residential"), fabric=dict(old))),
            dict(id="hall", geometry=mapping(box(0.001, 0, 0.0012, 0.0002)), properties=dict(props("apartments", 15, 400, floors=5, use="residential"), fabric=dict(old))),
        ]
        return dict(
            bbox=[0, 0, 0.003, 0.003],
            buildings=dict(type="FeatureCollection", features=features),
            metrics=dict(buildings={}),
        )

    def test_the_pass_rejects_records_and_writes_the_basis(self):
        from harness.visible_fabric import apply as refine

        facts = facts_of(
            record(lon=0.0001, lat=0.0001, wall="wood", footprint_m2=20, reference="register row 3"),
            record(id="hall", wall="brick", finish="render", floors=5),
        )
        scene = self.scene()
        with tempfile.TemporaryDirectory() as directory:
            rules = Path(directory) / "rules.json"
            rules.write_text("{}")
            log = refine(scene, rules, window="block", facts=facts)
            again = json.loads(json.dumps(scene))
            second = refine(again, rules, window="block", facts=facts)
        by_id = {f["id"]: f["properties"] for f in scene["buildings"]["features"]}
        self.assertNotIn("facts", by_id["lot"]["fabric"])
        self.assertEqual((by_id["hall"]["fabric"]["rule"], by_id["hall"]["fabric"]["basis"]), ("finish-plaster", "finish"))
        self.assertEqual((log["facts"]["rejected"], log["facts"]["rejected_by"]), (1, {"smaller-part": 1}))
        self.assertEqual(log["facts"]["rejected_records"][0]["reference"], "register row 3")
        self.assertEqual(scene["metrics"]["buildings"]["fabric_fact_records"], log["facts"])
        self.assertEqual(scene["metrics"]["buildings"]["fabric_basis"], dict(finish=1))
        # A second run over its own result changes nothing.
        self.assertEqual(second["changed"], {})
        self.assertEqual(json.loads(json.dumps(again)), json.loads(json.dumps(scene)))


class Bookkeeping(unittest.TestCase):
    """A scene built before the checked records gains provenance keys in the refine pass: written, never a change."""

    REVIEWED = dict(
        zones=[dict(context="frontage", bbox=[-1, -1, 1, 1])],
        reviewed=dict(contexts=["frontage"], allow=["wall-brick", "fallback-brick", "wall-panel"]),
        rules=[dict(id="frontage-plaster", when=dict(context=["frontage"]), family="plaster", evidence="Estimated", after="context-plaster")],
    )

    def old_scene(self, facts=None, context="frontage"):
        """A scene as an older build left it: the same decisions, without the provenance keys of this change."""
        features = []
        for name, left in (("a", 0), ("b", 0.001)):
            properties = dict(props("apartments", 15, 400, floors=5, use="residential"), year_built=1970, register=dict(use="residential"))
            feature = dict(id=name, geometry=mapping(box(left, 0, left + 0.0002, 0.0002)), properties=properties)
            found = facts.match([feature])[0].get(name) if facts else None
            fabric = load_profile(self.REVIEWED).decide(None, context, properties, None, name, found, "register.use")
            fabric["form"] = "block"
            for key in ("use", "basis"):
                fabric.pop(key, None)
            for entry in (fabric.get("facts") or {}).values():
                entry.pop("conflict", None)
            features.append(dict(feature, properties=dict(properties, fabric=fabric)))
        return dict(bbox=[-1, -1, 1, 1], buildings=dict(type="FeatureCollection", features=features), metrics=dict(buildings={}))

    def refine_with(self, scene, document, **options):
        from harness.fabric_changes import Changes
        from harness.visible_fabric import apply as refine

        trace = Changes()
        with tempfile.TemporaryDirectory() as directory:
            rules = Path(directory) / "rules.json"
            rules.write_text(json.dumps(document))
            log = refine(scene, rules, window="block", trace=trace, **options)
        return log, trace

    def test_a_use_record_a_basis_and_a_conflict_note_are_written_and_not_counted_as_changes(self):
        facts = facts_of(record(id="a", wall="brick", floors=3, finish="brick"), checks={})
        scene = self.old_scene(facts)
        log, trace = self.refine_with(scene, self.REVIEWED, facts=facts, use_property="register.use")
        by_id = {f["id"]: f["properties"]["fabric"] for f in scene["buildings"]["features"]}
        # Written: the use the older scene could not hold, the basis and the conflict note of the supplied storeys.
        self.assertEqual(by_id["a"]["use"], dict(value="residential", basis="supplied"))
        self.assertEqual(by_id["a"]["facts"]["floors"]["conflict"], dict(scene=5, basis="floors"))
        self.assertEqual(by_id["a"]["rule"], "wall-brick")
        self.assertEqual(by_id["a"]["basis"], "finish")
        # Counted apart, never a change and never a gated row, inside a reviewed context.
        self.assertEqual(log["changed"], {})
        self.assertEqual(log["provenance_added"], 2)
        self.assertEqual((trace.other, trace.moves, dict(trace.kept), trace.provenance), (0, {}, {}, 2))
        from harness import fabric_changes

        rows, failures = fabric_changes.judge(trace.all_rows(), fabric_changes.load_transitions([]), trace.reviewed)
        self.assertEqual((rows, failures), ([], []))
        self.assertIn("2 more only gained provenance keys", fabric_changes.render(trace, rows, failures, []))
        self.assertEqual(fabric_changes.document(trace, rows, failures, None)["provenance_added"], 2)
        self.assertEqual(scene["metrics"]["buildings"]["fabric_basis"], dict(finish=1))
        # A second pass over its own result changes nothing at all.
        again, second = self.refine_with(scene, self.REVIEWED, facts=facts, use_property="register.use")
        self.assertEqual((again["changed"], second.provenance), ({}, 0))
        self.assertNotIn("provenance_added", again)

    def test_a_real_change_still_counts(self):
        scene = self.old_scene()
        document = dict(self.REVIEWED, rules=self.REVIEWED["rules"] + [dict(id="new", when=dict(kind=["apartments"]), family="hall", evidence="Estimated", after="canopy-kind")])
        document["reviewed"] = dict(contexts=["frontage"], allow=["new"])
        log, trace = self.refine_with(scene, document, use_property="register.use")
        self.assertEqual(sorted(log["changed"]), ["a", "b"])
        self.assertEqual(trace.provenance, 0)

    def test_the_substance_of_a_record_leaves_out_the_bookkeeping_only(self):
        from harness.fabric_changes import substance

        base = dict(family="plaster", rule="r", evidence="Derived", facts=dict(floors=dict(value=3, status="Observed")))
        noted = dict(base, use=dict(value="retail", basis="supplied"), basis="finish")
        noted["facts"] = dict(floors=dict(value=3, status="Observed", conflict=dict(scene=5, basis="floors")))
        self.assertEqual(substance(noted), substance(base))
        for key, value in (("family", "brick"), ("roof", "flat"), ("variant", "v"), ("evidence", "Estimated")):
            self.assertNotEqual(substance(dict(noted, **{key: value})), substance(base), key)
        changed = dict(base, facts=dict(floors=dict(value=4, status="Observed")))
        self.assertNotEqual(substance(changed), substance(base))


class ExamplesUnchanged(unittest.TestCase):
    def test_the_built_in_rules_without_facts_decide_as_before(self):
        # Every finish rule needs a supplied finish and the wall rules a wall: nothing changes without them.
        profile = load_profile()
        for kind, height, area, wall in (("house", 6, 90, "brick"), ("apartments", 15, 400, "panel"), ("retail", 5, 100, "wood")):
            fabric = profile.decide(None, "mixed", props(kind, height, area, finish=dict(wall_material=wall)), None, "b-1")
            self.assertNotIn("basis", fabric)
            self.assertNotIn("facts", fabric)
            self.assertTrue(fabric["rule"].startswith("wall-") or fabric["rule"] in {"shop-small", "hall-kind"}, fabric["rule"])


if __name__ == "__main__":
    unittest.main()
