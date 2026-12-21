# SPDX-License-Identifier: GPL-3.0-or-later
"""Shared local-metre helpers for longitude/latitude geometry.

The harness and the game measure small areas in an equirectangular frame: a degree of latitude is
METRES_PER_DEGREE_LAT and a degree of longitude METRES_PER_DEGREE_LON_EQUATOR times the cosine of the
latitude (the frame's own, or the bbox middle's). LocalFrame is the city frame that the tiles and the game share;
NorthFrame is a north-up frame around any point.
"""

import math

from shapely.geometry.polygon import orient

METRES_PER_DEGREE_LAT = 111132
METRES_PER_DEGREE_LON_EQUATOR = 111320


def metres_per_degree_lon(latitude):
    """Metres in one degree of longitude at `latitude` (degrees)."""
    return METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(latitude))


class LocalFrame:
    """The city frame of the tiles and the game: metres east (x) and south (z) of an origin [lon, lat].

    A degree of longitude is METRES_PER_DEGREE_LON_EQUATOR * cos(lat0 * pi / 180), written as the game writes it
    (geometry.js, base-worker.js), so the harness and the viewer agree to the last bit.
    """

    def __init__(self, origin):
        self.lon0, self.lat0 = origin
        self.metres_lon = METRES_PER_DEGREE_LON_EQUATOR * math.cos(self.lat0 * math.pi / 180)

    def project(self, lon, lat):
        return (lon - self.lon0) * self.metres_lon, (self.lat0 - lat) * METRES_PER_DEGREE_LAT

    def unproject(self, x, z):
        return self.lon0 + x / self.metres_lon, self.lat0 - z / METRES_PER_DEGREE_LAT


class NorthFrame:
    """Metres east (x) and north (y) of a point, for local geometry checks; `back` rounds to `digits` decimals."""

    def __init__(self, lon, lat, digits=8):
        self.lon, self.lat, self.digits = lon, lat, digits
        self.kx, self.ky = metres_per_degree_lon(lat), METRES_PER_DEGREE_LAT

    def to(self, c):
        return ((c[0] - self.lon) * self.kx, (c[1] - self.lat) * self.ky)

    def back(self, xy):
        return [round(xy[0] / self.kx + self.lon, self.digits), round(xy[1] / self.ky + self.lat, self.digits)]


def cumulative(points):
    """Running distance along a polyline, starting at 0 (same units as the points)."""
    out = [0.0]
    for a, b in zip(points, points[1:]):
        out.append(out[-1] + math.dist(a, b))
    return out


def polygon_rings(polygon):
    """A shapely polygon's rings as coordinate lists: the exterior counter-clockwise, then the holes."""
    polygon = orient(polygon, sign=1)
    yield list(polygon.exterior.coords)
    for hole in polygon.interiors:
        yield list(hole.coords)
