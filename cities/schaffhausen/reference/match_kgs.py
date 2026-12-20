"""Study-local: candidate scene buildings for each in-district KGS object (distance, OSM address and name tags)."""
import json, glob, math, sys
import xml.etree.ElementTree as ET
from shapely.geometry import Point, Polygon, shape
ROOT = "/Users/Zahhar_Kirillov/Development"
kgs = json.load(open(f"{ROOT}/schaffhausen-study/reference/kgs-a-objekte.json"))["objects"]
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
out = {}
for o in kgs:
    if not o["in_district"]: continue
    p = Point(*xy((o["lon"], o["lat"])))
    c = sorted(((poly.distance(p), k) for k, (poly, h) in B.items()))[:5]
    print(f"\n{o['kgs']} {o['name']} | {o['address']} | ({o['lon']},{o['lat']})")
    for d, k in c:
        t = tags.get(k, {}); poly, h = B[k]
        print(f"   {d:5.1f} m {k.replace('building-osm-','')} A={poly.area:.0f} h={h} {t.get('addr:street','')} {t.get('addr:housenumber','')} name={t.get('name','')} {t.get('building','')} {t.get('amenity','') or t.get('tourism','') or t.get('historic','')}")
