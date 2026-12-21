# SPDX-License-Identifier: GPL-3.0-or-later
"""Resolve mapped land cover and the space already owned by other scene layers."""

from . import city_defaults as defaults
from collections import Counter
from math import ceil, dist

from shapely import STRtree, transform, unary_union
from shapely.geometry import Polygon, box, mapping, shape

from .buildings import _as_polygon, projection
from .geography_osm import OSM_API, _area_from_relation, _coordinates, _document, _tags, area_document

SURFACES = {
    "asphalt": "asphalt",
    "concrete": "concrete",
    "concrete:plates": "paving",
    "paving_stones": "paving",
    "paved": "hardstanding",
    "sett": "setts",
    "cobblestone": "setts",
    "fine_gravel": "gravel",
    "gravel": "gravel",
    "compacted": "gravel",
    "pebblestone": "gravel",
    "sand": "sand",
    "dirt": "earth",
    "earth": "earth",
    "ground": "earth",
    "grass": "lawn",
    "artificial_turf": "turf",
    "rubber": "rubber",
    "tartan": "rubber",
}
COVERS = {
    "grass": "lawn",
    "lawn": "lawn",
    "grassland": "meadow",
    "meadow": "meadow",
    "forest": "woodland",
    "wood": "woodland",
    "trees": "woodland",
    "scrub": "scrub",
    "heath": "scrub",
    "bare_soil": "earth",
    "sand": "sand",
    "shingle": "gravel",
}


def _classification(tags, *, farmland=False):
    if (
        tags.get("building", "no") != "no"
        or tags.get("building:part", "no") != "no"
        or tags.get("location") in {"roof", "rooftop", "underground", "overground"}
        or tags.get("parking") in {"underground", "rooftop", "multi-storey"}
        or any(tags.get(k, "no") != "no" for k in ("bridge", "indoor", "tunnel"))
        or tags.get("layer", "0") != "0"
        or tags.get("area") == "no"
    ):
        return None
    if tags.get("highway") and tags.get("area") != "yes" and "area:highway" not in tags:
        # A closed linear highway can be a roundabout, not its enclosed island.
        return None
    if tags.get("surface") in SURFACES:
        return 0, SURFACES[tags["surface"]], "surface", "Observed"
    for key in ("landcover", "natural", "landuse"):
        if tags.get(key) in COVERS:
            return 2, COVERS[tags[key]], key, "Observed"
    if tags.get("amenity") == "parking":
        return 1, "parking", "amenity", "Estimated"
    if tags.get("highway") == "pedestrian" and tags.get("area") == "yes":
        return 1, "hardstanding", "highway", "Estimated"
    # These tags identify green land use, not the actual surface at every point.
    # Fill remaining ground only, after mapped surfaces and municipal mowing.
    for key, values in (
        ("leisure", {"park", "garden", "golf_course"}),
        ("landuse", {"recreation_ground", "village_green", "cemetery", "orchard"}),
    ):
        if tags.get(key) in values:
            return 4, "meadow", key, "Estimated"
    if farmland and tags.get("landuse") == "farmland":
        return 5, "meadow", "landuse", "Estimated"
    return None


def _cover_polygons(context):
    farmland = context.config.get("map_farmland", False)
    nodes, ways, relations = area_document(context)
    outer_members = set()
    for key, element in sorted(relations.items()):
        tags = _tags(element)
        classified = _classification(tags, farmland=farmland)
        if tags.get("type") != "multipolygon" or not classified:
            continue
        members = {m.get("ref") for m in element.findall("member") if m.get("type") == "way"}
        rnodes, rways = nodes, ways
        if not members.issubset(ways):
            cache_key = f"osm-cover-relation-{key}.xml"
            # A newly recognised estimated land use may need relation members
            # absent from an old bounded snapshot. An offline refresh may leave
            # that new area to the backdrop, but never drop an existing parcel.
            required = getattr(context, "required_cover_ids", None)
            fid = f"osm-relation-{key}-cover"
            eligible = getattr(context, "cover_fallback_eligible_ids", set())
            if (
                context.offline
                and required is not None
                and (fid not in required or fid in eligible)
                and not context.holds(cache_key)
            ):
                fallback = getattr(context, "cover_fallback_relations", {}).get(key)
                if fallback is not None:
                    context.used_cover_fallback.add(key)
                    yield element, tags, classified, fallback
                    continue
                if fid in required and not getattr(context, "cover_preflight", False):
                    raise ValueError(f"Previously used relation fallback is unavailable: {key}")
                context.missing_cover_relations.append(key)
                continue
            path = context.fetch(cache_key, f"{OSM_API}/relation/{key}/full")
            rnodes, rways, full = _document(path)
            element = full[key]
            tags = _tags(element)
            classified = _classification(tags, farmland=farmland)
            if not classified:
                continue
        outer_members.update(
            (m.get("ref"), classified[1])
            for m in element.findall("member")
            if m.get("type") == "way" and m.get("role") in {"outer", "", None}
        )
        yield element, tags, classified, _area_from_relation(element, rways, rnodes)
    for key, element in sorted(ways.items()):
        tags = _tags(element)
        classified = _classification(tags, farmland=farmland)
        if classified and (key, classified[1]) not in outer_members:
            coords = _coordinates(element, nodes)
            if len(coords) >= 4 and coords[0] == coords[-1]:
                yield element, tags, classified, Polygon(coords)


def _occupied(buildings, geography, window, metres):
    masks = []
    for f in buildings["features"]:
        geom = transform(shape(f["geometry"]), metres, interleaved=False)
        masks.append(geom.intersection(window))
    for feature in geography["features"]:
        p = feature["properties"]
        kind = p["kind"]
        if (
            kind not in {"road", "path", "rail", "water", "plaza", "court", "platform"}
            or p.get("underground")
            or p.get("tunnel")
            or p.get("indoor")
            or p.get("location") == "underground"
            or p.get("deck_outline_id")
            or p.get("roof_access")
            or p.get("architecture_target")
        ):
            continue
        geom = transform(shape(feature["geometry"]), metres, interleaved=False)
        if geom.geom_type == "LineString":
            width = (
                (p.get("width_m") if kind == "water" else None)
                or p.get("width")
                or {"rail": 3.2, "water": 3.2, "platform": 2.4}.get(kind, 2)
            )
            geom = geom.buffer(width / 2, cap_style="flat", join_style="round", quad_segs=3)
        if geom.geom_type in {"Polygon", "MultiPolygon"}:
            masks.append(geom.intersection(window))
    return [g for g in masks if not g.is_empty]


def _field_bands(parcel):
    """Illustrative summer cultivation strips on the uncut metric parcel.

    Use the same axis and phase on both sides of a detail boundary. Leave
    headlands at the original edges and keep small parcels a single colour.
    """
    if parcel.area < 6000:
        return None
    rectangle = parcel.minimum_rotated_rectangle
    corners = list(rectangle.exterior.coords)
    a, b = max(zip(corners, corners[1:]), key=lambda edge: dist(*edge))
    length = dist(a, b)
    width = rectangle.area / length
    if width < 50:
        return None
    dx, dy = (b[0] - a[0]) / length, (b[1] - a[1]) / length
    # The minimum rectangle may be wound either way.
    center = rectangle.centroid
    sign = 1 if (center.x - a[0]) * -dy + (center.y - a[1]) * dx > 0 else -1

    def point(t, across):
        return a[0] + dx * t - sign * dy * across, a[1] + dy * t + sign * dx * across

    step = max(32, width / 48)
    bands = []
    for i in range(ceil(width / step)):
        low, high = i * step + step * 0.25, i * step + step * 0.59
        bands.append(Polygon([point(0, low), point(length, low), point(length, high), point(0, high)]))
    return _as_polygon(parcel.buffer(-5).intersection(unary_union(bands)))


def disjoint_cover(candidates, masks):
    """[(candidate, visible metric polygon)] for candidates sorted by (priority, area, id): occupied masks and every
    earlier candidate cut each one; slivers under 0.04 m2 are dropped."""
    mask_index = STRtree(masks)
    polygons = [row[-1] for row in candidates]
    polygon_index = STRtree(polygons)
    out = []
    for index, row in enumerate(candidates):
        polygon = row[-1]
        cuts = [masks[i] for i in mask_index.query(polygon, predicate='intersects')]
        cuts.extend(polygons[i] for i in polygon_index.query(polygon, predicate='intersects') if i < index)
        visible = _as_polygon(polygon.difference(unary_union(cuts))) if cuts else polygon
        if visible is not None and visible.area >= 0.04:
            out.append((row, visible))
    return out


def build_land_cover(context, buildings, geography):
    """Return disjoint WGS84 surfaces and an exclusive metric area budget."""
    bounds = box(*context.bbox)
    metres, wgs84 = projection(context.bbox)
    window = transform(bounds, metres, interleaved=False)
    candidates = []
    fields = {}
    for element, tags, (priority, cover, tag, status), raw in _cover_polygons(context):
        polygon = _as_polygon(raw)
        if polygon is None or not polygon.intersects(bounds):
            continue
        # Parcel size before masking breaks ties in favour of detailed local mapping.
        projected = transform(polygon, metres, interleaved=False)
        clipped = _as_polygon(projected.intersection(window))
        if clipped is None:
            continue
        key = element.get("id")
        feature_id = f"osm-{element.tag}-{key}-cover"
        properties = dict(
            cover=cover,
            materialStatus=status,
            geometryStatus="Derived",
            sourceTag=f"{tag}={tags[tag]}",
            sourceTimestamp=element.get("timestamp"),
            sourceUrl=f"https://www.openstreetmap.org/{element.tag}/{key}",
        )
        if key in getattr(context, "used_cover_fallback", set()):
            properties["geometrySource"] = context.cover_fallback_source
        if "leaf_type" in tags:
            properties["leafType"] = tags["leaf_type"]
        if tag == "landuse" and tags[tag] == "farmland":
            fields[feature_id] = projected
            properties["fieldPattern"] = "Synthetic summer tones. Crop and cultivation direction unknown."
        candidates.append((priority, projected.area, feature_id, properties, clipped))
    if context.config.get('airfield'):
        # Airfield surfaces and markings from OSM aeroway features (harness/airfield.py), ahead of every other cover.
        from .airfield import airfield_surfaces, holding_positions
        markings = context.config['airfield'].get('markings')
        holding = holding_positions(context) if markings else None
        document = area_document(context)
        features = None
        if markings and context.config['airfield'].get('stands', True):
            from .airfield_features import from_extract
            features = from_extract(context, *document, metres)
        for feature_id, properties, projected, priority in airfield_surfaces(context, document, metres, holding, features):
            clipped = _as_polygon(projected.intersection(window))
            if clipped is not None:
                candidates.append((priority - 3, projected.area, feature_id, properties, clipped))
    provider_names = {}
    if defaults.COVER_SOURCE:
        for label, parcel in defaults.COVER_SOURCE(context):
            projected = _as_polygon(transform(shape(parcel["geometry"]), metres, interleaved=False))
            if projected is None:
                continue
            clipped = _as_polygon(projected.intersection(window))
            if clipped is not None:
                provider_names[parcel["id"]] = label
                candidates.append((3, projected.area, parcel["id"], parcel["properties"], clipped))
    candidates.sort(key=lambda c: c[:3])
    masks = _occupied(buildings, geography, window, metres)
    features, areas, source_areas = [], Counter(), Counter()
    for (_, _, feature_id, properties, _), visible in disjoint_cover(candidates, masks):
        pieces = [(feature_id, properties, visible)]
        if feature_id in fields:
            mask = _field_bands(fields[feature_id])
            if mask is not None:
                low = _as_polygon(visible.intersection(mask))
                high = _as_polygon(visible.difference(mask))
                pieces = [
                    (feature_id, properties, high),
                    (feature_id + "-rows", dict(properties, cover="lawn"), low),
                ]
        for identifier, attrs, piece in pieces:
            if piece is None:
                continue
            outline = _as_polygon(transform(piece, wgs84, interleaved=False))
            if outline is not None:
                outline = _as_polygon(outline.intersection(bounds))
            if outline is not None:
                areas[attrs["cover"]] += piece.area
                source_areas[provider_names.get(feature_id, "OSM")] += piece.area
                features.append(
                    dict(type="Feature", id=identifier, geometry=mapping(outline), properties=attrs)
                )
    occupied_area = unary_union(masks).area
    covered = sum(areas.values())
    metrics = dict(
        areaM2=round(window.area, 1),
        occupiedAreaM2=round(occupied_area, 1),
        mappedCoverAreaM2=round(covered, 1),
        unknownAreaM2=round(max(0, window.area - occupied_area - covered), 1),
        areaByClassM2={key: round(value, 1) for key, value in sorted(areas.items())},
        featureCount=len(features),
        areaBySourceM2={k: round(v, 1) for k, v in sorted(source_areas.items())},
        areaCrs=defaults.METRIC_CRS or "Local equirectangular metres",
        method=f"Disjoint mapped surfaces and estimated green land uses clipped to the scene. Footprints, existing surface polygons and buffered street centre lines occupy a separate area. Street widths and green land-use surfaces include estimates. {defaults.COVER_METHOD} take precedence over estimated green land uses; smaller parcels take precedence within each evidence level. Unclassified ground uses the city backdrop when available and a neutral material elsewhere.",
    )
    if missing := getattr(context, "missing_cover_relations", []):
        metrics["missingRelationIds"] = sorted(missing)
    return dict(type="FeatureCollection", features=features), metrics
