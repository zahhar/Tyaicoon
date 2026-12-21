# SPDX-License-Identifier: GPL-3.0-or-later
"""Compile reviewed public art against mapped points; inventory the remaining candidates."""

import math
from datetime import date
from math import cos, sin, tau

from shapely.geometry import Point, box, shape

from .architecture import Model

BRONZE = "#686453"
STONE = "#a29a8d"


def bust(m, s):
    h = s["pedestal_m"]
    if s.get("column"):
        m.cylinder([0, h / 2, 0], 0.16, 0.19, h, "#8c9290")
    else:
        m.box([0, h / 2, 0], [0.65, h, 0.57], STONE)
    m.sphere([0, h + 0.16, 0], [0.66, 0.38, 0.35], BRONZE)
    m.sphere([0, h + 0.5, 0], [0.31, 0.45, 0.32], BRONZE)
    if s.get("column"):
        m.sphere([0, h + 0.6, -0.04], [0.40, 0.34, 0.34], "#575349")


def marker(m, s):
    form = s["recipe"]
    if form == "stone":
        m.sphere([0, 0.54, 0], [1.36, 1.15, 0.83], "#87857d", 9)
    elif form == "stele":
        m.box([0, 0.91, 0], [0.82, 1.82, 0.31], STONE)
    elif form == "cross":
        m.box([0, 1.52, 0], [0.16, 3.04, 0.16], "#68615a")
        m.box([0, 2.18, 0], [1.36, 0.16, 0.16], "#68615a")
    elif form == "wall_plaque":
        m.box(s["center_m"], [0.48, 0.34, 0.06], "#786c59", yaw=s["yaw"])
    else:
        m.box([0, s["surface_offset_m"], 0], [0.46, 0.025, 0.46], "#bb9864")
        level = s["surface_offset_m"] + 0.019
        if s.get("footprints"):
            for x in (-0.085, 0.085):
                m.sphere([x, level, 0], [0.088, 0.022, 0.23], "#665e50")
        else:
            m.cylinder([0, level, 0], 0.13, 0.13, 0.012, "#876855", 16)


def granite_slab(m, s):
    m.box([0, 0.66, 0], [1.12, 1.32, 0.96], "#989989")
    profile = [[-1.28, 1.96], [-1.16, 1.44], [-0.65, 1.28], [0.95, 1.31], [1.14, 1.57]]
    vertices = [[x, y, z] for z in (-0.38, 0.38) for x, y in profile]
    n = len(profile)
    faces = [[0, i, i + 1] for i in range(1, n - 1)] + [[n, n + i + 1, n + i] for i in range(1, n - 1)]
    for i in range(n):
        j = (i + 1) % n
        faces.extend([[i, j, i + n], [j, j + n, i + n]])
    m.mesh(vertices, faces, "#9d8476")


def fieldstone_cairn(m, s):
    for k in range(5):
        count = 9 - 2 * k
        for i in range(count):
            angle = tau * (i + 0.33 * k) / count
            r = (4 - k) * 0.28
            m.sphere(
                [r * cos(angle), 0.25 + k * 0.36, r * sin(angle)],
                [0.66, 0.52, 0.62],
                ("#92887b", "#817b71", "#a3988a")[i % 3],
                8,
            )


FORMS = {k: marker for k in ("stone", "stele", "cross", "wall_plaque", "pavement")}
FORMS.update(bust=bust, paving_tile=marker, granite_slab=granite_slab, fieldstone_cairn=fieldstone_cairn)


def deck_art(model, spec, features, lon, lat, draw):
    axis, deck = (features.get(spec[k]) for k in ("deck_axis", "deck_outline"))
    if (
        not axis
        or not deck
        or axis["geometry"]["type"] != "LineString"
        or axis["properties"].get("structure") != "centerline"
        or axis["properties"]["kind"] != "bridge"
        or deck["properties"].get("structure") != "deck-outline"
        or not shape(deck["geometry"]).covers(Point(lon, lat))
        or not axis["properties"].get("name")
        or axis["properties"]["name"] != deck["properties"]["name"]
    ):
        raise ValueError(f"Monument {spec['id']} needs a matching bridge deck and axis")
    coords = axis["geometry"]["coordinates"]
    a, b = coords[0], coords[-1]
    dx = (b[0] - a[0]) * 111320 * math.cos(math.radians(lat))
    dz = (a[1] - b[1]) * 111132
    length = math.hypot(dx, dz)
    if not length:
        raise ValueError(f"Closed or degenerate deck axis for {spec['id']}")
    direction = 1 if dx >= 0 else -1
    draw(model, (0, 0), (-dz * direction / length, dx * direction / length))
    return deck["id"]


def compile_monuments(config, geography, buildings=None):
    features = {f["id"]: f for f in geography["features"]}
    points = {key: f for key, f in features.items() if f["properties"].get("public_art")}
    bounds = box(*config["bbox"])
    views, models = [], []
    ids = {
        view["id"] for group in ("landmarks", "street_views", "road_views") for view in config.get(group, [])
    }
    ids.add("overview")
    targets = set()
    supports = {f["id"]: shape(f["geometry"]) for f in (buildings or {}).get("features", [])}
    for spec in config["monuments"]:
        key, target = spec["id"], spec["target"]
        if key in ids or target in targets or target not in points:
            raise ValueError(f"Duplicate monument or missing mapped point: {key} / {target}")
        ids.add(key)
        targets.add(target)
        lon, lat = points[target]["geometry"]["coordinates"]
        camera = spec["camera"]
        heights = (camera["eye_height_m"], camera["target_height_m"])
        if not bounds.covers(Point(camera["eye"])) or not all(map(math.isfinite, heights)) or heights[0] <= 0:
            raise ValueError(f"Invalid approach camera for {key}")
        model = Model()
        view = dict(id=key, name=spec["name"], lon=lon, lat=lat, camera=camera)
        detail = dict(
            target=target,
            name=spec["name"],
            origin=[lon, lat],
            parts=model.parts,
            evidence=spec["estimated"],
            sources=spec["sources"],
            monument=dict(
                observed=spec["observed"], reviewed=date.fromisoformat(spec["reviewed"]).isoformat()
            ),
        )
        if not all([spec["estimated"], spec["observed"], spec["sources"]]):
            raise ValueError(f"Incomplete monument evidence for {key}")
        recipe = spec["recipe"]
        if recipe == "wall_plaque" and buildings is not None:
            wall = supports.get(spec["wall_target"])
            if wall is None or wall.boundary.distance(Point(lon, lat)) > 0.000025:
                raise ValueError(f"Missing nearby plaque support for {key}")
            detail["monument"]["support"] = spec["wall_target"]
        elif recipe == "wall_plaque":
            detail["monument"]["support"] = spec["wall_target"]
        from .city_defaults import MONUMENT

        if MONUMENT:
            if deck_id := MONUMENT(model, spec, features, lon, lat):
                view["monument_deck"] = detail["monument_deck"] = deck_id
        elif recipe in FORMS:
            FORMS[recipe](model, spec)
        else:
            raise ValueError(f"Unknown monument recipe for {key}: {recipe}")
        views.append(view)
        models.append(detail)
    return (
        models,
        views,
        dict(
            mapped_points=len(points), modeled_points=len(models), awaiting_review=len(points) - len(models)
        ),
    )
