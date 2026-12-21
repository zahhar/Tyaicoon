# SPDX-License-Identifier: GPL-3.0-or-later
"""The mapped things on an airfield, read once into one shape for the stand paint and the airfield objects.

Both `airfield.py` (the paint of stand lead-in lines and numbers) and `airfield_objects.py` (control tower, jet
bridges, masts, fence and ground vehicles) need the same mapped features: stands, jet bridges, terminals, towers,
windsocks, masts, fences, aprons, taxilanes, fire stations and de-icing pads. This module reads them from either source
and gives a `Feature` each:

- `from_extract`: the OSM XML extract of an area (nodes, ways and multipolygon relations), as the area stages read it;
- `from_geojson`: OSM features `{"osm": "way/12", "tags": {...}, "geometry": GeoJSON}` of an inventory (the form
  `airports.find_airports` takes), so the same rules run on a whole region.

A feature has a stable `id` (`n12`, `w34`, `r5`), its tags and a shapely geometry in the caller's metric frame (x east,
y north). Nothing is read that is not an airfield role (`role_of`); the order is by id, so the input order never matters.
"""

from dataclasses import dataclass

import numpy as np
from shapely import transform, union_all
from shapely.geometry import LineString, Point, Polygon, box, shape
from shapely.ops import linemerge

from .geography_osm import _area_from_relation, _coordinates, _tags, area_extract_path, read_extract

# Tower types of OSM `tower:type`: the documented `airport_control` and the `aircraft_control` that airports.py reads.
TOWER_TYPES = {"airport_control", "aircraft_control"}
LIGHT_MAST_TYPES = {"lighting"}
FIRE_STATION_TAGS = (("emergency", "fire_station"), ("amenity", "fire_station"), ("aeroway", "fire_station"))
DEICING_TAGS = (("aeroway", "deicing_pad"), ("aeroway", "deicing"), ("apron", "deicing"))
# Roles of a mapped object, by the first rule that holds (`role_of`).
ROLES = ("aerodrome", "stand", "jet_bridge", "windsock", "tower", "mast", "fence", "fire_station", "deicing", "terminal", "apron",
         "taxilane", "gate", "runway", "taxiway")
# `aeroway` values drawn as areas when the way is closed; everything else closed is still a line (a fence ring).
AREA_AEROWAYS = {"aerodrome", "apron", "terminal", "hangar", "deicing_pad", "deicing", "fire_station", "tower", "control_tower"}


@dataclass(frozen=True)
class Feature:
    """One mapped object: id (`n12`, `w34`, `r5`), role (a member of ROLES), tags and its geometry in metres."""
    id: str
    role: str
    tags: dict
    geometry: object


def role_of(tags):
    """The airfield role of an OSM object's tags, or None. A tower can be `aeroway=tower|control_tower`, a
    `building=control_tower` or a `man_made=tower` of `tower:type=airport_control`; a light mast `man_made=mast` or
    `tower` of `tower:type=lighting`, or a street lamp with `lamp_mount=high_mast`."""
    aeroway = tags.get("aeroway", "")
    if aeroway == "aerodrome":
        return "aerodrome"
    if aeroway == "parking_position":
        return "stand"
    if aeroway == "jet_bridge":
        return "jet_bridge"
    if aeroway == "windsock":
        return "windsock"
    if aeroway in {"tower", "control_tower"} or tags.get("building") == "control_tower" or (
            tags.get("man_made") == "tower" and tags.get("tower:type") in TOWER_TYPES):
        return "tower"
    if (tags.get("man_made") in {"mast", "tower"} and tags.get("tower:type") in LIGHT_MAST_TYPES) or (
            tags.get("highway") == "street_lamp" and tags.get("lamp_mount") == "high_mast") or (
            tags.get("man_made") == "mast" and tags.get("lamp_mount") == "high_mast"):
        return "mast"
    if tags.get("barrier") == "fence":
        return "fence"
    if any(tags.get(k) == v for k, v in FIRE_STATION_TAGS):
        return "fire_station"
    if any(tags.get(k) == v for k, v in DEICING_TAGS):
        return "deicing"
    if aeroway == "terminal" or tags.get("building") == "terminal":
        return "terminal"
    if aeroway == "apron":
        return "apron"
    if aeroway == "taxilane":
        return "taxilane"
    if aeroway == "gate":
        return "gate"
    if aeroway in {"runway", "taxiway"}:
        return aeroway
    return None


def _closed(coords):
    return len(coords) >= 4 and coords[0] == coords[-1]


def _areal(tags):
    return tags.get("aeroway") in AREA_AEROWAYS or tags.get("aeroway") == "parking_position" or bool(tags.get("building")) or tags.get("area") == "yes" or any(
        tags.get(k) == v for k, v in (*FIRE_STATION_TAGS, *DEICING_TAGS))


def from_extract(context, nodes, ways, relations, to_metric):
    """[Feature] of the area's OSM extract. `nodes` is {id: (lon, lat)}, `ways` {id: element}, `relations` {id: element}
    as `geography_osm._document` gives them; the extract is read again for the tags of the nodes, which the document
    does not keep. `to_metric(lon, lat)` gives metres."""
    out = []
    for node in read_extract(area_extract_path(context)).findall("node"):
        tags = _tags(node)
        role = role_of(tags) if tags else None
        if role and role not in {"apron", "taxilane", "runway", "taxiway"}:
            out.append(Feature(f"n{node.get('id')}", role, tags, Point(to_metric(float(node.get("lon")), float(node.get("lat"))))))
    for key, way in ways.items():
        tags = _tags(way)
        role = role_of(tags) if tags else None
        if role is None:
            continue
        try:
            coords = _coordinates(way, nodes)
        except KeyError:
            continue
        points = [to_metric(x, y) for x, y in coords]
        if len(points) < 2:
            continue
        if _closed(coords) and _areal(tags) and role != "fence":
            polygon = Polygon(points)
            if not polygon.is_valid:
                polygon = polygon.buffer(0)
            if polygon.is_empty or polygon.area <= 0 or polygon.geom_type not in {"Polygon", "MultiPolygon"}:
                continue
            out.append(Feature(f"w{key}", role, tags, polygon))
        else:
            line = LineString(points)
            if line.length > 0:
                out.append(Feature(f"w{key}", role, tags, line))
    for key, relation in relations.items():
        tags = _tags(relation)
        role = role_of(tags) if tags.get("type") == "multipolygon" else None
        if role is None:
            continue
        members = {m.get("ref") for m in relation.findall("member") if m.get("type") == "way"}
        if not members.issubset(ways):                   # the extract cuts the area: build it from the members present
            area = _partial_area(relation, ways, nodes, to_metric, context.bbox)
            if area is not None:
                out.append(Feature(f"r{key}", role, dict(tags, **{"x-partial": "members present, closed by their chords, clipped to the window"}), area))
            continue
        try:
            area = _area_from_relation(relation, ways, nodes)
        except KeyError:
            area = None
        if area is not None and not area.is_empty:
            out.append(Feature(f"r{key}", role, tags, _metric(area, to_metric)))
    return sorted(out, key=lambda f: _order(f.id))


def _partial_area(relation, ways, nodes, to_metric, bbox):
    """The outer rings of a multipolygon relation from the member ways that are in the extract, in metres and clipped to
    the window `bbox` (west, south, east, north): closed rings as they are, an open chain closed by the chord between its
    ends. None when nothing usable is present."""
    lines = []
    for member in relation.findall("member"):
        if member.get("type") != "way" or (member.get("role") or "outer") != "outer" or member.get("ref") not in ways:
            continue
        try:
            coords = _coordinates(ways[member.get("ref")], nodes)
        except KeyError:
            continue
        if len(coords) >= 2:
            lines.append(LineString([to_metric(x, y) for x, y in coords]))
    if not lines:
        return None
    pieces = []
    for merged in getattr(linemerge(lines), "geoms", [linemerge(lines)]):
        if len(merged.coords) >= 3:
            polygon = Polygon(merged.coords)
            polygon = polygon if polygon.is_valid else polygon.buffer(0)
            if polygon.geom_type in {"Polygon", "MultiPolygon"} and polygon.area > 0:
                pieces.append(polygon)
    if not pieces:
        return None
    (x0, y0), (x1, y1) = to_metric(bbox[0], bbox[1]), to_metric(bbox[2], bbox[3])
    area = union_all(pieces).intersection(box(min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)))
    return area if not area.is_empty and area.geom_type in {"Polygon", "MultiPolygon"} else None


def _metric(geometry, to_metric):
    """The geometry (lon, lat) in metres: `to_metric(lon, lat)` is applied to each vertex."""
    return transform(geometry, lambda coords: np.array([to_metric(float(x), float(y)) for x, y in coords]))


def _order(identifier):
    kind, number = identifier[0], identifier[1:]
    return ({"n": 0, "w": 1, "r": 2}.get(kind, 3), int(number) if number.isdigit() else 0, number)


def from_geojson(features, to_metric):
    """[Feature] of OSM features `{"osm": "way/12", "tags": {...}, "geometry": GeoJSON (lon, lat)}`: the objects that
    have an airfield role. A feature whose geometry is empty or of an unknown type is skipped."""
    out = []
    for raw in features:
        tags = {str(k): str(v) for k, v in (raw.get("tags") or {}).items()}
        role = role_of(tags) if tags else None
        if role is None or not raw.get("geometry"):
            continue
        kind, _, number = str(raw["osm"]).partition("/")
        try:
            geometry = shape(raw["geometry"])
            if geometry.is_empty:
                continue
            geometry = _metric(geometry, to_metric)
            if geometry.geom_type in {"Polygon", "MultiPolygon"} and not geometry.is_valid:
                geometry = geometry.buffer(0)
        except Exception:    # noqa: BLE001 - an inventory of messy map data must not stop on one object
            continue
        if geometry.geom_type not in {"Point", "LineString", "MultiLineString", "Polygon", "MultiPolygon"} or geometry.is_empty:
            continue
        if role == "fence" and geometry.geom_type in {"Polygon", "MultiPolygon"}:
            geometry = geometry.boundary
        if role == "stand" and geometry.geom_type == "LineString" and len(geometry.coords) >= 4 and geometry.is_closed:
            ring = Polygon(geometry.coords)                  # a closed stand way is a stand drawn as an area
            ring = ring if ring.is_valid else ring.buffer(0)
            if ring.geom_type == "Polygon" and ring.area > 0:
                geometry = ring
        out.append(Feature(f"{kind[0]}{number}", role, tags, geometry))
    return sorted(out, key=lambda f: _order(f.id))


def mast_positions(context):
    """[(lon, lat)] of the mapped floodlight masts (`role_of` gives "mast") that are nodes of the area's extract."""
    out = []
    for node in read_extract(area_extract_path(context)).findall("node"):
        tags = _tags(node)
        if tags and role_of(tags) == "mast":
            out.append((float(node.get("lon")), float(node.get("lat"))))
    return out
