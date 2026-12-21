# SPDX-License-Identifier: GPL-3.0-or-later
"""Inventory every mapped bridge, viaduct and tunnel in a municipality (`./city municipal structures <city>`).

Reads the city's OSM extract and municipal district polygons from the source cache. A structure is a group of
mapped ways that carry one crossing: road, rail, tram, cycle or foot ways tagged `bridge=*` or `tunnel=*`, joined
when they share a node, lie inside the same `man_made=bridge` outline or share a `bridge:name` / `tunnel:name`.
Waterway culverts and building passages are counted but not listed as structures (they are not crossings a
player sees as a bridge or a tunnel). Everything written is derived from the mapped data; nothing is estimated
here. The game scene's coverage of each structure is measured separately by
`game/scripts/check-structures.mjs`, which reads this table.
"""

import hashlib
import json
import math
from collections import Counter, defaultdict
from pathlib import Path

import osmium
from shapely import STRtree
from shapely.geometry import LineString, Polygon, shape
from shapely.ops import linemerge, unary_union

from .context import ROOT, BuildContext, area, write_json
from .survey import pbf_timestamp
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

ROADS = {
    "motorway",
    "trunk",
    "primary",
    "secondary",
    "tertiary",
    "unclassified",
    "residential",
    "service",
    "living_street",
    "busway",
    "road",
    "motorway_link",
    "trunk_link",
    "primary_link",
    "secondary_link",
    "tertiary_link",
    "track",
}
PATHS = {"footway", "path", "cycleway", "steps", "pedestrian", "bridleway", "corridor"}
RAILS = {"rail", "light_rail", "tram", "narrow_gauge", "subway", "monorail", "funicular"}
WATERWAYS = {"river", "stream", "canal", "ditch", "drain", "brook"}
INACTIVE = {"proposed", "construction", "abandoned", "dismantled", "razed", "disused"}
DEFAULT_OUT = ROOT / "docs" / "evidence" / "bridges-tunnels" / "structures.json"


def metres(lat):
    return metres_per_degree_lon(lat), METRES_PER_DEGREE_LAT


def mode(tags):
    highway, railway = tags.get("highway"), tags.get("railway")
    if railway in RAILS:
        return "tram" if railway == "tram" else "rail"
    if highway in ROADS:
        return "road"
    if highway == "cycleway":
        return "cycle"
    if highway in PATHS:
        return "foot"
    return None


def structure_kind(tags):
    """'bridge', 'tunnel', or a counted exclusion ('building-passage', 'culvert', 'covered'), or None."""
    bridge, tunnel = tags.get("bridge"), tags.get("tunnel")
    if tunnel not in (None, "no"):
        if tunnel == "building_passage":
            return "building-passage"
        if tunnel == "culvert" or tags.get("waterway"):
            return "culvert"
        return "tunnel"
    if bridge not in (None, "no") and bridge not in INACTIVE:
        return "bridge"
    if tags.get("covered") == "yes":
        return "covered"
    return None


class Scanner(osmium.SimpleHandler):
    def __init__(self, bounds):
        super().__init__()
        self.west, self.south, self.east, self.north = bounds
        self.members, self.outlines, self.context, self.excluded = [], [], [], Counter()
        self.refs = {}

    def inside(self, coords):
        xs, ys = zip(*coords)
        return not (
            min(xs) > self.east or max(xs) < self.west or min(ys) > self.north or max(ys) < self.south
        )

    def way(self, obj):
        tags = obj.tags
        if not (
            tags.get("highway")
            or tags.get("railway")
            or tags.get("waterway")
            or tags.get("man_made") == "bridge"
        ):
            return
        try:
            coords = [(n.lon, n.lat) for n in obj.nodes]
        except osmium.InvalidLocationError:
            return
        if len(coords) < 2 or not self.inside(coords):
            return
        tags = dict(tags)
        refs = [n.ref for n in obj.nodes]
        if tags.get("man_made") == "bridge":
            if len(coords) >= 4 and coords[0] == coords[-1]:
                self.outlines.append((obj.id, Polygon(coords).buffer(0), tags))
            return
        if tags.get("highway") in INACTIVE or tags.get("railway") in INACTIVE:
            return
        kind = structure_kind(tags)
        travel = mode(tags)
        if kind in {"bridge", "tunnel"} and travel:
            self.members.append(
                dict(id=obj.id, kind=kind, mode=travel, tags=tags, refs=refs, line=LineString(coords))
            )
        elif kind:
            self.excluded[kind] += 1
        # Ways a structure may cross (or, for a tunnel, pass under).
        if travel or tags.get("waterway") in WATERWAYS:
            self.context.append((obj.id, LineString(coords), tags))
            self.refs[obj.id] = refs


def group(members, outlines):
    parent = list(range(len(members)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    def join(a, b):
        a, b = find(a), find(b)
        if a != b:
            parent[max(a, b)] = min(a, b)

    by_node = defaultdict(list)
    for i, m in enumerate(members):
        for ref in (m["refs"][0], m["refs"][-1], *m["refs"][1:-1]):
            by_node[ref].append(i)
    for indices in by_node.values():
        for i in indices[1:]:
            if members[i]["kind"] == members[indices[0]]["kind"]:
                join(indices[0], i)
    tree = STRtree([m["line"] for m in members])
    outline_of = {}
    for oid, polygon, _ in outlines:
        inside = [
            int(i)
            for i in tree.query(polygon, predicate="intersects")
            if members[int(i)]["kind"] == "bridge"
            and members[int(i)]["line"].intersection(polygon).length >= 0.5 * members[int(i)]["line"].length
        ]
        for i in inside:
            outline_of.setdefault(i, []).append(oid)
        for i in inside[1:]:
            join(inside[0], i)
    named = defaultdict(list)
    for i, m in enumerate(members):
        label = m["tags"].get(f"{m['kind']}:name")
        if label:
            named[(m["kind"], label)].append(i)
    for indices in named.values():
        for i in indices[1:]:
            a, b = members[indices[0]]["line"], members[i]["line"]
            if a.distance(b) < 0.002:  # about 130 m: one crossing, not two of the same name across the city
                join(indices[0], i)
    groups = defaultdict(list)
    for i in range(len(members)):
        groups[find(i)].append(i)
    return list(groups.values()), outline_of


def length_m(lines):
    lat = lines[0].centroid.y
    sx, sy = metres(lat)
    union = unary_union(lines)
    merged = linemerge(union) if union.geom_type == "MultiLineString" else union
    parts = getattr(merged, "geoms", [merged])
    return max(
        sum(math.dist((a[0] * sx, a[1] * sy), (b[0] * sx, b[1] * sy)) for a, b in zip(p.coords, p.coords[1:]))
        for p in parts
    )


def crossings(kind, members, context, context_tree, own_ids, refs_of):
    """What the structure crosses (bridge) or runs beneath (tunnel): ways at another layer it intersects."""
    found = Counter()
    nodes = {ref for m in members for ref in m["refs"]}
    layers = {m["tags"].get("layer", "1" if kind == "bridge" else "-1") for m in members}
    for m in members:
        for i in context_tree.query(m["line"], predicate="crosses"):
            oid, line, tags = context[int(i)]
            if oid in own_ids or nodes & set(refs_of.get(oid, ())):
                continue
            other = tags.get("layer", "0")
            if other in layers or structure_kind(tags) == kind:
                continue
            if tags.get("waterway") in WATERWAYS:
                label = tags.get("name") or f"unnamed {tags['waterway']}"
                found[("water", label)] += 1
            elif mode(tags) in {"rail", "tram"}:
                found[(mode(tags), tags.get("name") or tags.get("railway"))] += 1
            elif mode(tags) == "road":
                found[("road", tags.get("name") or tags.get("ref") or tags.get("highway"))] += 1
            elif mode(tags) in {"foot", "cycle"}:
                found[("path", tags.get("name") or tags.get("highway"))] += 1
    order = {"water": 0, "rail": 1, "tram": 2, "road": 3, "path": 4}
    return [
        f"{k}: {v}"
        for (k, v), _ in sorted(found.items(), key=lambda item: (order[item[0][0]], -item[1], item[0][1]))
    ]


def inventory(pbf, districts, bounds):
    scanner = Scanner(bounds)
    scanner.apply_file(str(pbf), locations=True, idx="flex_mem")
    regions = [
        ((f["properties"].get("name") or f["properties"]["SENIUNIJA"]), shape(f["geometry"]).buffer(0))
        for f in districts
    ]
    city = unary_union([g for _, g in regions])
    members = [m for m in scanner.members if city.intersects(m["line"])]
    outlines = [o for o in scanner.outlines if city.intersects(o[1])]
    groups, outline_of = group(members, outlines)
    context_tree = STRtree([line for _, line, _ in scanner.context])
    outline_tags = {oid: tags for oid, _, tags in outlines}
    rows = []
    for indices in groups:
        ms = [members[i] for i in indices]
        kind = ms[0]["kind"]
        ids = sorted(m["id"] for m in ms)
        lines = [m["line"] for m in ms]
        hull = unary_union(lines)
        own_outlines = sorted({o for i in indices for o in outline_of.get(i, [])})
        labels = Counter()
        for m in ms:
            for key in (f"{kind}:name", "bridge:name" if kind == "bridge" else "tunnel:name"):
                if m["tags"].get(key):
                    labels[m["tags"][key]] += 3
        for o in own_outlines:
            if outline_tags[o].get("name"):
                labels[outline_tags[o]["name"]] += 2
        for m in ms:
            if m["tags"].get("name"):
                labels[m["tags"]["name"]] += 1
        modes = sorted({m["mode"] for m in ms})
        lanes = [
            int(m["tags"]["lanes"])
            for m in ms
            if m["mode"] == "road" and str(m["tags"].get("lanes", "")).isdigit()
        ]
        road_ways = [m for m in ms if m["mode"] == "road"]
        center = hull.centroid
        rows.append(
            dict(
                id=f"{kind}-way-{ids[0]}",
                kind=kind,
                name=labels.most_common(1)[0][0] if labels else None,
                osm_type=sorted({m["tags"].get(kind) for m in ms}),
                modes=modes,
                classes=sorted({m["tags"].get("highway") or m["tags"].get("railway") for m in ms}),
                crosses=crossings(kind, ms, scanner.context, context_tree, set(ids), scanner.refs),
                length_m=round(length_m(lines), 1),
                road_ways=len(road_ways),
                lanes_max=max(lanes) if lanes else None,
                lanes_total=sum(lanes) if lanes else None,
                layers=sorted({m["tags"].get("layer") for m in ms if m["tags"].get("layer")}),
                levels=sorted({m["tags"].get("level") for m in ms if m["tags"].get("level")}),
                ways=ids,
                road_way_ids=sorted(m["id"] for m in road_ways),
                outlines=own_outlines,
                districts=sorted({name for name, polygon in regions if polygon.intersects(hull)}),
                center=[round(center.x, 7), round(center.y, 7)],
                bbox=[round(v, 7) for v in hull.bounds],
            )
        )
    rows.sort(key=lambda r: (r["kind"], -("road" in r["modes"]), -r["length_m"], r["id"]))
    return rows, scanner.excluded, len(outlines)


def build(args):
    config = area(args.city)
    context = BuildContext(config, args.cache, args.offline)
    source = json.loads(context.reference(config["inventory"]).read_text())["sources"]
    pbf = context.fetch(source["osm"]["key"], source["osm"]["url"])
    districts_path = context.fetch(source["districts"]["key"], source["districts"]["url"])
    districts = json.loads(districts_path.read_text())["features"]
    rows, excluded, outline_count = inventory(pbf, districts, config["bbox"])
    digest = hashlib.sha256(pbf.read_bytes()).hexdigest()
    counts = Counter(r["kind"] for r in rows)
    out = Path(args.out) if args.out else DEFAULT_OUT
    result = dict(
        city=config["id"],
        provenance=dict(
            command=f"./city municipal structures {args.city}" + (" --offline" if args.offline else ""),
            osm=dict(
                key=source["osm"]["key"],
                url=source["osm"]["url"],
                sha256=digest,
                snapshot=pbf_timestamp(pbf),
                terms=source["osm"]["terms"],
            ),
            districts=dict(
                key=source["districts"]["key"],
                url=source["districts"]["url"],
                terms=source["districts"]["terms"],
            ),
            crs="EPSG:4326; lengths in metres on a local equirectangular projection",
            status=(
                "observed: names, tags, layers, levels, lanes, way and outline IDs; derived: grouping, "
                "length, crossings and districts (geometric intersection of the mapped ways)"
            ),
            grouping=(
                "ways tagged bridge/tunnel with a road, rail, tram, cycle or foot class, joined by shared nodes, "
                "a shared man_made=bridge outline (half of the way inside) or the same bridge:name / "
                "tunnel:name within about 130 m"
            ),
            excluded={k: v for k, v in sorted(excluded.items())},
            missing=(
                "OSM has no deck heights, clearances, pier positions or structural types for most bridges; "
                "length is the longest merged chain of member ways, not the engineering span"
            ),
        ),
        counts=dict(structures=len(rows), **dict(sorted(counts.items())), outlines=outline_count),
        structures=rows,
    )
    write_json(out, result)
    write_tsv(out.with_suffix(".tsv"), rows)
    print(
        f"{out}: {len(rows)} structures ({', '.join(f'{v} {k}' for k, v in sorted(counts.items()))}); "
        f"excluded {dict(excluded)}"
    )


def write_tsv(path, rows):
    columns = [
        "id",
        "kind",
        "name",
        "modes",
        "classes",
        "crosses",
        "length_m",
        "lanes_max",
        "layers",
        "levels",
        "districts",
        "ways",
        "outlines",
    ]
    with path.open("w", encoding="utf-8") as stream:
        stream.write("\t".join(columns) + "\n")
        for r in rows:
            stream.write(
                "\t".join(
                    "; ".join(map(str, v)) if isinstance(v, list) else "" if v is None else str(v)
                    for v in (r[c] for c in columns)
                )
                + "\n"
            )
