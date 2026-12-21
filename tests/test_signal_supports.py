# SPDX-License-Identifier: GPL-3.0-or-later
import unittest

from harness.geo import NorthFrame
from harness.signal_supports import Streets, mount_signals

FRAME = NorthFrame(5.28, 53.69)


def lonlat(x, y):
    return FRAME.back((x, y))


def road(key, coords, width=10.0, **props):
    return dict(
        type="Feature",
        id=key,
        geometry=dict(type="LineString", coordinates=[lonlat(*c) for c in coords]),
        properties=dict(kind="road", highway="primary", width=width, **props),
    )


def crossing(key, coords):
    return dict(
        type="Feature",
        id=key,
        geometry=dict(type="LineString", coordinates=[lonlat(*c) for c in coords]),
        properties=dict(kind="path", highway="footway", footway="crossing", width=3.0),
    )


def head(key, x, y, support=None, purpose="Vehicle", bearing=90):
    props = dict(
        kind="signal",
        purpose=purpose,
        bearing=bearing,
        evidence="Observed",
        position="Surveyed signal head",
        source="https://example.test/MapServer/4",
    )
    if support:
        props["support"] = support
    return dict(
        type="Feature",
        id=f"municipal-signal-{key}" if support else f"osm-node-{key}-estimated-head",
        geometry=dict(type="Point", coordinates=lonlat(x, y)),
        properties=props,
    )


def supports_of(features):
    return [f for f in features if f["properties"]["kind"] == "signalSupport"]


def local(feature):
    return FRAME.to(feature["geometry"]["coordinates"])


class MountTests(unittest.TestCase):
    def test_heads_of_one_support_share_one_pole_and_stack_by_bearing(self):
        features = [
            road("r", [(-50, 0), (50, 0)]),
            head("a", 0, 7, "{S1}", bearing=90),
            head("b", 0.3, 7.2, "{S1}", bearing=95),
            head("c", 0.2, 7.1, "{S1}", purpose="Pedestrian", bearing=180),
        ]
        report = mount_signals(features)
        (support,) = supports_of(features)
        self.assertEqual(report["supports"], 1)
        self.assertEqual(report["heads"], 3)
        p = support["properties"]
        self.assertEqual((p["supportId"], p["heads"], p["evidence"]), ("{S1}", 3, "Derived"))
        self.assertNotIn("armEnd", p)
        heads = {f["id"]: f["properties"] for f in features if f["properties"]["kind"] == "signal"}
        self.assertEqual({h["mount"] for h in heads.values()}, {"shaft"})
        self.assertEqual(sorted(h["stackIndex"] for h in heads.values()), [0, 0, 1])
        self.assertEqual(heads["municipal-signal-c"]["stackIndex"], 0)

    def test_a_foot_inside_the_carriageway_moves_to_the_kerb(self):
        features = [road("r", [(-50, 0), (50, 0)], width=10.0), head("a", 10, 2.0, "{S2}")]
        report = mount_signals(features)
        (support,) = supports_of(features)
        x, y = local(support)
        self.assertAlmostEqual(y, 5.5, places=1)
        self.assertAlmostEqual(x, 10, places=1)
        self.assertEqual(report["derived feet moved"], 1)
        self.assertEqual(report["supports on a carriageway"], 0)
        # The head over the lane hangs from an arm that reaches it.
        self.assertEqual(support["properties"]["armEvidence"], "Derived")
        self.assertEqual(features[1]["properties"]["mount"], "arm")

    def test_the_farthest_head_outside_the_carriageway_is_the_foot_and_far_heads_hang_on_an_arm(self):
        features = [
            road("r", [(-50, 0), (50, 0)], width=10.0),
            head("near", 0, 7.0, "{S3}"),
            head("over", 0, 3.0, "{S3}"),
        ]
        mount_signals(features)
        (support,) = supports_of(features)
        x, y = local(support)
        self.assertAlmostEqual(y, 7.0, places=1)
        self.assertAlmostEqual(support["properties"]["armLength_m"], 4.0, places=1)
        mounts = {f["id"]: f["properties"]["mount"] for f in features if f["properties"]["kind"] == "signal"}
        self.assertEqual(mounts, {"municipal-signal-near": "shaft", "municipal-signal-over": "arm"})

    def test_a_derived_foot_stays_off_a_crossing(self):
        features = [
            road("r", [(-50, 0), (50, 0)], width=10.0),
            crossing("x", [(0, -12), (0, 12)]),
            head("a", 0.5, 7.0, "{S4}", purpose="Pedestrian"),
        ]
        mount_signals(features)
        (support,) = supports_of(features)
        streets = Streets(features, FRAME)
        self.assertFalse(streets.on_crossing(local(support), 0.5))

    def test_a_surveyed_support_and_its_arm_replace_the_derived_foot(self):
        features = [
            road("r", [(-50, 0), (50, 0)], width=10.0),
            head("a", 0, 1.0, "{S5}"),
            head("b", 0.4, 6.6, "{S5}"),
        ]
        surveyed = {
            "{S5}": dict(
                xy=tuple(lonlat(1.0, 6.0)),
                height_m=6.0,
                arm_m=5.0,
                colour="RAL 9004 matt",
                supportType="ordinary",
                inventory="A-1",
                arm_ref="{L5}",
            )
        }
        arms = {
            "{L5}": dict(
                path=[tuple(lonlat(1.0, 6.0)), tuple(lonlat(1.0, 1.0))], armType="cantilever", arm_m=5.0
            )
        }
        report = mount_signals(features, surveyed, arms, source="https://example.test/MapServer/0")
        (support,) = supports_of(features)
        p = support["properties"]
        self.assertEqual(
            (p["evidence"], p["position"], p["height_m"], p["armEvidence"]),
            ("Observed", "Surveyed support", 6.0, "Observed"),
        )
        self.assertAlmostEqual(p["armLength_m"], 5.0, places=1)
        x, y = local(support)
        self.assertAlmostEqual(x, 1.0, places=1)
        self.assertAlmostEqual(y, 6.0, places=1)
        self.assertEqual(report["surveyed supports"], 1)
        self.assertEqual(report["observed arms"], 1)
        # What a city without the layer would lose: the derived foot is the outer head, 0.85 m away.
        self.assertAlmostEqual(p["derivedFootOffset_m"], 0.85, places=1)
        self.assertEqual(report["surveyed foot more than 2 m from the derived one"], 0)
        self.assertIn("Local tier", p["releaseReview"])

    def test_report_counts_surveyed_feet_far_from_the_derived_ones(self):
        features = [
            road("r", [(-50, 0), (50, 0)], width=10.0),
            head("a", 0, 7.0, "{S6}"),
            head("b", 30, 7.0, "{S7}"),
        ]
        surveyed = {
            "{S6}": dict(
                xy=tuple(lonlat(3.0, 7.0)),
                height_m=None,
                arm_m=None,
                colour=None,
                supportType="ordinary",
                inventory=None,
                arm_ref=None,
            ),
            "{S7}": dict(
                xy=tuple(lonlat(30.5, 7.0)),
                height_m=None,
                arm_m=None,
                colour=None,
                supportType="ordinary",
                inventory=None,
                arm_ref=None,
            ),
        }
        report = mount_signals(features, surveyed)
        self.assertEqual(report["surveyed foot more than 2 m from the derived one"], 1)
        self.assertEqual(report["surveyed to derived foot, p90 m"], 3.0)

    def test_heads_without_a_support_id_keep_one_support_each(self):
        features = [road("r", [(-50, 0), (50, 0)]), head("o1", 0, 8)]
        mount_signals(features)
        (support,) = supports_of(features)
        self.assertEqual(support["properties"]["supportId"], "head:osm-node-o1-estimated-head")

    def test_report_counts_crowded_junctions_and_duplicate_osm_heads(self):
        features = [road("r", [(-50, 0), (50, 0)], width=6.0)]
        features += [head(f"h{i}", i * 1.5, 6.0, f"{{C{i}}}") for i in range(6)]
        features += [head(f"far{i}", 200 + i * 1.5, 6.0, f"{{F{i}}}") for i in range(3)]
        features.append(head("dup", 20, 6.0))
        report = mount_signals(features)
        self.assertEqual(report["crowded junctions"], 1)
        self.assertEqual(report["duplicate OSM heads"], 1)
        self.assertEqual(report["supports"], 10)


class SweepSectorTests(unittest.TestCase):
    def test_a_derived_foot_leaves_a_turn_sector(self):
        sector = dict(
            type="Feature",
            id="t-sector",
            properties=dict(kind="transitSweep"),
            geometry=dict(
                type="Polygon",
                coordinates=[[lonlat(*xy) for xy in ((-12, 6), (0, 6), (0, 18), (-12, 18), (-12, 6))]],
            ),
        )
        features = [
            road("r", [(-50, 0), (50, 0)], width=10.0),
            sector,
            head("a", -6, 12, "{T1}", purpose="Pedestrian"),
        ]
        report = mount_signals(features)
        (support,) = supports_of(features)
        x, y = local(support)
        self.assertFalse(-12 < x < 0 and 6 < y < 18)
        self.assertEqual(report["supports on a carriageway"], 0)
        self.assertEqual(report["derived feet moved"], 1)
