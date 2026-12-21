# SPDX-License-Identifier: GPL-3.0-or-later
"""Generate facade details on explicitly evidenced street frontages."""

import json
import math

from shapely.geometry import Point, Polygon, shape
from shapely.geometry.polygon import orient

from .architecture import Model
from .landmark_next import _Side, _Surfaces
from .residential import courtyard_front, panel_front, residential_roof, timber_front
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon


class Wall:
    """Place detail in metres along a cadastral wall and outside its surface."""

    def __init__(self, model, start, end):
        self.model = model
        self.x, self.z = start
        dx, dz = end[0] - self.x, end[1] - self.z
        self.length = math.hypot(dx, dz)
        self.dx, self.dz = dx / self.length, dz / self.length
        self.yaw = -math.atan2(dz, dx)

    def box(self, at, y, width, height, depth, color, offset=0.05):
        self.model.box(
            [self.x + self.dx * at + self.dz * offset, y, self.z + self.dz * at - self.dx * offset],
            [width, height, depth],
            color,
            self.yaw,
        )


def _arch(wall, at, sill, width, spring, rise, color, offset):
    """Fill the rectangular opening and its elliptical head in one surface."""
    half = width / 2
    outline = [(-half, sill), (half, sill)]
    for step in range(13):
        angle = math.pi * step / 12
        outline.append((half * math.cos(angle), spring + rise * math.sin(angle)))
    vertices = [
        [wall.x + wall.dx * (at + u) + wall.dz * offset, y, wall.z + wall.dz * (at + u) - wall.dx * offset]
        for u, y in outline
    ]
    wall.model.mesh(vertices, [[0, i, i + 1] for i in range(1, len(vertices) - 1)], color)


def _ornate(wall, height, palace, principal=False):
    """Three historic storeys, with separate shop, piano nobile and attic registers."""
    length = wall.length
    wall_top = height * (0.85 if palace else 0.70)
    bay_count = 15 if principal and palace else max(1, round(length / 3.3))
    bay = length / bay_count
    stone = "#F6E8D0" if palace else "#E9CBAE"
    shadow = "#987F70"
    plinth = "#AF9583" if palace else "#A37665"
    glass = "#354A52"
    cornice_y = wall_top - 0.17
    shop_top = wall_top * 0.34
    piano_top = wall_top * 0.69

    wall.box(length / 2, shop_top / 2, length, shop_top, 0.24, plinth, 0.1)
    for i in range(1, 6):
        wall.box(length / 2, shop_top * i / 6, length, 0.06, 0.31, shadow, 0.15)
    for y, h, depth, color in [
        (shop_top, 0.24, 0.59, stone),
        (piano_top, 0.12, 0.34, stone),
        (cornice_y - 0.29, 0.22, 0.48, shadow),
        (cornice_y, 0.33, 0.86, stone),
    ]:
        wall.box(length / 2, y, length, h, depth, color, depth / 2 - 0.06)

    for i in range(bay_count):
        at = (i + 0.5) * bay
        width = bay * 0.70
        is_door = i == bay_count // 2
        sill = 0.08 if is_door else 0.33
        shop_h = shop_top - sill - 0.28
        wall.box(at, sill + shop_h / 2, width, shop_h, 0.16, glass, 0.35)
        wall.box(at, shop_top * 0.72, width, 0.11, 0.12, stone, 0.46)
        if is_door:
            wall.box(at, sill + shop_h / 2, 0.13, shop_h, 0.12, stone, 0.46)

        sill = shop_top + 0.32
        spring = piano_top - 0.74
        rise = min(0.52, width / 3)
        _arch(wall, at, sill - 0.12, width * 0.98, spring, rise + 0.22, stone, 0.24)
        _arch(wall, at, sill, width * 0.74, spring, rise, glass, 0.29)
        wall.box(at, spring - 0.03, width * 0.74, 0.10, 0.10, stone, 0.33)
        wall.box(at, sill - 0.11, width + 0.18, 0.17, 0.52, stone, 0.27)
        wall.box(at, spring + rise + 0.13, min(0.36, bay * 0.15), 0.31, 0.26, stone, 0.29)
        upper_h = max(0.32, cornice_y - piano_top - 0.72)
        upper_y = piano_top + 0.17 + upper_h / 2
        wall.box(at, upper_y, width * 0.67, upper_h, 0.16, glass, 0.16)
        wall.box(at, upper_y + upper_h / 2, width * 0.89, 0.17, 0.38, stone, 0.22)
        wall.box(at, upper_y, 0.10, upper_h, 0.09, stone, 0.27)
    for i in range(bay_count * 2):
        wall.box((i + 0.5) * bay / 2, cornice_y - 0.33, min(0.38, bay / 3), 0.24, 0.46, stone, 0.28)

    if length < 7:
        return
    pilasters = [0.35, length - 0.35]
    if principal:
        pilasters.extend([length / 2 - 1.53 * bay, length / 2 + 1.53 * bay])
    for at in pilasters:
        shaft = cornice_y - shop_top - 0.42
        wall.box(at, shop_top + shaft / 2 + 0.12, 0.53, shaft, 0.46, stone, 0.23)
        wall.box(at, cornice_y - 0.49, 0.83, 0.28, 0.64, stone, 0.32)
    if principal and palace:
        # A shallow hip rises inward from the photographed green street roof edge.
        # Only the historic front range is reconstructed; the retail addition stays flat.
        depth = min(14.0, length * 0.30)
        section = [
            (0.22, -0.15, wall_top),
            (length - 0.22, -0.15, wall_top),
            (length - 0.22, -depth, wall_top),
            (0.22, -depth, wall_top),
            (depth / 2, -depth / 2, height - 0.22),
            (length - depth / 2, -depth / 2, height - 0.22),
        ]
        roof = [
            [wall.x + wall.dx * u + wall.dz * offset, y, wall.z + wall.dz * u - wall.dx * offset]
            for u, offset, y in section
        ]
        wall.model.mesh(roof, [[0, 1, 5], [0, 5, 4], [1, 2, 5], [2, 3, 4], [2, 4, 5], [3, 0, 4]], "#749B88")
        at = length / 2
        wall.box(at, wall_top + 0.17, bay * 3.15, 0.34, 0.84, stone, 0.16)
        wall.box(at, wall_top + 0.46, bay * 2.45, 0.34, 0.72, "#CFBDA1", 0.13)
        _arch(wall, at, wall_top + 0.48, bay * 1.84, wall_top + 0.78, height - wall_top - 0.78, stone, 0.52)
        _arch(
            wall, at, wall_top + 0.48, bay * 1.55, wall_top + 0.73, height - wall_top - 0.90, "#C7AD91", 0.55
        )
        _arch(wall, at, wall_top + 0.54, 0.52, wall_top + 0.75, 0.23, glass, 0.59)


def _masonry(wall, height, floors):
    length = wall.length
    floor = height / floors
    trim = "#C1AE92"
    bays = max(1, round(length / 4))
    bay = length / bays
    wall.box(length / 2, 0.30, length, 0.60, 0.22, "#918578")
    wall.box(length / 2, height - 0.24, length, 0.15, 0.58, trim)
    for i in range(bays):
        at = (i + 0.5) * bay
        for level in range(floors):
            y = floor * (level + 0.52)
            opening = floor * (0.68 if level == 0 else 0.55)
            wall.box(at, y, bay * 0.57, opening, 0.12, "#43565A", 0.12)
            wall.box(at, y, 0.10, opening, 0.08, trim, 0.22)


def _commercial(wall, height, floors, retail):
    length = wall.length
    floor = height / floors
    bay_count = max(1, round(length / (4.8 if retail else 2.8)))
    bay = length / bay_count
    for level in range(floors):
        y = floor * (level + 0.51)
        if retail and level > 0:
            wall.box(length / 2, y, length, floor * 0.71, 0.19, "#A7927A")
            wall.box(length / 2, y - floor * 0.34, length, 0.21, 0.28, "#796E64")
        else:
            for i in range(bay_count):
                color = ["#53828A", "#638D95", "#4E717E"][(level + i // 2) % 3]
                wall.box((i + 0.5) * bay, y, max(0.1, bay - 0.15), floor * 0.86, 0.18, color)
        wall.box(length / 2, (level + 1) * floor - 0.15, length, 0.28, 0.31, "#BCC3BD")


def _secondary_elevations(model, parcel, drawn, height, floors):
    """Illustrative openings on returns and court walls outside the reviewed fronts."""
    surfaces = _Surfaces()
    for ring in [parcel.exterior, *parcel.interiors]:
        points = list(ring.coords)
        for index, (a, b) in enumerate(zip(points, points[1:])):
            if (ring == parcel.exterior and index in drawn) or math.dist(a, b) < 3.2:
                continue
            wall = _Side(a, b)
            bays = max(1, round(wall.length / 3.6))
            storey = height / floors
            for floor in range(floors):
                sill = (floor + 0.23) * storey
                head = (floor + 0.79) * storey
                for bay in range(bays):
                    left, right = (bay + 0.27) / bays, (bay + 0.73) / bays
                    surfaces.wall(wall, left, right, sill, head, "#637574", 0.09)
                    surfaces.wall(wall, left, right, head - 0.12, head, "#465859", 0.11)
                    surfaces.wall(wall, (bay + 0.49) / bays, (bay + 0.52) / bays, sill, head, "#b6b3a5", 0.12)
                    surfaces.wall(
                        wall, left - 0.02 / bays, right + 0.02 / bays, sill - 0.09, sill, "#c8bdab", 0.13
                    )
            surfaces.wall(wall, 0, 1, 0.08, 0.35, "#928c81", 0.08)
    surfaces.finish(model)


def _clock_turret(model, centre, base, spec):
    """Add a small square rooftop clock with two plaster stages and a metal cap."""
    from .clock_face import _clock

    x, z = centre
    width, rise = spec["width_m"], spec["rise_m"]
    if width <= 0 or rise < 1.6 * width:
        raise ValueError("Check clock turret proportions")
    yaw = -math.radians(spec["bearing_deg"])
    top = base + rise
    stone, trim, metal = spec["wall_color"], spec["trim_color"], spec["roof_color"]
    model.box([x, base + rise / 2, z], [width, rise, width], stone, yaw=yaw)
    for t in (0.05, 0.58, 0.63, 0.97):
        model.box([x, base + t * rise, z], [width + 0.43, 0.26, width + 0.43], trim, yaw=yaw)
    for i in range(4):
        angle = -yaw + i * math.pi / 2
        dx, dz = math.cos(angle), math.sin(angle)
        normal = width / 2
        for sign in (-1, 1):
            u = sign * (normal - 0.23)
            model.box(
                [x + normal * dx - u * dz, base + rise / 2, z + normal * dz + u * dx],
                [0.26, rise, 0.36],
                trim,
                yaw=-angle,
            )
        model.box(
            [x + normal * dx, base + 0.41 * rise, z + normal * dz],
            [0.14, 0.27 * rise, width * 0.31],
            "#55514a",
            yaw=-angle,
        )
        _clock(model, angle, normal, base + 0.80 * rise, width * 0.247, centre)
    model.cylinder([x, top + 0.57, z], 0.59, (width + 0.46) / math.sqrt(2), 1.14, metal, 4, yaw + math.pi / 4)
    model.cylinder([x, top + 1.23, z], 0.23, 0.6, 0.22, metal, 8)
    model.beam([x, top + 1.3, z], [x, top + 3.1, z], 0.073, "#504a40", 6)
    model.sphere([x, top + 1.75, z], [0.28, 0.28, 0.28], "#b19245", 10)
    model.box([x, top + 2.67, z], [1.32, 0.19, 0.09], "#776137", yaw=yaw)


def compile_streetscapes(context, buildings):
    catalog = context.config.get("streetscapes_file")
    if not catalog:
        return []
    specs = json.loads(context.reference(catalog).read_text())
    features = {feature["id"]: feature for feature in buildings["features"]}
    _, south, _, north = context.bbox
    scale_x = metres_per_degree_lon((north + south) / 2)
    results = []
    assigned = set()
    for spec in specs["frontages"]:
        target = spec["target"]
        if target in assigned or target not in features:
            raise ValueError(f"Expected a unique mapped frontage for {target}.")
        assigned.add(target)
        feature = features[target]
        footprint = shape(feature["geometry"])
        lon, lat = footprint.centroid.coords[0]

        def local(boundary):
            return [((x - lon) * scale_x, (lat - y) * METRES_PER_DEGREE_LAT) for x, y in boundary.coords]

        parcel = orient(Polygon(local(footprint.exterior), [local(r) for r in footprint.interiors]), sign=1)
        ring = parcel.exterior
        properties = feature["properties"]
        height = properties["height_m"]
        floors = properties.get("floors") or spec["display_floors"]
        model = Model()
        style = spec["variant"]
        eaves = spec.get("eaves_m", height * 0.74)
        if style in {"timber", "courtyard"}:
            residential_roof(
                model,
                parcel,
                eaves,
                spec.get("roof_rise_m", height - eaves),
                spec["roof_color"],
                gable=style == "timber",
            )
        drawn = set()
        for front in [spec, *spec.get("additional_fronts", [])]:
            toward = math.radians(front["facing_deg"])
            nx, nz = math.sin(toward), -math.cos(toward)
            extent = max(x * nx + z * nz for x, z in ring.coords)
            for i, (start, end) in enumerate(zip(ring.coords, list(ring.coords)[1:])):
                if i in drawn or math.dist(start, end) < 1:
                    continue
                wall = Wall(model, start, end)
                mid = ((start[0] + end[0]) * nx + (start[1] + end[1]) * nz) / 2
                if wall.dz * nx - wall.dx * nz < 0.32 or extent - mid > front["depth_m"]:
                    continue
                drawn.add(i)
                if style == "concrete-panels":
                    panel_front(wall, height, floors)
                elif style == "timber":
                    timber_front(wall, eaves, floors, spec["shutter_color"])
                elif style == "courtyard":
                    courtyard_front(wall, eaves, floors)
                elif style == "ornamented":
                    palace = spec.get("silhouette") == "curved-pediment"
                    _ornate(wall, height, palace, principal=palace and front is spec and wall.length > 40)
                elif style == "interwar":
                    _masonry(wall, height, floors)
                else:
                    _commercial(wall, height, floors, style == "retail")
        if style == "courtyard":
            for courtyard in parcel.interiors:
                points = list(courtyard.coords)
                for start, end in zip(points, points[1:]):
                    if math.dist(start, end) >= 3:
                        courtyard_front(Wall(model, start, end), eaves, floors)
        if spec.get("secondary_elevations"):
            wall_top = height * (
                0.85 if spec.get("silhouette") else 0.70 if properties.get("roof_shape") == "hipped" else 1
            )
            _secondary_elevations(model, parcel, drawn, wall_top, floors)
        if turret := spec.get("clock_turret"):
            tx, ty = turret["centre"]
            centre = ((tx - lon) * scale_x, (lat - ty) * METRES_PER_DEGREE_LAT)
            if not parcel.contains(Point(centre)):
                raise ValueError(f"Clock outside mapped host {target}")
            _clock_turret(model, centre, height, turret)
        if not drawn:
            raise ValueError(f"No street-facing cadastral edge for {target}.")
        results.append(
            dict(
                target=target,
                name=properties.get("name") or spec["name"],
                origin=[round(lon, 10), round(lat, 10)],
                overlay=True,
                family=spec["family"],
                variant=spec["variant"],
                body_color=spec["body_color"],
                parts=model.parts,
                evidence=spec["evidence"],
                sources=[specs["sources"][key] for key in spec["sources"]]
                + [{"name": "Mapped building or address", "url": spec["map"]}],
            )
        )
        if spec.get("secondary_elevations"):
            results[-1]["evidence"] += " Window positions on other exposed walls are illustrative."
        if style in {"timber", "courtyard"}:
            results[-1]["massing_height_m"] = round(eaves, 4)
        if spec.get("silhouette") == "curved-pediment":
            results[-1]["massing_height_m"] = round(height * 0.85, 4)
    return results
