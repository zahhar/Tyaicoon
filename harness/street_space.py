# SPDX-License-Identifier: GPL-3.0-or-later
"""OSM street cross sections and projected, side-aware parallel-path matching."""

import math
import re

from shapely import STRtree
from shapely.geometry import LineString

from .street_graph import direction_masks
from .geo import metres_per_degree_lon

# Approximate carriageway/path widths in metres where OSM has no measured width.
CLASS_WIDTH = {
    "motorway": 10.5,
    "trunk": 9,
    "primary": 7,
    "secondary": 6.5,
    "tertiary": 6,
    "residential": 5.5,
    "unclassified": 5.5,
    "service": 3.5,
    "living_street": 4,
    "footway": 2,
    "path": 2,
    "steps": 2,
    "cycleway": 2.5,
    "pedestrian": 5,
    "track": 3,
    "bridleway": 2,
}


def _sides(tags, key):
    general = tags.get(key)
    sides = {}
    for side in ("left", "right"):
        value = tags.get(f"{key}:{side}", tags.get(f"{key}:both", general))
        if value in {"left", "right", "both"}:
            value = "yes" if value in {side, "both"} else "no"
        sides[side] = value
    return sides


def baseline_traffic_role(highway, motor_allowed):
    """Estimate the road's role from its mapped class and motorcar access."""
    if not motor_allowed:
        return "restricted-access"
    if highway.removesuffix("_link") in {"motorway", "trunk", "primary", "secondary", "tertiary"}:
        return "through"
    if highway in {"service", "living_street"}:
        return "local-access"
    # Residential streets and unclassified roads remain useful local routes.
    return "local-through"


def street_properties(tags):
    highway = tags["highway"]
    motor_directions = [bool(mask & 4) for mask in direction_masks(tags)]
    traffic_role = baseline_traffic_role(highway, any(motor_directions))
    cycleway = _sides(tags, "cycleway")
    oneway = {"true": "yes", "1": "yes", "false": "no", "0": "no"}.get(tags.get("oneway"), tags.get("oneway"))
    if oneway in {"yes", "-1"} and tags.get("cycleway") == "lane":
        # A plain one-way lane tag has no evidence for a second, contraflow lane.
        other_side = "left" if oneway == "yes" else "right"
        if f"cycleway:{other_side}" not in tags and "cycleway:both" not in tags:
            cycleway[other_side] = None
    active_path = highway in {"cycleway", "footway", "path", "pedestrian", "steps", "bridleway", "track"}
    split_path = tags.get("segregated") == "yes" and tags.get("foot") == tags.get("bicycle") == "designated"
    cycle_allowance = 0 if active_path else sum(1.45 for value in cycleway.values() if value == "lane")
    count = tags.get("lanes", "")
    lanes = int(count) if count.isascii() and count.isdigit() and 0 < int(count) <= 32 else None
    measured = re.fullmatch(r"(\d+(?:\.\d+)?)\s*(?:m)?", tags.get("width", "").strip())
    if measured and 0 < float(measured[1]) <= 100:
        width, status = float(measured[1]), "observed"
    elif lanes and not active_path:
        width, status = round(lanes * 3.2 + cycle_allowance, 2), "derived"
    else:
        nominal = 4.5 if split_path else CLASS_WIDTH.get(highway, 3.5 if highway.endswith("_link") else 4.5)
        width, status = round(nominal + cycle_allowance, 2), "estimated"
    transit = set()
    for tag in ("psv:lanes", "bus:lanes"):
        # Directional lane arrays are written in order of travel. For right-hand
        # traffic the backward carriageway occupies the left of the OSM way.
        for suffix in ("", ":backward", ":forward"):
            values = tags.get(tag + suffix, "").split("|")
            if not lanes or len(values) > lanes or (not suffix and len(values) != lanes):
                continue
            for index, value in enumerate(values):
                if value != "designated":
                    continue
                if suffix == ":backward" or (not suffix and oneway == "-1"):
                    transit.add(len(values) - 1 - index)
                else:
                    transit.add(lanes - len(values) + index)
    # Some ways give only a count: lanes:bus:forward=1, lanes:psv=1. The
    # count says how many lanes of that direction are reserved, not which; the kerb lanes are assumed (derived, see
    # transitLanesFromCount). A bare count on a two-way way names no direction and is not used. A count against the
    # only direction open to cars is a contraflow bus lane (Pylimo g., lanes:bus:backward=1 on a street one-way for
    # cars): it is no lane of the cars' direction at all, so it is passed on as contraflowBusLanes, as lanes:forward
    # does where it is mapped (traffic_network._lane_layout).
    counted, contraflow = set(), 0
    for tag in ("lanes:bus", "lanes:psv"):
        for suffix in ("", ":forward", ":backward"):
            value = tags.get(tag + suffix, "")
            if not (lanes and value.isascii() and value.isdigit() and 0 < int(value) < lanes):
                continue
            if not suffix and oneway not in {"yes", "-1"}:
                continue
            backward = suffix == ":backward" or (not suffix and oneway == "-1")
            if motor_directions == ([True, False] if backward else [False, True]):
                contraflow = max(contraflow, int(value))
                continue
            counted.update(range(int(value)) if backward else range(lanes - int(value), lanes))
    counted -= transit
    return {
        **{key: tags[key] for key in ("maxspeed", "maxspeed:forward", "maxspeed:backward") if key in tags},
        "motorDirections": motor_directions,
        "trafficRole": traffic_role,
        "trafficRoleEvidence": "Estimated from mapped highway class; topology refinement is stored in the lane network",
        "width": width,
        "widthStatus": status,
        "lanes": lanes,
        "oneway": oneway,
        "transitLanes": sorted(transit | counted),
        "transitLanesFromCount": sorted(counted),
        "contraflowBusLanes": contraflow,
        "trolleyWire": tags.get("trolley_wire") in {"yes", "forward", "backward"},
        "trolleyWireTag": tags.get("trolley_wire"),
        "sidewalk": _sides(tags, "sidewalk"),
        "cycleway": cycleway,
        "cycleSurface": tags.get("cycleway:surface"),
        "footSurface": tags.get("footway:surface"),
        "sidewalkSurface": {
            s: tags.get(f"sidewalk:{s}:surface", tags.get("sidewalk:both:surface")) for s in ("left", "right")
        },
        **{
            key: tags.get(key)
            for key in (
                "surface",
                "foot",
                "bicycle",
                "footway",
                "segregated",
                "access",
                "vehicle",
                "motor_vehicle",
                "motorcar",
                "service",
                "access:forward",
                "access:backward",
                "vehicle:forward",
                "vehicle:backward",
                "motor_vehicle:forward",
                "motor_vehicle:backward",
                "motorcar:forward",
                "motorcar:backward",
                "access:conditional",
                "vehicle:conditional",
                "motor_vehicle:conditional",
                "motorcar:conditional",
            )
        },
    }


def _tangent(line, at):
    a = line.interpolate(max(0, at - 1))
    b = line.interpolate(min(line.length, at + 1))
    dx, dy = b.x - a.x, b.y - a.y
    length = math.hypot(dx, dy) or 1
    return dx / length, dy / length


class StreetIndex:
    """Small-area metric projection and spatial index over mapped side paths."""

    def __init__(self, bbox):
        self.lon, self.lat = (bbox[0] + bbox[2]) / 2, (bbox[1] + bbox[3]) / 2
        self.xscale = metres_per_degree_lon(self.lat)
        self.paths = []
        self.labels = []
        self.tree = None

    def project(self, xy):
        return (xy[0] - self.lon) * self.xscale, (xy[1] - self.lat) * 111200

    def line(self, coords):
        return LineString([self.project(xy) for xy in coords])

    def add_path(self, coords, tags, way_id):
        uses = []
        if tags.get("footway") == "sidewalk" or tags.get("foot") == "designated":
            uses.append("sidewalk")
        if tags["highway"] == "cycleway" or tags.get("bicycle") == "designated":
            uses.append("cycleway")
        if uses and len(coords) >= 2 and tags.get("footway") != "crossing":
            self.paths.append(self.line(coords))
            self.labels.append((way_id, uses, self._grade(tags)))

    @staticmethod
    def _grade(tags):
        return (
            tags.get("layer", "0"),
            tags.get("bridge", "no"),
            tags.get("tunnel", "no"),
            tags.get("indoor", "no"),
            tags.get("location"),
        )

    def match(self, coords, tags, props):
        eligible = {
            (kind, side)
            for kind, allowed in (("sidewalk", {"yes"}), ("cycleway", {"track"}))
            for side, value in props[kind].items()
            if value in allowed
        }
        if not eligible:
            return
        if self.tree is None:
            self.tree = STRtree(self.paths)
        line = self.line(coords)
        radius = props["width"] / 2 + 5.5
        samples = {}
        # Require a parallel match along most of the road, not just at a junction.
        for fraction in (0.15, 0.35, 0.5, 0.65, 0.85):
            at = line.length * fraction
            point = line.interpolate(at)
            tx, ty = _tangent(line, at)
            hits = {}
            for i in self.tree.query(point, predicate="dwithin", distance=radius):
                way_id, uses, grade = self.labels[i]
                if grade != self._grade(tags):
                    continue
                path = self.paths[i]
                along = path.project(point)
                nearest = path.interpolate(along)
                px, py = _tangent(path, along)
                if abs(tx * px + ty * py) < 0.87:
                    continue
                dx, dy = nearest.x - point.x, nearest.y - point.y
                offset = tx * dy - ty * dx
                if abs(offset) < props["width"] * 0.28 or abs(tx * dx + ty * dy) > 2:
                    continue
                side = "left" if offset > 0 else "right"
                for kind in uses:
                    if (kind, side) in eligible:
                        hits.setdefault((kind, side), set()).add(way_id)
            for key, ids in hits.items():
                samples.setdefault(key, []).append(ids)
        for (kind, side), hits in samples.items():
            if len(hits) >= 4:
                props.setdefault("mappedSidePaths", {}).setdefault(kind, {})[side] = [
                    f"osm-way-{i}" for i in sorted(set.union(*hits))
                ]
                props[kind][side] = "separate"
