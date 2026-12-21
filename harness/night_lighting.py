# SPDX-License-Identifier: GPL-3.0-or-later
"""District inventory of buildings and structures lit at night (docs/FIELDWORK.md).

`inventory(objects, profile)` is the stage: candidate objects of one or more districts and the city's night
lighting profile in, illumination records and counts out. It reads and writes nothing. `build_inventory` is the
command wrapper: it assembles the candidates from the cached OSM extract, the municipal district boundaries and the
detailed scene's building footprints, then writes the catalog named in the city configuration.

Evidence, strongest first: documented (operator or municipality), observed (a dated night photograph), derived
(the municipal lighting inventory; the city has no attribute for it, see the guide) and estimated (category rules
kept in the profile). An object takes the strongest evidence; a rule never overrides a reviewed entry.
"""

import json
import math
from collections import Counter, defaultdict
from pathlib import Path
from .geo import METRES_PER_DEGREE_LON_EQUATOR
from .osm_values import length_m

STATUSES = ("documented", "observed", "derived", "estimated")
TARGETS = ("facade", "crown", "signage", "railing", "underside")
TINT_KELVIN = {"warm": 3000, "neutral": 4000, "cool": 5000}


def _values(spec):
    return {key: set(value if isinstance(value, list) else [value]) for key, value in (spec or {}).items()}


def _matches(obj, when):
    """True when a candidate meets one rule's conditions. Every condition given must hold."""
    tags = obj.get("tags", {})
    if "kinds" in when and obj.get("kind") not in when["kinds"]:
        return False
    if "tags" in when and not any(tags.get(key) in values for key, values in _values(when["tags"]).items()):
        return False
    if "require_any" in when and not any(tags.get(key) for key in when["require_any"]):
        return False
    if "require_landmark" in when and not (
        obj.get("landmark") or any(tags.get(k) for k in when["require_landmark"])
    ):
        return False
    if when.get("named") and not (tags.get("name") or tags.get("name:en")):
        return False
    height = obj.get("height_m") or 0
    if height < when.get("min_height_m", 0):
        return False
    if (obj.get("area_m2") or 0) < when.get("min_area_m2", 0):
        return False
    if "exclude_tags" in when and any(
        tags.get(key) in values for key, values in _values(when["exclude_tags"]).items()
    ):
        return False
    return True


def _housing(obj, profile):
    tags = obj.get("tags", {})
    return tags.get("building") in set(profile.get("housing", []))


def _record(obj, light, status, rule, sources):
    tint = light.get("tint", "warm")
    record = dict(
        id=obj["id"],
        name=obj.get("name") or obj.get("tags", {}).get("name:en") or obj.get("tags", {}).get("name"),
        kind=obj.get("kind", "building"),
        district=obj.get("district"),
        lit=light.get("lit", "facade"),
        tint=tint,
        kelvin=light.get("kelvin", TINT_KELVIN.get(tint, 3000)),
        strength=light["strength"],
        falloff=light.get("falloff", "even"),
        status=status,
        rule=rule,
        sources=list(sources),
    )
    for field in ("footprint", "osm", "point", "height_m", "note"):
        if obj.get(field) is not None:
            record[field] = obj[field]
    if light.get("note"):
        record["note"] = light["note"]
    return record


def _reviewed_for(obj, reviewed, named, contains):
    """A reviewed entry by OSM key, scene footprint or object ID; else by an exact name of the same kind, else by a
    name part (`match_contains`)."""
    keys = [obj.get("osm"), obj.get("footprint"), obj["id"]]
    entry = next((reviewed[k] for k in keys if k and k in reviewed), None)
    if entry:
        return entry
    tags = obj.get("tags", {})
    names = {n.casefold().strip() for n in (tags.get("name"), tags.get("name:en"), obj.get("name")) if n}
    for name in names:
        entry = named.get((obj.get("kind"), name))
        if entry:
            return entry
    for (kind, part), entry in contains.items():
        if kind == obj.get("kind") and any(part in name for name in names):
            return entry
    return None


def inventory(objects, profile):
    """Classify candidates. Returns {'records': [...], 'summary': {...}}; housing gets nothing."""
    reviewed, named, contains = {}, {}, {}
    for entry in profile.get("reviewed", []):
        for key in entry.get("match", []):
            reviewed[key] = entry
        for name in entry.get("match_names", []):
            named[(entry.get("kind", "building"), name.casefold().strip())] = entry
        for part in entry.get("match_contains", []):
            contains[(entry.get("kind", "building"), part.casefold())] = entry
    rules = profile.get("rules", [])
    soft = profile.get("estimated_strength_scale", 1.0)
    records, matched_reviews = [], set()
    for obj in objects:
        entry = _reviewed_for(obj, reviewed, named, contains)
        if entry and id(entry) in matched_reviews and entry.get("once", True) and not entry.get("match"):
            entry = None  # a name matches one object; a second object of the same name falls to the rules
        if entry:
            matched_reviews.add(id(entry))
            light = {**entry["light"], "note": entry.get("note")}
            records.append(
                _record(
                    {**obj, "name": entry.get("name") or obj.get("name")},
                    light,
                    entry["status"],
                    "reviewed",
                    entry.get("sources", []),
                )
            )
            continue
        if _housing(obj, profile):
            continue
        for rule in rules:
            if _matches(obj, rule.get("when", {})):
                light = dict(rule["light"])
                light["strength"] = round(light["strength"] * soft, 3)
                records.append(_record(obj, light, "estimated", rule["id"], rule.get("sources", [])))
                break
    records = deduplicate(records, profile.get("point_merge_m", 40))
    unmatched = [entry["name"] for entry in profile.get("reviewed", []) if id(entry) not in matched_reviews]
    return dict(records=records, summary=summarize(records), unmatched_reviews=unmatched)


RANK = {status: i for i, status in enumerate(STATUSES)}


def deduplicate(records, merge_m=40):
    """One record per scene footprint (the strongest evidence, then the strongest light), and no tower or monument
    point within `merge_m` of a lit building of the same name or a lit tower footprint: OSM often maps a tower
    both as a building and as a man_made point, or a church and its belfry twice."""
    best = {}
    for r in records:
        key = r.get("footprint") or r["id"]
        old = best.get(key)
        if old is None or (RANK[r["status"]], -r["strength"]) < (RANK[old["status"]], -old["strength"]):
            best[key] = r
    kept = list(best.values())
    buildings = [r for r in kept if r["kind"] == "building" and r.get("point")]
    out = []
    for r in kept:
        if r["kind"] in {"tower"} and r.get("point"):
            lat = math.radians(r["point"][1])
            near = any(
                math.hypot(
                    (b["point"][0] - r["point"][0]) * METRES_PER_DEGREE_LON_EQUATOR * math.cos(lat),
                    (b["point"][1] - r["point"][1]) * 110540,
                )
                < merge_m
                for b in buildings
            )
            if near:
                continue
        out.append(r)
    return out


def summarize(records, top=10):
    by_status = Counter(r["status"] for r in records)
    by_lit = Counter(r["lit"] for r in records)
    by_rule = Counter(r["rule"] for r in records)
    districts = defaultdict(Counter)
    for r in records:
        districts[r.get("district") or "outside districts"][r["status"]] += 1
    table = {
        name: dict(total=sum(counts.values()), **{s: counts.get(s, 0) for s in STATUSES})
        for name, counts in sorted(districts.items())
    }
    ranked = sorted(table.items(), key=lambda item: (-item[1]["total"], item[0]))[:top]
    return dict(
        total=len(records),
        by_status={s: by_status.get(s, 0) for s in STATUSES},
        by_lit=dict(sorted(by_lit.items())),
        by_rule=dict(sorted(by_rule.items())),
        districts=table,
        top_districts=[dict(district=name, **counts) for name, counts in ranked],
        drawn=sum(1 for r in records if r.get("footprint")),
    )


# ---------------------------------------------------------------------------------------------------------------
# Command wrapper: candidates from the cached OSM extract, district boundaries and the detailed scene footprints.


def _height(tags):
    height = length_m(tags.get("height"))
    if height is not None:
        return height
    try:
        return float(tags.get("building:levels")) * 3.2
    except (TypeError, ValueError):
        return None


def scene_footprints(tiles_dir):
    """Building footprints of the detailed scene (tile files), bridge deck outlines and the footprints that carry
    authored architecture (the landmark tier)."""
    from shapely.geometry import shape

    buildings, decks, landmarks = {}, {}, set()
    for path in sorted(Path(tiles_dir).glob("tile-*.json")):
        tile = json.loads(path.read_text())
        landmarks.update(a["target"] for a in tile.get("architecture", []) if a.get("target"))
        for feature in tile.get("buildings", []):
            if feature["id"] not in buildings:
                buildings[feature["id"]] = (
                    shape(feature["geometry"]).buffer(0),
                    feature.get("properties", {}),
                )
        for feature in tile.get("geography", []):
            if (
                feature.get("properties", {}).get("structure") == "deck-outline"
                and feature["id"] not in decks
            ):
                decks[feature["id"]] = shape(feature["geometry"]).buffer(0)
    return buildings, decks, landmarks


def osm_candidates(path, boundary, profile):
    """Buildings, bridges, towers and monuments with the tags the rules read. POI nodes and site areas lend
    their tags to the building they fall in (a hotel or mall is often a node inside an untagged footprint)."""
    import osmium
    from shapely import STRtree, from_wkb
    from shapely.geometry import Point

    lend = profile.get("lend_tags", [])
    factory = osmium.geom.WKBFactory()
    wanted = ("building", "man_made", "historic", "amenity", "tourism", "shop", "office")
    processor = (
        osmium.FileProcessor(str(path))
        .with_locations("flex_mem")
        .with_areas(osmium.filter.KeyFilter(*wanted))
        .with_filter(osmium.filter.EntityFilter(osmium.osm.NODE | osmium.osm.AREA))
        .with_filter(osmium.filter.KeyFilter(*wanted))
    )
    west, south, east, north = boundary.bounds
    buildings, points, sites, structures = [], [], [], []
    keep = {
        "building",
        "man_made",
        "historic",
        "amenity",
        "tourism",
        "shop",
        "office",
        "heritage",
        "wikidata",
        "name",
        "name:en",
        "height",
        "building:levels",
        "bridge:name",
        "memorial",
        "leisure",
        "artwork_type",
        "abandoned",
        "disused",
        "ruins",
        "abandoned:man_made",
        "disused:man_made",
    }
    for obj in processor:
        tags = {k: v for k, v in obj.tags if k in keep}
        if not tags:
            continue
        if obj.is_node():
            if not (west <= obj.location.lon <= east and south <= obj.location.lat <= north):
                continue
            geom = Point(obj.location.lon, obj.location.lat)
            key = f"node/{obj.id}"
        else:
            key = f"{'way' if obj.from_way() else 'relation'}/{obj.orig_id()}"
            try:
                geom = from_wkb(factory.create_multipolygon(obj)).buffer(0)
            except Exception:
                continue
            if geom.is_empty:
                continue
            c = geom.representative_point()
            if not (west <= c.x <= east and south <= c.y <= north):
                continue
        if not boundary.covers(geom.representative_point()):
            continue
        if (
            any(
                tags.get(k) not in (None, "no")
                for k in ("abandoned", "disused", "ruins", "abandoned:man_made", "disused:man_made")
            )
            or tags.get("building") == "ruins"
        ):
            continue  # an abandoned or ruined object is not lit
        if tags.get("man_made") == "bridge" and not obj.is_node():
            structures.append(("bridge", key, geom, tags))
        elif tags.get("man_made") in {"tower", "communications_tower"} and tags.get("name"):
            structures.append(("tower", key, geom, tags))
        elif (
            tags.get("historic") in {"monument", "memorial", "wayside_cross"}
            and tags.get("memorial") not in {"plaque", "stolperstein", "blue_plaque", "stone"}
        ) or (tags.get("tourism") == "artwork" and tags.get("artwork_type") in {"statue", "sculpture"}):
            # Sculptures and crosses are candidates for reviewed entries; the monument rule reads historic only.
            if not tags.get("building"):
                structures.append(("monument", key, geom, tags))
        if tags.get("building") and tags["building"] != "no" and not obj.is_node():
            buildings.append((key, geom, tags))
        elif obj.is_node() and any(tags.get(k) for k in lend):
            points.append((geom, tags))
        elif not obj.is_node() and not tags.get("building") and any(tags.get(k) for k in lend):
            sites.append((geom, tags))
    index = STRtree([g for _, g, _ in buildings])
    for geom, tags in points + sites:
        for i in index.query(geom, predicate="intersects" if geom.geom_type != "Point" else "within"):
            target = buildings[i][2]
            if (
                geom.geom_type != "Point"
                and buildings[i][1].intersection(geom).area < 0.5 * buildings[i][1].area
            ):
                continue
            for k in lend:
                if tags.get(k) and not target.get(k):
                    target[k] = tags[k]
            if not target.get("name") and tags.get("name") and geom.geom_type == "Point":
                target["name"] = tags["name"]
            break
    return buildings, structures


def _local_area(geom):
    lat = geom.representative_point().y
    return geom.area * (METRES_PER_DEGREE_LON_EQUATOR * math.cos(math.radians(lat))) * 110540


def candidates(osm_buildings, structures, footprints, decks, districts, landmarks=()):
    """Join OSM candidates to scene footprints and districts. Yields stage input objects."""
    from shapely import STRtree

    ids = list(footprints)
    shapes = [footprints[i][0] for i in ids]
    index = STRtree(shapes) if shapes else None
    deck_ids = list(decks)
    STRtree([decks[i] for i in deck_ids]) if deck_ids else None
    district_index = STRtree([g for _, g in districts])
    landmarks = set(landmarks)

    def district(geom):
        p = geom.representative_point()
        for i in district_index.query(p, predicate="within"):
            return districts[i][0]
        return None

    def footprint(key, geom):
        osm_type, osm_id = key.split("/")
        direct = f"building-osm-{osm_type}-{osm_id}"
        if direct in footprints:
            return direct
        if index is None:
            return None
        best, overlap = None, 0.0
        for i in index.query(geom, predicate="intersects"):
            share = shapes[i].intersection(geom).area / max(geom.area, 1e-12)
            if share > overlap:
                best, overlap = ids[i], share
        return best if overlap >= 0.5 else None

    for key, geom, tags in osm_buildings:
        fp = footprint(key, geom)
        height = (footprints[fp][1].get("height_m") if fp else None) or _height(tags)
        p = geom.representative_point()
        yield dict(
            id=f"osm-{key.replace('/', '-')}",
            osm=key,
            kind="building",
            tags=tags,
            footprint=fp,
            landmark=fp in landmarks,
            height_m=round(height, 1) if height else None,
            area_m2=round(_local_area(geom)),
            district=district(geom),
            point=[round(p.x, 7), round(p.y, 7)],
            name=tags.get("name:en") or tags.get("name"),
        )
    for kind, key, geom, tags in structures:
        p = geom.representative_point()
        fp = None
        if kind == "bridge":
            osm_type, osm_id = key.split("/")
            fp = f"osm-{osm_type}-{osm_id}-bridge-0"
            fp = fp if fp in decks else None
        yield dict(
            id=f"osm-{key.replace('/', '-')}",
            osm=key,
            kind=kind,
            tags=tags,
            footprint=fp,
            height_m=_height(tags),
            area_m2=round(_local_area(geom)) if geom.geom_type != "Point" else 0,
            district=district(geom),
            point=[round(p.x, 7), round(p.y, 7)],
            name=tags.get("name:en") or tags.get("name") or tags.get("bridge:name"),
        )


def build_inventory(args):
    from shapely.geometry import shape
    from shapely.ops import unary_union

    from .context import BuildContext, area, write_json
    from .survey import pbf_timestamp

    config = area(args.city)
    context = BuildContext(config, args.cache, args.offline)
    sources = json.loads(context.reference(config["inventory"]).read_text())["sources"]
    paths = {key: context.fetch(sources[key]["key"], sources[key]["url"]) for key in ("osm", "districts")}
    districts = [
        ((f["properties"].get("name") or f["properties"]["SENIUNIJA"]), shape(f["geometry"]).buffer(0))
        for f in json.loads(paths["districts"].read_text())["features"]
    ]
    boundary = unary_union([g for _, g in districts])
    clip = None
    if getattr(args, "area", None):
        # A second configured area: the city's sources and profile, cut to the area's bounds.
        from shapely.geometry import box

        if not args.out:
            raise SystemExit("--area needs --out: the city catalog is not overwritten by an area run.")
        clip = area(args.area)
        boundary = boundary.intersection(box(*clip["bbox"]))
        districts = [
            (name, geom.intersection(boundary)) for name, geom in districts if geom.intersects(boundary)
        ]
    profile = json.loads(context.reference(config["night_lighting_profile_file"]).read_text())
    footprints, decks, landmarks = scene_footprints(args.scene) if args.scene else ({}, {}, set())
    osm_buildings, structures = osm_candidates(paths["osm"], boundary, profile)
    objects = list(candidates(osm_buildings, structures, footprints, decks, districts, landmarks))
    result = inventory(objects, profile)
    old_town = profile.get("old_town_district")
    summary = result["summary"]
    if old_town:
        summary["old_town"] = dict(district=old_town, **summary["districts"].get(old_town, {}))
    out = dict(
        version=1,
        city=config["title"],
        crs="EPSG:4326",
        **({"area": dict(id=clip["id"], title=clip["title"], bbox=clip["bbox"])} if clip else {}),
        osm_snapshot=pbf_timestamp(paths["osm"]),
        reviewed_date=profile.get("reviewed_date"),
        profile=config["night_lighting_profile_file"],
        scene=str(args.scene) if args.scene else None,
        sources=[{**sources[key], **context.records[sources[key]["key"]]} for key in paths],
        derived=profile.get("derived"),
        gaps=profile.get("gaps", []),
        summary=summary,
        unmatched_reviews=result["unmatched_reviews"],
        records=sorted(result["records"], key=lambda r: (r.get("district") or "", r["id"])),
    )
    output = Path(args.out) if args.out else context.reference(config["night_lighting_file"])
    write_json(output, out)
    print(
        f"{summary['total']} lit objects ({summary['by_status']}), {summary['drawn']} on scene footprints, in {output}"
    )
