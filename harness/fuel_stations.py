# SPDX-License-Identifier: GPL-3.0-or-later
"""Compile one low-detail forecourt recipe from the city's mapped stations and visual profiles."""

import json
import math
from pathlib import Path

from shapely.geometry import Point, Polygon, shape
from shapely.geometry.polygon import orient

from .architecture import Model
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon


def load_catalog(path):
    path = Path(path)
    profile = json.loads(path.read_text())
    inventory = json.loads((path.parent / profile["inventory"]).read_text())
    return profile, inventory


def inside(bbox, row):
    x, y = row["origin"]
    w, s, e, n = bbox
    return w <= x <= e and s <= y <= n


def station_id(row):
    return "fuel-" + row["osm"].replace("/", "-")


def _canopy(row, profile, host):
    """Use a sparse single outline in east/south metres. Leave compound sites for review."""
    if not profile.get("outline_canopies") or row["placement"] != "fuel-building":
        return None
    ring = row.get("outline")
    if host:
        geometry = host["geometry"]
        if geometry["type"] != "Polygon" or len(geometry["coordinates"]) != 1:
            return None
        ring = geometry["coordinates"][0]
    if not ring:
        return None
    lon, lat = row["origin"]
    sx = metres_per_degree_lon(lat)
    polygon = Polygon([((x - lon) * sx, (lat - y) * METRES_PER_DEGREE_LAT) for x, y in ring])
    if not polygon.is_valid or polygon.is_empty:
        raise ValueError(f"Invalid canopy outline for {row['osm']}")
    if polygon.area < .60 * row["length"] * row["width"]:
        return orient(polygon, sign=1)


def _slab(model, polygon, colors, network, roof):
    from .landmark_next import _Surfaces

    surface = _Surfaces()
    ring = list(polygon.exterior.coords)[:-1]
    surface.prism(ring, roof - .46, roof - .29, colors["stripe"], colors["stripe"])
    surface.prism(ring, roof - .29, roof + .41, colors["fascia"], colors["cap"])
    surface.finish(model)
    if colors.get("source"):
        # The outward normal of the longest edge of the oriented footprint.
        a, b = max(zip(ring, ring[1:] + ring[:1]), key=lambda edge: math.dist(*edge))
        d = math.dist(a, b)
        nx, nz = (b[1] - a[1]) / d, (a[0] - b[0]) / d
        center = [(a[0] + b[0])/2 + nx*.43, roof+.04, (a[1] + b[1])/2 + nz*.43]
        model.parts.append(dict(kind="fascia-letters", text=network.upper(), height=.59,
                                color="#ffffff", center=center, yaw=math.atan2(nx, nz)))


def forecourt(row, profile, snapshot, *, apron=False, host=None):
    colors = profile["networks"].get(row["network"]) or profile["neutral"]
    model = Model()
    l, w = row["length"], row["width"]
    yaw = row["yaw"]
    cos, sin = math.cos(yaw), math.sin(yaw)

    def position(x, y, z):
        return (x * cos + z * sin, y, -x * sin + z * cos)

    def block(x, y, z, length, height, width, color):
        model.box(position(x, y, z), (length, height, width), color, yaw)

    if apron:
        block(0, -0.12, 0, l + 4, 0.45, w + 4, "#878987")
    # A mapped fuel building can combine the shop and the filling lanes in one roof outline.
    outline = _canopy(row, profile, host)
    shop = outline is None and row["placement"] == "fuel-building" and w >= 11
    back = w * 0.32 if shop else 0
    lane_z = -back / 2
    roof = 4.9
    if outline is not None:
        _slab(model, outline, colors, row["network"], roof)
    else:
        block(0, roof, 0, l, 0.82, w, colors["fascia"])
        block(0, roof - 0.38, 0, l + 0.06, 0.17, w + 0.06, colors["stripe"])
        block(0, roof + 0.43, 0, l - 0.1, 0.10, w - 0.1, colors["cap"])
        if colors.get("source"):
            label = row["network"].upper()
            for side in (-1, 1):
                model.parts.append(
                    dict(
                        kind="fascia-letters",
                        text=label,
                        height=0.59,
                        color="#ffffff",
                        center=[round(v, 4) for v in position(0, roof + 0.04, side * (w / 2 + 0.012))],
                        yaw=round(yaw + (math.pi if side == -1 else 0), 5),
                    )
                )
    if shop:
        shop_z = (w - back) / 2
        block(0, 2.26, shop_z, l * 0.91, 4.52, back, "#d6d1c7")
        block(0, 1.8, shop_z - back / 2 - 0.025, l * 0.74, 1.8, 0.10, "#47656c")
    count = 3 if l >= 27 else 2 if l >= 11 else 1
    for i in range(count):
        x = l * ((i + 0.5) / count - 0.5)
        if outline is not None:
            # Fit the island and support together inside the mapped roof.
            def fits(z):
                corners = [position(x+dx, 0, z+dz)[::2] for dx, dz in
                           ((-1,-2.5), (1,-2.5), (1,2.5), (-1,2.5))]
                return outline.covers(Polygon(corners))

            lane_z = next((z for n in range(math.ceil(w/2)+1) for z in (n,-n) if fits(z)), None)
            if lane_z is None:
                continue
        block(x, 0.18, lane_z, 1.8, 0.36, min(5, w * 0.52), "#adafa8")
        block(x, 2.45, lane_z + 0.7, 0.45, 4.6, 0.48, "#ced4d2")
        block(x, 1.27, lane_z - 0.65, 1.02, 1.88, 0.70, colors["fascia"])
        block(x, 1.65, lane_z - 0.65, 1.06, 0.56, 0.74, "#26363b")
        block(x, 1.73, lane_z - 1.025, 0.48, 0.22, 0.04, "#b8d3c7")
        model.beam(
            position(x + 0.48, 1.73, lane_z - 0.63),
            position(x + 0.7, 0.61, lane_z - 0.64),
            0.055,
            "#333940",
            5,
        )
        model.beam(
            position(x + 0.7, 0.61, lane_z - 0.64),
            position(x + 0.49, 1.30, lane_z - 0.81),
            0.055,
            "#333940",
            5,
        )
    # A price pylon on an outer corner; bands read at game scale without inventing retail prices.
    px, pz = l * 0.38, -w / 2 - 1.1
    block(px, 3.35, pz, 1.75, 6.7, 0.52, colors["fascia"])
    block(px, 4.05, pz, 1.78, 2.32, 0.55, "#26363b")
    for y in (3.36, 4.02, 4.68):
        block(px + 0.25, y, pz, 0.9, 0.15, 0.58, "#e8e5cd")
    block(px, 6.01, pz, 1.80, 0.38, 0.56, colors["stripe"])
    refs = ["https://www.openstreetmap.org/" + row["osm"]]
    if row.get("host") and row["host"] != row["osm"]:
        refs.append("https://www.openstreetmap.org/" + row["host"])
    if row.get("network_source"):
        refs.append(row["network_source"])
    if colors.get("source"):
        refs.append(colors["source"])
    return dict(
        name=row["name"],
        target=station_id(row),
        origin=row["origin"],
        parts=model.parts,
        sources=refs,
        evidence=f"OSM {snapshot}. {row['placement']}. Estimated clearance, pumps and pylon; synthetic colours.",
        fuel_station=dict(network=row["network"], address=row["address"], placement=row["placement"],
                          **({"canopy": "mapped-outline"} if outline is not None else {})),
    )


def compile_stations(scene, profile, inventory, architecture):
    stations = [r for r in inventory["stations"] if inside(scene["bbox"], r)]
    if not stations:
        return
    buildings = scene["buildings"]["features"]
    by_url = {
        f["properties"].get(k): f for f in buildings for k in ("footprint_source", "osm_attribute_reference")
    }
    reserved = {s["target"] for s in architecture}
    views, conflicts = [], []
    for row in stations:
        key = station_id(row)
        host = by_url.get("https://www.openstreetmap.org/" + row.get("host", ""))
        spec = forecourt(row, profile, inventory["osm_snapshot"], host=host)
        if host:
            if host["id"] in reserved:
                conflicts.append(key)
                continue
            spec["target"] = host["id"]
        else:
            point = Point(row["origin"])
            if any(shape(f["geometry"]).covers(point) for f in buildings):
                conflicts.append(key)
                continue
            scene["geography"]["features"].append(
                dict(
                    type="Feature",
                    id=key,
                    geometry=dict(type="Point", coordinates=row["origin"]),
                    properties=dict(kind="fuel_station", name=spec["name"], sourceUrl=spec["sources"][0]),
                )
            )
        reserved.add(spec["target"])
        architecture.append(spec)
        # Camera on the open (pump) side, clear of the shop under a combined roof.
        yaw = row["yaw"]
        distance = max(31, 0.75 * row["length"] + row["width"])
        dx = distance * (0.52 * math.cos(yaw) - math.sin(yaw))
        dz = distance * (-0.52 * math.sin(yaw) - math.cos(yaw))
        lon, lat = row["origin"]
        views.append(
            dict(
                id=key,
                name=f"{row['network']} · {row['address'] or row['name']}",
                lon=lon,
                lat=lat,
                camera=dict(
                    offset=[round(dx, 2), round(distance * 0.28, 2), round(dz, 2)],
                    target_height_m=2.6,
                    min_distance_m=4,
                ),
            )
        )
    scene["fuel_views"] = views
    scene["metrics"]["fuel_stations"] = dict(
        mapped=len(stations),
        rendered=len(views),
        conflicting_hosts=conflicts,
        osm_snapshot=inventory["osm_snapshot"],
        profile_review=profile["reviewed"],
        input_sha256={s["key"]: s["sha256"] for s in inventory["sources"]},
    )
