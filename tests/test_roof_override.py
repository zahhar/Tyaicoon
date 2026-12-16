# SPDX-License-Identifier: GPL-3.0-or-later
"""A reviewed roof form in building_overrides replaces the fabric's guess (fictional Orchard Grove)."""

import tempfile
import unittest
from pathlib import Path

from harness.building_fabric import fabric_decision
from harness.context import BuildContext, area
from harness.osm_footprints import build_osm_footprints

TARGET = "building-osm-way-109"


class RoofOverride(unittest.TestCase):
    def footprints(self, record):
        config = area("orchard")
        config["building_overrides"] = {TARGET: record}
        with tempfile.TemporaryDirectory() as folder:
            collection, _ = build_osm_footprints(BuildContext(config, Path(folder), offline=True))
        return {f["id"]: f["properties"] for f in collection["features"]}

    def test_pitched_roof_from_evidence_survives_a_tall_measured_height(self):
        # A 24 m ridge height alone makes an ordinary brick block flat; the measured roof form keeps it pitched.
        props = self.footprints(dict(height_m=24, height_status="Derived", height_method="Survey", url="urn:test",
                                     roof_shape="gabled", roof_method="Spread of roof returns"))[TARGET]
        self.assertEqual((props["roof_shape"], props["roof_source"]), ("gabled", "urn:test"))
        self.assertEqual(fabric_decision("mixed", props)["roof"], "gabled")
        self.assertEqual(fabric_decision("mixed", dict(props, roof_shape=None))["roof"], "flat")

    def test_roof_form_needs_a_known_shape_and_a_method(self):
        for record in (dict(url="u", roof_shape="gabled"), dict(url="u", roof_shape="curly", roof_method="m")):
            with self.assertRaises(ValueError):
                self.footprints(record)


if __name__ == "__main__":
    unittest.main()
