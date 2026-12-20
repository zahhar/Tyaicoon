"""Study-local: cut the Swiss national GTFS to bus trips calling inside the district on one service day.

Each kept trip is clipped to its longest contiguous run of calls inside the bbox, keeping original times.
Run from the Tyaicoon root: .venv/bin/python ../schaffhausen-study/tools/gtfs_subset.py [GTFS.zip] [YYYY-MM-DD]
"""
import csv, io, json, sys, zipfile
from datetime import date
from pathlib import Path

sys.path.insert(0, ".")
from harness.inventory_transit import active_services, route_mode

study = Path(__file__).resolve().parents[1]
SRC = study / "raw/gtfs" / (sys.argv[1] if len(sys.argv) > 1 else "gtfs_fp2027_20261215.zip")
DAY = date.fromisoformat(sys.argv[2] if len(sys.argv) > 2 else "2026-12-17")
OUT = study / f"vbsh-{DAY}.zip"
W, S, E, N = 8.6300, 47.6912, 8.6430, 47.7002
M = -0.0001  # stops at least ~10 m inside the extract, so every call has mapped streets

def read(z, name):
    with z.open(name + ".txt") as f:
        yield from csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"))

with zipfile.ZipFile(SRC) as z:
    active = active_services(z, DAY)
    routes = {r["route_id"]: r for r in read(z, "routes")}
    bus = {k for k, r in routes.items() if route_mode(r) in ("bus", "trolleybus")}
    stops = {r["stop_id"]: r for r in read(z, "stops")}
    inside = {k for k, r in stops.items() if W - M <= float(r["stop_lon"]) <= E + M and S - M <= float(r["stop_lat"]) <= N + M}
    trips = {t["trip_id"]: t for t in read(z, "trips") if t["service_id"] in active and t["route_id"] in bus}
    freq = {r["trip_id"] for r in read(z, "frequencies")}
    calls = {}
    for r in read(z, "stop_times"):
        if r["trip_id"] in trips:
            calls.setdefault(r["trip_id"], []).append(r)
    keep = {}
    for key, rows in calls.items():
        rows.sort(key=lambda r: int(r["stop_sequence"]))
        # Longest contiguous run of calls inside the extract: a loop that leaves and re-enters is cut, not bridged.
        runs, run = [], []
        for r in rows:
            if r["stop_id"] in inside:
                run.append(r)
            elif run:
                runs.append(run); run = []
        runs.append(run)
        best = max(runs, key=len)
        if len(best) >= 2:
            keep[key] = best
    print("active bus trips", len(trips), "kept", len(keep), "with frequencies", len(freq & set(keep)))
    used_stops = {r["stop_id"] for rows in keep.values() for r in rows}
    used_routes = {trips[k]["route_id"] for k in keep}
    agencies = {routes[r]["agency_id"] for r in used_routes}
    services = {trips[k]["service_id"] for k in keep}
    with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as out:
        def write(name, header, rows):
            buf = io.StringIO(); w = csv.DictWriter(buf, header, extrasaction="ignore"); w.writeheader(); w.writerows(rows)
            out.writestr(name + ".txt", buf.getvalue())
        ag = [r for r in read(z, "agency") if r["agency_id"] in agencies]
        write("agency", list(ag[0].keys()), ag)
        rs = [routes[r] for r in sorted(used_routes)]; write("routes", list(rs[0].keys()), rs)
        ts = [trips[k] for k in sorted(keep)]; write("trips", list(ts[0].keys()), ts)
        ss = [stops[s] for s in sorted(used_stops)]; write("stops", list(ss[0].keys()), ss)
        st = [r for k in sorted(keep) for r in keep[k]]; write("stop_times", list(st[0].keys()), st)
        cal = [r for r in read(z, "calendar") if r["service_id"] in services]
        if cal: write("calendar", list(cal[0].keys()), cal)
        cd = [r for r in read(z, "calendar_dates") if r["service_id"] in services]
        write("calendar_dates", ["service_id", "date", "exception_type"], cd)
        fi = list(read(z, "feed_info")); write("feed_info", list(fi[0].keys()), fi)
    print("routes", sorted(routes[r]["route_short_name"] for r in used_routes))
    print("agencies", [a["agency_name"] for a in ag], "stops", len(used_stops))
