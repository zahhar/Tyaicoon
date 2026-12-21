# SPDX-License-Identifier: GPL-3.0-or-later
"""Build the dated offline service replay; distance and side offsets are metres."""

import json
from collections import defaultdict
from datetime import date
from functools import lru_cache
from itertools import accumulate
from math import cos, radians
from zipfile import ZipFile

import numpy as np

from .bundle_io import store
from .context import digest
from .inventory_transit import active_services, route_mode, rows
from .vehicle_fleet import resolve_liveries
from .geo import METRES_PER_DEGREE_LAT, METRES_PER_DEGREE_LON_EQUATOR


def seconds(value):
    h, m, s = map(int, value.split(":"))
    return 3600 * h + 60 * m + s


def match_calls(shape, positions):
    """Project in call order, discarding geometrically ambiguous visits."""
    xy = np.array([p[:2] for p in shape])
    scale = np.array([METRES_PER_DEGREE_LON_EQUATOR * cos(radians(xy[:, 1].mean())), METRES_PER_DEGREE_LAT])
    points = (xy - xy[0]) * scale
    delta = np.diff(points, axis=0)
    lengths = np.linalg.norm(delta, axis=1)
    cumulative = np.array([p[2] for p in shape])
    previous = -1
    result = []
    for pos in positions:
        relative = (np.array(pos) - xy[0]) * scale - points[:-1]
        f = np.clip(np.sum(relative * delta, axis=1) / np.maximum(lengths**2, 1e-8), 0, 1)
        separation = relative - f[:, None] * delta
        error = np.linalg.norm(separation, axis=1)
        meter = cumulative[:-1] + f * np.diff(cumulative)
        error[meter < previous - 0.1] = np.inf
        i = int(np.argmin(error))
        if error[i] > 70:
            result.append(None)
            continue
        choices = meter[error < error[i] + 2]
        if choices.max() - choices.min() > 100:
            # At a returning terminus the first visit starts the shape and the last ends it.
            anchor = 0 if not result else cumulative[-1] if len(result) == len(positions) - 1 else None
            if anchor is None or min(abs(choices - anchor)) > 20:
                result.append(None)
                continue
            i = int(np.argmin(np.where(error < error[i] + 2, abs(meter - anchor), np.inf)))
        previous = max(previous, round(float(meter[i]), 1))
        right = (delta[i, 1] * separation[i, 0] - delta[i, 0] * separation[i, 1]) / max(0.01, lengths[i])
        result.append([previous, round(float(np.clip(right - 1.6, 0, 4)), 1)])
    return result


@lru_cache(maxsize=2)
def service(path, checksum, day, url, terms):
    with ZipFile(path) as z:
        active = active_services(z, date.fromisoformat(day))
        routes = {
            r["route_id"]: (r.get("route_short_name") or r.get("route_long_name", ""), route_mode(r))
            for r in rows(z, "routes")
        }
        trips = {t["trip_id"]: t for t in rows(z, "trips") if t["service_id"] in active}
        shapes = defaultdict(list)
        for r in rows(z, "shapes") if "shapes.txt" in z.namelist() else ():
            shapes[r["shape_id"]].append(
                (int(r["shape_pt_sequence"]), float(r["shape_pt_lon"]), float(r["shape_pt_lat"]))
            )
        geometry = {}
        for key, pts in shapes.items():
            xy = np.array([p[1:] for p in sorted(pts)])
            if len(xy) < 2:
                continue
            delta = np.diff(xy, axis=0) * [METRES_PER_DEGREE_LON_EQUATOR * cos(radians(xy[:, 1].mean())), METRES_PER_DEGREE_LAT]
            geometry[key] = [
                [x, y, round(m, 1)]
                for (x, y), m in zip(xy, accumulate(np.linalg.norm(delta, axis=1), initial=0))
            ]
        stops = {
            r["stop_id"]: [r["stop_name"], float(r["stop_lon"]), float(r["stop_lat"])]
            for r in rows(z, "stops")
        }
        calls = defaultdict(list)
        for r in rows(z, "stop_times"):
            if r["trip_id"] in trips:
                calls[r["trip_id"]].append(
                    (
                        int(r["stop_sequence"]),
                        r["stop_id"],
                        seconds(r["arrival_time"]),
                        seconds(r["departure_time"]),
                    )
                )
    patterns, lookup, timetable, gaps = [], {}, [], []
    # One physical vehicle runs the trips of a GTFS block in order (block_id); trip rows carry the block's ordinal
    # as their seventh field so the game can keep a vehicle at its terminal between them (transitFollow). A trip
    # without a block_id gets none: the field is left off.
    blocks = {b: i for i, b in enumerate(sorted({t.get("block_id") or "" for t in trips.values()} - {""}))}
    for key, t in sorted(trips.items()):
        visits = sorted(calls[key])
        if len(visits) < 2:
            continue
        shape = t.get("shape_id", "")
        ids = tuple(v[1] for v in visits)
        pattern = (shape, ids)
        if pattern not in lookup:
            index = lookup[pattern] = len(patterns)
            matches = (
                match_calls(geometry[shape], [stops[i][1:] for i in ids])
                if shape in geometry
                else [None] * len(ids)
            )
            for seq, (stop, match) in enumerate(zip(ids, matches)):
                if match is None:
                    gaps.append([index, seq, stop])
            patterns.append(dict(shape=shape, stops=ids, matches=matches))
        route, mode = routes[t["route_id"]]
        row = [
            key,
            route,
            mode,
            t.get("trip_headsign", ""),
            lookup[pattern],
            [s for v in visits for s in v[2:]],
        ]
        if t.get("block_id"):
            row.append(blocks[t["block_id"]])
        timetable.append(row)
    # GTFS route_id -> [name, mode] of the routes with trips here. Trip rows carry the route's name and mode, which a
    # live feed's route_id does not equal (vilnius_nightbus_N1 against N1) and a name alone may not identify: the same
    # number can be a bus and a trolleybus line (game/src/transit-live.js).
    used = {(row[1], row[2]) for row in timetable}
    route_table = {key: list(value) for key, value in sorted(routes.items()) if value in used}
    return dict(
        version=1,
        date=day,
        source=dict(url=url, sha256=checksum, terms=terms, crs="EPSG:4326"),
        routes=route_table,
        shapes=geometry,
        stops=stops,
        patterns=patterns,
        trips=timetable,
        unmatched=gaps,
    )


def service_models(profile, data):
    """Keep estimated route assignments consistent when a GTFS block changes lines."""
    models = [m for m in profile["models"] if m["body"] == "transit" and not m.get("heritage")]
    assignments = {}
    blocks = {}
    for model in models:
        mode = "trolleybus" if model["trolley"] else "bus"
        for route in model.get("estimatedRoutes", []):
            if (mode, route) in assignments:
                raise ValueError(f"Conflicting vehicle estimates for {mode} {route}")
            assignments[mode, route] = model["id"]
    for row in data["trips"]:
        if len(row) > 6 and (model_id := assignments.get((row[2], row[1]))):
            blocks.setdefault((row[2], row[6]), set()).add(model_id)
    # A network slice may omit the trip that identifies a mixed block.
    # Carry only its additional trip IDs. Keep the original table unchanged.
    extra = {}
    for row in data["trips"]:
        if len(row) > 6 and (row[2], row[1]) not in assignments:
            ids = blocks.get((row[2], row[6]), set())
            if len(ids) == 1:
                extra.setdefault(next(iter(ids)), []).append(row[0])
    return [dict(m, estimatedTrips=sorted(extra[m["id"]])) if m["id"] in extra else m for m in models]


def write_service(context, directory):
    inventory = json.loads(context.reference(context.config["live_transit_inventory"]).read_text())
    feed = inventory["sources"]["gtfs"]
    path = context.fetch(feed["key"], feed["url"])
    profile = json.loads(context.reference(context.config["live_transit_fleet"]).read_text())
    resolve_liveries(profile)
    directory.mkdir(parents=True, exist_ok=True)
    data = service(path, digest(path), inventory["service_date"], feed["url"], feed["terms"])
    return dict(
        **store(directory, "transit", data),
        date=data["date"],
        version=1,
        models=service_models(profile, data),
    )
