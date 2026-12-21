# SPDX-License-Identifier: GPL-3.0-or-later
"""Finalise a build and preserve the indexed airfield provenance legends."""

from collections import Counter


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
        legends = {name: (scene.get(name) or {}).get("statuses") for name in ("airfield_lights", "airfield_objects")}
        scene = mark_synthetic(scene, config["source"])          # rows index the legends: they must keep their own words
        for name, legend in legends.items():
            if legend:
                scene[name]["statuses"] = legend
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
