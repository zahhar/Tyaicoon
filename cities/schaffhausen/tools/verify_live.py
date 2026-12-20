"""Study-local: check the real GTFS-RT feed against the station's calls (uses two requests, 35 s apart).

Run from the Tyaicoon root: .venv/bin/python ../schaffhausen-study/tools/verify_live.py
Reads the key from OPENTRANSPORTDATA_API_KEY or ~/.config/tyaicoon/opentransportdata.key. Prints no key.
"""
import glob, json, os, sys, time, urllib.request
from collections import Counter
from pathlib import Path

sys.path.insert(0, ".")
from harness import rail_live as rl

study = Path(__file__).resolve().parents[1]
key = rl.read_key()
if not key:
    sys.exit("No key found (set OPENTRANSPORTDATA_API_KEY or save ~/.config/tyaicoon/opentransportdata.key).")
side = json.load(open(max(glob.glob("generated/schaffhausen-altstadt-tiles/rail-*.json"), key=os.path.getmtime)))
calls = side["calls"]
print("static timetable calls:", len(calls), "service date", side["date"])

raw = rl.fetch(key)
(study / "rail").mkdir(exist_ok=True)
(study / "rail/live-sample.pb").write_bytes(raw)
print("protobuf bytes:", len(raw))
header = next(v for n, w, v in rl.fields(raw) if n == 1 and w == 2)
print("header fields:", [(n, w, v if w == 0 else v[:24]) for n, w, v in rl.fields(header)])
feed = rl.decode(raw)
print("feed_version:", feed["feed_version"], "timestamp:", time.strftime("%H:%M:%S", time.localtime(feed["timestamp"] or 0)),
      "trip updates:", len(feed["trips"]))

delays = rl.station_delays(feed, calls)
by_id = sum(1 for c in calls if c["trip"] in feed["trips"])
by_original = sum(1 for c in calls if c["trip"] not in feed["trips"] and c.get("original") in {t["original"] for t in feed["trips"].values() if t["original"]})
print(f"calls found by trip_id: {by_id}, by original_trip_id only: {by_original}, not listed: {len(calls) - len(delays)}")
now = time.localtime()
sec = now.tm_hour * 3600 + now.tm_min * 60
soon = [c for c in calls if c["departure"] and sec - 300 <= c["departure"] <= sec + 3 * 3600]
print(f"calls departing in the feed's 3 h window: {len(soon)}; with a report: {sum(c['trip'] in delays for c in soon)}")
print("delay histogram (departure, minutes):", sorted(Counter(round((d['departure'] or 0) / 60) for d in delays.values() if d['departure'] is not None).items()))
for c in soon[:12]:
    d = delays.get(c["trip"])
    print(f"  {c['departure']//3600:02d}:{c['departure']//60%60:02d} {c['line']:5s} {c['destination'][:22]:22s} Gleis {c['platform'] or '-':5s}", d)

print("waiting 35 s for the JSON cross-check (limit: 2 requests a minute) ...")
time.sleep(35)
request = urllib.request.Request(rl.URL + "?FORMAT=JSON", headers={"Authorization": "Bearer " + key, "User-Agent": "Tyaicoon-live/0.1", "Accept-Encoding": "gzip"})
with urllib.request.urlopen(request, timeout=60) as response:
    body = response.read()
    if response.headers.get("Content-Encoding") == "gzip":
        import gzip; body = gzip.decompress(body)
document = json.loads(body)
print("JSON header:", document.get("header") or document.get("Header"))
entities = {e["tripUpdate"]["trip"]["tripId"]: e["tripUpdate"] for e in document.get("entity", document.get("Entity", [])) if e.get("tripUpdate")}
print("JSON trip updates:", len(entities), "(protobuf:", len(feed["trips"]), ")")
mismatch = 0
for c in calls:
    t = entities.get(c["trip"])
    if not t or c["trip"] not in delays:
        continue
    # the JSON's stop updates, decoded by the same rule as the protobuf's
    stops = [(s.get("stopSequence"), s.get("stopId"), (s.get("arrival") or {}).get("delay"), (s.get("departure") or {}).get("delay"), 0)
             for s in t.get("stopTimeUpdate", [])]
    stops.sort(key=lambda s: -1 if s[0] is None else s[0])
    a, d, _ = rl.call_delay({"stops": stops}, c["sequence"])
    if (a, d) != (delays[c["trip"]]["arrival"], delays[c["trip"]]["departure"]):
        mismatch += 1
        if mismatch <= 5: print("  MISMATCH", c["trip"], (a, d), delays[c["trip"]])
print("calls whose JSON and protobuf delays differ:", mismatch)
