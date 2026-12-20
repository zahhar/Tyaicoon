"""Study-local: download reference photos of a building from Wikimedia Commons (its Wikidata image and files of its category).
Usage:  .venv/bin/python ../schaffhausen-study/reference/fetch_refs.py NAME QID [CATEGORY] [MAX]   -> refs/commons/NAME_*.jpg + NAME.txt
The photos are for looking at while modelling; they are not part of the repository and are not served by the game."""
import json, sys, time, urllib.parse, urllib.request
from pathlib import Path
UA = {"User-Agent": "Tyaicoon-study/0.1 (reference photos for a city model; local use)"}
OUT = Path(__file__).resolve().parents[1] / "refs" / "commons"
def api(**p):
    url = "https://commons.wikimedia.org/w/api.php?" + urllib.parse.urlencode(dict(format="json", **p))
    for _ in range(4):
        try: return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60))
        except Exception: time.sleep(4)
    return {}
name, qid = sys.argv[1], sys.argv[2]
category = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] != "-" else None
limit = int(sys.argv[4]) if len(sys.argv) > 4 else 5
images = json.load(open(Path(__file__).with_name("wikidata-images.json"))).get(qid, {})
files = ["File:" + f for f in images.get("images", [])]
cat = category or (images.get("commons") or [None])[0]
if cat:
    d = api(action="query", list="categorymembers", cmtitle="Category:" + cat, cmtype="file", cmlimit=30)
    files += [m["title"] for m in d.get("query", {}).get("categorymembers", []) if m["title"] not in files]
files = files[:limit]
OUT.mkdir(parents=True, exist_ok=True)
lines = []
for i, title in enumerate(files):
    time.sleep(2.5)
    d = api(action="query", prop="imageinfo", iiprop="url|extmetadata|size", iiurlwidth=1100, titles=title)
    for p in d.get("query", {}).get("pages", {}).values():
        info = (p.get("imageinfo") or [{}])[0]
        url = info.get("thumburl")
        if not url: continue
        try:
            data = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=90).read()
        except Exception as e:
            lines.append(f"{title} FAILED {e}"); continue
        path = OUT / f"{name}_{i}.jpg"; path.write_bytes(data)
        meta = info.get("extmetadata", {})
        lines.append(f"{path.name}\t{title}\t{meta.get('LicenseShortName', {}).get('value', '')}\t{meta.get('Artist', {}).get('value', '')[:60]}\t{info.get('width')}x{info.get('height')}")
(OUT / f"{name}.txt").write_text("\n".join(lines))
print("\n".join(lines))
