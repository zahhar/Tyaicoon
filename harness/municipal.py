# SPDX-License-Identifier: GPL-3.0-or-later
"""Build a local city bundle or serve it with the game viewer."""

import argparse
import json
import math
import os
import subprocess
from functools import partial
from pathlib import Path

from . import city_defaults as host
from .context import DEFAULT_CACHE, ROOT, BuildContext, area, digest, write_json
from .viewer_server import ATLAS_HASHED as ATLAS_HASHED
from .viewer_server import COMPRESSIBLE as COMPRESSIBLE
from .viewer_server import IMMUTABLE as IMMUTABLE
from .viewer_server import VITE_HASHED as VITE_HASHED
from .viewer_server import GzipCache as GzipCache
from .viewer_server import ViewerHandler, ViewerServer
from .viewer_server import accepts_gzip as accepts_gzip
from .viewer_server import cache_policy as cache_policy
from .viewer_server import etag_matches as etag_matches


def validate_scene(scene):
    features = scene["buildings"]["features"]
    collections = [features, scene["geography"]["features"]]
    for layer in ("land_cover", "vegetation", "street_lighting", "hydrography", "outdoor_advertising"):
        if layer in scene:
            collections.append(scene[layer]["features"])
    for collection in collections:
        ids = [f["id"] for f in collection]
        if len(set(ids)) != len(ids):
            raise ValueError("Duplicate object IDs in scene layer.")
    fountain_features = scene.get("fountains", {}).get("features", [])
    fountain_ids = [f["id"] for f in fountain_features]
    if len(set(fountain_ids)) != len(fountain_ids):
        raise ValueError("Duplicate object IDs in fountain layer.")
    for fountain in fountain_features:
        props = fountain.get("properties", {})
        geom_type = fountain.get("geometry", {}).get("type")
        if props.get("structure") == "fountain-basin" and geom_type not in {
            "Polygon",
            "MultiPolygon",
            "Point",
        }:
            raise ValueError(f"Invalid fountain basin geometry: {fountain['id']}")
        if props.get("structure") == "fountain-jet" and geom_type not in {"Point", "MultiPoint"}:
            raise ValueError(f"Invalid fountain jet geometry: {fountain['id']}")
    for feature in features:
        props = feature["properties"]
        if feature["geometry"]["type"] not in {"Polygon", "MultiPolygon"}:
            raise ValueError(f"Invalid building geometry: {feature['id']}")
        if props["height_status"] not in {"Observed", "Derived", "Estimated", "Synthetic"}:
            raise ValueError(f"Unknown height status: {feature['id']}")
        if not math.isfinite(props["height_m"]) or props["height_m"] <= 0 or not props["height_method"]:
            raise ValueError(f"Missing building height or method: {feature['id']}")
    for landmark in scene.get("landmarks", []):
        if host := landmark.get("host_building"):
            from shapely.geometry import Point, shape

            feature = next((f for f in features if f["id"] == host["id"]), None)
            if (
                feature is None
                or feature["properties"].get("name") != host["name"]
                or not shape(feature["geometry"]).covers(Point(landmark["lon"], landmark["lat"]))
            ):
                raise ValueError(f"Landmark {landmark['id']} does not match its host building {host['id']}.")
    for view in scene.get("road_views", []):
        if "bridge_centerlines" in view:
            ways = view["bridge_centerlines"]
            mapped = {
                str(f["properties"]["osmId"])
                for f in scene["geography"]["features"]
                if f["properties"].get("structure") == "centerline"
                and f["properties"].get("kind") == "bridge"
                and f["geometry"]["type"] == "LineString"
            }
            if not ways or len(ways) != len(set(ways)) or not set(ways) <= mapped:
                raise ValueError(f"Unresolved bridge centerlines for {view['id']}.")
    from .validation import validate_airfield

    validate_airfield(scene)
    terrain = scene["terrain"]
    if terrain["columns"] * terrain["rows"] != len(terrain["elevations"]):
        raise ValueError("Elevation grid dimensions do not match the sample count.")
    if not all(math.isfinite(z) for z in terrain["elevations"]):
        raise ValueError("Terrain contains invalid elevations.")


def build(args):
    if getattr(args, "source_root", None):  # every context of this run, nested ones included, reads the roots
        os.environ["CITY_SOURCE_ROOTS"] = os.pathsep.join(
            [
                *filter(None, os.environ.get("CITY_SOURCE_ROOTS", "").split(os.pathsep)),
                *map(str, args.source_root),
            ]
        )
    config = area(args.config)
    context = BuildContext(config, args.cache, args.offline)
    if config.get("kind") == "municipal_streets":
        from .street_atlas import build_atlas

        return build_atlas(context, args)

    if host.district_sources:
        return build_from_sources(context, config, args)

    from argparse import Namespace

    from .cli import build as district_build

    return district_build(
        Namespace(**(vars(args) | {"output": Path(args.output), "tiles": False, "preview": False}))
    )


def build_from_sources(context, config, args):
    from .municipal_pipeline import AREA, scene_of
    from .stages import DEFAULT_CAP_BYTES, StageStore, default_root, write_manifest

    print(f"Building {config['title']} from {context.cache}", flush=True)
    store = None
    if not getattr(args, "no_stage_cache", False):
        store = StageStore(getattr(args, "stage_cache", None) or default_root(context.cache))
    state = {}
    rows = AREA.run(context, state, args, store=store)
    scene = scene_of(state)
    directory = Path(args.output).resolve() / config["id"]
    write_json(directory / "scene.json", scene)
    checksum = digest(directory / "scene.json")
    manifest = {
        "area": config["id"],
        "bbox": config["bbox"],
        "scene_sha256": checksum,
        "inputs": [context.records[k] for k in sorted(context.records)],
    }
    write_json(directory / "sources.json", manifest)
    # Stage keys, hits, timings and load averages: provenance, outside the hashed scene.
    hits = write_manifest(directory / "stages.json", AREA, config["id"], rows, store)
    if store:
        store.record_run(config["id"])
        if getattr(args, "stage_prune", True):
            store.prune(getattr(args, "stage_cache_cap", None) or DEFAULT_CAP_BYTES)
    seconds = sum(r["seconds"] for r in rows)
    print(
        f"{directory / 'scene.json'}\n{len(scene['buildings']['features'])} buildings, "
        f"{len(scene['geography']['features'])} geography features; SHA-256 {checksum}\n"
        f"stages: {len(rows) - hits} run, {hits} cached, {seconds:.1f} s"
    )
    if lights := scene.get("metrics", {}).get("airfield_lights"):
        kinds = ", ".join(f"{kind} {count}" for kind, count in lights["byKind"].items())
        statuses = ", ".join(f"{count} {status}" for status, count in lights["byStatus"].items())
        print(f"Airfield lights: {lights['count']} ({kinds}); {statuses}")
    if objects := scene["metrics"].get("airfield_objects"):
        kinds = ", ".join(f"{kind} {count}" for kind, count in objects["byKind"].items())
        statuses = ", ".join(f"{count} {status}" for status, count in objects["byStatus"].items())
        print(f"Airfield objects: {objects['count']} ({kinds}); {statuses}")
    if network := scene["metrics"].get("airfield_network"):
        for field in network["airfields"]:
            stands = field["stands"]
            print(
                f"Airfield network {field['id']}: {field['nodes']} nodes, {field['edges']} edges, {field['lengthM']:g} m; "
                f"{stands['connected']} of {stands['count']} stands connected; {field['components']['count']} components"
            )


def preview_bundles(name):
    """(bundle to open in the game, atlas bundle for Survey mode or None) for a preview argument.

    No argument opens the default city's tiled scene when it is built, else the configured home scene. A street atlas
    (version 2, a Survey tool) opens its `<id>-tiles` scene in the game when that exists."""
    if name is None:
        name = host.PREVIEW_HOME
        if host.CITY and (ROOT / "generated" / f"{host.CITY}-tiles" / "scene.json").is_file():
            name = f"{host.CITY}-tiles"
    bundle = Path(name)
    if not bundle.is_dir():
        bundle = ROOT / "generated" / name
    bundle = bundle.resolve()
    if not (bundle / "scene.json").is_file():
        raise ValueError(f"Build the area first. No scene found in {bundle}")
    try:
        scene = json.loads((bundle / "scene.json").read_bytes())
        atlas = scene.get("version") == 2 and scene.get("kind") == "street-atlas"
    except (OSError, ValueError):
        atlas = False
    if atlas:
        tiles = bundle.parent / f"{bundle.name}-tiles"
        return (tiles if (tiles / "scene.json").is_file() else None), bundle
    return bundle, None


def preview(args):
    game, atlas = preview_bundles(args.build)
    viewer = ROOT / "game" / "dist"
    if not (viewer / "index.html").is_file():
        raise ValueError("Build the viewer first with npm --prefix game run build.")
    first = game or atlas
    handler = partial(ViewerHandler, directory=str(viewer), terrain_dir=first.parent, initial=first.name)
    with ViewerServer(("127.0.0.1", args.port), handler) as server:
        base = f"http://127.0.0.1:{server.server_port}/"
        if game:
            print(f"Open {base}?scene=/generated/{game.name}/scene.json", flush=True)
            print(f"Survey mode: {base}?scene=/generated/{game.name}/scene.json&survey=1", flush=True)
        if atlas:
            print(
                f"{'Street atlas (Survey)' if game else 'Open'}: {base}?scene=/generated/{atlas.name}/scene.json",
                flush=True,
            )
        server.serve_forever()


def main(argv=None, *, build_fn=None):
    parser = argparse.ArgumentParser(prog="./city" if host.CITY else "./city municipal", description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    builder = commands.add_parser("build", help="Acquire data and generate a versioned scene.")
    builder.add_argument("config", help="Area configuration path or a bundled area ID.")
    builder.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    builder.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    builder.add_argument(
        "--source-root",
        action="append",
        default=[],
        type=Path,
        help="Another source cache to read, never write: a source missing from --cache is taken "
        "from it with its own receipt and checksum (repeatable; or CITY_SOURCE_ROOTS).",
    )
    builder.add_argument("--output", default=ROOT / "generated", help="Parent directory for built areas.")
    builder.add_argument(
        "--stage-cache", type=Path, help="Stage intermediate cache (default: <source cache>/../stages)."
    )
    builder.add_argument(
        "--no-stage-cache", action="store_true", help="Run every stage; read and write no intermediates."
    )
    builder.add_argument(
        "--stage-cache-cap", type=int, help="Prune the stage cache to this many bytes (default 2 GB)."
    )
    builder.add_argument(
        "--tiles",
        action="store_true",
        help="Also write a version 3 tiled scene to <output>/<id>-tiles (docs/MUNICIPAL.md).",
    )
    builder.add_argument(
        "--bake",
        dest="bake",
        action="store_true",
        default=False,
        help="With --tiles: bake HLOD parents of level --bake-min-level and up (docs/MUNICIPAL.md "
        "2.7). Off by default: the viewer builds every parent at runtime and an earlier bake "
        "is removed.",
    )
    builder.add_argument(
        "--no-bake", dest="bake", action="store_false", help="Default; kept for compatibility."
    )
    builder.add_argument(
        "--bake-min-level", type=int, default=3, help="With --bake: lowest parent level to bake (default 3)."
    )
    builder.add_argument(
        "--strict-tile-budget",
        action="store_true",
        default=False,
        help="With --tiles: fail when a leaf exceeds the phone geometry budget (docs/FIELDWORK.md).",
    )
    builder.add_argument(
        "--no-tile-budget",
        dest="tile_budget",
        action="store_false",
        default=True,
        help="With --tiles: skip the leaf geometry budget check.",
    )
    refresh = commands.add_parser(
        "refresh-land-cover", help="Refresh only land cover in a saved street-atlas snapshot."
    )
    refresh.add_argument("atlas", help="Directory containing the version 2 street atlas.")
    refresh.add_argument(
        "--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE), help="External source cache."
    )
    tiler = commands.add_parser(
        "export-tiles", help="Convert a version 1 scene (or the city atlas details) to version 3 tiles."
    )
    tiler.add_argument("scene", help="Built area ID, bundle directory or scene.json path.")
    tiler.add_argument("--out", required=True, help="Output directory for the version 3 bundle.")
    tiler.add_argument("--builds", type=Path, default=ROOT / "generated")
    tiler.add_argument(
        "--city",
        required=not host.CITY,
        default=host.CITY,
        help="City configuration with the metric frame origin.",
    )
    tiler.add_argument(
        "--cache",
        default=os.environ.get("CITY_CACHE", DEFAULT_CACHE),
        help="External source cache for configured terrain fallback (offline only).",
    )
    tiler.add_argument(
        "--bake",
        dest="bake",
        action="store_true",
        default=False,
        help="Bake HLOD parents of level --bake-min-level and up (docs/MUNICIPAL.md). Off by "
        "default: the viewer builds every parent at runtime and an earlier bake is removed.",
    )
    tiler.add_argument(
        "--no-bake", dest="bake", action="store_false", help="Default; kept for compatibility."
    )
    tiler.add_argument(
        "--bake-min-level", type=int, default=3, help="With --bake: lowest parent level to bake (default 3)."
    )
    tiler.add_argument(
        "--strict-tile-budget",
        action="store_true",
        default=False,
        help="Fail when a leaf exceeds the phone geometry budget (docs/FIELDWORK.md).",
    )
    tiler.add_argument(
        "--no-tile-budget",
        dest="tile_budget",
        action="store_false",
        default=True,
        help="Skip the leaf geometry budget check.",
    )
    tiler.add_argument(
        "--origin",
        choices=["scene", "city"],
        help="Frame origin: the scene's bbox centre like v1 (default for one district) "
        "or the city origin (default and required for the merged city bundle).",
    )
    viewer = commands.add_parser("preview", help="Serve a built area and the game on localhost.")
    viewer.add_argument(
        "build",
        nargs="?",
        default=None,
        help="Built area directory or ID (default: the city's tiled scene, else the configured home scene).",
    )
    viewer.add_argument("--port", type=int, default=8765)
    names = commands.add_parser(
        "street-names", help="Apply the city's street-name language rule to a built tiled bundle."
    )
    names.add_argument("bundle", help="Bundle directory or ID under generated/.")
    names.add_argument(
        "--rule", choices=["local", "en"], help="Override the configuration's street_names (default local)."
    )
    names.add_argument("--config", help="Configuration with street_names (default: the bundle's own).")
    names.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    names.add_argument("--builds", type=Path, default=ROOT / "generated")
    inventory = commands.add_parser("inventory", help="Build a sourced citywide candidate inventory.")
    inventory.add_argument("city")
    inventory.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    inventory.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    inventory.add_argument(
        "--output", default=ROOT / "generated", help="Parent directory for inventory output."
    )
    fuel = commands.add_parser(
        "fuel-stations", help="Discover mapped fuel stations in the configured municipality."
    )
    fuel.add_argument("city")
    fuel.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    fuel.add_argument("--offline", action="store_true")
    fuel.add_argument("--out", type=Path, help="Override the derived inventory path in the city profile.")
    from .flights import add_commands as flight_commands

    flight_commands(commands)
    airports = commands.add_parser(
        "airports",
        help="Find the airports in or near the area and say what the map knows (docs/AIRPORTS.md).",
    )
    airports.add_argument("city")
    airports.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    airports.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    airports.add_argument(
        "--map", type=Path, help="A local OSM XML or PBF extract instead of the profile's own."
    )
    airports.add_argument("--boundary", type=Path, help="Municipal GeoJSON in EPSG:4326 (default: the bbox).")
    airports.add_argument(
        "--ourairports",
        type=Path,
        metavar="DIR",
        help="Folder with the OurAirports airports.csv and runways.csv.",
    )
    airports.add_argument(
        "--ourairports-date", help="Date the OurAirports files were downloaded (YYYY-MM-DD)."
    )
    airports.add_argument("--out", type=Path, help="Output JSON (default <output>/<id>/airports.json).")
    airports.add_argument(
        "--output", type=Path, default=ROOT / "generated", help="Parent directory for output."
    )
    structures = commands.add_parser(
        "structures", help="Inventory every mapped bridge, viaduct and tunnel in the municipality."
    )
    structures.add_argument("city")
    structures.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    structures.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    structures.add_argument(
        "--out", type=Path, help="Output JSON (default docs/evidence/bridges-tunnels/structures.json)."
    )
    fountains = commands.add_parser("fountains", help="Discover and review mapped city fountains.")
    fountains.add_argument("city")
    fountains.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    fountains.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    fountains.add_argument("--out", type=Path, help="Override the derived catalog path in the city profile.")
    night = commands.add_parser(
        "night-lighting", help="Inventory buildings and structures lit at night (docs/FIELDWORK.md)."
    )
    night.add_argument("city")
    night.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    night.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    night.add_argument(
        "--scene", type=Path, help="Detailed scene tile directory whose footprints the records join."
    )
    night.add_argument("--out", type=Path, help="Override the catalog path in the city configuration.")
    night.add_argument(
        "--area", help="A configured area inside the city: only its bounds are inventoried (needs --out)."
    )
    education = commands.add_parser(
        "education", help="Discover education sites and their teaching footprints."
    )
    education.add_argument("city")
    education.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    education.add_argument("--offline", action="store_true")
    education.add_argument("--out", type=Path)
    monuments = commands.add_parser("monuments", help="Review public art across all detailed scenes.")
    monuments.add_argument("--markdown", type=Path, help="Also write a readable decision table.")
    monuments.add_argument("--areas", nargs="+", help="Limit review to named detailed scenes.")
    monuments.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    monuments.add_argument("--builds", type=Path, default=ROOT / "generated")
    monuments.add_argument(
        "--output", type=Path, default=ROOT / f"generated/{host.CITY or 'city'}-monuments.json"
    )
    monuments.add_argument(
        "--review",
        type=Path,
        required=not host.CITY,
        default=ROOT / f"configs/{host.CITY}-monument-review.json" if host.CITY else None,
        help="Review JSON keyed by map ID.",
    )
    discover = commands.add_parser(
        "discover", help="Search architecture, churches and malls in a built inventory."
    )
    discover.add_argument("city")
    discover.add_argument(
        "query", nargs="?", default="", help="Name, address, district or architectural cue."
    )
    discover.add_argument("--channel", help="Filter by survey channel.")
    discover.add_argument("--builds", type=Path, default=ROOT / "generated")
    coverage = commands.add_parser(
        "street-coverage", help="Measure the built street network against the city map."
    )
    coverage.add_argument("city")
    coverage.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    coverage.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    coverage.add_argument("--builds", default=ROOT / "generated", help="Parent directory for built areas.")
    coverage.add_argument(
        "--output", default=ROOT / "generated", help="Parent directory for coverage output."
    )
    from .bench import add_commands as add_bench_commands

    add_bench_commands(commands)
    from .heritage_gaps import add_command as add_heritage_gaps

    add_heritage_gaps(commands)
    massing = commands.add_parser(
        "massing",
        help="Build the city-wide massing level (M) from the cache (docs/MUNICIPAL.md, docs/MUNICIPAL.md).",
    )
    massing.add_argument("city", help="City configuration with a massing_file (e.g. city).")
    massing.add_argument(
        "--atlas",
        type=Path,
        help="Built street atlas whose detailed scenes own their buildings (default generated/<city>).",
    )
    massing.add_argument(
        "--bundle",
        type=Path,
        help="Tiled scene whose base layer gives the ground (default generated/<city>-tiles).",
    )
    massing.add_argument("--out", type=Path, help="Output directory (default generated/<city>-massing).")
    massing.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    massing.add_argument(
        "--preview-today",
        action="store_true",
        help="Also write the today comparison layer (preview-today-*.bin) for ./city municipal massing-preview.",
    )
    massing.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    massing.add_argument("--stage-cache", type=Path)
    massing.add_argument("--no-stage-cache", action="store_true")
    massing.add_argument("--stage-cache-cap", type=int)
    tmatch = commands.add_parser(
        "transit-match",
        help="Map-match the timetable feed's shapes onto the network "
        "buses and trolleybuses may drive (docs/MUNICIPAL.md).",
    )
    tmatch.add_argument(
        "city", help="City configuration whose inventory names the OSM extract and the feed (e.g. city)."
    )
    tmatch.add_argument(
        "--mode", choices=["all", "bus", "trolleybus"], default="all", help="Which routes' shapes."
    )
    tmatch.add_argument("--shapes", nargs="*", help="Only these shape IDs.")
    tmatch.add_argument(
        "--variant-of",
        type=Path,
        help="Built bundle (scene.json with liveTransit): write "
        "<out>/variant, the same scene with the matched shapes, for the transit carriageway gate.",
    )
    tmatch.add_argument("--out", type=Path, help="Output directory (default generated/<city>-transit-match).")
    tmatch.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    tmatch.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    tmatch.add_argument("--stage-cache", type=Path)
    tmatch.add_argument("--no-stage-cache", action="store_true")
    tmatch.add_argument("--stage-cache-cap", type=int)
    mpreview = commands.add_parser(
        "massing-preview", help="Serve the harness preview of a massing build (not the game)."
    )
    mpreview.add_argument("directory", type=Path, help="Massing output directory (generated/<city>-massing).")
    mpreview.add_argument(
        "--bundle", type=Path, help="Tiled scene whose base layer gives the preview ground."
    )
    mpreview.add_argument("--port", type=int, default=8796)
    cgate = commands.add_parser(
        "carriageway-gate",
        help="Fail when lanes or transit routes in a detailed leaf run "
        "off every drawn carriageway (harness/carriageway_gate.py).",
    )
    cgate.add_argument("bundle", type=Path, help="Tiled scene directory (…/city-tiles).")
    cgate.add_argument("--transit", type=Path, help="Transit match directory (…/city-transit-match).")
    cgate.add_argument(
        "--limit", type=float, default=25.0, help="Uncovered metres allowed per leaf (default 25)."
    )
    cgate.add_argument("--out", type=Path, help="Write the full report as JSON.")
    cgate.add_argument(
        "--baseline", type=Path, help="Committed baseline of leaves known to be over the limit."
    )
    cgate.add_argument(
        "--write-baseline", type=Path, help="Write this run's leaves over the limit as a new baseline."
    )
    mdump = commands.add_parser("massing-dump", help="Print a massing chunk file (docs/MUNICIPAL.md).")
    mdump.add_argument("file", type=Path)
    mdump.add_argument("--objects", type=int, default=5)
    stages = commands.add_parser(
        "stages", help="List the build stages or prune their cache (docs/MUNICIPAL.md)."
    )
    stages.add_argument("action", choices=["list", "prune"])
    stages.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    stages.add_argument("--stage-cache", type=Path)
    stages.add_argument("--cap", type=int, help="Bytes to keep (default 2 GB).")
    stages.add_argument("--dry-run", action="store_true")
    base = commands.add_parser(
        "base",
        help="Build the L0 base layer (terrain, water, green, land use, roads, "
        "districts) of an area's tiled scene from the cache (game/README.md).",
    )
    base.add_argument("area", help="Area or city configuration ID (its tiled scene is generated/<id>-tiles).")
    base.add_argument("--bundle", help="Tiled scene directory (default generated/<id>-tiles).")
    base.add_argument(
        "--city",
        required=not host.CITY,
        default=host.CITY,
        help="City configuration whose inventory names the sources.",
    )
    base.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    base.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    near = commands.add_parser(
        "near-ground",
        help="Build the near-ground class maps of a tiled scene's leaves "
        "(docs/FIELDWORK.md); offline, from the bundle's tiles, base and orthophoto.",
    )
    near.add_argument("city", help="City whose tiled scene is generated/<city>-tiles.")
    near.add_argument("--bundle", help="Tiled scene directory (default generated/<city>-tiles).")
    near.add_argument("--area", help="Area configuration ID: only the leaves inside its bbox.")
    near.add_argument("--tiles", help="Leaf keys 'column,row' separated by ';'.")
    near.add_argument(
        "--imagery",
        help="Bundle whose base supplies the orthophoto and land use when the bundle's own "
        "base has none (default generated/<city>-tiles).",
    )
    studio = commands.add_parser("opening-board", help="Prepare offline opening studies for visual review.")
    studio.add_argument("area")
    studio.add_argument("--config", required=True)
    studio.add_argument("--only", nargs="+")
    studio.add_argument("--out", required=True)
    director = studio.add_mutually_exclusive_group()
    director.add_argument("--plan", help="Saved art direction JSON")
    director.add_argument("--director", help="Local executable reading a brief and returning JSON on stdout")
    opening = commands.add_parser(
        "opening",
        help="Propose and score opening shots for the game's intro, write the "
        "accepted ones to the experience block with an opening package each (harness/opening.py).",
    )
    opening.add_argument("area", help="Built tiled area directory (scene.json with leaf tiles).")
    opening.add_argument(
        "--config", help='City or area configuration with an "opening" block (default configs/city.json).'
    )
    opening.add_argument("--massing", help="Massing index (city-massing JSON) for the chunks each shot sees.")
    opening.add_argument("--count", type=int, default=5)
    opening.add_argument("--report", help="Write the candidates and scores to this JSON file.")
    opening.add_argument(
        "--write", action="store_true", help="Write experience.opening and the packages into the area."
    )
    experience = commands.add_parser(
        "experience",
        help="Derive, validate and write the game experience block "
        "(home view, bounds, opening hour) of a built scene.",
    )
    experience.add_argument("area", help="Built area directory or ID (a version 1 scene or a -tiles bundle).")
    experience.add_argument("--check", action="store_true", help="Validate the present block; write nothing.")
    experience.add_argument("--config", help="Configuration with the overrides (default: the area's own).")
    experience.add_argument("--builds", type=Path, default=ROOT / "generated")
    network = commands.add_parser(
        "traffic-network",
        help="Rebuild only the lane network of a built city scene from the "
        "cached sources, and its transit setbacks (for a lane rule changed after the build).",
    )
    network.add_argument("scene", help="Scene directory (a city -tiles bundle).")
    network.add_argument(
        "--city",
        required=not host.CITY,
        default=host.CITY,
        help="City configuration whose atlas the network comes from.",
    )
    network.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    network.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    setbacks = commands.add_parser(
        "setbacks",
        help="Derive the transit hold setbacks of a built scene and add them "
        "to its manifest (for a scene built before the build derived them).",
    )
    setbacks.add_argument("scene", help="Scene directory (a version 1 scene or a -tiles bundle).")
    daylight = commands.add_parser("daylight", help="Refresh the city daylight snapshot for the viewer.")
    daylight.add_argument("city")
    daylight.add_argument("--date", help="UTC date (defaults to today).")
    daylight.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    daylight.add_argument("--offline", action="store_true")
    ads = commands.add_parser(
        "advertising", help="Refresh advertising in a verified atlas and its configured details."
    )
    ads.add_argument("config", help="Built city atlas configuration.")
    ads.add_argument("--offline", action="store_true", help="Require locally cached sources.")
    ads.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    ads.add_argument("--builds", type=Path, default=ROOT / "generated")
    creatives = commands.add_parser(
        "ad-creatives", help="Check primary source leads for an outdoor creative catalogue."
    )
    creatives.add_argument("config", help="City ID or creative catalogue JSON path.")
    creatives.add_argument("--cache", default=os.environ.get("CITY_CACHE", DEFAULT_CACHE))
    creatives.add_argument("--offline", action="store_true")
    creatives.add_argument(
        "--output", type=Path, help="Write the source evidence and cache receipts to this file."
    )
    from .city_facts import add_command as add_facts_command

    add_facts_command(commands)
    from .cards import add_command as add_cards_command

    add_cards_command(commands)
    from .city_bundle import add_parser as add_bundle_parser

    add_bundle_parser(commands)
    from .transit_lanes import add_parser as add_transit_lanes

    add_transit_lanes(commands)
    from . import fabric_review, junction_review, quality, visible_city

    junction_review.add_parser(commands)
    quality.register(commands)
    fabric_review.add_command(commands)
    visible_city.register(
        commands.add_parser("refine", help="Apply reviewed changes to a joined atlas and its tiles.")
    )
    if register := getattr(host, "register_commands", None):
        register(commands)
    args = parser.parse_args(argv)
    try:
        if run := getattr(host, "run_command", None):
            result = run(args)
            if result is not None:
                if result:
                    parser.exit(result)
                return
        if args.command == "transit-junctions":
            parser.exit(junction_review.command(args) or 0)
        if args.command == "qa":
            parser.exit(quality.command(args))
        if args.command == "fabric-review":
            parser.exit(fabric_review.command(args))
        if args.command == "refine":
            visible_city.assemble(args.profile, args.base, args.output, args.passes, args.strict, args.report)
            return
        if args.command in {"bench", "shots", "shots-compare", "camera-path"}:
            from .bench import dispatch

            if status := dispatch(args):
                parser.exit(status)
        elif args.command == "massing":
            from .city_massing import massing_command

            if args.atlas is None:
                args.atlas = ROOT / "generated" / args.city
            if args.bundle is None:
                args.bundle = ROOT / "generated" / f"{args.city}-tiles"
            massing_command(args)
        elif args.command == "bundle":
            from .city_bundle import command as bundle_command

            if status := bundle_command(args):
                parser.exit(status)
        elif args.command == "transit-lanes":
            from .transit_lanes import command as lanes_command

            if status := lanes_command(args):
                parser.exit(status)
        elif args.command == "transit-match":
            from .transit_match import transit_match_command

            transit_match_command(args)
        elif args.command == "carriageway-gate":
            from .carriageway_gate import command as gate_command

            if status := gate_command(args):
                parser.exit(status)
        elif args.command == "massing-preview":
            from .city_massing import preview_command

            preview_command(args)
        elif args.command == "massing-dump":
            from .city_massing_encode import dump_command

            dump_command(args)
        elif args.command == "stages":
            from .stages import stages_command

            stages_command(args)
        elif args.command == "cards":
            from .cards import command as cards_command

            if status := cards_command(args):
                parser.exit(status)
        elif args.command == "facts":
            from .city_facts import command as facts_command

            if status := facts_command(args):
                parser.exit(status)
        elif args.command == "base":
            from .base_layer import build_base

            build_base(args)
        elif args.command == "near-ground":
            from .near_ground import command as near_ground_command

            near_ground_command(args)
        elif args.command == "opening-board":
            from .opening_board import command as board_command

            board_command(args)
        elif args.command == "opening":
            from .opening import command as opening_command

            opening_command(args)
        elif args.command == "experience":
            from .experience import command as experience_command

            experience_command(args)
        elif args.command == "street-names":
            from .street_names import command as street_names_command

            street_names_command(args)
        elif args.command == "daylight":
            from .daylight import refresh

            refresh(args)
        elif args.command == "traffic-network":
            from .street_atlas import rebuild_traffic_network

            rebuild_traffic_network(args)
        elif args.command == "setbacks":
            from .transit_setbacks import command as setbacks_command

            setbacks_command(args)
        elif args.command == "advertising":
            from .advertising_refresh import refresh

            refresh(args)
        elif args.command == "ad-creatives":
            from .ad_creatives import command as check_creatives

            if status := check_creatives(args):
                parser.exit(status)
        elif args.command == "education":
            from .education_inventory import build_inventory

            build_inventory(args)
        elif args.command == "fuel-stations":
            from .fuel_inventory import build_inventory

            build_inventory(args)
        elif args.command in ("flights", "check-flights"):
            from .flights import command as flights_command

            flights_command(args)
        elif args.command == "airports":
            from .airports_inventory import build_inventory

            build_inventory(args)
        elif args.command == "structures":
            from .structures import build as build_structures

            build_structures(args)
        elif args.command == "fountains":
            from .fountain_inventory import build_inventory

            build_inventory(args)
        elif args.command == "night-lighting":
            from .night_lighting import build_inventory

            build_inventory(args)
        elif args.command == "monuments":
            from .monument_inventory import inventory as public_art_inventory

            public_art_inventory(args)
        elif args.command == "discover":
            from .architecture_discovery import search_discovery

            print(
                json.dumps(
                    search_discovery(args.builds / args.city, args.channel, args.query),
                    ensure_ascii=False,
                    indent=2,
                )
            )
        elif args.command == "inventory":
            if host.CITY:
                from .inventory import build_inventory
            else:
                from .survey import build_inventory

            build_inventory(args)
        elif args.command == "heritage-gaps":
            from .heritage_gaps import command as heritage_gaps

            heritage_gaps(args)
        elif args.command == "street-coverage":
            from .street_coverage import build_coverage

            build_coverage(args)
        elif args.command == "build":
            (build_fn or build)(args)
            if args.tiles:
                from .scene_tiles import export_command

                config = area(args.config)
                built = Path(args.output) / config["id"]
                tile_bundle = built.with_name(built.name + "-tiles")
                city = args.config if config.get("kind") == "municipal_streets" else host.CITY or args.config
                export_command(
                    argparse.Namespace(
                        scene=str(built / "scene.json"),
                        out=tile_bundle,
                        builds=Path(args.output),
                        city=city,
                        bake=args.bake,
                        bake_min_level=args.bake_min_level,
                        cache=args.cache,
                        tile_budget=args.tile_budget,
                        strict_tile_budget=args.strict_tile_budget,
                    )
                )
                if config.get("kind") == "municipal_streets" and config.get("ground_imagery"):
                    from .base_layer import build_base

                    build_base(
                        argparse.Namespace(
                            area=args.config,
                            city=city,
                            bundle=tile_bundle,
                            cache=args.cache,
                            offline=args.offline,
                        )
                    )
                # Near-ground class maps (docs/FIELDWORK.md): the city bundle uses its own base imagery; a district
                # bundle the city's tiled bundle beside it. Skipped, with a note, when neither has imagery.
                from .near_ground import build_near_ground

                imagery = Path(args.output) / f"{city}-tiles"
                try:
                    build_near_ground(tile_bundle, area=config["id"], imagery_bundle=imagery)
                except ValueError as error:
                    print(f"near-ground skipped: {error}")
        elif args.command == "export-tiles":
            from .scene_tiles import export_command

            export_command(args)
        elif args.command == "refresh-land-cover":
            from .refresh_land_cover import refresh_with_country_fallback

            result = refresh_with_country_fallback(args.atlas, args.cache)
            print(f"Land cover: {len(result['changed'])} changed, {len(result['unchanged'])} unchanged")
            if result["missing"]:
                print(f"Unavailable new OSM relations: {result['missing']}")
        else:
            preview(args)
    except KeyboardInterrupt:
        if args.command != "preview":
            parser.exit(130)
    except (OSError, KeyError, ValueError, ImportError, subprocess.SubprocessError) as error:
        parser.exit(1, f"city: {error}\n")


if __name__ == "__main__":
    main()
