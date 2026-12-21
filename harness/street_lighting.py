# SPDX-License-Identifier: GPL-3.0-or-later
"""Build the lighting layout once in a city metric frame, then crop it for each scene."""

import itertools
import json
import math
import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from statistics import median

import osmium
from shapely import STRtree
from shapely.geometry import LineString, Point, Polygon

from .context import BuildContext
from .geography_osm import PATHS, ROADS
from .lighting_cache import crop, spatial_catalog
from .lighting_sources import acquire, read_layer
from .osm_values import length_m
from .street_space import StreetIndex, _tangent, street_properties
from .traffic_controls import point_feature


@dataclass
class Street:
    id: int
    tags: dict
    line: LineString
    width: float

    @property
    def family(self):
        return self.tags["highway"]

    def frame(self, at):
        p = self.line.interpolate(at)
        tx, ty = _tangent(self.line, at)
        return p, tx, ty


def osm_layout(path, bounds, frame, reviewed):
    streets, lamps, crossings, decks = [], [], [], []
    w, s, e, n = bounds
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations("flex_mem")
        .with_filter(osmium.filter.KeyFilter("highway", "light:method", "man_made"))
    )
    for obj in processor:
        if obj.is_node():
            if not obj.location.valid() or not (w <= obj.location.lon <= e and s <= obj.location.lat <= n):
                continue
            tags = dict(obj.tags)
            item = (obj.id, (obj.location.lon, obj.location.lat), tags)
            if tags.get("highway") == "street_lamp" or tags.get("man_made") == "street_lamp":
                lamps.append(item)
            if tags.get("highway") == "crossing" and (tags.get("lit") == "yes" or str(obj.id) in reviewed):
                crossings.append(item)
        elif obj.is_way() and (
            obj.tags.get("highway") in ROADS | PATHS or obj.tags.get("man_made") == "bridge"
        ):
            if len(obj.nodes) < 2:
                continue
            coords = [(v.lon, v.lat) for v in obj.nodes if v.location.valid()]
            if len(coords) != len(obj.nodes) or not any(w <= x <= e and s <= y <= n for x, y in coords):
                continue
            tags = dict(obj.tags)
            if tags.get("man_made") == "bridge" and len(coords) >= 4 and coords[0] == coords[-1]:
                outline = Polygon(frame.line(coords))
                if outline.is_valid:
                    decks.append((obj.id, outline))
            if tags.get("highway") not in ROADS | PATHS:
                continue
            if tags.get("area") == "yes" or any(tags.get(k, "no") != "no" for k in ("tunnel", "indoor")):
                continue
            line = frame.line(coords)
            if line.length > 0:
                streets.append(Street(obj.id, tags, line, street_properties(tags)["width"]))
    return streets, lamps, crossings, decks


def designation_height(label):
    match = re.search(r"(?<!\w)H\s*-?\s*(\d{1,2}(?:[.,]\d+)?)\s*M?(?=\s|$|/)", label or "", re.IGNORECASE)
    if not match:
        match = re.search(r"(?<![\d.])(\d{1,2}(?:[.,]\d+)?)\s*M\b", label or "", re.IGNORECASE)
    if match:
        value = float(match[1].replace(",", "."))
        if 0.5 <= value <= 25:
            return value


def unique_pairs(primary, secondary, tolerance):
    """Only a reciprocal one-to-one spatial match can supply attributes."""
    if not primary or not secondary:
        return {}
    a, b = STRtree(secondary).query(primary, predicate="dwithin", distance=tolerance)
    left, right = Counter(a), Counter(b)
    return {i: j for i, j in zip(a, b) if left[i] == 1 and right[j] == 1}


def bridge_mount(properties, mount, review):
    """A bridge lighting inventory can include fittings integrated into the structure."""
    p = properties
    if mount in {"wall", "wall_mounted", "suspended", "wire", "span_wire", "pole", "pole_mounted"}:
        return
    if p.get("constructionId"):
        if review and review.get("style") and p.get("designation") == review["designation"]:
            style = review["style"]
            p.update(
                style=style,
                height=review["height_m"],
                heightEvidence="Estimated",
                appearanceEvidence="Estimated from bridge photographs",
                appearanceSource=review["source"],
            )
            head = p["heads"][0]
            if style == "globe-cluster":
                p["heads"] = [
                    dict(head, bearing=(p["streetBearing"] + angle) % 360, mountHeight=h)
                    for angle, h in ((0, 7.45), (180, 7.45), (0, 7.9))
                ]
            elif style == "railing":
                p["heads"] = [dict(head, role="path")]
            return
        if designation_height(p.get("designation")) or p["style"] == "support":
            return
    p.update(
        style="unresolved-mount",
        heads=[],
        height=None,
        heightEvidence="Unknown",
        appearanceEvidence="Bridge lighting position; mounting type unverified",
    )


def compile_city(spec, raw, frame, streets, osm_lamps, crossings, decks=()):
    def xy(row):
        return row["geometry"]["x"], row["geometry"]["y"]

    fields = spec["fields"]
    positions = raw["positions"]
    coords = [xy(row) for row in positions]
    points = [Point(frame.project(p)) for p in coords]
    construction = raw["construction"]
    records = unique_pairs(points, [Point(frame.project(xy(r))) for r in construction], 1.3)
    osm_points = [Point(frame.project(p)) for _, p, _ in osm_lamps]
    osm_matches = unique_pairs(points, osm_points, 1.5)
    municipal_index = STRtree(points)
    extra = [
        i
        for i, p in enumerate(osm_points)
        if not len(municipal_index.query(p, predicate="dwithin", distance=1.5))
    ]
    coords.extend(osm_lamps[i][1] for i in extra)
    points.extend(osm_points[i] for i in extra)
    osm_matches.update((len(positions) + j, i) for j, i in enumerate(extra))
    colors, categories = [], []
    for row in raw["temperature"]:
        a = row["attributes"]
        kelvin = spec["kelvin"].get(str(a[fields["category"]]))
        for path in row.get("geometry", {}).get("paths", []):
            if kelvin and len(path) >= 2:
                colors.append(frame.line(path))
                categories.append(
                    (
                        kelvin,
                        (a.get(fields["street_name"]) or "").casefold(),
                        a[spec["sources"]["temperature"]["oid"]],
                    )
                )
    colors_tree = STRtree(colors)
    roads = STRtree([s.line for s in streets])
    nearest = roads.nearest(points) if streets else [None] * len(points)
    crossing_points = [Point(frame.project(p)) for _, p, _ in crossings]
    crossing_matches = unique_pairs(points, crossing_points, 5)
    reviewed = {}
    point_index = STRtree(points)
    for j, (ref, coord, _) in enumerate(crossings):
        site = spec.get("crossings", {}).get(str(ref))
        if site:
            target = crossing_points[j]
            nearby = sorted(
                point_index.query(target, predicate="dwithin", distance=site["radius"]),
                key=lambda i: (points[i].distance(target), i),
            )
            # The dated report identifies the installation. Assigning a nearby support is an estimate.
            if nearby:
                reviewed[nearby[0]] = (j, site)
    reviews = spec.get("bridge_mounts", {})
    deck_areas = [poly.buffer(reviews.get(str(ref), {}).get("margin_m", 0)) for ref, poly in decks]
    deck_index = STRtree(deck_areas)
    # Choose the closest actual outline first if two buffered approaches overlap.
    deck_at = {}
    if points and decks:
        for i, j in zip(*deck_index.query(points, predicate="intersects")):
            if i not in deck_at or (decks[j][1].distance(points[i]), decks[j][0]) < (
                decks[deck_at[i]][1].distance(points[i]),
                decks[deck_at[i]][0],
            ):
                deck_at[i] = j
    by_way = defaultdict(list)
    features = []

    def fixture(key, coord, street, bearing, along, tags, attributes, evidence):
        street_name = street.tags.get("name", "") if street else ""
        family = "roadway" if street and street.family in ROADS else "path"
        style = "pendant" if family == "roadway" else "bowl"
        if street_name in spec["avenues"]:
            style = "twin-lantern"
        mount = tags.get("lamp_mount", tags.get("light:mount", ""))
        if mount in ("wall", "wall_mounted", "suspended", "wire", "span_wire"):
            style = "wall" if mount.startswith("wall") else "suspended"
        height = designation_height(attributes.get(fields["designation"]))
        height_status = "Derived" if height else "Estimated"
        mapped = length_m(tags.get("height"))
        if mapped is not None and 0.5 <= mapped <= 25:
            height, height_status = mapped, "Observed"
        if height is None:
            height = 7.5 if style == "twin-lantern" else 8 if family == "roadway" else 4.5
        kelvin = 3000 if family == "roadway" else 2700
        color_record = None
        if colors and street_name:
            point = Point(frame.project(coord))
            candidates = [
                i
                for i in colors_tree.query(point, predicate="dwithin", distance=26)
                if categories[i][1] == street_name.casefold()
            ]
            if candidates:
                k = min(candidates, key=lambda i: (colors[i].distance(point), categories[i][2]))
                kelvin, _, color_record = categories[k]
        color_status = "Estimated from street category" if color_record else "Estimated from family"
        temp = re.fullmatch(r"(\d{4})\s*K?", tags.get("light:colour_temperature", ""), re.IGNORECASE)
        if temp and 1500 <= int(temp[1]) <= 10000:
            kelvin, color_status = int(temp[1]), "Observed"
        heads = [{"bearing": bearing, "kelvin": kelvin, "role": family}]
        if style == "twin-lantern":
            heads.append({"bearing": (bearing + 180) % 360, "kelvin": kelvin, "role": "path"})
        return point_feature(
            key,
            coord,
            "street_lighting",
            style=style,
            heads=heads,
            height=height,
            heightEvidence=height_status,
            positionEvidence=evidence,
            bearingEvidence="Derived from street" if street else "Estimated",
            appearanceEvidence="Estimated",
            colorEvidence=color_status,
            colorRecord=color_record,
            material=spec["materials"].get(attributes.get(fields["material"])),
            designation=attributes.get(fields["designation"]),
            constructionId=attributes.get(fields["construction_id"]),
            way=street.id if street else None,
            streetBearing=along,
        )

    for i, (coord, point, index) in enumerate(zip(coords, points, nearest)):
        street = streets[index] if index is not None else None
        # A nearby parallel sidewalk often lies closer to the pole than the road it serves.
        candidates = roads.query(point, predicate="dwithin", distance=11)
        carriageways = [
            j
            for j in candidates
            if streets[j].family in ROADS and streets[j].line.distance(point) <= streets[j].width / 2 + 3
        ]
        if carriageways:
            street = streets[
                min(carriageways, key=lambda j: (streets[j].line.distance(point), streets[j].id))
            ]
        if street and street.line.distance(point) > 25:
            street = None
        bearing, along = 0, 0
        if street:
            at = street.line.project(point)
            center, tx, ty = street.frame(at)
            signed = tx * (point.y - center.y) - ty * (point.x - center.x)
            side = 1 if signed >= 0 else -1
            along = round(math.degrees(math.atan2(tx, ty))) % 360
            bearing = (along + side * 90) % 360
            if abs(signed) > 0.3 and i not in deck_at and street.tags.get("bridge", "no") == "no":
                by_way[street.id].append((at, signed))
        attributes = construction[records[i]]["attributes"] if i in records else {}
        osm = osm_lamps[osm_matches[i]] if i in osm_matches else None
        key = (
            spec["positions_prefix"]
            + str(positions[i]["attributes"][fields["position_id"]]).strip("{}").lower()
            if i < len(positions)
            else f"osm-lamp-{osm[0]}"
        )
        f = fixture(key, coord, street, bearing, along, osm[2] if osm else {}, attributes, "Observed")
        if osm:
            f["properties"]["osmLamp"] = osm[0]
        if i in crossing_matches or i in reviewed:
            j, site = reviewed.get(i, (crossing_matches.get(i), None))
            target = crossing_points[j]
            f["properties"].update(
                crossing=crossings[j][0], crossingEvidence="Nearby mapped lit crossing; optic unknown"
            )
            head = f["properties"]["heads"][0]
            if site:
                head.update(
                    role="crossing",
                    target=list(crossings[j][1]),
                    bearing=round(math.degrees(math.atan2(target.x - point.x, target.y - point.y))) % 360,
                )
                head["kelvin"] = site["kelvin"]
                head["mountHeight"] = min(f["properties"]["height"], site["mount_m"])
                f["properties"].pop("colorRecord", None)
                f["properties"].update(
                    crossingEvidence="Documented installation; mapped crossing and support association estimated",
                    crossingSource=site["source"],
                    bearingEvidence="Derived from estimated support association and mapped zebra",
                    mountEvidence="Estimated from documented crossing installation family",
                    colorEvidence="Estimated from crossing standard",
                )
        if (
            attributes.get(fields["designation"]) in spec.get("support_only", [])
            and not osm
            and not f["properties"].get("crossing")
        ):
            f["properties"].update(style="support", heads=[])
        if i in deck_at:
            deck_ref = decks[deck_at[i]][0]
            f["properties"]["bridgeOutline"] = deck_ref
            tags = osm[2] if osm else {}
            bridge_mount(
                f["properties"], tags.get("lamp_mount", tags.get("light:mount")), reviews.get(str(deck_ref))
            )
        features.append(f)

    # Learn spacing and lateral offsets from repeated observations on one side of one way.
    analogs = defaultdict(list)
    for street in streets:
        samples = by_way[street.id]
        for side in (-1, 1):
            aligned = sorted((at, off) for at, off in samples if off * side > 0)
            gaps = [b[0] - a[0] for a, b in itertools.pairwise(aligned) if 12 <= b[0] - a[0] <= 65]
            if len(gaps) >= 2:
                analogs[street.family].append((street, median(gaps), median(x[1] for x in aligned)))
    trees = {k: STRtree([s.line for s, _, _ in rows]) for k, rows in analogs.items()}
    observed = STRtree(points)
    unresolved = []
    occupied = defaultdict(list)
    for street in sorted(streets, key=lambda s: s.id):
        if street.tags.get("bridge", "no") != "no":
            continue
        if street.tags.get("lit") != "yes":
            if not by_way[street.id] and street.tags.get("lit") != "no":
                unresolved.append((street.line.interpolate(0.5, normalized=True), "unknown"))
            continue
        tree = trees.get(street.family)
        center = street.line.interpolate(0.5, normalized=True)
        if tree is None or not len(hits := tree.query(center, predicate="dwithin", distance=1500)):
            if not by_way[street.id]:
                unresolved.append((center, "no_analogue"))
            continue
        source, spacing, offset = analogs[street.family][
            min(
                hits,
                key=lambda j: (
                    analogs[street.family][j][0].line.distance(center),
                    analogs[street.family][j][0].id,
                    j,
                ),
            )
        ]
        for j in range(math.floor(street.line.length / spacing)):
            p, tx, ty = street.frame((j + 0.5) * spacing)
            x, y = p.x - ty * offset, p.y + tx * offset
            point = Point(x, y)
            if len(deck_index.query(point, predicate="intersects")):
                continue
            if len(observed.query(point, predicate="dwithin", distance=spacing * 0.78)):
                continue
            cell = math.floor(x / 32), math.floor(y / 32)
            if any(
                math.hypot(x - a, y - b) < spacing * 0.78
                for dx in (-2, -1, 0, 1, 2)
                for dy in (-2, -1, 0, 1, 2)
                for a, b in occupied.get((cell[0] + dx, cell[1] + dy), ())
            ):
                continue
            occupied[cell].append((x, y))
            coord = (frame.lon + x / frame.xscale, frame.lat + y / 111200)
            along = round(math.degrees(math.atan2(tx, ty))) % 360
            f = fixture(
                f"estimated-lamp-{street.id}-{j}",
                coord,
                street,
                (along + (90 if offset > 0 else -90)) % 360,
                along,
                {},
                {},
                "Estimated",
            )
            f["properties"]["analogueWay"] = source.id
            features.append(f)
    gaps = [(frame.lon + p.x / frame.xscale, frame.lat + p.y / 111200, reason) for p, reason in unresolved]
    return features, gaps


# An atlas build also builds its detailed scenes in this process. Share the verified snapshot.
_catalog = {}


def lighting_data(context):
    filename = context.config["street_lighting_file"]
    path = context.reference(filename)
    key = (path, context.cache, context.offline)
    if key not in _catalog:
        spec = json.loads(path.read_text())
        inventory = json.loads(context.reference(spec["inventory"]).read_text())
        source = inventory["sources"]["osm"]
        inputs = BuildContext(context.config, context.cache, context.offline)
        pbf = inputs.fetch(source["key"], source["url"])
        files = acquire(inputs, spec)

        def construct():
            raw = {name: read_layer(name, spec["sources"][name], *group) for name, group in files.items()}
            frame = StreetIndex(inventory["bbox"])
            streets, lamps, crossings, decks = osm_layout(
                pbf, inventory["bbox"], frame, spec.get("crossings", {})
            )
            return compile_city(spec, raw, frame, streets, lamps, crossings, decks)

        db = spatial_catalog(inputs, spec, inventory["bbox"], construct)
        refs = [
            {
                "name": spec["source_label"] + " · " + k,
                "url": v["service"],
                "license": f"Public query. Redistribution terms unspecified in layer metadata. {spec['source_crs']} to WGS84.",
            }
            for k, v in spec["sources"].items()
        ]
        refs.extend(spec.get("references", []))
        refs.append(
            {"name": "OpenStreetMap lighting and streets", "url": source["url"], "license": source["terms"]}
        )
        _catalog[key] = (db, refs, spec["clock"], inputs.records)
    db, refs, clock, receipts = _catalog[key]
    context.records.update(receipts)
    clock = dict(clock, **sun_site(context, json.loads(path.read_text())["id"]))
    features, gaps = crop(db, context.bbox)
    airfield = context.config.get("airfield")
    if airfield:
        from .airfield_features import mast_positions
        from .airfield_objects import objects_enabled, without_mast_lamps

        if objects_enabled(airfield):
            features = without_mast_lamps(features, mast_positions(context))
    return features, gaps, refs, clock


def sun_site(context, city):
    """Latitude and longitude for the game's sun: the metric frame origin of configs/<city>.json."""
    path = context.reference(city + ".json")
    if not path.exists():
        return {}
    lon, lat = json.loads(path.read_text())["origin"]
    return dict(latitude=lat, longitude=lon, site=f"{city}.json origin")


def coverage(features, gaps):
    return {
        "poles": len(features),
        "unresolved_bridge_mounts": sum(
            f["properties"]["style"] == "unresolved-mount" and "bridgeOutline" in f["properties"]
            for f in features
        ),
        "building_conflicts": sum("buildingConflict" in f["properties"] for f in features),
        "freestanding_supports": sum(
            f["properties"]["style"] in {"pendant", "bowl", "twin-lantern", "globe-cluster", "support"}
            for f in features
        ),
        "railing_lights": sum(f["properties"]["style"] == "railing" for f in features),
        "heads": sum(len(f["properties"]["heads"]) for f in features),
        "municipal_positions": sum(
            f["properties"]["positionEvidence"] == "Observed" and not f["id"].startswith("osm-lamp-")
            for f in features
        ),
        "osm_only": sum(f["id"].startswith("osm-lamp-") for f in features),
        "construction_matches": sum(bool(f["properties"].get("constructionId")) for f in features),
        "estimated_positions": sum(f["properties"]["positionEvidence"] == "Estimated" for f in features),
        "unknown_ways": sum(reason == "unknown" for _, _, reason in gaps),
        "lit_ways_without_analogue": sum(reason == "no_analogue" for _, _, reason in gaps),
    }
