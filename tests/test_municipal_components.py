# SPDX-License-Identifier: GPL-3.0-or-later
"""Fictional district examples for host-independent recipes and municipal hooks."""

import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from harness import city_defaults, municipal, municipal_pipeline
from harness.architecture import Model, compile_architecture
from harness.geography_layers import add_parcels
from harness.model_bridges import RoadDeck
from harness.model_roofs import side_rectangle
from harness.model_surfaces import _Side
from harness.monuments import FORMS, deck_art
from harness.unity_advertising import LocalFrame, asset_guid


class DistrictComponents(unittest.TestCase):
    def test_public_catalogue_without_a_host(self):
        ring = [[0, 0], [0.0005, 0], [0.0005, 0.0003], [0, 0.0003], [0, 0]]
        host = dict(id="shed", geometry=dict(type="Polygon", coordinates=[ring]), properties=dict(height_m=6))
        with TemporaryDirectory() as tmp:
            ctx = SimpleNamespace(
                config=dict(architecture_file="models.json"),
                bbox=[0, 0, 0.001, 0.001],
                reference=Path(tmp).joinpath,
            )
            for name in (
                "market_pyramids",
                "market_hall",
                "market_glazed_hall",
                "market_kiosks",
                "platform_canopy",
                "community_football_pitch",
            ):
                spec = dict(
                    target="shed",
                    recipe=name,
                    evidence="Synthetic",
                    sources=[],
                    anchors=dict(zip(("southwest", "southeast", "northeast", "northwest"), ring)),
                )
                ctx.reference("models.json").write_text(json.dumps([spec]))
                models = compile_architecture(ctx, dict(features=[host]), dict(features=[]))
                self.assertEqual(len(models), 1)
                self.assertTrue(models[0]["parts"], name)

    def test_deck_frame_and_side(self):
        frame = dict(ring=[(0, -5), (40, -5), (40, 5), (0, 5)], line=[(0, 0), (40, 0)], carriageway_width_m=6)
        model = Model()
        deck = RoadDeck(model, frame)
        self.assertEqual(deck.station(deck.local(9, 2)), (9, 2))
        deck.surface(2, "#880000", "#777777")
        self.assertTrue(model.parts)
        side = _Side((0, 0), (12, 0))
        self.assertEqual(side_rectangle(side, 0.25, 0.75, 0, 4)[0], side.at(0.25))
        with self.assertRaisesRegex(ValueError, "matching bridge"):
            deck_art(model, dict(id="finial", deck_axis="a", deck_outline="b"), {}, 0, 0, None)
        FORMS["fieldstone_cairn"](model, {})

    def test_parcel_holes(self):
        with TemporaryDirectory() as tmp:
            ctx = SimpleNamespace(
                config=dict(geographic_overlays_file="covers.json"), reference=Path(tmp).joinpath
            )
            ctx.reference("covers.json").write_text(
                json.dumps(
                    dict(
                        features=[
                            dict(
                                id="green",
                                properties=dict(parcelCover="grass", parcelHoleCover="sand"),
                                geometry=dict(
                                    type="Polygon",
                                    coordinates=[
                                        [[0, 0], [4, 0], [4, 4], [0, 0]],
                                        [[1, 0.2], [2, 0.2], [2, 0.8], [1, 0.2]],
                                    ],
                                ),
                            )
                        ]
                    )
                )
            )
            cover = dict(features=[])
            add_parcels(ctx, cover)
            self.assertEqual([f["properties"]["cover"] for f in cover["features"]], ["grass", "sand"])

    def test_municipal_provider_and_validation(self):
        ctx = SimpleNamespace(config={})
        source = SimpleNamespace(
            surface=lambda context: "grid", geography=lambda context, grid: ([], grid, {})
        )
        state = {}
        with patch.object(city_defaults, "district_sources", return_value=source):
            municipal_pipeline.surface(ctx, state, None)
            municipal_pipeline.geography(ctx, state, None)
        self.assertEqual(state["terrain"], "grid")
        empty = dict(features=[])
        scene = dict(buildings=empty, geography=empty, terrain=dict(rows=2, columns=2, elevations=[0] * 4))
        municipal.validate_scene(scene)
        scene["airfield_lights"] = dict(rows=[["x"], ["x"]], columns=["id", "x"])
        with self.assertRaisesRegex(ValueError, "airfield light"):
            municipal.validate_scene(scene)

    def test_unity_review_frame(self):
        source = dict(
            bbox=[0, 0, 1, 1], terrain=dict(rows=2, columns=2, elevations=[2] * 4, bbox=[0, 0, 1, 1])
        )
        frame = LocalFrame(source)
        self.assertEqual(tuple(frame.unproject(*frame.project(0.25, 0.75))), (0.25, 0.75))
        self.assertEqual(len(asset_guid("poster")), 32)
