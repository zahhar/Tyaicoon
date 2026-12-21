# SPDX-License-Identifier: GPL-3.0-or-later
"""Apply dated construction evidence to existing, owned detail windows."""

import argparse
from collections import Counter
import json
from math import ceil
from pathlib import Path

from shapely import constrained_delaunay_triangles, get_parts
from shapely.geometry import LineString, Polygon, box, shape
from shapely.geometry.polygon import orient
from shapely.ops import nearest_points

from .architecture import Model
from .atlas_io import read_detail
from .landmark_construction import CONCRETE, FENCE, FENCE_POST, OPENING, SLAB_EDGE, _post, construction_site
from .landmark_next import _Side, _Surfaces

from .visible_settings import catalog
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

DEFAULT_CONFIG = catalog("sites")


def load_config(path=DEFAULT_CONFIG):
    profile = json.loads(Path(path).read_text())
    targets = {}
    for site in profile["sites"]:
        for target in site.get("targets", []):
            if target in targets:
                raise ValueError(f"Duplicate construction target: {target}")
            targets[target] = site
    return targets


def _panel(surface, polygon, height, color):
    for tri in constrained_delaunay_triangles(polygon).geoms:
        surface.face(color, [(x, height, z) for x, z in list(orient(tri, sign=-1).exterior.coords)[:-1]])


def _walls(surface, ring, low, high, color):
    for a, b in zip(ring, ring[1:]):
        if a != b:
            surface.wall(_Side(a, b), 0, 1, low, high, color)


def _stadium_roof(model, footprint, params):
    """The mapped open bowl, concrete tiers, exposed steel and an incomplete roof."""
    if len(footprint.interiors) != 1:
        raise ValueError("The stadium stage requires a mapped bowl opening")
    surface = _Surfaces()
    field = Polygon(footprint.interiors[0])
    outer = Polygon(footprint.exterior)
    rim, roof = params["rim_m"], params["roof_m"]
    # Use measured map outlines for the bowl. Heights and intermediate tiers are schematic.
    _walls(surface, outer.exterior.coords, -1, rim, CONCRETE)
    steps = params["tiers"]
    for n in range(steps):
        low = field.buffer(n * params["tier_width_m"], join_style="mitre")
        high = field.buffer((n + 1) * params["tier_width_m"], join_style="mitre")
        tread = high.intersection(outer).difference(low)
        top = 1.1 + (n + 1) * (rim - 1.1) / steps
        _panel(surface, tread, top, CONCRETE if n % 2 else SLAB_EDGE)
        _walls(surface, low.exterior.coords, top - (rim - 1.1) / steps, top, SLAB_EDGE)
    concourse = outer.difference(high)
    _panel(surface, concourse, rim, CONCRETE)

    # Keep the schematic extent of the roof separate from surveyed dimensions.
    inner_eave = field.buffer(params["roof_setback_m"], join_style="mitre")
    south = outer.bounds[3]
    coverage = box(outer.bounds[0], outer.bounds[1], outer.bounds[2],
                   outer.bounds[1] + (south - outer.bounds[1]) * params["roof_cover_fraction"])
    _panel(surface, outer.difference(inner_eave).intersection(coverage), roof, "#969d9e")
    for ring in (outer.exterior, inner_eave.exterior):
        _walls(surface, ring.coords, roof - .85, roof + .08, "#5c6870")
    length = outer.exterior.length
    n = ceil(length / 7)
    for i in range(n):
        near = outer.exterior.interpolate(i / n, normalized=True)
        far = nearest_points(near, inner_eave.exterior)[1]
        if near.distance(far) < 1:
            continue
        # A tapered full-span beam for each steel bay, with a second diagonal chord.
        side = _Side(near.coords[0], far.coords[0])
        a, b = side.at(0, .13), side.at(1, .13)
        c, d = side.at(1, -.13), side.at(0, -.13)
        surface.face("#707e83", [(a[0], roof - .18, a[1]), (b[0], roof - .18, b[1]),
                                 (c[0], roof - .18, c[1]), (d[0], roof - .18, d[1])])
        surface.face("#5c6870", [(a[0], roof - 2.2, a[1]), (b[0], roof - .33, b[1]),
                                 (c[0], roof - .33, c[1]), (d[0], roof - 2.2, d[1])])
        x, z = side.at(.045)
        _post(surface, x, z, rim, roof - .23, .6, CONCRETE)
    surface.finish(model)
    return roof + .08


def _structural_shell(model, footprint, params):
    """A roofed structure with dark openings and unfinished concrete facades."""
    height = params["levels"] * params["floor_m"]
    surface = _Surfaces()
    polygon = orient(footprint, sign=1)
    for ring in (polygon.exterior, *polygon.interiors):
        for a, b in zip(ring.coords, list(ring.coords)[1:]):
            if a == b:
                continue
            side = _Side(a, b)
            bays = max(1, round(side.length / params.get("bay_m", 4)))
            for level in range(params["levels"]):
                low, high = level * params["floor_m"], (level + 1) * params["floor_m"]
                surface.wall(side, 0, 1, low, low + .65, CONCRETE)
                surface.wall(side, 0, 1, high - .45, high, SLAB_EDGE)
                for i in range(bays):
                    left, right = i / bays, (i + 1) / bays
                    infill = (right - left) * .17
                    surface.wall(side, left, left + infill, low + .65, high - .45, CONCRETE)
                    surface.wall(side, left + infill, right, low + .65, high - .45, OPENING, -.08)
    _walls(surface, polygon.exterior.coords, -1, 0, SLAB_EDGE)
    _panel(surface, polygon, height, "#777d7e")
    surface.finish(model)
    return height


def _worksite_perimeter(model, polygon, geography, local):
    """Hoarding cues on an active mapped site with no confirmed structural stage."""
    boundary = polygon.buffer(-.8, join_style="mitre").boundary
    for feature in geography:
        props = feature["properties"]
        kind = props.get("kind")
        geometry = feature["geometry"]
        if kind not in {"road", "path", "railway", "rail"} or geometry["type"] != "LineString":
            continue
        line = LineString(local(geometry["coordinates"]))
        margin = (props.get("width") or 7) / 2 + 1.5 if kind == "road" else 2.5
        if line.distance(boundary) < margin:
            boundary = boundary.difference(line.buffer(margin))
    surface = _Surfaces()
    for line in get_parts(boundary):
        if line.length < 1:
            continue
        for a, b in zip(line.coords, list(line.coords)[1:]):
            side = _Side(a, b)
            if side.length < .5:
                continue
            surface.wall(side, 0, 1, -.25, 2, FENCE)
            for i in range(ceil(side.length / 3.5)):
                x, z = side.at(i * 3.5 / side.length)
                _post(surface, x, z, -.25, 2.08, .1, FENCE_POST)
    surface.finish(model)
    return 2.08


def _compile(scene, feature, site):
    footprint = shape(feature["geometry"])
    if footprint.geom_type != "Polygon" or footprint.is_empty or not footprint.is_valid:
        raise ValueError(f"Expected a valid construction polygon for {feature['id']}")
    lon, lat = footprint.centroid.coords[0]
    _, south, _, north = scene["bbox"]
    scale_x = metres_per_degree_lon((south + north) / 2)

    def local(ring):
        return [((x - lon) * scale_x, (lat - y) * METRES_PER_DEGREE_LAT) for x, y in ring]

    shell = local(footprint.exterior.coords)
    holes = [local(hole.coords) for hole in footprint.interiors]
    model = Model()
    params = site["params"]
    match params["stage"]:
        case "stadium_roof":
            height = _stadium_roof(model, Polygon(shell, holes), params)
        case "structural_shell":
            height = _structural_shell(model, Polygon(shell, holes), params)
        case "worksite_perimeter":
            height = _worksite_perimeter(model, Polygon(shell, holes), scene["geography"]["features"], local)
        case "foundation" | "frame":
            if holes:
                raise ValueError(f"Construction stage requires explicit treatment of holes for {feature['id']}")
            construction_site(model, dict(id=feature["id"], ring=shell, params=params))
            height = model.massing["body"]["height_m"]
        case stage:
            raise ValueError(f"Unsupported visible construction stage: {stage}")
    if not model.parts:
        raise ValueError(f"No safe geometry remains for {feature['id']}")
    return (dict(target=feature["id"], name=site["name"], origin=[round(lon, 10), round(lat, 10)],
                 parts=model.parts, evidence=site["evidence"], sources=site["sources"]), round(height, 2))


def clear_tree_inventory(scene, feature):
    """Exclude superseded tree points within a confirmed cleared site, including its open court."""
    exterior = Polygon(shape(feature["geometry"]).exterior)
    trees = scene.get("vegetation", {}).get("features", [])
    removed = {tree["id"] for tree in trees
               if tree["properties"].get("kind") == "tree"
               and tree["properties"].get("inventoryId") is not None
               and exterior.contains(shape(tree["geometry"]))}
    trees[:] = [tree for tree in trees if tree["id"] not in removed]
    return removed


def apply(scene, config_path=None, protected_targets=()):
    """Update one owned detail in place. The existing model always wins conflicts."""
    catalogue = load_config(Path(config_path) if config_path else DEFAULT_CONFIG)
    report = dict(applied=[], retained=[], corrected=[], protected=[])
    architecture = {entry["target"]: entry for entry in scene.get("architecture", [])}
    for feature in scene["buildings"]["features"]:
        target = feature["id"]
        if not (site := catalogue.get(target)):
            continue
        if target in protected_targets:
            report["protected"].append(target)
            continue
        disposition = site["disposition"]
        if disposition == "existing":
            report["retained" if target in architecture else "protected"].append(target)
            continue
        if target in architecture:
            own = architecture[target].get("evidence") == site["evidence"]
            report["retained" if own else "protected"].append(target)
            continue
        props = feature["properties"]
        activity = props.get("activity", {})
        if activity.get("condition") != "under construction":
            if activity.get("conditionEvidence") == site["evidence"]:
                report["retained"].append(target)
            else:
                report["protected"].append(target)
            continue
        if disposition == "status":
            activity.update(condition=site["condition"], conditionEvidence=site["evidence"])
            props.update(site.get("properties", {}))
            report["corrected"].append(target)
            continue
        model, height = _compile(scene, feature, site)
        if site["params"].get("clear_tree_inventory_inside"):
            clear_tree_inventory(scene, feature)
        props.update(height_m=height, height_status="Estimated", height_method="Dated construction-stage geometry",
                     height_source=site["sources"][0]["url"], name=site["name"], buildingLight={"profile": "dark"})
        activity.update(conditionEvidence=site["evidence"])
        scene.setdefault("architecture", []).append(model)
        report["applied"].append(target)
    return report


def audit(city_dir, config_path=DEFAULT_CONFIG):
    """Run the pass against the actual joined scene and record every matched host."""
    manifest = json.loads((city_dir / "scene.json").read_bytes())
    expected = set(load_config(config_path))
    seen, changes, totals = set(), {}, Counter()
    for entry in manifest["details"]:
        scene = read_detail(city_dir, entry)
        report = apply(scene, config_path)
        covered = {target for items in report.values() for target in items}
        if covered:
            if duplicates := sorted(covered & seen):
                raise ValueError(f"Duplicate owned construction targets: {duplicates}")
            changes[entry["id"]] = report
            seen.update(covered)
            totals.update({k: len(v) for k, v in report.items()})
    return dict(details=changes, totals=dict(totals), missing=sorted(expected - seen))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("city_dir", type=Path)
    parser.add_argument("--config", type=Path, default=DEFAULT_CONFIG)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    result = audit(args.city_dir, args.config)
    rendered = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    if args.output:
        args.output.write_text(rendered)
    else:
        print(rendered, end="")
    return bool(result["missing"])


if __name__ == "__main__":
    raise SystemExit(main())
