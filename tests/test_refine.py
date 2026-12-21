# SPDX-License-Identifier: GPL-3.0-or-later
import contextlib
import hashlib
import io
import json
import subprocess
from pathlib import Path
import tempfile
import unittest

from harness import scene_tiles as tiles
from harness.atlas_io import read_detail
from harness.context import write_json
from harness.building_fabric import fabric_decision
from harness.building_form import classify_forms
from harness.visible_city import assemble, read
from test_scene_tiles import ORIGIN, at, feature, square, synthetic


class ReviewedAtlas(unittest.TestCase):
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
        tiles.export(sources, self.base / "port-tiles", ORIGIN, **extra)
        self.config = self.root / "settings.json"
        write_json(self.config, dict(city="port", profiles=dict(paint="paint.json", sites="sites.json")))
        write_json(self.root / "sites.json", dict(sites=[dict(disposition="status", condition="complete",
                   targets=[self.host], evidence="Synthetic inspection")]))
        self.art = dict(target=self.host, name="Bay", artist="Fixture", year=2025,
                        sources=["https://example.org/bay"], evidence="Synthetic",
                        edge=0, count=1, anchors=house["geometry"]["coordinates"][0][:2],
                        sill_m=.6, top_fraction=.8, drawing=[["#ffff00",0,[[0,0],[100,0],[100,100],[0,100]]]])
        write_json(self.root / "paint.json", dict(origin=ORIGIN, works=[self.art]))

    def test_owned_leaf_only_reproducible_and_source_unchanged(self):
        files = lambda root: {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}
        before = files(self.base)
        first = assemble(self.config, self.base, self.root / "first")
        second = assemble(self.config, self.base, self.root / "second")
        self.assertEqual(files(first), files(second))
        self.assertEqual(files(self.base), before)
        self.assertEqual(len(read(first / "audit.json")["changed"]), 1)
        atlas = first / "port"
        detail = read(atlas / "scene.json")["details"][0]
        house = read_detail(atlas, detail)["buildings"]["features"][0]
        self.assertEqual(house["properties"]["activity"]["condition"], "complete")
        self.assertEqual(house["properties"]["wall_art_record"]["name"], "Bay")
        bundle = first / "port-tiles"
        manifest = read(bundle / "scene.json")
        self.assertEqual(manifest["details"][0]["sha256"], detail["sha256"])
        self.assertIn("https://example.org/bay", [s["url"] for s in manifest["sources"]])
        untouched = 0
        for entry in manifest["tiles"]:
            leaf = read(bundle / entry["file"])
            if target := next((b for b in leaf["buildings"] if b["id"] == self.host), None):
                self.assertTrue(target["properties"]["wall_art"])
                rest = read(bundle / entry["props"])["buildings"][self.host]
                self.assertEqual(tiles.merge_feature(target, rest), house)
            else:
                untouched += 1
                self.assertEqual((bundle / entry["file"]).read_bytes(), before[Path("port-tiles",entry["file"])])
        self.assertGreater(untouched, 0)
        with self.assertRaisesRegex(ValueError, "fresh"):
            assemble(self.config, self.base, first)

    def test_missing_target_and_changed_anchors_stop_the_pass(self):
        for changes, error in [({"target":"gone"}, "Unresolved"), ({"edge":1}, "Wall moved")]:
            write_json(self.root / "paint.json", dict(origin=ORIGIN, works=[dict(self.art, **changes)]))
            with self.assertRaisesRegex(ValueError, error):
                assemble(self.config, self.base, self.root / error)
            self.assertFalse((self.root / error).exists())


class FabricPass(unittest.TestCase):
    """The `fabric` pass decides ordinary buildings again with the city's current rules, in a joined atlas."""

    FILES = lambda self, root: {p.relative_to(root): p.read_bytes() for p in root.rglob("*") if p.is_file()}

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.base = self.root / "base"
        self.before = self.make_base(self.base)
        west, north = at(650, 250)
        east, south = at(760, 360)
        self.rules = dict(zones=[dict(bbox=[west, south, east, north], context="historic")])
        self.config = self.root / "settings.json"
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json")))
        write_json(self.root / "fabric.json", self.rules)

    def make_base(self, base, rename=None, contexts=None):
        """A joined atlas of the fictional port; `rename` gives buildings another id, `contexts` another context."""
        rename, contexts = rename or {}, contexts or {}
        atlas = base / "port"
        atlas.mkdir(parents=True)
        scene = synthetic()
        features = scene["buildings"]["features"]
        by_id = {f["id"]: f for f in features}
        plan = dict(runs=[], source=dict(url="https://example.org/plan"))
        shops = dict(building_type="retail", height_m=6, footprint_area_m2=100)
        old_hall = lambda roof="flat", context="mixed": dict(family="hall", context=context, roof=roof)  # noqa: E731
        features += [
            feature("shop", square(700, 300, 710, 310), **shops, fabric=old_hall()),
            feature("pitched", square(720, 300, 730, 310), **shops, roof_shape="gabled",
                    fabric=old_hall("gabled", contexts.get("pitched", "mixed"))),
            feature("mart", square(1000, 500, 1040, 540), building_type="retail", height_m=6,
                    footprint_area_m2=1600),
            feature("legacy", square(1200, 800, 1210, 810), building_type="house", height_m=6,
                    fabric=dict(family="brick", context="estate", roof="gabled")),
            feature("school", square(300, 300, 330, 330), building_type="school", height_m=8,
                    footprint_area_m2=900,
                    fabric=dict(family="school", context="mixed", roof="hipped", rule="education",
                                evidence="Derived")),
            feature("listed", square(400, 200, 410, 210), **shops, roof_plan=plan, fabric=old_hall()),
        ]
        by_id["b-arch"]["properties"].update(shops, fabric=old_hall())
        # What the current build would have written for the buildings the pass must leave alone.
        forms = classify_forms(features, 53.0)
        for f in features:
            if f["id"] in {"mart", "b-centroid-1"}:
                f["properties"]["fabric"] = fabric_decision("mixed", f["properties"], forms[f["id"]],
                                                             identifier=f["id"])
        before = {rename.get(f["id"], f["id"]): f["properties"]["fabric"] for f in features if f["properties"].get("fabric")}
        for f in features:
            f["id"] = rename.get(f["id"], f["id"])
        write_json(atlas / "block.json", scene)
        detail = dict(id="block", scene="block.json", title=scene["title"], bbox=scene["bbox"],
                      sha256=hashlib.sha256((atlas / "block.json").read_bytes()).hexdigest())
        write_json(atlas / "scene.json", dict(version=2, kind="street-atlas", title="Port",
                                             bbox=scene["bbox"], details=[detail]))
        sources, extra = tiles.sources_for(atlas / "scene.json")
        tiles.export(sources, base / "port-tiles", ORIGIN, **extra)
        return before

    def fabrics(self, out):
        atlas = out / "port"
        detail = read(atlas / "scene.json")["details"][0]
        features = read_detail(atlas, detail)["buildings"]["features"]
        return {f["id"]: f["properties"].get("fabric") for f in features}, features

    def test_a_shop_that_was_a_hall_becomes_a_shopfront_and_the_rest_stays(self):
        first = assemble(self.config, self.base, self.root / "first")
        after, features = self.fabrics(first)
        shop = after["shop"]
        self.assertEqual((shop["family"], shop["rule"], shop["evidence"]), ("shopfront", "shop-small", "Derived"))
        self.assertEqual((shop["roof"], shop["context"], shop["form"]), ("flat", "historic", "detached"))
        # A mapped roof shape is kept, and a building with no zone keeps its own context.
        self.assertEqual((after["pitched"]["family"], after["pitched"]["roof"]), ("shopfront", "gabled"))
        self.assertEqual((after["legacy"]["family"], after["legacy"]["context"]), ("brick", "estate"))
        self.assertEqual((after["legacy"]["rule"], after["legacy"]["review"]), ("fallback-brick", True))
        # A model, an education record, a reviewed roof plan and a building the build already decided stay.
        for name in ("b-arch", "school", "listed", "mart", "b-centroid-1"):
            self.assertEqual(after[name], self.before[name], name)
        self.assertEqual(after["mart"]["family"], "hall")
        self.assertNotIn("fabric", [f for f in features if f["id"] == "b-roof"][0]["properties"])
        audit = read(first / "audit.json")
        self.assertEqual(audit["buildings"], ["legacy", "pitched", "shop"])
        self.assertEqual(read(first / "changes.json"), dict.fromkeys(audit["buildings"], "block"))

    def test_the_evidence_records_each_change_and_what_the_pass_kept(self):
        log = read(assemble(self.config, self.base, self.root / "first") / "evidence.json")["block"]["fabric"]
        self.assertEqual(
            log["changed"]["shop"],
            dict(before=dict(family="hall", rule=None, evidence=None),
                 after=dict(family="shopfront", rule="shop-small", evidence="Derived")),
        )
        self.assertEqual(log["changed"]["legacy"]["before"]["family"], log["changed"]["legacy"]["after"]["family"])
        self.assertEqual(sorted(log["changed"]), ["legacy", "pitched", "shop"])
        self.assertEqual(log["kept"], dict(education=1, model=1, roof_plan=1))
        self.assertEqual((log["decided"], log["context_kept"]), (5, 3))
        self.assertEqual(log["missing_facts"], dict(building_type=1, footprint_area_m2=1))  # b-centroid-1, legacy
        self.assertEqual(log["rules"], "fabric.json")

    def test_only_the_changed_leaves_are_rewritten_and_the_tiles_match_the_atlas(self):
        before = self.FILES(self.base)
        first = assemble(self.config, self.base, self.root / "first")
        self.assertEqual(self.FILES(self.base), before)
        _, features = self.fabrics(first)
        bundle = first / "port-tiles"
        manifest = read(bundle / "scene.json")
        changed = {"shop", "pitched", "legacy"}
        touched = set(read(first / "audit.json")["changed"])
        seen, untouched = set(), 0
        for entry in manifest["tiles"]:
            leaf = read(bundle / entry["file"])
            ids = {b["id"] for b in leaf["buildings"]}
            if f"{entry['column']},{entry['row']}" not in touched:
                untouched += 1
                self.assertFalse(ids & changed)
                self.assertEqual((bundle / entry["file"]).read_bytes(), before[Path("port-tiles", entry["file"])])
                continue
            rests = read(bundle / entry["props"])["buildings"]
            for render in leaf["buildings"]:
                if render["id"] in changed:
                    seen.add(render["id"])
                    merged = tiles.merge_feature(render, rests[render["id"]])
                    self.assertEqual(merged, next(f for f in features if f["id"] == render["id"]))
        self.assertEqual(seen, changed)
        self.assertGreater(untouched, 0)
        detail = read(first / "port" / "scene.json")["details"][0]
        self.assertEqual(manifest["details"][0]["sha256"], detail["sha256"])

    def test_the_output_is_repeatable_and_a_second_pass_finds_nothing_left(self):
        first = assemble(self.config, self.base, self.root / "first")
        second = assemble(self.config, self.base, self.root / "second")
        self.assertEqual(self.FILES(first), self.FILES(second))
        with self.assertRaisesRegex(ValueError, "Nothing changed"):
            assemble(self.config, first, self.root / "third")
        self.assertFalse((self.root / "third").exists())

    def test_an_old_atlas_without_the_new_keys_gains_them(self):
        legacy = self.fabrics(self.base)[0]["legacy"]
        self.assertNotIn("rule", legacy)
        after = self.fabrics(assemble(self.config, self.base, self.root / "first"))[0]["legacy"]
        self.assertEqual((after["rule"], after["evidence"]), ("fallback-brick", "Synthetic"))

    def test_a_city_rule_and_a_default_context_change_the_decision(self):
        self.rules.update(
            default_context="avenue",
            variants=dict(parade=dict(family="plaster", roof="flat", palette=["#d4c3a3"], label="Parade")),
            rules=[dict(id="parade", when=dict(kind=["house"]), variant="parade", evidence="Estimated")],
        )
        write_json(self.root / "fabric.json", self.rules)
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), fabric_context="derive"))
        after = self.fabrics(assemble(self.config, self.base, self.root / "first"))[0]
        self.assertEqual((after["legacy"]["variant"], after["legacy"]["label"]), ("parade", "Parade"))
        self.assertEqual(after["legacy"]["wall_color"], "#d4c3a3")
        self.assertEqual(after["legacy"]["context"], "avenue")  # a written default_context is a decision
        self.assertEqual(after["mart"]["context"], "avenue")
        self.assertEqual(after["shop"]["context"], "historic")  # the zone still comes first

    def test_a_context_the_atlas_carries_is_kept_unless_it_is_the_default_or_the_settings_derive_it_again(self):
        base = self.root / "reviewed"
        self.make_base(base, contexts=dict(pitched="estate"))  # an earlier, reviewed context inside the zone
        first = assemble(self.config, base, self.root / "first")
        after = self.fabrics(first)[0]
        self.assertEqual(after["pitched"]["context"], "estate")  # the zone does not overwrite it
        self.assertEqual(after["shop"]["context"], "historic")  # a context equal to the default gives way to the zone
        self.assertEqual(after["legacy"]["context"], "estate")
        log = read(first / "evidence.json")["block"]["fabric"]
        self.assertEqual((log["context_kept"], log["context_reviewed"]), (4, 2))
        self.assertEqual(log["context_moves"], {"mixed->historic": 1})
        # Only a context equal to the profile's own default gives way: with a default of `avenue` the stored `mixed` stays.
        self.rules["default_context"] = "avenue"
        write_json(self.root / "fabric.json", self.rules)
        after = self.fabrics(assemble(self.config, base, self.root / "avenue"))[0]
        self.assertEqual((after["shop"]["context"], after["mart"]["context"]), ("mixed", "mixed"))
        # `derive` decides every building from the profile again, as the pass did before.
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), fabric_context="derive"))
        again = assemble(self.config, base, self.root / "derive")
        after = self.fabrics(again)[0]
        self.assertEqual((after["pitched"]["context"], after["legacy"]["context"], after["mart"]["context"]),
                         ("historic", "avenue", "avenue"))
        self.assertEqual(read(again / "evidence.json")["block"]["fabric"]["context_reviewed"], 0)
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), fabric_context="sometimes"))
        with self.assertRaisesRegex(ValueError, "fabric_context must be"):
            assemble(self.config, base, self.root / "bad")

    def test_a_notable_building_keeps_its_fabric_unless_the_settings_derive_it_again(self):
        base = self.root / "listed"
        before = self.make_base(base, rename=dict(shop="building-shop", pitched="building-pitched"))
        facts = base / "port-facts"
        facts.mkdir()
        write_json(facts / "facts-0-0.json", dict(things={
            "building-shop": dict(name=dict(value="Old Exchange"), kpd_ref=dict(value="12345")),
            "building-pitched": dict(name=dict(value="Plain shed")),  # a name alone is not notable
            "building-a-wikidata-item-elsewhere": dict(wikidata=dict(value="Q1")),
            "street-1": dict(architect=dict(value="Someone")),  # not a building
        }))
        first = assemble(self.config, base, self.root / "first")
        after = self.fabrics(first)[0]
        self.assertEqual(after["building-shop"], before["building-shop"])  # a hall stays a hall
        self.assertEqual(after["building-pitched"]["family"], "shopfront")
        log = read(first / "evidence.json")["block"]["fabric"]
        self.assertEqual(log["kept"], dict(education=1, model=1, notable=1, roof_plan=1))
        self.assertEqual(sorted(log["changed"]), ["building-pitched", "legacy"])
        # A building that is notable and carries a reviewed roof plan is counted once, as a roof plan.
        # The settings can name another bundle, or ask for the full re-decision.
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), fabric_notable="derive"))
        derived = self.fabrics(assemble(self.config, base, self.root / "derive"))[0]
        self.assertEqual(derived["building-shop"]["family"], "shopfront")
        elsewhere = self.root / "elsewhere"
        elsewhere.mkdir()
        write_json(elsewhere / "facts-0-0.json", dict(things={"building-pitched": dict(style=dict(value=[]))}))
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), notable_facts="elsewhere"))
        named = self.fabrics(assemble(self.config, base, self.root / "named"))[0]
        self.assertEqual(named["building-shop"]["family"], "shopfront")
        self.assertEqual(named["building-pitched"], before["building-pitched"])
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), notable_facts="nowhere"))
        with self.assertRaisesRegex(ValueError, "no facts bundle"):
            assemble(self.config, base, self.root / "bad")
        # Without a bundle next to the atlas nothing is protected (the earlier behaviour).
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json")))
        plain = self.fabrics(assemble(self.config, self.base, self.root / "plain"))[0]
        self.assertEqual(plain["shop"]["family"], "shopfront")

    def test_disabled_rules_placed_rules_notes_and_the_attached_fact_work_in_the_pass(self):
        west, north = at(650, 250)
        east, south = at(760, 360)
        self.rules.update(
            zones=[dict(bbox=[west, south, east, north], context="historic", note="Hand-drawn", source="Plan")],
            disable_rules=["shop-small"],
            rules=[
                dict(id="lone-shop", when=dict(kind=["retail"], form=["detached"], attached=[False]),
                     family="plaster", evidence="Estimated", after="wall-brick", note="Placed after the walls")
            ],
        )
        write_json(self.root / "fabric.json", self.rules)
        after = self.fabrics(assemble(self.config, self.base, self.root / "first"))[0]
        self.assertEqual((after["shop"]["rule"], after["shop"]["family"]), ("lone-shop", "plaster"))
        self.assertEqual((after["pitched"]["family"], after["pitched"]["roof"]), ("plaster", "gabled"))
        self.assertEqual(after["mart"]["rule"], "hall-kind")  # a big box is not detached
        self.rules["disable_rules"] = ["no-such-rule"]
        write_json(self.root / "fabric.json", self.rules)
        with self.assertRaisesRegex(ValueError, "disable_rules names 'no-such-rule'"):
            assemble(self.config, self.base, self.root / "bad")

    def test_a_building_facts_file_reaches_the_pass_through_the_settings(self):
        sources = dict(survey=dict(name="Lindenmere survey", url="https://example.org/survey", licence="CC0", retrieved="2026-12-01"))
        records = [
            dict(id="legacy", wall="panel", floors=4, year_built=1972, source="survey"),
            dict(id="mart", renovated=True, source="survey"),
            dict(id="nobody", wall="brick", source="survey"),
        ]
        write_json(self.root / "facts.json", dict(version=1, sources=sources, records=records))
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), building_facts="facts.json"))
        first = assemble(self.config, self.base, self.root / "first")
        after, features = self.fabrics(first)
        legacy = after["legacy"]
        self.assertEqual((legacy["family"], legacy["rule"], legacy["evidence"]), ("panel", "wall-panel", "Observed"))
        self.assertEqual(legacy["facts"]["floors"], dict(value=4, status="Observed", source="survey"))
        props = {f["id"]: f["properties"] for f in features}
        self.assertEqual((props["legacy"]["year_built"], props["legacy"]["year_built_status"]), (1972, "Observed"))
        self.assertNotIn("facts", after["shop"])
        log = read(first / "evidence.json")["block"]["fabric"]
        self.assertEqual(log["facts"]["matched"], 2)
        self.assertEqual(log["facts"]["unmatched"], 1)
        credits = read(first / "port" / "scene.json")["sources"]
        self.assertIn(dict(name="Lindenmere survey", url="https://example.org/survey", license="CC0", date="2026-12-01"), credits)
        self.assertEqual(self.FILES(first), self.FILES(assemble(self.config, self.base, self.root / "second")))
        # Without the setting the pass decides as before and writes no facts.
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json")))
        plain = self.fabrics(assemble(self.config, self.base, self.root / "plain"))[0]
        self.assertNotIn("facts", plain["legacy"])
        self.assertEqual(plain["legacy"]["family"], "brick")

    def test_a_bad_rule_file_or_a_missing_entry_stops_the_pass_before_anything_is_written(self):
        write_json(self.root / "fabric.json", dict(rules=[dict(id="bad", family="castle", evidence="Estimated")]))
        with self.assertRaisesRegex(ValueError, "bad.*unknown family"):
            assemble(self.config, self.base, self.root / "bad")
        write_json(self.root / "fabric.json", dict(builtin_rules=False))
        with self.assertRaisesRegex(ValueError, "fallback"):
            assemble(self.config, self.base, self.root / "bad")
        (self.root / "fabric.json").unlink()
        with self.assertRaises(FileNotFoundError):
            assemble(self.config, self.base, self.root / "bad")
        write_json(self.config, dict(city="port", profiles=dict(paint="paint.json")))
        with self.assertRaisesRegex(ValueError, "Unknown building pass"):
            assemble(self.config, self.base, self.root / "bad", ["fabric"])
        self.assertFalse((self.root / "bad").exists())


class FabricGates(unittest.TestCase):
    """The change table, the allowed transitions, the reference places and the sample sheet of the `fabric` pass."""

    FILES = FabricPass.FILES
    setUp = FabricPass.setUp
    make_base = FabricPass.make_base
    fabrics = FabricPass.fabrics

    def settings(self, **extra):
        write_json(self.config, dict(city="port", profiles=dict(fabric="fabric.json"), **extra))

    def run_pass(self, name="first", strict=False, base=None):
        out = io.StringIO()
        try:
            with contextlib.redirect_stdout(out):
                result = assemble(self.config, base or self.base, self.root / name, strict=strict)
        finally:
            self.printed = out.getvalue()
        return result

    def test_the_table_is_printed_before_anything_else_and_written_beside_the_evidence(self):
        first = self.run_pass()
        self.assertLess(self.printed.index("Fabric changes: 2 buildings changed family or context"), self.printed.index("Details patched"))
        self.assertIn("(of 5 decided; 1 more changed only in rule, roof, evidence or facts)", self.printed)
        self.assertIn("No fabric_transitions declared: nothing is gated.", self.printed)
        table = read(first / "fabric-changes.json")
        self.assertEqual(
            table["transitions"],
            [dict(context="historic", from_context="mixed", **{"from": "hall"}, to="shopfront", rule="shop-small", count=2, reviewed=False)],
        )
        self.assertEqual((table["decided"], table["changed"], table["changed_other"], table["gated"]), (5, 2, 1, False))
        self.assertTrue((first / "evidence.json").is_file())
        # No settings, no change in what the pass decides: strict passes as well, and the evidence log is unchanged.
        strict = self.run_pass("strict", strict=True)
        self.assertEqual(self.FILES(first), self.FILES(strict))
        self.assertNotIn("reviewed_skipped", json.dumps(read(first / "evidence.json")))

    def test_an_unlisted_transition_fails_strict_before_anything_is_written_and_passes_without_it(self):
        listing = sorted(p.name for p in self.root.iterdir())
        self.settings(fabric_transitions=[dict(to="plaster")])
        with self.assertRaisesRegex(ValueError, "Strict fabric check failed: 2 buildings change in a way"):
            self.run_pass("bad", strict=True)
        self.assertIn("Transitions the settings do not allow (2 buildings)", self.printed)
        self.assertIn("hall -> shopfront", self.printed)
        self.assertIn("[not allowed]", self.printed)
        self.assertEqual(sorted(p.name for p in self.root.iterdir()), listing)  # no output, no leftover scratch folder
        loose = self.run_pass("loose")
        self.assertEqual(read(loose / "fabric-changes.json")["failures"][0]["reason"], "not allowed")
        # A declared list that is empty allows nothing; one that covers the table passes strict.
        self.settings(fabric_transitions=[])
        with self.assertRaisesRegex(ValueError, "Strict fabric check failed"):
            self.run_pass("bad", strict=True)
        self.settings(fabric_transitions=[dict(context="historic", **{"from": "hall"}, to="shopfront", rule="shop-small")])
        allowed = self.run_pass("allowed", strict=True)
        self.assertIn("Every transition is allowed", self.printed)
        self.assertEqual(read(allowed / "fabric-changes.json")["transitions"][0]["entry"], 0)

    def test_max_is_a_ceiling_on_the_buildings_an_entry_allows(self):
        self.settings(fabric_transitions=[dict(to="shopfront", max=1)])
        with self.assertRaisesRegex(ValueError, "Strict fabric check failed"):
            self.run_pass("bad", strict=True)
        self.assertIn("over its max of 1 (entry 0)", self.printed)
        self.settings(fabric_transitions=[dict(to="shopfront", max=2)])
        self.run_pass("ok", strict=True)
        self.settings(fabric_transitions=[dict(to="chalet")])
        with self.assertRaisesRegex(ValueError, "unknown family 'chalet'"):
            self.run_pass("bad")

    def reviewed_rules(self):
        self.rules["zones"][0]["context"] = "frontage"
        self.rules.update(
            reviewed=dict(contexts=["frontage"]),
            rules=[dict(id="frontage-plaster", when=dict(context=["frontage"]), family="plaster", evidence="Estimated",
                        after="context-plaster")],
        )
        write_json(self.root / "fabric.json", self.rules)

    def test_transitions_in_a_reviewed_context_have_their_own_section_and_need_an_entry_that_names_it(self):
        self.reviewed_rules()
        first = self.run_pass()
        self.assertIn("Inside reviewed contexts (frontage):", self.printed)
        self.assertIn("hall -> plaster", self.printed.split("Inside reviewed contexts")[1])
        self.assertTrue(read(first / "fabric-changes.json")["transitions"][0]["reviewed"])
        # The built-in rules that would have made them shopfronts were refused there, and the log counts them.
        skipped = read(first / "evidence.json")["block"]["fabric"]["reviewed_skipped"]
        self.assertEqual(skipped["shop-small"], 2)
        self.assertEqual(self.fabrics(first)[0]["shop"]["rule"], "frontage-plaster")
        self.settings(fabric_transitions=[dict(to="plaster")])
        with self.assertRaisesRegex(ValueError, "Strict fabric check failed"):
            self.run_pass("bad", strict=True)
        self.assertIn("inside a reviewed context and no entry names it", self.printed)
        self.settings(fabric_transitions=[dict(to="plaster", context="frontage")])
        self.run_pass("ok", strict=True)

    def test_a_reviewed_context_the_atlas_already_carries_is_closed_as_well(self):
        self.reviewed_rules()
        base = self.root / "reviewed"
        self.make_base(base, contexts=dict(pitched="frontage"))  # the atlas already gave it the context
        first = self.run_pass("first", base=base)
        after = self.fabrics(first)[0]
        self.assertEqual((after["pitched"]["context"], after["pitched"]["rule"]), ("frontage", "frontage-plaster"))
        self.assertEqual(after["legacy"]["rule"], "fallback-brick")  # an estate building is not in a reviewed context, so its fallback stands

    def test_the_sample_sheet_is_written_for_large_transitions_and_is_the_same_on_every_run(self):
        self.settings(fabric_samples=dict(min=2, size=1, seed="review-1", base_url="https://example.org/port/"))
        first = self.run_pass()
        self.assertIn("Sample sheet: 1 transitions of at least 2 buildings (fabric-samples.md)", self.printed)
        sheet = read(first / "fabric-samples.json")
        (entry,) = sheet["transitions"][0]["buildings"]
        self.assertIn(entry["id"], {"shop", "pitched"})
        self.assertEqual(entry["link"], f"https://example.org/port/?cam={entry['cam']}")
        self.assertEqual(entry["cam"].count(","), 4)
        self.assertEqual(entry["district"], "block")
        text = (first / "fabric-samples.md").read_text()
        self.assertIn("## hall to shopfront, rule shop-small, context mixed to historic", text)
        self.assertEqual(self.FILES(first), self.FILES(self.run_pass("second")))
        # The default threshold is 25 buildings: this atlas has two, so there is no sheet.
        self.settings()
        plain = self.run_pass("plain")
        self.assertIn("No transition reached 25 buildings: no sample sheet.", self.printed)
        self.assertFalse((plain / "fabric-samples.md").exists())
        self.assertFalse((plain / "fabric-samples.json").exists())

    def reference_base(self):
        base = self.root / "named"
        self.make_base(base, rename=dict(shop="building-shop", pitched="building-pitched"))
        facts = base / "port-facts"
        facts.mkdir()
        write_json(facts / "facts-0-0.json", dict(things={
            ident: dict(street=dict(value=dict(name="Mill Lane", key="mill"))) for ident in ("building-shop", "building-pitched")
        }))
        return base

    def test_reference_places_are_checked_after_the_pass_and_fail_in_strict_mode(self):
        base = self.reference_base()
        write_json(self.root / "reference.json", dict(version=1,
            buildings=[dict(id="legacy", family="brick")],
            streets=[dict(street="mill lane", family="shopfront", min=2)]))
        self.settings(fabric_reference="reference.json")
        ok = self.run_pass("ok", strict=True, base=base)
        self.assertIn("Reference: every listed building and street matches", self.printed)
        self.assertEqual(read(ok / "fabric-reference.json"), dict(mismatches=[], unmatched=[], not_rule_decided={}))
        # A rule that now draws the street another way is a mismatch: listed with building, expected, actual and rule.
        write_json(self.root / "reference.json", dict(version=1, streets=[dict(street="Mill Lane", family="hall")]))
        with self.assertRaisesRegex(ValueError, "Strict fabric check failed: 2 reference mismatches and 0 unmatched"):
            self.run_pass("bad", strict=True, base=base)
        self.assertIn("street Mill Lane, building-pitched, hall, shopfront, shop-small", self.printed)
        self.assertIn("street Mill Lane, building-shop, hall, shopfront, shop-small", self.printed)
        self.assertFalse((self.root / "bad").exists())
        loose = self.run_pass("loose", base=base)
        self.assertEqual(len(read(loose / "fabric-reference.json")["mismatches"]), 2)
        # An entry that matches nothing is a warning, and an error in strict mode.
        write_json(self.root / "reference.json", dict(version=1, buildings=[dict(id="gone", family="hall")]))
        self.run_pass("warned", base=base)
        self.assertIn("Warning: reference building gone matches no building", self.printed)
        with self.assertRaisesRegex(ValueError, "0 reference mismatches and 1 unmatched"):
            self.run_pass("bad", strict=True, base=base)
        self.assertIn("Error: reference building gone matches no building", self.printed)

    def test_a_missing_or_broken_reference_file_stops_the_run_before_any_district_is_read(self):
        self.settings(fabric_reference="nowhere.json")
        with self.assertRaisesRegex(ValueError, "fabric_reference: no file at"):
            self.run_pass("bad")
        write_json(self.root / "reference.json", dict(version=1, buildings=[dict(id="a", family="castle")]))
        self.settings(fabric_reference="reference.json")
        with self.assertRaisesRegex(ValueError, "reference.json buildings\\[0\\]: unknown family 'castle'"):
            self.run_pass("bad")
        self.assertFalse((self.root / "bad").exists())

    def test_a_reviewed_context_that_keeps_the_family_but_changes_the_rule_is_listed_and_gated(self):
        self.rules.update(
            reviewed=dict(contexts=["estate"]),
            rules=[dict(id="estate-brick", when=dict(context=["estate"]), family="brick", evidence="Estimated", after="context-plaster")],
        )
        write_json(self.root / "fabric.json", self.rules)
        self.settings(fabric_transitions=[dict(to="shopfront"), dict(to="brick")])
        with self.assertRaisesRegex(ValueError, "Strict fabric check failed: 1 buildings change in a way"):
            self.run_pass("bad", strict=True)
        printed = self.printed
        self.assertIn("Inside reviewed contexts, family kept", printed)
        self.assertIn("estate                 brick kept: rule - -> estate-brick, evidence - -> Estimated, roof gabled -> flat", printed)
        self.assertIn("[inside a reviewed context and no entry names it]", printed)
        self.assertIn("Refused in reviewed contexts (decisions skipped per rule): none", printed)
        # The entry has the same form as a transition, with `from` equal to `to`, and names the context.
        self.settings(fabric_transitions=[dict(to="shopfront"), dict(context="estate", **{"from": "brick"}, to="brick")])
        first = self.run_pass("ok", strict=True)
        table = read(first / "fabric-changes.json")
        (row,) = table["record_changes"]
        self.assertEqual((row["from_rule"], row["rule"], row["from_roof"], row["to_roof"], row["count"]), ("-", "estate-brick", "gabled", "flat", 1))
        self.assertEqual((table["changed"], table["changed_other"], table["reviewed_skipped"]), (2, 0, {}))
        # Outside reviewed contexts the same kind of change is only counted.
        self.rules.pop("reviewed")
        write_json(self.root / "fabric.json", self.rules)
        plain = self.run_pass("plain")
        self.assertEqual(read(plain / "fabric-changes.json")["record_changes"], [])
        self.assertIn("1 more changed only in rule, roof, evidence or facts)", self.printed)

    def test_the_refused_counts_are_printed_in_every_run_with_reviewed_contexts(self):
        self.reviewed_rules()
        self.run_pass()
        self.assertIn("Refused in reviewed contexts (decisions skipped per rule):", self.printed)
        self.assertIn("shop-small 2", self.printed)
        self.rules["reviewed"] = dict(contexts=["estate"], allow=["fallback-brick"])
        self.rules["rules"] = []
        write_json(self.root / "fabric.json", self.rules)
        self.run_pass("quiet")
        self.assertIn("Refused in reviewed contexts (decisions skipped per rule): none", self.printed)

    def test_a_run_that_changes_nothing_or_fails_still_leaves_the_proof_in_the_report_folder(self):
        self.reviewed_rules()
        self.settings(fabric_reference="reference.json", fabric_transitions=[])
        write_json(self.root / "reference.json", dict(version=1, buildings=[dict(id="shop", family="plaster")]))
        proof = self.root / "proof"
        with self.assertRaisesRegex(ValueError, "Strict fabric check failed"):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                assemble(self.config, self.base, self.root / "bad", strict=True, report=proof)
        self.assertFalse((self.root / "bad").exists())
        self.assertEqual(
            sorted(p.name for p in proof.iterdir()), ["fabric-changes.json", "fabric-reference.json"]
        )
        self.assertEqual(len(read(proof / "fabric-changes.json")["failures"]), 1)
        # Without the gate the run writes its output, and running it again changes nothing.
        self.settings(fabric_reference="reference.json")
        first = self.run_pass("first")
        self.assertTrue((first / "fabric-changes.json").is_file())
        again = self.root / "again"
        with self.assertRaisesRegex(ValueError, "Nothing changed"):
            out = io.StringIO()
            with contextlib.redirect_stdout(out):
                assemble(self.config, first, self.root / "third", report=again)
        self.assertFalse((self.root / "third").exists())
        table = read(again / "fabric-changes.json")
        self.assertEqual((table["changed"], table["decided"], table["transitions"]), (0, 5, []))
        self.assertEqual(table["reviewed_contexts"], ["frontage"])
        self.assertTrue((again / "fabric-reference.json").is_file())
        self.assertIn("Fabric changes: 0 buildings changed", out.getvalue())

    def test_the_command_line_runs_strict_and_writes_the_report(self):
        city = Path(__file__).resolve().parents[1] / "city"
        self.settings(fabric_transitions=[dict(to="plaster")])
        run = lambda *args: subprocess.run([city, "refine", self.config, self.base, *args], capture_output=True, text=True)  # noqa: E731
        bad = run(self.root / "bad", "--passes", "fabric", "--strict", "--report", self.root / "proof")
        self.assertEqual(bad.returncode, 1, bad.stdout + bad.stderr)
        self.assertIn("Strict fabric check failed", bad.stderr)
        self.assertNotIn("Traceback", bad.stderr)
        self.assertIn("Fabric changes: 2 buildings changed", bad.stdout)
        self.assertFalse((self.root / "bad").exists())
        self.assertTrue((self.root / "proof" / "fabric-changes.json").is_file())
        self.settings(fabric_transitions=[dict(to="shopfront")])
        good = run(self.root / "good", "--passes", "fabric", "--strict")
        self.assertEqual(good.returncode, 0, good.stdout + good.stderr)
        self.assertTrue((self.root / "good" / "fabric-changes.json").is_file())
