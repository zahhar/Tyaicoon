"""Study-local: GTFS subset of the rail trips that call at Schaffhausen (8503424) on one day, full stop sequences.

Writes rail-2026-12-16.zip beside area.json. Run from the Tyaicoon root with its venv.
"""
import csv, io, sys, zipfile
from datetime import date
from pathlib import Path

sys.path.insert(0, ".")
from harness.inventory_transit import active_services

study = Path(__file__).resolve().parents[1]
SRC = study / "raw/gtfs" / (sys.argv[1] if len(sys.argv) > 1 else "gtfs_fp2027_20261215.zip")
DAY = date.fromisoformat(sys.argv[2] if len(sys.argv) > 2 else "2026-12-17")
OUT = study / f"rail-{DAY}.zip"
PARENT = "Parentch:1:sloid:3424"

def read(z, name):
    with z.open(name + ".txt") as f:
        yield from csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"))

with zipfile.ZipFile(SRC) as z:
    active = active_services(z, DAY)
    stops = {r["stop_id"]: r for r in read(z, "stops")}
    station = {k for k, r in stops.items() if r["parent_station"] == PARENT}
    routes = {r["route_id"]: r for r in read(z, "routes")}
    rail = {k for k, r in routes.items() if r["route_type"] == "2" or 100 <= int(r["route_type"]) < 200}
    trips = {t["trip_id"]: t for t in read(z, "trips") if t["service_id"] in active and t["route_id"] in rail}
    calls = {}
    for r in read(z, "stop_times"):
        if r["trip_id"] in trips:
            calls.setdefault(r["trip_id"], []).append(r)
    keep = {k: v for k, v in calls.items() if any(r["stop_id"] in station for r in v)}
    used_stops = {r["stop_id"] for v in keep.values() for r in v}
    used_stops |= {stops[s]["parent_station"].removeprefix("Parent") for s in used_stops if stops[s]["parent_station"]} & set(stops)
    used_routes = {trips[k]["route_id"] for k in keep}
    services = {trips[k]["service_id"] for k in keep}
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as out:
        def write(name, rows):
            rows = list(rows)
            buf = io.StringIO(); w = csv.DictWriter(buf, list(rows[0].keys())); w.writeheader(); w.writerows(rows)
            out.writestr(name + ".txt", buf.getvalue())
        write("agency", [r for r in read(z, "agency") if r["agency_id"] in {routes[x]["agency_id"] for x in used_routes}])
        write("routes", [routes[r] for r in sorted(used_routes)])
        write("trips", [trips[k] for k in sorted(keep)])
        write("stops", [stops[s] for s in sorted(used_stops)])
        write("stop_times", [r for k in sorted(keep) for r in keep[k]])
        cal = [r for r in read(z, "calendar") if r["service_id"] in services]
        if cal: write("calendar", cal)
        write("calendar_dates", [r for r in read(z, "calendar_dates") if r["service_id"] in services] or [dict(service_id="", date="", exception_type="")])
        write("feed_info", read(z, "feed_info"))
print(len(keep), "rail trips,", len(used_stops), "stops ->", OUT.name)
