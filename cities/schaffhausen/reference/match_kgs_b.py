"""Study-local: tie the in-district KGS-B objects to scene buildings and print the proposal (address, name, containment, distance)."""
import glob, json, math, re, sys
import xml.etree.ElementTree as ET
from shapely.geometry import Point, Polygon
ROOT = "/Users/Zahhar_Kirillov/Development"
objs = [o for o in json.load(open(f"{ROOT}/schaffhausen-study/reference/kgs-b-objekte.json"))["objects"] if o["in_district"]]
lon0, lat0 = 8.6365, 47.6957
kx, ky = 111320 * math.cos(math.radians(lat0)), 111132
xy = lambda c: ((c[0] - lon0) * kx, -(c[1] - lat0) * ky)
tags = {}
r = ET.parse(f"{ROOT}/schaffhausen-study/district.osm").getroot()
for kind in ("way", "relation"):
    for e in r.iter(kind):
        tags[f"building-osm-{kind}-{e.get('id')}"] = {x.get('k'): x.get('v') for x in e.iter('tag')}
B = {}
for f in glob.glob(f"{ROOT}/Tyaicoon/generated/schaffhausen-altstadt-tiles/tile-*.json"):
    for b in json.load(open(f))["buildings"]:
        g = b["geometry"]; polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
        B[b["id"]] = (Polygon([xy(c) for c in polys[0][0]]).buffer(0), b["properties"].get("height_m"))
STOP = {"haus", "zum", "zur", "zun", "der", "des", "und", "dem", "am", "im", "von", "villa", "ehemalige", "ehemaliges", "ehemaliger"}
words = lambda s: {w for w in re.findall(r"[a-zäöüß]+", (s or "").lower().replace("ß", "ss")) if w not in STOP and len(w) > 2}
def numbers(addr):
    m = re.match(r"^(?:[^,]*,\s*)?(.*?)\s*([0-9].*)?$", addr)
    street = (m.group(1) or "").strip(); nums = set(re.findall(r"\d+[a-z]?", (m.group(2) or "").replace("–", "-")))
    return street.lower(), nums
out = []
for o in objs:
    p = Point(*xy((o["lon"], o["lat"])))
    street, nums = numbers(o["address"])
    cands = []
    for k, (poly, h) in B.items():
        d = poly.distance(p)
        if d > 30: continue
        t = tags.get(k, {})
        addr = t.get("addr:street", "").lower() == street and t.get("addr:housenumber", "").lower() in nums if street and nums else False
        name = bool(words(o["name"]) & words(t.get("name", ""))) and bool(t.get("name"))
        cands.append(dict(id=k, d=round(d, 1), area=round(poly.area), h=h, addr=addr, name=name, contains=d == 0, osmname=t.get("name", ""), osmaddr=(t.get("addr:street", "") + " " + t.get("addr:housenumber", "")).strip()))
    cands.sort(key=lambda c: (not c["addr"], not c["name"], c["d"]))
    out.append((o, cands))
if __name__ == "__main__":
    for o, c in out:
        print(f"\n{o['kgs']} {o['name']} | {o['address']} | type {o['type']}")
        for x in c[:3]:
            print(f"    {x['id'].replace('building-osm-', '')} d={x['d']} A={x['area']} h={x['h']} {'ADDR ' if x['addr'] else ''}{'NAME ' if x['name'] else ''}{'IN ' if x['contains'] else ''}| {x['osmname']} | {x['osmaddr']}")
