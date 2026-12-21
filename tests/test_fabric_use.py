# SPDX-License-Identifier: GPL-3.0-or-later
"""The `use` a fabric rule reads is the same in a district build and in the refine pass, on a fictional town."""

import json
import tempfile
import unittest
from pathlib import Path

from shapely.geometry import box, mapping
from test_building_fabric import props, town_osm
from test_cli import CityCommands

from harness.building_fabric import Profile, use_of, use_with_basis
from harness.visible_city import fabric_options
from harness.visible_fabric import apply as refine

# Housing use decides a plastered building, a mapped shop use a brick one: two rules that read the use.
RULES = dict(
    rules=[
        dict(id="housing", when=dict(use=["residential"], kind=["retail"]), family="plaster", evidence="Derived", after="canopy-kind"),
        dict(id="shop-use", when=dict(use=["retail"]), family="brick", evidence="Derived", after="canopy-kind"),
    ]
)


def lot(**extra):
    """A mapped shop of 120 m2 with the properties the build stores."""
    return dict(id="shop", geometry=mapping(box(0, 0, 0.0001, 0.0001)), properties=props("retail", 12, 120, **extra))


def scene(feature):
    return dict(
        bbox=[0, 0, 0.001, 0.001],
        buildings=dict(type="FeatureCollection", features=[feature]),
        metrics=dict(buildings={}),
    )


def build(feature):
    """The build's decision: the fabric stage runs before the activity stage."""
    profile = Profile(RULES)
    props_ = feature["properties"]
    return profile.decide(None, "mixed", props_, None, feature["id"])


def finished(feature, fabric, **after):
    """The scene after the host's later stages: the activity use is derived from the map, the hint is gone."""
    props_ = {k: v for k, v in feature["properties"].items() if k != "use_hint"}
    return dict(feature, properties=dict(props_, fabric=fabric, **after))


class Same(unittest.TestCase):
    def assertUnchanged(self, log):
        """No building changed family, rule or evidence (the pass adds the form the build helper left out)."""
        self.assertTrue(all(row["before"] == row["after"] for row in log["changed"].values()), log["changed"])

    def refined(self, feature, **options):
        document = scene(feature)
        with tempfile.TemporaryDirectory() as directory:
            rules = Path(directory) / "rules.json"
            rules.write_text(json.dumps(RULES))
            log = refine(document, rules, window="block", **options)
        fabric = dict(document["buildings"]["features"][0]["properties"]["fabric"])
        fabric.pop("form", None)  # the build helper above has no neighbours to classify the form from
        return fabric, log

    def test_a_supplied_use_that_differs_from_the_mapped_one_decides_the_same_in_both(self):
        # Case A: the register says housing for a mapped shop. The build reads the hint; the finished scene has the
        # mapped use in `activity` and no hint, which the pass used to read instead.
        feature = lot(use="retail", use_hint=dict(use="residential", evidence="Derived"))
        fabric = build(feature)
        self.assertEqual((fabric["family"], fabric["rule"]), ("plaster", "housing"))
        self.assertEqual(fabric["use"], dict(value="residential", basis="supplied"))
        after, log = self.refined(finished(feature, fabric, activity=dict(use="retail")))
        self.assertEqual(after, fabric)
        self.assertUnchanged(log)

    def test_a_mapped_type_with_no_supplied_use_decides_the_same_in_both(self):
        # Case C: the host sets no use property and no hint. The build sees the use of the mapped type; the finished
        # scene has an activity use derived later (here the premises made it `mixed`), which is not read.
        feature = lot()
        self.assertNotIn("use", feature["properties"])
        fabric = build(feature)
        self.assertEqual((fabric["family"], fabric["rule"]), ("brick", "shop-use"))
        self.assertNotIn("use", fabric)
        after, log = self.refined(finished(feature, fabric, activity=dict(use="mixed")))
        self.assertEqual(after, fabric)
        self.assertUnchanged(log)

    def test_a_supplied_use_the_activity_stage_lost_is_still_read_from_the_recorded_fabric(self):
        # Case B: the hint exists, the finished scene has an unknown activity use and no hint.
        feature = lot(use="retail", use_hint=dict(use="residential"))
        fabric = build(feature)
        after, log = self.refined(finished(feature, fabric, activity=dict(use="unknown")))
        self.assertEqual((after["rule"], after["use"]), ("housing", dict(value="residential", basis="supplied")))
        self.assertUnchanged(log)

    def test_a_scene_built_before_the_use_was_recorded_refines_as_documented(self):
        feature = lot(use="retail")
        old = finished(feature, dict(family="plaster", context="mixed", roof="flat", rule="housing", evidence="Derived"), activity=dict(use="retail"), register=dict(use="residential"))
        # Without a setting the mapped use stands: the register's use is not guessed from `activity`.
        after, _ = self.refined(old)
        self.assertEqual((after["rule"], "use" in after), ("shop-use", False))
        # The settings name the property that holds the supplied use.
        after, _ = self.refined(old, use_property="register.use")
        self.assertEqual((after["rule"], after["use"]), ("housing", dict(value="residential", basis="supplied")))
        # A host that keeps its purposes in `activity` names it, or fills `use_hint` before the call (which wins).
        for fields in (dict(activity=dict(use="residential")), dict(use_hint=dict(use="residential"))):
            old = finished(feature, dict(family="plaster", context="mixed", roof="flat"), **fields)
            if "use_hint" in fields:
                old["properties"]["use_hint"] = fields["use_hint"]
            after, _ = self.refined(old, use_property="activity.use" if "activity" in fields else None)
            self.assertEqual(after["rule"], "housing", fields)

    def test_the_order_of_the_use(self):
        base = dict(use="retail", activity=dict(use="office"), register=dict(use="public"))
        self.assertEqual(use_with_basis(dict(base, use_hint=dict(use="residential"), fabric=dict(use=dict(value="hotel"))), "register.use"), ("residential", "supplied"))
        self.assertEqual(use_with_basis(dict(base, fabric=dict(use=dict(value="hotel"))), "register.use"), ("hotel", "supplied"))
        self.assertEqual(use_with_basis(base, "register.use"), ("public", "supplied"))
        self.assertEqual(use_with_basis(base), ("retail", "mapped"))
        self.assertEqual(use_with_basis(dict(use="unknown", activity=dict(use="office"))), (None, None))
        self.assertEqual(use_of(dict(building_type="retail")), "retail")

    def test_a_value_map_turns_a_hosts_codes_into_uses_and_counts_the_codes_it_lacks(self):
        from harness.building_fabric import UseProperty

        where = UseProperty("register.code", {"H": "residential", "S": "retail"})
        self.assertEqual(use_with_basis(dict(use="retail", register=dict(code="H")), where), ("residential", "supplied"))
        # A code the map lacks is no supplied use: the mapped use stands.
        self.assertEqual(use_with_basis(dict(use="retail", register=dict(code="Z")), where), ("retail", "mapped"))
        feature = lot(use="retail", register=dict(code="H"))
        other = dict(lot(use="retail", register=dict(code="Z")), id="other")
        document = scene(feature)
        document["buildings"]["features"].append(other)
        for item in document["buildings"]["features"]:
            item["properties"]["fabric"] = dict(family="brick", context="mixed", roof="flat")
        with tempfile.TemporaryDirectory() as directory:
            rules = Path(directory) / "rules.json"
            rules.write_text(json.dumps(RULES))
            log = refine(document, rules, window="block", use_property=where)
        fabrics = {f["id"]: f["properties"]["fabric"] for f in document["buildings"]["features"]}
        self.assertEqual((fabrics["shop"]["rule"], fabrics["shop"]["use"]["value"]), ("housing", "residential"))
        self.assertEqual((fabrics["other"]["rule"], "use" in fabrics["other"]), ("shop-use", False))
        self.assertEqual(log["use_unmapped"], dict(Z=1))

    def test_the_value_map_setting_is_validated(self):
        from harness.visible_city import use_property

        found = use_property(dict(fabric_use_property="register.code", fabric_use_map={"H": "residential"}))
        self.assertEqual((found.path, found.values), ("register.code", {"H": "residential"}))
        self.assertIsNone(use_property({}))
        for settings, message in (
            (dict(fabric_use_map={"H": "residential"}), "needs fabric_use_property"),
            (dict(fabric_use_property="a.b", fabric_use_map={"H": "castle"}), "must map values to uses"),
            (dict(fabric_use_property="a.b", fabric_use_map={}), "must map values to uses"),
            (dict(fabric_use_property="a.b", fabric_use_map=[]), "must map values to uses"),
        ):
            with self.assertRaisesRegex(ValueError, message):
                use_property(settings)

    def test_the_setting_is_validated(self):
        self.assertEqual(
            tuple(fabric_options(dict(fabric_use_property="register.use"), Path("."), Path("."), "c")["use_property"]),
            ("register.use", None),
        )
        self.assertNotIn("use_property", fabric_options({}, Path("."), Path("."), "c"))
        for bad in ("", "a..b", 3):
            with self.assertRaisesRegex(ValueError, "fabric_use_property"):
                fabric_options(dict(fabric_use_property=bad), Path("."), Path("."), "c")


class TownBuildAndRefine(CityCommands):
    """An engine build with the activity stage, then the pass over its scene: the same decision for every building."""

    def test_a_refine_of_the_build_changes_nothing(self):
        folder = self.root / "town"
        folder.mkdir()
        xml, ids = town_osm()
        (folder / "district.osm").write_text(xml)
        (folder / "fabric.json").write_text(json.dumps(RULES))
        config = dict(
            id="lindenmere",
            title="Lindenmere",
            bbox=[-0.0025, -0.002, 0.0025, 0.002],
            osm_file="district.osm",
            activity=True,
            building_fabric_file="fabric.json",
            source=dict(name="Fictional town extract", url="urn:tyaicoon:test:lindenmere", license="ODbL 1.0", date="2026-12-16", status="Observed"),
        )
        (folder / "area.json").write_text(json.dumps(config))
        self.build(folder / "area.json")
        document = json.loads((self.output / "lindenmere" / "scene.json").read_text())
        before = json.loads(json.dumps(document["buildings"]["features"]))
        self.assertTrue(all(f["properties"].get("activity") for f in before))
        # The shop is a mapped retail building: the use rule decided it.
        shop = next(f for f in before if f["id"] == ids["shop"])
        self.assertEqual(shop["properties"]["fabric"]["rule"], "shop-use")
        rules = folder / "fabric.json"
        log = refine(document, rules, window="lindenmere")
        self.assertEqual(log["changed"], {})
        self.assertEqual(document["buildings"]["features"], before)


class Footprints(unittest.TestCase):
    def test_a_building_with_no_height_tag_no_storeys_and_no_register_gets_the_massing_height(self):
        # `_estimated_height` takes the area only: a second argument raised a TypeError for every such outline.
        from harness.city_footprints import osm_height

        for area, height in ((20, 3.2), (100, 6.4), (300, 9.6), (900, 12.8)):
            record = dict(tags={}, polygon=box(0, 0, area, 1))
            self.assertEqual(osm_height(record, None)[:1] + osm_height(record, None)[3:], (height, "area"))
            self.assertEqual(osm_height(record, None)[1], "Synthetic")


if __name__ == "__main__":
    unittest.main()
