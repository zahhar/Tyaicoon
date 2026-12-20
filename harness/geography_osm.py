# SPDX-License-Identifier: GPL-3.0-or-later
"""Convert bounded OSM API data into clipped EPSG:4326 features."""

import math
import xml.etree.ElementTree as ET
from collections import Counter

from shapely import affinity, make_valid
from shapely.geometry import LineString, Point, Polygon, box, mapping
from shapely.ops import linemerge, polygonize, unary_union

from .hydrography import CHANNELS, area_water, attributes, clip_channel
from .street_names import check_rule, street_name
from .street_space import StreetIndex, street_properties
from .traffic_controls import osm_controls

OSM_API = "https://api.openstreetmap.org/api/0.6"
OSM_SOURCE = {
    "name": "OpenStreetMap contributors",
    "url": "https://www.openstreetmap.org/copyright",
    "license": "ODbL 1.0",
}
PATHS = {"bridleway", "cycleway", "footway", "path", "pedestrian", "steps", "track"}
ROADS = {
    "busway",
    "bus_guideway",
    "road",
    "living_street",
    "motorway",
    "motorway_link",
    "primary",
    "primary_link",
    "residential",
    "secondary",
    "secondary_link",
    "service",
    "tertiary",
    "tertiary_link",
    "trunk",
    "trunk_link",
    "unclassified",
}


def bbox_key(bbox):
    return "-".join(map(str, bbox))


def _tags(element):
    return {tag.get("k"): tag.get("v") for tag in element.findall("tag")}


def _placement(tags):
    placement = {}
    if tags.get("indoor") not in {None, "no"}:
        placement["indoor"] = True
    if "location" in tags:
        placement["location"] = tags["location"]
    if tags.get("tunnel") not in {None, "no"}:
        placement["tunnel"] = True
        # The mapped value (yes, building_passage, culvert, ...): a passage through a building is drawn as an opening
        # in its wall, not a tunnel portal.
        placement["tunnel_type"] = tags["tunnel"]
    if "layer" in tags:
        placement["layer"] = tags["layer"]
    return placement


def public_art_candidate(tags):
    return tags.get("historic") in {"monument", "memorial"} or tags.get("tourism") == "artwork"


def read_extract(path):
    root = ET.parse(path).getroot()
    if root.tag != "osm":
        raise ValueError("Expected an OSM XML extract")
    if root.find("remark") is not None:
        raise ValueError("OSM response includes a remark and may be incomplete. Check the original extract.")
    return root


def _document(path, include_points=False):
    root = read_extract(path)
    nodes = {
        node.get("id"): (float(node.get("lon")), float(node.get("lat"))) for node in root.findall("node")
    }
    ways = {way.get("id"): way for way in root.findall("way")}
    relations = {relation.get("id"): relation for relation in root.findall("relation")}
    if include_points:
        points = {}
        for node in root.findall("node"):
            tags = _tags(node)
            if (
                public_art_candidate(tags)
                or tags.get("natural") == "tree"
                or tags.get("highway") in {"crossing", "bus_stop"}
                or tags.get("public_transport") == "platform"
                or tags.get("highway") in {"traffic_signals", "stop", "give_way"}
                or "traffic_sign" in tags
                or "traffic_sign:forward" in tags
                or "traffic_sign:backward" in tags
                or tags.get("crossing") == "traffic_signals"
                or tags.get("crossing:signals") == "yes"
            ):
                points[node.get("id")] = (node, tags)
        return nodes, ways, relations, points
    return nodes, ways, relations


def _coordinates(way, nodes):
    return [nodes[ref.get("ref")] for ref in way.findall("nd")]


def area_document(context, include_points=False):
    if context.config.get("osm_file"):
        return _document(context.reference(context.config["osm_file"]), include_points)
    key = bbox_key(context.bbox)
    coordinates = ",".join(map(str, context.bbox))
    return _document(context.fetch(f"osm-{key}.xml", f"{OSM_API}/map?bbox={coordinates}"), include_points)


def _area_from_relation(relation, ways, nodes):
    roles = {"outer": [], "inner": []}
    for member in relation.findall("member"):
        role = member.get("role") or "outer"
        if member.get("type") == "way" and role in roles:
            coordinates = _coordinates(ways[member.get("ref")], nodes)
            if len(coordinates) >= 2:
                roles[role].append(LineString(coordinates))
    outer = unary_union(list(polygonize(roles["outer"])))
    inner = unary_union(list(polygonize(roles["inner"])))
    if outer.is_empty:
        raise ValueError(f"OSM water relation {relation.get('id')} has no closed outer rings")
    return outer.difference(inner)


def _geometry_parts(geometry, allowed):
    if geometry.is_empty:
        return
    if geometry.geom_type in allowed:
        yield geometry
    elif geometry.geom_type.startswith("Multi") or geometry.geom_type == "GeometryCollection":
        for part in geometry.geoms:
            yield from _geometry_parts(part, allowed)


def _clip_feature(geometry, bounds, whole_bridge=False):
    """Keep both ends of a reviewed span when an atlas seam cuts through its deck."""
    valid = make_valid(geometry)
    if whole_bridge and valid.intersects(bounds):
        return valid
    return valid.intersection(bounds)


def build_vectors(context):
    join = context.config.get("atlas_join", {})
    whole_ways = {
        "bridge": set(join.get("whole_bridge_ways", [])),
        "road": set(join.get("whole_road_ways", [])),
    }
    west, south, east, north = context.bbox
    bounds = box(west, south, east, north)
    nodes, ways, relations, points = area_document(context, include_points=True)
    street_rule = check_rule(context.config.get("street_names"))
    index = StreetIndex(context.bbox)
    crossings = {i: {} for i, (_, t) in points.items() if t.get("highway") == "crossing"}
    for osm_id, way in ways.items():
        tags = _tags(way)
        if tags.get("highway") in PATHS and tags.get("area") != "yes":
            index.add_path(_coordinates(way, nodes), tags, osm_id)
    features = []
    bridge_names = {}
    standalone_decks = set()
    deck_rises = {}
    straight_deck_rises = {}
    bridge_ends = {}
    road_decks, deck_members, road_ends, deck_stairs = {}, {}, {}, {}
    path_ends, estimated_lanes = {}, {}
    for landmark in [
        *context.config.get("landmarks", []),
        *context.config.get("road_views", []),
        *context.config.get("context_bridges", []),
    ]:
        rises = landmark.get("deck_rise_m", {})
        if set(rises) - set(landmark.get("bridge_centerlines", [])):
            raise ValueError(f"Unmapped deck profile in {landmark['id']}")
        straight = landmark.get("straight_deck_rise_m", {})
        if set(straight) - set(landmark.get("bridge_centerlines", [])) or set(straight) & set(rises):
            raise ValueError(f"Unmapped or duplicate straight deck profile in {landmark['id']}")
        straight_deck_rises.update(straight)
        deck_rises.update(rises)
        centerline_lanes = landmark.get("estimated_lanes", {})
        if set(centerline_lanes) - set(landmark.get("bridge_centerlines", [])) or any(
            type(count) is not int or not 1 <= count <= 32 for count in centerline_lanes.values()
        ):
            raise ValueError(f"Invalid bridge lane estimate in {landmark['id']}")
        estimated_lanes.update(centerline_lanes)
        for way_id in landmark.get("bridge_centerlines", []):
            bridge_names[way_id] = landmark["name"]
            standalone_decks.add(way_id)
            if landmark.get("join_approaches"):
                way = ways[way_id]
                tags = _tags(way)
                profile = street_properties(tags)
                width = profile["width"]
                if (
                    way_id in centerline_lanes
                    and profile["lanes"] is None
                    and profile["widthStatus"] != "observed"
                ):
                    width = round(centerline_lanes[way_id] * 3.4, 2)
                ends = path_ends if tags.get("highway") in PATHS else road_ends
                refs = way.findall("nd")
                for ref in (refs[0], refs[-1]):
                    ends[ref.get("ref")] = (way_id, width)
        centerline = landmark.get("osm_bridge_way")
        if not centerline:
            continue
        bridge_names[centerline] = landmark["name"]
        if landmark.get("osm_bridge_outline"):
            bridge_names[landmark["osm_bridge_outline"]] = landmark["name"]
        if road := landmark.get("road_deck"):
            outline = landmark["osm_bridge_outline"]
            roadway = [centerline, *road.get("additional_ways", [])]
            alignment = linemerge([_coordinates(ways[key], nodes) for key in roadway])
            if alignment.geom_type != "LineString" or alignment.is_ring:
                raise ValueError(f"Roadway for bridge {outline} must join both banks.")
            axis = list(alignment.coords)
            ends = Counter(
                ref.get("ref")
                for key in roadway
                for ref in (ways[key].findall("nd")[0], ways[key].findall("nd")[-1])
            )
            bank_nodes = [node for node, count in ends.items() if count == 1]
            if len(bank_nodes) != 2:
                raise ValueError(f"Expected two bank nodes for bridge {outline}.")
            approach_ends = path_ends if _tags(ways[centerline]).get("highway") in PATHS else road_ends
            for node in bank_nodes:
                approach_ends[node] = (outline, road.get("axis_width_m", road["carriageway_width_m"]))
            # A divided span may carry several independent road alignments between the banks.
            for member in road.get("parallel_carriageways", []):
                key = member["way"]
                deck_members[key] = outline
                refs = ways[key].findall("nd")
                for ref in (refs[0], refs[-1]):
                    road_ends[ref.get("ref")] = (outline, member["width_m"])
            road_decks[outline] = dict(deck_axis=axis, carriageway_width_m=road["carriageway_width_m"])
            if "deck_lift_m" in road:
                lift = road["deck_lift_m"]
                if (
                    not math.isfinite(lift)
                    or lift <= 0
                    or road.get("surface") not in {"grass", "asphalt", "metal"}
                ):
                    raise ValueError(f"Invalid elevated deck section for {outline}.")
                road_decks[outline].update(deck_lift_m=lift, surface=road["surface"])
                for key in road["walkways"]:
                    refs = ways[key].findall("nd")
                    for ref in (refs[0], refs[-1]):
                        path_ends[ref.get("ref")] = (outline, street_properties(_tags(ways[key]))["width"])
                estimated_lanes.update(road.get("estimated_lanes", {}))
            for key in [*roadway, *road["walkways"]]:
                deck_members[key] = outline
            for key in road.get("stairs", []):
                deck_stairs[key] = outline
            continue
        if centerline in ways:
            references = ways[centerline].findall("nd")
            for endpoint in references[:1] + references[-1:]:
                bridge_ends[endpoint.get("ref")] = centerline

    def append(element_type, element, kind, geometry, allowed, *, id_kind=None, **properties):
        osm_id = element.get("id")
        tags = _tags(element)
        named = "name" in properties
        name = properties.pop("name", tags.get("name:en"))
        if kind in {"road", "path"} and not named:
            # One language rule per city (harness/street_names.py): local names unless the configuration says "en".
            name = street_name(tags, street_rule)
        elif not name and kind in {"road", "path", "platform"}:
            name = tags.get("name") or tags.get("int_name")
        whole = element_type == "way" and osm_id in whole_ways.get(kind, ())
        clipped = _clip_feature(geometry, bounds, whole)
        fragments = (
            clip_channel(geometry, bounds)
            if kind == "water" and geometry.geom_type == "LineString"
            else _geometry_parts(clipped, allowed)
        )
        for index, part in enumerate(fragments):
            features.append(
                {
                    "type": "Feature",
                    "id": f"osm-{element_type}-{osm_id}-{id_kind or kind}-{index}",
                    "geometry": mapping(part),
                    "properties": {
                        "kind": kind,
                        "name": name,
                        "osmId": int(osm_id),
                        "attribution": "© OpenStreetMap contributors",
                        "sourceUrl": OSM_SOURCE["url"],
                        "osmType": element_type,
                        "sourceTimestamp": element.get("timestamp"),
                        **_placement(tags),
                        **properties,
                    },
                }
            )

    water_members = set()
    for osm_id, relation in sorted(relations.items()):
        tags = _tags(relation)
        square = osm_id in context.config.get("paved_square_relations", [])
        if tags.get("type") != "multipolygon" or not (square or area_water(tags)):
            continue
        members = {member.get("ref") for member in relation.findall("member") if member.get("type") == "way"}
        if members - ways.keys():
            relation_nodes, relation_ways, full_relations = _document(
                context.fetch(
                    f"osm-{'plaza' if square else 'water'}-relation-{osm_id}.xml",
                    f"{OSM_API}/relation/{osm_id}/full",
                )
            )
            relation = full_relations[osm_id]
        else:
            relation_nodes, relation_ways = nodes, ways
        if square:
            append(
                "relation",
                relation,
                "plaza",
                _area_from_relation(relation, relation_ways, relation_nodes),
                {"Polygon"},
                surface=tags.get("surface"),
            )
            continue
        water_members.update(members)
        append(
            "relation",
            relation,
            "water",
            _area_from_relation(relation, relation_ways, relation_nodes),
            {"Polygon"},
            **attributes(tags),
            name=context.config.get("water_names", {}).get(osm_id, tags.get("name:en") or tags.get("name")),
        )

    for osm_id, way in sorted(ways.items()):
        if osm_id in context.config.get("ignored_ways", []):
            continue  # a mapped way the profile leaves out (a path drawn on top of a deck it already belongs to)
        tags = _tags(way)
        highway = tags.get("highway")
        name = bridge_names.get(osm_id, tags.get("name:en"))
        if osm_id in context.config.get("memorial_ways", []):
            ring = _coordinates(way, nodes)
            if len(ring) < 4 or ring[0] != ring[-1]:
                raise ValueError(f"Memorial enclosure must be a closed mapped way: {osm_id}")
            append("way", way, "memorial", Polygon(ring), {"Polygon"}, name=name or tags.get("name"))
        elif "monuments" in context.config and public_art_candidate(tags):
            coords = _coordinates(way, nodes)
            if len(coords) >= 4 and coords[0] == coords[-1]:
                footprint = Polygon(coords)
                if bounds.covers(footprint.centroid):
                    append(
                        "way",
                        way,
                        "memorial",
                        footprint.centroid,
                        {"Point"},
                        name=name or tags.get("name"),
                        public_art=tags.get("artwork_type") or tags.get("historic"),
                        outline=mapping(footprint),
                    )
        if fountain_name := context.config.get("fountain_basins", {}).get(osm_id):
            ring = _coordinates(way, nodes)
            if tags.get("amenity") != "fountain" or len(ring) < 4 or ring[0] != ring[-1]:
                raise ValueError(f"Expected a mapped closed fountain basin: {osm_id}")
            append(
                "way",
                way,
                "plaza",
                Polygon(ring),
                {"Polygon"},
                id_kind="fountain",
                name=fountain_name,
                structure="fountain-basin",
            )
            continue
        if osm_id in context.config.get("paved_square_ways", []):
            ring = _coordinates(way, nodes)
            if len(ring) < 4 or ring[0] != ring[-1] or tags.get("highway") != "pedestrian":
                raise ValueError(f"Expected a closed pedestrian square: {osm_id}")
            append(
                "way",
                way,
                "plaza",
                Polygon(ring),
                {"Polygon"},
                name=name or tags.get("name"),
                surface=tags.get("surface"),
            )
            continue
        if station_surface := context.config.get("station_surfaces", {}).get(osm_id):
            ring = _coordinates(way, nodes)
            if len(ring) < 4 or ring[0] != ring[-1]:
                raise ValueError(f"Station forecourt surface must be a closed mapped way: {osm_id}")
            append(
                "way",
                way,
                station_surface["kind"],
                Polygon(ring),
                {"Polygon"},
                name=station_surface["name"],
                surface=tags.get("surface") or station_surface.get("material"),
                structure="station-surface",
                evidence=station_surface["evidence"],
            )
            continue
        if osm_id in context.config.get("sports_surfaces", []) and tags.get("leisure") in {
            "pitch",
            "stadium",
        }:
            ring = _coordinates(way, nodes)
            if len(ring) >= 4 and ring[0] == ring[-1]:
                kind = "court" if tags["leisure"] == "pitch" else "stadium"
                append(
                    "way",
                    way,
                    kind,
                    Polygon(ring),
                    {"Polygon"},
                    sport=tags.get("sport"),
                    surface=tags.get("surface"),
                )
        if utility := context.config.get("utility_bridge_decks", {}).get(osm_id):
            axis = _coordinates(way, nodes)
            width = utility["width_m"]
            if tags.get("man_made") != "pipeline" or tags.get("bridge") != "yes" or len(axis) < 2:
                raise ValueError(f"Expected a mapped pipeline crossing for {osm_id}.")
            if not 0 < width < 15:
                raise ValueError(f"Invalid utility deck width for {osm_id}.")
            outline = index.line(axis).buffer(width / 2, cap_style="flat", join_style="mitre")
            outline = affinity.scale(outline, 1 / index.xscale, 1 / 111200, origin=(0, 0))
            outline = affinity.translate(outline, index.lon, index.lat)
            append(
                "way",
                way,
                "bridge",
                outline,
                {"Polygon"},
                id_kind="utility-deck",
                name=tags.get("name"),
                structure="utility-deck",
                deck_axis=axis,
                carriageway_width_m=width,
            )
        if tags.get("man_made") == "bridge" or (area_water(tags) and osm_id not in water_members):
            coordinates = _coordinates(way, nodes)
            if len(coordinates) >= 4 and coordinates[0] == coordinates[-1]:
                bridge = tags.get("man_made") == "bridge"
                append(
                    "way",
                    way,
                    "bridge" if bridge else "water",
                    Polygon(coordinates),
                    {"Polygon"},
                    name=name or (tags.get("name") if not bridge else None),
                    **(
                        {"structure": "deck-outline", **road_decks.get(osm_id, {})}
                        if bridge
                        else attributes(tags)
                    ),
                )
        if context.config.get("station_rail") and tags.get("railway") == "rail":
            coordinates = _coordinates(way, nodes)
            if len(coordinates) >= 2:
                gauge = tags.get("gauge", "")
                append(
                    "way",
                    way,
                    "rail",
                    LineString(coordinates),
                    {"LineString"},
                    gauge_mm=int(gauge) if gauge.isdigit() else None,
                    gauge_source="OSM gauge tag" if gauge.isdigit() else None,
                    **({"bridge": True} if tags.get("bridge") not in {None, "no"} else {}),
                    **_placement(tags),
                )
        if tags.get("public_transport") == "platform" or highway == "platform":
            coordinates = _coordinates(way, nodes)
            if len(coordinates) >= 2:
                closed = (
                    len(coordinates) >= 4 and coordinates[0] == coordinates[-1] and tags.get("area") != "no"
                )
                geometry = Polygon(coordinates) if closed else LineString(coordinates)
                append("way", way, "platform", geometry, {geometry.geom_type}, surface=tags.get("surface"))
                if deck := context.config.get("platform_decks", {}).get(osm_id):
                    if closed or not 0 < deck["width_m"] <= 12 or tags.get("railway") != "platform":
                        raise ValueError(f"Expected a mapped railway platform line and width for {osm_id}.")
                    deck_face = index.line(coordinates).buffer(
                        deck["width_m"] / 2, cap_style="flat", join_style="mitre"
                    )
                    deck_face = affinity.scale(deck_face, 1 / index.xscale, 1 / 111200, origin=(0, 0))
                    deck_face = affinity.translate(deck_face, index.lon, index.lat)
                    append(
                        "way",
                        way,
                        "plaza",
                        deck_face,
                        {"Polygon"},
                        id_kind="platform-deck",
                        name=deck["name"],
                        structure="station-surface",
                        evidence=deck["evidence"],
                    )
        approach = None
        if highway in PATHS and osm_id not in bridge_names and bridge_ends:
            approach = next(
                (bridge_ends[ref.get("ref")] for ref in way.findall("nd") if ref.get("ref") in bridge_ends),
                None,
            )
        if approach and tags.get("area") == "yes":
            coordinates = _coordinates(way, nodes)
            if len(coordinates) >= 4 and coordinates[0] == coordinates[-1]:
                append(
                    "way",
                    way,
                    "path",
                    Polygon(coordinates),
                    {"Polygon"},
                    name=f"{bridge_names[approach]} approach",
                    highway=highway,
                    structure="bridge-approach",
                    connection=f"osm-way-{approach}",
                )
        if highway in ROADS | PATHS and tags.get("area") != "yes":
            coordinates = _coordinates(way, nodes)
            if len(coordinates) < 2:
                continue
            bridge = tags.get("bridge") not in {None, "no"}
            kind = "bridge" if bridge else ("path" if highway in PATHS else "road")
            deck_properties = {"standalone_deck": True} if osm_id in standalone_decks else {}
            profile_coordinates = coordinates
            if osm_id in straight_deck_rises:
                rises = straight_deck_rises[osm_id]
                if (
                    len(coordinates) != 2
                    or not bridge
                    or len(rises) < 3
                    or not all(math.isfinite(h) and h >= 0 for h in rises)
                ):
                    raise ValueError(
                        f"Expected an evenly sampled profile on a two-node mapped span: {osm_id}"
                    )
                start, end = coordinates
                profile_coordinates = [
                    (
                        start[0] + (end[0] - start[0]) * i / (len(rises) - 1),
                        start[1] + (end[1] - start[1]) * i / (len(rises) - 1),
                    )
                    for i in range(len(rises))
                ]
                deck_properties["deck_profile"] = [[*xy, h] for xy, h in zip(profile_coordinates, rises)]
            elif osm_id in deck_rises:
                rises = deck_rises[osm_id]
                if (
                    len(rises) != len(coordinates)
                    or not bridge
                    or not all(math.isfinite(h) and h >= 0 for h in rises)
                ):
                    raise ValueError(f"Expected a nonnegative rise for every mapped bridge node on {osm_id}.")
                deck_properties["deck_profile"] = [[*xy, h] for xy, h in zip(coordinates, rises)]
            footbridge = context.config.get("footbridge_decks", {}).get(osm_id)
            if footbridge:
                if not bridge or highway not in PATHS:
                    raise ValueError(f"Expected a mapped footbridge centreline for {osm_id}.")
                width = footbridge["width_m"]
                if not 0 < width < 15:
                    raise ValueError(f"Invalid footbridge deck width for {osm_id}.")
                outline = index.line(coordinates).buffer(width / 2, cap_style="flat", join_style="mitre")
                outline = affinity.scale(outline, 1 / index.xscale, 1 / 111200, origin=(0, 0))
                outline = affinity.translate(outline, index.lon, index.lat)
                append(
                    "way",
                    way,
                    "bridge",
                    outline,
                    {"Polygon"},
                    id_kind="footbridge-deck",
                    name=footbridge["name"],
                    structure="deck-outline",
                    deck_axis=coordinates,
                    carriageway_width_m=width,
                    width_method=footbridge["width_method"],
                    deck_lift_m=footbridge.get("deck_lift_m", 0),
                )
                deck_properties["deck_outline_id"] = f"osm-way-{osm_id}-footbridge-deck-0"
            if osm_id in deck_members:
                deck_properties["deck_outline_id"] = f"osm-way-{deck_members[osm_id]}-bridge-0"
            if osm_id in deck_stairs:
                outline = deck_stairs[osm_id]
                if tags.get("incline") not in {"up", "down"} or not tags.get("step_count", "").isdigit():
                    raise ValueError(f"Missing direction or step count for mapped stair {osm_id}.")
                deck_properties["deck_stair"] = {
                    "target": f"osm-way-{outline}-bridge-0",
                    "top_at_start": tags["incline"] == "down",
                    "steps": int(tags["step_count"]),
                }
            joins = road_ends if kind == "road" else path_ends if kind == "path" else {}
            if joins:
                refs = way.findall("nd")
                for position, ref in [("start", refs[0]), ("end", refs[-1])]:
                    if connection := joins.get(ref.get("ref")):
                        outline, width = connection
                        deck_properties[f"{position}_deck_join"] = {
                            "target": f"osm-way-{outline}-bridge-0",
                            "width_m": width,
                        }
            props = street_properties(tags)
            if osm_id in estimated_lanes and props.get("lanes") is None:
                lanes = estimated_lanes[osm_id]
                if osm_id in standalone_decks:
                    props.update(lanes=lanes, lanes_status="Estimated from mapped road context")
                    if props["widthStatus"] != "observed":
                        props.update(width=round(lanes * 3.4, 2), widthStatus="estimated")
                else:
                    props.update(
                        lanes=lanes,
                        width=round(lanes * 3.4, 2),
                        widthStatus="estimated",
                        lanes_status="Estimated from the adjacent approach and imagery",
                    )
            if highway in ROADS:
                index.match(coordinates, tags, props)
                for pos, ref in enumerate(way.findall("nd")):
                    info = crossings.get(ref.get("ref"))
                    if info is None:
                        continue
                    point_tags = points[ref.get("ref")][1]
                    if any(
                        key in point_tags and point_tags[key] != tags.get(key, default)
                        for key, default in (("layer", "0"), ("tunnel", "no"), ("indoor", "no"))
                    ):
                        continue
                    if info.get("roadWidth", 0) >= props["width"]:
                        continue
                    a = index.project(coordinates[max(0, pos - 1)])
                    b = index.project(coordinates[min(len(coordinates) - 1, pos + 1)])
                    if a != b:
                        info.clear()
                        info.update(
                            **_placement(tags),
                            roadId=f"osm-way-{osm_id}",
                            roadWidth=props["width"],
                            roadBearing=round(math.degrees(math.atan2(b[0] - a[0], b[1] - a[1])) % 360, 2),
                        )
            append(
                "way",
                way,
                kind,
                LineString(profile_coordinates),
                {"LineString"},
                name=f"{bridge_names[approach]} approach" if approach else name,
                highway=highway,
                layer=tags.get("layer"),
                **props,
                tunnel=tags.get("tunnel") not in {None, "no"},
                bridge=bridge,
                structure="bridge-approach" if approach else "centerline",
                **({"connection": f"osm-way-{approach}"} if approach else {}),
                **deck_properties,
            )
        if tags.get("waterway") in CHANNELS:
            coordinates = _coordinates(way, nodes)
            if len(coordinates) >= 2:
                append(
                    "way",
                    way,
                    "water",
                    LineString(coordinates),
                    {"LineString"},
                    name=tags.get("name:en") or tags.get("name") or tags.get("int_name"),
                    **attributes(tags, linear=True),
                    structure="centerline",
                )
    for osm_id, (node, tags) in sorted(points.items()):
        if bounds.covers(Point(nodes[osm_id])):
            features.extend(osm_controls(int(osm_id), nodes[osm_id], tags))
        if tags.get("natural") == "tree":
            append(
                "node",
                node,
                "tree",
                Point(nodes[osm_id]),
                {"Point"},
                **{
                    key: tags[key]
                    for key in ("species", "genus", "leaf_type", "height", "diameter_crown", "circumference")
                    if tags.get(key)
                },
            )
        if "monuments" in context.config and public_art_candidate(tags):
            append(
                "node",
                node,
                "memorial",
                Point(nodes[osm_id]),
                {"Point"},
                name=tags.get("name"),
                public_art=tags.get("memorial")
                or tags.get("artwork_type")
                or tags.get("historic")
                or "artwork",
            )
        elif osm_id in context.config.get("memorial_nodes", []):
            append("node", node, "memorial", Point(nodes[osm_id]), {"Point"}, name=tags.get("name"))
        if osm_id in crossings:
            append(
                "node",
                node,
                "crossing",
                Point(nodes[osm_id]),
                {"Point"},
                crossing=tags.get("crossing"),
                markings=tags.get("crossing:markings"),
                **crossings[osm_id],
            )
        if tags.get("public_transport") == "platform" or tags.get("highway") == "bus_stop":
            append(
                "node",
                node,
                "platform",
                Point(nodes[osm_id]),
                {"Point"},
                bus=tags.get("bus"),
                trolleybus=tags.get("trolleybus"),
                shelter=tags.get("shelter"),
            )
    counts = dict(Counter(feature["properties"]["kind"] for feature in features))
    return {"type": "FeatureCollection", "features": features}, {
        "vectorCounts": counts,
        "waterPolygonCount": sum(
            feature["properties"]["kind"] == "water" and feature["geometry"]["type"] == "Polygon"
            for feature in features
        ),
        "landmarkBridgeFeatureCount": sum(
            feature["properties"]["kind"] == "bridge" and str(feature["properties"]["osmId"]) in bridge_names
            for feature in features
        ),
        "landmarkBridgeApproachCount": sum(
            feature["properties"].get("structure") == "bridge-approach" for feature in features
        ),
    }
