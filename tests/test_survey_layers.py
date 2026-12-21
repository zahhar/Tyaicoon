# SPDX-License-Identifier: GPL-3.0-or-later
"""Survey processing without network access or any city's provider identifiers."""

import json
import unittest
from collections import Counter
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from zipfile import ZipFile

from shapely.geometry import box, mapping

from harness.arcgis import feature_pages, sheet_ids
from harness.cadastral_buildings import (
    compile_buildings,
    indexed_footprints,
    match_polygons,
    registry_storeys,
)
from harness.geography_layers import apply_overlays
from harness.tree_inventory import compile_inventory, latest_points, surveyed_tree
from harness.water_registry import match_water


def identity(x, y):
    return x, y


class SurveyLayers(unittest.TestCase):
    def test_feature_listing_validates_every_page(self):
        def fetch(key, url):
            if "returnIdsOnly" in url:
                data = {"objectIds": [3, 1, 2]}
            else:
                ids = last if "resultOffset=2" in url else [2, 1]
                data = {"features": [{"attributes": {"oid": n}} for n in ids]}
            return SimpleNamespace(read_text=lambda: json.dumps(data))

        context = SimpleNamespace(fetch=fetch, bbox=[0, 0, 1, 1])

        def rows():
            return [
                r["attributes"]["oid"]
                for r in feature_pages(
                    context,
                    "houses",
                    "https://example.org/houses",
                    "oid",
                    page_size=2,
                    object_id="oid",
                    hashed=True,
                )
            ]

        last = [3]
        self.assertEqual(rows(), [1, 2, 3])
        last = [2]
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            rows()

    def test_truncated_terrain_index(self):
        data = {"features": [{"attributes": {"name": "north"}}], "exceededTransferLimit": True}
        context = SimpleNamespace(
            fetch=lambda *_: SimpleNamespace(read_text=lambda: json.dumps(data)), bbox=[0, 0, 1, 1]
        )
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            sheet_ids(context, "sheets", "https://example.org/index", "name")

    def test_cadastral_courtyard_and_register_evidence(self):
        window = box(-1, -1, 30, 30)
        rows = [
            (
                {
                    "rings": [
                        [[0, 0], [0, 10], [10, 10], [10, 0], [0, 0]],
                        [[2, 2], [4, 2], [4, 4], [2, 4], [2, 2]],
                    ]
                },
                {"ref": "A"},
            )
        ]
        outlines, attrs, tree, invalid = indexed_footprints(rows, window, min_area=4)
        self.assertEqual(outlines[0].area, 96)
        matched, count = match_polygons([(mapping(box(0, 0, 10, 10)), {})], outlines, tree, min_overlap=0.8)
        self.assertEqual((count, matched[0][0]), (1, 0.96))

        def point(x, n):
            return {"geometry": {"type": "Point", "coordinates": [x, x]}, "properties": {"levels": n}}

        with TemporaryDirectory() as folder:
            root = Path(folder)
            path = root / "records.zip"
            with ZipFile(path, "w") as archive:
                archive.writestr(
                    "records.json",
                    json.dumps(
                        {"crs": {"properties": {"name": "EPSG:3857"}}, "features": [point(1, 2), point(3, 8)]}
                    ),
                )
            levels, report = registry_storeys(
                path, tree, window, epsg=3857, date_field="date", floors_field="levels"
            )
            self.assertEqual(levels, {0: 2})
            (root / "sample.osm").write_text("<osm/>")
            ctx = SimpleNamespace(config={"osm_file": "sample.osm"}, reference=root.joinpath)
            layer, metrics = compile_buildings(
                ctx,
                window,
                outlines,
                attrs,
                tree,
                project=identity,
                unproject=identity,
                source="Survey",
                source_field="ref",
                prefix="survey",
                registry="Register",
                floors_by_index=levels,
                registry_stats=report,
                municipal={},
                estimate=lambda *_: (1, "fallback"),
                subsurface={},
                sources=[],
                rows=len(rows),
                invalid=invalid,
                storey_m=3,
            )
            self.assertEqual(metrics["height_status_counts"], {"Estimated": 1})
            self.assertEqual(layer["features"][0]["properties"]["height_m"], 6)

    def test_paving_overlay_clips_the_path_without_a_second_mesh(self):
        plaza = {
            "geometry": mapping(box(1, -1, 3, 1)),
            "properties": {"kind": "plaza", "surface": "paving_stones", "parcelCover": True},
        }
        overlay = {"features": [plaza], "sources": [{"name": "Field study"}]}
        ctx = SimpleNamespace(
            config={"geographic_overlays_file": "overlay"},
            reference=lambda _: SimpleNamespace(read_text=lambda: json.dumps(overlay)),
        )
        path = {
            "geometry": {"type": "LineString", "coordinates": [[0, 0], [4, 0]]},
            "properties": {"kind": "path", "highway": "footway"},
        }
        collection = {"features": [path]}
        metrics = {}
        apply_overlays(ctx, collection, metrics, identity)
        self.assertEqual(collection["features"], [path])
        self.assertEqual(path["properties"]["plazaPavingSpans"], [[0.25, 0.75]])
        self.assertEqual(metrics["sources"], overlay["sources"])

    def test_surveyed_stems_keep_latest_observation(self):
        records = [{"geometry": {"x": 2, "y": 1}, "attributes": {"oid": i, "when": i}} for i in [3, 2]]
        counts = Counter()
        selected = latest_points(records, [0, 0, 4, 4], counts, date_field="when", id_field="oid")

        def decode(record, osm):
            xy, properties = record
            return surveyed_tree(
                str(properties["oid"]), xy, {}, osm, genus="Acer", species=None, height=7, diameter=0.3
            )

        layer, stats = compile_inventory(
            {},
            {"features": []},
            {"features": []},
            {"features": []},
            project=identity,
            unproject=identity,
            crs="Local",
            municipal=selected,
            inventory_rows=2,
            counters=counts,
            id_field="oid",
            removed=lambda _: False,
            decode=decode,
        )
        self.assertEqual(stats["coLocatedRecords"], 1)
        self.assertEqual(layer["features"][0]["id"], "3")

    def test_ambiguous_surface_stays_unmatched(self):
        geom = mapping(box(0, 0, 10, 10))
        row = {"geometry": geom, "properties": {"ref": 1, "title": "Blue pool"}}

        def compare(rows):
            item = {"geometry": geom, "properties": {"role": "surface"}}
            match_water(
                rows,
                box(-1, -1, 12, 12),
                [item],
                table="pools",
                role="surface",
                metric=lambda g: g,
                name_field="title",
                id_field="ref",
                category_field="type",
                buffer_m=1,
                overlap=0.8,
                reciprocal=0.75,
            )
            return item["properties"]

        self.assertNotIn("registryId", compare([row, row]))
        self.assertEqual(compare([row])["registryId"], 1)
