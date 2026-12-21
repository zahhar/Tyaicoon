# SPDX-License-Identifier: GPL-3.0-or-later
"""The city massing level (M) as registered stages: `./city municipal massing <city>` (docs/MUNICIPAL.md, 12;
docs/MUNICIPAL.md).

Stages: `osm-scan` (buildings, street lines, woods and trees in one pass over the cached extract), `districts`,
`footprints` (city building table: detailed scenes' buildings where they exist, OSM outlines with register storeys
elsewhere), `classify` (family, roof, colours as the detail renderer), `blocks` (street cells), `importance`
(derived score), `massing` (M1, M2, landmark and canopy chunks with geometric errors). Rules live in
`configs/<city>-massing.json`; nothing here is the city-specific.
"""

from . import city_defaults as defaults
import json
import math
from collections import Counter, defaultdict
from pathlib import Path

from .stages import Pipeline

CITY = Pipeline("city", scope="city")
stage = CITY.stage


def rules(context):
    return json.loads(context.reference(context.config["massing_file"]).read_text())


def city_frame_of(config):
    from .scene_tiles import Frame

    w, s, e, n = config["bbox"]
    return Frame(config.get("origin") or [(w + e) / 2, (s + n) / 2], config.get("tile_size_m", 500))


def sources_of(context):
    inventory = json.loads(context.reference(context.config["inventory"]).read_text())
    return inventory["sources"]


# ------------------------------------------------------------------------------------------------ stages


@stage(
    "osm-scan",
    version=1,
    writes=("_osm", "_lines", "_woods", "_trees", "osm"),
    attributes={
        "outlines": ("Observed", "OpenStreetMap building, street, rail, water, wood and tree features")
    },
)
def osm_scan(context, s, args):
    from shapely.geometry import shape
    from shapely.ops import unary_union

    from .city_footprints import scan_osm

    sources = sources_of(context)
    osm_path = context.fetch(sources["osm"]["key"], sources["osm"]["url"])
    districts_path = context.fetch(sources["districts"]["key"], sources["districts"]["url"])
    boundary = unary_union(
        [shape(f["geometry"]).buffer(0) for f in json.loads(districts_path.read_text())["features"]]
    )
    config = rules(context)
    found = scan_osm(osm_path, boundary, city_frame_of(context.config), config["blocks"], config["canopy"])
    import osmium

    with osmium.io.Reader(str(osm_path)) as reader:
        snapshot = reader.header().get("osmosis_replication_timestamp")
    s["_osm"], s["_lines"], s["_woods"], s["_trees"] = (
        found["buildings"],
        found["lines"],
        found["woods"],
        found["trees"],
    )
    s["osm"] = dict(
        counts=found["counts"],
        newest_object=found["newest"],
        snapshot=snapshot,
        url=sources["osm"]["url"],
        terms=sources["osm"].get("terms"),
    )


@stage("districts", version=1, writes=("_districts",))
def districts(context, s, args):
    from shapely.geometry import shape
    from shapely.ops import transform

    sources = sources_of(context)
    path = context.fetch(sources["districts"]["key"], sources["districts"]["url"])
    frame = city_frame_of(context.config)
    project = lambda x, y, z=None: frame.project(x, y)
    out = []
    for feature in json.loads(path.read_text())["features"]:
        props = feature["properties"]
        name = next((props[k] for k in ("SENIUNIJA", "name", "NAME") if props.get(k)), None)
        out.append((name, transform(project, shape(feature["geometry"]).buffer(0))))
    s["_districts"] = sorted(out, key=lambda item: item[0])


@stage(
    "footprints",
    version=2,
    reads=("_osm", "_districts"),
    writes=("_buildings", "footprints"),
    attributes={
        "height_m": ("per building", "height_status and height_class on each record"),
        "storeys": ("Observed", "register points inside exactly one footprint, agreeing"),
    },
)
def footprints(context, s, args):
    from shapely import STRtree

    from .city_footprints import CLASS_OF_METHOD, detail_buildings, merge, osm_height, register_storeys
    from .landmark_generic import massing_proxy
    from .ordinary_defaults import load as load_defaults

    frame = city_frame_of(context.config)
    osm = s["_osm"]
    agreed, register_stats = {}, {}
    if source := context.config.get("storey_register", defaults.STOREY_REGISTER):
        register_path = context.fetch(source["key"], source["url"])
        agreed, register_stats = register_storeys(register_path, osm, frame)
    register_of = {id(record): agreed.get(index) for index, record in enumerate(osm)}
    atlas = Path(getattr(args, "atlas", None) or "")
    details, bboxes, targets, scene_files, duplicates = ([], [], set(), {}, {})
    if atlas.is_dir() and (atlas / "scene.json").is_file():
        details, bboxes, targets, scene_files, duplicates = detail_buildings(atlas, frame)
    kept = merge(osm, details, bboxes, frame)
    ordinary = load_defaults(context)
    out = []
    for record in kept:
        height, status, method, cls = osm_height(record, register_of[id(record)], ordinary)
        out.append(
            dict(
                id=record["id"],
                polygon=record["polygon"],
                height=height,
                status=status,
                method=method,
                height_class=CLASS_OF_METHOD[cls],
                kind=record["kind"],
                tags=record["tags"],
                detail=None,
                leaf=None,
                recipe=False,
                name=record["tags"].get("name"),
            )
        )
    specs, catalogs = generic_specs(context, {record["detail"] for record in details})
    proxies = 0
    for record in details:
        props = record["properties"]
        out.append(
            dict(
                id=record["id"],
                polygon=record["polygon"],
                height=props["height_m"],
                status=props["height_status"],
                method=props.get("height_method"),
                height_class="detail scene",
                kind=props.get("building_type") or "yes",
                tags={},
                props=props,
                detail=record["detail"],
                leaf=record["leaf"],
                recipe=record["id"] in targets,
                name=props.get("name"),
            )
        )
        if spec := specs.get((record["detail"], record["id"])):
            # A generic recipe's own proxy: body and vertical elements, not the footprint at its top height.
            out[-1]["proxy"] = massing_proxy(spec, record["polygon"], frame.project)
            proxies += bool(out[-1]["proxy"])
    out.sort(key=lambda r: r["id"])
    names = [name for name, _ in s["_districts"]]
    tree = STRtree([polygon for _, polygon in s["_districts"]])
    by_district = defaultdict(Counter)
    for record in out:
        hits = tree.query(record["polygon"].representative_point(), predicate="within")
        record["district"] = names[int(hits[0])] if len(hits) else None
        by_district[record["district"] or "outside"][record["height_class"]] += 1
    s["_buildings"] = out
    s["footprints"] = dict(
        buildings=len(out),
        from_osm=len(kept),
        from_details=len(details),
        detail_scenes=len(scene_files),
        detail_ids_in_several_scenes=dict(sorted(duplicates.items())[:50]),
        detail_ids_in_several_scenes_count=len(duplicates),
        atlas=str(atlas) if scene_files else None,
        detail_scene_sha256=scene_files,
        register=register_stats,
        recipe_proxies=proxies,
        recipe_proxy_catalogs=catalogs,
        height_classes=dict(Counter(r["height_class"] for r in out)),
        districts={name: dict(counts) for name, counts in sorted(by_district.items())},
    )


def generic_specs(context, areas):
    """Architecture entries drawn by a generic recipe, by (detail area, target), from each area's configuration."""
    import hashlib

    from .landmark_generic import GENERIC

    out, catalogs = {}, {}
    for area in sorted(areas):
        path = context.reference(f"{area}.json")
        if not path.is_file():
            continue
        config = json.loads(path.read_text())
        from .architecture import architecture_catalogs

        for source, entries in architecture_catalogs(config, context.reference):
            specs = [spec for spec in entries if spec.get("recipe") in GENERIC]
            for spec in specs:
                out[(area, spec["target"])] = spec
            if specs:
                label = area if source.name == config.get("architecture_file") else f"{area}/{source.name}"
                catalogs[label] = dict(
                    file=source.name, sha256=hashlib.sha256(source.read_bytes()).hexdigest()
                )
    return out, catalogs


@stage(
    "classify",
    version=3,
    reads=("_buildings",),
    writes=("_classes",),
    attributes={
        "family": ("Derived", "building_fabric.fabric_decision; detailed scenes keep their own"),
        "context": ("Synthetic", "city-wide context rules (massing file) outside the detailed scenes"),
        "roof_color": ("per building", "Observed when mapped, else the detail palette rule (Synthetic)"),
        "wall_color": (
            "per building",
            "Observed when mapped, Derived from a city variant palette, else the detail palette rule (Synthetic)",
        ),
    },
)
def classify(context, s, args):
    from .building_activity import mapped_use
    from .building_fabric import fabric_decision, load_fabric_profile
    from .building_form import classify_footprints
    from .buildings_osm import ROOF_SHAPES, mapped_finish
    from .city_classify import city_context, far_tone, rgb, roof_color, wall_color
    from .city_roofs import ROOF_CLASS
    from .osm_attributes import mapped_year

    config = rules(context)
    roof_tone, facade = config["roof_tone"], config["facade_tone"]["factor"]
    # The city's fabric rules (building_fabric_file in the city configuration) run here as in a district scene; their
    # zones do not, because the massing rules above give each building its context. Without a file: the built-in rules.
    named = {rule["context"] for rule in config["context"]["rules"]} | {config["context"]["default"]}
    profile = load_fabric_profile(context, named)
    forms = {}
    if profile.needs_forms:
        forms = classify_footprints(
            [(r["id"], r["polygon"], r["height"]) for r in s["_buildings"]], profile.thresholds
        )
    out = []
    for record in s["_buildings"]:
        form = forms.get(record["id"])
        if record["detail"]:
            props = record["props"]
            fabric = props.get("fabric") or fabric_decision(
                "mixed",
                dict(props, footprint_area_m2=props.get("footprint_area_m2", record["polygon"].area)),
                form,
                profile,
                record["id"],
            )
        else:
            tags = record["tags"]
            props = dict(
                building_type=record["kind"],
                height_m=record["height"],
                height_status=record.get("status"),
                footprint_area_m2=record["polygon"].area,
                finish=mapped_finish(tags),
                roof_shape=ROOF_SHAPES.get(tags.get("roof:shape")),
                year_built=mapped_year(tags),
                use=mapped_use(tags.get("building:use") or record["kind"]),
            )
            fabric = fabric_decision(
                city_context(record["kind"], record["height"], config["context"]),
                props,
                form,
                profile,
                record["id"],
            )
        family, roof = fabric["family"], fabric["roof"]
        roof_hex, finish, roof_status = roof_color(dict(props, fabric=fabric), family, roof, record["id"])
        # The fabric record is read for a variant's `wall_color` (Derived); a mapped colour (Observed) still wins.
        wall_hex, wall_status = wall_color(dict(props, fabric=fabric), family, record["id"])
        # A chosen colour is paint; the far mass shows the facade's average (city_classify.far_tone). A mapped or
        # variant colour inside the far bounds passes unchanged; only the family palette (Synthetic) skips the call.
        roof_hex = far_tone(roof_hex) if roof_status == "Observed" else roof_hex
        wall_hex = far_tone(wall_hex) if wall_status != "Synthetic" else wall_hex
        out.append(
            dict(
                family=family,
                roof=roof,
                roof_class=ROOF_CLASS.get(roof, 0),
                finish=finish,
                roof_rgb=rgb(roof_hex, roof_tone.get(finish, 1.0)),
                wall_rgb=rgb(wall_hex, facade),
                roof_status=roof_status,
                wall_status=wall_status,
                context=fabric["context"],
            )
        )
    s["_classes"] = out


@stage(
    "blocks",
    version=1,
    reads=("_lines", "_buildings"),
    writes=("_block_of", "blocks"),
    attributes={"block": ("Derived", "street cells: polygons of the street, rail and river network")},
)
def blocks(context, s, args):
    from shapely import STRtree, get_parts, polygonize, union_all

    config = rules(context)["blocks"]
    noded = union_all([line for _, line in s["_lines"]])
    cells = [c for c in get_parts(polygonize(get_parts(noded))) if c.area > 50]
    tree = STRtree(cells)
    block_of, fallback = [], config["fallback_cell_m"]
    for record in s["_buildings"]:
        point = record["polygon"].representative_point()
        hits = tree.query(point, predicate="within")
        if len(hits):
            block_of.append(f"c{int(hits[0])}")
        else:
            block_of.append(f"g{math.floor(point.x / fallback)}:{math.floor(point.y / fallback)}")
    s["_block_of"] = block_of
    s["blocks"] = dict(
        cells=len(cells),
        buildings_in_cells=sum(1 for b in block_of if b[0] == "c"),
        buildings_on_fallback_grid=sum(1 for b in block_of if b[0] == "g"),
    )


@stage(
    "importance",
    version=1,
    reads=("_buildings", "_classes", "_block_of"),
    writes=("_importance", "importance"),
    attributes={
        "importance": (
            "Derived",
            "height against the block, area, roof rarity, named kind, landmark "
            "recipe and inventory identity tier (massing file weights)",
        )
    },
)
def importance(context, s, args):
    from statistics import median

    weights = rules(context)["importance"]
    inventory = load_inventory(getattr(args, "atlas", None))
    buildings, classes, block_of = s["_buildings"], s["_classes"], s["_block_of"]
    members = defaultdict(list)
    for index, block in enumerate(block_of):
        members[block].append(index)
    block_median, block_roofs = {}, {}
    for block, indices in members.items():
        block_median[block] = median(buildings[i]["height"] for i in indices)
        block_roofs[block] = Counter(classes[i]["roof_class"] for i in indices)
    tiers = match_inventory(inventory, buildings, city_frame_of(context.config))
    named = set(weights["named_kinds"])
    ramp = lambda value, lo, span: max(0.0, min(1.0, (value - lo) / span))
    out, counts = [], Counter()
    for index, record in enumerate(buildings):
        block = block_of[index]
        tags = record["tags"]
        kinds = {
            record["kind"],
            tags.get("amenity"),
            tags.get("historic"),
            tags.get("man_made"),
            tags.get("tourism"),
        }
        rel = record["height"] / max(1.0, block_median[block]) if len(members[block]) >= 3 else 1.0
        share = block_roofs[block][classes[index]["roof_class"]] / len(members[block])
        parts = dict(
            relative_height=weights["relative_height"]["weight"]
            * ramp(rel, weights["relative_height"]["from"], weights["relative_height"]["span"]),
            absolute_height=ramp(
                record["height"], weights["absolute_height_m"]["from"], weights["absolute_height_m"]["span"]
            ),
            area=weights["area_m2"]["weight"]
            * ramp(record["polygon"].area, weights["area_m2"]["from"], weights["area_m2"]["span"]),
            roof_rarity=weights["roof_rarity"]["score"]
            if (
                share <= weights["roof_rarity"]["max_share"]
                and len(members[block]) >= 5
                and record["polygon"].area >= weights["roof_rarity"]["min_area_m2"]
            )
            else 0.0,
            named_kind=weights["named_kind_score"] if record["name"] and kinds & named else 0.0,
        )
        geometric = min(1.0, sum(parts.values()))
        tier = tiers.get(index)
        score = max(
            geometric,
            1.0 if record["recipe"] else 0.0,
            weights["identity_tier"].get(tier, 0.0) if tier else 0.0,
        )
        reason = (
            max(((v, k) for k, v in parts.items()), default=(0, ""))[1]
            if geometric >= score
            else ("landmark recipe" if record["recipe"] else f"identity tier {tier}")
        )
        landmark = score >= weights["landmark_threshold"]
        counts["landmarks" if landmark else "ordinary"] += 1
        out.append(dict(score=round(score, 3), reason=reason, tier=tier, landmark=landmark))
    s["_importance"] = out
    s["importance"] = dict(counts, identity_tier_matches=len(tiers), threshold=weights["landmark_threshold"])


@stage(
    "seams",
    version=1,
    reads=("_buildings",),
    writes=("seams",),
    attributes={
        "seams": ("Derived", "ownership and overlap checks between detailed scenes and the OSM fill")
    },
)
def seams(context, s, args):
    """Joins between detailed scenes and the fill (docs/MUNICIPAL.md): every detailed building has one owner
    leaf; no OSM outline is drawn over a detailed building; detailed buildings of different scenes do not overlap."""
    from shapely import STRtree

    buildings = s["_buildings"]
    detail = [r for r in buildings if r["detail"]]
    tree = STRtree([r["polygon"] for r in detail])
    overlap = lambda a, b: a.intersection(b).area / max(1e-6, min(a.area, b.area))
    osm_over_detail, detail_pairs, examples = 0, 0, []
    for record in buildings:
        candidates = tree.query(record["polygon"], predicate="intersects")
        for i in candidates:
            other = detail[int(i)]
            if other is record or overlap(record["polygon"], other["polygon"]) < 0.5:
                continue
            if record["detail"] is None:
                osm_over_detail += 1
                if len(examples) < 10:
                    examples.append(dict(osm=record["id"], detail=other["id"], scene=other["detail"]))
            elif record["detail"] != other["detail"] and record["id"] < other["id"]:
                detail_pairs += 1
    s["seams"] = dict(
        detailed_buildings=len(detail),
        without_owner_leaf=sum(1 for r in detail if not r["leaf"]),
        osm_outlines_over_a_detailed_building=osm_over_detail,
        detailed_buildings_overlapping_across_scenes=detail_pairs,
        examples=examples,
    )


@stage(
    "massing",
    version=2,
    reads=("_buildings", "_classes", "_block_of", "_importance", "_woods", "_trees"),
    writes=("_files", "massing"),
)
def massing(context, s, args):
    from .city_massing_encode import build_massing

    s["_files"], s["massing"] = build_massing(context, s, args, rules(context))


# ------------------------------------------------------------------------------------------------ inventory


def load_inventory(atlas):
    path = Path(atlas or "") / "inventory.json"
    return json.loads(path.read_text()) if path.is_file() else None


def match_inventory(inventory, buildings, frame):
    """Index of building -> identity tier, by OSM feature id, else by the candidate's point inside the footprint."""
    if not inventory:
        return {}
    from shapely import STRtree
    from shapely.geometry import Point

    by_osm = {}
    for index, record in enumerate(buildings):
        if record["id"].startswith("building-osm-"):
            by_osm[record["id"].removeprefix("building-osm-").replace("-", "/", 1)] = index
    tree = STRtree([r["polygon"] for r in buildings])
    out = {}
    rank = {"C": 3, "B": 2, "pending": 1, "A": 0}
    for candidate in inventory.get("candidates", []):
        tier = candidate.get("identity_tier")
        hit = next(
            (
                by_osm[f.split("/", 1)[1] if f.startswith("osm/") else f]
                for f in candidate.get("feature_ids", [])
                if (f.split("/", 1)[1] if f.startswith("osm/") else f) in by_osm
            ),
            None,
        )
        if hit is None and candidate.get("location"):
            hits = tree.query(Point(frame.project(*candidate["location"])), predicate="within")
            hit = int(hits[0]) if len(hits) else None
        if hit is not None and rank.get(tier, -1) > rank.get(out.get(hit), -1):
            out[hit] = tier
    return out


# ------------------------------------------------------------------------------------------------ command


def massing_command(args):
    from .context import ROOT, BuildContext, area, write_json
    from .stages import DEFAULT_CAP_BYTES, StageStore, default_root, write_manifest

    config = area(args.city)
    context = BuildContext(config, args.cache, args.offline)
    store = None if args.no_stage_cache else StageStore(args.stage_cache or default_root(context.cache))
    out = Path(args.out or ROOT / "generated" / f"{config['id']}-massing").resolve()
    state = {}
    rows = CITY.run(context, state, args, store=store, area=f"{config['id']}-city")
    out.mkdir(parents=True, exist_ok=True)
    files, index = state["_files"], state["massing"]
    if not getattr(args, "preview_today", False):
        # The today comparison layer is for the harness preview (massing_preview.html) only; the game never reads it.
        files = {name: data for name, data in files.items() if not name.startswith("preview-today-")}
        index = dict(
            index,
            preview_today=None,
            chunks=[{k: v for k, v in row.items() if k != "preview_today"} for row in index["chunks"]],
        )
    # Lamp ownership is in the current tile files, outside the building-stage cache.
    from .massing_lamps import with_lamps

    files, index = with_lamps(getattr(args, "bundle", None), files, index)
    for name, data in files.items():
        path = out / name
        if not path.is_file() or path.read_bytes() != data:
            path.write_bytes(data)
    for path in (
        list(out.glob("massing-*.bin"))
        + list(out.glob("massing-props-*"))
        + list(out.glob("preview-today-*"))
    ):
        if path.name not in files:
            path.unlink()
    from .street_atlas import store as store_hashed

    stored = store_hashed(out, "massing", index)
    for path in out.glob("massing-*.json"):
        if (
            path.name != stored["file"]
            and not path.name.startswith("massing-props-")
            and path.name not in files
        ):
            path.unlink()
    write_json(out / "massing.json", dict(version=index["version"], **stored))
    report = dict(
        osm=state["osm"],
        footprints=state["footprints"],
        blocks=state["blocks"],
        seams=state["seams"],
        importance=state["importance"],
        massing={k: v for k, v in index.items() if k != "chunks"},
    )
    write_json(out / "report.json", report)
    hits = write_manifest(out / "stages.json", CITY, config["id"], rows, store)
    if store:
        store.record_run(f"{config['id']}-city")
        store.prune(args.stage_cache_cap or DEFAULT_CAP_BYTES)
    totals = index["totals"]
    print(
        f"{out}: {index['buildings']} buildings in {len(index['chunks'])} chunks; "
        + ", ".join(f"{k} {v['gzip_bytes'] / 1e6:.2f} MB gzip" for k, v in totals.items())
        + f"; stages: {len(rows) - hits} run, {hits} cached, {sum(r['seconds'] for r in rows):.1f} s"
    )


def preview_command(args):
    """`./city municipal massing-preview <dir>`: serve the harness preview (harness/massing_preview.html) of a massing build."""
    from functools import partial
    from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

    from .base_layer import undelta_rows

    directory = Path(args.directory).resolve()
    pointer = json.loads((directory / "massing.json").read_text())
    page = (Path(__file__).with_name("massing_preview.html")).read_bytes()
    if defaults.MASSING_VIEWS:
        views = json.dumps(defaults.MASSING_VIEWS, allow_nan=False).replace("<", "\\u003c")
        page = page.replace(b"/* city views */ null", views.encode())
    ground = None
    if args.bundle and (Path(args.bundle) / "scene.json").is_file():
        manifest = json.loads((Path(args.bundle) / "scene.json").read_text())
        if base_file := manifest.get("base", {}).get("file"):
            base = json.loads((Path(args.bundle) / base_file).read_text())
            terrain = base["terrain"]
            ground = json.dumps(
                dict(
                    columns=terrain["columns"],
                    rows=terrain["rows"],
                    step=terrain["step_m"],
                    x0=base["rect"][0],
                    z0=base["rect"][1],
                    datum=terrain.get("datum_m"),
                    heights=undelta_rows(terrain["heights"], terrain["columns"]),
                )
            ).encode()

    class Handler(SimpleHTTPRequestHandler):
        def do_GET(self):
            path = self.path.split("?")[0].split("#")[0]
            body = {"/": page, "/index.html": page}.get(path)
            if path == "/index.json":
                body = (directory / pointer["file"]).read_bytes()
            elif path == "/ground.json":
                body = ground
                if body is None:
                    return self.send_error(404)
            if body is None:
                return super().do_GET()
            self.send_response(200)
            self.send_header(
                "Content-Type", "text/html" if path in {"/", "/index.html"} else "application/json"
            )
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            # Captures from the preview page: POST /capture?name=<slug> with a PNG body, saved in <dir>/captures.
            from urllib.parse import parse_qs, urlsplit

            parts = urlsplit(self.path)
            name = (parse_qs(parts.query).get("name") or [""])[0]
            if parts.path != "/capture" or not name.replace("-", "").isalnum():
                return self.send_error(400)
            body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
            (directory / "captures").mkdir(exist_ok=True)
            (directory / "captures" / f"{name}.png").write_bytes(body)
            self.send_response(204)
            self.end_headers()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", args.port), partial(Handler, directory=str(directory)))
    print(f"Harness massing preview: http://127.0.0.1:{args.port}/", flush=True)
    server.serve_forever()
