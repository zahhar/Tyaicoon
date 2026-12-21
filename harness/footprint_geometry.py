# SPDX-License-Identifier: GPL-3.0-or-later
"""Repair polygonal parts while retaining courtyards."""

from shapely import make_valid
from shapely.geometry import MultiPolygon
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon


def _polygon_parts(geometry):
    if geometry.is_empty:
        return []
    if geometry.geom_type == "Polygon":
        return [geometry]
    if geometry.geom_type in {"MultiPolygon", "GeometryCollection"}:
        return [part for child in geometry.geoms for part in _polygon_parts(child)]
    return []


def _as_polygon(geometry):
    parts = _polygon_parts(make_valid(geometry))
    if not parts:
        return None
    if len(parts) == 1:
        return parts[0]
    return MultiPolygon(parts)


def projection(bbox):
    """Use one local tangent plane for masks and footprints, metres east and north."""
    west, south, east, north = bbox
    lon, lat = (west + east) / 2, (south + north) / 2
    kx, ky = metres_per_degree_lon(lat), METRES_PER_DEGREE_LAT

    def metres(x, y):
        return (x - lon) * kx, (y - lat) * ky

    def wgs84(x, y):
        return lon + x / kx, lat + y / ky

    return metres, wgs84
