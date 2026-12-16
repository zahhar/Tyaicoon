# SPDX-License-Identifier: GPL-3.0-or-later
"""Summarize a dated operator schedule independently of observed ridership."""

from . import city_defaults as defaults
import csv
from collections import Counter, defaultdict
from datetime import date
from hashlib import sha256
from io import TextIOWrapper
from zipfile import ZipFile

from shapely.geometry import LineString, Point


def rows(archive, name):
    if name in {"calendar", "calendar_dates"} and f"{name}.txt" not in archive.namelist():
        return
    with archive.open(f"{name}.txt") as member:
        yield from csv.DictReader(TextIOWrapper(member, encoding="utf-8-sig"))


def active_services(archive, day):
    stamp = day.strftime("%Y%m%d")
    weekday = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")[day.weekday()]
    active = {
        r["service_id"]
        for r in rows(archive, "calendar")
        if r["start_date"] <= stamp <= r["end_date"] and r[weekday] == "1"
    }
    for row in rows(archive, "calendar_dates"):
        if row["date"] == stamp:
            (active.add if row["exception_type"] == "1" else active.discard)(row["service_id"])
    return active


def transit(path, service_date, boundary, peak_hours):
    with ZipFile(path) as archive:
        active = active_services(archive, date.fromisoformat(service_date))
        if not active:
            raise ValueError(f"No GTFS service on configured inventory date {service_date}.")
        stops = {
            r["stop_id"]: r
            for r in rows(archive, "stops")
            if r["stop_lat"]
            and r["stop_lon"]
            and boundary.covers(Point(float(r["stop_lon"]), float(r["stop_lat"])))
        }
        routes = {
            r["route_id"]: dict(
                id=r["route_id"],
                name=r["route_short_name"],
                description=r["route_long_name"],
                mode=route_mode(r),
            )
            for r in rows(archive, "routes")
        }
        trips = {r["trip_id"]: r for r in rows(archive, "trips") if r["service_id"] in active}
        if "frequencies.txt" in archive.namelist():
            raise ValueError("This schedule includes frequencies.txt, which needs headway expansion.")
        city_trips = set()
        keys, platforms = group_platforms(stops)
        peak_visits = defaultdict(set)
        stop_routes = defaultdict(set)
        directions = defaultdict(set)
        first = {}
        for row in rows(archive, "stop_times"):
            trip_id, stop_id = row["trip_id"], row["stop_id"]
            if trip_id not in trips:
                continue
            sequence = int(row["stop_sequence"])
            hour = int(row["departure_time"].split(":")[0]) if row["departure_time"] else None
            if hour is not None and (trip_id not in first or sequence < first[trip_id][0]):
                first[trip_id] = (sequence, hour)
            if stop_id in stops:
                city_trips.add(trip_id)
                key = keys[stop_id]
                route = trips[trip_id]["route_id"]
                stop_routes[key].add(route)
                directions[key].add((route, trips[trip_id].get("direction_id", "0")))
                if hour in peak_hours and row.get("pickup_type", "0") != "1":
                    peak_visits[key].add(trip_id)
        trips_by_route = Counter(trips[t]["route_id"] for t in city_trips)
        peak_by_route = Counter(
            trips[t]["route_id"] for t in city_trips if t in first and first[t][1] in peak_hours
        )
        shape_routes = defaultdict(set)
        for t in city_trips:
            shape_routes[trips[t]["shape_id"]].add(trips[t]["route_id"])
        shapes = defaultdict(list)
        for row in rows(archive, "shapes"):
            if row["shape_id"] in shape_routes:
                shapes[row["shape_id"]].append(
                    (int(row["shape_pt_sequence"]), float(row["shape_pt_lon"]), float(row["shape_pt_lat"]))
                )
    hubs = []
    for key, ids in sorted(platforms.items()):
        entries = [stops[ref] for ref in ids]
        lon = sum(float(r["stop_lon"]) for r in entries) / len(entries)
        lat = sum(float(r["stop_lat"]) for r in entries) / len(entries)
        spread = max(abs(float(r["stop_lon"]) - lon) + abs(float(r["stop_lat"]) - lat) for r in entries)
        name = entries[0]["stop_name"]
        local_id = sha256(f"{name}|{lon:.6f}|{lat:.6f}".encode()).hexdigest()[:14]
        hubs.append(
            dict(
                id=f"{defaults.HUB_PREFIX}stop-group/{local_id}",
                name=name,
                location=[round(lon, 6), round(lat, 6)],
                platform_ids=ids,
                route_ids=sorted(stop_routes[key]),
                modes=sorted({routes[k]["mode"] for k in stop_routes[key]}),
                route_directions=len(directions[key]),
                peak_boardable_trip_visits=len(peak_visits[key]),
                platform_spread_degrees=round(spread, 6),
            )
        )
    lines = {
        k: LineString([(lon, lat) for _, lon, lat in sorted(points)])
        for k, points in shapes.items()
        if len(points) > 1
    }
    evidence = dict(
        service_date=service_date,
        peak_hours_local=sorted(peak_hours),
        status="Derived",
        city_platform_count=len(stops),
        routes=[
            dict(
                routes[k],
                daily_trips=n,
                peak_trip_starts=peak_by_route[k],
                peak_trip_starts_per_hour=round(peak_by_route[k] / len(peak_hours), 2),
            )
            for k, n in sorted(trips_by_route.items())
        ],
        stop_groups=hubs,
    )
    return evidence, lines, shape_routes


def route_mode(row):
    # Extended route types 700-716 are bus services (Google's extended GTFS types, used by national feeds).
    kind = row["route_type"]
    if kind.isdigit() and 700 <= int(kind) <= 716:
        return "bus"
    return {"3": "bus", "11": "trolleybus", "800": "trolleybus"}.get(kind, f"gtfs-{kind}")


def group_platforms(stops):
    from .buildings import projection

    if not stops:
        return {}, {}
    point = next(iter(stops.values()))
    project, _ = projection([float(point["stop_lon"]), float(point["stop_lat"])] * 2)
    candidates = defaultdict(list)
    keys = {}
    groups = defaultdict(list)
    for stop_id, row in sorted(stops.items()):
        parent = row.get("parent_station", "")
        name = row["stop_name"]
        point = Point(project(float(row["stop_lon"]), float(row["stop_lat"])))
        if parent:
            key = f"parent-{parent}"
        else:
            key = next((ref for ref, anchor in candidates[name] if point.distance(anchor) <= 220), None)
            if key is None:
                key = f"platform-{stop_id}"
                candidates[name].append((key, point))
        keys[stop_id] = key
        groups[key].append(stop_id)
    return keys, groups
