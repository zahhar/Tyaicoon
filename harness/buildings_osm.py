# SPDX-License-Identifier: GPL-3.0-or-later
"""Supply supplemental OSM building attributes with conservative polygon matching."""

from collections import Counter, defaultdict

from shapely import make_valid, transform
from shapely.geometry import Polygon

from .city_defaults import AMBIGUOUS_FOOTPRINT, MATCH_SOURCE
from .geography_osm import (
    OSM_SOURCE,
    _area_from_relation,
    _coordinates,
    _tags,
    area_document,
)
from .osm_attributes import ROOF_SHAPES as ROOF_SHAPES
from .osm_attributes import _facts
from .osm_attributes import _height as _height
from .osm_attributes import mapped_finish as mapped_finish

OSM_BUILDING_SOURCE = {
    **OSM_SOURCE,
    "use": MATCH_SOURCE,
}


def _features(context):
    nodes, ways, relations = area_document(context)
    relation_members = set()
    for osm_id, relation in relations.items():
        tags = _tags(relation)
        facts = _facts(tags)
        if tags.get("type") != "multipolygon" or facts is None:
            continue
        members = {member.get("ref") for member in relation.findall("member")
                   if member.get("type") == "way"}
        if not members or not members <= ways.keys():
            continue
        geometry = _area_from_relation(relation, ways, nodes)
        relation_members.update(members)
        facts["date"] = relation.get("timestamp")
        yield "relation", osm_id, geometry, facts
    for osm_id, way in ways.items():
        if osm_id in relation_members:
            continue
        facts = _facts(_tags(way))
        if facts is None:
            continue
        coordinates = _coordinates(way, nodes)
        if len(coordinates) >= 4 and coordinates[0] == coordinates[-1]:
            facts["date"] = way.get("timestamp")
            yield "way", osm_id, Polygon(coordinates), facts


def footprint_overlaps(polygon, footprints, tree, min_overlap):
    """Return scores and indices for candidates meeting the intersection-over-union threshold."""
    matches = []
    for index in tree.query(polygon, predicate="intersects"):
        other = footprints[index]
        intersection = polygon.intersection(other).area
        union = polygon.area + other.area - intersection
        if union > 0 and intersection / union >= min_overlap:
            matches.append((intersection / union, int(index)))
    return matches


def match_osm_building_attributes(context, footprints, tree, project):
    """Match one OSM feature to one surveyed footprint with substantial overlap."""
    proposals = defaultdict(list)
    metrics = Counter()
    for kind, osm_id, geometry, facts in _features(context):
        metrics["source_features_with_attributes"] += 1
        polygon = make_valid(transform(geometry, project, interleaved=False))
        if polygon.area < 4:
            continue
        matches = footprint_overlaps(polygon, footprints, tree, 0.65)
        if len(matches) == 1:
            facts["url"] = f"https://www.openstreetmap.org/{kind}/{osm_id}"
            proposals[matches[0][1]].append(facts)
        elif matches:
            metrics["ambiguous_osm_features"] += 1
    matching = {}
    for index, candidates in proposals.items():
        if len(candidates) != 1:
            metrics[AMBIGUOUS_FOOTPRINT] += 1
            continue
        matching[index] = candidates[0]
    metrics["matched_footprints"] = len(matching)
    for field in ("height_m", "floors", "roof_shape"):
        metrics[f"matches_with_{field}"] = sum(facts[field] is not None for facts in matching.values())
    return matching, dict(metrics)
