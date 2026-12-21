# SPDX-License-Identifier: GPL-3.0-or-later
"""Map individual trees and record the evidence for their dimensions."""

import math
from collections import Counter
from hashlib import sha256

from shapely import STRtree, transform
from shapely.geometry import Point, shape

from .geography_osm import OSM_SOURCE
from .osm_values import length_m

FORMS = {
    "tilia": "lime",
    "betula": "birch",
    "populus": "columnar",
    "thuja": "columnar",
    **dict.fromkeys(("pinus", "picea", "taxus", "abies", "larix", "chamaecyparis", "pseudotsuga"), "conifer"),
}


def _metres(value):
    """A positive OSM length in metres (osm_values.length_m), else None."""
    metres = length_m(value)
    return metres if metres else None


def _variation(identifier):
    return int.from_bytes(sha256(identifier.encode()).digest()[:4], "big") / 2**32


def _finish(
    identifier, coordinates, properties, position, species, height, trunk, crown, estimated_height=None
):
    form = properties["form"]
    scale = _variation(identifier)
    model_height = height or estimated_height or (6.2 + 5.2 * scale)
    if form == "stump":
        height = None
        model_height = 0.28
    spread = {"lime": 0.57, "columnar": 0.33, "conifer": 0.44, "birch": 0.46}.get(form, 0.62)
    model_trunk = trunk or max(0.055, model_height * (0.021 + 0.008 * scale))
    model_crown = crown or max(0.16, model_height * spread * (0.87 + 0.26 * scale))
    if form in {"dead", "stump"}:
        crown = None
        model_crown = model_trunk if form == "stump" else model_height * 0.35
    fallback = "Synthetic" if position == "Synthetic" else "Estimated"
    properties.update(
        kind="tree",
        height_m=round(model_height, 2),
        crown_diameter_m=round(model_crown, 2),
        trunk_diameter_m=round(model_trunk, 3),
        evidence=dict(
            position=position,
            species=species,
            height="Observed" if height else fallback,
            trunk="Observed" if trunk else fallback,
            crown="Observed" if crown else fallback,
        ),
    )
    return {
        "type": "Feature",
        "id": identifier,
        "geometry": {"type": "Point", "coordinates": coordinates},
        "properties": properties,
    }


def _osm_observation(feature):
    p = feature["properties"]
    genus = p.get("genus") or (p.get("species") or "").split(" ")[0] or None
    form = FORMS.get(
        (genus or "").lower(), "conifer" if p.get("leaf_type") == "needleleaved" else "broadleaf"
    )
    circumference = _metres(p.get("circumference"))
    return dict(
        form=form,
        genus=genus,
        species=p.get("species"),
        leafType=p.get("leaf_type"),
        osmId=p["osmId"],
        osmTimestamp=p.get("sourceTimestamp"),
        sourceUrl=OSM_SOURCE["url"],
    ), (
        _metres(p.get("height")),
        circumference / math.pi if circumference else None,
        _metres(p.get("diameter_crown")),
    )


def match_inventory(mapped, municipal, project, id_field):
    """Accept reciprocal nearest points within four metres with at least one metre of clearance."""
    if not mapped or not municipal:
        return {}, {}
    from scipy.spatial import cKDTree

    osm_xy = [project(*f["geometry"]["coordinates"]) for f in mapped]
    inventory_xy = [project(*coords) for coords, _ in municipal]
    osm_tree = cKDTree(osm_xy)
    tree = cKDTree(inventory_xy)
    municipal_dist, municipal_indices = tree.query(osm_xy, k=2)
    osm_dist, osm_indices = osm_tree.query(inventory_xy, k=2)
    matches, unresolved = {}, {}
    for i, (dist, nearest) in enumerate(zip(municipal_dist, municipal_indices)):
        j = int(nearest[0])
        if dist[0] > 4:
            continue
        if i == osm_indices[j][0] and dist[1] - dist[0] >= 1 and osm_dist[j][1] - osm_dist[j][0] >= 1:
            matches[j] = i
        else:
            candidates = tree.query_ball_point(osm_xy[i], 4)
            unresolved[i] = sorted(municipal[k][1][id_field] for k in candidates)
    return matches, unresolved


def woodland_fill(land_cover, trees, project, unproject, sparse_woodlands=(), stride=1, *, source_url=None):
    """Fill unrecorded components and surveyed gaps in explicitly reviewed woods."""

    if type(stride) is not int or not 1 <= stride <= 3:
        raise ValueError("Woodland stride must be 1, 2 or 3.")
    available = {f["id"] for f in land_cover["features"] if f["properties"]["cover"] == "woodland"}
    if set(sparse_woodlands) - available:
        raise ValueError("Unknown sparse woodland")
    index = STRtree([Point(f["geometry"]["coordinates"]) for f in trees])
    if sparse_woodlands:
        metric_index = STRtree([Point(project(*f["geometry"]["coordinates"])) for f in trees])
    for cover in land_cover["features"]:
        if cover["properties"]["cover"] != "woodland":
            continue
        geometry = shape(cover["geometry"])
        parts = geometry.geoms if geometry.geom_type == "MultiPolygon" else [geometry]
        sparse = cover["id"] in sparse_woodlands
        for part in parts:
            if not sparse and len(index.query(part, predicate="intersects")):
                continue
            polygon = transform(part, project, interleaved=False)
            if sparse:
                # The resolved cover has already removed roads, paths, buildings,
                # water and other mapped surfaces. Keep trunks back from their edges.
                polygon = polygon.buffer(-2.5)
            if polygon.is_empty:
                continue
            left, bottom, right, top = polygon.bounds
            # Keep a subset of the original 9 m grid. A shared trunk keeps its
            # identity, coordinates and crown even across a change of density.
            step = 9
            def cells(low, high):
                return range(math.floor(low / (step * stride)) * stride, math.ceil(high / step), stride)

            for i in cells(left, right):
                for j in cells(bottom, top):
                    identifier = f"wood-tree-{i}-{j}"
                    x = (i + 0.18 + 0.64 * _variation(identifier + "x")) * step
                    y = (j + 0.18 + 0.64 * _variation(identifier + "y")) * step
                    point = Point(x, y)
                    if not polygon.contains(point):
                        continue
                    if sparse and len(metric_index.query(point, predicate="dwithin", distance=9)):
                        continue
                    leaf_type = cover["properties"].get("leafType")
                    needle = leaf_type == "needleleaved" or (
                        leaf_type not in {"broadleaved", "needleleaved"} and _variation(identifier + "f") < 0.28)
                    props = dict(form="conifer" if needle else "broadleaf", leafType=leaf_type,
                                 species=None, genus=None, coverId=cover["id"], sourceUrl=source_url or OSM_SOURCE["url"])
                    yield _finish(identifier, list(unproject(x, y)), props, "Synthetic", "Unknown", None, None, None)


def street_clearance(trees, geography, review, project):
    """Withhold only reviewed trunks still intersecting a surface at ground level."""
    streets = {f["id"]: f for f in geography["features"] if f["id"] in review}
    by_id = {f["id"]: f for f in trees}
    conflicts = {}
    for street_id, tree_ids in review.items():
        feature = streets.get(street_id)
        if not feature:
            raise ValueError(f"Unknown tree clearance street: {street_id}")
        props = feature["properties"]
        width = props.get("width")
        if (props.get("kind") not in {"road", "path"} or feature["geometry"]["type"] != "LineString"
                or props.get("bridge") or props.get("tunnel") or props.get("deck_outline_id")
                or not isinstance(width, (int, float)) or not math.isfinite(width) or width <= 0):
            raise ValueError(f"Expected a ground street with a width: {street_id}")
        line = transform(shape(feature["geometry"]), project, interleaved=False)
        surface = line.buffer(width / 2, cap_style="flat")
        for tree_id in tree_ids:
            tree = by_id.get(tree_id)
            if tree is None:
                continue  # The inventory may have changed since review.
            coords = tree["geometry"]["coordinates"]
            radius = tree["properties"]["trunk_diameter_m"] / 2
            if surface.distance(Point(project(*coords))) < radius:
                conflict = conflicts.setdefault(tree_id, dict(id=tree_id, coordinates=coords, streets=[]))
                conflict["streets"].append(street_id)
    return [tree for tree in trees if tree["id"] not in conflicts], list(conflicts.values())


def clear_obstacles(trees, buildings, geography):
    # Document discrepancies instead of moving a surveyed trunk out of a roof or river.
    forbidden = [shape(f["geometry"]) for f in buildings["features"]]
    forbidden += [shape(f["geometry"]) for f in geography["features"] if f["properties"]["kind"] == "water"
                  and f["geometry"]["type"] in {"Polygon", "MultiPolygon"}]
    obstacles = STRtree(forbidden)
    clear = [tree for tree in trees if not len(obstacles.query(Point(tree["geometry"]["coordinates"]),
                                                              predicate="within"))]
    return clear


def latest_points(items, bbox, stats, *, date_field, id_field):
    """Prefer the most recent survey at identical coordinates, with deterministic OID ties."""
    locations = {}
    w, s, e, n = bbox
    for item in items:
        a, geometry = item["attributes"], item.get("geometry") or {}
        x, y = geometry.get("x"), geometry.get("y")
        if x is None or y is None or not (w <= x <= e and s <= y <= n):
            stats["outsideOrMissingLocation"] += 1
            continue
        coords = x, y
        previous = locations.get(coords)
        if previous:
            stats["coLocatedRecords"] += 1
        if not previous or (a[date_field] or 0, -a[id_field]) > (previous[date_field] or 0, -previous[id_field]):
            locations[coords] = a
    return sorted(locations.items(), key=lambda entry: entry[1][id_field])


def surveyed_tree(identifier, coords, properties, osm, *, genus, species, height, diameter, estimated_height=None, form=None):
    """Combine inventory measurements in metres with mapped observations without reviving dead crowns."""
    observed_species = species
    mapped, osm_sizes = _osm_observation(osm) if osm else ({}, (None, None, None))
    properties = {**mapped, **properties}
    if not genus and properties.get("genus"):
        genus = properties["genus"]
    if not species and osm and properties.get("genus") == genus:
        species = properties.get("species")
    if not form:
        form = FORMS.get(genus.lower(), "broadleaf") if genus else properties.get("form", "broadleaf")
    properties.update(genus=genus, species=species, form=form)
    # Do not let an unverified legacy crown measurement replace the current stump or dry tree.
    feature = _finish(osm["id"] if osm else identifier, coords, properties,
                      "Observed", "Observed" if species else "Unknown", height or osm_sizes[0],
                      diameter if diameter else osm_sizes[1], osm_sizes[2], estimated_height)
    if not diameter and osm_sizes[1]:
        feature["properties"]["evidence"]["trunk"] = "Derived"
    if osm:
        properties["speciesSource"] = "municipal" if observed_species else "osm" if species else None
        properties["dimensionSources"] = {
            "height": "municipal" if height and form != "stump" else "osm" if osm_sizes[0] and form != "stump" else "model",
            "trunk": "municipal" if diameter else "osm" if osm_sizes[1] else "model",
            "crown": "osm" if osm_sizes[2] and form not in {"dead", "stump"} else "model",
        }
    return feature


def compile_inventory(config, geography, buildings, land_cover, *, project, unproject, crs, municipal,
                      inventory_rows, counters, id_field, removed, decode):
    """Resolve surveyed and mapped trees, removing rejected observations before filling woodland."""
    mapped = sorted((f for f in geography["features"] if f["properties"]["kind"] == "tree"), key=lambda f: f["id"])
    matches, unresolved = match_inventory(mapped, municipal, project, id_field)
    occupied_osm = set(matches.values()) | set(unresolved)
    trees = []
    for j, record in enumerate(municipal):
        if removed(record[1]):
            counters["removedTrees"] += 1
            continue
        osm = mapped[matches[j]] if j in matches else None
        trees.append(decode(record, osm))
    for i, feature in enumerate(mapped):
        if i not in occupied_osm:
            props, sizes = _osm_observation(feature)
            tree = _finish(feature["id"], feature["geometry"]["coordinates"], props, "Observed",
                           "Observed" if props["species"] else "Unknown", *sizes)
            if sizes[1]:
                props["evidence"]["trunk"] = "Derived"
            trees.append(tree)
    clear = clear_obstacles(trees, buildings, geography)
    sparse_woodlands = config.get("sparse_woodlands", ())
    stride = config.get("woodland_stride", 1)
    synthetic = list(woodland_fill(land_cover, trees, project, unproject, sparse_woodlands, stride))
    rendered = sorted(clear + synthetic, key=lambda f: f["id"])
    review = config.get("tree_clearance")
    if review:
        rendered, street_conflicts = street_clearance(rendered, geography, review, project)
    for tree in rendered:
        if "flaggedInventoryHeightM" in tree["properties"]:
            counters["flaggedInventoryHeights"] += 1
    stats = {
        **counters, "inventoryRows": inventory_rows, "mappedTrees": len(mapped), "matched": len(matches),
        "ambiguous": len(unresolved),
        "ambiguousCandidates": [{"osmId": mapped[i]["properties"]["osmId"], "inventoryIds": ids}
                                for i, ids in sorted(unresolved.items())],
        "footprintOrWaterConflicts": len(trees) - len(clear), "synthetic": len(synthetic), "total": len(rendered),
        "knownSpecies": sum(bool(f["properties"]["species"]) for f in rendered),
        "observedHeight": sum(f["properties"]["evidence"]["height"] == "Observed" for f in rendered),
        "forms": dict(Counter(f["properties"]["form"] for f in rendered)),
        "method": f"{crs} reciprocal nearest neighbours within 4 m with a 1 m margin. "
                  "Ambiguous OSM points yield to inventory positions. "
                  "Woodland components without observations use a deterministic 9 m grid. "
                  "Unmeasured dimensions and crown silhouettes are illustrative.",
    }
    if stride > 1:
        stats["woodlandStride"] = stride
        stats["method"] += f" Synthetic woodland samples retain every {stride} cells on each axis."
    if sparse_woodlands:
        stats["sparseWoodlandFill"] = dict(coverIds=sparse_woodlands, observationClearanceM=9,
                                            boundaryClearanceM=2.5)
    if review:
        stats["streetConflicts"] = street_conflicts
    return {"type": "FeatureCollection", "features": rendered}, stats
