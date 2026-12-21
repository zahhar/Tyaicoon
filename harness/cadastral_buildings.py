# SPDX-License-Identifier: GPL-3.0-or-later
"""Reconcile surveyed outlines, point storeys, supplementary OSM tags and landmark evidence."""

import json
from collections import Counter, defaultdict
from zipfile import ZipFile

from shapely import transform
from shapely.geometry import MultiPolygon, Point, Polygon, mapping, shape
from shapely.geometry.polygon import orient
from shapely.strtree import STRtree

from .buildings_osm import OSM_BUILDING_SOURCE, footprint_overlaps, match_osm_building_attributes
from .footprint_geometry import _as_polygon
from .ordinary_defaults import STOREY_HEIGHT_M


def esri_polygon(geometry):
    outlines = []
    holes = []
    for ring in geometry.get("rings", []):
        if len(ring) < 4:
            continue
        polygon = Polygon(ring)
        (holes if polygon.exterior.is_ccw else outlines).append(polygon)
    # ArcGIS identifies exterior rings by clockwise orientation.
    interiors = defaultdict(list)
    for hole in holes:
        owners = [
            (outline.area, index)
            for index, outline in enumerate(outlines)
            if outline.area > hole.area and outline.covers(hole.representative_point())
        ]
        if owners:
            interiors[min(owners)[1]].append(hole.exterior.coords)
    if not outlines:
        return None
    polygons = [Polygon(outline.exterior.coords, interiors[index]) for index, outline in enumerate(outlines)]
    return _as_polygon(MultiPolygon(polygons))


def registry_storeys(path, tree, window, *, epsg, date_field, floors_field):
    matches = defaultdict(list)
    observations = 0
    ambiguous = 0
    source_date = None
    west, south, east, north = window.bounds
    with ZipFile(path) as archive:
        members = [name for name in archive.namelist() if name.lower().endswith(".json")]
        if len(members) != 1:
            raise ValueError("The register archive should contain one GeoJSON file")
        with archive.open(members[0]) as source:
            data = json.load(source)
        crs = data.get("crs", {}).get("properties", {}).get("name", "")
        if not crs.endswith(f":{epsg}"):
            raise ValueError(f"Registry points did not declare EPSG:{epsg}")
        for feature in data["features"]:
            geometry = feature.get("geometry") or {}
            if geometry.get("type") != "Point":
                raise ValueError("The register export contains a non-point feature")
            x, y = geometry["coordinates"][:2]
            if not (west <= x <= east and south <= y <= north):
                continue
            point = Point(x, y)
            if not window.covers(point):
                continue
            observations += 1
            properties = feature["properties"]
            source_date = max(source_date or "", properties.get(date_field) or "")
            floors = properties.get(floors_field)
            if not isinstance(floors, int) or not 1 <= floors <= 100:
                continue
            candidates = tree.query(point, predicate="within")
            if len(candidates) == 1:
                matches[int(candidates[0])].append(floors)
            elif len(candidates):
                ambiguous += 1
    agreed = {index: values[0] for index, values in matches.items() if len(set(values)) == 1}
    return agreed, {
        "archive_geometry_type": "Point",
        "archive_date": source_date or None,
        "points_in_area": observations,
        "footprints_with_agreeing_storeys": len(agreed),
        "footprints_with_conflicting_storeys": len(matches) - len(agreed),
        "ambiguous_containing_footprints": ambiguous,
    }


def match_polygons(candidates, footprints, tree, min_overlap):
    """Use only unique footprint matches. Keep the highest score per footprint."""
    best_by_footprint = {}
    matched_rows = 0
    for geometry, attrs in candidates:
        if not geometry:
            continue
        data = _as_polygon(shape(geometry))
        if data is None:
            continue
        overlaps = footprint_overlaps(data, footprints, tree, min_overlap)
        if len(overlaps) == 1:
            score, index = overlaps[0]
            matched_rows += 1
            previous = best_by_footprint.get(index)
            if previous is None or score > previous[0]:
                best_by_footprint[index] = (score, attrs)
    return best_by_footprint, matched_rows


def _landmark_matches(configured, window, attributes, tree, project, source_field):
    matches = {}
    outcomes = []
    for landmark in configured:
        point = Point(*project(*landmark["location"]))
        if not window.covers(point):
            continue
        candidates = tree.query(point, predicate="within")
        outcome = {
            "name": landmark["name"],
            "reference_url": landmark["url"],
            "official_height_m": landmark.get("height_m")
            if landmark.get("height_status", "Observed") == "Observed"
            else None,
            "heritage_complex_code": landmark.get("heritage_code"),
        }
        if landmark.get("expected_source_id"):
            expected = landmark["expected_source_id"].lower()
            candidates = [
                index for index in candidates if (attributes[index][source_field] or "").lower() == expected
            ]
        if len(candidates) == 1 and int(candidates[0]) not in matches:
            matches[int(candidates[0])] = (landmark, outcome)
        else:
            outcome["footprint_match"] = "No unique footprint contains the reference point."
        outcomes.append(outcome)
    return matches, outcomes


def _geojson_geometry(polygon, unproject):
    geometry = transform(polygon, unproject, interleaved=False)
    if geometry.geom_type == "Polygon":
        return mapping(orient(geometry, sign=1.0))
    return mapping(MultiPolygon([orient(part, sign=1.0) for part in geometry.geoms]))


def indexed_footprints(rows, window, *, min_area):
    """Repair ESRI rings and index valid footprints touching this district."""
    footprints = []
    attributes = []
    invalid = 0
    for geometry, attrs in rows:
        footprint = esri_polygon(geometry or {})
        if footprint is None or footprint.area < min_area:
            invalid += 1
            continue
        if footprint.intersects(window):
            footprints.append(footprint)
            attributes.append(attrs)
    tree = STRtree(footprints)
    return footprints, attributes, tree, invalid


def compile_buildings(
    context,
    window,
    footprints,
    attributes,
    tree,
    *,
    project,
    unproject,
    source,
    source_field,
    prefix,
    registry,
    floors_by_index,
    registry_stats,
    municipal,
    estimate,
    subsurface,
    sources,
    rows,
    invalid,
    object_id="OBJECTID",
    storey_m=STOREY_HEIGHT_M,
):
    """Preserve the evidence behind every height, roof and finish in the output scene."""
    sources = list(sources)
    osm, osm_metrics = match_osm_building_attributes(context, footprints, tree, project)
    configuration_file = context.config.get("building_landmarks_file")
    definitions = []
    if configuration_file:
        definitions = json.loads(context.reference(configuration_file).read_text(encoding="utf-8"))
    landmarks, outcomes = _landmark_matches(definitions, window, attributes, tree, project, source_field)

    features = []
    excluded = []
    for index, (footprint, attrs) in enumerate(zip(footprints, attributes, strict=True)):
        source_id = attrs[source_field] or f"oid-{attrs[object_id]}"
        building_id = f"building-{prefix}-{source_id.lower()}"
        if review := subsurface.get(source_id.lower()):
            excluded.append(dict(id=building_id, area_m2=round(footprint.area, 1), **review))
            continue
        floors = floors_by_index.get(index)
        floors_source = registry if floors is not None else None
        height, method = estimate(footprint.area, attrs)
        status, height_source = "Synthetic", "Pilot massing rules"
        if floors is not None:
            height = floors * storey_m
            method = f"Unique registry footprint match with {storey_m:g} m per registered storey"
            status, height_source = "Estimated", registry

        name, roof_shape, roof_source = None, None, None
        osm_source_url = None
        if index in osm:
            osm_facts = osm[index]
            osm_source_url = osm_facts["url"]
            name = osm_facts["activity"].get("name") or osm_facts["activity"].get("name:en")
            if floors is None and osm_facts["floors"] is not None:
                floors = osm_facts["floors"]
                floors_source = osm_source_url
                height, method = floors * storey_m, f"Matched OSM storeys multiplied by {storey_m:g} m"
                status, height_source = "Estimated", osm_source_url
            if osm_facts["height_m"] is not None:
                height, method = (
                    osm_facts["height_m"],
                    "Matched OSM height tag with unverified measurement method",
                )
                status, height_source = "Estimated", osm_source_url
            roof_shape = osm_facts["roof_shape"]
            if roof_shape:
                roof_source = osm_source_url
        if index in landmarks:
            landmark, outcome = landmarks[index]
            name = landmark["name"]
            if landmark.get("height_m") is not None:
                height, method = landmark["height_m"], landmark["height_method"]
                status, height_source = landmark.get("height_status", "Observed"), landmark["url"]
            if landmark.get("floors") is not None:
                floors = landmark["floors"]
                floors_source = landmark["url"]
            if landmark.get("roof_shape"):
                roof_shape = landmark["roof_shape"]
                roof_source = landmark["roof_url"]
            outcome.update(
                footprint_match=building_id,
                final_height_m=round(height, 1),
                height_status=status,
                roof_shape=roof_shape,
                roof_source=roof_source,
                height_source=height_source,
            )
        props = {
            "name": name,
            "height_m": round(height, 1),
            "height_status": status,
            "height_method": method,
            "roof_shape": roof_shape,
            "footprint_source": source,
            "height_source": height_source,
        }
        props["footprint_area_m2"] = round(footprint.area, 1)
        if index in osm:
            props.update(_activity_tags=osm[index]["activity"], _activity_date=osm[index]["date"])
            props["building_type"] = osm[index]["building_type"]
            if finish := osm[index]["finish"]:
                props["finish"] = dict(finish, source=osm_source_url)
        if index in landmarks and landmarks[index][0].get("wall_material"):
            # A sourced wall material (e.g. glass on a residential tower) overrides the district fabric rule.
            props["finish"] = dict(
                props.get("finish", {}),
                wall_material=landmarks[index][0]["wall_material"],
                source=landmarks[index][0]["url"],
            )
        if floors is not None:
            props["floors"] = floors
            props["floors_source"] = floors_source
        if roof_source is not None:
            props["roof_source"] = roof_source
        if osm_source_url is not None:
            props["osm_attribute_reference"] = osm_source_url
        features.append(
            {
                "type": "Feature",
                "id": building_id,
                "properties": props,
                "geometry": _geojson_geometry(footprint, unproject),
            }
        )

    features.sort(key=lambda feature: feature["id"])
    if len({feature["id"] for feature in features}) != len(features):
        raise ValueError(f"The {source} layer contains duplicate building source IDs")
    if osm:
        sources.append(OSM_BUILDING_SOURCE)
    for landmark, _ in landmarks.values():
        sources.append(
            {
                "name": landmark["name"] + " reference",
                "url": landmark["url"],
                "license": "Citation of individual factual data only.",
            }
        )
        if "roof_url" in landmark:
            sources.append(
                {
                    "name": landmark["name"] + " heritage assessment",
                    "url": landmark["roof_url"],
                    "license": "Citation of individual factual data only.",
                }
            )
    metrics = {
        "sources": sources,
        "subsurface_footprints": excluded,
        "source_features_in_bbox": rows,
        "invalid_or_tiny_footprints": invalid,
        "building_count": len(features),
        "height_status_counts": dict(Counter(feature["properties"]["height_status"] for feature in features)),
        "roof_shape_counts": dict(
            Counter(feature["properties"]["roof_shape"] or "Unknown" for feature in features)
        ),
        "registry": registry_stats,
        "municipal": municipal,
        "osm_building_attribute_matches": osm_metrics,
        "landmarks": outcomes,
    }
    return {"type": "FeatureCollection", "features": features}, metrics
