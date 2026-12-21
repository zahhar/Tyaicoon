# SPDX-License-Identifier: GPL-3.0-or-later
"""Things that stand on an airfield at rest: the control tower, windsocks, jet bridges, floodlight masts, the perimeter
fence and the ground vehicles parked at the stands, from OSM `aeroway=*` features and rules.

An area with an `airfield` block (and `airfield.objects` not false) gets an object layer, `airfield_objects`, next to the
paint of airfield.py and the lights of airfield_lights.py. Each object is one row: kind, position, heading, up to three
size parameters, and two statuses. Mapped things come first (Observed position); a rule fills in what the map lacks.
Every number of a rule is one constant below. The statuses follow the airports guide:

- Observed: the mapped position or shape (a tower node, a jet bridge way, a fence way, a windsock, a mast);
- Derived: computed from observed values (a jet bridge's heading from its way);
- Estimated: a default or a rule from other values (the height of a tower with no `height`);
- Synthetic: invented by a rule for the scene and not on any map (the ground vehicles, a windsock beside a runway that has
  none, floodlight masts along the apron edge). Synthetic objects are placed deterministically, seeded by the id of the
  stand or runway they belong to, so a rebuild and a window that overlaps another produce the same rows.

Rules (the names are the constants):

- control tower: `aeroway=tower|control_tower`, `building=control_tower`, or `man_made=tower` with `tower:type=
  airport_control|aircraft_control`. Height from `height`, else `building:levels` x LEVEL_M, else by the longest runway
  (TOWER_HEIGHTS, Estimated). Where the tower stands on a building of the scene, the building wins: the footprint is
  already drawn, with its own height evidence and the landmark and roof rules, so no second tower is added (the report
  says which won and why). The cab is lit at night.
- windsock: mapped `aeroway=windsock`; else one Synthetic beside each runway, WINDSOCK_TDZ_M from the way's first end and
  WINDSOCK_SIDE_M from the centre line (stepping out until clear of pavement and buildings), unless a mapped one is within WINDSOCK_COVER_M of that spot.
- jet bridge: only mapped `aeroway=jet_bridge` ways (or areas, by their long axis), never invented. The rotunda is at the end nearer a terminal.
- floodlight mast: mapped (`man_made=mast|tower` with `tower:type=lighting`, or `lamp_mount=high_mast`) within
  MAST_REACH_M of an apron, taxiway or runway; else Synthetic along the apron edge, MAST_INSET_M inside it every
  MAST_SPACING_M, only where the edge is MAST_TAXI_CLEAR_M or more from every taxi centre line and the spot is clear of
  the stands, buildings and water, MAST_RUNWAY_CLEAR_M from a runway edge and not between a runway and a parallel
  taxiway; thinned evenly to MAST_MAX_PER_APRON per apron. The row's heading is the aim of its light pool.
- perimeter fence: mapped `barrier=fence` within FENCE_REACH_M of the airfield, cut into pieces of FENCE_PIECE_M or less
  (cut from each way's own start); where an `aeroway=aerodrome` outline is mapped, only pieces within
  FENCE_OUTLINE_TOL_M of it.
- ground equipment, Synthetic: EQUIPPED_SHARE of the stands (chosen by a hash of the id; class A stands get none) get a
  ground power unit, a belt loader and a baggage tug with 2 or 3 carts; a stand no jet bridge serves also gets mobile
  stairs. Each vehicle takes the first free slot of a priority list (the service positions, then a row at the head of the
  stand, then the wingtip strips: `_service_candidates`), clear of the stand's aircraft envelope, every lead-in line and
  painted number, taxiways, runways, buildings, water and other vehicles, and on the apron where one is mapped. Per apron
  (chosen by a hash over all its stands, so any window agrees): one fuel bowser (two over BOWSER_TWO_M2) and an apron bus
  for about a third of the remote stands. Per airfield: a follow-me car near the tower or the apron entrance; a fire truck
  at each fire station; a de-icing truck at each `aeroway=deicing_pad`. A vehicle with no free slot is
  counted in `dropped` (and by reason in `dropBuckets`).

`airfield_objects` is a pure function of the features and the configuration. `object_layer` reads an area.

    "airfield": {"markings": true, "objects": true, "equipment_share": 0.6, "mast_height_m": 25}
"""

import hashlib
import math
from collections import Counter

from shapely import STRtree, union_all
from shapely.geometry import LineString, Point, Polygon
from shapely.ops import nearest_points

from .airfield_features import from_extract
from .airfield_stands import NOSE_WHEEL_FRACTION, config_number, WING_MARGIN_M, derive_stands, envelope, lead_zone, stand_paint
from .osm_values import length_m

VERSION = 1
KINDS = ("tower", "windsock", "jetbridge", "mast", "fence", "stairs", "baggage", "beltloader", "gpu", "bowser", "bus",
         "followme", "deicer", "firetruck")
KIND_NAMES = {
    "tower": "control tower", "windsock": "windsock", "jetbridge": "jet bridge", "mast": "floodlight mast",
    "fence": "perimeter fence", "stairs": "mobile boarding stairs", "baggage": "baggage tug with carts",
    "beltloader": "belt loader", "gpu": "ground power unit", "bowser": "fuel bowser", "bus": "apron bus",
    "followme": "follow-me car", "deicer": "de-icing truck", "firetruck": "fire truck",
}
# What p1, p2 and p3 of a row mean, by kind (None: unused).
PARAMS = {
    "tower": ("height m", "shaft base diameter m", "cab width m"),
    "windsock": ("pole height m", "sock length m", None),
    "jetbridge": ("length m", None, None),
    "mast": ("height m", "lamp heads", None),            # heading: where the floodlights are aimed
    "fence": ("piece length m", "height m", None),
    "baggage": ("carts", None, None),
}
STATUSES = ("Observed", "Derived", "Estimated", "Synthetic")
OBSERVED, DERIVED, ESTIMATED, SYNTHETIC = range(4)
COLUMNS = ("id", "lon", "lat", "kind", "heading", "p1", "p2", "p3", "status", "paramStatus")
# `heading` is the true bearing in degrees of the object's front: of a vehicle its direction of travel, of a jet bridge
# from the rotunda to the cab, of a fence piece from its start to its end, of a windsock where the sock points, of a
# floodlight mast the bearing its lamps are aimed (at the nearest stand, else into the apron).

# Tower.
LEVEL_M = 3.5                                       # height of a storey for `building:levels`
TOWER_HEIGHTS = ((2400.0, 38.0), (1500.0, 30.0), (0.0, 20.0))   # (longest runway from m, height m), Estimated
WIDTH_RANGE_M, MAST_RANGE_M, FENCE_RANGE_M = (3.0, 150.0), (8.0, 60.0), (0.5, 10.0)   # believable mapped values
TOWER_RANGE_M = (10.0, 150.0)                       # a mapped tower height outside this is not believed
TOWER_SHAFT_RATIO, TOWER_SHAFT_MIN_M, TOWER_SHAFT_MAX_M = 0.20, 4.5, 9.0     # shaft base diameter / height
TOWER_CAB_RATIO, TOWER_CAB_MIN_M, TOWER_CAB_MAX_M = 0.30, 7.5, 14.0          # cab width / height
# Windsock.
WINDSOCK_POLE_M, WINDSOCK_SOCK_M = 8.0, 3.6
WINDSOCK_TDZ_M, WINDSOCK_COVER_M = 300.0, 200.0
WINDSOCK_SIDE_M, WINDSOCK_MIN_EDGE_M, WINDSOCK_STEP_M, WINDSOCK_CLEAR_M, WINDSOCK_TRIES = 80.0, 30.0, 25.0, 4.0, 8
WINDSOCK_MIN_RUNWAY_M = 300.0                       # a scrap of a runway way gets none
WINDSOCK_YAW_DEG = 20.0                             # the sock points along the runway, turned by up to this by the seed
# Jet bridge.
JET_MIN_M, JET_MAX_M = 6.0, 60.0
JET_REACH_M = 40.0                                  # a stand within this of a bridge's stand end is a contact stand
# Floodlight mast.
MAST_REACH_M, MAST_HEIGHT_M, MAST_HEADS = 60.0, 25.0, 4
MAST_SPACING_M, MAST_INSET_M, MAST_TAXI_CLEAR_M, MAST_COVER_M = 60.0, 7.0, 35.0, 40.0
MAST_MAX_PER_APRON, MAST_MIN_APRON_M2 = 24, 8000.0
MAST_RUNWAY_CLEAR_M = 75.0                          # a synthetic mast stands at least this far from a runway's edge
MAST_STRIP_REACH_M, MAST_STRIP_MIN_TAXI_M, PARALLEL_DEG = 300.0, 100.0, 20.0
MAST_AIM_REACH_M = 150.0                            # a mast is aimed at a stand this near, else into the apron
# Fence.
FENCE_REACH_M, FENCE_HEIGHT_M, FENCE_PIECE_M, FENCE_OUTLINE_TOL_M = 200.0, 2.4, 24.0, 30.0
FENCE_MIN_M = 6.0
# Ground equipment.
EQUIPPED_SHARE = 0.6
SALT = "airfield-objects-1"                         # changes the picture of the whole airport, deliberately: bump with the layout
BOWSER_TWO_M2, BUS_EVERY_N = 60000.0, 3
# Vehicle footprints (length along the front, width) in metres; also drawn by game/src/airfield-objects.js.
VEHICLES = {
    "stairs": (6.8, 2.4), "beltloader": (6.6, 2.2), "gpu": (2.6, 1.3), "bowser": (9.0, 2.5), "bus": (12.0, 2.55),
    "followme": (4.6, 1.9), "deicer": (9.5, 2.6), "firetruck": (10.5, 2.6), "tug": (2.8, 1.5), "cart": (3.0, 1.9),
}
CART_GAP_M = 0.7
# Places in the stand frame, f ahead of the nose wheel and l to the left of the heading, as fractions of the aircraft's
# length (F) and fuselage width / wingspan; the vehicle's front points `yaw` degrees clockwise of the stand's heading.
DOOR_FRACTION, HOLD_FRACTION, TRAIN_FRACTION = -0.03, -0.52, -0.55      # of the length behind the nose wheel
BELT_FORWARD_FRACTION, BOWSER_FRACTION = -0.17, -0.40                   # the forward hold; the bowser's place beside the right wing
HEAD_GAP_M, HEAD_ROW_GAP_M, HEAD_COLUMN_GAP_M, HEAD_SIDE_M = 4.0, 1.0, 1.0, 3.2   # the equipment area ahead of the nose
HEAD_ROWS, HEAD_COLUMNS = 3, 4
TRAIN_SIDE_M = 5.0                                  # a train parked ahead of the nose waits this far beside the fuselage line
FLANK_GAP_M = 0.8                                   # beside the wingtip clearance line, between this stand and its neighbour
BOWSER_EVERY_N, BOWSER_MAX = 12, 8
NUMBER_KEEP_M = 0.8                                 # vehicles keep this clear of a painted stand number
DOOR_GAP_M, HOLD_GAP_M = 0.45, 0.5                  # between the fuselage and a vehicle beside it
TRAIN_OFFSET_M = 12.0                               # the baggage train waits this far right of the heading
NOSE_GAP_M, BUS_AHEAD_M, BUS_LEFT_M = 1.8, 9.0, 8.0
BOWSER_GAP_M = 1.4                                  # between the wing envelope and the bowser
# Search for a spot near an anchor (follow-me, de-icing truck): rings every SEARCH_STEP_M out to SEARCH_MAX_M.
SEARCH_STEP_M, SEARCH_MAX_M = 4.0, 80.0
FOLLOWME_TOWER_REACH_M = 120.0                      # the follow-me car waits by the tower when it is this near an apron, else at the apron entrance
AIRFIELD_REACH_M = 800.0                            # a fire station further from the airfield than this is the town's
APRON_TOLERANCE_M = 0.3
TAXI_MARGIN_M = 0.5
MARGIN_M = 0.0                                      # objects belong to the window they stand in
DUPLICATE_M = {"mast": 2.0, "tower": 25.0, "jetbridge": 0.0}   # jet bridges are never merged by distance: two can share a rotunda node
DEDUPE_M = 1.0
MAST_LAMP_MATCH_M = 4.0                             # a street lamp this near a mapped airfield mast is the same fixture
FAR_KINDS = ("tower", "mast")                       # what stays loaded at a distance
FAR_MAX_ROWS = 64
FAR_CLUSTER_M = 2500.0


def _bearing(direction):
    return math.degrees(math.atan2(direction[0], direction[1])) % 360.0


def _unit(dx, dy):
    norm = math.hypot(dx, dy)
    return (dx / norm, dy / norm) if norm > 1e-9 else (0.0, 1.0)


def _hash(*parts):
    """A deterministic integer from the parts: the seed of a choice (Python's own hash differs from run to run)."""
    return int.from_bytes(hashlib.sha1(":".join((SALT, *map(str, parts))).encode()).digest()[:8], "big")


def _rect(x, y, bearing, length, width, shift=0.0):
    """The rectangle of a vehicle: front towards `bearing`, centred `shift` m ahead of (x, y)."""
    b = math.radians(bearing)
    fx, fy = math.sin(b), math.cos(b)
    cx, cy = x + fx * shift, y + fy * shift
    return Polygon([(cx + fx * a - fy * c, cy + fy * a + fx * c) for a, c in
                    ((length / 2, width / 2), (length / 2, -width / 2), (-length / 2, -width / 2), (-length / 2, width / 2))])


def _point(geometry):
    return geometry if geometry.geom_type == "Point" else geometry.representative_point()


class Blocked:
    """Polygons a vehicle or a mast may not stand on: {label: [polygon]} as airfield_lights.blocked_areas gives them."""

    def __init__(self, blocked):
        self.groups = [(label, STRtree(geoms), geoms) for label, geoms in (blocked or {}).items() if geoms]

    def hit(self, shape):
        for label, tree, geoms in self.groups:
            if any(geoms[i].intersects(shape) for i in tree.query(shape)):
                return label
        return None


class Index:
    """A set of polygons that vehicles must keep out of, with the reason."""

    def __init__(self, reason):
        self.reason, self.geoms, self.tree = reason, [], None

    def add(self, *geoms):
        self.geoms += [g for g in geoms if g is not None and not g.is_empty]
        self.tree = None

    def hits(self, shape):
        if not self.geoms:
            return False
        if self.tree is None:
            self.tree = STRtree(self.geoms)
        return any(self.geoms[i].intersects(shape) for i in self.tree.query(shape))


class Layer:
    """The rows of one area: collects objects with statuses and counts what was left out."""

    def __init__(self, bounds):
        self.bounds, self.items, self.dropped = bounds, [], Counter()

    def inside(self, x, y):
        if not self.bounds:
            return True
        x0, y0, x1, y1 = self.bounds
        return x0 - MARGIN_M <= x <= x1 + MARGIN_M and y0 - MARGIN_M <= y <= y1 + MARGIN_M

    def add(self, key, kind, x, y, heading, params=(None, None, None), status=SYNTHETIC, param_status=SYNTHETIC, footprint=None):
        if not self.inside(x, y):
            self.dropped["outside the area"] += 1
            return None
        item = dict(id=key, kind=kind, x=x, y=y, heading=round(heading % 360.0, 1), p=tuple(params), status=status,
                    param_status=param_status, footprint=footprint)
        self.items.append(item)
        return item


def _within(value, low, high):
    """`value` when it is a finite number from `low` to `high`, else None (a map tag nobody should believe)."""
    return value if value is not None and math.isfinite(value) and low <= value <= high else None


def _lines(features, role, config, default_width):
    """[(id, centre line, width, tags)] of the linear features of a role (a closed way or a point is no line)."""
    out = []
    for feature in features:
        if feature.role != role or feature.geometry.geom_type not in {"LineString", "MultiLineString"}:
            continue
        parts = feature.geometry.geoms if feature.geometry.geom_type == "MultiLineString" else [feature.geometry]
        width = _within(length_m(feature.tags.get("width")), *WIDTH_RANGE_M) or default_width
        out += [(feature.id, part, width, feature.tags) for part in parts if part.length > 0]
    return out


def _tower_height(tags, runway_m, notes=None):
    """(height, status): `height` (Observed) or `building:levels` x LEVEL_M (Derived) when finite and within
    TOWER_RANGE_M, else the rule by runway length (Estimated). A tag outside the range is counted in `notes`."""
    low, high = TOWER_RANGE_M
    value = length_m(tags.get("height"))
    if value is not None and low <= value <= high:
        return value, OBSERVED
    levels = tags.get("building:levels") or tags.get("levels")
    try:
        number = float(levels) if levels else None
    except ValueError:
        number = None
    if number is not None and math.isfinite(number) and low <= number * LEVEL_M <= high:
        return number * LEVEL_M, DERIVED
    if notes is not None and (tags.get("height") or levels):
        notes["tower height tag out of range or not a number"] += 1
    return next(h for m, h in TOWER_HEIGHTS if runway_m >= m), ESTIMATED


def _towers(layer, features, runway_m, blocked, runways, summary):
    for feature in features:
        if feature.role != "tower":
            continue
        p = _point(feature.geometry)
        on_building = None
        if blocked is not None:
            for label, tree, geoms in blocked.groups:
                if label == "inside a building" and any(geoms[i].buffer(1.0).intersects(p) or geoms[i].intersects(feature.geometry)
                                                        for i in tree.query(p.buffer(1.0))):
                    on_building = True
        record = dict(id=feature.id, position=(round(p.x, 2), round(p.y, 2)))
        if on_building:
            record.update(wins="building", why="the tower stands on a building of the scene; its footprint, height evidence, "
                          "landmark and roof rules apply, so no second tower is drawn")
            layer.dropped["tower is a building of the scene"] += 1
            summary["towers"].append(record)
            continue
        height, hstatus = _tower_height(feature.tags, runway_m, layer.dropped)
        shaft = min(TOWER_SHAFT_MAX_M, max(TOWER_SHAFT_MIN_M, TOWER_SHAFT_RATIO * height))
        cab = min(TOWER_CAB_MAX_M, max(TOWER_CAB_MIN_M, TOWER_CAB_RATIO * height))
        heading = 0.0
        if runways:
            near = min(runways, key=lambda r: (r[1].distance(p), r[0]))[1]
            q = near.interpolate(near.project(p))
            heading = _bearing(_unit(q.x - p.x, q.y - p.y))
        item = layer.add(f"tower-{feature.id}", "tower", p.x, p.y, heading, (round(height, 1), round(shaft, 1), round(cab, 1)),
                         OBSERVED, hstatus)
        record.update(wins="object" if item else "outside the area", heightM=round(height, 1), heightStatus=STATUSES[hstatus])
        summary["towers"].append(record)


def _windsocks(layer, features, runways, pavement=None, blocked=None):
    """Mapped windsocks, then one Synthetic per runway: beside the touchdown zone, WINDSOCK_SIDE_M from the centre line (a
    further WINDSOCK_STEP_M at a time when that is on pavement or a blocked area, on either side), unless a mapped one
    is within WINDSOCK_COVER_M of the spot. Nothing is placed on the runway's pavement, a taxiway, an apron or a
    building."""
    mapped = []
    for feature in features:
        if feature.role == "windsock":
            p = _point(feature.geometry)
            mapped.append(p)
            near = min(runways, key=lambda r: (r[1].distance(p), r[0]), default=None)
            base = _bearing(_tangent(near[1], near[1].project(p))) if near else 0.0
            turn = ((_hash("windsock", feature.id) % 1000) / 1000.0 * 2 - 1) * WINDSOCK_YAW_DEG
            layer.add(f"windsock-{feature.id}", "windsock", p.x, p.y, base + turn,
                      (WINDSOCK_POLE_M, WINDSOCK_SOCK_M, None), OBSERVED, ESTIMATED)
    for key, line, width, _ in runways:
        if line.length < WINDSOCK_MIN_RUNWAY_M or line.coords[0] == line.coords[-1]:
            continue
        s = min(WINDSOCK_TDZ_M, line.length / 2)
        base = line.interpolate(s)
        d = _tangent(line, s)
        first = 1 if _hash("windsock-side", key) % 2 == 0 else -1
        spot = None
        for k in range(WINDSOCK_TRIES):
            side = first if k % 2 == 0 else -first
            off = max(WINDSOCK_SIDE_M, width / 2 + WINDSOCK_MIN_EDGE_M) + (k // 2) * WINDSOCK_STEP_M
            x, y = base.x - d[1] * side * off, base.y + d[0] * side * off
            shape = Point(x, y).buffer(WINDSOCK_CLEAR_M)
            if (pavement is not None and pavement.intersects(shape)) or (blocked and blocked.hit(shape)):
                continue
            spot = (x, y)
            break
        if spot is None:
            layer.dropped["windsock beside a runway: no free spot"] += 1
            continue
        if any(math.hypot(p.x - spot[0], p.y - spot[1]) <= WINDSOCK_COVER_M for p in mapped):
            continue
        turn = ((_hash("windsock", key) % 1000) / 1000.0 * 2 - 1) * WINDSOCK_YAW_DEG
        layer.add(f"windsock-r{key.lstrip('w')}", "windsock", spot[0], spot[1], _bearing(d) + turn, (WINDSOCK_POLE_M, WINDSOCK_SOCK_M, None),
                  SYNTHETIC, ESTIMATED)


def _tangent(line, s):
    a, b = line.interpolate(max(0.0, s - 1.0)), line.interpolate(min(line.length, s + 1.0))
    return _unit(b.x - a.x, b.y - a.y)


def _bridge_line(geometry):
    """The centre line of a mapped jet bridge: a way as it is, an area (or a closed way) by the long axis of its minimum
    rotated rectangle. None for a point or anything else."""
    if geometry.geom_type == "LineString" and geometry.is_closed and len(geometry.coords) >= 4:
        geometry = Polygon(geometry.coords)
    if geometry.geom_type == "MultiPolygon":
        geometry = max(geometry.geoms, key=lambda g: g.area)
    if geometry.geom_type == "Polygon":
        rect = geometry.minimum_rotated_rectangle
        if rect.geom_type != "Polygon":
            return None
        c = list(rect.exterior.coords)
        e1, e2 = (c[1][0] - c[0][0], c[1][1] - c[0][1]), (c[2][0] - c[1][0], c[2][1] - c[1][1])
        (a, b) = ((c[1], c[2]), (c[3], c[0])) if math.hypot(*e1) >= math.hypot(*e2) else ((c[0], c[1]), (c[2], c[3]))
        return LineString([((a[0][0] + a[1][0]) / 2, (a[0][1] + a[1][1]) / 2), ((b[0][0] + b[1][0]) / 2, (b[0][1] + b[1][1]) / 2)])
    return geometry if geometry.geom_type == "LineString" else None


def _jet_bridges(layer, features, terminals):
    """Mapped jet bridges as rows; returns [(id, rotunda point, cab point)] for the contact stand test. A bridge mapped as
    an area is drawn along its long axis; one mapped as a node has no direction and is counted as dropped."""
    found = []
    for feature in features:
        if feature.role != "jet_bridge":
            continue
        if feature.geometry.geom_type == "Point":
            layer.dropped["jet bridge mapped as a node: no direction"] += 1
            continue
        line = _bridge_line(feature.geometry)
        if line is None:
            layer.dropped["jet bridge geometry is not a way or an area"] += 1
            continue
        if not JET_MIN_M <= line.length <= JET_MAX_M:
            layer.dropped["jet bridge length out of range"] += 1
            continue
        a, b = Point(line.coords[0]), Point(line.coords[-1])
        if terminals:
            da, db = (min(t.distance(p) for t in terminals) for p in (a, b))
            if db < da - 0.5:
                a, b = b, a
        d = _unit(b.x - a.x, b.y - a.y)
        if layer.add(f"jetbridge-{feature.id}", "jetbridge", a.x, a.y, _bearing(d), (round(line.length, 1), None, None),
                     OBSERVED, DERIVED):
            found.append((feature.id, a, b))
    return found


def _aim(p, stands, aprons):
    """The bearing a floodlight mast at `p` is aimed: at the nearest stand's stop position within MAST_AIM_REACH_M, else at
    a point inside the nearest apron, else north. The game centres the mast's light pool there (Derived)."""
    near = min(stands, key=lambda s: (math.hypot(s.xy[0] - p.x, s.xy[1] - p.y), s.id), default=None)
    if near is not None and math.hypot(near.xy[0] - p.x, near.xy[1] - p.y) <= MAST_AIM_REACH_M:
        return _bearing(_unit(near.xy[0] - p.x, near.xy[1] - p.y))
    apron = min(aprons, key=lambda a: (a[1].distance(p), a[0]), default=None)
    if apron is not None:
        inside = apron[1].representative_point()
        return _bearing(_unit(inside.x - p.x, inside.y - p.y))
    return 0.0


def _masts(layer, features, aprons, taxi, runway_lines, zones, blocked, summary, stands=()):
    """`aprons` is [(id, polygon)]; `stands` the derived stands (the masts are aimed at them)."""
    near = [*(a for _, a in aprons), *(line.buffer(MAST_REACH_M) for line, _ in taxi),
            *(line.buffer(MAST_REACH_M) for _, line, _, _ in runway_lines)]
    mapped = []
    for feature in features:
        if feature.role != "mast":
            continue
        p = _point(feature.geometry)
        if not any(g.distance(p) <= MAST_REACH_M for g in near):
            layer.dropped["mapped mast away from the airfield"] += 1
            continue
        height = _within(length_m(feature.tags.get("height")), *MAST_RANGE_M)
        if feature.tags.get("height") and height is None:
            layer.dropped["mast height tag out of range or not a number"] += 1
        status = OBSERVED if height else ESTIMATED
        heads = MAST_HEADS
        try:
            heads = int(feature.tags.get("lamp:count") or feature.tags.get("lamps") or MAST_HEADS)
        except ValueError:
            pass
        if layer.add(f"mast-{feature.id}", "mast", p.x, p.y, _aim(p, stands, aprons), (round(height if status == OBSERVED else summary["config"]["mast_height_m"], 1),
                                                                    max(1, min(heads, 8)), None), OBSERVED, status):
            mapped.append(p)
    summary["masts"]["mapped"] = len(mapped)
    spacing = float(summary["config"]["mast_spacing_m"])
    height = float(summary["config"]["mast_height_m"])
    runway_edges = union_all([line.buffer(w / 2) for _, line, w, _ in runway_lines] or [Polygon()])
    placed = 0
    for apron_id, apron in aprons:
        if apron.area < MAST_MIN_APRON_M2:
            continue
        inner = apron.buffer(-MAST_INSET_M)
        if inner.is_empty:
            continue
        parts = sorted(getattr(inner, "geoms", [inner]), key=lambda g: -g.area)
        ring = LineString(parts[0].exterior.coords)
        coords = list(ring.coords)[:-1]
        start = min(range(len(coords)), key=lambda i: coords[i])                 # the lowest vertex, so the walk is the same every time
        ring = LineString(coords[start:] + coords[:start] + [coords[start]])
        count = max(1, int(ring.length // spacing))
        candidates = []
        for k in range(count):
            q = ring.interpolate(ring.length * k / count)
            spot = Point(q.x, q.y)
            if min((line.distance(spot) for line, _ in taxi), default=math.inf) < MAST_TAXI_CLEAR_M:
                layer.dropped["mast spot near a taxi line"] += 1
                continue
            if any(math.hypot(p.x - q.x, p.y - q.y) <= MAST_COVER_M for p in mapped):
                continue
            if not runway_edges.is_empty and runway_edges.distance(spot) < MAST_RUNWAY_CLEAR_M:
                layer.dropped["mast spot near a runway"] += 1
                continue
            if _between_runway_and_taxiway(spot, runway_lines, taxi):
                layer.dropped["mast spot between a runway and its parallel taxiway"] += 1
                continue
            if zones.hits(spot.buffer(1.0)):
                layer.dropped["mast spot in a stand"] += 1
                continue
            reason = blocked.hit(spot.buffer(1.0)) if blocked else None
            if reason:
                layer.dropped[f"mast spot {reason}"] += 1
                continue
            candidates.append((k, q))
        if len(candidates) > MAST_MAX_PER_APRON:               # thin evenly round the apron, never cut the walk short
            keep = {int(i * len(candidates) / MAST_MAX_PER_APRON) for i in range(MAST_MAX_PER_APRON)}
            layer.dropped["mast over the apron cap"] += len(candidates) - len(keep)
            candidates = [c for i, c in enumerate(candidates) if i in keep]
        for k, q in candidates:
            if layer.add(f"mast-a{apron_id}-{k}", "mast", q.x, q.y, _aim(Point(q.x, q.y), stands, aprons), (height, MAST_HEADS, None), SYNTHETIC, ESTIMATED):
                placed += 1
    summary["masts"]["synthetic"] = placed


def _between_runway_and_taxiway(spot, runway_lines, taxi):
    """Whether `spot` lies in the strip between a runway and a taxiway that runs parallel to it (within
    PARALLEL_DEG): its feet on the two centre lines are further from each other than the spot is from either."""
    for _, runway, _, _ in runway_lines:
        if runway.distance(spot) > MAST_STRIP_REACH_M:
            continue
        pr = runway.interpolate(runway.project(spot))
        for line, _ in taxi:
            if line.distance(spot) > MAST_STRIP_REACH_M or line.length < MAST_STRIP_MIN_TAXI_M:
                continue
            pt = line.interpolate(line.project(spot))
            gap = math.hypot(pr.x - pt.x, pr.y - pt.y)
            if gap < 1e-6 or abs(math.hypot(pr.x - spot.x, pr.y - spot.y) + math.hypot(pt.x - spot.x, pt.y - spot.y) - gap) > 3.0:
                continue
            a, b = _tangent(runway, runway.project(spot)), _tangent(line, line.project(spot))
            if abs(a[0] * b[0] + a[1] * b[1]) >= math.cos(math.radians(PARALLEL_DEG)):
                return True
    return False


def _fence(layer, features, pavement, summary):
    """Mapped `barrier=fence` that belongs to the aerodrome: where an `aeroway=aerodrome` outline is mapped, the pieces
    within FENCE_OUTLINE_TOL_M of it; otherwise the pieces within FENCE_REACH_M of the pavement. A way is cut into pieces
    of about FENCE_PIECE_M from its own start, so the ids and positions of its pieces depend on the way alone, never on
    the window or on what else is mapped; a piece stays when its middle is in the zone."""
    outlines = [f.geometry for f in features if f.role == "aerodrome" and f.geometry.geom_type in {"Polygon", "MultiPolygon"}]
    if outlines:
        zone, basis = union_all([g.boundary for g in outlines]).buffer(FENCE_OUTLINE_TOL_M), "aerodrome outline"
    elif pavement is not None and not pavement.is_empty:
        zone, basis = pavement.buffer(FENCE_REACH_M), "reach of the pavement"
    else:
        zone, basis = None, "no pavement"
    ways = pieces = 0
    total = 0.0
    for feature in features:
        if feature.role != "fence":
            continue
        parts = feature.geometry.geoms if feature.geometry.geom_type == "MultiLineString" else [feature.geometry]
        height = _within(length_m(feature.tags.get("height")), *FENCE_RANGE_M)
        for n, line in enumerate(parts):
            if line.geom_type != "LineString" or line.length < FENCE_MIN_M:
                continue
            if zone is None or not line.intersects(zone):
                layer.dropped["fence away from the airfield"] += 1
                continue
            key = f"{feature.id}" + (f"-{n}" if len(parts) > 1 else "")
            count = max(1, int(math.ceil(line.length / FENCE_PIECE_M)))
            each = line.length / count
            used = 0
            for i in range(count):
                if not zone.contains(line.interpolate((i + .5) * each)):
                    continue
                a = line.interpolate(i * each)
                d = _tangent(line, (i + .5) * each)
                if layer.add(f"fence-{key}-{i}", "fence", a.x, a.y, _bearing(d), (round(each, 2), round(height or FENCE_HEIGHT_M, 1), None),
                             OBSERVED, OBSERVED if height else ESTIMATED):
                    pieces += 1
                    used += 1
                    total += each
            if used:
                ways += 1
            else:
                layer.dropped["fence way outside the aerodrome zone"] += 1
    summary["fence"] = dict(ways=ways, pieces=pieces, pieceM=FENCE_PIECE_M, lengthM=round(total), basis=basis)


def _service_candidates(stand, kind, contact):
    """[(zone, f, l, yaw, length, width, carts)] in priority order for `kind` at `stand`: the service position of the
    real turnround first (beside the fuselage, never inside the envelope), then the equipment area ahead of the nose, then
    the strip beside the wingtip, where the vehicle waits outside the aircraft's place. See the module docstring."""
    size = stand.size
    length, span, fw = size["length"], size["span"], size["fuselage"]
    nose = NOSE_WHEEL_FRACTION * length
    out = []
    carts = None
    if kind == "baggage":
        carts = 2 + _hash("carts", stand.id) % 2
        tug, cart = VEHICLES["tug"], VEHICLES["cart"]
        vl, vw = tug[0] + carts * (cart[0] + CART_GAP_M), cart[1]
    else:
        vl, vw = VEHICLES[kind]
    inner = fw / 2 + HOLD_GAP_M
    head_f = [nose + HEAD_GAP_M + vl / 2 + row * (vl + HEAD_ROW_GAP_M) for row in range(HEAD_ROWS)]
    lateral = lambda start, side: [side * (start + k * (vw + HEAD_COLUMN_GAP_M)) for k in range(HEAD_COLUMNS)]  # noqa: E731
    flank = lambda side, pref_f, yaw: [("flank", f, side * (span / 2 + WING_MARGIN_M + FLANK_GAP_M + vw / 2), yaw, vl, vw, carts)  # noqa: E731
                                       for f in sorted((nose - vl / 2 - 1.0 - 2.0 * k for k in range(int((length - vl) // 2.0))),
                                                       key=lambda f: (abs(f - pref_f), -f))]
    if kind == "stairs":
        out += [("service", DOOR_FRACTION * length + df, inner + DOOR_GAP_M - HOLD_GAP_M + vl / 2, 90.0, vl, vw, None)
                for df in (0.0, 2.5, -2.5, 5.0)]
        out += [("head", f, l, 180.0, vl, vw, None) for f in head_f for l in lateral(fw / 2 + HEAD_SIDE_M, 1) + lateral(fw / 2 + HEAD_SIDE_M, -1)]
        out += flank(1, -0.1 * length, 0.0)
    elif kind == "beltloader":
        out += [("service", f * length + df, -(inner + vl / 2), -90.0, vl, vw, None)
                for f in (BELT_FORWARD_FRACTION, HOLD_FRACTION) for df in (0.0, -2.5, 2.5, -5.0)]
        out += [("head", f, l, 180.0, vl, vw, None) for f in head_f for l in lateral(fw / 2 + HEAD_SIDE_M, -1) + lateral(fw / 2 + HEAD_SIDE_M, 1)]
        out += flank(-1, HOLD_FRACTION * length, 0.0)
    elif kind == "baggage":
        out += [("head", nose + HEAD_GAP_M + vl / 2 + row * (vl + HEAD_ROW_GAP_M), l, 0.0, vl, vw, carts)
                for row in range(HEAD_ROWS) for l in lateral(fw / 2 + TRAIN_SIDE_M, -1) + lateral(fw / 2 + TRAIN_SIDE_M, 1)]
        out += flank(-1, TRAIN_FRACTION * length, 0.0)
        out += flank(1, TRAIN_FRACTION * length, 0.0)
    elif kind == "gpu":
        out += [("head", nose + NOSE_GAP_M + vl / 2 + row * (vl + 0.8), l, 180.0, vl, vw, None)
                for row in range(2) for l in (-2.6, -4.4, 2.6, 4.4, -6.2, 6.2)]
        out += flank(-1, nose - 3.0, 180.0)
    elif kind == "bowser":
        out += flank(-1, BOWSER_FRACTION * length, 0.0)
        out += [("head", f, l, 180.0, vl, vw, None) for f in head_f for l in lateral(fw / 2 + HEAD_SIDE_M, -1)]
        out += flank(1, BOWSER_FRACTION * length, 0.0)
    elif kind == "bus":
        out += [("head", nose + BUS_AHEAD_M + row * (vw + 1.0), side * BUS_LEFT_M, 90.0, vl, vw, None)
                for row in range(3) for side in (1, -1)]
        out += [("head", f, l, 180.0, vl, vw, None) for f in head_f for l in lateral(fw / 2 + HEAD_SIDE_M, 1) + lateral(fw / 2 + HEAD_SIDE_M, -1)]
        out += flank(1, -0.2 * length, 0.0)
    return out


STAND_KINDS = ("stairs", "beltloader", "baggage", "gpu")
REASON_BUCKETS = (("on a lead-in line", "lead-in line or stand paint"), ("on a stand number", "lead-in line or stand paint"),
                  ("on a taxiway or runway", "taxiway or runway"), ("in an aircraft's place", "aircraft envelope"),
                  ("inside a building", "building"))


def _bucket(reason):
    return next((b for r, b in REASON_BUCKETS if r == reason), "other")


def _stand_objects(layer, stands, contact_ids, aprons, apron_ok, taxi_zone, lead_zones, envelopes, paint_zone, blocked, config, summary):
    """Park the equipment of the equipped stands; returns the placed footprints. Class A stands (light aircraft) get none."""
    share = float(config["equipment_share"])
    placed = Index("overlaps another vehicle")
    keep_out = [("on a taxiway or runway", taxi_zone), ("on a lead-in line", lead_zones), ("on a stand number", paint_zone),
                ("in an aircraft's place", envelopes)]
    equipped = remote = light = 0
    chosen = []
    counts = {}
    for stand in stands:
        if stand.cls == "A":
            light += 1
            continue
        if (_hash("equip", stand.id) % 1000) / 1000.0 >= share:
            continue
        equipped += 1
        contact = stand.id in contact_ids
        remote += 0 if contact else 1
        chosen.append((stand, contact))
        counts[stand.id] = 0
        for kind in STAND_KINDS:
            if kind == "stairs" and contact:
                continue
            if _park_first(layer, stand, kind, keep_out, placed, apron_ok, blocked, f"{kind}-{stand.id}", summary):
                counts[stand.id] += 1
    summary["stands"].update(equipped=equipped, equippedShare=share, remote=remote, light=light)
    # Per apron: fuel bowsers and apron buses at equipped stands chosen by a hash of the stand id alone (one stand in
    # BOWSER_EVERY_N, one remote stand in BUS_EVERY_N), so a window picks the same ones as any other; an apron whose
    # stands all miss still gets the bowser of its lowest hash. All stands of the apron as mapped take part, whether
    # their window shows them or not: vehicles outside the window are placed, then not kept.
    by_apron = {}
    for stand, contact in chosen:
        apron = next((i for i, a in enumerate(aprons) if a.buffer(5.0).contains(Point(stand.xy))), None)
        by_apron.setdefault(apron, []).append((stand, contact))
    for apron, members in sorted(by_apron.items(), key=lambda kv: (kv[0] is None, kv[0] or 0)):
        ranked = sorted(members, key=lambda m: (_hash("bowser", m[0].id), m[0].id))
        wanted = [m for m in ranked if _hash("bowser", m[0].id) % BOWSER_EVERY_N == 0][:BOWSER_MAX] or ranked[:1]
        for stand, _ in wanted:
            if _park_first(layer, stand, "bowser", keep_out, placed, apron_ok, blocked, f"bowser-{stand.id}", summary):
                counts[stand.id] += 1
        for stand, contact in sorted(members, key=lambda m: m[0].id):
            if not contact and _hash("bus", stand.id) % BUS_EVERY_N == 0 and \
                    _park_first(layer, stand, "bus", keep_out, placed, apron_ok, blocked, f"bus-{stand.id}", summary):
                counts[stand.id] += 1
    histogram = Counter(min(n, 5) for n in counts.values())
    summary["stands"]["vehiclesPerStand"] = {str(k): histogram[k] for k in sorted(histogram)}
    summary["stands"]["withThreeOrMore"] = sum(1 for n in counts.values() if n >= 3)
    return placed


def _clear(shape, keep_out, placed, apron_ok, blocked):
    """Why a footprint may not stand there, or None."""
    for reason, index in keep_out:
        if index.hits(shape):
            return reason
    if placed.hits(shape):
        return placed.reason
    reason = blocked.hit(shape) if blocked else None
    if reason:
        return reason
    if apron_ok is not None and not apron_ok.contains(shape):
        return "off the apron"
    return None


def _park_first(layer, stand, kind, keep_out, placed, apron_ok, blocked, key, summary):
    """Park `kind` at the first free candidate of `_service_candidates` (the footprint clear of every keep-out). A vehicle
    with no free candidate is dropped and counted under the reason that blocked most of them."""
    reasons = Counter()
    for zone, f, l, yaw, length, width, carts in _service_candidates(stand, kind, False):
        x, y = stand.to_world(f, l)
        bearing = stand.bearing + yaw
        shape = _rect(x, y, bearing, length, width)
        reason = _clear(shape, keep_out, placed, apron_ok, blocked)
        if reason:
            reasons[reason] += 1
            continue
        placed.add(shape)
        # A baggage train's row is its tug's place and front: the carts follow behind it (game/src/airfield-objects.js).
        px, py = x, y
        if kind == "baggage":
            b = math.radians(bearing)
            px, py = x + math.sin(b) * (length / 2 - VEHICLES["tug"][0] / 2), y + math.cos(b) * (length / 2 - VEHICLES["tug"][0] / 2)
        item = layer.add(key, kind, px, py, bearing, (carts, None, None) if carts else (None, None, None), SYNTHETIC, SYNTHETIC, shape)
        if item:
            summary["slots"].setdefault(kind, Counter())[zone] += 1
        return item
    top = reasons.most_common(1)[0][0] if reasons else "no candidate"
    layer.dropped[f"{kind} no free slot, mostly {top}"] += 1
    summary["dropBuckets"].setdefault(kind, Counter())[_bucket(top)] += 1
    return None


def _spot_near(anchor, bearing_of, length, width, keep_out, placed, apron_ok, blocked):
    """The first free (x, y, bearing) on rings round `anchor`, nearest first, or None. `bearing_of(x, y)` gives the heading."""
    rings = int(SEARCH_MAX_M // SEARCH_STEP_M)
    for ring in range(rings + 1):
        radius = ring * SEARCH_STEP_M
        count = 1 if ring == 0 else max(8, int(2 * math.pi * radius / 6.0))
        for k in range(count):
            a = 2 * math.pi * k / count
            x, y = anchor.x + radius * math.cos(a), anchor.y + radius * math.sin(a)
            bearing = bearing_of(x, y)
            shape = _rect(x, y, bearing, length, width)
            if _clear(shape, keep_out, placed, apron_ok, blocked) is None:
                return x, y, bearing, shape
    return None


def airfield_objects(features, config=None, bounds=None, blocked=None, debug=None):
    """(objects, summary) of the airfield in `features` ([Feature] of airfield_features.py, in metres). `bounds` is the
    area [x0, y0, x1, y1]: an object whose anchor (a stand, a mapped thing) is outside it is dropped. `blocked` is
    {label: [polygon]} (buildings, water) as airfield_lights.blocked_areas gives it. Each object is a dict: id, x, y,
    kind, heading (true degrees), p (three size parameters or None), status and param_status (indexes into STATUSES), and
    for a vehicle its `footprint`. The order and the ids are deterministic whatever the order of `features`. `debug`, a dict,
    receives the working geometry (stands, taxi lines, aprons, terminals) for plots and reports."""
    config = validate_config(config or {})
    features = sorted(features, key=lambda f: (f.role, f.id))
    layer = Layer(bounds)
    summary = dict(version=VERSION, config=dict(equipment_share=config.get("equipment_share", EQUIPPED_SHARE),
                                                mast_height_m=config.get("mast_height_m", MAST_HEIGHT_M),
                                                mast_spacing_m=config.get("mast_spacing_m", MAST_SPACING_M)),
                   towers=[], masts=dict(mapped=0, synthetic=0), stands=dict(count=0), fence=dict(ways=0, pieces=0), slots={}, dropBuckets={})
    blocked_index = Blocked(blocked) if blocked else None
    taxiway_w, taxilane_w = float(config.get("taxiway_width_m", 18)), float(config.get("taxilane_width_m", 15))
    runways = [(i, line, w, t) for i, line, w, t in _lines(features, "runway", config, float(config.get("runway_width_m", 45)))]
    taxis = [(line, w) for _, line, w, _ in _lines(features, "taxiway", config, taxiway_w)]
    taxis += [(line, w) for _, line, w, _ in _lines(features, "taxilane", config, taxilane_w)]
    aprons = [(f"{f.id}" + (f"-{n}" if f.geometry.geom_type == "MultiPolygon" else ""), g)
              for f in sorted(features, key=lambda f: f.id) if f.role == "apron" and f.geometry.geom_type in {"Polygon", "MultiPolygon"}
              for n, g in enumerate(getattr(f.geometry, "geoms", [f.geometry]))]
    terminals = [f.geometry if f.geometry.geom_type != "Point" else f.geometry.buffer(15.0) for f in features if f.role == "terminal"]
    runway_m = max((line.length for _, line, _, _ in runways), default=0.0)
    runway_pavement = [line.buffer(w / 2 + TAXI_MARGIN_M, cap_style="flat") for _, line, w, _ in runways]
    taxi_pavement = [line.buffer(w / 2 + TAXI_MARGIN_M) for line, w in taxis]
    pavement = union_all([*(a for _, a in aprons), *runway_pavement, *taxi_pavement] or [Polygon()])
    summary["airfield"] = dict(runways=len(runways), taxiways=len(taxis), aprons=len(aprons), terminals=len(terminals))

    stands, lost = derive_stands([f for f in features if f.role == "stand"], taxis, terminals, config, [a for _, a in aprons])
    summary["stands"] = dict(
        count=len(stands), mapped=sum(1 for f in features if f.role == "stand"),
        byHeadingStatus=dict(Counter(s.heading_status for s in stands)), bySizeClass=dict(sorted(Counter(s.cls for s in stands).items())),
        bySizeStatus=dict(Counter(s.size_status for s in stands)), byLeadStatus=dict(Counter(s.lead_status for s in stands)),
        byHeadingRule=dict(sorted(Counter(s.heading_rule for s in stands).items())), merged=sum(s.merged for s in stands),
        leadsShortened=sum(1 for s in stands if s.lead_shortened),
        dropped=dict(lost))
    in_bounds = [s for s in stands if layer.inside(*s.xy)]
    lead_zones = Index("on a lead-in line")
    envelopes = Index("in an aircraft's place")
    for s in stands:
        lead_zones.add(lead_zone(s))
        envelopes.add(envelope(s))
    taxi_zone = Index("on a taxiway or runway")
    taxi_zone.add(*runway_pavement, *taxi_pavement)
    # A stand's zone: its aircraft's place, the apron ahead of the nose where the ground power unit and the bus stand, and
    # its lead-in line. No mast, follow-me car or fire truck goes there.
    nose_zone = Index("in a stand")
    for s in stands:
        size = s.size
        nose = 0.12 * size["length"]
        nose_zone.add(s.box(nose - size["length"], nose + 16.0, -size["span"] / 2 - 2.0, size["span"] / 2 + 2.0), lead_zone(s))
    apron_union = union_all([a for _, a in aprons]) if aprons else None
    apron_ok = apron_union.buffer(APRON_TOLERANCE_M) if apron_union is not None else None

    _towers(layer, features, runway_m, blocked_index, [(i, ln) for i, ln, _, _ in runways], summary)
    _windsocks(layer, features, [(i, ln, w, t) for i, ln, w, t in runways], pavement, blocked_index)
    bridges = _jet_bridges(layer, features, terminals)
    _masts(layer, features, aprons, taxis, runways, nose_zone, blocked_index, summary, stands)
    _fence(layer, features, pavement, summary)
    contact = {s.id for s in stands for _, _, cab in bridges if Point(s.xy).distance(cab) <= JET_REACH_M}
    summary["stands"]["contact"] = len([s for s in in_bounds if s.id in contact])
    paint_zone = Index("on a stand number")
    paint_zone.add(*(n.buffer(NUMBER_KEEP_M) for n in stand_paint(stands, 0.4, None, config)[1]))
    placed = _stand_objects(layer, stands, contact, [a for _, a in aprons], apron_ok, taxi_zone, lead_zones, envelopes, paint_zone, blocked_index, config, summary)
    keep_out = [("on a taxiway or runway", taxi_zone), ("on a lead-in line", lead_zones), ("on a stand number", paint_zone),
                ("in an aircraft's place", envelopes), ("in a stand", nose_zone)]
    # Per airfield.
    tower = next((f for f in features if f.role == "tower"), None)
    anchor = None
    if tower is not None and (apron_union is None or apron_union.distance(_point(tower.geometry)) <= FOLLOWME_TOWER_REACH_M):
        anchor = _point(tower.geometry)
    elif aprons and taxis:
        entrance = min(((line.distance(a), a, line) for line, _ in taxis for _, a in aprons), key=lambda r: r[0], default=None)
        if entrance:
            anchor = entrance[1].exterior.interpolate(entrance[1].exterior.project(nearest_points(entrance[1], entrance[2])[1]))
    if anchor is not None and taxis and layer.inside(anchor.x, anchor.y):
        def toward_runway(x, y):
            line = min(taxis, key=lambda t: (t[0].distance(Point(x, y)), t[0].length))[0]
            return _bearing(_tangent(line, line.project(Point(x, y))))

        length, width = VEHICLES["followme"]
        spot = _spot_near(anchor, toward_runway, length, width, keep_out, placed, apron_ok, blocked_index)
        if spot:
            placed.add(spot[3])
            layer.add("followme-1", "followme", spot[0], spot[1], spot[2], footprint=spot[3])
        else:
            layer.dropped["followme no free spot"] += 1
    reach = pavement.buffer(AIRFIELD_REACH_M) if not pavement.is_empty else None
    for feature in features:
        if feature.role == "fire_station":
            p = _point(feature.geometry)
            if reach is None or not reach.contains(p):
                layer.dropped["fire station away from the airfield"] += 1
                continue
            outline = feature.geometry.boundary if feature.geometry.geom_type in {"Polygon", "MultiPolygon"} else feature.geometry
            q0 = nearest_points(outline, pavement)[0]
            target = nearest_points(pavement, q0)[1]
            d = _unit(target.x - q0.x, target.y - q0.y)
            length, width = VEHICLES["firetruck"]
            x, y = q0.x + d[0] * (length / 2 + 1.0), q0.y + d[1] * (length / 2 + 1.0)
            shape = _rect(x, y, _bearing(d), length, width)
            reason = _clear(shape, [k for k in keep_out if k[0] != "in a stand"], placed, None, blocked_index)
            if reason:
                layer.dropped[f"firetruck {reason}"] += 1
                continue
            placed.add(shape)
            layer.add(f"firetruck-{feature.id}", "firetruck", x, y, _bearing(d), footprint=shape)
        elif feature.role == "deicing":
            p = _point(feature.geometry)
            line = min(taxis, key=lambda t: (t[0].distance(p), t[0].length), default=None)
            bearing = _bearing(_tangent(line[0], line[0].project(p))) if line else 0.0
            length, width = VEHICLES["deicer"]
            shape = _rect(p.x, p.y, bearing, length, width)
            if layer.inside(p.x, p.y) and not (blocked_index and blocked_index.hit(shape)):
                layer.add(f"deicer-{feature.id}", "deicer", p.x, p.y, bearing, footprint=shape)
            else:
                layer.dropped["deicer blocked"] += 1
    if debug is not None:
        debug.update(stands=stands, taxis=taxis, runways=runways, aprons=aprons, terminals=terminals)
    objects = sorted(layer.items, key=lambda o: o["id"])
    byKind = {k: sum(1 for o in objects if o["kind"] == k) for k in KINDS if any(o["kind"] == k for o in objects)}
    summary["slots"] = {k: dict(sorted(v.items())) for k, v in sorted(summary["slots"].items())}
    summary["dropBuckets"] = {k: dict(sorted(v.items())) for k, v in sorted(summary["dropBuckets"].items())}
    summary.update(count=len(objects), byKind=byKind,
                   byStatus={STATUSES[i]: sum(1 for o in objects if o["status"] == i) for i in range(4) if any(o["status"] == i for o in objects)},
                   dropped=dict(sorted(layer.dropped.items())))
    return objects, summary


def validate_config(config):
    """The airfield config, or a ValueError naming the first bad key (`objects`, `equipment_share`, `mast_height_m`, `mast_spacing_m`)."""
    objects_enabled(config)
    for key, low, high in (("equipment_share", 0.0, 1.0), ("mast_height_m", 8.0, 60.0), ("mast_spacing_m", 20.0, 400.0),
                           ("taxiway_width_m", 5.0, 80.0), ("taxilane_width_m", 5.0, 60.0), ("runway_width_m", 15.0, 100.0),
                           ("stand_number_height_m", 2.0, 20.0), ("paint_border_m", 0.0, 3.0)):
        if key in config:
            config_number(config, key, None, low, high)
    config = dict(config)
    config.setdefault("equipment_share", EQUIPPED_SHARE)
    return config


def objects_enabled(config):
    """Whether `airfield.objects` leaves the objects on: absent or true, 1; false and 0 turn them off."""
    value = config.get("objects", True)
    if isinstance(value, bool) or value in (0, 1):
        return bool(value)
    raise ValueError(f"airfield.objects must be true or false (or 1 or 0), not {value!r}")


def encode(objects, wgs84):
    """The scene layer rows: [id, lon, lat, kind, heading, p1, p2, p3, status, paramStatus]."""
    rows = []
    for o in objects:
        lon, lat = wgs84(o["x"], o["y"])
        rows.append([o["id"], round(lon, 7), round(lat, 7), KINDS.index(o["kind"]), o["heading"], *o["p"], o["status"], o["param_status"]])
    return rows


def object_layer(context, document, to_metric, wgs84, blocked=None):
    """The `airfield_objects` scene layer of an area, or None without an `airfield` block (or with `objects` false):
    {version, columns, kinds, params, statuses, rows, summary}. See docs/SCENES.md."""
    config = context.config.get("airfield")
    if not config or not objects_enabled(config):
        return None
    config = validate_config(config)
    features = from_extract(context, *document, to_metric)
    (x0, y0), (x1, y1) = to_metric(context.bbox[0], context.bbox[1]), to_metric(context.bbox[2], context.bbox[3])
    objects, summary = airfield_objects(features, config, (min(x0, x1), min(y0, y1), max(x0, x1), max(y0, y1)), blocked)
    if not objects:
        return None
    rows, objects, summary = one_row_per_object(objects, summary, wgs84)
    summary.pop("config", None)
    return dict(version=VERSION, columns=list(COLUMNS), kinds=list(KINDS), params={k: list(v) for k, v in PARAMS.items()},
                statuses=list(STATUSES), rows=rows, summary=summary)


# ------------------------------------------------------------------------------------------------ rows, dedupe, far set
_COLUMN = {name: i for i, name in enumerate(COLUMNS)}


def _frame(rows):
    lat0 = sum(r[2] for r in rows) / len(rows) if rows else 0.0
    kx = 111320.0 * math.cos(math.radians(lat0))
    return lambda lon, lat: (lon * kx, lat * 110574.0)


def _apart_m(a, b):
    """Distance in metres between rows, from the two rows alone (a layer deduped when built stays as it is when tiled)."""
    k = 111320.0 * math.cos(math.radians((a[2] + b[2]) / 2))
    return math.hypot((a[1] - b[1]) * k, (a[2] - b[2]) * 110574.0)


def dedupe_rows(rows):
    """One row per object: a row with the id of an earlier one goes, and so does a row of the same kind within DEDUPE_M of
    one (DUPLICATE_M for masts), which windows that overlap make of one object. The row with the better position
    status (Observed first), then the lowest id, stays. Sorted by id. The result depends only on the rows, so a list
    already deduped comes back unchanged. Fence pieces are one per id and never merged by distance."""
    rows = list(rows)
    if not rows:
        return []
    xy = _frame(rows)
    names = {i: k for i, k in enumerate(KINDS)}
    grid, kept, seen = {}, [], set()
    def preference(row):               # better position status first, a tower mapped as a way or area over a node, then the id
        node = names[row[_COLUMN["kind"]]] == "tower" and str(row[0]).startswith("tower-n")
        return (row[_COLUMN["status"]], node, str(row[0]))

    for row in sorted(rows, key=preference):
        if row[0] in seen:
            continue
        seen.add(row[0])
        kind = row[_COLUMN["kind"]]
        reach = DUPLICATE_M.get(names[kind], DEDUPE_M)
        if names[kind] not in ("fence", "jetbridge"):
            x, y = xy(row[1], row[2])
            cell = 4.0 if reach <= 4.0 else reach
            cx, cy = math.floor(x / cell), math.floor(y / cell)
            if any(_apart_m(row, other) <= reach for i in (-1, 0, 1) for j in (-1, 0, 1) for other in grid.get((kind, cx + i, cy + j), ())):
                continue
            grid.setdefault((kind, cx, cy), []).append(row)
        kept.append(row)
    return sorted(kept, key=lambda r: str(r[0]))


def one_row_per_object(objects, summary, wgs84):
    """(rows, objects, summary) with each object once: the encoded rows, deduped by `dedupe_rows`, the counts following."""
    rows = encode(objects, wgs84)
    kept = {row[0] for row in dedupe_rows(rows)}
    if len(kept) == len(rows):
        return rows, objects, summary
    gone = len(rows) - len(kept)
    objects = [o for o in objects if o["id"] in kept]
    summary = dict(summary, count=len(objects))
    summary["byKind"] = {k: sum(1 for o in objects if o["kind"] == k) for k in KINDS if any(o["kind"] == k for o in objects)}
    summary["byStatus"] = {STATUSES[i]: sum(1 for o in objects if o["status"] == i) for i in range(4) if any(o["status"] == i for o in objects)}
    summary["dropped"] = dict(sorted(dict(summary["dropped"], **{"within 1 m of the same kind": gone}).items()))
    return [row for row in rows if row[0] in kept], objects, summary


def _clusters(rows, xy):
    from .airfield_lights import _clusters as lights_clusters

    return lights_clusters(rows, xy)


def far_set(rows, cap=FAR_MAX_ROWS):
    """Split object rows into the far set (always loaded) and the rest (carried by the leaf tiles): (far, rest, report).
    One far set per airfield (rows chained within FAR_CLUSTER_M): every tower and at most `cap` rows in all, the masts
    thinned by an even stride along their id order when there are more. `report` lists the airfields: {rows, of, step}."""
    rows = sorted(rows, key=lambda r: str(r[0]))
    if not rows:
        return [], [], []
    xy = _frame(rows)
    keep, report = set(), []
    for members in _clusters(rows, xy):
        towers = [i for i in members if KINDS[rows[i][_COLUMN["kind"]]] == "tower"]
        masts = [i for i in members if KINDS[rows[i][_COLUMN["kind"]]] == "mast"]
        room = max(0, cap - len(towers))
        step = 1
        if len(masts) > room:
            step = int(math.ceil(len(masts) / room)) if room else len(masts) + 1
        picked = towers + [i for n, i in enumerate(masts) if n % step == 0][:room]
        keep.update(picked)
        report.append(dict(rows=len(picked), of=len(members), step=step))
    far = [row for i, row in enumerate(rows) if i in keep]
    return far, [row for i, row in enumerate(rows) if i not in keep], report


def blocked_areas(buildings, geography, to_metric):
    """{label: [polygon in metres]} of the scene's buildings and water, as airfield_lights.blocked_areas."""
    from .airfield_lights import blocked_areas as lights_blocked

    return lights_blocked(buildings, geography, to_metric)


def without_mast_lamps(lamps, masts, radius_m=MAST_LAMP_MATCH_M):
    """The street lamps `lamps` (GeoJSON point features, lon/lat) without those within `radius_m` of a mapped airfield mast
    `masts` [(lon, lat)]: the airfield mast draws that fixture (taller, with its pool), the street lighting would draw it
    again as a pole lamp. The same list comes back when nothing matches."""
    if not masts or not lamps:
        return lamps
    kx = 111320.0 * math.cos(math.radians(sum(m[1] for m in masts) / len(masts)))
    kept = []
    for lamp in lamps:
        geometry = lamp.get("geometry") or {}
        if geometry.get("type") == "Point" and any(
                math.hypot((geometry["coordinates"][0] - lon) * kx, (geometry["coordinates"][1] - lat) * 110574.0) <= radius_m
                for lon, lat in masts):
            continue
        kept.append(lamp)
    return lamps if len(kept) == len(lamps) else kept
