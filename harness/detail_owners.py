# SPDX-License-Identifier: GPL-3.0-or-later
"""One owner scene for every detailed building of a city atlas (docs/MUNICIPAL.md, detail seams).

District scenes are built from overlapping bounding boxes, so a building near a border is emitted by several
scenes: under the same id (the same OSM outline fetched by two districts) or under different ids (a cadastral
GRPK footprint in one scene, the OSM outline of the same house in its neighbour). The atlas build resolves this
once, at build time, before it stores the district scenes:

1. Same id. The owner is the holder scene whose bbox covers the footprint centroid, first in the configured
   `details` order; if no holder's bbox covers it, the first holder. The centroid is the point the tiled export
   and the massing level use for the building's leaf (scene_tiles natural_cell), so leaf and scene come from one
   point. Holders that reference the building (landmark recipe target, monument support, roof access, landmark
   host, roof plan) are preferred, so a recipe is never separated from its target.
2. Reviewed shells. A scene's `atlas_join.existing_building_shells` names its OSM outlines that duplicate
   buildings (hosts) of an earlier scene. When every host exists in the atlas, the shell is not emitted.
3. Twins. Buildings of different owner scenes that overlap by half of the smaller footprint or more (the
   massing `seams` criterion) form a group. The winning scene is the one with referenced members (above), else
   the group's scenes in `details` order, first whose bbox covers the centroid of the group's union, else the
   first of them. The other scenes' members are not emitted. A referenced member of a losing scene is never
   dropped: the pair stays and the gate reports it.

`seam_counts` is the gate: ids emitted by more than one scene and cross-scene overlapping pairs.
"""

import math
from collections import defaultdict

from shapely import STRtree, union_all
from shapely.geometry import box, shape
from .geo import METRES_PER_DEGREE_LON_EQUATOR as METRES_LON_EQUATOR

OVERLAP = 0.5  # share of the smaller footprint, as the massing seams stage counts a pair
METRES_LAT = 110_540  # local metric approximation for areas only; the decision uses lon/lat points and boxes


def references(scene):
    """Building ids a scene ties other content to: these copies must stay with their scene."""
    out = set()
    for spec in scene.get("architecture", []) or []:
        out.add(spec.get("target"))
        out.add((spec.get("monument") or {}).get("support"))
    for feature in (scene.get("geography") or {}).get("features", []):
        props = feature.get("properties") or {}
        out.add((props.get("roof_access") or {}).get("target"))
        out.add(props.get("architecture_target"))
    landmarks = scene.get("landmarks")
    for landmark in landmarks if isinstance(landmarks, list) else []:
        out.add((landmark.get("host_building") or {}).get("id"))
    for feature in (scene.get("buildings") or {}).get("features", []):
        if (feature.get("properties") or {}).get("roof_plan"):
            out.add(feature["id"])
    out.discard(None)
    return out


def summary(key, scene, bbox, fabric_configured=None):
    """The part of a district scene the owner rule reads. fabric_configured: this scene's area entry in its city
    fabric file ({"default": ..., "zones": [...]}), or None when the scene has none and uses the code's fallback
    context. True stands for an entry whose default is unknown."""
    return dict(
        id=key,
        bbox=list(bbox),
        buildings=[(f["id"], f["geometry"]) for f in scene["buildings"]["features"]],
        properties={f["id"]: f["properties"] for f in scene["buildings"]["features"]},
        pinned=references(scene),
        fabric_configured=fabric_configured,
        shells=dict(((scene.get("atlas_join") or {}).get("existing_building_shells") or {})),
    )


class _Metric:
    def __init__(self, lat0):
        self.sx = METRES_LON_EQUATOR * math.cos(math.radians(lat0))

    def __call__(self, geometry):
        from shapely import transform

        return transform(geometry, lambda xy: xy * [self.sx, METRES_LAT]).buffer(0)


def _first_covering(point, candidates, boxes):
    return next((k for k in candidates if boxes[k].covers(point)), candidates[0])


def resolve(scenes):
    """scenes: summaries in configured order. Returns {scene id: {building id: reason}} of buildings not to emit,
    and a list of rows (one per removed copy) for provenance."""
    order = [s["id"] for s in scenes]
    rank = {k: i for i, k in enumerate(order)}
    boxes = {s["id"]: box(*s["bbox"]) for s in scenes}
    holders, geometry = defaultdict(list), {}
    for s in scenes:
        for fid, geo in s["buildings"]:
            holders[fid].append(s["id"])
            geometry.setdefault(fid, shape(geo))
    pinned_in = {s["id"]: s["pinned"] for s in scenes}
    removed = defaultdict(dict)
    rows = []

    def drop(scene, fid, reason, owner_scene, owner_id):
        removed[scene][fid] = reason
        rows.append(dict(scene=scene, id=fid, reason=reason, owner_scene=owner_scene, owner_id=owner_id))

    # 1. same id
    owner = {}
    for fid, scenes_of in holders.items():
        preferred = [k for k in scenes_of if fid in pinned_in[k]] or scenes_of
        owner[fid] = _first_covering(geometry[fid].centroid, preferred, boxes)
        for k in scenes_of:
            if k != owner[fid]:
                drop(k, fid, "same id, centroid owner", owner[fid], fid)
    pinned = {fid for fid, k in owner.items() if fid in pinned_in[k]}

    # 2. reviewed shells
    alive = set(owner)
    for s in scenes:
        for fid, hosts in s["shells"].items():
            if fid in alive and hosts and all(h in owner for h in hosts) and fid not in pinned:
                alive.discard(fid)
                for k in holders[fid]:
                    if fid not in removed[k]:
                        drop(k, fid, "reviewed shell of " + ", ".join(hosts), owner[hosts[0]], hosts[0])

    # 3. twins across owner scenes
    lat0 = sum(b[1] + b[3] for b in (s["bbox"] for s in scenes)) / (2 * max(1, len(scenes)))
    metric = _Metric(lat0)
    ids = sorted(alive, key=lambda f: (rank[owner[f]], f))
    polygons = [metric(geometry[f]) for f in ids]
    tree = STRtree(polygons)
    parent = list(range(len(ids)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i, poly in enumerate(polygons):
        for j in tree.query(poly, predicate="intersects"):
            j = int(j)
            if j <= i or owner[ids[i]] == owner[ids[j]]:
                continue
            if poly.intersection(polygons[j]).area >= OVERLAP * min(poly.area, polygons[j].area):
                parent[find(j)] = find(i)
    groups = defaultdict(list)
    for i in range(len(ids)):
        groups[find(i)].append(i)
    for members in groups.values():
        group_scenes = sorted({owner[ids[i]] for i in members}, key=rank.get)
        if len(group_scenes) < 2:
            continue
        with_refs = sorted({owner[ids[i]] for i in members if ids[i] in pinned}, key=rank.get)
        centroid = union_all([geometry[ids[i]] for i in members]).centroid
        winner = (
            with_refs[0]
            if len(with_refs) == 1
            else _first_covering(centroid, with_refs or group_scenes, boxes)
        )
        kept = [ids[i] for i in members if owner[ids[i]] == winner]
        for i in members:
            fid = ids[i]
            if owner[fid] == winner or fid in pinned:
                continue
            twin = max(kept, key=lambda k: metric(geometry[k]).intersection(polygons[i]).area)
            for k in holders[fid]:
                if fid not in removed[k]:
                    drop(k, fid, "twin under another id, group owner", winner, twin)
    return {k: dict(v) for k, v in removed.items() if v}, rows


def apply(scene, removed, updates=None, restored=None):
    """Drop the buildings this scene does not own, and the recipes on them (the owner scene holds the same id with
    its recipe: references are preferred owners); replace merged buildings (updates: id -> feature) and append
    restored remainders (restored: id -> feature, which replaces a removed copy). Returns the scene unchanged when
    there is nothing to do."""
    updates, restored = updates or {}, restored or {}
    if not removed and not updates and not restored:
        return scene
    scene = dict(scene)
    features = []
    for f in scene["buildings"]["features"]:
        if f["id"] in restored:
            features.append(restored[f["id"]])
        elif f["id"] not in removed:
            features.append(updates.get(f["id"], f))
    scene["buildings"] = dict(scene["buildings"], features=features)
    removed = {k for k in removed if k not in restored}
    if scene.get("architecture"):
        scene["architecture"] = [s for s in scene["architecture"] if s.get("target") not in removed]
    return scene


def seam_counts(scenes, allowed=()):
    """Gate: ids emitted by more than one scene, and pairs of buildings of different scenes overlapping by half of
    the smaller footprint. allowed: [{"a": id, "b": id, "reason": ...}] pairs (or {"id": ...} ids) left as found."""
    allowed_ids = {a["id"] for a in allowed if "id" in a}
    allowed_pairs = {tuple(sorted((a["a"], a["b"]))) for a in allowed if "a" in a}
    where = defaultdict(list)
    records = []
    for s in scenes:
        for fid, geo in s["buildings"]:
            where[fid].append(s["id"])
            if len(where[fid]) == 1:
                records.append((fid, s["id"], shape(geo)))
    repeated = {fid: ks for fid, ks in where.items() if len(ks) > 1 and fid not in allowed_ids}
    lat0 = sum(b[1] + b[3] for b in (s["bbox"] for s in scenes)) / (2 * max(1, len(scenes)))
    metric = _Metric(lat0)
    polygons = [metric(r[2]) for r in records]
    tree = STRtree(polygons)
    pairs = []
    for i, poly in enumerate(polygons):
        for j in tree.query(poly, predicate="intersects"):
            j = int(j)
            a, b = records[i], records[j]
            if j <= i or a[1] == b[1]:
                continue
            if poly.intersection(polygons[j]).area >= OVERLAP * min(poly.area, polygons[j].area):
                key = tuple(sorted((a[0], b[0])))
                if key not in allowed_pairs:
                    pairs.append(dict(a=a[0], a_scene=a[1], b=b[0], b_scene=b[1]))
    return dict(
        ids_in_several_scenes=len(repeated),
        overlapping_pairs=len(pairs),
        examples=dict(ids=dict(sorted(repeated.items())[:10]), pairs=pairs[:10]),
    )


# ------------------------------------------------------------------------------------------------ best description
#
# Ownership decides which scene stores a building and under which id; it does not decide which look survives.
# Copies of one building (the same id in other scenes, or a twin under another id overlapping the kept building
# by IoU >= SAME_BUILDING) are compared per attribute group, by evidence rank, ties to the more specific scene
# (smaller bbox), then to the owner:
#
#   outline  geometry, footprint_source, footprint_area_m2      mapped outlines (OSM or GRPK) rank alike, so the
#            tie decides; a candidate whose centroid leaves the owner's leaf cell (placement kept), that leaves
#            part of the owner's outline uncovered, or that covers another stored building is not used
#   height   height_m/status/method/source, floors(_source)     Observed 3, Derived 2, Estimated 1, Synthetic 0
#   roof     roof_shape, roof_source, finish.roof_*             mapped (roof_source or roof finish) 3, else 0
#   facade   building_type, finish.wall_*, fabric.context       mapped wall finish 3; context from a zone or the
#            scene's own default 2, from a "mixed" default 1, the code's fallback 0
#
# A roof plan stays with its copy (that copy's scene owns the building). The fabric family comes unchanged from the
# facade copy (a rule, education or reviewed family); its roof form follows the chosen mapped roof shape.

SAME_BUILDING = 0.5
HEIGHT_RANK = {"Observed": 3, "Derived": 2, "Estimated": 1, "Synthetic": 0}
GROUP_FIELDS = {
    "outline": ("footprint_source", "footprint_area_m2"),
    "height": ("height_m", "height_status", "height_method", "height_source", "floors", "floors_source"),
    "roof": ("roof_shape", "roof_source"),
    "facade": ("building_type",),
}
ROOF_FINISH, WALL_FINISH = ("roof_color", "roof_material"), ("wall_color", "wall_material")


def _facade_rank(fabric, finish, entry):
    """Mapped wall finish 3 (observed); otherwise whether the context is a decision about this place: a zone of the
    scene's fabric entry or the scene's own default context other than "mixed" 2, a "mixed" default (the generic
    context) 1, no entry (the code's fallback) 0. Ties go to the more specific (smaller) scene."""
    if fabric is None:
        return -1
    if any(k in finish for k in WALL_FINISH):
        return 3
    if not entry:
        return 0
    if entry is True:
        return 2
    default = entry.get("default", "mixed")
    if fabric.get("context") != default and any(
        z.get("context") == fabric.get("context") for z in entry.get("zones", [])
    ):
        return 2
    return 1 if default == "mixed" else 2


def _ranks(props, fabric_configured):
    finish = props.get("finish") or {}
    fabric = props.get("fabric")
    return dict(
        outline=1,
        height=HEIGHT_RANK.get(props.get("height_status"), 0),
        roof=3 if props.get("roof_source") or any(k in finish for k in ROOF_FINISH) else 0,
        facade=_facade_rank(fabric, finish, fabric_configured),
    )


def _final(owner_scene, owner_id, removed):
    """Follow a removed owner copy to the copy that is finally kept."""
    seen = set()
    while (owner_scene, owner_id) in removed and (owner_scene, owner_id) not in seen:
        seen.add((owner_scene, owner_id))
        owner_scene, owner_id = removed[(owner_scene, owner_id)]
    return owner_scene, owner_id


def merge(scenes, rows, cell, facade_fit=None):
    """Best description per kept building. scenes: summaries; rows from resolve(); cell(lon, lat) -> leaf.
    Returns ({scene: {id: (properties, geometry)}} of kept buildings that change, [record per building with copies])."""
    from copy import deepcopy

    by_id = {s["id"]: s for s in scenes}
    area = {k: (s["bbox"][2] - s["bbox"][0]) * (s["bbox"][3] - s["bbox"][1]) for k, s in by_id.items()}
    geometry = {(s["id"], fid): geo for s in scenes for fid, geo in s["buildings"]}
    pointer = {(r["scene"], r["id"]): (r["owner_scene"], r["owner_id"]) for r in rows}
    lat0 = sum(s["bbox"][1] + s["bbox"][3] for s in scenes) / (2 * max(1, len(scenes)))
    metric = _Metric(lat0)
    kept_keys = [k for k in geometry if k not in pointer]
    kept_metric = [metric(shape(geometry[k])) for k in kept_keys]
    kept_tree = STRtree(kept_metric)

    def crowds(candidate, owner):
        """The outline would leave part of the owner's outline uncovered (5 %, at least 25 m2), or cover another
        stored building (10 % of the smaller footprint) more than the owner's own outline does: it is not used, so
        no ground is lost and no overlap is created inside a scene."""
        poly, own = metric(shape(geometry[candidate])), metric(shape(geometry[owner]))
        if own.difference(poly).area > max(25.0, 0.05 * own.area):
            return True  # it would leave ground of the owner's outline without a building
        for i in kept_tree.query(poly, predicate="intersects"):
            other = kept_metric[int(i)]
            if kept_keys[int(i)] == owner:
                continue
            limit = 0.1 * min(poly.area, other.area)
            if poly.intersection(other).area > max(limit, own.intersection(other).area + 1.0):
                return True
        return False

    copies = defaultdict(list)
    for r in rows:
        kept = _final(r["owner_scene"], r["owner_id"], pointer)
        if kept in pointer or kept not in geometry:
            continue
        if r["id"] != kept[1]:
            a, b = metric(shape(geometry[(r["scene"], r["id"])])), metric(shape(geometry[kept]))
            if a.intersection(b).area < SAME_BUILDING * a.union(b).area:
                continue  # one outline over several pieces: not the same building, nothing to compare
        copies[kept].append((r["scene"], r["id"]))
    changes, records = defaultdict(dict), []
    for (owner_scene, owner_id), others in sorted(copies.items()):
        candidates = [(owner_scene, owner_id)] + sorted(set(others))
        owner_props = by_id[owner_scene]["properties"][owner_id]
        owner_geo = shape(geometry[(owner_scene, owner_id)])
        owner_cell = cell(*owner_geo.centroid.coords[0])
        rank = {
            c: _ranks(by_id[c[0]]["properties"][c[1]], by_id[c[0]]["fabric_configured"]) for c in candidates
        }
        order = {c: i for i, c in enumerate(candidates)}
        chosen = {}
        for group in ("outline", "height", "roof", "facade"):
            pool = candidates
            if group == "outline":
                pool = [
                    c
                    for c in candidates
                    if c == candidates[0]
                    or (
                        cell(*shape(geometry[c]).centroid.coords[0]) == owner_cell
                        and not crowds(c, candidates[0])
                    )
                ]
            if group == "facade" and facade_fit is not None:
                chosen[group], fit, use = _facade_choice(candidates, by_id, rank, area, order, facade_fit)
                continue
            chosen[group] = max(pool, key=lambda c: (rank[c][group], -area[c[0]], -order[c]))
        record = dict(
            id=owner_id,
            scene=owner_scene,
            copies=[dict(scene=s, id=i) for s, i in candidates[1:]],
            groups={g: dict(scene=c[0], id=c[1], rank=rank[c][g]) for g, c in chosen.items()},
        )
        if facade_fit is not None:
            record["groups"]["facade"].update(fits=fit, use=use)
        records.append(record)
        if all(c == candidates[0] for c in chosen.values()):
            continue
        merged = deepcopy(owner_props)
        for group, fields in GROUP_FIELDS.items():
            source = by_id[chosen[group][0]]["properties"][chosen[group][1]]
            for field in fields:
                if field in source:
                    merged[field] = deepcopy(source[field])
                else:
                    merged.pop(field, None)
        finish = {}
        for group, keys in (("roof", ROOF_FINISH), ("facade", WALL_FINISH)):
            source = by_id[chosen[group][0]]["properties"][chosen[group][1]].get("finish") or {}
            finish.update({k: source[k] for k in keys if k in source})
        rest = {
            k: v for k, v in (owner_props.get("finish") or {}).items() if k not in ROOF_FINISH + WALL_FINISH
        }
        finish.update(rest)
        if finish:
            merged["finish"] = finish
        else:
            merged.pop("finish", None)
        new_geometry = geometry[chosen["outline"]]
        if owner_props.get("fabric") is not None:
            # The facade family (rule, education or reviewed) comes from the facade copy as it is; only the roof
            # form follows a mapped roof of the roof copy, as fabric_decision would put it.
            facade = (
                by_id[chosen["facade"][0]]["properties"][chosen["facade"][1]].get("fabric")
                or owner_props["fabric"]
            )
            merged["fabric"] = (
                dict(facade, roof=merged["roof_shape"]) if merged.get("roof_shape") else dict(facade)
            )
        if merged == owner_props and new_geometry == geometry[(owner_scene, owner_id)]:
            continue  # the chosen copies say the same thing: the owner's feature stays byte-identical
        changes[owner_scene][owner_id] = (merged, new_geometry)
    return {k: dict(v) for k, v in changes.items()}, records


def restore(scenes, removed, decisions, kept_geometries, opening_m=2.0, min_area_m2=50.0):
    """Reviewed restorations (city configuration `detail_seams.restore_uncovered`): a removed copy that was the only
    building on part of its outline comes back as that part only, so nothing is drawn twice. kept_geometries: the
    stored outlines after removal and merge (lon/lat shapely). Returns ({scene: {id: feature}}, [records])."""
    from shapely.geometry import mapping
    from shapely.ops import transform as reproject

    by_id = {s["id"]: s for s in scenes}
    lat0 = sum(s["bbox"][1] + s["bbox"][3] for s in scenes) / (2 * max(1, len(scenes)))
    metric = _Metric(lat0)
    back = lambda x, y, z=None: (x / metric.sx, y / METRES_LAT)
    tree = STRtree(kept_geometries) if kept_geometries else None
    out, records = defaultdict(dict), []
    for decision in decisions:
        fid = decision["id"]
        holders = [
            k for k, reasons in removed.items() if fid in reasons and not reasons[fid].startswith("same id")
        ]
        if not holders:
            raise ValueError(f"detail_seams.restore_uncovered: {fid} is not a removed twin or shell")
        scene = holders[0]
        geo = shape(dict(by_id[scene]["buildings"])[fid]).buffer(0)
        hits = (
            [kept_geometries[int(i)] for i in tree.query(geo, predicate="intersects")]
            if tree is not None
            else []
        )
        rest = metric(geo.difference(union_all(hits)) if hits else geo)
        opened = rest.buffer(-opening_m).buffer(opening_m).intersection(rest)
        parts = [
            p
            for p in getattr(opened, "geoms", [opened])
            if p.geom_type == "Polygon" and p.area >= min_area_m2
        ]
        if not parts:
            raise ValueError(f"detail_seams.restore_uncovered: nothing of {fid} is left uncovered")
        part = union_all(parts)
        lonlat = reproject(back, part)
        props = dict(by_id[scene]["properties"][fid])
        props.update(
            footprint_area_m2=round(part.area, 1),
            footprint_method=(
                "Derived: the mapped outline minus the buildings stored in its place "
                f"(detail seams, opened by {opening_m:g} m)"
            ),
        )
        out[scene][fid] = dict(type="Feature", id=fid, geometry=mapping(lonlat), properties=props)
        records.append(
            dict(
                id=fid,
                scene=scene,
                restored_m2=round(part.area),
                outline_m2=round(metric(geo).area),
                reason=decision.get("reason"),
            )
        )
    return {k: dict(v) for k, v in out.items()}, records


def building_use(candidates, by_id):
    """The building's own use class (activity.use from the register or the mapped building type), or None. A
    registered purpose wins over a mapped type; the owner copy is read first."""
    known = []
    for c in candidates:
        activity = by_id[c[0]]["properties"][c[1]].get("activity") or {}
        use = activity.get("use")
        if use and use != "unknown":
            known.append((0 if "registered" in (activity.get("useEvidence") or "") else 1, use))
    return min(known)[1] if known else None


def fits(fabric, props, use, rules):
    """Does a copy's facade describe this building? A context in rules["size_fit"]["contexts"] or the office family
    applies only from rules["size_fit"]["min_height_m"]; with a known use the family (and the context) must also be
    one the use allows (rules["use_families"], rules["use_excluded_contexts"])."""
    family, context = fabric.get("family"), fabric.get("context")
    if family in rules.get("always_fit", ()):
        return True
    size = rules.get("size_fit", {})
    if (family == "office" or context in size.get("contexts", ())) and (
        props.get("height_m") or 0
    ) < size.get("min_height_m", 0):
        return False
    if use is not None:
        allowed = rules.get("use_families", {}).get(use)
        if allowed is not None and family not in allowed:
            return False
        return context not in rules.get("use_excluded_contexts", {}).get(use, ())
    return True


def _facade_choice(candidates, by_id, rank, area, order, rules):
    """What a building is beats where it stands: a mapped wall finish first; then only the copies whose facade fits
    the building (its size, and its own use when known: a zone cannot give an apartment house an office facade or a
    small house a flat zone roof); among them the context rank, then the more specific scene. When no copy fits,
    the more specific scene's description is kept."""
    use = building_use(candidates, by_id)
    fit = {
        c: by_id[c[0]]["properties"][c[1]].get("fabric") is not None
        and fits(by_id[c[0]]["properties"][c[1]]["fabric"], by_id[c[0]]["properties"][c[1]], use, rules)
        for c in candidates
    }
    observed = {c: rank[c]["facade"] == 3 for c in candidates}
    if any(observed.values()):
        best = max(candidates, key=lambda c: (observed[c], rank[c]["facade"], -area[c[0]], -order[c]))
    elif any(fit.values()):
        best = max(candidates, key=lambda c: (fit[c], rank[c]["facade"], -area[c[0]], -order[c]))
    else:
        pool = [c for c in candidates if rank[c]["facade"] >= 0] or candidates
        best = max(pool, key=lambda c: (-area[c[0]], -order[c]))
    return best, fit[best], use


def kept_outlines(scenes, removed, changes):
    """Stored outlines (lon/lat shapely) after removal and merge."""
    out = []
    for s in scenes:
        gone, changed = removed.get(s["id"], {}), changes.get(s["id"], {})
        out.extend(
            shape(changed[fid][1] if fid in changed else geo)
            for fid, geo in s["buildings"]
            if fid not in gone
        )
    return out


def uncovered(scenes, removed, kept):
    """Ground of removed twins and shells (not same-id copies) that no stored building covers, in m2, and the
    cases of at least 100 m2 and a quarter of their outline."""
    lat0 = sum(s["bbox"][1] + s["bbox"][3] for s in scenes) / (2 * max(1, len(scenes)))
    metric = _Metric(lat0)
    tree = STRtree(kept) if kept else None
    total, cases, seen = 0.0, [], set()
    for s in scenes:
        gone = removed.get(s["id"], {})
        for fid, geo in s["buildings"]:
            if fid not in gone or gone[fid].startswith("same id") or fid in seen:
                continue
            seen.add(fid)
            g = shape(geo).buffer(0)
            hits = [kept[int(i)] for i in tree.query(g, predicate="intersects")] if tree is not None else []
            rest = metric(g.difference(union_all(hits)) if hits else g).area
            total += rest
            if rest >= 100 and rest >= 0.25 * metric(g).area:
                cases.append(dict(id=fid, scene=s["id"], uncovered_m2=round(rest)))
    return round(total), sorted(cases, key=lambda c: -c["uncovered_m2"])
