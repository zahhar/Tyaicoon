# SPDX-License-Identifier: GPL-3.0-or-later
"""Reconcile mapped sign faces and place explicit way signs or evidenced speed transitions."""

import json
import math
from collections import defaultdict

from shapely import STRtree
from shapely.geometry import Point

from .street_space import street_properties
from .traffic_controls import point_feature
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon


def approach_point(coords, width, reverse=False):
    end = list(reversed(coords)) if reverse else coords
    a = end[0]
    b = next((p for p in end[1:] if p != a), None)
    if not b:
        return None
    scale = metres_per_degree_lon(a[1])
    angle = math.atan2((b[0] - a[0]) * scale, (b[1] - a[1]) * METRES_PER_DEGREE_LAT)
    lateral = width / 2 + 0.75
    return (
        (a[0] + lateral * math.cos(angle) / scale, a[1] - lateral * math.sin(angle) / METRES_PER_DEGREE_LAT),
        round((math.degrees(angle) + 180) % 360, 1),
    )


def way_signs(ways, observed, boundary):
    arrivals = defaultdict(set)
    physical = defaultdict(set)
    for f in observed:
        xy = f["geometry"]["coordinates"]
        physical[tuple(xy)].add(f["properties"].get("code", "").lower())
    for _, tags, coords, refs in ways:
        if tags.get("name") and tags.get("maxspeed", "").isdigit():
            for node in (refs[0], refs[-1]):
                arrivals[node, tags["name"]].add(int(tags["maxspeed"]))
    for way, tags, coords, refs in ways:
        for reverse, direction in ((False, "forward"), (True, "backward")):
            node = refs[-1] if reverse else refs[0]
            xy = coords[-1] if reverse else coords[0]
            if node < 0:
                continue
            codes = tags.get("traffic_sign:" + direction)
            if not codes and not reverse:
                codes = tags.get("traffic_sign")
            evidence = "Observed"
            if not codes:
                speed = tags.get("maxspeed:" + direction, tags.get("maxspeed", ""))
                if not speed.isdigit() or not any(
                    v > int(speed) for v in arrivals.get((node, tags.get("name")), ())
                ):
                    continue
                if tags.get("oneway") in ({"yes", "true", "1"} if reverse else {"-1"}):
                    continue
                codes = "LT:329[" + speed + "]"
                evidence = "Estimated"
            location = approach_point(coords, street_properties(tags)["width"], reverse)
            if not location or not boundary.covers(Point(location[0])):
                continue
            for i, code in enumerate(codes.split(";")):
                if code.strip().lower() in physical.get(xy, ()) or (
                    evidence == "Estimated" and xy in physical
                ):
                    continue
                yield point_feature(
                    f"osm-way-{way}-sign-{node}-{direction}-{i}",
                    location[0],
                    "sign",
                    code=code.strip(),
                    bearing=location[1],
                    direction=direction,
                    directionBasis="Estimated from roadway",
                    evidence=evidence,
                    appearance="Synthetic",
                    position="Estimated at the right edge of the approach",
                    osmId=way,
                    purpose="Speed limit inferred at mapped reduction"
                    if evidence == "Estimated"
                    else "Mapped way sign",
                    source=f"https://www.openstreetmap.org/way/{way}",
                )


def register_signs(context, boundary, spec):
    """Config maps a documented WGS84 GeoJSON export to its original property names."""
    if not all(spec.get(k) for k in ("key", "url", "terms", "id_field", "code_field")):
        raise ValueError("Sign register requires a cache key, source URL, terms, ID and code fields")
    collection = json.loads(context.fetch(spec["key"], spec["url"]).read_text())
    seen = set()
    for f in collection["features"]:
        if f["geometry"]["type"] != "Point":
            raise ValueError("Expected point geometry in the configured WGS84 sign register")
        xy = f["geometry"]["coordinates"][:2]
        if not boundary.covers(Point(xy)):
            continue
        p = f["properties"]
        key = str(p[spec["id_field"]])
        if key in seen:
            raise ValueError("Sign register must identify each face independently")
        seen.add(key)
        bearing = p.get(spec.get("bearing_field"))
        yield point_feature(
            "register-sign-" + key,
            xy,
            "sign",
            code=str(p[spec["code_field"]]),
            bearing=bearing,
            source=spec["url"],
            evidence="Observed",
            position="Surveyed sign face",
            appearance="Synthetic",
        )


def matched_faces(features, project):
    """Suppress a unique cross-source duplicate only when the sign face and orientation agree."""
    registered = [f for f in features if f["id"].startswith("register-sign-")]
    index = STRtree([Point(project(f["geometry"]["coordinates"])) for f in registered])
    matches = defaultdict(list)

    def numeric_code(f):
        return f["properties"]["code"].strip().upper().removeprefix("LT:")

    for f in features:
        if not registered or not f["id"].startswith("osm-") or f["properties"]["kind"] != "sign":
            continue
        bearing = f["properties"].get("bearing")
        if bearing is None:
            continue
        point = Point(project(f["geometry"]["coordinates"]))
        candidates = []
        for i in index.query(point, predicate="dwithin", distance=1.5):
            other = registered[i]
            angle = other["properties"].get("bearing")
            if (
                angle is not None
                and numeric_code(f) == numeric_code(other)
                and abs((bearing - angle + 180) % 360 - 180) <= 15
            ):
                candidates.append(i)
        if len(candidates) == 1:
            matches[candidates[0]].append(f)
    suppressed = set()
    for i, originals in matches.items():
        if len(originals) == 1:
            registered[i]["properties"]["corroboratingSource"] = originals[0]["properties"]["source"]
            suppressed.add(originals[0]["id"])
    return suppressed
