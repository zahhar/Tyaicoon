# SPDX-License-Identifier: GPL-3.0-or-later
"""Derived terrain corrections under bridges.

Where a mapped road, railway or path passes under a mapped bridge, the game draws the bridge's deck on the straight
grade between the ground at its two ends and the crossed way on the ground. Neither the Skadi mosaic (about 30 m) nor,
at most crossings, the municipal lidar ground grid holds the cutting or the embankments that separate them, so the
crossed way ran at the deck's own level and traffic passed through the deck.

This lowers the ground along the crossed way under the bridge, by the depth that gives the way its clearance below the
deck's underside, with stated limits:
  - full depth within one lattice step of the crossed way and of the deck's footprint along it;
  - along the way, back to the original ground at a 5 % grade, but never more than MAX_ALONG_M from the crossing;
  - across the way, back to the original ground on a 1:2 side slope, never more than MAX_ACROSS_M beyond full depth;
  - no node within ABUTMENT_KEEP_M of a bridge end or bank sample, within WATER_KEEP_M of mapped water, or within one
    lattice steps of a mapped building footprint is changed (1.5 steps: every node of a cell the footprint touches); a crossing that needs more than MAX_DEPTH_M is not corrected.
Lifting the abutments instead would need the same height on the bridge's own approaches and move the junctions and
buildings at the bridge ends, so the crossed way is lowered. Every corrected node is recorded; the status is Derived.
"""

import math

import numpy as np
from shapely import STRtree
from shapely.geometry import Point, shape
from .geo import METRES_PER_DEGREE_LAT, metres_per_degree_lon

# Clearance a crossed way needs below the deck underside (geometry.js withClearance uses the same values) and the
# drawing offsets between a profile and what is seen: a street 0.62 m above its ground, a deck underside 0.72 m below.
NEED = {"road": 4.6, "trolley": 5.7, "rail": 5.0, "path": 2.6}
STREET, UNDERSIDE = 0.62, 0.72
GRADE = 0.05
MAX_ALONG_M = 150.0
MAX_ACROSS_M = 15.0
MAX_DEPTH_M = 9.0
ABUTMENT_KEEP_M = 8.0
WATER_KEEP_M = 25.0
TARGET_STEP_M = 10.0


class Lattice:
    def __init__(self, terrain):
        self.t = terrain
        w, s, e, n = terrain["bbox"]
        self.mx, self.mz = metres_per_degree_lon((s + n) / 2), METRES_PER_DEGREE_LAT
        self.E = np.array(terrain["elevations"], dtype=float).reshape(terrain["rows"], terrain["columns"])
        self.dx = (e - w) * self.mx / (terrain["columns"] - 1)
        self.dz = (n - s) * self.mz / (terrain["rows"] - 1)

    def xy(self, lon, lat):
        w, s, e, n = self.t["bbox"]
        return (lon - w) * self.mx, (n - lat) * self.mz

    def at(self, x, z, E=None):
        E = self.E if E is None else E
        c = min(max(x / self.dx, 0), E.shape[1] - 1.000001)
        r = min(max(z / self.dz, 0), E.shape[0] - 1.000001)
        i, j = int(c), int(r)
        a, b = c - i, r - j
        return (
            E[j, i] * (1 - a) * (1 - b)
            + E[j, i + 1] * a * (1 - b)
            + E[j + 1, i] * (1 - a) * b
            + E[j + 1, i + 1] * a * b
        )

    def nodes(self):
        rows, cols = self.E.shape
        return np.meshgrid(np.arange(cols) * self.dx, np.arange(rows) * self.dz)


def refine(terrain, step=TARGET_STEP_M):
    """Bilinear resampling of a coarser lattice to about `step` metres (adds no information; makes room for a corridor)."""
    lat = Lattice(terrain)
    if max(lat.dx, lat.dz) <= step * 1.2:
        return terrain, False
    w, s, e, n = terrain["bbox"]
    cols = math.ceil((e - w) * lat.mx / step) + 1
    rows = math.ceil((n - s) * lat.mz / step) + 1
    xs, zs = np.meshgrid(np.linspace(0, (e - w) * lat.mx, cols), np.linspace(0, (n - s) * lat.mz, rows))
    values = np.vectorize(lat.at)(xs, zs)
    return dict(terrain, columns=cols, rows=rows, elevations=np.round(values, 2).ravel().tolist()), True


def _need(props):
    if props["kind"] == "rail":
        return NEED["rail"]
    if props["kind"] == "path":
        return NEED["path"]
    return NEED["trolley"] if props.get("trolleyWire") else NEED["road"]


def correct(terrain, features, *, enabled=True):
    """Return (terrain, record). `terrain` keeps its format; `record` lists every correction or why none was made."""
    record = dict(
        status="Derived",
        method=__doc__.strip().splitlines()[0],
        corrections=[],
        skipped=[],
        limits=dict(
            grade=GRADE,
            max_along_m=MAX_ALONG_M,
            max_across_m=MAX_ACROSS_M,
            max_depth_m=MAX_DEPTH_M,
            abutment_keep_m=ABUTMENT_KEEP_M,
            water_keep_m=WATER_KEEP_M,
        ),
    )
    if not enabled:
        record["status"] = "Disabled"
        return terrain, record
    byid = {f.get("id"): f for f in features}
    bridges = [
        f
        for f in features
        if f["properties"].get("kind") == "bridge"
        and f["geometry"]["type"] == "LineString"
        and f["properties"].get("structure") == "centerline"
        and not f["properties"].get("tunnel")
        and not f["properties"].get("roof_access")
    ]
    crossers = [
        f
        for f in features
        if f["properties"].get("kind") in {"road", "rail", "path"}
        and f["geometry"]["type"] == "LineString"
        and not f["properties"].get("tunnel")
        and not f["properties"].get("indoor")
        and f["properties"].get("location") != "underground"
        and not f["properties"].get("deck_outline_id")
        and not f["properties"].get("standalone_deck")
    ]
    if not bridges or not crossers:
        return terrain, record
    found = []
    tree = STRtree([shape(f["geometry"]) for f in crossers])
    for bridge in bridges:
        line = shape(bridge["geometry"])
        for k in tree.query(line, predicate="crosses"):
            found.append((bridge, crossers[int(k)], line.intersection(shape(crossers[int(k)]["geometry"]))))
    if not found:
        return terrain, record
    terrain, refined = refine(terrain)
    record["refined_to_m"] = TARGET_STEP_M if refined else None
    lat = Lattice(terrain)
    original = lat.E.copy()
    X, Z = lat.nodes()
    keep = np.zeros(lat.E.shape, dtype=bool)
    # Abutments: the ends of every bridge centerline and of every modelled deck axis, and its bank samples (the
    # points whose ground sets the deck's grade).
    anchors = [
        p for b in bridges for p in (b["geometry"]["coordinates"][0], b["geometry"]["coordinates"][-1])
    ]
    for f in features:
        props = f["properties"]
        if props.get("deck_axis"):
            anchors += [props["deck_axis"][0], props["deck_axis"][-1], *(props.get("bank_samples") or [])]
    for end in anchors:
        ex, ez = lat.xy(*end)
        keep |= np.hypot(X - ex, Z - ez) < ABUTMENT_KEEP_M
    w, s, e, n = terrain["bbox"]
    lonlat = lambda x, z: (w + x / lat.mx, n - z / lat.mz)
    for f in features:
        kind, geom = f["properties"].get("kind"), f["geometry"]["type"]
        if (
            geom not in {"Polygon", "MultiPolygon"}
            or kind not in {"water", "building"}
            and not f["id"].startswith("building-")
        ):
            continue
        poly = shape(f["geometry"])
        box = poly.bounds
        bx0, bz1 = lat.xy(box[0], box[1])
        bx1, bz0 = lat.xy(box[2], box[3])
        # Water keeps a wide margin; a building keeps the lattice nodes within one step of its footprint, so a
        # building smaller than a lattice cell still stands on unchanged ground.
        margin = WATER_KEEP_M if kind == "water" else 1.5 * max(lat.dx, lat.dz)
        sel = (X >= bx0 - margin) & (X <= bx1 + margin) & (Z >= bz0 - margin) & (Z <= bz1 + margin)
        for j, i in zip(*np.nonzero(sel)):
            p = Point(*lonlat(X[j, i], Z[j, i]))
            if poly.distance(p) * lat.mz <= margin:
                keep[j, i] = True
    depression = np.zeros(lat.E.shape)
    for bridge, crosser, at in found:
        points = (
            [at]
            if at.geom_type == "Point"
            else [g for g in getattr(at, "geoms", []) if g.geom_type == "Point"]
        )
        for point in points:
            entry = _one(lat, bridge, crosser, point, byid, keep, X, Z)
            if entry.get("skipped"):
                record["skipped"].append(entry)
            else:
                depression = np.maximum(depression, entry.pop("_depression"))
                record["corrections"].append(entry)
    depression[keep] = 0
    lat.E = original - depression
    for entry in record["corrections"]:
        cx, cz = lat.xy(*entry["lonlat"])
        entry["crossed_ground_after_m"] = round(
            _envelope(lat, cx, cz, entry["_ux"], entry["_uz"], entry["_half"]), 2
        )
        entry["clearance_after_m"] = round(
            entry["deck_grade_m"] - UNDERSIDE - entry["crossed_ground_after_m"] - STREET, 2
        )
        for key in ("_ux", "_uz", "_half"):
            entry.pop(key)
    changed = depression > 0.01
    record["nodes_changed"] = int(changed.sum())
    record["max_change_m"] = round(float(depression.max()), 2)
    terrain = dict(terrain, elevations=np.round(lat.E, 2).ravel().tolist())
    return terrain, record


def _envelope(lat, x, z, ux, uz, half, E=None):
    """Highest ground under the crossed street within 8 m along it and across its width (as geometry.js reads it)."""
    return max(
        lat.at(x + ux * a - uz * c, z + uz * a + ux * c, E)
        for a in (-8, -4, 0, 4, 8)
        for c in (-half, 0, half)
    )


def _one(lat, bridge, crosser, point, byid, keep, X, Z):
    bp, cp = bridge["properties"], crosser["properties"]
    cx, cz = lat.xy(point.x, point.y)
    coords = bridge["geometry"]["coordinates"]
    entry = dict(bridge=bridge["id"], crossed=crosser["id"], lonlat=[round(point.x, 7), round(point.y, 7)])
    # The deck grade the game draws at the crossing: an outline's axis between its bank samples, else the centerline's
    # end ground (geometry.js bridgeElevation), plus a configured lift.
    outline = byid.get(bp.get("deck_outline_id")) if bp.get("deck_outline_id") else None
    if outline and outline["properties"].get("deck_axis"):
        axis = outline["properties"]["deck_axis"]
        banks = outline["properties"].get("bank_samples") or [axis[0], axis[-1]]
        a, b, lift = axis[0], axis[-1], outline["properties"].get("deck_lift_m", 0) or 0
        ya, yb = lat.at(*lat.xy(*banks[0])), lat.at(*lat.xy(*banks[-1]))
    else:
        a, b, lift = coords[0], coords[-1], 0
        ya, yb = lat.at(*lat.xy(*a)), lat.at(*lat.xy(*b))
    ax, az = lat.xy(*a)
    bx, bz = lat.xy(*b)
    L2 = (bx - ax) ** 2 + (bz - az) ** 2 or 1
    t = min(max(((cx - ax) * (bx - ax) + (cz - az) * (bz - az)) / L2, 0), 1)
    grade = ya + (yb - ya) * t + lift
    edge = min(math.hypot(cx - ax, cz - az), math.hypot(cx - bx, cz - bz))
    entry["deck_grade_m"] = round(grade, 2)
    if edge < 1:
        return dict(entry, skipped="meets the deck at its end (an approach, not a crossing)")
    # The crossed way's direction at the crossing and its half width.
    cl = shape(crosser["geometry"])
    d = cl.project(point)
    p0, p1 = cl.interpolate(max(d - 1e-5, 0)), cl.interpolate(min(d + 1e-5, cl.length))
    vx, vz = (p1.x - p0.x) * lat.mx, (p0.y - p1.y) * lat.mz
    norm = math.hypot(vx, vz) or 1
    ux, uz = vx / norm, vz / norm
    half = (cp.get("width") if isinstance(cp.get("width"), (int, float)) and cp.get("width") > 0 else 6) / 2
    target = grade - UNDERSIDE - _need(cp) - STREET
    before = _envelope(lat, cx, cz, ux, uz, half)
    entry.update(
        crossed_kind=cp["kind"],
        need_m=_need(cp),
        crossed_ground_before_m=round(before, 2),
        clearance_before_m=round(grade - UNDERSIDE - before - STREET, 2),
    )
    depth = before - target
    if depth <= 0.05:
        return dict(entry, skipped="already clears")
    if depth > MAX_DEPTH_M:
        return dict(entry, skipped=f"needs {depth:.1f} m, more than {MAX_DEPTH_M} m")
    deck_half = (bp.get("width") if isinstance(bp.get("width"), (int, float)) else 10) / 2
    step = max(lat.dx, lat.dz)
    # Along: signed distance from the crossing on the crossed way's straight line; across: distance from it.
    s = (X - cx) * ux + (Z - cz) * uz
    c = np.abs(-(X - cx) * uz + (Z - cz) * ux)
    full_along = deck_half + step
    along_len = min(MAX_ALONG_M - full_along, depth / GRADE)
    full_across = half + step
    across_len = min(MAX_ACROSS_M, max(2 * depth, step * 1.5))
    shape_ = np.clip(1 - (np.abs(s) - full_along) / along_len, 0, 1) * np.clip(
        1 - (c - full_across) / across_len, 0, 1
    )
    shape_[keep] = 0
    # The drop the lattice actually gives under the street per metre of depth; protected nodes (abutments, water,
    # buildings) near the crossing can make it too small, and then the crossing is left as it is.
    reach = before - _envelope(lat, cx, cz, ux, uz, half, lat.E - shape_)
    if reach < 0.6:
        return dict(
            entry,
            skipped=f"protected ground (abutment, water or building) leaves {reach:.2f} of the depth reachable",
        )
    # Never dig more than twice the depth the street needs: the rest of the envelope is held by protected ground.
    cap = min(MAX_DEPTH_M, 2 * depth)
    scale = min(depth / reach, cap)
    for _ in range(4):
        short = _envelope(lat, cx, cz, ux, uz, half, lat.E - shape_ * scale) - target
        if short <= 0.05 or scale >= cap:
            break
        scale = min(scale + short / reach, cap)
    entry.update(
        depth_m=round(scale, 2),
        along_m=round(full_along + along_len, 1),
        across_m=round(full_across + across_len, 1),
        grade_along=round(scale / along_len, 3),
        nodes=int((shape_ * scale > 0.01).sum()),
        _depression=shape_ * scale,
        _ux=ux,
        _uz=uz,
        _half=half,
    )
    return entry
