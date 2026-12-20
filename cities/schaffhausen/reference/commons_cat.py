"""Study-local: find the Commons category of a building by name and download JPEGs from it as reference photos.
Usage:  .venv/bin/python ../schaffhausen-study/reference/commons_cat.py NAME "category search text" [MAX]  -> refs/commons/NAME_*.jpg + NAME.txt"""
import json, sys, time, urllib.parse, urllib.request
from pathlib import Path
UA = {"User-Agent": "Tyaicoon-study/0.1 (reference photos for a city model; local use)"}
OUT = Path(__file__).resolve().parents[1] / "refs" / "commons"
def api(**p):
    url = "https://commons.wikimedia.org/w/api.php?" + urllib.parse.urlencode(dict(format="json", **p))
    for _ in range(5):
        try: return json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60))
        except Exception: time.sleep(5)
    return {}
name, text = sys.argv[1], sys.argv[2]
limit = int(sys.argv[3]) if len(sys.argv) > 3 else 4
cats = api(action="query", list="search", srnamespace=14, srsearch=text, srlimit=6).get("query", {}).get("search", [])
words = [w.lower() for w in text.split() if len(w) > 3]
cats = [c["title"] for c in cats if any(w in c["title"].lower() for w in words)]
files = []
for cat in cats[:3]:
    time.sleep(1.5)
    for m in api(action="query", list="categorymembers", cmtitle=cat, cmtype="file", cmlimit=40).get("query", {}).get("categorymembers", []):
        if m["title"].lower().endswith((".jpg", ".jpeg")) and m["title"] not in files: files.append(m["title"])
OUT.mkdir(parents=True, exist_ok=True)
lines, n = [f"# categories: {cats[:3]}"], 0
for title in files:
    if n >= limit: break
    time.sleep(2.5)
    for p in api(action="query", prop="imageinfo", iiprop="url|extmetadata|size", iiurlwidth=1100, titles=title).get("query", {}).get("pages", {}).values():
        info = (p.get("imageinfo") or [{}])[0]
        url = info.get("thumburl")
        if not url: continue
        try: data = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=90).read()
        except Exception as e:
            lines.append(f"{title} FAILED {e}"); continue
        meta = info.get("extmetadata", {})
        path = OUT / f"{name}_{n}.jpg"; path.write_bytes(data); n += 1
        lines.append(f"{path.name}\t{title}\t{meta.get('LicenseShortName', {}).get('value', '')}\t{meta.get('Artist', {}).get('value', '')[:60]}\t{info.get('width')}x{info.get('height')}")
(OUT / f"{name}.txt").write_text("\n".join(lines))
print(name, n, "photos", cats[:3])
