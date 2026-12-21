# SPDX-License-Identifier: GPL-3.0-or-later
"""Signal supports: one support per surveyed pole, carrying the signal heads mounted on it.

The municipal inventory records every signal head with the GUID of its support (`Atramos_GUID`, kept as the head's
`support`). The same service publishes the supports (layer "Atramos (t)": position, height class, arm length class,
colour, type) and the arms (layer "Atramos (l)": cantilever and lattice arms as lines). Service metadata read on
2026-12-11 (docs/MUNICIPAL.md). A head is Observed; a support is Observed where the supports layer has it and
Derived from its heads otherwise:

- the foot is the head farthest outside the carriageway; if every head is inside, the nearest head moved to the
  kerb plus `kerb_clearance_m` outward;
- a derived foot never stands on a carriageway or on a mapped crossing (nor within `crossing_clearance_m` of one);
- heads farther than `arm_threshold_m` from the foot, or over the carriageway, hang from an arm.

Heads keep their surveyed positions. The renderer draws supports, not heads: each head names its support, whether it
sits on the shaft or the arm, and its stack position on the shaft. The report counts what the acceptance looks at.
"""

import json
import math
from collections import Counter, defaultdict
from urllib.parse import urlencode

from shapely.geometry import LineString, Point
from shapely.strtree import STRtree

from .traffic_controls import InventoryUnavailable, point_feature
from .geo import NorthFrame

# Kept importable: city code outside this repository imports it from here.
Frame = NorthFrame

# Coded values of the supports layer ("svfr_Atr_aukstis", "svfr_Atr_g_ilgis", "svfr_Atr_spalva", "svfr_Atr_tipas").
HEIGHT_M = {1: 1.35, 2: 4.0, 3: 6.0, 4: 8.0}
ARM_M = {code: 1.0 + 0.5 * code for code in range(1, 12)}
COLOUR = {1: "galvanised steel", 2: "RAL 9004 matt"}
SUPPORT_TYPE = {0: "unspecified", 1: "ordinary", 4: "push-button post", 5: "VVT", 6: "VA"}
ARM_TYPE = {1: "cantilever", 2: "lattice"}
# Only what the build uses: the layers also carry editor names, which are not read.
SUPPORT_FIELDS = (
    "GlobalID,GUID,OBJECTID,Inventorizacinis_nr,tipas,aukstis,ilgis,spalva,statusas,patvirtinimas,"
    "atmesta,demontavimo_data,pasukimo_kampas,Atramos_l_GUID"
)
ARM_FIELDS = (
    "GlobalID,GUID,OBJECTID,Atramos_t_GUID,tipas,aukstis,ilgis,statusas,patvirtinimas,atmesta,"
    "demontavimo_data,pasukimo_kampas"
)
DEFAULTS = dict(
    kerb_clearance_m=0.5,
    crossing_clearance_m=0.5,
    crossing_half_width_m=1.5,
    arm_threshold_m=1.5,
    inside_tolerance_m=0.3,
    crowd_radius_m=10.0,
    crowd_limit=4,
    junction_link_m=30.0,
    dedup_m=35.0,
    bearing_group_deg=20.0,
    foot_compare_m=2.0,
)
LOCAL_TIER_NOTE = "Local tier: municipal supports layer without a stated licence; review before release"
NON_CARRIAGEWAY = {"footway", "steps", "cycleway", "path", "track", "bridleway", "pedestrian", "platform"}


def _current(a):
    """The inventory's own state rule (traffic_controls._read_signals): approved new or existing, not rejected and
    not dismantled."""
    if a.get("statusas") not in (1, 4) or a.get("atmesta") == 1 or a.get("demontavimo_data"):
        return False
    return not (a.get("statusas") == 1 and a.get("patvirtinimas") != 1)


def _pages(context, url, prefix, fields):
    """The whole layer, as the signal heads are read: one cached download serves every area."""
    query = urlencode(dict(where="1=1", outFields=fields, outSR=4326, orderByFields="OBJECTID", f="json"))
    offset = 0
    while True:
        path = context.fetch(
            f"{prefix}-{offset}.json", f"{url}/query?{query}&resultOffset={offset}&resultRecordCount=3000"
        )
        page = json.loads(path.read_text())
        if "error" in page:
            raise InventoryUnavailable(page["error"])
        yield from page["features"]
        if not page.get("exceededTransferLimit"):
            return
        if not page["features"]:
            raise ValueError("Incomplete support inventory page")
        offset += len(page["features"])


def municipal_supports(context, boundary, spec):
    """Supports and arms within the boundary, keyed by every identifier a head or a support may name."""
    supports, arms, stats = {}, {}, Counter()
    url = spec.get("signal_supports")
    if not url:
        return supports, arms, dict(availability="not configured")
    try:
        for obj in _pages(context, url, f"{spec['id']}-traffic/signal-supports", SUPPORT_FIELDS):
            a, g = obj["attributes"], obj.get("geometry")
            stats["records"] += 1
            if not _current(a) or not g or not boundary.covers(Point(g["x"], g["y"])):
                continue
            record = dict(
                xy=(g["x"], g["y"]),
                height_m=HEIGHT_M.get(a.get("aukstis")),
                arm_m=ARM_M.get(a.get("ilgis")),
                colour=COLOUR.get(a.get("spalva")),
                supportType=SUPPORT_TYPE.get(a.get("tipas"), "unspecified"),
                inventory=a.get("Inventorizacinis_nr"),
                arm_ref=a.get("Atramos_l_GUID"),
            )
            stats["current"] += 1
            for key in {a.get("GUID"), a.get("GlobalID")} - {None}:
                supports[key] = record
        if arm_url := spec.get("signal_arms"):
            for obj in _pages(context, arm_url, f"{spec['id']}-traffic/signal-arms", ARM_FIELDS):
                a, g = obj["attributes"], obj.get("geometry")
                if (
                    not _current(a)
                    or not g
                    or not g.get("paths")
                    or not any(boundary.covers(Point(*c[:2])) for c in g["paths"][0])
                ):
                    continue
                record = dict(
                    path=[tuple(p) for p in g["paths"][0]],
                    armType=ARM_TYPE.get(a.get("tipas")),
                    arm_m=ARM_M.get(a.get("ilgis")),
                )
                stats["arms"] += 1
                for key in {a.get("GUID"), a.get("GlobalID"), a.get("Atramos_t_GUID")} - {None}:
                    arms[key] = record
    except (FileNotFoundError, InventoryUnavailable):
        return {}, {}, dict(availability="unavailable")
    return supports, arms, dict(availability="available", **stats)


class Streets:
    """Carriageway strips (mapped centre line ± modelled half width) and crossing areas."""

    def __init__(self, features, frame, crossing_half_width_m=1.5):
        self.roads, self.crossings, self.sweeps = [], [], []
        for f in features:
            p, g = f["properties"], f["geometry"]
            if p.get("kind") == "transitSweep" and g["type"] == "Polygon":
                # A turn sector paved for buses (transit_sweep.py) is carriageway too.
                from shapely.geometry import Polygon

                self.sweeps.append(Polygon([frame.to(c) for c in g["coordinates"][0]]))
                continue
            if g["type"] != "LineString" or p.get("tunnel") or p.get("indoor") or f.get("context"):
                continue
            line = LineString([frame.to(c) for c in g["coordinates"]])
            if line.length == 0:
                continue
            if p.get("footway") == "crossing" or (p.get("cycleway") or {}).get("both") == "crossing":
                self.crossings.append(line.buffer((p.get("width") or 2 * crossing_half_width_m) / 2))
            elif (
                p.get("kind") in ("road", "bridge")
                and p.get("highway") not in NON_CARRIAGEWAY
                and p.get("width")
            ):
                self.roads.append((line, p["width"] / 2))
        self.road_tree = STRtree([r[0] for r in self.roads]) if self.roads else None
        self.sweep_tree = STRtree(self.sweeps) if self.sweeps else None
        self.crossing_tree = STRtree(self.crossings) if self.crossings else None

    def depth(self, xy):
        """Metres inside the nearest carriageway edge (positive inside); None when no carriageway is near."""
        pt, best = Point(xy), None
        for i in self.road_tree.query(pt, predicate="dwithin", distance=25) if self.road_tree else ():
            line, half = self.roads[int(i)]
            d = half - line.distance(pt)
            best = d if best is None else max(best, d)
        for i in self.sweep_tree.query(pt, predicate="within") if self.sweep_tree else ():
            d = self.sweeps[int(i)].exterior.distance(pt)
            best = d if best is None else max(best, d)
        return best

    def out_of_sweep(self, xy, clearance):
        """xy moved just outside the turn sector that holds it (nearest edge plus clearance), or xy itself."""
        pt = Point(xy)
        for i in self.sweep_tree.query(pt, predicate="within") if self.sweep_tree else ():
            ring = self.sweeps[int(i)].exterior
            edge = ring.interpolate(ring.project(pt))
            dx, dy = edge.x - pt.x, edge.y - pt.y
            n = math.hypot(dx, dy) or 1.0
            return (edge.x + dx / n * clearance, edge.y + dy / n * clearance)
        return xy

    def nearest_kerb(self, xy, clearance):
        """The point `clearance` metres outside the kerb of the carriageway that holds xy deepest."""
        pt = Point(xy)
        line, half = max(
            (self.roads[int(i)] for i in self.road_tree.query(pt, predicate="dwithin", distance=25)),
            key=lambda r: r[1] - r[0].distance(pt),
        )
        foot = line.interpolate(line.project(pt))
        dx, dy = xy[0] - foot.x, xy[1] - foot.y
        norm = math.hypot(dx, dy)
        if norm < 1e-6:  # on the centre line: the right-hand side of the way's direction
            (ax, ay), (bx, by) = line.coords[0], line.coords[-1]
            dx, dy = by - ay, ax - bx
            norm = math.hypot(dx, dy)
        scale = (half + clearance) / norm
        return (foot.x + dx * scale, foot.y + dy * scale)

    def on_crossing(self, xy, clearance):
        return (
            bool(self.crossing_tree)
            and len(self.crossing_tree.query(Point(xy), predicate="dwithin", distance=clearance)) > 0
        )

    def free(self, xy, rules):
        depth = self.depth(xy)
        return (depth is None or depth <= rules["inside_tolerance_m"]) and not self.on_crossing(
            xy, rules["crossing_clearance_m"]
        )


def derived_foot(heads_xy, streets, rules):
    """Foot of a support known only from its heads. Returns (xy, moved, problem)."""

    def depth(xy):
        d = streets.depth(xy)
        return -math.inf if d is None else d

    ranked = sorted(heads_xy, key=depth)
    for xy in ranked:
        if streets.free(xy, rules):
            return xy, False, None
    start = ranked[0]
    if (
        depth(start) > rules["inside_tolerance_m"]
        and streets.road_tree is not None
        and len(streets.road_tree.query(Point(start), predicate="dwithin", distance=25))
    ):
        start = streets.nearest_kerb(start, rules["kerb_clearance_m"])
    start = streets.out_of_sweep(start, rules["kerb_clearance_m"])
    if streets.free(start, rules):
        return start, True, None
    for step in (0.5, -0.5, 1, -1, 1.5, -1.5, 2, -2, 2.5, -2.5, 3, -3):
        for ux, uy in ((1, 0), (0, 1)):
            xy = (start[0] + ux * step, start[1] + uy * step)
            if streets.free(xy, rules):
                return xy, True, None
    return (
        start,
        True,
        "on a crossing" if streets.on_crossing(start, rules["crossing_clearance_m"]) else "on a carriageway",
    )


def mount_signals(features, supports=None, arms=None, rules=None, source=None):
    """Adds one `signalSupport` feature per support and mounts every `signal` head on one. Returns the report."""
    rules = DEFAULTS | (rules or {})
    supports, arms = supports or {}, arms or {}
    heads = [
        f
        for f in features
        if f["properties"].get("kind") == "signal"
        and f["geometry"]["type"] == "Point"
        and not f.get("context")
    ]
    report = Counter()
    if not heads:
        return dict(heads=0, supports=0)
    lon = sum(f["geometry"]["coordinates"][0] for f in heads) / len(heads)
    lat = sum(f["geometry"]["coordinates"][1] for f in heads) / len(heads)
    frame = NorthFrame(lon, lat)
    streets = Streets(features, frame, rules["crossing_half_width_m"])
    groups = defaultdict(list)
    for f in heads:
        groups[f["properties"].get("support") or f"head:{f['id']}"].append(f)
    made, offsets = [], []
    for key, members in sorted(groups.items()):
        xy = [frame.to(f["geometry"]["coordinates"]) for f in members]
        surveyed = supports.get(key)
        props = dict(supportId=key, heads=len(members), appearance="Synthetic")
        if surveyed:
            foot = frame.to(surveyed["xy"])
            props.update(
                evidence="Observed",
                position="Surveyed support",
                source=source,
                height_m=surveyed["height_m"],
                colour=surveyed["colour"],
                supportType=surveyed["supportType"],
                inventory=surveyed["inventory"],
            )
            if surveyed["height_m"]:
                props["heightEvidence"] = "Observed height class"
            # Local tier: the supports layer states no licence. Every product of it is flagged for the release
            # review, and the derived foot is measured against it (what a city without the layer would lose).
            props["releaseReview"] = LOCAL_TIER_NOTE
            depth = streets.depth(foot)
            if depth is not None and depth > rules["inside_tolerance_m"]:
                props["footInCarriageway_m"] = round(depth, 2)
            derived, _, _ = derived_foot(xy, streets, rules)
            offset = math.hypot(derived[0] - foot[0], derived[1] - foot[1])
            props["derivedFootOffset_m"] = round(offset, 2)
            offsets.append(offset)
            report["surveyed supports"] += 1
        else:
            foot, moved, problem = derived_foot(xy, streets, rules)
            props.update(
                evidence="Derived",
                position="Derived from its heads"
                + (", moved off the carriageway or crossing" if moved else ""),
                source=members[0]["properties"].get("source"),
            )
            if problem:
                props["footProblem"] = problem
                report["derived feet left in conflict"] += 1
            report["derived supports"] += 1
            report["derived feet moved"] += moved
        arm = arms.get(key) or (surveyed and surveyed.get("arm_ref") and arms.get(surveyed["arm_ref"]))
        reach = max(math.hypot(h[0] - foot[0], h[1] - foot[1]) for h in xy)
        over_lane = any((streets.depth(h) or -1) > rules["inside_tolerance_m"] for h in xy)
        if arm:
            path = [frame.to(c) for c in arm["path"]]
            end = max(path, key=lambda c: math.hypot(c[0] - foot[0], c[1] - foot[1]))
            props.update(
                armEnd=frame.back(end),
                armLength_m=round(math.hypot(end[0] - foot[0], end[1] - foot[1]), 2),
                armEvidence="Observed",
                armType=arm["armType"],
            )
            props["releaseReview"] = LOCAL_TIER_NOTE
            report["observed arms"] += 1
        elif reach > rules["arm_threshold_m"] or over_lane:
            far = max(xy, key=lambda h: math.hypot(h[0] - foot[0], h[1] - foot[1]))
            length = (surveyed or {}).get("arm_m") or max(reach, rules["arm_threshold_m"])
            scale = length / max(reach, 1e-6)
            end = (foot[0] + (far[0] - foot[0]) * scale, foot[1] + (far[1] - foot[1]) * scale)
            props.update(
                armEnd=frame.back(end),
                armLength_m=round(length, 2),
                armEvidence="Observed length class" if (surveyed or {}).get("arm_m") else "Derived",
                armType="cantilever",
            )
            report["derived arms"] += 1
        if not props.get("height_m"):
            vehicle = any(f["properties"].get("purpose") == "Vehicle" for f in members)
            props.update(
                height_m=6.0 if "armEnd" in props else 3.9 if vehicle else 2.45, heightEvidence="Estimated"
            )
        # Heads on the shaft stack per bearing group; heads on the arm keep their surveyed position.
        stacks = []  # [first bearing of the group, heads so far]
        for f, h in sorted(
            zip(members, xy), key=lambda m: (m[0]["properties"].get("bearing") or 0, m[0]["id"])
        ):
            p = f["properties"]
            on_arm = (
                "armEnd" in props and math.hypot(h[0] - foot[0], h[1] - foot[1]) > rules["arm_threshold_m"]
            )
            p.update(supportId=key, mount="arm" if on_arm else "shaft")
            if not on_arm:
                bearing = p.get("bearing") or 0
                group = next(
                    (
                        g
                        for g in stacks
                        if abs((bearing - g[0] + 180) % 360 - 180) <= rules["bearing_group_deg"]
                    ),
                    None,
                )
                if group is None:
                    group = [bearing, 0]
                    stacks.append(group)
                p["stackIndex"] = group[1]
                group[1] += 1
        made.append(
            (
                point_feature(
                    f"signal-support-{key.strip('{}')}",
                    frame.back(foot),
                    "signalSupport",
                    **{k: v for k, v in props.items() if v is not None},
                ),
                foot,
            )
        )
    features.extend(f for f, _ in made)
    report.update(checks([xy for _, xy in made], streets, heads, frame, rules))
    report.update(heads=len(heads), supports=len(made))
    if offsets:
        offsets.sort()
        report["surveyed foot more than 2 m from the derived one"] = sum(
            o > rules["foot_compare_m"] for o in offsets
        )
        report["surveyed to derived foot, median m"] = round(offsets[len(offsets) // 2], 2)
        report["surveyed to derived foot, p90 m"] = round(
            offsets[min(len(offsets) - 1, int(0.9 * len(offsets)))], 2
        )
    return dict(sorted(report.items()))


def checks(feet, streets, heads, frame, rules):
    """Crowded junctions, supports on a carriageway or crossing, OSM heads duplicating surveyed ones."""
    out = Counter()
    tree = STRtree([Point(xy) for xy in feet])
    hot = [
        i
        for i, xy in enumerate(feet)
        if len(tree.query(Point(xy), predicate="dwithin", distance=rules["crowd_radius_m"]))
        > rules["crowd_limit"]
    ]
    parent = {i: i for i in hot}

    def root(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    for i in hot:
        for j in tree.query(Point(feet[i]), predicate="dwithin", distance=rules["junction_link_m"]):
            if int(j) in parent:
                parent[root(i)] = root(int(j))
    out["crowded junctions"] = len({root(i) for i in hot})
    out["supports on a carriageway"] = sum(
        (streets.depth(xy) or -1) > rules["inside_tolerance_m"] for xy in feet
    )
    out["supports on a crossing"] = sum(streets.on_crossing(xy, rules["crossing_clearance_m"]) for xy in feet)
    surveyed = [
        frame.to(f["geometry"]["coordinates"]) for f in heads if f["id"].startswith("municipal-signal-")
    ]
    estimated = [
        frame.to(f["geometry"]["coordinates"]) for f in heads if not f["id"].startswith("municipal-signal-")
    ]
    out["duplicate OSM heads"] = 0
    if surveyed and estimated:
        st = STRtree([Point(xy) for xy in surveyed])
        out["duplicate OSM heads"] = sum(
            len(st.query(Point(xy), predicate="dwithin", distance=rules["dedup_m"])) > 0 for xy in estimated
        )
    return out
