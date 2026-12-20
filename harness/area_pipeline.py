# SPDX-License-Identifier: GPL-3.0-or-later
"""Build a version 1 scene from local inputs, with independently cached stages."""

import json
import math
from collections import Counter

from .stages import ALL, Pipeline

AREA = Pipeline("area")
stage = AREA.stage


@stage("terrain", version=2, writes=("terrain", "terrain_detail_normal", "terrain_detail_height"))
def terrain(context, slots, args):
    """North-to-south rows. Heights are metres relative to the named datum."""
    path = context.config.get("terrain_file")
    if path:
        grid = json.loads(context.reference(path).read_text())
        if grid.get("bbox") != list(context.bbox):
            raise ValueError("Terrain bbox must match the area")
        if not grid.get("source") or not grid.get("datum"):
            raise ValueError("Provide the terrain source and vertical datum")
        if any(type(grid[k]) is not int or grid[k] < 2 for k in ("rows", "columns")):
            raise ValueError("Terrain needs at least two rows and columns")
        z = grid["elevations"]
        if len(z) != grid["rows"] * grid["columns"] or any(
            type(n) not in (int, float) or not math.isfinite(n) for n in z
        ):
            raise ValueError("Expected one finite elevation per terrain sample")
    else:
        z = float(context.config.get("elevation_m", 0))
        if not math.isfinite(z):
            raise ValueError("Expected a finite elevation_m")
        grid = dict(
            bbox=list(context.bbox),
            columns=2,
            rows=2,
            elevations=[z] * 4,
            source="Synthetic flat ground",
            datum="Local metres",
        )
    if bool(grid.get("detail_normal")) != bool(grid.get("detail_height")):
        raise ValueError("Terrain detail needs paired normal and height patches")
    for key in ("detail_normal", "detail_height"):
        if key in grid:
            slots["terrain_" + key] = grid.pop(key)
    slots["terrain"] = grid


@stage("geography", version=1, writes=("geography", "_geo_metrics"))
def geography(context, slots, args):
    from .geography_osm import build_vectors

    slots["geography"], slots["_geo_metrics"] = build_vectors(context)
    from .layers import signal_supports, trolley_wires

    if context.config.get("traffic_controls_file"):
        from .area_controls import add_area_controls

        add_area_controls(context, slots["geography"]["features"], slots["_geo_metrics"])
    trolley_wires(context, slots, args)
    signal_supports(context, slots, args)


@stage(
    "buildings",
    version=1,
    writes=("buildings", "_building_metrics"),
    attributes={"height_m": ("Per building", "height_status, height_method and height_source")},
)
def buildings(context, slots, args):
    from .building_activity import mapped_use
    from .osm_footprints import build_osm_footprints

    collection, metrics = build_osm_footprints(context)
    for feature in collection["features"]:
        props = feature["properties"]
        tags = props["_activity_tags"]
        if not context.config.get("activity"):
            props.pop("_activity_tags")
        props["sourceTimestamp"] = props.pop("_activity_date")
        props["use"] = mapped_use(tags.get("building:use") or props["building_type"])
    slots["buildings"], slots["_building_metrics"] = collection, metrics


@stage(
    "surfaces",
    version=2,
    reads=("terrain", "geography", "_geo_metrics", "buildings"),
    writes=("terrain", "geography", "_geo_metrics"),
)
def surfaces(context, slots, args):
    features = slots["geography"]["features"]
    if context.config.get("terrain_crossings"):
        from .terrain_crossings import correct

        grid, report = correct(slots["terrain"], features + slots["buildings"]["features"], enabled=True)
        slots["terrain"] = grid
        slots["_geo_metrics"]["terrainCrossings"] = report
    if context.config.get("graded_sports_surfaces"):
        from .sports_terrain import grade_sports_surfaces

        grade_sports_surfaces(context, slots["geography"], slots["terrain"])
    from .layers import transit_sweep

    transit_sweep(context, slots, args)


@stage("water", version=1, reads=("terrain", "geography"), writes=("geography", "hydrography"))
def water_stage(context, slots, args):
    from .hydrography import check_water, surface_levels, water_layer

    features = slots["geography"]["features"]
    water = water_layer(features)
    check_water(water, context.config.get("water_checks", []))
    if water["features"]:
        surface_levels(water, slots["terrain"])
        for f in features:
            if f["properties"]["kind"] == "water":
                f["properties"]["hydroSurface"] = True
        slots["hydrography"] = water


@stage("land-cover", version=1, reads=("geography", "buildings"), writes=("land_cover", "_cover_metrics"))
def land_cover(context, slots, args):
    from .land_cover import build_land_cover

    slots["land_cover"], slots["_cover_metrics"] = build_land_cover(
        context, slots["buildings"], slots["geography"]
    )


@stage("vegetation", version=2, reads=("geography", "buildings", "land_cover"),
       writes=("geography", "vegetation", "_tree_review"))
def vegetation(context, slots, args):
    from .vegetation import review_trees, trees

    features = slots["geography"]["features"]
    rendered, slots["_tree_review"] = review_trees(
        context.config, list(trees(features)), slots["geography"], slots["buildings"], slots["land_cover"])
    slots["vegetation"] = dict(type="FeatureCollection", features=rendered)
    slots["geography"]["features"] = [f for f in features if f["properties"]["kind"] != "tree"]


@stage(
    "assemble",
    version=1,
    reads=("_geo_metrics", "_building_metrics", "_cover_metrics", "vegetation", "_tree_review"),
    writes=("version", "title", "bbox", "metrics", "sources", "landmarks", "clock"),
)
def assemble(context, slots, args):
    cfg = context.config
    slots["version"] = 1
    slots["title"] = cfg["title"]
    slots["bbox"] = list(context.bbox)
    slots["landmarks"] = cfg.get("landmarks", [])
    metrics = dict(slots["_building_metrics"])
    slots["sources"] = [cfg["source"], *metrics.pop("sources")[1:], *cfg.get("sources", [])]
    slots["metrics"] = dict(
        buildings=metrics,
        geography=slots["_geo_metrics"],
        land_cover=slots["_cover_metrics"],
        vegetation=dict(count=len(slots["vegetation"]["features"]), **slots["_tree_review"]),
    )
    if clock := cfg.get("clock"):
        from datetime import date
        from zoneinfo import ZoneInfo

        date.fromisoformat(clock["date"])
        ZoneInfo(clock["timeZone"])
        w, s, e, n = context.bbox
        slots["clock"] = dict(latitude=(s + n) / 2, longitude=(w + e) / 2) | clock


@stage("architecture", version=1, reads=(ALL,), writes=(ALL,))
def architecture(context, slots, args):
    from .architecture import compile_architecture
    from .building_fabric import assign_fabric
    from .education import compile_education
    from .fountains import compile_fountains
    from .streetscape import compile_streetscapes

    scene = slots.scene()
    models = compile_architecture(context, scene["buildings"], scene["geography"], scene.get("terrain"))
    if "monuments" in context.config:
        from .monuments import compile_monuments

        public_art, scene["monument_views"], scene["metrics"]["monuments"] = compile_monuments(
            context.config, scene["geography"], scene["buildings"]
        )
        models.extend(public_art)
    from .layers import signs

    signs(context, scene, models)
    models.extend(compile_streetscapes(context, scene["buildings"]))
    if profile := context.config.get("fuel_stations_file"):
        from .fuel_stations import compile_stations, load_catalog

        compile_stations(scene, *load_catalog(context.reference(profile)), models)
    if len({model["target"] for model in models}) != len(models):
        raise ValueError("A feature can have only one architectural treatment")
    if models:
        scene["architecture"] = models
    scene["metrics"]["buildings"]["fabric_families"] = assign_fabric(context, scene["buildings"], models)
    compile_education(context, scene, models)
    compile_fountains(context, scene)
    slots.absorb(scene)


@stage("traffic", version=1, reads=("geography",), writes=("_lanes",))
def traffic(context, slots, args):
    if context.config.get("traffic", False):
        from .traffic_network import area_network

        slots["_lanes"] = area_network(context, slots["geography"]["features"])


def mark_synthetic(value, profile):
    """Separate the XML interchange format from the origin of invented data."""
    if isinstance(value, list):
        return [mark_synthetic(x, profile) for x in value]
    if isinstance(value, dict):
        return {key: mark_synthetic(item, profile) for key, item in value.items()}
    if isinstance(value, str):
        if value.startswith("https://www.openstreetmap.org/"):
            return profile["url"]
        if value in ("Observed", "observed", "Estimated", "estimated"):
            return "Synthetic"
        if value == "© OpenStreetMap contributors":
            return profile["name"]
        if value == "ODbL 1.0":
            return profile["license"]
    return value


def scene_of(state, config):
    scene = {key: value for key, value in state.items() if not key.startswith("_")}
    lanes = state.get("_lanes")
    if config["source"]["status"] == "Synthetic":
        scene = mark_synthetic(scene, config["source"])
        cover = scene["metrics"]["land_cover"]["areaBySourceM2"]
        if "OSM" in cover:
            cover["Synthetic"] = cover.pop("OSM")
        scene["metrics"]["buildings"]["height_status_counts"] = {
            "Synthetic": len(scene["buildings"]["features"])
        }
        if lanes:
            lanes = mark_synthetic(lanes, config["source"])
            lanes["provenance"]["input"] = config["source"]["name"]
            lanes["provenance"].pop("osm", None)
    scene["metrics"]["geography"]["vectorCounts"] = dict(
        Counter(f["properties"]["kind"] for f in scene["geography"]["features"])
    )
    return scene, lanes
