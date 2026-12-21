# SPDX-License-Identifier: GPL-3.0-or-later
"""Offline inventory with a fictional district, site, pilot and timetable."""

import json
import unittest
from argparse import Namespace
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from shapely.geometry import box, mapping

from harness.inventory import build_inventory


class ReviewedInventoryTest(unittest.TestCase):
    def test_projected_district_and_mapped_site(self):
        with TemporaryDirectory() as folder:
            root = Path(folder)
            cache = root / "cache"
            cache.mkdir()
            (cache / "town.osm").write_text(
                '<osm version="0.6"><node id="7" lon="0.005" lat="0.005">'
                '<tag k="name" v="Pier Gallery"/><tag k="tourism" v="museum"/></node></osm>'
            )
            district = dict(properties={"ward": "Harbour"}, geometry=mapping(box(0, 0, 0.01, 0.01)))
            (cache / "wards.json").write_text(json.dumps(dict(features=[district])))
            with ZipFile(cache / "routes.zip", "w") as archive:
                archive.writestr("calendar_dates.txt", "service_id,date,exception_type\nA,20260101,1\n")
                for name in ("stops", "routes", "trips", "stop_times", "shapes"):
                    archive.writestr(name + ".txt", "id\n")
            profile = root / "review.json"

            def source(name):
                return dict(key=name, url=f"https://example.test/{name}", terms="Fictional")

            config = dict(
                city="Alder",
                peak_hours=[7],
                service_date="2026-01-01",
                pilot_bbox=[0, 0, 0.01, 0.01],
                sources=dict(
                    osm=source("town.osm"),
                    gtfs=source("routes.zip"),
                    districts=dict(source("wards.json"), name_field="ward"),
                ),
                reviews=[],
                selection_review=dict(date="2026-01-01", source_ids=[]),
                next_queue=[],
                seasonal_service=None,
                observed_demand=None,
                metric_analysis_crs="EPSG:32631",
            )
            profile.write_text(json.dumps(config))
            (root / "pilot.json").write_text(
                json.dumps(
                    dict(
                        id="pilot",
                        architecture_file="models.json",
                        streetscapes_file="streets.json",
                        landmarks=[],
                    )
                )
            )
            (root / "models.json").write_text("[]")
            (root / "streets.json").write_text('{"frontages":[]}')
            args = Namespace(city="alder", cache=cache, output=root, offline=True)
            build_inventory(args, config_path=profile)
            result = root / "alder"
            sources = json.loads((result / "inventory-sources.json").read_text())
            self.assertEqual(sources["metric_analysis_crs"], "EPSG:32631")
            inventory = json.loads((result / "inventory.json").read_text())
            self.assertEqual(inventory["coverage"]["by_district"], {"Harbour": 1})
            self.assertEqual(inventory["next_queue"][0]["candidates"][0]["id"], "osm/node/7")
            self.assertEqual(inventory["candidates"][0]["work_status"], "suggested_review")
