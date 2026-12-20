"""Study-local: rebuild the station and bus replay for a new service day.

Downloads the newest static GTFS if it is not here yet, cuts the bus and rail subsets for the day, points area.json at
them, rebuilds and verifies the tiled scene. Run from the Tyaicoon root with its venv:
    .venv/bin/python ../schaffhausen-study/tools/refresh_day.py [YYYY-MM-DD]
Then restart ./city play (it reads the key file for live delays).
"""
import json, re, subprocess, sys, urllib.request
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

study = Path(__file__).resolve().parents[1]
day = sys.argv[1] if len(sys.argv) > 1 else datetime.now(ZoneInfo("Europe/Zurich")).strftime("%Y-%m-%d")
request = urllib.request.Request("https://data.opentransportdata.swiss/en/dataset/timetable-2027-gtfs2020", headers={"User-Agent": "Mozilla/5.0"})
page = urllib.request.urlopen(request, timeout=60).read().decode()
urls = set(re.findall(r'https://data\.opentransportdata\.swiss/dataset/[^"\s]+/download/gtfs_fp2027_\d{8}\.zip', page))
url = max(urls, key=lambda u: u[-12:-4])
name = url.rsplit("/", 1)[1]
target = study / "raw/gtfs" / name
if not target.exists():
    print("downloading", name)
    target.write_bytes(urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "Tyaicoon-study"}), timeout=600).read())
print("static GTFS", name, "service day", day)
py = sys.executable
for tool in ("gtfs_subset.py", "rail_subset.py"):
    subprocess.run([py, str(study / "tools" / tool), name, day], check=True)
area = study / "area.json"
a = json.loads(area.read_text())
a["clock"]["date"] = day
a["transit"].update(file=f"vbsh-{day}.zip", date=day)
a["rail_service"].update(file=f"rail-{day}.zip", date=day)
for key in ("transit", "rail_service"):
    a[key]["terms"] = re.sub(r"gtfs_fp2027_\d{8}", name.removesuffix(".zip"), a[key]["terms"])
area.write_text(json.dumps(a, indent=2, ensure_ascii=False))
measured = study / "measured"
if measured.exists():
    subprocess.run(["rm", "-rf", str(measured)], check=True)
subprocess.run(["./city", "lidar", str(area), "--out", str(measured)], check=True)
subprocess.run(["./city", "build", str(measured / "area.json"), "--tiles"], check=True)
subprocess.run(["./city", "verify", "schaffhausen-altstadt-tiles", "--against", "schaffhausen-altstadt"], check=True)
print("done: restart ./city play", measured / "area.json")
