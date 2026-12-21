# SPDX-License-Identifier: GPL-3.0-or-later
"""Tiny invented towns of unlike shapes, written as map data, for the tests of the city defaults.

None of them is a real place: the names are made up and the coordinates lie in open water. Each town is a handful of
footprints with a few tags, enough to show what an ordinary building turns into with and without the city's `defaults`.
A footprint is (way id, east m, north m, width m, depth m, tags); the metres count from the town's south-west corner.

  detached timber suburb    detached houses on large plots, a garage, a small shop and a store on the main street
  flat-roofed courtyard town  dense plain buildings of two and three storeys, one with a mapped pitched roof
  shophouse and tower quarter  rows of narrow shops with homes above and two tall blocks
"""

import copy
import json
import math

SOURCE = dict(
    name="Test town",
    url="urn:tyaicoon:test:town",
    license="GPL-3.0-or-later",
    date="2026-12-16",
    status="Synthetic",
)
EXTENT_M = 220


TOWNS = {
    "fern-close": dict(
        title="Fern Close",
        shape="detached timber suburb",
        origin=(-41.0, 14.0),
        footprints=[
            (2001, 20, 20, 8, 10, {"building": "house"}),
            (2002, 50, 20, 12, 18, {"building": "house"}),
            (2003, 90, 20, 16, 20, {"building": "house"}),
            (2004, 20, 70, 9, 12, {"building": "house", "building:levels": "2"}),
            (2005, 50, 70, 6, 6, {"building": "garage"}),
            (2006, 80, 70, 12, 25, {"building": "retail"}),
            (2007, 120, 70, 20, 30, {"building": "retail"}),
        ],
        defaults={
            "family": "timber",
            "roof": {"timber": "gabled"},
            "roof_finish": {"timber": "felt"},
            "storey_height_m": 2.8,
            "height_guess": [
                {"below_m2": 28, "height_m": 2.8},
                {"below_m2": 260, "height_m": 5.6},
                {"height_m": 8.4},
            ],
        },
    ),
    "salt-court": dict(
        title="Salt Court",
        shape="flat-roofed courtyard town",
        origin=(-37.5, 11.0),
        footprints=[
            (3001, 20, 20, 9, 8, {"building": "yes"}),
            (3002, 30, 20, 9, 10, {"building": "yes"}),
            (3003, 40, 20, 12, 12, {"building": "yes"}),
            (3004, 20, 29, 6, 8, {"building": "yes"}),
            (3005, 60, 20, 14, 16, {"building": "yes", "building:levels": "3"}),
            (3006, 20, 50, 10, 12, {"building": "yes", "roof:shape": "gabled"}),
        ],
        defaults={
            "family": "rendered",
            "roof": "flat",
            "chimneys": False,
            "storey_height_m": 3.0,
            "height_guess": [{"below_m2": 130, "height_m": 6.0}, {"height_m": 9.0}],
        },
    ),
    "lantern-row": dict(
        title="Lantern Row",
        shape="shophouse and tower quarter",
        origin=(-35.2, 9.0),
        footprints=[
            (4001, 20, 20, 5, 20, {"building": "yes"}),
            (4002, 25, 20, 5, 20, {"building": "yes"}),
            (4003, 30, 20, 5, 20, {"building": "yes"}),
            (4004, 35, 20, 5, 20, {"building": "yes", "building:levels": "3"}),
            (4005, 60, 20, 30, 30, {"building": "apartments", "building:levels": "28"}),
            (4006, 100, 20, 25, 25, {"building": "commercial", "height": "95"}),
        ],
        variants={
            "shophouse": {
                "family": "shopfront",
                "label": "Shophouse row",
                "palette": ["#d9c27a", "#c46a4f", "#8fb3a2"],
            }
        },
        rules=[
            {
                "id": "tower-housing",
                "after": "office-tall",
                "when": {"height_m": [40, None]},
                "family": "panel",
                "roof": "flat",
                "evidence": "Estimated",
                "reference": "Tall housing in a quarter of towers",
            }
        ],
        defaults={
            "variant": "shophouse",
            "roof": {"shopfront": "hipped"},
            "roof_finish": {"shopfront": "tile"},
            "storey_height_m": 3.4,
            "height_guess": [{"below_m2": 160, "height_m": 10.2}, {"height_m": 13.6}],
        },
    ),
}


def way_id(number):
    return f"building-osm-way-{number}"


def _point(town, east, north):
    lon, lat = town["origin"]
    return lon + east / (111320 * math.cos(math.radians(lat))), lat + north / 110574


def write(folder, name, profile=None):
    """Write a town's map data and area configuration into `folder` and return the configuration's path. `profile`
    is the fabric file's content: None writes no fabric file."""
    town = TOWNS[name]
    nodes, ways, node = [], [], 1
    for number, east, north, width, depth, tags in town["footprints"]:
        refs = []
        for x, y in (
            (east, north),
            (east + width, north),
            (east + width, north + depth),
            (east, north + depth),
        ):
            lon, lat = _point(town, x, y)
            nodes.append(f'<node id="{node}" lon="{lon:.8f}" lat="{lat:.8f}"/>')
            refs.append(node)
            node += 1
        members = "".join(f'<nd ref="{ref}"/>' for ref in (*refs, refs[0]))
        labels = "".join(f'<tag k="{key}" v="{value}"/>' for key, value in tags.items())
        ways.append(f'<way id="{number}">{members}{labels}</way>')
    (folder / f"{name}.osm").write_text(
        '<?xml version="1.0"?><osm version="0.6">' + "".join(nodes + ways) + "</osm>"
    )
    west, south = _point(town, -20, -20)
    east_, north_ = _point(town, EXTENT_M, EXTENT_M)
    config = dict(
        id=name,
        title=town["title"],
        bbox=[west, south, east_, north_],
        osm_file=f"{name}.osm",
        source=SOURCE,
        tile_size_m=125,
    )
    if profile is not None:
        (folder / f"{name}-fabric.json").write_text(json.dumps(profile))
        config["building_fabric_file"] = f"{name}-fabric.json"
    path = folder / f"{name}.json"
    path.write_text(json.dumps(config))
    return path


def profile_of(name, with_defaults=True):
    """The fabric file of a town: its variants and rules, and its defaults unless they are left out."""
    town = TOWNS[name]
    document = {key: town[key] for key in ("variants", "rules") if key in town}
    if with_defaults:
        document["defaults"] = town["defaults"]
    return copy.deepcopy(document)
