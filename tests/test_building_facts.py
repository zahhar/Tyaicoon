# SPDX-License-Identifier: GPL-3.0-or-later
"""Building facts a city supplies (building_facts_file) and the fabric rules that read them, on a fictional town."""

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from shapely.geometry import box, mapping
from test_building_fabric import props, town_osm
from test_cli import CityCommands

from harness import fabric_review
from harness.building_fabric import (
    DEFAULT_ROOFS,
    FAMILIES,
    fabric_decision,
    fabric_metrics,
    fabric_preview,
    load_profile,
)
from harness.building_facts import Facts, resolve
from harness.visible_fabric import apply as refine

SOURCES = {"survey": {"name": "Lindenmere survey", "url": "https://example.org/survey", "licence": "CC0", "retrieved": "2026-12-01"}}


def footprints(*named):
    """Square footprints in degrees: (id, west, south, east, north)."""
    return [
        dict(id=name, geometry=mapping(box(*corners)), properties=props("apartments", 15, 400, floors=5))
        for name, *corners in named
    ]


def record(**fields):
    return dict(source="survey", **fields)


def facts_of(*records, sources=SOURCES):
    return Facts(dict(version=1, sources=sources, records=list(records)), "test facts")


def supplied(props_, **fields):
    """The merged facts of one building with a single record that carries `fields`."""
    document = Facts(dict(version=1, sources=SOURCES, records=[record(id="b", **fields)]), "test facts")
    found, _ = document.match([dict(id="b", geometry=mapping(box(0, 0, 1, 1)), properties=props_)])
    return found["b"]


def decide(document=None, entries=None, kind="apartments", height=15, area=400, **extra):
    properties = props(kind, height, area, **extra)
    properties.setdefault("use", "residential" if kind in {"apartments", "house"} else kind)
    return load_profile(document).decide(None, "mixed", properties, None, "b-1", entries)


class FactsFile(unittest.TestCase):
    def broken(self, message, *records, **document):
        body = dict(version=1, sources=SOURCES, records=list(records)) | document
        with self.assertRaisesRegex(ValueError, message):
            Facts(body, "test facts")

    def test_a_valid_file_loads_with_its_records(self):
        facts = facts_of(
            record(lon=0.0001, lat=0.0001, year_built=1972, wall="panel", renovated=True, renovated_year=2016),
            record(id="b-2", floors=5, finish="Render", status=dict(finish="Estimated")),
        )
        self.assertEqual(len(facts.records), 2)
        second = facts.records[1]["facts"]
        self.assertEqual(second["finish"], dict(value="plaster", status="Estimated", source="survey"))
        self.assertEqual(second["floors"]["status"], "Observed")

    def test_errors_name_the_record(self):
        self.broken("version 1", version=2)
        self.broken(r"records\[0\]: give an id or a lon and lat", record(wall="brick"))
        self.broken(r"records\[1\]: no fact", record(id="a", wall="brick"), record(id="b"))
        self.broken(r"records\[0\]: unknown key 'colour'", record(id="a", colour="red"))
        self.broken(r"records\[0\]: unknown status 'Guess'", record(id="a", wall="brick", status=dict(wall="Guess")))
        self.broken(r"records\[0\]: status must be an object keyed by fact names", record(id="a", wall="brick", status=dict(roof="Observed")))
        self.broken(r"records\[0\]: source 'missing' is not listed", dict(id="a", wall="brick", source="missing"))
        self.broken(r"records\[0\]: year_built must be a whole number", record(id="a", year_built="1972"))
        self.broken(r"records\[0\]: renovated must be true or false", record(id="a", renovated="yes"))
        self.broken(r"records\[0\]: renovated_year contradicts", record(id="a", renovated=False, renovated_year=2016))
        self.broken(r"records\[0\]: lat must be a number", record(lon=0.0, lat=95, wall="brick"))
        self.broken(r"records must be a list", records={})
        self.broken("source 'bad'", sources={"bad": {"url": "https://example.org"}}, records=[])

    def test_a_renovated_year_implies_renovated_and_shares_its_status(self):
        entry = facts_of(record(id="a", renovated_year=2016, status=dict(renovated="Estimated"))).records[0]["facts"]
        self.assertEqual(entry["renovated"]["value"], True)
        self.assertEqual((entry["renovated"]["status"], entry["renovated_year"]["status"]), ("Estimated", "Estimated"))

    def test_timber_and_render_are_read_as_the_wall_values_the_engine_knows(self):
        entry = facts_of(record(id="a", wall="Timber", finish="render")).records[0]["facts"]
        self.assertEqual((entry["wall"]["value"], entry["finish"]["value"]), ("wood", "plaster"))
        # Other values are kept as written (lower case) and match no built-in rule.
        self.assertEqual(facts_of(record(id="a", wall="Sandstone")).records[0]["facts"]["wall"]["value"], "sandstone")


class Documentation(unittest.TestCase):
    def test_the_example_facts_file_in_the_build_guide_loads(self):
        from harness.context import ROOT

        text = (ROOT / "docs" / "BUILD.md").read_text()
        block = text.split("### Building facts", 1)[1].split("```json\n", 1)[1].split("```", 1)[0]
        facts = Facts(json.loads(block), "BUILD.md")
        self.assertEqual(len(facts.records), 2)
        renovated = facts.records[1]["facts"]
        self.assertEqual(renovated["renovated_year"], dict(value=2016, status="Estimated", source="survey"))
        self.assertEqual(renovated["finish"]["value"], "plaster")


class Matching(unittest.TestCase):
    def test_a_record_goes_to_the_feature_it_names_or_the_footprint_its_point_is_in(self):
        features = footprints(("north", 0, 1, 1, 2), ("south", 0, 0, 1, 1))
        found, report = facts_of(
            record(id="north", wall="brick"), record(lon=0.5, lat=0.5, wall="panel")
        ).match(features)
        self.assertEqual({k: v["wall"]["value"] for k, v in found.items()}, dict(north="brick", south="panel"))
        self.assertEqual((report["records"], report["matched"], report["buildings"]), (2, 2, 2))

    def test_an_id_wins_over_the_point_and_an_unknown_id_falls_back_to_the_point(self):
        features = footprints(("north", 0, 1, 1, 2), ("south", 0, 0, 1, 1))
        found, report = facts_of(
            record(id="north", lon=0.5, lat=0.5, wall="brick"),
            record(id="gone", lon=0.5, lat=1.5, floors=4),
        ).match(features)
        self.assertEqual(found["north"]["wall"]["value"], "brick")
        self.assertEqual(found["north"]["floors"]["value"], 4)
        self.assertNotIn("south", found)
        self.assertEqual(report["matched"], 2)

    def test_records_that_match_no_footprint_or_several_are_counted_and_not_applied(self):
        features = footprints(("a", 0, 0, 2, 2), ("b", 1, 1, 3, 3), ("c", 5, 5, 6, 6))
        found, report = facts_of(
            record(lon=1.5, lat=1.5, wall="brick"),  # inside a and b
            record(lon=4, lat=4, wall="brick"),  # in none
            record(id="nobody", wall="brick"),  # an id that names nothing, no point
            record(lon=5.5, lat=5.5, wall="panel"),
        ).match(features)
        self.assertEqual(list(found), ["c"])
        self.assertEqual(
            (report["records"], report["matched"], report["ambiguous"], report["unmatched"]), (4, 1, 1, 2)
        )

    def test_a_point_on_a_shared_wall_is_ambiguous_and_on_a_lone_edge_it_is_inside(self):
        features = footprints(("a", 0, 0, 1, 1), ("b", 1, 0, 2, 1))
        found, report = facts_of(record(lon=1, lat=0.5, wall="brick"), record(lon=0, lat=0.5, wall="panel")).match(features)
        self.assertEqual(list(found), ["a"])
        self.assertEqual((report["ambiguous"], report["matched"]), (1, 1))

    def test_a_point_outside_the_area_belongs_to_another_area(self):
        features = footprints(("a", 0, 0, 1, 1))
        found, report = facts_of(
            record(lon=9, lat=9, wall="brick"), record(lon=0.5, lat=0.5, wall="panel")
        ).match(features, bbox=[0, 0, 2, 2])
        self.assertEqual((report["outside"], report["unmatched"], report["matched"]), (1, 0, 1))
        _, report = facts_of(record(lon=9, lat=9, wall="brick")).match(features)
        self.assertEqual((report["outside"], report["unmatched"]), (0, 1))

    def test_records_of_one_building_merge_by_status_then_by_order(self):
        features = footprints(("a", 0, 0, 1, 1))
        found, _ = facts_of(
            record(id="a", wall="brick", year_built=1950, status=dict(wall="Estimated", year_built="Estimated")),
            record(id="a", wall="panel", status=dict(wall="Observed")),  # better wall status wins
            record(id="a", wall="block", status=dict(wall="Estimated")),  # worse, later: loses
            record(id="a", year_built=1960, status=dict(year_built="Estimated")),  # same status, later: wins
            record(id="a", floors=5),
        ).match(features)
        merged = found["a"]
        self.assertEqual((merged["wall"]["value"], merged["wall"]["status"]), ("panel", "Observed"))
        self.assertEqual((merged["year_built"]["value"], merged["year_built"]["status"]), (1960, "Estimated"))
        self.assertEqual(merged["floors"]["value"], 5)

    def test_the_sources_behind_used_facts_become_credits(self):
        facts = facts_of(record(id="a", wall="brick"))
        self.assertEqual(
            facts.credits({"survey"}),
            [dict(name="Lindenmere survey", url="https://example.org/survey", license="CC0", date="2026-12-01")],
        )


class Resolution(unittest.TestCase):
    def test_a_fact_wins_over_a_mapped_one_only_when_its_status_is_at_least_as_good(self):
        mapped = props("apartments", 15, 400, finish=dict(wall_material="brick"), floors=5, year_built=1950)
        entries = supplied(
            mapped,
            wall="panel",
            floors=4,
            year_built=1972,
            status=dict(wall="Estimated", floors="Observed", year_built="Estimated"),
        )
        winners = resolve(mapped, entries)
        self.assertEqual(list(winners), ["floors"])  # mapped tags count as Observed
        self.assertEqual(winners["floors"]["value"], 4)

    def test_without_a_mapped_fact_any_status_stands(self):
        winners = resolve(props(), supplied(props(), wall="panel", status=dict(wall="Synthetic")))
        self.assertEqual(winners["wall"]["status"], "Synthetic")

    def test_a_stored_year_status_is_the_mapped_status_of_the_year(self):
        stored = props(year_built=1972, year_built_status="Estimated")
        better = supplied(stored, year_built=1975)
        self.assertEqual(resolve(stored, better)["year_built"]["value"], 1975)
        observed = props(year_built=1972)
        worse = supplied(observed, year_built=1975, status=dict(year_built="Derived"))
        self.assertEqual(resolve(observed, worse), {})


class Rules(unittest.TestCase):
    def test_a_supplied_panel_wall_on_a_multi_storey_building_is_a_panel_block(self):
        entries = supplied(props(), wall="panel")
        fabric = decide(entries=entries, floors=5)
        self.assertEqual((fabric["family"], fabric["rule"], fabric["evidence"]), ("panel", "wall-panel", "Observed"))
        self.assertEqual(fabric["facts"], dict(wall=dict(value="panel", status="Observed", source="survey")))
        # With no storey count a height of 9 m or more does it.
        self.assertEqual(decide(entries=entries, height=12)["rule"], "wall-panel-tall")
        # A one- or two-storey building with a panel wall is no block.
        self.assertEqual(decide(entries=entries, kind="house", height=6, floors=2)["rule"], "fallback-brick")

    def test_the_evidence_is_the_weakest_status_of_the_facts_the_rule_read(self):
        entries = supplied(props(), wall="panel", floors=5, status=dict(wall="Estimated"))
        fabric = decide(entries=entries)
        self.assertEqual((fabric["rule"], fabric["evidence"]), ("wall-panel", "Estimated"))
        # A fact the rule did not read does not weaken it: the mapped brick wall decides on its own.
        entries = supplied(props(), year_built=1950, status=dict(year_built="Estimated"))
        fabric = decide(entries=entries, finish=dict(wall_material="brick"))
        self.assertEqual((fabric["rule"], fabric["evidence"]), ("wall-brick", "Observed"))
        self.assertEqual(fabric["facts"]["year_built"]["status"], "Estimated")

    def test_a_rule_that_states_weaker_evidence_keeps_it(self):
        document = dict(
            rules=[dict(id="late-block", when=dict(wall=["panel"]), family="panel", evidence="Estimated")],
            eras=[dict(id="late", **{"from": 1960})],
        )
        entries = supplied(props(), wall="panel", year_built=1972)
        self.assertEqual(decide(document, entries)["evidence"], "Estimated")
        # And one that reads the year takes its status.
        document["rules"] = [dict(id="late-block", when=dict(era=["late"]), family="panel", evidence="Observed")]
        entries = supplied(props(), year_built=1972, status=dict(year_built="Derived"))
        self.assertEqual(decide(document, entries)["evidence"], "Derived")

    def test_a_renovated_residential_block_is_a_rendered_block(self):
        entries = supplied(props(), renovated=True, renovated_year=2016, status=dict(renovated="Estimated"))
        fabric = decide(entries=entries, floors=5)
        self.assertEqual((fabric["family"], fabric["rule"], fabric["evidence"]), ("rendered", "renovated-block", "Estimated"))
        self.assertEqual(fabric["roof"], "flat")
        self.assertEqual(fabric["facts"]["renovated_year"]["value"], 2016)
        self.assertEqual(decide(entries=entries, height=12)["rule"], "renovated-block-tall")
        # A renovated block hides panel joints and a mapped wall: it is rendered whatever its wall.
        for wall in ("panel", "brick"):
            both = supplied(props(), renovated=True, wall=wall, status=dict(renovated="Estimated"))
            self.assertEqual(decide(entries=both, floors=5)["family"], "rendered", wall)
        # Observed state: the rule's own Derived evidence is the weaker one.
        observed = supplied(props(), renovated=True)
        self.assertEqual(decide(entries=observed, floors=5)["evidence"], "Derived")

    def test_a_renovated_house_a_low_building_or_one_not_renovated_is_unchanged(self):
        renovated = supplied(props(), renovated=True)
        self.assertEqual(decide(entries=renovated, kind="house", height=12, floors=4)["rule"], "fallback-brick")
        self.assertEqual(decide(entries=renovated, height=6, floors=2)["rule"], "fallback-brick")
        self.assertEqual(decide(entries=supplied(props(), renovated=False), floors=5)["rule"], "fallback-brick")
        self.assertEqual(decide(floors=5)["rule"], "fallback-brick")

    def test_a_city_rule_reads_finish_and_renovated(self):
        document = dict(
            rules=[
                dict(id="rendered-lot", when=dict(finish=["plaster"], renovated=[False]), family="plaster", evidence="Observed"),
                dict(id="never-renovated", when=dict(not_renovated=[True], wall=["block"]), family="hall", evidence="Estimated"),
            ]
        )
        both = supplied(props(), finish="render", renovated=False)
        self.assertEqual(decide(document, both)["rule"], "rendered-lot")
        block = supplied(props(), wall="block")
        self.assertEqual(decide(document, block)["rule"], "never-renovated")
        # A building with no supplied fact has no finish and no renovated state: the conditions fail.
        self.assertEqual(decide(document)["rule"], "fallback-brick")

    def test_an_unknown_wall_value_is_kept_and_matches_no_built_in_rule(self):
        entries = supplied(props(), wall="sandstone")
        fabric = decide(entries=entries)
        self.assertEqual(fabric["rule"], "fallback-brick")
        self.assertEqual(fabric["facts"]["wall"]["value"], "sandstone")

    def test_a_supplied_wood_wall_and_a_timber_spelling_read_alike(self):
        self.assertEqual(decide(entries=supplied(props(), wall="timber"))["rule"], "wall-wood")

    def test_facts_that_stand_are_recorded_and_only_those(self):
        mapped = props(finish=dict(wall_material="brick"))
        entries = supplied(mapped, wall="panel", year_built=1972, status=dict(wall="Estimated"))
        fabric = decide(entries=entries, finish=dict(wall_material="brick"))
        self.assertEqual(list(fabric["facts"]), ["year_built"])
        self.assertNotIn("facts", decide(finish=dict(wall_material="brick")))
        self.assertNotIn("facts", fabric_decision("mixed", props()))

    def test_rendered_is_a_known_family_with_a_flat_roof(self):
        self.assertIn("rendered", FAMILIES)
        self.assertEqual(DEFAULT_ROOFS["rendered"], "flat")
        document = dict(
            variants={"renovated-block": dict(family="rendered", label="Renovated block", palette=["#e0d4b0"])},
            rules=[dict(id="mid-block", when=dict(renovated=[True]), variant="renovated-block", evidence="Estimated")],
        )
        fabric = decide(document, supplied(props(), renovated=True), floors=5)
        self.assertEqual((fabric["family"], fabric["variant"], fabric["roof"]), ("rendered", "renovated-block", "flat"))
        self.assertEqual(fabric["wall_color"], "#e0d4b0")

    def test_decisions_without_facts_are_the_same_with_an_empty_supply(self):
        profile = load_profile()
        for kind, height, area in (("apartments", 15, 400), ("retail", 5, 100), ("house", 6, 90)):
            plain = profile.decide(None, "mixed", props(kind, height, area), None, "b-1")
            self.assertEqual(plain, profile.decide(None, "mixed", props(kind, height, area), None, "b-1", {}))
            self.assertNotIn("facts", plain)


class Metrics(unittest.TestCase):
    def features(self):
        walls = [
            decide(entries=supplied(props(), wall="panel", floors=5)),
            decide(entries=supplied(props(), wall="panel", floors=5, status=dict(wall="Estimated"))),
            decide(entries=supplied(props(), renovated=True, status=dict(renovated="Estimated")), floors=5),
            decide(),
        ]
        return [dict(id=f"b-{i}", properties=dict(fabric=f)) for i, f in enumerate(walls)]

    def test_metrics_count_buildings_per_supplied_fact_and_status(self):
        counts = fabric_metrics(self.features())
        self.assertEqual(
            counts["fabric_facts"],
            dict(
                wall=dict(Observed=1, Estimated=1),
                floors=dict(Observed=2),
                renovated=dict(Estimated=1),
            ),
        )

    def test_metrics_have_no_facts_key_without_facts(self):
        self.assertNotIn("fabric_facts", fabric_metrics([dict(properties=dict(fabric=decide()))]))

    def test_the_review_reports_facts_and_records(self):
        features = self.features()
        records = dict(records=9, matched=6, unmatched=1, ambiguous=1, outside=1, own_architecture=0)
        result = fabric_review.report(features, records)
        self.assertEqual(result["facts"]["wall"], dict(Observed=1, Estimated=1))
        text = fabric_review.render(result)
        self.assertIn("wall Observed 1, Estimated 1", text)
        self.assertIn("Fact records: 9 in the file, 6 matched, 1 unmatched, 1 ambiguous, 1 outside the area", text)
        self.assertNotIn("Supplied facts", fabric_review.render(fabric_review.report([])))


class TownFacts(CityCommands):
    """A facts file on the fictional town of docs/BUILD.md: matched by id and by point, rebuilt from the cache."""

    def project(self, records=None, rules=None):
        folder = self.root / "town"
        folder.mkdir()
        xml, self.ids = town_osm()
        (folder / "district.osm").write_text(xml)
        records = records() if callable(records) else records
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
        if records is not None:
            config["building_facts_file"] = "facts.json"
            (folder / "facts.json").write_text(json.dumps(self.document(records)))
        if rules is not None:
            config["building_fabric_file"] = "fabric.json"
            (folder / "fabric.json").write_text(json.dumps(rules))
        (folder / "area.json").write_text(json.dumps(config))
        return folder / "area.json"

    @staticmethod
    def document(records):
        return dict(version=1, sources=SOURCES, records=records)

    @staticmethod
    def point(x, y):
        metre = 1 / 111320
        return dict(lon=x * metre, lat=y * metre)

    def standard(self):
        """Records for a few buildings: the tower by a point, the slab and the plain lot by id."""
        return [
            record(**self.point(110, 110), wall="panel", year_built=1972),
            record(id=self.ids["slab"], renovated=True, renovated_year=2016, year_built=1968, status=dict(renovated="Estimated")),
            record(id=self.ids["plain"], wall="panel", floors=4, status=dict(wall="Estimated")),
            record(**self.point(0, 0), wall="brick"),  # in no footprint
            record(**self.point(900, 900), wall="brick"),  # outside the area
        ]

    def built(self):
        scene = json.loads((self.output / "lindenmere" / "scene.json").read_text())
        return scene, {f["id"]: f for f in scene["buildings"]["features"]}

    def test_a_facts_file_feeds_the_rules_and_the_scene_keeps_what_was_used(self):
        self.build(self.project(records=self.standard))
        scene, buildings = self.built()
        fabric = lambda name: buildings[self.ids[name]]["properties"]["fabric"]  # noqa: E731
        tower = fabric("tower")
        self.assertEqual((tower["family"], tower["rule"], tower["evidence"]), ("panel", "wall-panel", "Observed"))
        self.assertEqual(tower["facts"]["wall"], dict(value="panel", status="Observed", source="survey"))
        slab = fabric("slab")
        self.assertEqual((slab["family"], slab["rule"], slab["evidence"], slab["roof"]), ("rendered", "renovated-block", "Estimated", "flat"))
        self.assertEqual(slab["facts"]["renovated_year"]["value"], 2016)
        plain = fabric("plain")
        self.assertEqual((plain["rule"], plain["evidence"]), ("wall-panel", "Estimated"))
        self.assertEqual(plain["facts"]["floors"]["value"], 4)
        # The year goes where the engine and the game read it, with its status and source.
        props_ = buildings[self.ids["tower"]]["properties"]
        self.assertEqual((props_["year_built"], props_["year_built_status"]), (1972, "Observed"))
        self.assertEqual(props_["year_source"], "https://example.org/survey")
        # A building without a record has no facts and keeps its own year source.
        self.assertNotIn("facts", fabric("shop"))
        row = buildings[self.ids["row0"]]["properties"]
        self.assertEqual(row["year_built"], 1925)
        self.assertNotIn("year_built_status", row)
        self.assertTrue(row["year_source"].startswith("https://www.openstreetmap.org/"))
        # Counts, per fact and status, and what became of the records.
        metrics = scene["metrics"]["buildings"]
        self.assertEqual(metrics["fabric_facts"]["wall"], dict(Observed=1, Estimated=1))
        self.assertEqual(metrics["fabric_facts"]["year_built"], dict(Observed=2))
        self.assertEqual(
            metrics["fabric_fact_records"],
            dict(records=5, matched=3, unmatched=1, ambiguous=0, outside=1, buildings=3, own_architecture=0),
        )
        self.assertIn(dict(name="Lindenmere survey", url="https://example.org/survey", license="CC0", date="2026-12-01"), scene["sources"])

    def test_a_town_without_a_facts_file_has_no_trace_of_one(self):
        self.build(self.project())
        scene, buildings = self.built()
        self.assertNotIn(b"fabric_fact", json.dumps(scene).encode())
        self.assertFalse(any("facts" in f["properties"].get("fabric", {}) for f in buildings.values()))
        self.assertFalse(any("year_built_status" in f["properties"] for f in buildings.values()))

    def test_an_empty_facts_file_changes_no_decision(self):
        self.build(self.project())
        _, plain = self.built()
        config = self.project_again(records=[])
        self.build(config)
        _, empty = self.built()
        self.assertEqual(
            {k: v["properties"] for k, v in plain.items()}, {k: v["properties"] for k, v in empty.items()}
        )

    def project_again(self, records):
        """The same town with a facts file added to its configuration."""
        folder = self.root / "town"
        config = json.loads((folder / "area.json").read_text())
        config["building_facts_file"] = "facts.json"
        (folder / "facts.json").write_text(json.dumps(self.document(records)))
        (folder / "area.json").write_text(json.dumps(config))
        return folder / "area.json"

    def test_the_facts_file_is_a_cache_dependency_of_the_fabric_stage(self):
        config = self.project(records=self.standard)
        self.build(config)
        first = (self.output / "lindenmere" / "scene.json").read_bytes()
        self.build(config)
        self.assertEqual((self.output / "lindenmere" / "scene.json").read_bytes(), first)
        self.assertEqual(json.loads((self.output / "lindenmere" / "stages.json").read_text())["runs"], 0)
        files = {
            name
            for deps in self.cache.rglob("architecture/*/*.deps.json")
            for name in json.loads(deps.read_text())["files"]
        }
        self.assertIn("config:facts.json", files)
        # Editing the facts file reruns the architecture stage and changes the decision.
        edited = self.document(self.standard())
        edited["records"][1]["renovated"] = False
        edited["records"][1].pop("renovated_year")
        (config.parent / "facts.json").write_text(json.dumps(edited))
        self.build(config)
        stages = json.loads((self.output / "lindenmere" / "stages.json").read_text())
        self.assertGreaterEqual(stages["runs"], 1)
        _, buildings = self.built()
        self.assertEqual(buildings[self.ids["slab"]]["properties"]["fabric"]["rule"], "fallback-brick")

    def test_a_broken_facts_file_stops_the_build_naming_the_record(self):
        config = self.project(records=[dict(wall="brick")])
        self.assertIn("records[0]", self.build(config, success=False))

    def test_fabric_review_prints_the_facts_and_the_records(self):
        self.build(self.project(records=self.standard))
        text = self.cli("fabric-review", self.output / "lindenmere" / "scene.json")
        self.assertIn("Supplied facts (buildings per status): year_built Observed 2", text)
        self.assertIn("wall Observed 1, Estimated 1", text)
        self.assertIn(
            "Fact records: 5 in the file, 3 matched, 1 unmatched, 0 ambiguous, 1 outside the area, 0 on buildings with their own model",
            text,
        )

    def test_the_preview_the_business_signs_read_applies_the_facts_too(self):
        config_path = self.project(records=self.standard)
        config = json.loads(config_path.read_text())
        scene = SimpleNamespace(
            config=dict(config, _directory=str(config_path.parent)),
            bbox=tuple(config["bbox"]),
            reference=lambda name: config_path.parent / name,
        )
        buildings = dict(
            type="FeatureCollection",
            features=[
                dict(
                    id="lot",
                    geometry=mapping(box(0.0001, 0.0001, 0.0002, 0.0002)),
                    properties=props("apartments", 15, 400, floors=5, use="residential"),
                )
            ],
        )
        config["building_facts_file"] = "facts.json"
        (config_path.parent / "facts.json").write_text(
            json.dumps(self.document([record(id="lot", renovated=True)]))
        )
        scene.config = dict(config, _directory=str(config_path.parent))
        self.assertEqual(fabric_preview(scene, buildings)(buildings["features"][0])["family"], "rendered")


class Refine(unittest.TestCase):
    """The `fabric` refine pass reads the same facts file."""

    def scene(self):
        features = [
            dict(id="lot", geometry=mapping(box(0, 0, 0.0002, 0.0002)),
                 properties=dict(props("apartments", 15, 400, floors=5, use="residential"), fabric=dict(family="brick", context="mixed", roof="flat"))),
            dict(id="gone", geometry=mapping(box(0.001, 0, 0.0012, 0.0002)),
                 properties=dict(props("apartments", 15, 400, floors=5, use="residential"), fabric=dict(family="brick", context="mixed", roof="flat"))),
            dict(id="model", geometry=mapping(box(0.002, 0, 0.0022, 0.0002)),
                 properties=dict(props("apartments", 15, 400, floors=5, use="residential"), fabric=dict(family="brick", context="mixed", roof="flat"))),
        ]
        return dict(bbox=[0, 0, 0.003, 0.003], buildings=dict(type="FeatureCollection", features=features),
                    architecture=[dict(target="model")], metrics=dict(buildings={}))

    def test_the_pass_decides_again_with_the_facts_and_logs_the_records(self):
        facts = facts_of(
            record(id="lot", renovated=True, renovated_year=2016, year_built=1972, status=dict(renovated="Estimated")),
            record(lon=0.0011, lat=0.0001, wall="panel"),
            record(id="model", wall="panel"),
            record(lon=0.0027, lat=0.0027, wall="panel"),  # in the district, in no footprint
            record(lon=1.0, lat=1.0, wall="panel"),  # another district
        )
        scene = self.scene()
        with tempfile.TemporaryDirectory() as directory:
            rules = Path(directory) / "rules.json"
            rules.write_text("{}")
            log = refine(scene, rules, window="block", facts=facts)
            again = json.loads(json.dumps(scene))
            second = refine(again, rules, window="block", facts=facts)
        by_id = {f["id"]: f["properties"] for f in scene["buildings"]["features"]}
        self.assertEqual(by_id["lot"]["fabric"]["family"], "rendered")
        self.assertEqual(by_id["lot"]["fabric"]["facts"]["renovated_year"]["value"], 2016)
        self.assertEqual((by_id["lot"]["year_built"], by_id["lot"]["year_built_status"]), (1972, "Observed"))
        self.assertEqual((by_id["gone"]["fabric"]["rule"], by_id["gone"]["fabric"]["family"]), ("wall-panel", "panel"))
        self.assertEqual(by_id["model"]["fabric"]["family"], "brick")  # kept: an architecture model replaced it
        self.assertEqual(
            log["facts"], dict(records=5, matched=3, unmatched=1, ambiguous=0, outside=1, buildings=3, own_architecture=1)
        )
        self.assertEqual(log["kept"], dict(model=1))
        self.assertEqual(scene["metrics"]["buildings"]["fabric_fact_records"], log["facts"])
        self.assertEqual(scene["metrics"]["buildings"]["fabric_facts"]["wall"], dict(Observed=1))
        # Running the pass over its own result changes nothing.
        self.assertEqual(second["changed"], {})
        self.assertEqual(json.loads(json.dumps(again)), json.loads(json.dumps(scene)))

    def test_without_facts_the_pass_is_unchanged(self):
        scene = self.scene()
        with tempfile.TemporaryDirectory() as directory:
            rules = Path(directory) / "rules.json"
            rules.write_text("{}")
            log = refine(scene, rules, window="block")
        self.assertNotIn("facts", log)
        self.assertFalse(any("facts" in f["properties"]["fabric"] for f in scene["buildings"]["features"]))


if __name__ == "__main__":
    unittest.main()
