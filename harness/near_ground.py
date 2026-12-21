# SPDX-License-Identifier: GPL-3.0-or-later
"""Near-ground class maps: one compact surface-class grid per tile of a tiled scene (docs/FIELDWORK.md).

A stage of the district build, run on a version 3 bundle after `./city municipal export-tiles` and `./city municipal base`:

    ./city municipal near-ground city --area district [--bundle generated/city-tiles]

For every selected leaf tile it writes `near-ground/ng-<column>_<row>-<hash>.bin` and one `near-ground/index.json`
into the bundle. The game reads them only with `?ground=2`; the scene manifest and the tiles are not changed.

Each 2 m cell carries a class (low 4 bits) and its evidence status (bits 6-7): observed where a mapped land-cover
parcel says what the surface is, derived where the orthophoto colour and the land use decide, estimated where a
rule filled it (orthophoto shadow, tree canopy, unresolved), reserved under buildings, carriageways and paths (their
own geometry covers it; the cell holds the nearest ground class so that edges blend). A second, 8 m grid carries the
orthophoto's low-frequency colour as a ratio to the class's reference colour, so that every yard keeps its tone.

Inputs are all inside the bundle (tiles, base vectors, the derived orthophoto WebPs with their SHA-256), so the stage
is offline and a rebuild from the same bundle is byte-identical.
"""

from . import city_defaults as defaults
import hashlib
import json
import math
import struct
import zlib
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
from .geo import METRES_PER_DEGREE_LAT as METRES_LAT, LocalFrame

ROOT = Path(__file__).absolute().parents[1]
CONFIG = ROOT / "configs" / "near-ground.json"
MAGIC = b"NGC1"
HEADER = struct.Struct("<4sBBHHBBff")  # magic, version, cell_m, n, tint_n, tint_cell_m, reserved, x0, z0
RESERVED, OBSERVED, DERIVED, ESTIMATED = 0, 1, 2, 3
# Where a ground cell's class came from (per-tile fill statistics in index.json).
SOURCES = {
    1: "mapped",
    2: "derived_sunlit",
    3: "estimated_photo",
    4: "filled_under_shadow",
    5: "filled_other",
    6: "prior",
}
# Road surface widths when a feature carries none (metres; estimates, as harness/land_cover.py uses for paths).
ROAD_WIDTH = {
    "motorway": 14,
    "trunk": 14,
    "primary": 12,
    "secondary": 10,
    "tertiary": 8,
    "residential": 6,
    "unclassified": 6,
    "living_street": 5,
    "service": 4,
    "track": 3,
}
OTHER_WIDTH = {"path": 2.0, "rail": 3.2, "platform": 2.4, "crossing": 3.0}
BALLAST_HALF_M = 2.6  # ballast bed each side of a rail centre line (estimate)
WATER_EDGE_M = 3.0  # wet bank strip beyond a water outline (estimate)
CONTENT_MARGIN_M = 30.0  # tile ground beyond its content bounds that still gets classes
COURT_MARGIN_M = 120.0  # enclosure is judged this far around a tile
COURT_GATE_CELLS = (
    2  # gaps between footprints up to 8 m (a gate, a passage) are closed when judging enclosure
)
AIRFIELD_PAINT_RATIO = 1.5  # photo luminance over the class reference above which an airfield cell is paint (estimate)
MIN_PATCH_CELLS = (
    10  # smallest derived patch kept: 40 m2 (estimate; smaller ones take their neighbours' class)
)
NEAR_BUILDING_CELLS = (
    4  # pale grey within 8 m of a tall footprint may be a leaning roof or a lit wall in the photo
)
SUNLIT_VALUE = 0.6  # photo value above which a cell is lit whatever the shadow prediction says (estimate)
TALL_BUILDING_M = 20.0  # height from which a block's roof visibly leans in the photograph (estimate)


def load_config(path=CONFIG):
    config = json.loads(Path(path).read_text())
    ids = {c["name"]: c["id"] for c in config["classes"]}
    return config, ids


def srgb_to_linear(c):
    c = np.asarray(c, dtype=np.float64)
    return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)


def hex_rgb(value):
    return [int(value[i : i + 2], 16) / 255 for i in (1, 3, 5)]


class Frame(LocalFrame):
    """The bundle's city frame (geo.LocalFrame); project takes an array of [lon, lat] and returns one of [x, z]."""

    def project(self, coords):
        a = np.asarray(coords, dtype=np.float64)
        return np.stack([(a[:, 0] - self.lon0) * self.metres_lon, (self.lat0 - a[:, 1]) * METRES_LAT], axis=1)


class Grid:
    """A square cell grid over a tile rectangle plus one cell of margin on each side."""

    def __init__(self, x0, z0, cell, n):
        self.x0, self.z0, self.cell, self.n = x0, z0, cell, n

    def pixels(self, xz):
        return [((x - self.x0) / self.cell, (z - self.z0) / self.cell) for x, z in xz]

    def centres(self):
        c = self.x0 + (np.arange(self.n) + 0.5) * self.cell
        r = self.z0 + (np.arange(self.n) + 0.5) * self.cell
        return np.meshgrid(c, r)


def _rings(geometry):
    t = geometry["type"]
    if t == "Polygon":
        return [geometry["coordinates"]]
    if t == "MultiPolygon":
        return geometry["coordinates"]
    return []


def fill_polygons(grid, frame, geometries, value=1):
    """Even-odd fill of WGS84 polygons (holes included) into a uint8 mask at cell resolution."""
    image = Image.new("L", (grid.n, grid.n), 0)
    for geometry in geometries:
        for rings in _rings(geometry):
            ring_image = Image.new("1", (grid.n, grid.n), 0)
            draw = ImageDraw.Draw(ring_image)
            for k, ring in enumerate(rings):
                if len(ring) < 3:
                    continue
                draw.polygon(grid.pixels(frame.project(ring)), fill=0 if k else 1)
            image.paste(value, mask=ring_image)
    return np.asarray(image, dtype=np.uint8)


def stroke_lines(grid, frame, lines, widths):
    image = Image.new("L", (grid.n, grid.n), 0)
    draw = ImageDraw.Draw(image)
    for coords, width in zip(lines, widths):
        if len(coords) < 2:
            continue
        points = grid.pixels(frame.project(coords))
        w = max(1, int(round(width / grid.cell)))
        draw.line(points, fill=1, width=w, joint="curve")
    return np.asarray(image, dtype=np.uint8)


def _flat_rings(flat, x0, z0):
    x = z = 0
    out = []
    for i in range(0, len(flat), 2):
        x += flat[i]
        z += flat[i + 1]
        out.append((x + x0, z + z0))
    return out


def base_context(base, grid):
    """Land use (residential, industrial, commercial, farm) and green (forest, scrub, park, grass, cemetery) per cell."""
    bx0, bz0 = base["rect"][0], base["rect"][1]
    gx0, gz0 = grid.x0, grid.z0
    gx1, gz1 = gx0 + grid.n * grid.cell, gz0 + grid.n * grid.cell
    layers = {}
    for layer in ("landuse", "green"):
        for cls, rings in base.get(layer, []):
            pts = [_flat_rings(r, bx0, bz0) for r in rings]
            if not pts or not pts[0]:
                continue
            xs = [p[0] for p in pts[0]]
            zs = [p[1] for p in pts[0]]
            if max(xs) < gx0 or min(xs) > gx1 or max(zs) < gz0 or min(zs) > gz1:
                continue
            image = Image.new("1", (grid.n, grid.n), 0)
            draw = ImageDraw.Draw(image)
            for k, ring in enumerate(pts):
                if len(ring) >= 3:
                    draw.polygon(
                        [((x - gx0) / grid.cell, (z - gz0) / grid.cell) for x, z in ring], fill=0 if k else 1
                    )
            mask = np.asarray(image, dtype=bool)
            layers.setdefault(cls, np.zeros((grid.n, grid.n), bool))
            layers[cls] |= mask
    return layers


class Orthophoto:
    """The bundle's derived orthophoto tiles (ground-imagery WebPs), sampled at city-frame points."""

    def __init__(self, bundle, imagery):
        self.bundle, self.tiles, self.cache, self.used = Path(bundle), imagery.get("tiles", []), {}, {}

    def _image(self, tile):
        if tile["file"] not in self.cache:
            data = (self.bundle / tile["file"]).read_bytes()
            if hashlib.sha256(data).hexdigest() != tile["sha256"]:
                raise ValueError(f"Orthophoto tile {tile['file']} does not match its recorded SHA-256")
            from io import BytesIO

            image = Image.open(BytesIO(data)).convert("RGBA")
            self.cache[tile["file"]] = np.asarray(image, dtype=np.float32) / 255.0
            self.used[tile["file"]] = tile["sha256"]
        return self.cache[tile["file"]]

    def sample(self, xs, zs):
        """Bilinear sRGB RGBA (0..1) at points; alpha 0 where no imagery covers a point."""
        out = np.zeros(xs.shape + (4,), np.float32)
        for tile in self.tiles:
            x0, z0, x1, z1 = tile["rect"]
            inside = (xs >= x0) & (xs < x1) & (zs >= z0) & (zs < z1)
            if not inside.any():
                continue
            image = self._image(tile)
            h, w = image.shape[:2]
            u = (xs[inside] - x0) / (x1 - x0) * w - 0.5
            v = (zs[inside] - z0) / (z1 - z0) * h - 0.5
            i0 = np.clip(np.floor(u).astype(int), 0, w - 2)
            j0 = np.clip(np.floor(v).astype(int), 0, h - 2)
            fu = np.clip(u - i0, 0, 1)[:, None]
            fv = np.clip(v - j0, 0, 1)[:, None]
            a = image[j0, i0] * (1 - fu) + image[j0, i0 + 1] * fu
            b = image[j0 + 1, i0] * (1 - fu) + image[j0 + 1, i0 + 1] * fu
            out[inside] = a * (1 - fv) + b * fv
        return out


def is_shadow(rgb):
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    v = np.maximum(np.maximum(r, g), b)
    return (v < 0.15) | ((v < 0.36) & (b >= r * 1.02) & (b >= g * 0.9))


def occluder_heights(grid, frame, buildings, trees):
    """Height above ground (m) per cell of the things that cast shadows: building footprints at their height, tree
    crowns as discs at the tree's height (crown base ignored, a conservative over-estimate of the shadow)."""
    image = Image.new("F", (grid.n, grid.n), 0.0)
    draw = ImageDraw.Draw(image)
    for feature in buildings:
        h = float(feature.get("properties", {}).get("height_m") or 0)
        if h <= 0:
            continue
        for rings in _rings(feature["geometry"]):
            if len(rings[0]) >= 3:
                draw.polygon(grid.pixels(frame.project(rings[0])), fill=h)
    heights = np.asarray(image, dtype=np.float32).copy()
    if trees:
        xz = frame.project([t["geometry"]["coordinates"] for t in trees])
        for (x, z), t in zip(xz, trees):
            p = t.get("properties", {})
            h, r = float(p.get("height_m") or 0), float(p.get("crown_diameter_m") or 0) / 2
            if h <= 0 or r <= 0:
                continue
            ci, cj = (x - grid.x0) / grid.cell, (z - grid.z0) / grid.cell
            rr = r / grid.cell
            i0, i1 = max(0, int(ci - rr)), min(grid.n, int(ci + rr) + 2)
            j0, j1 = max(0, int(cj - rr)), min(grid.n, int(cj + rr) + 2)
            if i0 >= i1 or j0 >= j1:
                continue
            jj, ii = np.mgrid[j0:j1, i0:i1]
            disc = (ii + 0.5 - ci) ** 2 + (jj + 0.5 - cj) ** 2 <= rr * rr
            block = heights[j0:j1, i0:i1]
            block[disc] = np.maximum(block[disc], h)
    return heights


def cast_shadow(heights, cell, azimuth_deg, elevation_deg, max_m=90.0):
    """Cells in the cast shadow of `heights` for a sun at azimuth (from north, clockwise) and elevation, excluding the
    occluders' own cells. Swept in whole-cell steps away from the sun."""
    a = math.radians(azimuth_deg + 180.0)  # shadow direction
    dx, dz = math.sin(a), -math.cos(a)  # grid x east, z south
    drop = cell * math.tan(math.radians(elevation_deg))
    n = heights.shape[0]
    shadow = np.zeros_like(heights, dtype=bool)
    top = float(heights.max())
    steps = int(min(max_m, top / max(drop, 1e-3) * cell) / cell) + 1
    for s in range(1, steps + 1):
        oi, oj = int(round(dx * s)), int(round(dz * s))
        need = s * drop
        if need >= top:
            break
        shifted = np.zeros_like(heights)
        si0, si1 = max(0, oi), min(n, n + oi)
        sj0, sj1 = max(0, oj), min(n, n + oj)
        shifted[sj0:sj1, si0:si1] = heights[sj0 - oj : sj1 - oj, si0 - oi : si1 - oi]
        shadow |= shifted > need
    return shadow & (heights <= 0)


def estimate_sun(value, heights, cell, default=(165.0, 50.0)):
    """The photograph's sun (azimuth, elevation, contrast): the candidate whose predicted cast shadow is darkest
    against the open ground around it. Falls back to `default` when the contrast is weak (few occluders)."""
    open_ground = heights <= 0
    if (heights > 0).sum() < 200:
        return default + (0.0,)
    best = None
    for elevation in (40.0, 50.0, 60.0):
        for azimuth in range(90, 271, 15):
            shade = cast_shadow(heights, cell, azimuth, elevation)
            if shade.sum() < 100:
                continue
            lit = open_ground & ~shade
            contrast = float(value[lit].mean() - value[shade].mean())
            if best is None or contrast > best[2]:
                best = (float(azimuth), elevation, contrast)
    if best is None or best[2] < 0.03:
        return default + (best[2] if best else 0.0,)
    return best


def classify_photo(rgb, context, ids, shadow=None, near_building=None, dense=None):
    """Class and status per cell from orthophoto colour and land use. -1: unresolved (shadow or no imagery).

    `shadow` (cells in the photograph's cast shadow, predicted from occluder heights or seen as dark) decides no class
    except vegetation recognised by chromaticity (colour with brightness removed). Without it (the first pass) only
    very dark or blue-cast pixels are shadow. `near_building`: cells beside a footprint, where a pale grey pixel is
    more likely a leaning roof or wall in the photograph than concrete."""
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    v = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    s = np.where(v > 0, (v - mn) / np.maximum(v, 1e-6), 0)
    exg = 2 * g - r - b
    n = rgb.shape[:2]
    false = np.zeros(n, bool)
    forest = context.get("forest", false) | context.get("scrub", false)
    open_green = context.get("grass", false) | context.get("farm", false)
    cls = np.full(n, -1, np.int16)
    status = np.full(n, ESTIMATED, np.uint8)
    # Shadow: very dark, or a dim blue-cast pixel (sky light in a cast shadow on grass or paving). Unresolved.
    dark = is_shadow(rgb) if shadow is None else (shadow | is_shadow(rgb))
    total = np.maximum(r + g + b, 1e-6)
    chroma_green = (g / total > 0.36) & (g >= r) & (g >= b)
    green_share = g / total
    if shadow is None:
        veg = (~dark) & (exg > 0.035) & (g >= r * 0.98)
    else:
        # A pale, faintly yellow stone pixel has a positive excess green too: a bright pixel (value over 0.7) is
        # vegetation only if green is more than 0.36 of its colour (follow-up 3: sunlit Old Town paving read as meadow).
        pale_stone = (v > 0.7) & (green_share <= 0.36)
        veg = (~dark) & (((exg > 0.035) & (g >= r * 0.98) & ~pale_stone) | chroma_green)
    shaded_veg = dark & chroma_green & (g / total > 0.37) if shadow is not None else np.zeros(n, bool)
    canopy = veg & (v < 0.27)
    grey = (~dark) & (~veg) & (s < 0.14)
    if shadow is not None:
        # Cool grey: paving under the photograph's blue grade (blue the strongest channel, still dull).
        grey |= (~dark) & (~veg) & (s < 0.24) & (b >= r) & (b >= g)
    warm = (~dark) & (~veg) & (~grey) & (r >= g) & (g >= b * 0.95)
    # Vegetation: forest floor in mapped forest; under a dark canopy elsewhere the ground is not seen (estimated lawn).
    yellowish = r > g * 0.9
    cls[veg & forest] = ids["forest_floor"]
    status[veg & forest] = DERIVED
    grass = veg & ~forest & ~canopy
    meadowish = grass & (open_green | yellowish)
    cls[grass] = ids["lawn"]
    cls[meadowish] = ids["meadow"]
    status[grass] = DERIVED
    under = canopy & ~forest
    cls[under] = ids["lawn"]
    status[under] = ESTIMATED
    # In shade only the hue speaks: green-dominant chromaticity is vegetation (estimated), anything else waits for
    # its neighbours.
    cls[shaded_veg] = np.where(forest[shaded_veg], ids["forest_floor"], ids["lawn"])
    status[shaded_veg] = ESTIMATED
    # Grey: dark asphalt, pale concrete; between them paving in commercial land use, else asphalt.
    commercial = context.get("commercial", false)
    asphalt = grey & (v < 0.44)
    concrete = grey & (v >= 0.56)
    middle = grey & ~asphalt & ~concrete
    cls[asphalt] = ids["asphalt_yard"]
    cls[concrete] = ids["concrete"]
    cls[middle] = np.where(commercial[middle], ids["paving"], ids["asphalt_yard"])
    status[grey] = DERIVED
    if shadow is not None:
        # Pale grey beside a footprint (a leaning roof or a lit wall in the photograph) does not decide concrete.
        # (Follow-up 2 also dropped very pale grey outside commercial land use; that removed sunlit paved yards.)
        doubtful = grey & (v >= 0.5) & (near_building if near_building is not None else false)
        cls[doubtful] = -1
        status[doubtful] = ESTIMATED
    # Warm: sand when bright and saturated, gravel when bright and dull, otherwise worn grass or bare soil.
    sand = warm & (v >= 0.62) & (s >= 0.18)
    gravel = warm & (v >= 0.5) & (s < 0.18)
    soil = warm & ~sand & ~gravel
    cls[sand] = ids["sand"]
    cls[gravel] = ids["gravel"]
    if dense is not None:
        # Between dense old blocks pale stone is paving: not a gravel bed, and more often slabs or setts than
        # poured concrete. Dark grey stays asphalt.
        cls[(gravel | concrete | middle) & dense] = ids["paving"]
    cls[soil] = ids["worn_grass_soil"]
    status[warm] = DERIVED
    # Anything else (bluish, very saturated roofs-like colours on the ground) stays unresolved.
    return cls, status


def majority_3x3(cls, editable, classes):
    """Replace editable cells by the most frequent class of their 3 x 3 neighbourhood unless their own class is as
    frequent (ties keep the cell)."""
    labels = np.asarray(classes, np.int16)
    counts = np.stack(
        [ndimage.uniform_filter((cls == k).astype(np.float32), size=3, mode="nearest") for k in labels]
    )
    best = labels[np.argmax(counts, axis=0)]
    own = np.zeros(cls.shape, np.float32)
    for i, k in enumerate(labels):
        own = np.where(cls == k, counts[i], own)
    out = cls.copy()
    change = editable & (counts.max(axis=0) > own + 1e-6)
    out[change] = best[change]
    return out


def calm_patches(cls, editable, classes, min_cells=MIN_PATCH_CELLS, passes=2, groups=()):
    """Editable cells: connected patches smaller than `min_cells` become unresolved (-1, filled from their neighbours
    later), then `passes` rounds of 3 x 3 majority smooth the outlines. A group of classes (hard surfaces) is measured
    as one patch and each of its patches takes its most common member class: a yard is one surface, not a speckle of
    asphalt, concrete and paving."""
    out = cls.copy()
    grouped = set(k for g in groups for k in g)
    units = [list(g) for g in groups] + [[k] for k in classes if k not in grouped]
    for unit in units:
        mask = editable & np.isin(out, unit)
        if not mask.any():
            continue
        labels, count = ndimage.label(mask)
        sizes = np.bincount(labels.ravel())
        small = sizes < min_cells
        small[0] = False
        out[small[labels]] = -1
        if len(unit) > 1:
            kept = labels * ~small[labels]
            votes = np.stack([np.bincount(kept[out == k], minlength=count + 1) for k in unit])
            winner = np.asarray(unit, np.int16)[votes.argmax(axis=0)]
            inside = kept > 0
            out[inside] = winner[kept[inside]]
    for _ in range(passes):
        valid = out >= 0
        out = majority_3x3(np.where(valid, out, 0).astype(np.int16), editable & valid, classes)
        out[~valid] = -1
    return out


def nearest_fill(cls, known):
    """Copy the nearest known cell's class into every unknown cell."""
    if known.all() or not known.any():
        return cls
    _, (jj, ii) = ndimage.distance_transform_edt(~known, return_indices=True)
    return cls[jj, ii]


def tile_class_map(
    tile,
    base,
    photo,
    frame,
    config,
    ids,
    tile_size,
    occluders=None,
    offset=(0.0, 0.0),
    trace=None,
    districts=None,
):
    """`occluders`: (buildings, trees) of the tile and its eight neighbours, for cast shadows across the tile edge.
    `offset`: this bundle's frame to the frame of the photo and base (a district bundle uses the city's).
    `districts`: metric rectangles of the detailed districts (the manifest's lattices). Cells outside all of them get
    no class: the game draws the leaf's ground there only as the margin that bends down to the base (80 m), showing
    the same orthophoto as the base beyond it, and the margin's streets are drawn as geometry (margin_streets.py).
    Classifying the margin from the photograph painted its unmapped roads as pale paving and ended in a step."""
    cell = config["cell_m"]
    tint_cell = config["tint_cell_m"]
    west, south, east, north = tile["bbox"]
    ((tx0, tz0),) = frame.project([[west, north]])
    n = int(round(tile_size / cell)) + 2
    grid = Grid(tx0 - cell, tz0 - cell, cell, n)
    classes = list(range(len(config["classes"])))
    cls = np.full((n, n), -1, np.int16)
    status = np.full((n, n), ESTIMATED, np.uint8)
    geography = (tile.get("geography") or []) + (tile.get("context") or [])
    footprints = fill_polygons(grid, frame, [b["geometry"] for b in tile.get("buildings") or []]).astype(bool)

    # 1. The photograph's cast shadows: occluder heights (buildings, tree crowns) and the sun estimated from the photo.
    gx, gz = grid.centres()
    rgba = photo.sample(gx + offset[0], gz + offset[1])
    value = rgba[..., :3].max(axis=-1)
    buildings, trees = occluders or (tile.get("buildings") or [], tile.get("vegetation") or [])
    heights = occluder_heights(grid, frame, buildings, trees)
    azimuth, elevation, contrast = estimate_sun(value, heights, cell)
    shade = ndimage.binary_dilation(cast_shadow(heights, cell, azimuth, elevation))
    # Real shadows in the photo run a little longer than the best fit: dim cells in a longer zone count as well.
    zone = ndimage.binary_dilation(cast_shadow(heights, cell, azimuth, max(20.0, elevation - 15.0)))
    # A predicted shadow over a brightly lit pixel is a prediction error (a footprint offset from its leaning roof,
    # an over-tall crown): the photograph wins.
    shadow = (((shade & (value < SUNLIT_VALUE)) | (zone & (value < 0.42))) | is_shadow(rgba[..., :3])) & (
        heights <= 0
    )
    # A leaning roof in the photograph reaches further from a tall building: 8 m from blocks of 20 m and more, 2 m
    # from the rest (follow-up 3: 8 m everywhere removed sunlit paved yards beside low blocks).
    tall = fill_polygons(
        grid,
        frame,
        [
            b["geometry"]
            for b in tile.get("buildings") or []
            if float((b.get("properties") or {}).get("height_m") or 0) >= TALL_BUILDING_M
        ],
    ).astype(bool)
    near_building = (
        ndimage.binary_dilation(tall, iterations=NEAR_BUILDING_CELLS)
        | ndimage.binary_dilation(footprints, iterations=1)
    ) & ~footprints

    # 2. Orthophoto and land use everywhere (derived); shadow decides nothing but shaded vegetation.
    context = base_context(base, Grid(grid.x0 + offset[0], grid.z0 + offset[1], cell, n))
    first, _ = classify_photo(rgba[..., :3], context, ids)  # the first pass, for the shadow count only
    priors = config["shadow_priors"]
    window = max(3, int(round(priors["window_m"] / cell)) | 1)
    all_footprints = fill_polygons(grid, frame, [b["geometry"] for b in buildings]).astype(bool) | footprints
    building_cover = ndimage.uniform_filter(all_footprints.astype(np.float32), size=window, mode="nearest")
    dense = building_cover >= priors["dense_cover"]
    pcls, pstatus = classify_photo(
        rgba[..., :3], context, ids, shadow=shadow, near_building=near_building, dense=dense
    )
    pcls[rgba[..., 3] < 0.5] = -1
    cls[:] = pcls
    status[:] = pstatus
    if trace is not None:
        trace.update(grid=grid, rgba=rgba, shadow=shadow, photo=pcls.copy())
    # 3. Rail ballast and water edges (derived from mapped lines and outlines).
    rails = [
        f["geometry"]["coordinates"]
        for f in geography
        if f["properties"].get("kind") == "rail"
        and f["geometry"]["type"] == "LineString"
        and not f["properties"].get("tunnel")
        and not f["properties"].get("bridge")
    ]
    if rails:
        bed = stroke_lines(grid, frame, rails, [2 * BALLAST_HALF_M] * len(rails)).astype(bool)
        cls[bed] = ids["railway_ballast"]
        status[bed] = DERIVED
    water = [g for g in (tile.get("shorelines") or [])]
    water += [
        f["geometry"]
        for f in geography
        if f["properties"].get("kind") == "water" and f["geometry"]["type"] in ("Polygon", "MultiPolygon")
    ]
    water_mask = fill_polygons(grid, frame, water).astype(bool) if water else np.zeros((n, n), bool)
    if water_mask.any():
        edge = (
            ndimage.binary_dilation(water_mask, iterations=max(1, int(round(WATER_EDGE_M / cell))))
            & ~water_mask
        )
        cls[edge] = ids["water_edge"]
        status[edge] = DERIVED
    # 4. Mapped land-cover parcels (disjoint in the scene; drawn in their export order).
    mapping = config["mapped_cover"]
    mapped = np.zeros((n, n), bool)
    airfield = np.zeros_like(mapped)
    for feature in sorted(tile.get("land_cover") or [], key=lambda f: (f.get("order", 0), f.get("id", ""))):
        cover = feature["properties"].get("cover")
        if feature.get("id", "").startswith("airfield-"):
            airfield |= fill_polygons(grid, frame, [feature["geometry"]]).astype(bool)
        if cover not in mapping:
            continue
        name, evidence = mapping[cover]
        if feature.get("properties", {}).get("municipal") or (
            defaults.PARCEL_PREFIX and feature.get("id", "").startswith(defaults.PARCEL_PREFIX)
        ):
            evidence = "observed"
        mask = fill_polygons(grid, frame, [feature["geometry"]]).astype(bool)
        cls[mask] = ids[name]
        status[mask] = OBSERVED if evidence == "observed" else ESTIMATED
        mapped |= mask
    # Cells under airfield paint (cut out of the pavement, no class of their own) take the pavement around them, not
    # the photo's bright paint read as paving.
    holes = airfield & ~mapped
    if holes.any() and mapped.any():
        cls[holes] = nearest_fill(cls, mapped)[holes]
        status[holes] = ESTIMATED
        mapped |= holes
    # Reserved: buildings, carriageways, paths, platforms, rails (their own geometry draws there).
    lines, widths, polys = [], [], []
    for f in geography:
        p = f["properties"]
        kind = p.get("kind")
        if kind not in ("road", "path", "rail", "platform", "crossing", "plaza", "court") or p.get("tunnel"):
            continue
        if f["geometry"]["type"] == "LineString":
            width = p.get("width") or (
                ROAD_WIDTH.get(p.get("highway"), 6) if kind == "road" else OTHER_WIDTH.get(kind, 2)
            )
            lines.append(f["geometry"]["coordinates"])
            widths.append(float(width))
        elif f["geometry"]["type"] in ("Polygon", "MultiPolygon"):
            polys.append(f["geometry"])
    reserved = footprints.copy()
    if polys:
        reserved |= fill_polygons(grid, frame, polys).astype(bool)
    if lines:
        reserved |= stroke_lines(grid, frame, lines, widths).astype(bool)
    reserved |= water_mask
    # 5. Derived patches need a minimum size and a calm outline; mapped edges are never moved.
    editable = (cls >= 0) & ~mapped & (status != RESERVED)
    if trace is not None:
        trace.update(mapped_step=cls.copy(), mapped=mapped.copy(), reserved=reserved.copy())
    hard = [ids["asphalt_yard"], ids["concrete"], ids["paving"], ids["setts"]]
    cls = calm_patches(cls, editable, classes[1:], groups=(hard,))
    if trace is not None:
        trace["calm"] = cls.copy()
    # Derived hard surface must hang on something hard: a carriageway, path, building or mapped paving. An isolated
    # grey patch inside greenery is more likely an unmodelled shadow (a tree missing from the inventory) than a yard.
    anchors = ndimage.binary_dilation(reserved | (mapped & np.isin(cls, hard)), iterations=1)
    for k in hard:
        labels, count = ndimage.label(editable & (cls == k))
        if count:
            touching = np.unique(labels[anchors & (labels > 0)])
            keep = np.zeros(count + 1, bool)
            keep[touching] = True
            keep[0] = True
            cls[~keep[labels]] = -1
    if trace is not None:
        trace["anchored"] = cls.copy()
    # 6. Fill. Enclosed courtyards first: ground fully surrounded by buildings (this tile's and its neighbours'
    # footprints; a passage under a building does not open it). Under shadow a courtyard takes its class from its own
    # sunlit ground; with none, from the prior of its setting (configs/near-ground.json shadow_priors). The rest of
    # the unresolved ground takes its nearest resolved neighbour. All filled cells are estimated.
    # Enclosure is judged on a wider grid (COURT_MARGIN_M around the tile, neighbours' footprints included) with gaps
    # up to 2 x COURT_GATE_CELLS cells closed: a gate or a narrow gap between two houses does not open a courtyard.
    margin = int(COURT_MARGIN_M / cell)
    wide = Grid(grid.x0 - margin * cell, grid.z0 - margin * cell, cell, n + 2 * margin)
    walls = fill_polygons(wide, frame, [b["geometry"] for b in buildings]).astype(bool)
    walls = ndimage.binary_closing(walls, iterations=COURT_GATE_CELLS, border_value=0) | walls
    wide_labels, count = ndimage.label(~walls)
    border = np.unique(
        np.concatenate([wide_labels[0], wide_labels[-1], wide_labels[:, 0], wide_labels[:, -1]])
    )
    sizes = np.bincount(wide_labels.ravel(), minlength=count + 1)
    is_court = np.zeros(count + 1, bool)
    is_court[1:] = sizes[1:] * cell * cell <= priors["courtyard_max_m2"]
    is_court[border] = False
    labels = wide_labels[margin : margin + n, margin : margin + n]
    courtyard = is_court[labels] & ~all_footprints
    photo_estimated = (cls >= 0) & (status == ESTIMATED) & ~mapped
    pre = cls.copy()
    # Follow-up 2's fill, for the comparison only: everything from the nearest resolved cell.
    legacy = nearest_fill(pre, pre >= 0) if (pre >= 0).any() else np.full_like(pre, ids["lawn"])
    in_shadow_guess = (
        courtyard & shadow & photo_estimated
    )  # shaded "vegetation" inside a courtyard: not evidence
    cls[in_shadow_guess] = -1
    resolved = cls >= 0
    source = np.zeros((n, n), np.uint8)  # 0 reserved, see SOURCES
    source[mapped] = 1
    source[resolved & ~mapped & (status == DERIVED)] = 2
    source[resolved & ~mapped & (status == ESTIMATED)] = 3
    prior_cells = np.zeros((n, n), bool)
    court_info = []
    for index in np.unique(labels[courtyard]):
        cells = (labels == index) & ~all_footprints
        todo = cells & ~resolved & ~reserved
        if not todo.any():
            continue
        sunlit = cells & resolved & (~shadow | mapped)
        if sunlit.any():
            js, is_ = np.nonzero(cells)
            j0, j1, i0, i1 = js.min(), js.max() + 1, is_.min(), is_.max() + 1
            sub_known = sunlit[j0:j1, i0:i1]
            sub = nearest_fill(cls[j0:j1, i0:i1], sub_known)
            fill_here = todo[j0:j1, i0:i1]
            cls[j0:j1, i0:i1][fill_here] = sub[fill_here]
            how = "own sunlit ground"
        else:
            dense = float(building_cover[cells].mean()) >= priors["dense_cover"]
            cls[todo] = ids[priors["dense_block" if dense else "open_estate"]["class"]]
            prior_cells |= todo
            how = "prior: " + ("dense_block" if dense else "open_estate")
        ground_cells = cells & ~reserved
        if ground_cells.sum() >= 25:
            jj, ii = np.nonzero(ground_cells)
            lon, lat = frame.unproject(grid.x0 + (ii.mean() + 0.5) * cell, grid.z0 + (jj.mean() + 0.5) * cell)
            court_info.append(
                dict(
                    lon=round(lon, 7),
                    lat=round(lat, 7),
                    ground_cells=int(ground_cells.sum()),
                    filled_cells=int(todo.sum()),
                    fill=how,
                    cover=round(float(building_cover[cells].mean()), 3),
                    followup2_filled_lawn=int((todo & np.isin(legacy, [ids["lawn"], ids["meadow"]])).sum()),
                    now_classes={
                        config["classes"][k]["name"]: int(v)
                        for k, v in enumerate(
                            np.bincount(cls[ground_cells & (cls >= 0)], minlength=len(classes))
                        )
                        if v
                    },
                )
            )
    still = cls < 0
    source[~resolved & ~prior_cells & shadow] = 4
    source[~resolved & ~prior_cells & ~shadow] = 5
    source[prior_cells] = 6
    if still.any():
        cls = nearest_fill(cls, ~still) if (~still).any() else np.full_like(cls, ids["lawn"])
    status[~resolved] = ESTIMATED
    if trace is not None:
        trace.update(
            courtyard=courtyard,
            court_labels=np.where(courtyard, labels, 0),
            source=source.copy(),
            legacy=legacy,
            cover=building_cover,
        )
    ground = ~reserved
    cls = nearest_fill(cls, ground) if ground.any() else cls
    status[reserved] = RESERVED
    # Outside the tile's content plus the drawn margin no tile ground is drawn (the base layer shows there): zeros.
    if tile.get("content_bounds"):
        cw, cs, ce, cn = tile["content_bounds"]
        (cx0, cz0), (cx1, cz1) = frame.project([[cw, cn], [ce, cs]])
        outside = (
            (gx < cx0 - CONTENT_MARGIN_M)
            | (gx > cx1 + CONTENT_MARGIN_M)
            | (gz < cz0 - CONTENT_MARGIN_M)
            | (gz > cz1 + CONTENT_MARGIN_M)
        )
        cls[outside] = 0
        status[outside] = RESERVED
        ground &= ~outside
    if districts:
        inside = np.zeros_like(ground)
        for x0, z0, x1, z1 in districts:
            inside |= (gx >= x0) & (gx <= x1) & (gz >= z0) & (gz <= z1)
        cls[~inside] = 0
        status[~inside] = RESERVED
        ground &= inside
    packed = (cls.astype(np.uint8) & 0x0F) | (status << 6)

    # Tint: orthophoto linear colour over the class reference colour, averaged per 8 m over ground cells that are
    # neither shadow nor canopy-estimated, smoothed, stored as 128 + 128 * log2(ratio) per channel.
    refs = np.array([srgb_to_linear(hex_rgb(c["reference"])) for c in config["classes"]], np.float64)
    lin = srgb_to_linear(np.clip(rgba[..., :3], 0, 1))
    ratio = lin / np.maximum(refs[cls], 1e-4)
    use = ground & (status != ESTIMATED) & (rgba[..., 3] >= 0.5) & ~shadow & (heights <= 0)
    # Painted lines in the photograph of an airfield (far brighter than the pavement's reference) are left out of
    # the tone: the scene draws its own paint, and an 8 m mean over a photographed line reads as a pale blob.
    if airfield.any():
        luminance = ratio @ np.array([0.2126, 0.7152, 0.0722])
        use &= ~(airfield & (luminance > AIRFIELD_PAINT_RATIO))
    k = tint_cell // cell
    tint_n = (n * cell) // tint_cell
    usable = use[: tint_n * k, : tint_n * k].reshape(tint_n, k, tint_n, k)
    weights = usable.sum(axis=(1, 3)).astype(np.float64)
    tint = np.ones((tint_n, tint_n, 3))
    for c in range(3):
        values = np.log2(np.clip(ratio[..., c], 0.25, 4.0))[: tint_n * k, : tint_n * k].reshape(
            tint_n, k, tint_n, k
        )
        total = (values * usable).sum(axis=(1, 3))
        mean = np.where(weights > 0, total / np.maximum(weights, 1), 0.0)
        mean = nearest_fill(mean, weights > 0) if (weights > 0).any() else mean
        mean = ndimage.gaussian_filter(mean, sigma=0.8, mode="nearest")
        tint[..., c] = mean
    tint_bytes = np.clip(np.round(128 + 128 * tint), 0, 255).astype(np.uint8)

    payload = packed.tobytes() + tint_bytes.tobytes()
    header = HEADER.pack(MAGIC, 1, cell, n, tint_n, tint_cell, 0, grid.x0, grid.z0)
    data = header + zlib.compress(payload, 9)
    counts = np.bincount(cls[ground].ravel(), minlength=len(classes))
    statuses = np.bincount(status.ravel(), minlength=4)
    paved = (ids["asphalt_yard"], ids["concrete"])
    open_ground = ground & ~mapped
    first_paved = np.isin(first, paved) & open_ground
    now_paved = np.isin(cls, paved) & open_ground
    shadow_stats = dict(
        sun=dict(
            azimuth_deg=azimuth,
            elevation_deg=elevation,
            contrast=round(contrast, 3),
            status="derived from the photograph"
            if contrast >= 0.03
            else "estimated (default; weak contrast)",
        ),
        shadow_ground_cells=int((shadow & open_ground).sum()),
        first_pass_paved_cells=int(first_paved.sum()),
        first_pass_paved_in_shadow=int((first_paved & shadow).sum()),
        paved_cells=int(now_paved.sum()),
        derived_paved_in_shadow=int((now_paved & shadow & (status == DERIVED)).sum()),
        filled_paved_in_shadow=int((now_paved & shadow & (status == ESTIMATED)).sum()),
    )

    def by_source(mask):
        out = {}
        for code, name in SOURCES.items():
            m = mask & (source == code)
            if m.any():
                counts = np.bincount(cls[m], minlength=len(classes))
                out[name] = {config["classes"][k]["name"]: int(v) for k, v in enumerate(counts) if v}
        return out

    def by_class(values, mask):
        counts = np.bincount(values[mask], minlength=len(classes))
        return {config["classes"][k]["name"]: int(v) for k, v in enumerate(counts) if v}

    court_ground = courtyard & ground
    fill_stats = dict(
        all=by_source(ground),
        courtyards=by_source(court_ground),
        all_followup2=by_class(np.where(reserved, 0, legacy), ground),
        courtyards_followup2=by_class(np.where(reserved, 0, legacy), court_ground),
        courtyard_list=court_info,
    )
    return data, dict(
        fill=fill_stats,
        shadow=shadow_stats,
        cells=int(n * n),
        ground_cells=int(ground.sum()),
        class_share={
            config["classes"][i]["name"]: round(float(counts[i]) / max(1, int(ground.sum())), 4)
            for i in classes
            if counts[i]
        },
        status_share={config["status"][str(i)]: round(float(statuses[i]) / (n * n), 4) for i in range(4)},
    )


def decode(data):
    """(classes uint8 n x n, status uint8 n x n, tint uint8 m x m x 3, header dict) of a .bin file (tests, review)."""
    magic, version, cell, n, tint_n, tint_cell, _, x0, z0 = HEADER.unpack_from(data)
    if magic != MAGIC or version != 1:
        raise ValueError("Not a near-ground class map")
    raw = zlib.decompress(data[HEADER.size :])
    packed = np.frombuffer(raw[: n * n], np.uint8).reshape(n, n)
    tint = np.frombuffer(raw[n * n :], np.uint8).reshape(tint_n, tint_n, 3)
    return (
        packed & 0x0F,
        packed >> 6,
        tint,
        dict(cell_m=cell, n=n, tint_n=tint_n, tint_cell_m=tint_cell, x0=x0, z0=z0),
    )


def select_tiles(manifest, bbox=None, keys=None):
    tiles = [t for t in manifest["tiles"] if not t.get("parent")]
    if keys:
        wanted = set(keys)
        tiles = [t for t in tiles if f"{t['column']},{t['row']}" in wanted]
    if bbox:
        w, s, e, n = bbox
        tiles = [
            t
            for t in tiles
            if not (t["bbox"][2] < w or t["bbox"][0] > e or t["bbox"][3] < s or t["bbox"][1] > n)
        ]
    return sorted(tiles, key=lambda t: (t["column"], t["row"]))


def build_near_ground(bundle, bbox=None, keys=None, area=None, log=print, imagery_bundle=None):
    """`imagery_bundle`: where the orthophoto and the land use come from when `bundle`'s own base has no ground
    imagery (a district bundle): the city's tiled bundle. Its frame is offset to this bundle's frame."""
    bundle = Path(bundle)
    if not (bundle / "scene.json").is_file():
        raise ValueError(f"no tiled scene at {bundle}")
    manifest = json.loads((bundle / "scene.json").read_text())
    if manifest.get("version") != 3:
        raise ValueError("near-ground needs a version 3 tiled bundle")
    config, ids = load_config()
    frame = Frame(manifest["origin"])
    source, source_manifest = bundle, manifest
    if not (manifest.get("base") or {}).get("ground_imagery"):
        if imagery_bundle is None or not (Path(imagery_bundle) / "scene.json").is_file():
            raise ValueError(
                "near-ground needs ground imagery: ./city municipal base <area> first, or the city bundle "
                f"({imagery_bundle}) for a district bundle"
            )
        source = Path(imagery_bundle)
        source_manifest = json.loads((source / "scene.json").read_text())
    base_entry = source_manifest.get("base") or {}
    if not base_entry.get("file") or not base_entry.get("ground_imagery"):
        raise ValueError(f"{source} has no base layer with ground imagery")
    base = json.loads((source / base_entry["file"]).read_text())
    # This bundle's frame -> the imagery bundle's frame: an offset (both equirectangular; the scale difference of
    # two nearby origins, under 0.05 %, is ignored: at most 0.25 m across a 500 m tile).
    ((dx, dz),) = Frame(source_manifest["origin"]).project([manifest["origin"]])
    offset = (float(dx), float(dz))
    photo = Orthophoto(source, base_entry["ground_imagery"])
    out = bundle / "near-ground"
    out.mkdir(exist_ok=True)
    index_path = out / "index.json"
    index = json.loads(index_path.read_text()) if index_path.is_file() else {}
    entries = dict(index.get("tiles", {}))
    tile_size = manifest.get("tile_size_m", 500)
    selected = select_tiles(manifest, bbox, keys)
    by_key = {(t["column"], t["row"]): t for t in manifest["tiles"] if not t.get("parent")}
    lattices = (manifest.get("terrain") or {}).get("lattices") or []
    districts = None
    if len(lattices) > 1:  # a merged city bundle: x0, z0 at the north-west corner, x1, z1 at the south-east
        districts = []
        for item in lattices:
            w, south, e, n = item["bbox"]
            (x0, z0), (x1, z1) = frame.project([[w, n], [e, south]])
            districts.append((x0, z0, x1, z1))
    occluder_cache = {}

    def occluders_of(column, row):
        """Buildings and trees of a leaf (parsed once per run), for shadows cast across tile edges."""
        key = (column, row)
        if key not in occluder_cache:
            entry = by_key.get(key)
            if entry is None:
                occluder_cache[key] = ([], [])
            else:
                t = json.loads((bundle / entry["file"]).read_text())
                occluder_cache[key] = (t.get("buildings") or [], t.get("vegetation") or [])
        return occluder_cache[key]

    for tile_entry in selected:
        tile = json.loads((bundle / tile_entry["file"]).read_text())
        c, r = tile_entry["column"], tile_entry["row"]
        occluder_cache[(c, r)] = (tile.get("buildings") or [], tile.get("vegetation") or [])
        buildings, trees = [], []
        for dc in (-1, 0, 1):
            for dr in (-1, 0, 1):
                b, v = occluders_of(c + dc, r + dr)
                buildings += b
                trees += v
        data, stats = tile_class_map(
            tile,
            base,
            photo,
            frame,
            config,
            ids,
            tile_size,
            occluders=(buildings, trees),
            offset=offset,
            districts=districts,
        )
        digest = hashlib.sha256(data).hexdigest()
        key = f"{tile_entry['column']},{tile_entry['row']}"
        name = f"ng-{tile_entry['column']}_{tile_entry['row']}-{digest[:16]}.bin"
        old = entries.get(key)
        if old and old["file"] != name and (out / old["file"]).is_file():
            (out / old["file"]).unlink()
        (out / name).write_bytes(data)
        entries[key] = dict(file=name, bytes=len(data), sha256=digest, tile=tile_entry["file"], **stats)
        log(f"near-ground {key}: {len(data)} bytes, ground {stats['ground_cells']} cells")
    imagery = base_entry["ground_imagery"]
    index = dict(
        version=1,
        about="Near-ground class maps (docs/FIELDWORK.md). Read by the game only with ?ground=2.",
        command="./city municipal near-ground",
        built_from=dict(
            manifest_base=base_entry["file"],
            base_built=base_entry.get("built", {}).get("date"),
            imagery_from="own base" if source == bundle else "city tiled bundle",
            frame_offset_m=[round(offset[0], 3), round(offset[1], 3)],
        ),
        format=dict(
            magic="NGC1",
            header="<4sBBHHBBff: magic, version, cell_m, n, tint_n, tint_cell_m, reserved, x0, z0 "
            "(city frame metres of the grid's north-west corner, one cell of margin outside the tile)",
            payload="zlib: n*n bytes (class in bits 0-3, status in bits 6-7, rows north to south), then "
            "tint_n*tint_n*3 bytes (128 + 128 * log2(orthophoto linear RGB / class reference), rows north to south)",
        ),
        cell_m=config["cell_m"],
        tint_cell_m=config["tint_cell_m"],
        classes=config["classes"],
        status=config["status"],
        sources=dict(
            land_cover="Tile land_cover parcels (OSM and the city municipal mowing, harness/land_cover.py)",
            land_use="Base layer landuse and green polygons (OSM, harness/base_layer.py)",
            orthophoto=dict(
                name=imagery["source"]["name"],
                url=imagery["source"]["url"],
                license=imagery["source"]["license"],
                credit=imagery["source"]["map_credit"],
                note="Derived city-graded WebP tiles of the bundle, about 1.8 m per pixel",
                files=dict(
                    sorted(
                        {
                            **index.get("sources", {}).get("orthophoto", {}).get("files", {}),
                            **photo.used,
                        }.items()
                    )
                ),
            ),
            reserved="Tile buildings and geography (roads with estimated widths, paths, rails, platforms, plazas)",
        ),
        method=(
            "Per 2 m cell: the photograph's cast shadows are predicted from building and tree-crown heights (this "
            "tile and its neighbours) with the sun estimated per tile from the photo; shadow, dim cells in a longer "
            "shadow zone and very dark or blue-cast pixels decide no class except vegetation by chromaticity. "
            "Elsewhere orthophoto colour and land use give a derived class (vegetation index or chromaticity, grey "
            "value, warm hue); pale grey within 8 m of a footprint or very pale outside commercial and industrial "
            "land use is not concrete. Rail ballast beds and water edges come from mapped lines and outlines; mapped "
            "land-cover parcels overwrite as observed (or estimated for land-use-rule classes) and are never moved. "
            "Derived patches under 40 m2 dissolve and two 3 x 3 majority passes calm the outlines; unresolved cells "
            "take the nearest class (estimated); cells under buildings, roads, paths and water are reserved and hold "
            "the nearest ground class."
        ),
        areas=sorted(set(index.get("areas", [])) | ({area} if area else set())),
        tiles=dict(sorted(entries.items(), key=lambda kv: tuple(map(int, kv[0].split(","))))),
    )
    index_path.write_text(json.dumps(index, indent=1, sort_keys=True, ensure_ascii=False) + "\n")
    total = sum(e["bytes"] for e in entries.values())
    log(f"near-ground: {len(selected)} tiles written, {len(entries)} in the index, {total} bytes in all")
    return index


def command(args):
    bundle = Path(args.bundle) if args.bundle else ROOT / "generated" / f"{args.city}-tiles"
    imagery = (
        Path(args.imagery) if getattr(args, "imagery", None) else ROOT / "generated" / f"{args.city}-tiles"
    )
    bbox = None
    if args.area:
        area_config = json.loads((ROOT / "configs" / f"{args.area}.json").read_text())
        bbox = area_config["bbox"]
    keys = args.tiles.split(";") if args.tiles else None
    build_near_ground(bundle, bbox=bbox, keys=keys, area=args.area, imagery_bundle=imagery)
