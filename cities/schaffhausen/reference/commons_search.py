"""Study-local: search Wikimedia Commons files by text and download the first hits as reference photos.
Usage:  .venv/bin/python ../schaffhausen-study/reference/commons_search.py NAME "search text" [MAX]  -> refs/commons/NAME_*.jpg + NAME.txt
Only JPEG hits that mention Schaffhausen in the title, description or categories are kept."""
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
hits = api(action="query", list="search", srnamespace=6, srsearch=text, srlimit=25).get("query", {}).get("search", [])
OUT.mkdir(parents=True, exist_ok=True)
lines, n = [], 0
for h in hits:
    if n >= limit: break
    title = h["title"]
    if not title.lower().endswith((".jpg", ".jpeg")): continue
    time.sleep(2.5)
    d = api(action="query", prop="imageinfo", iiprop="url|extmetadata|size", iiurlwidth=1100, titles=title)
    for p in d.get("query", {}).get("pages", {}).values():
        info = (p.get("imageinfo") or [{}])[0]
        url = info.get("thumburl")
        meta = info.get("extmetadata", {})
        blob = (title + " " + meta.get("ImageDescription", {}).get("value", "") + " " + meta.get("Categories", {}).get("value", "")).lower()
        if not url or "schaffhausen" not in blob: continue
        try: data = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=90).read()
        except Exception as e:
            lines.append(f"{title} FAILED {e}"); continue
        path = OUT / f"{name}_{n}.jpg"; path.write_bytes(data); n += 1
        lines.append(f"{path.name}\t{title}\t{meta.get('LicenseShortName', {}).get('value', '')}\t{meta.get('Artist', {}).get('value', '')[:60]}\t{info.get('width')}x{info.get('height')}")
(OUT / f"{name}.txt").write_text("\n".join(lines))
print(name, n, "photos")
