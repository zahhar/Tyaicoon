"""Study-local: download named Commons files as reference photos. usage: commons_files.py PREFIX "File:A.jpg" "File:B.jpg" ..."""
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
prefix, lines = sys.argv[1], []
for n, title in enumerate(sys.argv[2:]):
    time.sleep(2.5)
    for p in api(action="query", prop="imageinfo", iiprop="url|extmetadata|size", iiurlwidth=1100, titles=title).get("query", {}).get("pages", {}).values():
        info = (p.get("imageinfo") or [{}])[0]
        if not info.get("thumburl"): lines.append(f"{title} NOT FOUND"); continue
        data = urllib.request.urlopen(urllib.request.Request(info["thumburl"], headers=UA), timeout=90).read()
        path = OUT / f"{prefix}_{n}.jpg"; path.write_bytes(data)
        meta = info.get("extmetadata", {})
        lines.append(f"{path.name}\t{title}\t{meta.get('LicenseShortName', {}).get('value', '')}\t{meta.get('Artist', {}).get('value', '')[:60]}")
(OUT / f"{prefix}.txt").write_text("\n".join(lines)); print("\n".join(lines))
