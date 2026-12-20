"""Study-local: every rail trip calling at Schaffhausen (8503424) on one day, with Gleis and neighbouring calls.

Writes rail/calls-2026-12-16.json. Run from the Tyaicoon root with its venv.
"""
import csv, io, json, sys, zipfile
from collections import Counter
from datetime import date
from pathlib import Path

sys.path.insert(0, ".")
from harness.inventory_transit import active_services

study = Path(__file__).resolve().parents[1]
SRC = study / "raw/gtfs/gtfs_fp2027_20261210.zip"
DAY = date(2026, 12, 16)

def read(z, name):
    with z.open(name + ".txt") as f:
        yield from csv.DictReader(io.TextIOWrapper(f, "utf-8-sig"))

with zipfile.ZipFile(SRC) as z:
    active = active_services(z, DAY)
    stops = {r["stop_id"]: r for r in read(z, "stops")}
    station = {k for k, r in stops.items() if r["parent_station"] == "Parentch:1:sloid:3424" or k == "ch:1:sloid:3424"}
    routes = {r["route_id"]: r for r in read(z, "routes")}
    agencies = {r["agency_id"]: r["agency_name"] for r in read(z, "agency")}
    rail = {k for k, r in routes.items() if r["route_type"] in {"2"} or 100 <= int(r["route_type"]) < 200}
    trips = {t["trip_id"]: t for t in read(z, "trips") if t["service_id"] in active and t["route_id"] in rail}
    calls = {}
    for r in read(z, "stop_times"):
        if r["trip_id"] in trips:
            calls.setdefault(r["trip_id"], []).append(r)
out = []
for key, rows in calls.items():
    rows.sort(key=lambda r: int(r["stop_sequence"]))
    for i, r in enumerate(rows):
        if r["stop_id"] not in station:
            continue
        t, route = trips[key], routes[trips[key]["route_id"]]
        near = lambda j: dict(stop=stops[rows[j]["stop_id"]]["stop_name"], lon=float(stops[rows[j]["stop_id"]]["stop_lon"]),
                              lat=float(stops[rows[j]["stop_id"]]["stop_lat"]), arr=rows[j]["arrival_time"], dep=rows[j]["departure_time"]) if 0 <= j < len(rows) else None
        out.append(dict(trip=key, number=t.get("trip_short_name", ""), line=route.get("route_short_name", ""),
                        category=route.get("route_desc", ""), type=route["route_type"], agency=agencies.get(route["agency_id"], route["agency_id"]),
                        headsign=t.get("trip_headsign", ""), origin=stops[rows[0]["stop_id"]]["stop_name"], destination=stops[rows[-1]["stop_id"]]["stop_name"],
                        gleis=stops[r["stop_id"]]["platform_code"], stop_id=r["stop_id"], arr=r["arrival_time"], dep=r["departure_time"],
                        first=i == 0, last=i == len(rows) - 1, previous=near(i - 1), next=near(i + 1)))
out.sort(key=lambda c: c["dep"])
(study / "rail").mkdir(exist_ok=True)
(study / "rail/calls-2026-12-16.json").write_text(json.dumps(out, ensure_ascii=False, indent=0))
print(len(out), "calls")
print("gleis", Counter(c["gleis"] for c in out))
print("lines", Counter((c["category"], c["line"]) for c in out).most_common(20))
print("agencies", Counter(c["agency"] for c in out))
print("neighbours", Counter((c["previous"] or {}).get("stop") for c in out).most_common(8), Counter((c["next"] or {}).get("stop") for c in out).most_common(8))
for c in out[200:206]: print({k: c[k] for k in ("number","category","line","headsign","gleis","arr","dep")})
