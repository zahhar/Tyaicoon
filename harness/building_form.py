# SPDX-License-Identifier: GPL-3.0-or-later
"""Generic building forms from a footprint and its neighbours: the geometry of a block, never a regional name."""

import math

from shapely import STRtree, affinity
from shapely.geometry import Polygon, shape

from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

FORMS = ("detached", "row", "perimeter", "slab", "point", "big-box", "block")
THRESHOLDS = dict(
    small_area_m2=250,
    wall_gap_m=0.4,
    shared_wall_min_m=2.0,
    court_min_area_m2=15,
    slab_max_depth_m=16,
    slab_min_length_ratio=3.0,
    slab_min_fill=0.7,
    slab_end_contact_max_ratio=2.5,
    point_max_length_ratio=1.6,
    point_min_height_m=25,
    big_box_min_area_m2=1500,
    big_box_max_height_m=12,
)


def thresholds(overrides=None):
    """The named defaults with a profile's overrides applied (unknown names and non-numbers are errors)."""
    merged = dict(THRESHOLDS)
    for name, value in (overrides or {}).items():
        if name not in THRESHOLDS:
            raise ValueError(f"Unknown form threshold {name!r}. Known: {', '.join(sorted(THRESHOLDS))}")
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            raise ValueError(f"Form threshold {name!r} must be a finite number")
        merged[name] = value
    return merged


def _courts(polygon, minimum):
    parts = getattr(polygon, "geoms", [polygon])
    return any(
        part.geom_type == "Polygon" and any(Polygon(ring).area >= minimum for ring in part.interiors)
        for part in parts
    )


def _extent(polygon):
    """Depth (short side) and length (long side) of the minimum rotated rectangle, and how much of it is filled."""
    rectangle = polygon.minimum_rotated_rectangle
    if rectangle.geom_type != "Polygon":
        return 0.0, 0.0, 1.0
    points = list(rectangle.exterior.coords)
    a, b = math.dist(points[0], points[1]), math.dist(points[1], points[2])
    depth, length = min(a, b), max(a, b)
    return depth, length, (polygon.area / rectangle.area if rectangle.area else 1.0)


def classify_footprints(items, thresholds_=None):
    """`items` is a list of (id, polygon in local metres, height_m or None). Returns {id: {form, depth_m, length_m}}.

    Order of decision: a court or a shared wall makes a building part of a block edge (a small one a row house, a slab
    that touches its neighbours only at its short ends stays a slab, a very large low one a big box, else perimeter); a
    freestanding small building is detached, then slab, point, big box, else block. `attached` tells whether the
    building shares a wall of at least `shared_wall_min_m` with a neighbour, whatever its form. Results depend on the
    geometry only, not on the order of the input."""
    t = thresholds_ or THRESHOLDS
    items = sorted(items, key=lambda item: str(item[0]))
    polygons = [polygon for _, polygon, _ in items]
    tree = STRtree(polygons)
    result = {}
    for index, (identifier, polygon, height) in enumerate(items):
        depth, length, fill = _extent(polygon)
        near = [int(other) for other in tree.query(polygon, predicate="dwithin", distance=t["wall_gap_m"])]
        zone = polygon.buffer(t["wall_gap_m"]) if len(near) > 1 else None
        contacts = (polygons[other].boundary.intersection(zone).length for other in near if other != index)
        walls = [contact for contact in contacts if contact >= t["shared_wall_min_m"]]
        shared = bool(walls)
        area = polygon.area
        # Slab-shaped: shallow, long and filling its rectangle. A chain of slabs end to end shares two end walls,
        # about one depth each; a slab beside a neighbour shares a side, at least three depths.
        slab_shaped = (
            depth <= t["slab_max_depth_m"]
            and length >= t["slab_min_length_ratio"] * depth
            and fill >= t["slab_min_fill"]
        )
        big = area >= t["big_box_min_area_m2"] and height is not None and height <= t["big_box_max_height_m"]
        if _courts(polygon, t["court_min_area_m2"]):
            form = "perimeter"
        elif shared and area < t["small_area_m2"]:
            form = "row"
        elif shared and slab_shaped and sum(walls) <= t["slab_end_contact_max_ratio"] * depth:
            form = "slab"
        elif shared:
            form = "big-box" if big else "perimeter"
        elif area < t["small_area_m2"]:
            form = "detached"
        elif slab_shaped:
            form = "slab"
        elif (
            depth
            and length / depth < t["point_max_length_ratio"]
            and (height or 0) >= t["point_min_height_m"]
        ):
            form = "point"
        else:
            form = "big-box" if big else "block"
        result[identifier] = dict(
            form=form, depth_m=round(depth, 1), length_m=round(length, 1), attached=shared
        )
    return result


def classify_forms(features, latitude, thresholds_=None):
    """Forms of version 1 scene features (WGS84 footprints), projected to local metres at `latitude`."""
    scale_x = metres_per_degree_lon(latitude)
    items = [
        (
            feature["id"],
            affinity.scale(shape(feature["geometry"]), xfact=scale_x, yfact=METRES_PER_DEGREE_LAT, origin=(0, 0)),
            (feature.get("properties") or {}).get("height_m"),
        )
        for feature in features
    ]
    return classify_footprints(items, thresholds(thresholds_))
