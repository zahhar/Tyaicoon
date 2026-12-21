# SPDX-License-Identifier: GPL-3.0-or-later
"""Grade configured sports grounds on the coarse terrain grid."""


from shapely import affinity
from shapely.geometry import Point, shape
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon


def grade_sports_surfaces(context, geography, terrain):
    """Apply estimated levels and blend to the surrounding source terrain."""
    grades = context.config.get("graded_sports_surfaces")
    if not grades:
        return
    by_id = {feature["id"]: feature for feature in geography["features"]}
    west, south, east, north = terrain["bbox"]
    columns, rows = terrain["columns"], terrain["rows"]
    xscale = metres_per_degree_lon((north + south) / 2)
    yscale = METRES_PER_DEGREE_LAT
    for target, grade in grades.items():
        feature = by_id[target]
        if feature["properties"]["kind"] != "stadium":
            raise ValueError(f"Expected a stadium footprint for terrain grade {target}.")
        outline = affinity.scale(shape(feature["geometry"]), xscale, yscale, origin=(0, 0))
        flat = outline.buffer(grade["level_margin_m"])
        transition = grade["blend_width_m"]
        for row in range(rows):
            y = (north - row * (north - south) / (rows - 1)) * yscale
            for column in range(columns):
                x = (west + column * (east - west) / (columns - 1)) * xscale
                weight = max(0, 1 - flat.distance(Point(x, y)) / transition)
                if weight:
                    i = row * columns + column
                    original = terrain["elevations"][i]
                    terrain["elevations"][i] = round(original + weight * (grade["level_m"] - original), 2)
    terrain["graded_sports_surfaces"] = grades
