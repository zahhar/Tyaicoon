# SPDX-License-Identifier: GPL-3.0-or-later
"""Read OSM height, storeys and finishes."""

import re

from .building_activity import building_tags, standing_building
from .osm_values import length_m

ROOF_SHAPES = {
    "flat": "flat",
    "gabled": "gabled",
    "hipped": "hipped",
    "half-hipped": "half-hipped",
    "pyramidal": "pyramidal",
    "skillion": "shed",
    "mansard": "mansard",
    "gambrel": "gambrel",
    "dome": "dome",
    "round": "round",
    "onion": "onion",
    "saltbox": "saltbox",
    "cone": "conical",
    "double_saltbox": "double saltbox",
    "butterfly": "butterfly",
}


def _height(value):
    meters = length_m(value)
    return meters if meters is not None and 1 <= meters <= 350 else None


def mapped_year(tags):
    """The year of an OSM start_date written as YYYY, YYYY-MM or YYYY-MM-DD; approximate or ranged dates give None."""
    date = r"(\d{4})(?:-(?:0[1-9]|1[0-2])(?:-(?:0[1-9]|[12]\d|3[01]))?)?"
    match = re.fullmatch(date, (tags.get("start_date") or "").strip())
    return int(match[1]) if match and 1000 <= int(match[1]) <= 2100 else None


def mapped_finish(tags):
    keys = {
        "building:colour": "wall_color",
        "roof:colour": "roof_color",
        "building:material": "wall_material",
        "roof:material": "roof_material",
    }
    return {field: tags[key] for key, field in keys.items() if tags.get(key)}


def _facts(tags):
    building = standing_building(tags)
    if building in {None, "no"}:
        return None
    levels = tags.get("building:levels") or ""
    floors = int(levels) if re.fullmatch(r"[1-9]\d?", levels) else None
    height = _height(tags.get("height"))
    roof = ROOF_SHAPES.get(tags.get("roof:shape"))
    activity = building_tags(tags)
    if (
        height is None
        and floors is None
        and roof is None
        and building == "yes"
        and len(activity) == 1
        and not mapped_finish(tags)
    ):
        return None
    return {
        "activity": activity,
        "building_type": building,
        "finish": mapped_finish(tags),
        "height_m": height,
        "floors": floors,
        "roof_shape": roof,
    }
