# SPDX-License-Identifier: GPL-3.0-or-later
"""Build district footprints directly from an attributed, bounded OSM acquisition."""

from collections import Counter

from shapely import transform
from shapely.geometry import Polygon, box, mapping

from .building_activity import building_tags, standing_building
from .buildings import _as_polygon, _estimated_height, projection
from .buildings_osm import _facts, mapped_finish
from .osm_attributes import ROOF_SHAPES
from .geography_osm import (
    OSM_API,
    OSM_SOURCE,
    _area_from_relation,
    _coordinates,
    _document,
    _tags,
    area_document,
)


def outlines(context):
    nodes, ways, relations = area_document(context)
    used = set()
    for key, rel in sorted(relations.items()):
        tags = _tags(rel)
        if tags.get("type") != "multipolygon" or not standing_building(tags):
            continue
        members = {m.get("ref") for m in rel.findall("member") if m.get("type") == "way"}
        if not members.issubset(ways):
            path = context.fetch(f"osm-building-relation-{key}.xml", f"{OSM_API}/relation/{key}/full")
            rnodes, rways, full = _document(path)
            polygon = _area_from_relation(full[key], rways, rnodes)
        else:
            polygon = _area_from_relation(rel, ways, nodes)
        used.update(m.get("ref") for m in rel.findall("member") if m.get("role") != "inner")
        yield "relation", key, tags, polygon, rel.get("timestamp")
    for key, way in sorted(ways.items()):
        tags = _tags(way)
        if key in used or not standing_building(tags):
            continue
        points = _coordinates(way, nodes)
        if len(points) >= 4 and points[0] == points[-1]:
            yield "way", key, tags, Polygon(points), way.get("timestamp")


def roof_height(polygon, xs, ys, heights):
    from .lidar_surface import roof_height as measure
    return measure(polygon, xs, ys, heights)


def build_osm_footprints(context, surface=None, *, project=None, lidar_source=None):
    bounds = box(*context.bbox)
    features = []
    metres, _ = projection(context.bbox)
    if surface is not None:
        import numpy as np

        if project is not None:
            metres = project.transform
        if not lidar_source:
            raise ValueError("Provide the source of the classified surface")
        with np.load(surface) as grid:
            xs, ys = grid["west_east"], grid["north_south"]
            heights = grid["roof_top"] - grid["ground"]
            heights[grid["gaps"] > 10] = np.nan
    overrides = dict(context.config.get("building_overrides", {}))
    sources = {OSM_SOURCE["url"]: OSM_SOURCE}
    for kind, key, tags, geometry, date in outlines(context):
        polygon = _as_polygon(geometry)
        if polygon is None or not polygon.intersects(bounds):
            continue
        metric_polygon = transform(polygon, metres, interleaved=False)
        metric_area = metric_polygon.area
        if metric_area < 4:
            continue
        url = f"https://www.openstreetmap.org/{kind}/{key}"
        facts = _facts(tags) or {}
        floors = facts.get("floors")
        height, method = _estimated_height(metric_area)
        source, status = "District massing rules", "Synthetic"
        if floors:
            height, method, source, status = (
                floors * 3.2,
                "Mapped storeys multiplied by 3.2 m",
                url,
                "Estimated",
            )
        elif surface is not None:
            measured = roof_height(metric_polygon, xs, ys, heights)
            if measured is not None:
                height, source, status = measured, lidar_source["name"], "Derived"
                method = "90th percentile of classified roof heights above local lidar ground in 2 m cells"
        if facts.get("height_m"):
            height, method, source, status = (
                facts["height_m"],
                "OSM height tag with unverified measurement method",
                url,
                "Estimated",
            )
        props = dict(
            name=tags.get("name") or tags.get("name:en"),
            height_m=height,
            height_status=status,
            height_method=method,
            height_source=source,
            footprint_source=url,
            roof_shape=facts.get("roof_shape"),
        )
        props.update(
            _activity_tags=building_tags(tags),
            _activity_date=date,
            building_type=standing_building(tags),
            footprint_area_m2=round(metric_area, 1),
        )
        if finish := mapped_finish(tags):
            props["finish"] = dict(finish, source=url)
        if floors:
            props.update(floors=floors, floors_source=url)
        if props["roof_shape"]:
            props["roof_source"] = url
        target = f"building-osm-{kind}-{key}"
        if target in overrides:
            record = overrides.pop(target)
            props["name"] = record.get("name", props["name"])
            if "height_m" in record:
                props.update(
                    height_m=record["height_m"],
                    height_source=record["url"],
                    height_status=record.get("height_status", "Estimated"),
                    height_method=record["height_method"],
                )
                sources[record["url"]] = dict(
                    name=(props["name"] or target) + " height reference",
                    url=record["url"],
                    license="Dimension reference. See the height method for estimates.",
                )
            if wiki := record.get("wikipedia"):
                host = wiki.get("url", "").split("/")[2] if wiki.get("url", "").startswith("https://") else ""
                if not wiki.get("title") or not host.endswith(".wikipedia.org"):
                    raise ValueError(f"{target}: wikipedia needs a title and an https://<lang>.wikipedia.org/ URL")
                props["wikipedia"] = dict(title=wiki["title"], url=wiki["url"])
            if (
                "top_height_m" in record
            ):  # the highest point (cross, finial) when height_m is the body's roof top
                props["top_height_m"] = record["top_height_m"]
            if "roof_shape" in record:
                # A reviewed roof form, e.g. pitched versus flat from the spread of classified roof returns.
                if record["roof_shape"] not in set(ROOF_SHAPES.values()) or not record.get("roof_method"):
                    raise ValueError(f"{target}: roof_shape needs a normalised shape and a roof_method")
                props.update(roof_shape=record["roof_shape"], roof_source=record["url"],
                             roof_method=record["roof_method"])
        features.append(dict(type="Feature", id=target, geometry=mapping(polygon), properties=props))
    if overrides:
        raise ValueError(f"Unmatched building overrides: {', '.join(overrides)}")
    features.sort(key=lambda f: f["id"])
    metrics = dict(
        sources=list(sources.values()),
        building_count=len(features),
        height_status_counts=dict(Counter(f["properties"]["height_status"] for f in features)),
        footprint_method="Full mapped OSM outlines intersecting the WGS84 bounds. Missing buildings and tags remain possible.",
    )
    return dict(type="FeatureCollection", features=features), metrics
