# SPDX-License-Identifier: GPL-3.0-or-later
"""Audit mapped lifecycle evidence and compile reviewed visible treatments."""

import argparse
from collections import Counter
import json
from math import atan2, cos, degrees, radians, sin
from pathlib import Path

from shapely import constrained_delaunay_triangles
from shapely.affinity import rotate
from shapely.geometry import LineString, Point, Polygon, box, shape
from shapely.geometry.polygon import orient

from .architecture import Model
from .atlas_io import read_detail
from .landmark_next import _Side, _Surfaces
from .landmark_heritage import _rings, _walls

from .visible_settings import catalog
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

DEFAULT_CONFIG = catalog("ruins")
STATES = {"abandoned", "ruined"}


def load_catalog(path=None):
    data = json.loads(Path(path or DEFAULT_CONFIG).read_text(encoding="utf-8"))
    if data["version"] != 1:
        raise ValueError("Unsupported visible ruins catalogue")
    return data


def _local_polygon(feature, bbox):
    footprint = shape(feature["geometry"])
    if footprint.geom_type != "Polygon" or not footprint.is_valid or footprint.is_empty:
        return None, None
    lon, lat = footprint.centroid.coords[0]
    scale = metres_per_degree_lon((bbox[1] + bbox[3]) / 2)

    def local(ring):
        return [((x - lon) * scale, (lat - y) * METRES_PER_DEGREE_LAT) for x, y in ring.coords]

    return [round(lon, 10), round(lat, 10)], Polygon(
        local(footprint.exterior), [local(ring) for ring in footprint.interiors])


def _decision(properties, spec, already_modelled, config):
    activity = properties.get("activity", {})
    if already_modelled:
        return "existing_architecture"
    if activity.get("premises"):
        return "premises"
    if properties.get("roof_plan") or properties.get("cityFacts", {}).get("heritage"):
        return "protected_roof_or_heritage"
    if spec and spec["treatment"] == "hold":
        return "site_hold"
    condition = activity.get("condition")
    if condition not in STATES:
        return "status_changed"
    if spec and spec["condition"] != condition:
        return "status_changed"
    if spec and spec["treatment"] != "dormant":
        return spec["treatment"]
    if (condition == "abandoned" and properties.get("fabric", {}).get("family") not in {None, "canopy"}
            and properties.get("building_type") not in {"ruins", "construction", "demolished", "proposed"}
            and activity.get("conditionEvidence") == "Mapped lifecycle tag"
            and properties.get("buildingLight", {}).get("profile") == "dark"
            and (spec or ((activity.get("date") or "") >= config["recent_abandoned_since"]
                         and activity.get("use") in {"unknown", "industrial", "service", "office"}))):
        return "dormant"
    if (condition == "ruined" and properties.get("building_type") == "ruins"
            and activity.get("conditionEvidence") == "Mapped lifecycle tag"
            and (activity.get("date") or "") >= config["recent_ruin_since"]
            and activity.get("use") in {"unknown", "industrial", "service"}
            and properties.get("height_status") == "Synthetic"
            and not properties.get("roof_shape")):
        return "mapped_ruin"
    return "mapped_only"


def _polygons(geometry):
    if isinstance(geometry, Polygon) and not geometry.is_empty:
        yield geometry
    elif hasattr(geometry, "geoms"):
        for child in geometry.geoms:
            yield from _polygons(child)


def _horizontal(surface, polygon, color, elevation):
    for triangle in constrained_delaunay_triangles(polygon).geoms:
        points = list(orient(triangle, sign=-1).exterior.coords)[:-1]
        surface.face(color, [(x, elevation(x, z), z) for x, z in points])


def _capped_masonry(surface, polygon, height, wall, cap):
    for ring in _rings(polygon):
        for a, b in zip(ring, ring[1:]):
            if a != b:
                surface.wall(_Side(a, b), 0, 1, -2.0, height, wall)
    _horizontal(surface, polygon, cap, lambda _x, _z: height)


def _remnants(model, polygon, spec):
    """Bound the unevidenced masonry to the interior perimeter of the mapped ruin."""
    surface = _Surfaces()
    stone, top = spec["wall"], spec["cap"]
    for ring in _rings(polygon.simplify(0.13, preserve_topology=True)):
        for edge, (a, b) in enumerate(zip(ring, ring[1:])):
            line = LineString([a, b])
            if line.length < 0.3:
                continue
            count = min(8, max(1, round(line.length / spec["bay_m"])))
            for index in range(count):
                lo, hi = index / count, (index + 1) / count
                high = spec["heights_m"][(edge * 5 + index) % len(spec["heights_m"])]
                gap = min((hi - lo) * 0.24, 0.65 / line.length)
                if (index + edge) % 4 == 2:
                    hi -= gap
                start = line.interpolate(lo, normalized=True)
                end = line.interpolate(hi, normalized=True)
                strip = LineString([start, end]).buffer(spec["width_m"], single_sided=True)
                for piece in _polygons(polygon.intersection(strip)):
                    if piece.area >= 0.025:
                        _capped_masonry(surface, piece, high, stone, top)
    surface.finish(model)


def _damaged_pitched_roof(model, polygon, spec):
    """An explicit roof opening with its surviving pitched surfaces and exposed framing."""
    surface = _Surfaces()
    eave = spec["eave_m"]
    ridge_rise = spec["rise_m"]
    if spec.get("timber"):
        for ring in _rings(polygon):
            for a, b in zip(ring, ring[1:]):
                if a == b:
                    continue
                side = _Side(a, b)
                for course in range(7, round(eave / .29)):
                    level = course * .29
                    surface.wall(side, 0, 1, level-.025, level, spec["trim"], .014)
    _walls(surface, polygon, {"height_m": eave, "color": spec["wall"],
                              "trim": spec["trim"], "storeys": spec["storeys"],
                              "base": {"height_m": 1.15, "color": spec["base"]},
                              "windows": {"color": spec["opening"], "bay_m": 4.1}})
    west, north, east, south = polygon.bounds
    ridge = (north + south) / 2
    opening = spec["roof_open_x_fraction"]
    left, right = [west + (east - west) * f for f in opening]
    slot = box(left, north - 1, right, south + 1)
    retained = polygon.difference(slot)
    # Triangle vertices follow parallel roof planes, and therefore stay planar.
    def roof_y(_x, z):
        return eave + max(0, 1 - abs(z - ridge) / ((south - north) / 2)) * ridge_rise

    for side in (box(west-1, north-1, east+1, ridge), box(west-1, ridge, east+1, south+1)):
        for half in _polygons(retained.intersection(side)):
            _horizontal(surface, half, spec["roof"], roof_y)
    # Join the surviving roof profile to the footprint walls.
    for ring in _rings(polygon):
        for a, b in zip(ring, ring[1:]):
            outline = LineString((a, b)).difference(slot)
            segments = outline.geoms if hasattr(outline, "geoms") else (outline,)
            for segment in segments:
                if segment.is_empty or segment.length < .04:
                    continue
                start, end = segment.coords[0], segment.coords[-1]
                breaks = [start, end]
                if (start[1] - ridge) * (end[1] - ridge) < 0:
                    t = (ridge - start[1]) / (end[1] - start[1])
                    breaks.insert(1, (start[0] + (end[0] - start[0]) * t, ridge))
                for u, v in zip(breaks, breaks[1:]):
                    surface.face(spec["wall"], [(u[0], eave, u[1]), (v[0], eave, v[1]),
                                                 (v[0], roof_y(*v), v[1]), (u[0], roof_y(*u), u[1])])
    for fraction in (0.10, 0.29, 0.57, 0.88):
        x = left + fraction * (right - left)
        section = polygon.intersection(LineString([(x, north-1), (x, south+1)]))
        if section.geom_type == "LineString" and section.length > 1:
            _, upper, _, lower = section.bounds
            centre = (x, roof_y(x, ridge) - .16, ridge)
            for z in upper, lower:
                model.beam([x, max(eave, roof_y(x, z) - .2), z], centre, .12, spec["frame"], sides=4)
    for tower in spec.get("towers", []):
        x, z = (west + (east - west) * tower[0], north + (south - north) * tower[1])
        if polygon.buffer(-tower[2]).covers(Point(x, z)):
            model.cylinder([x, (eave + tower[3]) / 2, z],
                           tower[2], tower[2], tower[3] - eave, spec["wall"], sides=12)
    surface.finish(model)


def _visible_model(feature, bbox, spec):
    origin, polygon = _local_polygon(feature, bbox)
    if polygon is None:
        return None
    model = Model()
    if spec["treatment"] == "roof_damage":
        perimeter = list(polygon.minimum_rotated_rectangle.exterior.coords)
        start, end = max(zip(perimeter, perimeter[1:]), key=lambda edge: LineString(edge).length)
        angle = atan2(end[1] - start[1], end[0] - start[0])
        if cos(angle) < 0:
            angle -= radians(180)
        _damaged_pitched_roof(model, rotate(polygon, -degrees(angle), origin=(0, 0)), spec)

        def restore(point):
            x, y, z = point
            return [round(x*cos(angle) - z*sin(angle), 4), y,
                    round(z*cos(angle) + x*sin(angle), 4)]

        for part in model.parts:
            if part["kind"] == "mesh":
                part["vertices"] = [restore(point) for point in part["vertices"]]
            else:
                for key in ("start", "end", "center"):
                    if key in part:
                        part[key] = restore(part[key])
    else:
        _remnants(model, polygon, spec)
    if not model.parts:
        return None
    properties = feature["properties"]
    activity = properties["activity"]
    sources = [{"name": "OpenStreetMap contributors, ODbL 1.0", "url": activity["source"]}]
    return dict(target=feature["id"], origin=origin, parts=model.parts,
                name=spec.get("name") or properties.get("name") or activity.get("mappedName") or "Mapped building ruin",
                evidence=spec["evidence"], sources=sources + spec.get("sources", []))


def apply(scene, config_path=None, *, catalog=None):
    """Mutate one detail window and return its lifecycle decisions keyed by feature ID."""
    config = catalog if catalog is not None else load_catalog(config_path)
    existing = {spec["target"] for spec in scene.get("architecture", [])}
    decisions = {}
    for feature in scene["buildings"]["features"]:
        properties = feature["properties"]
        target = feature["id"]
        spec = config["sites"].get(target)
        if properties.get("activity", {}).get("condition") not in STATES and not spec:
            continue
        treatment = _decision(properties, spec, target in existing, config)
        if treatment == "dormant":
            # The ordinary façade keeps its measured or inferred geometry and its roof.
            properties["vacant_treatment"] = treatment
        if treatment in {"mapped_ruin", "reviewed_ruin", "roof_damage"}:
            model_spec = config["mapped_ruin"] if treatment == "mapped_ruin" else spec
            model = _visible_model(feature, scene["bbox"], model_spec)
            if model:
                scene.setdefault("architecture", []).append(model)
                existing.add(target)
            else:
                treatment = "unsupported_geometry"
        decisions[target] = treatment
    return decisions


def audit(folder, config_path=None):
    folder = Path(folder)
    catalog = load_catalog(config_path)
    manifest = json.loads((folder / "scene.json").read_text(encoding="utf-8"))
    records = {}
    windows = Counter()
    for entry in manifest["details"]:
        scene = read_detail(folder, entry)
        decisions = apply(scene, catalog=catalog)
        for feature in scene["buildings"]["features"]:
            target = feature["id"]
            if target not in decisions:
                continue
            props = feature["properties"]
            activity = props["activity"]
            record = records.setdefault(target, dict(
                target=target, condition=activity["condition"], source=activity.get("source"),
                source_date=activity.get("date"), area_m2=props.get("footprint_area_m2"),
                label=props.get("name") or activity.get("mappedName") or next(
                    (item["label"] for item in activity.get("addresses", [])), ""),
                windows={}))
            if target in catalog["sites"]:
                record["site_review"] = {key: value for key, value in catalog["sites"][target].items()
                                         if key in {"evidence", "sources"}}
            record["windows"][entry["id"]] = decisions[target]
            windows[decisions[target]] += 1
    return {"details_read": len(manifest["details"]),
            "unique_conditions": dict(Counter(record["condition"] for record in records.values())),
            "window_counts": dict(windows), "records": records}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("atlas", type=Path)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    args.output.write_text(json.dumps(audit(args.atlas, args.config), indent=2, sort_keys=True,
                                      ensure_ascii=False) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
