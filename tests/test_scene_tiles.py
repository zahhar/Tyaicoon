# SPDX-License-Identifier: GPL-3.0-or-later
import json
import math
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from shapely.geometry import Point, shape

from harness import scene_tiles as tiles
from harness.context import ROOT

ORIGIN = [5.0, 53.0]
FRAME = tiles.Frame(ORIGIN)


def at(x, z):
    return list(FRAME.unproject(x, z))


def feature(fid, geometry, **props):
    return {"type": "Feature", "id": fid, "geometry": geometry, "properties": props}


def line(*points, **props):
    return {"type": "LineString", "coordinates": [at(*p) for p in points]}


def square(x0, z0, x1, z1):
    ring = [at(x0, z0), at(x1, z0), at(x1, z1), at(x0, z1), at(x0, z0)]
    return {"type": "Polygon", "coordinates": [ring]}


def point(x, z):
    return {"type": "Point", "coordinates": at(x, z)}


def synthetic():
    west, north = at(-50, -50)
    east, south = at(1450, 950)
    rows, columns = 21, 31
    terrain = dict(
        bbox=[west, south, east, north],
        rows=rows,
        columns=columns,
        datum="test",
        source="synthetic",
        elevations=[
            100 + 0.37 * c + 0.11 * r * r + (c * r % 7) * 0.05 for r in range(rows) for c in range(columns)
        ],
    )
    buildings = [
        feature(
            "b-centroid-1",
            square(480, 100, 560, 160),
            height_m=10,
            height_status="Observed",
            height_method="m",
            name="Spanning house",
            fabric={"family": "brick", "context": "x"},
            footprint_area_m2=4800,
        ),
        feature(
            "b-roof", square(1100, 100, 1120, 120), height_m=8, height_status="Estimated", height_method="m"
        ),
        feature(
            "b-arch", square(200, 700, 220, 720), height_m=8, height_status="Estimated", height_method="m"
        ),
    ]
    geography = [
        feature(
            "road-a",
            line((100, 100), (900, 100)),
            kind="road",
            highway="primary",
            width=8,
            maxspeed="50",
            name="A street",
            osmId=11,
            sourceUrl="https://example.org/a",
            attribution="OSM",
            sourceTimestamp="2026-01-01",
        ),
        feature("road-b", line((900, 100), (900, 400)), kind="road", highway="secondary"),
        feature("road-near", line((520, 120), (540, 120)), kind="road"),
        feature("path-near", line((505, 20), (505, 35)), kind="path", highway="footway"),
        feature("path-far", line((700, 300), (720, 300)), kind="path", name="Far path", osmId=12),
        feature(
            "deck",
            line((1300, 600), (1320, 600)),
            kind="bridge",
            structure="centerline",
            name="Deck bridge",
            deck_axis=[at(1300, 600), at(1320, 600)],
        ),
        feature("deck-way", line((800, 600), (1300, 600)), kind="path", deck_outline_id="deck"),
        feature(
            "deck-stair",
            line((100, 900), (1300, 610)),
            kind="path",
            highway="steps",
            deck_stair={"target": "deck", "top_at_start": False, "steps": 10},
        ),
        feature(
            "deck-outline",
            square(1290, 590, 1330, 610),
            kind="bridge",
            structure="deck-outline",
            name="Deck bridge",
        ),
        feature(
            "named-centerline",
            line((1310, 495), (1310, 640)),
            kind="bridge",
            structure="centerline",
            name="Deck bridge",
        ),  # first vertex in tile (2, 0), within 50 m of the outline
        feature(
            "far-namesake",
            line((400, 800), (420, 800)),
            kind="bridge",
            structure="centerline",
            name="Deck bridge",
        ),  # same name 900 m away: not part of the deck group
        feature(
            "ramp",
            line((100, 400), (1110, 110)),
            kind="road",
            roof_access={"target": "b-roof", "descending": False, "level": 1},
        ),
        feature("memorial", point(700, 900), kind="memorial", name="Not a bridge"),
        feature(
            "osm-way-77-bridge-0",
            square(1290, 640, 1330, 660),
            kind="bridge",
            structure="deck-outline",
            name="Railing bridge",
        ),
        feature(
            "osm-way-78-bridge-0",
            square(980, 300, 1020, 320),
            kind="bridge",
            structure="deck-outline",
            name="Border bridge",
        ),
        feature("tree-geo", point(10, 10), kind="tree", species="Tilia"),
        feature("regulated", point(20, 20), kind="regulated", code="X"),
    ]
    vegetation = [
        feature(
            "tree-1",
            point(499.9, 10),
            kind="tree",
            form="broad",
            height_m=9,
            species="Acer",
            sourceUrl="https://example.org/t",
            leafType="broadleaved",
        )
    ]
    land_cover = [
        feature("lc-span", square(400, 400, 600, 450), cover="grass", sourceUrl="https://example.org/lc"),
        feature("lc-touch", square(0, 0, 500, 40), cover="sand"),
    ]
    architecture = [
        {
            "target": "b-arch",
            "origin": at(950, 700),
            "parts": [{"kind": "box", "center": [0, 1, 0], "size": [1, 2, 1], "color": "#fff"}],
            "name": "Remote spec",
            "sources": ["s"],
            "evidence": "e",
        },
        {
            "target": "memorial",
            "origin": at(700, 900),
            "parts": [],
            "name": "Sculpture",
            "monument_deck": "deck-outline",
            "monument": {"observed": 1},
        },
    ]
    head = {"bearing": 90, "kelvin": 3000, "role": "roadway"}
    lamps = [
        feature(
            "lamp-rail",
            point(990, 650),
            kind="street_lighting",
            style="railing",
            height=1.0,
            heads=[head],
            streetBearing=0,
            bridgeOutline=77,
            designation="INDIVTILT",
            positionEvidence="Observed",
            constructionId="c-1",
        ),
        feature(
            "lamp-in-deck",
            point(1010, 310),
            kind="street_lighting",
            style="pendant",
            height=8,
            heads=[head],
            streetBearing=0,
            positionEvidence="Observed",
        ),
        feature(
            "lamp-edge",
            point(1010, 100),
            kind="street_lighting",
            style="bowl",
            height=8,
            heads=[dict(head, mountHeight=7.5)],
            streetBearing=0,
            material="steel",
            heightEvidence="Estimated",
        ),
        feature(
            "lamp-far",
            point(1400, 900),
            kind="street_lighting",
            style="unresolved-mount",
            height=8,
            heads=[],
            streetBearing=0,
            buildingConflict="b-x",
        ),
    ]
    return dict(
        version=1,
        title="Synthetic",
        bbox=[west, south, east, north],
        street_lighting={"type": "FeatureCollection", "version": 1, "features": lamps},
        buildings={"type": "FeatureCollection", "features": buildings},
        geography={"type": "FeatureCollection", "features": geography},
        vegetation={"type": "FeatureCollection", "features": vegetation},
        land_cover={"type": "FeatureCollection", "features": land_cover},
        architecture=architecture,
        terrain=terrain,
        sources=[{"url": "https://example.org"}],
        landmarks=[{"id": "l"}],
        metrics={"m": 1},
        monument_views=[{"id": "mv", "monument_deck": "deck-outline"}],
    )


def export(scene, directory, origin=ORIGIN):
    return tiles.export([tiles.Source(scene, 0, scene["title"])], directory, origin)


def by_feature(directory):
    manifest, loaded = tiles.load_bundle(directory)
    where, context = {}, {}
    for entry, render, _ in loaded:
        cell = (entry["column"], entry["row"])
        for section in tiles.FEATURE_SECTIONS:
            records = render.get(section) or []
            if section in tiles.MERGED_SECTIONS:
                records = records["members"] if records else []
            for f in records:
                where.setdefault(f["id"], []).append(cell)
        for spec in render["architecture"]:
            where.setdefault("spec:" + spec["target"], []).append(cell)
        context[cell] = {f["id"] for f in render["context"]}
    return manifest, loaded, where, context


class AllowList(unittest.TestCase):
    def test_split_merge_nested(self):
        props = {
            "fabric": {"family": "a", "context": "b"},
            "finish": {},
            "roof_plan": {"evidence": "x"},
            "name": "n",
            "height_m": 3,
        }
        render, rest = tiles.split(props, tiles.ALLOW_TREES["buildings"])
        self.assertEqual(render, {"fabric": {"family": "a"}, "finish": {}, "height_m": 3})
        self.assertEqual(rest, {"fabric": {"context": "b"}, "roof_plan": {"evidence": "x"}, "name": "n"})
        self.assertEqual(tiles.merge(render, rest), props)


class AirfieldObjectRows(unittest.TestCase):
    """The `airfield_objects` layer: compact rows owned by the square the object stands in, towers and masts also in a
    far set, joined back losslessly (docs/SCENES.md)."""

    def scene(self, rows=None):
        from harness import airfield_objects as ao

        scene = synthetic()
        rows = rows if rows is not None else [
            ["tower-n1", *at(300, 300), 0, 90.0, 30.0, 6.0, 9.0, 0, 0],                 # the far set
            ["mast-a0-1", *at(320, 340), 3, 0.0, 25.0, 4, None, 3, 2],                  # the far set
            ["gpu-w1", *at(100, 100), 8, 0.0, None, None, None, 3, 3],
            ["gpu-w2", *at(110, 100), 8, 0.0, None, None, None, 3, 3],
            ["fence-w9-0", *at(600, 100), 4, 80.0, 24.0, 2.4, None, 0, 2],
            ["bus-w3", *at(700, 650), 10, 90.0, None, None, None, 3, 3],
            ["bowser-far", *at(-900, -900), 9, 0.0, None, None, None, 3, 3],            # no tile there
        ]
        scene["airfield_objects"] = dict(version=1, columns=list(ao.COLUMNS), kinds=list(ao.KINDS), params={},
                                         statuses=list(ao.STATUSES), rows=rows)
        return scene

    def test_rows_go_to_their_tile_the_far_set_to_the_manifest_and_the_tiles_join_back(self):
        from harness.validation import verify

        scene = self.scene()
        with tempfile.TemporaryDirectory() as directory:
            manifest = export(scene, directory)
            verify(directory, scene)
            block = manifest["airfield_objects"]
            self.assertNotIn("rows", block)
            self.assertEqual((block["count"], block["unplaced"]), (7, 1))
            self.assertEqual(sorted(r[0] for r in block["far"]), ["mast-a0-1", "tower-n1"])
            self.assertGreater(block["farBytes"], 0)
            self.assertEqual(manifest["totals"]["airfield_objects"], 7)
            self.assertIn("airfield_objects", manifest["layers"]["tiled"])
            self.assertIn("1 outside every tile", tiles.summary(manifest))
            seen = {}
            for entry, render, _ in tiles.load_bundle(directory)[1]:
                rows = render.get("airfield_objects", [])
                self.assertEqual(entry["counts"].get("airfield_objects", 0), len(rows))
                for row in rows:
                    self.assertEqual(tiles.Frame(ORIGIN, manifest["tile_size_m"]).cell(row[1], row[2]), (entry["column"], entry["row"]))
                    seen[row[0]] = (entry["column"], entry["row"])
            self.assertEqual(set(seen), {"gpu-w1", "gpu-w2", "fence-w9-0", "bus-w3"})
            self.assertEqual(seen["gpu-w1"], seen["gpu-w2"])
            joined = tiles.reassemble_rows(directory)["airfield_objects"]
            self.assertEqual(joined, {row[0]: row for row in scene["airfield_objects"]["rows"]})
            _, features, _ = tiles.reassemble(directory)
            self.assertNotIn("airfield_objects", features)

    def test_a_row_in_two_overlapping_windows_is_one_row(self):
        from harness.airfield_objects import dedupe_rows

        rows = self.scene()["airfield_objects"]["rows"]
        self.assertEqual(dedupe_rows(rows + [list(r) for r in rows[2:5]]), sorted(rows, key=lambda r: str(r[0])))

    def test_a_scene_without_objects_has_no_trace_of_them(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest = export(synthetic(), directory)
            self.assertNotIn("airfield_objects", manifest)
            self.assertNotIn("airfield_objects", manifest["totals"])
            self.assertNotIn("airfield_objects", manifest["layers"]["tiled"])
            self.assertNotIn("airfield_objects", json.dumps(manifest))
            self.assertNotIn("airfield objects", tiles.summary(manifest))
            self.assertTrue(all("airfield_objects" not in e["counts"] for e in manifest["tiles"]))

    def test_a_changed_row_is_caught_by_the_round_trip_check(self):
        from harness.validation import verify

        scene = self.scene()
        with tempfile.TemporaryDirectory() as directory:
            export(scene, directory)
            scene["airfield_objects"]["rows"][2][4] = 45.0
            with self.assertRaisesRegex(ValueError, "Tile round trip changed airfield_objects"):
                verify(directory, scene)

    def test_rebuild_is_byte_identical(self):
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            export(self.scene(), a)
            export(self.scene(), b)
            for path in sorted(Path(a).rglob("*")):
                if path.is_file():
                    self.assertEqual(path.read_bytes(), (Path(b) / path.relative_to(a)).read_bytes(), path.name)

class VariantLook(unittest.TestCase):
    """What the game draws up close is read from the render file only, so a look that a fabric variant or the city
    defaults chose has to be on the render side of the split."""

    def test_a_variants_wall_colour_reaches_the_render_file(self):
        feature = dict(
            type="Feature",
            id="way/1",
            geometry=dict(type="Point", coordinates=[0, 0]),
            properties=dict(
                height_m=9,
                fabric=dict(family="shopfront", roof="hipped", context="mixed", rule="variant-row", wall_color="#c46a4f"),
            ),
        )
        render, rest = tiles.split_feature("buildings", feature)
        self.assertEqual(render["properties"]["fabric"], dict(family="shopfront", roof="hipped", wall_color="#c46a4f"))
        self.assertEqual(rest["properties"]["fabric"], dict(context="mixed", rule="variant-row"))
        self.assertEqual(tiles.merge_feature(render, rest), feature)


class AirfieldLightRows(unittest.TestCase):
    """The `airfield_lights` layer is compact rows, owned by the square the light stands in (docs/SCENES.md)."""

    COLUMNS = ["id", "lon", "lat", "kind", "bearing", "fwd", "back", "angle", "status", "angleStatus"]

    def scene(self):
        scene = synthetic()
        spots = [(100, 100), (110, 100), (600, 100), (700, 650), (1200, 100)]
        rows = [[f"tdz-{i}", *at(x, z), 3, 90.0, 1, 2, None, 2, None] for i, (x, z) in enumerate(spots)]
        rows.append(["papi-0", *at(300, 300), 7, 0.0, 0, 1, 3.5, 0, 1])               # the far set, not a tile
        rows.append(["tdz-far", *at(-900, -900), 3, 90.0, 1, 1, None, 2, None])      # no tile there
        scene["airfield_lights"] = dict(version=1, columns=self.COLUMNS, kinds=["rwe", "rwc", "rwt", "tdz", "txe", "txc", "als", "papi"],
                                        colours=["none", "white", "yellow", "red", "green", "blue"],
                                        statuses=["Observed", "Derived", "Estimated"], rows=rows)
        return scene

    def test_rows_go_to_the_tile_of_their_square_and_join_back_losslessly(self):
        from harness.validation import verify

        scene = self.scene()
        with tempfile.TemporaryDirectory() as directory:
            manifest = export(scene, directory)
            verify(directory, scene)                                   # the round trip, rows included
            self.assertNotIn("rows", manifest["airfield_lights"])
            self.assertEqual(manifest["airfield_lights"]["count"], 7)
            self.assertEqual(manifest["airfield_lights"]["unplaced"], 1)
            self.assertGreater(manifest["airfield_lights"]["farBytes"], 0)
            self.assertIn("1 outside every tile", tiles.summary(manifest))
            self.assertEqual(manifest["airfield_lights"]["columns"], self.COLUMNS)
            self.assertEqual(manifest["totals"]["airfield_lights"], 7)
            self.assertIn("airfield_lights", manifest["layers"]["tiled"])
            by_cell = {}
            for entry, render, _ in tiles.load_bundle(directory)[1]:
                rows = render.get("airfield_lights", [])
                self.assertEqual(entry["counts"].get("airfield_lights", 0), len(rows))
                for row in rows:
                    self.assertEqual(tiles.Frame(ORIGIN, manifest["tile_size_m"]).cell(row[1], row[2]), (entry["column"], entry["row"]))
                    by_cell[row[0]] = (entry["column"], entry["row"])
            self.assertEqual(by_cell["tdz-0"], by_cell["tdz-1"])
            self.assertNotEqual(by_cell["tdz-0"], by_cell["tdz-4"])
            self.assertEqual(set(by_cell), {f"tdz-{i}" for i in range(5)})            # the PAPI unit is in the manifest only
            self.assertEqual([r[0] for r in manifest["airfield_lights"]["far"]], ["papi-0"])
            self.assertIn("tdz-far", json.loads((Path(directory) / manifest["unplaced"]["file"]).read_text())["airfield_lights"])
            joined = tiles.reassemble_rows(directory)["airfield_lights"]
            self.assertEqual(joined, {row[0]: row for row in scene["airfield_lights"]["rows"]})
            _, features, _ = tiles.reassemble(directory)
            self.assertNotIn("airfield_lights", features)               # the feature collections are unchanged

    def test_the_far_set_and_the_tiles_together_are_the_full_set_with_no_light_twice(self):
        scene = synthetic()
        rows = []
        for i in range(40):                                    # a runway edge, a centre line, a taxiway, the touchdown zone, a PAPI
            for kind, name, step in ((0, "rwe", 60), (1, "rwc", 30), (4, "txe", 60), (3, "tdz", 20), (5, "txc", 30)):
                rows.append([f"{name}-{i}", *at(100 + step * i * 0.5, 100 + 20 * kind), kind, 90.0, 1, 1, None, 2, None])
        rows += [[f"papi-{i}", *at(400 + 9 * i, 300), 7, 0.0, 0, 1, 3.5, 0, 1] for i in range(4)]
        rows += [[f"rwt-{i}", *at(100 + 3 * i, 500), 2, 0.0, 3, 4, None, 2, None] for i in range(8)]
        scene["airfield_lights"] = dict(version=1, columns=AirfieldLightRows.COLUMNS, kinds=["rwe", "rwc", "rwt", "tdz", "txe", "txc", "als", "papi"],
                                        colours=["none", "white", "yellow", "red", "green", "blue"],
                                        statuses=["Observed", "Derived", "Estimated"], rows=rows)
        with tempfile.TemporaryDirectory() as directory:
            manifest = export(scene, directory)
            far = manifest["airfield_lights"]["far"]
            in_tiles = [row for _, render, _ in tiles.load_bundle(directory)[1] for row in render.get("airfield_lights", [])]
            ids = [r[0] for r in far] + [r[0] for r in in_tiles]
            self.assertEqual(len(ids), len(set(ids)))                                 # no light twice
            self.assertEqual(sorted(ids), sorted(r[0] for r in rows))                 # nothing lost
            kinds = {}
            for r in far:
                kinds.setdefault(r[3], 0)
                kinds[r[3]] += 1
            self.assertEqual((kinds[7], kinds[2], kinds[0]), (4, 8, 40))              # PAPI, thresholds and edge lights whole
            self.assertEqual(kinds[1], 21)                                            # every 2nd centre line light, and the last
            self.assertEqual(kinds[4], 14)                                            # every 3rd taxiway edge light
            self.assertNotIn(3, kinds)
            self.assertNotIn(5, kinds)                                                # touchdown zone and taxiway centre line stay in tiles
            self.assertEqual(tiles.reassemble_rows(directory)["airfield_lights"], {r[0]: r for r in rows})

    def test_an_airfield_far_set_is_capped_and_says_so(self):
        from harness.airfield_lights import far_set

        rows = [[f"txe-{i}", *at(i * 5, 0), 4, 90.0, 5, 5, None, 2, None] for i in range(3000)]
        rows += [[f"papi-{i}", *at(2000 + 9 * i, 90), 7, 0.0, 0, 1, 3.5, 0, 1] for i in range(4)]
        far, rest, report = far_set(rows, cap=300)
        self.assertLessEqual(len(far), 300)
        self.assertEqual(len(far) + len(rest), len(rows))
        self.assertEqual(sum(1 for r in far if r[3] == 7), 4)                         # the PAPI never thins
        self.assertGreater(report[0]["step"], 1)
        self.assertFalse(report[0]["over"])
        _, _, report = far_set(rows[-4:] + [[f"rwt-{i}", *at(2000, i * 3), 2, 0.0, 3, 4, None, 2, None] for i in range(400)], cap=100)
        self.assertTrue(report[0]["over"])                                            # whole kinds alone exceed the cap

    def test_one_far_set_per_airfield_whatever_the_number_of_windows(self):
        from harness.airfield_lights import far_set

        near = [[f"rwe-a{i}", *at(i * 60, 0), 0, 90.0, 1, 1, None, 2, None] for i in range(50)]
        distant = [[f"rwe-b{i}", *at(20000 + i * 60, 0), 0, 90.0, 1, 1, None, 2, None] for i in range(50)]
        _, _, report = far_set(near + distant, cap=60)
        self.assertEqual([r["rows"] for r in report], [50, 50])                        # two airfields, two sets, each under its cap

    def test_windows_that_overlap_light_one_fixture_once(self):
        from harness.airfield_lights import dedupe_rows

        a = ["rwe-r1-l3", *at(100, 100), 0, 90.0, 1, 1, None, 2, None]                 # rule light of one window
        b = ["rwe-n77", *at(100.4, 100.3), 0, 90.0, 1, 1, None, 0, None]               # the mapped one of the other, 0.5 m away
        c = ["txe-n5", *at(100.2, 100.1), 4, 90.0, 5, 5, None, 0, None]                # another kind: stays
        d = ["rwe-n78", *at(103, 100), 0, 90.0, 1, 1, None, 0, None]                   # 3 m away: stays
        kept = dedupe_rows([a, b, c, d])
        self.assertEqual([r[0] for r in kept], ["rwe-n77", "rwe-n78", "txe-n5"])       # Observed wins over the rule light
        self.assertEqual([r[0] for r in dedupe_rows([b, a, d, c])], [r[0] for r in kept])   # whatever the order

    def two_lamps_one_fixture(self):
        """(lights, summary, wgs84) of a fictional 900 m runway with two mapped edge lights 0.5 m apart, in the frame of
        the synthetic scene (x east, y north in metres; the scene's z runs south)."""
        from shapely.geometry import LineString

        from harness.airfield_lights import Mapped, Runway, airfield_lights

        runway = Runway("10", LineString([(100, -100), (1000, -100)]), 45, {"lit": "yes", "surface": "asphalt"})
        mapped = [Mapped("1", "rwe", [(500.0, -76.5)]), Mapped("2", "rwe", [(500.5, -76.5)]),    # the same lamp, mapped twice
                  Mapped("3", "tdz", [(300.0, -100.0)])]                                              # a light that stays in a leaf tile
        lights, summary = airfield_lights([runway], [], mapped, {}, (-50, -950, 1450, 50))
        return lights, summary, lambda x, y: at(x, -y)

    def layer_scene(self, rows, summary=None):
        scene = synthetic()
        scene["airfield_lights"] = dict(version=1, columns=self.COLUMNS, kinds=["rwe", "rwc", "rwt", "tdz", "txe", "txc", "als", "papi"],
                                        colours=["none", "white", "yellow", "red", "green", "blue"],
                                        statuses=["Observed", "Derived", "Estimated"], rows=rows)
        return scene

    def test_two_mapped_lights_within_a_metre_are_one_row_when_built_and_the_tiles_equal_the_scene(self):
        from harness.airfield_lights import dedupe_rows, encode, one_row_per_fixture
        from harness.validation import verify

        lights, summary, wgs84 = self.two_lamps_one_fixture()
        twins = [l["id"] for l in lights if l["id"] in ("rwe-n1", "rwe-n2")]
        self.assertEqual(sorted(twins), ["rwe-n1", "rwe-n2"])                       # the rules leave both mapped lights alone
        raw = encode(lights, wgs84)
        with tempfile.TemporaryDirectory() as directory:                            # the defect: the export alone removed one
            export(self.layer_scene(raw), directory)
            with self.assertRaisesRegex(ValueError, "Tile round trip changed airfield_lights"):
                verify(directory, self.layer_scene(raw))
        rows, kept, fixed = one_row_per_fixture(lights, summary, wgs84)
        self.assertEqual(len(rows), len(raw) - 1)
        self.assertEqual([r[0] for r in rows if r[0] in ("rwe-n1", "rwe-n2")], ["rwe-n1"])       # lowest id, both Observed
        self.assertEqual((fixed["count"], fixed["mapped"], fixed["rules"]), (summary["count"] - 1, 2, summary["rules"]))
        self.assertEqual(fixed["byKind"]["rwe"], summary["byKind"]["rwe"] - 1)
        self.assertEqual(fixed["dropped"]["within 1 m of the same kind"], 1)
        self.assertEqual(len(kept), len(rows))
        self.assertEqual(dedupe_rows(rows), sorted(rows, key=lambda r: str(r[0])))    # a second pass changes nothing
        scene = self.layer_scene(rows)
        with tempfile.TemporaryDirectory() as directory:
            manifest = export(scene, directory)
            verify(directory, scene)                                                 # tiled scene == monolithic scene
            self.assertEqual(manifest["airfield_lights"]["count"], len(rows))
            far = manifest["airfield_lights"]["far"]
            in_tiles = [row for _, render, _ in tiles.load_bundle(directory)[1] for row in render.get("airfield_lights", [])]
            self.assertTrue(far and in_tiles)
            self.assertEqual(sorted(r[0] for r in far + in_tiles), sorted(r[0] for r in rows))   # far set + leaf rows = the full set
            self.assertEqual(tiles.reassemble_rows(directory)["airfield_lights"], {r[0]: r for r in rows})

    def test_deduping_an_already_deduped_list_changes_nothing_whatever_the_latitude(self):
        from harness.airfield_lights import dedupe_rows

        for lat in (0.0, 38.0, 54.7, 69.0):
            rows = []
            for i in range(30):                                       # pairs 0.9 to 1.2 m apart, east-west, on one kind
                lon = 5.0 + i * 0.001
                rows.append([f"a{i}", lon, lat, 0, 90.0, 1, 1, None, 2, None])
                step = (0.9 + 0.01 * i) / (111320.0 * math.cos(math.radians(lat)))
                rows.append([f"b{i}", lon + step, lat, 0, 90.0, 1, 1, None, 2, None])
            once = dedupe_rows(rows)
            self.assertEqual(dedupe_rows(once), once, lat)
            self.assertEqual(dedupe_rows(once[::2] + once[1::2]), once, lat)
            self.assertEqual(dedupe_rows(rows[::-1]), once, lat)
            self.assertTrue(any(r[0].startswith("b") for r in once) and any(r[0].startswith("a") for r in once))

    def test_a_scene_without_lights_has_no_trace_of_them(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest = export(synthetic(), directory)
            self.assertNotIn("airfield_lights", manifest)
            self.assertNotIn("airfield_lights", manifest["totals"])
            self.assertTrue(all("airfield_lights" not in e["counts"] for e in manifest["tiles"]))
            self.assertEqual(tiles.reassemble_rows(directory), {})
            self.assertNotIn("airfield_lights", manifest["layers"]["tiled"])     # the layer index names only layers the bundle has
            self.assertNotIn("airfield_lights", json.dumps(manifest))
            self.assertNotIn("airfield lights", tiles.summary(manifest))

    def test_a_changed_row_is_caught_by_the_round_trip_check(self):
        from harness.validation import verify

        scene = self.scene()
        with tempfile.TemporaryDirectory() as directory:
            export(scene, directory)
            scene["airfield_lights"]["rows"][0][5] = 3
            with self.assertRaisesRegex(ValueError, "Tile round trip changed airfield_lights"):
                verify(directory, scene)

    def test_rebuild_with_the_same_lights_is_byte_identical(self):
        scene = self.scene()
        with tempfile.TemporaryDirectory() as a, tempfile.TemporaryDirectory() as b:
            export(scene, a)
            export(self.scene(), b)
            names = sorted(p.name for p in Path(a).iterdir())
            self.assertEqual(names, sorted(p.name for p in Path(b).iterdir()))


class AtlasAdvertising(unittest.TestCase):
    def test_supplement_respects_detailed_terrain_and_full_width_clearance(self):
        bounds = [5.27, 53.68, 5.275, 53.685]

        def ad(fid, xy, **overrides):
            return feature(
                fid,
                {"type": "Point", "coordinates": xy},
                kind="billboard",
                **(
                    {
                        "renderable": True,
                        "mount": "freestanding",
                        "width_m": 8,
                        "rotation_deg": 0,
                        "lighting": "none",
                    }
                    | overrides
                ),
            )

        def layer(*features):
            return {"type": "FeatureCollection", "version": 1, "features": list(features)}

        local = ad(
            "withheld", [5.271, 53.684], renderable=False, unresolved_reason="Local placement withheld"
        )
        # The anchor does not touch the building, but the western end of its face does.
        conflict = ad("clip", [5.2741, 53.683])
        building = feature(
            "east-wall",
            {
                "type": "Polygon",
                "coordinates": [
                    [
                        [5.27402, 53.68298],
                        [5.27408, 53.68298],
                        [5.27408, 53.68302],
                        [5.27402, 53.68302],
                        [5.27402, 53.68298],
                    ]
                ],
            },
        )
        scene = {
            "bbox": bounds,
            "terrain": {"bbox": bounds, "rows": 2, "columns": 2, "elevations": [10] * 4},
            "buildings": layer(building),
            "outdoor_advertising": layer(local),
        }
        atlas = {
            "outdoor_advertising": layer(
                ad("withheld", [5.271, 53.684]),
                conflict,
                ad("checked", [5.272, 53.683]),
                ad("outside", [5.272, 53.679]),
                ad("facade", [5.271, 53.681], mount="building"),
            )
        }
        tiles.supplement_atlas_advertising([tiles.Source(scene, 0)], atlas)
        self.assertEqual(
            scene["outdoor_advertising"]["features"], [local, atlas["outdoor_advertising"]["features"][2]]
        )
        self.assertEqual(scene["metrics"]["outdoor_advertising"]["renderable"], 1)


class Synthetic(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.scene = synthetic()
        cls.manifest = export(cls.scene, cls.temp.name)
        _, cls.loaded, cls.where, cls.context = by_feature(cls.temp.name)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_frame_axes(self):
        self.assertEqual(FRAME.cell(*at(10, 10)), (0, 0))
        self.assertEqual(FRAME.cell(*at(-10, 10)), (-1, 0))
        self.assertEqual(FRAME.cell(*at(10, 510)), (0, 1))  # z grows south
        lon, lat = at(10, 510)
        self.assertLess(lat, ORIGIN[1])

    def test_city_origin_is_bbox_centre(self):
        origin, size = tiles.city_frame("harbor")
        config = json.loads((ROOT / "examples/harbor/area.json").read_text())
        w, s, e, n = config["bbox"]
        self.assertAlmostEqual(origin[0], (w + e) / 2, places=12)
        self.assertAlmostEqual(origin[1], (s + n) / 2, places=12)
        self.assertEqual(size, 125)

    def test_assignment_rules(self):
        w = self.where
        self.assertEqual(w["b-centroid-1"], [(1, 0)])  # centroid x = 520, never clipped
        self.assertEqual(w["road-a"], [(0, 0)])  # first vertex
        self.assertEqual(w["road-b"], [(1, 0)])
        self.assertEqual(w["tree-1"], [(0, 0)])  # containing tile
        for fid in ("deck", "deck-way", "deck-stair", "deck-outline", "named-centerline"):
            self.assertEqual(w[fid], [(2, 1)], fid)  # whole bridge deck group in the deck tile
        self.assertEqual(w["far-namesake"], [(0, 1)])
        self.assertEqual(w["ramp"], [(2, 0)])  # with its target building
        self.assertEqual(w["spec:b-arch"], [(0, 1)])  # spec follows its target, not its origin
        self.assertEqual(w["spec:memorial"], [(1, 1)])
        self.assertEqual(
            sorted(w["lc-span"]), [(0, 0), (0, 1), (1, 0), (1, 1)]
        )  # intersected tiles and raster halo
        self.assertIn((0, 0), w["lc-touch"])  # owner remains present alongside halo copies
        self.assertNotIn("tree-geo", w)  # geography trees duplicate vegetation
        self.assertNotIn("regulated", w)

    def test_street_lighting(self):
        w = self.where
        self.assertEqual(
            w["lamp-rail"], [(2, 1)]
        )  # bridgeOutline 77 -> deck outline tile, not its own (1, 1)
        self.assertEqual(w["lamp-in-deck"], [(1, 0)])  # inside the deck outline whose tile is (1, 0)
        self.assertEqual(w["lamp-edge"], [(2, 0)])
        lit = {
            (e["column"], e["row"]): {f["id"] for f in r["street_lighting_context"]}
            for e, r, _ in self.loaded
        }
        self.assertIn("lamp-edge", lit[(1, 0)])  # 10 m from the tile, its footprint reaches across
        self.assertNotIn("lamp-far", lit[(1, 0)])
        self.assertNotIn("lamp-edge", lit[(2, 0)])  # own lamps are never context
        for e, render, props in self.loaded:
            for lamp in render["street_lighting"]:
                self.assertFalse(
                    {
                        "positionEvidence",
                        "constructionId",
                        "heightEvidence",
                        "buildingConflict",
                        "designation",
                    }
                    & set(lamp["properties"])
                )
            for lamp in render["street_lighting_context"]:
                self.assertIs(lamp["context"], True)
                self.assertIsInstance(lamp["order"], int)
        rail = next(p for e, r, p in self.loaded if (e["column"], e["row"]) == (2, 1))
        self.assertEqual(rail["street_lighting"]["lamp-rail"]["properties"]["designation"], "INDIVTILT")

    def test_layer_index(self):
        layers = self.manifest["layers"]
        self.assertIn("street_lighting", layers["tiled"])
        self.assertEqual(layers["global"]["monument_views"]["reason"], "camera preset")
        self.assertNotIn("tiles", layers["global"])

    def test_every_square_of_the_scene_has_a_tile(self):
        cells = {(t["column"], t["row"]) for t in self.manifest["tiles"]}
        self.assertEqual(cells, {(c, r) for c in (-1, 0, 1, 2) for r in (-1, 0, 1)})

    def test_render_and_props_split(self):
        for entry, render, props in self.loaded:
            for f in render["geography"]:
                self.assertFalse({"sourceUrl", "attribution", "sourceTimestamp"} & set(f["properties"]))
                if f["id"] == "memorial":
                    self.assertNotIn("name", f["properties"])
                if f["id"] == "road-a":
                    self.assertEqual((f["properties"]["name"], f["properties"]["osmId"]), ("A street", 11))
                if f["id"] == "path-far":
                    self.assertFalse({"name", "osmId"} & set(f["properties"]))
                if f["id"] in {"deck", "deck-outline"}:
                    self.assertEqual(f["properties"]["name"], "Deck bridge")
            if entry["column"] == 0 and entry["row"] == 0:
                self.assertEqual(
                    props["geography"]["road-a"]["properties"]["sourceUrl"], "https://example.org/a"
                )
                self.assertEqual(props["vegetation"]["tree-1"]["properties"]["leafType"], "broadleaved")
                self.assertIn("tree-geo", props["unrendered"]["geography"])
        self.assertEqual(self.manifest["monument_views"], [{"id": "mv", "monument_deck": "deck-outline"}])
        self.assertEqual(self.manifest["requires_tiles"], {"mv": [[2, 1]]})
        self.assertEqual(self.manifest["metrics"], {"m": 1})

    def test_context(self):
        near = self.context[(0, 0)]
        self.assertIn("road-b", near)  # shares the vertex (900, 100) with road-a, any distance
        self.assertIn("road-near", near)  # 20 m from road-a
        self.assertIn("path-near", near)  # 5 m from tree-1
        self.assertNotIn("path-far", near)  # 200 m away
        self.assertNotIn("road-a", near)  # own features are not context
        self.assertIn("road-a", self.context[(1, 0)])
        # A sculpture on a bridge deck in another tile gets the deck outline and its named centerline.
        self.assertTrue({"deck-outline", "deck", "named-centerline"} <= self.context[(1, 1)])
        for _, render, _ in self.loaded:
            for f in render["context"]:
                self.assertIs(f["context"], True)

    def test_round_trip(self):
        assert_round_trip(self, self.scene, self.temp.name)

    def test_deterministic(self):
        with tempfile.TemporaryDirectory() as other:
            second = export(synthetic(), other)
            self.assertEqual(second, self.manifest)
            for entry in second["tiles"]:
                for key in ("file", "props"):
                    self.assertEqual(
                        (Path(other) / entry[key]).read_bytes(),
                        (Path(self.temp.name) / entry[key]).read_bytes(),
                    )

    def test_terrain(self):
        assert_terrain(self, self.scene, self.temp.name)

    def test_order_is_scene_index(self):
        index = {
            section: {f["id"]: i for i, f in enumerate(self.scene[section]["features"])}
            for section in ("buildings", "geography", "vegetation", "land_cover")
        }
        seen = 0
        for _, render, _ in self.loaded:
            for section, ids in index.items():
                for f in render[section]:
                    self.assertEqual(f["order"], ids[f["id"]])
                    seen += 1
            for f in render["context"]:
                self.assertEqual(f["order"], index["geography"][f["id"]])
        self.assertGreater(seen, 0)


def second_district():
    west, north = at(1300, -50)
    east, south = at(2600, 700)
    rows, columns = 13, 17
    terrain = dict(
        bbox=[west, south, east, north],
        rows=rows,
        columns=columns,
        datum="test",
        source="synthetic",
        elevations=[140 - 0.9 * c + 0.4 * r + (c * r % 5) * 0.2 for r in range(rows) for c in range(columns)],
    )
    building = feature(
        "d2-house", square(1800, 200, 1820, 220), height_m=6, height_status="Estimated", height_method="m"
    )
    empty = {"type": "FeatureCollection", "features": []}
    return dict(
        version=1,
        title="Second",
        bbox=[west, south, east, north],
        terrain=terrain,
        buildings={"type": "FeatureCollection", "features": [building]},
        geography=empty,
        vegetation=empty,
        land_cover=empty,
        sources=[{"url": "https://example.org/2"}],
    )


class GeometrySettings(unittest.TestCase):
    def source(self):
        scene = synthetic()
        return [tiles.Source(scene, 0, scene["title"])]

    def test_configured_settings_reach_the_manifest(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest = tiles.export(
                self.source(),
                directory,
                ORIGIN,
                geometry={"roof_tolerance_m": 0.02, "roof_detail": "exact", "strip_tolerance_m": 0.01},
            )
            self.assertEqual(
                manifest["geometry"],
                {"roof_detail": "exact", "roof_tolerance_m": 0.02, "strip_tolerance_m": 0.01},
            )
            stored = json.loads((Path(directory) / "scene.json").read_text())
            self.assertEqual(stored["geometry"], manifest["geometry"])
            self.assertIn("geometry", stored["layers"]["global"])

    def test_landmark_tiers_reach_the_manifest_only_as_true(self):
        with tempfile.TemporaryDirectory() as directory:
            manifest = tiles.export(self.source(), directory, ORIGIN, geometry={"landmark_tiers": True})
            self.assertEqual(manifest["geometry"], {"landmark_tiers": True})
            stored = json.loads((Path(directory) / "scene.json").read_text())
            self.assertIs(stored["geometry"]["landmark_tiers"], True)
        self.assertEqual(tiles.geometry_settings({"landmark_tiers": True}), {"landmark_tiers": True})
        for value in (False, 0, 1, "true", None, [True]):
            with self.subTest(value=value), self.assertRaises(ValueError):
                tiles.geometry_settings({"landmark_tiers": value})

    def test_no_settings_means_no_block(self):
        with tempfile.TemporaryDirectory() as directory:
            for value in (None, {}):
                self.assertNotIn("geometry", tiles.export(self.source(), directory, ORIGIN, geometry=value))

    def test_unknown_or_invalid_settings_are_refused(self):
        for block in (
            {"roof_detail": "grid2"},
            {"roofs": "exact"},
            {"roof_tolerance_m": 0},
            {"roof_tolerance_m": True},
            {"strip_tolerance_m": 0},
            {"strip_tolerance_m": -0.01},
            {"strip_tolerance_m": True},
            {"strip_tolerance_m": "0.01"},
            ["roof_detail"],
        ):
            with self.subTest(block=block), self.assertRaises(ValueError):
                tiles.geometry_settings(block)


class Origin(unittest.TestCase):
    def test_duplicate_cover_fragments_are_unioned_across_districts(self):
        first, second = synthetic(), second_district()
        first["land_cover"]["features"].append(
            feature("shared-cover", square(1200, 100, 1450, 200), cover="meadow")
        )
        second["land_cover"]["features"].append(
            feature("shared-cover", square(1400, 100, 1700, 200), cover="meadow")
        )
        with tempfile.TemporaryDirectory() as directory:
            tiles.export([tiles.Source(first, 0), tiles.Source(second, 1)], directory, ORIGIN)
            _, loaded = tiles.load_bundle(directory)
            fragments = [
                f for _, render, _ in loaded for f in render["land_cover"] if f["id"] == "shared-cover"
            ]
            self.assertTrue(fragments)
            merged = shape(fragments[0]["geometry"])
            self.assertTrue(merged.covers(Point(*at(1250, 150))))
            self.assertTrue(merged.covers(Point(*at(1650, 150))))
            self.assertAlmostEqual(merged.area, shape(square(1200, 100, 1700, 200)).area)

    def test_single_scene_uses_its_bbox_centre_and_city_on_request(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "scene.json"
            scene = synthetic()
            path.write_text(json.dumps(scene))
            manifest = tiles.export_path(path, Path(directory) / "scene-origin")
            w, s, e, n = scene["bbox"]
            self.assertEqual(manifest["origin"], [(w + e) / 2, (s + n) / 2])  # geometryFor's originLon/Lat
            self.assertEqual(manifest["origin_kind"], "scene")
            city = tiles.export_path(path, Path(directory) / "city-origin", origin_kind="city", city="harbor")
            self.assertEqual((city["origin"], city["origin_kind"]), (tiles.city_frame("harbor")[0], "city"))


class AtlasRoadContinuations(unittest.TestCase):
    def test_rail_with_repeated_id_continues_across_the_cut(self):
        first, second = synthetic(), second_district()
        rail = dict(kind="rail", osmType="way", osmId=93, gauge_mm=1520)
        first["geography"]["features"] = [feature("rail", line((1100, 100), (1450, 100)), **rail)]
        second["geography"]["features"] = [feature("rail", line((1300, 100), (1700, 100)), **rail)]
        second["atlas_join"] = {"continue_streets": True}
        with tempfile.TemporaryDirectory() as directory:
            tiles.export([tiles.Source(first, 0), tiles.Source(second, 1)], directory, ORIGIN)
            _, features, _ = tiles.reassemble(directory)
            tracks = features["geography"]
            continued = tracks["rail-continuation-1-0"]
            self.assertEqual(continued["properties"]["gauge_mm"], 1520)
            self.assertEqual(
                continued["geometry"]["coordinates"],
                [tracks["rail"]["geometry"]["coordinates"][-1], list(at(1700, 100))],
            )

    def test_footbridge_with_repeated_id_continues_across_the_cut(self):
        first, second = synthetic(), second_district()
        footbridge = dict(kind="bridge", highway="footway", osmType="way", osmId=93, width_m=3)
        first["geography"]["features"] = [feature("footbridge", line((1100, 100), (1450, 100)), **footbridge)]
        second["geography"]["features"] = [
            feature("footbridge", line((1300, 100), (1700, 100)), **footbridge)
        ]
        second["atlas_join"] = {"continue_streets": True}
        with tempfile.TemporaryDirectory() as directory:
            tiles.export([tiles.Source(first, 0), tiles.Source(second, 1)], directory, ORIGIN)
            _, features, _ = tiles.reassemble(directory)
            tracks = features["geography"]
            continued = tracks["footbridge-continuation-1-0"]
            self.assertEqual(continued["properties"]["width_m"], 3)
            self.assertEqual(
                continued["geometry"]["coordinates"],
                [tracks["footbridge"]["geometry"]["coordinates"][-1], list(at(1700, 100))],
            )

    def test_scoped_join_keeps_existing_shell_and_both_street_fragments(self):
        first, second = synthetic(), second_district()
        road = dict(kind="road", width=8, osmId=11, osmType="way")
        first["geography"]["features"] = [feature("road-seam", line((1100, 100), (1450, 100)), **road)]
        second["geography"]["features"] = [
            feature(
                "road-seam",
                line((2000, 100), (1300, 100)),
                **road,
                start_deck_join={"target": "other-deck"},
                end_deck_join={"target": "covered-deck"},
                plazaPavingSpans=[[0, 1]],
            )
        ]
        second["buildings"]["features"] += [feature("seam-shell", square(1430, 100, 1470, 140), height_m=10)]
        second["atlas_join"] = {
            "continue_streets": True,
            "existing_building_shells": {"seam-shell": ["b-roof"]},
        }

        with tempfile.TemporaryDirectory() as directory:
            tiles.export([tiles.Source(first, 0), tiles.Source(second, 1)], directory, ORIGIN)
            _, features, _ = tiles.reassemble(directory)
            self.assertIn("b-roof", features["buildings"])
            self.assertNotIn("seam-shell", features["buildings"])
            streets = features["geography"]
            original = streets["road-seam"]
            continuation = streets["road-seam-continuation-1-0"]
            self.assertEqual(
                original["geometry"]["coordinates"][-1], continuation["geometry"]["coordinates"][-1]
            )
            self.assertEqual(continuation["geometry"]["coordinates"][0], list(at(2000, 100)))
            self.assertIn("start_deck_join", continuation["properties"])
            self.assertNotIn("end_deck_join", continuation["properties"])
            self.assertEqual(continuation["properties"]["plazaPavingSpans"], [[0, 1]])

    def test_scoped_way_fills_unmapped_gap_inside_previous_bounds(self):
        from shapely import union_all
        from shapely.geometry import shape

        first, second = synthetic(), second_district()
        road = dict(kind="road", width=8, osmId=11, osmType="way")
        earlier = feature("road-seam", line((1100, 100), (1300, 100)), **road)
        later = feature("road-seam", line((1100, 100), (1600, 100)), **road)
        first["geography"]["features"] = [earlier]
        loop = feature("road-loop", line((1100, 100), (1050, 75), (1050, 125), (1100, 100)), **road)
        second["geography"]["features"] = [later, loop]
        second["atlas_join"] = {"continue_streets": True, "continue_street_gaps": [11]}

        with tempfile.TemporaryDirectory() as directory:
            tiles.export([tiles.Source(first, 0), tiles.Source(second, 1)], directory, ORIGIN)
            _, features, _ = tiles.reassemble(directory)
            streets = features["geography"]
            self.assertEqual(streets["road-seam"], earlier)
            continued = shape(streets["road-seam-continuation-1-0"]["geometry"])
            old_shape = shape(earlier["geometry"])
            self.assertAlmostEqual(continued.intersection(old_shape).length, 0)
            expected = shape(later["geometry"])
            self.assertAlmostEqual(expected.difference(union_all([old_shape, continued])).length, 0)
            self.assertTrue(
                shape(streets["road-loop-continuation-1-0"]["geometry"]).equals(shape(loop["geometry"]))
            )


class AtlasLandCoverContinuations(unittest.TestCase):
    def test_scoped_join_retains_existing_cover_and_holes_across_scene_boundary(self):
        from shapely.geometry import Point, shape

        first, second = synthetic(), second_district()
        forest = square(1350, 100, 1600, 400)
        forest["coordinates"].append(square(1500, 240, 1560, 310)["coordinates"][0])
        earlier = feature("mapped-wood", square(1350, 100, 1450, 400), cover="woodland")
        first["land_cover"] = {
            "features": [
                earlier,
                feature("existing-paving", square(1400, 420, 1440, 480), cover="paving"),
            ]
        }
        second["land_cover"] = {
            "features": [
                feature("mapped-wood", forest, cover="woodland"),
                feature(
                    "new-lawn",
                    {
                        "type": "GeometryCollection",
                        "geometries": [
                            square(1400, 420, 1600, 480),
                            line((1520, 483), (1580, 483)),
                        ],
                    },
                    cover="lawn",
                ),
            ]
        }
        second["atlas_join"] = {"continue_land_cover": True}
        with tempfile.TemporaryDirectory() as directory:
            tiles.export([tiles.Source(first, 0), tiles.Source(second, 1)], directory, ORIGIN)
            _, features, _ = tiles.reassemble(directory)
            cover = features["land_cover"]
            self.assertEqual(cover["mapped-wood"], earlier)
            continued = shape(cover["mapped-wood-continuation-1"]["geometry"])
            self.assertFalse(continued.covers(Point(at(1400, 150))))
            self.assertTrue(continued.covers(Point(at(1570, 150))))
            self.assertFalse(continued.covers(Point(at(1530, 270))))
            lawn = shape(cover["new-lawn"]["geometry"])
            self.assertEqual(lawn.geom_type, "Polygon")
            self.assertFalse(lawn.covers(Point(at(1430, 450))))
            self.assertTrue(lawn.covers(Point(at(1445, 450))))


class CityLattice(unittest.TestCase):
    def test_single_scene_export_does_not_run_merged_weld_gate(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch.object(
                tiles, "check_terrain_weld", side_effect=AssertionError("unexpected weld gate")
            ):
                result = tiles.export([tiles.Source(synthetic(), 0, "single")], directory, ORIGIN)
        self.assertGreater(len(result["tiles"]), 1)

    def test_height_patch_is_tiled_without_manifest_copy(self):
        scene = synthetic()
        left, top = at(100, 100)
        right, bottom = at(200, 200)
        detail = dict(
            bbox=[left, bottom, right, top],
            width=2,
            height=2,
            origin_m=100,
            fade_m=10,
            heights_i16le="AAAAAAAAAAA=",
        )
        scene["terrain_detail_height"] = detail
        with tempfile.TemporaryDirectory() as directory:
            manifest = tiles.export([tiles.Source(scene, 0, "single")], directory, ORIGIN)
            self.assertNotIn("terrain_detail_height", manifest)
            rendered = [
                json.loads((Path(directory) / entry["file"]).read_text()) for entry in manifest["tiles"]
            ]
            matches = [tile for tile in rendered if tile.get("terrain_detail_height")]
            self.assertEqual(len(matches), 1)
            self.assertEqual(matches[0]["terrain_detail_height"], detail)
            assert_round_trip(self, scene, directory)

    def test_weld_gate_rejects_mismatch_and_accepts_equal_edges(self):
        previous = {(0, 0): lambda lon, lat: 100.0}
        tiles.check_terrain_weld(FRAME, 500, (1, 0), lambda lon, lat: 100.005, previous)
        with self.assertRaisesRegex(ValueError, "Terrain weld exceeds"):
            tiles.check_terrain_weld(FRAME, 500, (1, 0), lambda lon, lat: 100.02, previous)

    def test_priority_prefers_lidar_and_preserves_a_shared_steep_slope(self):
        def grid(west, east, source, index, offset=0):
            left, bottom = FRAME.unproject(west, 100)
            right, top = FRAME.unproject(east, 0)
            heights = [offset + west + (east - west) * c / 20 for _ in range(11) for c in range(21)]
            return tiles.Lattice(
                dict(bbox=[left, bottom, right, top], rows=11, columns=21, elevations=heights, source=source),
                index=index,
            )

        coarse = grid(-200, 200, "coarse", 0, offset=20)
        measured = grid(0, 200, "measured", 1)
        lattice = tiles.CityLattice(
            FRAME, [coarse, measured], step_m=10, source_priority={"measured": 0, "coarse": 1}
        )
        self.assertAlmostEqual(lattice.value(5, 5), 50, delta=0.01)
        same = tiles.CityLattice(FRAME, [grid(-200, 0, "a", 0), grid(0, 200, "b", 1)], step_m=10)
        for i in (-2, -1, 0, 1, 2, 6, 12):
            self.assertAlmostEqual(same.value(i, 5), i * 10, delta=0.01)

    def test_equal_resolution_scenes_blend_at_priority_boundary(self):
        def grid(west, east, value, index):
            left, bottom = FRAME.unproject(west, 200)
            right, top = FRAME.unproject(east, 0)
            return tiles.Lattice(
                dict(bbox=[left, bottom, right, top], rows=21, columns=21, elevations=[value] * 441),
                index=index,
            )

        first = grid(-200, 0, 100, 0)
        second = grid(0, 200, 120, 1)
        merged = tiles.CityLattice(FRAME, [first, second], step_m=10)
        self.assertEqual(merged.value(-1, 10), 100)
        self.assertLess(merged.value(1, 10), 101)
        self.assertAlmostEqual(merged.value(6, 10), 110, delta=0.01)
        self.assertEqual(merged.value(12, 10), 120)

    def test_outside_coverage_transitions_to_fallback(self):
        left, bottom = FRAME.unproject(-100, 100)
        right, top = FRAME.unproject(0, 0)
        fine = tiles.Lattice(
            dict(bbox=[left, bottom, right, top], rows=2, columns=2, elevations=[120] * 4), index=0
        )
        calls = []

        def fallback(lon, lat):
            calls.append((lon, lat))
            x, _ = FRAME.project(lon, lat)
            return 100 + x / 10

        lattice = tiles.CityLattice(FRAME, [fine], step_m=10, fallback=fallback, fallback_blend_m=100)
        self.assertEqual(lattice.value(-1, 5), 120)
        self.assertEqual(lattice.value(5, 5), 115)
        self.assertEqual(lattice.value(10, 5), 110)
        self.assertEqual(lattice.value(20, 5), 120)
        self.assertTrue(calls)

    def test_coarse_infill_meets_existing_terrain_without_changing_it(self):
        def grid(west, east, spacing, height, **metadata):
            columns = (east - west) // spacing + 1
            rows = 100 // spacing + 1
            left, bottom = FRAME.unproject(west, 100)
            right, top = FRAME.unproject(east, 0)
            return tiles.Lattice(
                dict(
                    bbox=[left, bottom, right, top],
                    rows=rows,
                    columns=columns,
                    elevations=[height] * (columns * rows),
                    **metadata,
                ),
                index=0 if west < 0 else 1,
            )

        fine = grid(-100, 0, 10, 112)
        coarse = grid(0, 150, 25, 100, seamBlendM=80)
        lattice = tiles.CityLattice(FRAME, [fine, coarse], step_m=10)

        self.assertEqual(lattice.value(-1, 5), 112)
        self.assertEqual(lattice.value(0, 5), 112)
        self.assertGreater(lattice.value(1, 5), 111)
        self.assertEqual(lattice.value(4, 5), 106)
        self.assertEqual(lattice.value(8, 5), 100)
        self.assertEqual(lattice.value(9, 5), 100)

        bounded = tiles.Lattice(coarse.terrain, index=1, edge_margin=40)
        lattice = tiles.CityLattice(FRAME, [fine, bounded], step_m=10)
        self.assertEqual(lattice.value(-1, 5), 112)
        self.assertEqual(lattice.value(15, 5), 100)
        self.assertEqual(lattice.value(17, 5), 106)
        self.assertEqual(lattice.value(19, 5), 112)
        self.assertEqual(lattice.value(25, 5), 112)

    def test_merged_bundle_has_no_terrain_seams(self):
        first, second = synthetic(), second_district()
        sources = [tiles.Source(first, 0, "first"), tiles.Source(second, 1, "second")]
        with tempfile.TemporaryDirectory() as directory:
            manifest = tiles.export(sources, directory, ORIGIN)
            _, loaded = tiles.load_bundle(directory)
            lattice = manifest["terrain"]["city_lattice"]
            # finest district spacing (first: 1500 m / 30 columns = 50 m), floored to 0.1 m
            self.assertAlmostEqual(lattice["step_m"], 50.0, delta=0.1)
            step, datum = lattice["step_m"], manifest["terrain"]["datum_m"]
            nodes, grids = {}, {}
            for entry, render, _ in loaded:
                grid = render["terrain"]
                self.assertEqual(grid["lattice"]["kind"], "city")
                grids[(entry["column"], entry["row"])] = grid
                i0, j0 = grid["lattice"]["column"], grid["lattice"]["row"]
                for r in range(grid["rows"]):
                    for c in range(grid["columns"]):
                        value = grid["elevations"][r * grid["columns"] + c]
                        self.assertEqual(
                            nodes.setdefault((i0 + c, j0 + r), value), value
                        )  # shared nodes identical
            # node values are the first containing district grid, interpolated like geometry.js
            lon, lat = FRAME.unproject(10 * step, 4 * step)
            self.assertEqual(nodes[(10, 4)], round(tiles.elevation(first["terrain"], 0, lon, lat), 3))
            lon, lat = FRAME.unproject(40 * step, 4 * step)
            self.assertEqual(nodes[(40, 4)], round(tiles.elevation(second["terrain"], 0, lon, lat), 3))
            worst = 0
            for (column, row), grid in grids.items():
                for neighbour in ((column + 1, row), (column, row + 1)):
                    other = grids.get(neighbour)
                    overlap = other and tiles.intersect(grid["bbox"], other["bbox"])
                    if not overlap:
                        continue
                    for i in range(9):
                        for j in range(9):
                            lon = overlap[0] + (overlap[2] - overlap[0]) * i / 8
                            lat = overlap[1] + (overlap[3] - overlap[1]) * j / 8
                            worst = max(
                                worst,
                                abs(
                                    tiles.elevation(grid, datum, lon, lat)
                                    - tiles.elevation(other, datum, lon, lat)
                                ),
                            )
            self.assertLess(worst, 1e-6)


def assert_round_trip(case, scene, directory):
    manifest, features, architecture = tiles.reassemble(directory)
    for section in tiles.FEATURE_SECTIONS:
        original = {f["id"]: f for f in (scene.get(section) or {}).get("features", [])}
        case.assertEqual(set(features[section]), set(original), section)
        for fid, f in original.items():
            case.assertEqual(features[section][fid], f, f"{section} {fid}")
    case.assertEqual(architecture, {spec["target"]: spec for spec in scene.get("architecture", [])})
    for key, value in scene.items():
        if key in {"terrain_detail_height", "terrain_detail_normal"}:
            # Fine terrain belongs only to the render leaves intersecting the patch.
            case.assertNotIn(key, manifest)
            frame = tiles.Frame(manifest["origin"], manifest["tile_size_m"])
            bounds = frame.metric(value["bbox"])
            _, loaded = tiles.load_bundle(directory)
            for entry, render, _ in loaded:
                cell = frame.square(entry["column"], entry["row"])
                if tiles.overlaps(cell, bounds):
                    case.assertEqual(render[key], value, key)
                else:
                    case.assertNotIn(key, render)
        elif key not in {*tiles.FEATURE_SECTIONS, "architecture", "terrain", "version"}:
            case.assertEqual(manifest[key], value, key)
    case.assertEqual((manifest["version"], manifest["kind"]), (3, "city-tiles"))
    for section in tiles.FEATURE_SECTIONS:
        if isinstance(scene.get(section), dict):
            case.assertEqual(
                manifest["collections"][section],
                {k: v for k, v in scene[section].items() if k != "features"},
                section,
            )


def assert_terrain(case, scene, directory):
    manifest, loaded = tiles.load_bundle(directory)
    lattice = tiles.Lattice(scene["terrain"])
    datum = manifest["terrain"]["datum_m"]
    case.assertEqual(datum, lattice.datum_m)
    grids = {(e["column"], e["row"]): (e, r["terrain"]) for e, r, _ in loaded}
    covered = set()
    for (column, row), (entry, grid) in grids.items():
        offset = grid["lattice"]
        case.assertEqual(grid["datum_m"], datum)
        for r in range(grid["rows"]):
            for c in range(grid["columns"]):
                index = (offset["row"] + r) * lattice.columns + offset["column"] + c
                case.assertEqual(grid["elevations"][r * grid["columns"] + c], lattice.elevations[index])
                covered.add(index)
        extent = tiles.union(entry["bbox"], entry["content_bounds"])
        g = grid["bbox"]
        case.assertTrue(
            g[0] <= max(extent[0], lattice.bbox[0]) + 1e-12
            and g[2] >= min(extent[2], lattice.bbox[2]) - 1e-12
        )
        case.assertTrue(
            g[1] <= max(extent[1], lattice.bbox[1]) + 1e-12
            and g[3] >= min(extent[3], lattice.bbox[3]) - 1e-12
        )
        # Neighbours agree wherever their grids overlap, and agree with the version 1 grid.
        for neighbour in ((column + 1, row), (column, row + 1)):
            if neighbour not in grids:
                continue
            other = grids[neighbour][1]
            overlap = tiles.intersect(g, other["bbox"])
            if not overlap:
                continue
            for i in range(7):
                for j in range(7):
                    lon = overlap[0] + (overlap[2] - overlap[0]) * i / 6
                    lat = overlap[1] + (overlap[3] - overlap[1]) * j / 6
                    a = tiles.elevation(grid, datum, lon, lat)
                    b = tiles.elevation(other, datum, lon, lat)
                    v1 = tiles.elevation(scene["terrain"], datum, lon, lat)
                    case.assertAlmostEqual(a, b, delta=1e-6)
                    case.assertAlmostEqual(a, v1, delta=1e-6)
    case.assertEqual(len(covered), len(lattice.elevations))  # the whole version 1 grid survives
