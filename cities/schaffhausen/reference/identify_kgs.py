"""Study-local: tie the in-district KGS objects to scene buildings, write kgs-identifikation.json and KGS-A-Objekte.md, and
put the display names into area.json `building_overrides` (name only; heights stay as they are).
Run:  .venv/bin/python ../schaffhausen-study/reference/identify_kgs.py  (from the Tyaicoon root), then rebuild with
./city lidar ... && ./city build ...   (docs: the study README)."""
import glob, json, math
from pathlib import Path
from shapely.geometry import Polygon

ROOT = Path("/Users/Zahhar_Kirillov/Development")
STUDY = ROOT / "schaffhausen-study"
kgs = {o["kgs"]: o for o in json.load(open(STUDY / "reference/kgs-a-objekte.json"))["objects"]}
W = lambda i: f"building-osm-way-{i}"

# kgs -> (display name or None to keep the mapped name, [scene building ids], confidence, basis, group)
DONE = {8817, 9344, 10872, 4385, 4374, 4373, 8503, 4383, 4392, 4369, 4376, 8878, 4387, 4433, 4394, 4393, 4375, 4395, 9286, 4377, 4379, 4372, 4381, 4378, 4404, 4380, 4407, 11703, 4434}
# modelled from measurements without a usable photo of the outside (a photo from the user would improve them)
ESTIMATED = set()
DONE_TOWERS = ("Munot", "Schwabentor", "Obertorturm", "Unterer Diebsturm", "Römerturm", "Finstertorturm")
IDENT = {
 4369: ("Altes Zeughaus (Regierungsgebäude)", [W(192118660)], "hoch", "OSM-Adresse Beckenstube 7, Wikidata Q1460172 am Objekt", "Behörde"),
 4372: ("Doppelhaus Wasserquelle und Zieglerburg", [W(193305289), W(193305287)], "mittel", "Vordergasse, beide Häuser nebeneinander; welches Haus welcher Name ist, ist offen", "Wohnhaus"),
 4373: (None, [W(25463272), "building-osm-relation-5856244"], "hoch", "Münster (Klosterkirche) und Klosteranlage/Museum nach OSM-Namen; Kapellen, Infirmerie, Beginenhaus nicht einzeln erfasst", "Kirche"),
 4374: ("Fronwagturm mit astronomischer Uhr", [W(159312644)], "hoch", "OSM-Name Fronwagturm, Adresse Fronwagplatz 4, Wikidata Q29524838", "Turm"),
 4375: ("Zunfthaus Herrenstube", [W(192085612)], "hoch", "OSM-Adresse Fronwagplatz 3, Name Herrenstube", "Zunfthaus"),
 4376: ("Grosses Haus (Stadtarchiv Schaffhausen)", [W(758209267)], "hoch", "OSM-Adresse Fronwagplatz 24 (zugleich Stadtarchiv, KGS 8878)", "Behörde"),
 4377: ("Haus zum Goldenen Ochsen", [W(193285925)], "hoch", "OSM-Name Zum Goldenen Ochsen, nächstes Haus zum Punkt", "Wohnhaus"),
 4378: ("Haus zum Korallenbaum", [W(192118658)], "hoch", "OSM-Adresse Herrenacker 2; das Haus zur Münz daneben ist nicht einzeln zugeordnet", "Wohnhaus"),
 4379: ("Haus zum Luchs", [W(526021592)], "hoch", "OSM-Adresse Herrenacker 9, Name Zum Luchs", "Wohnhaus"),
 4380: ("Haus zum Ritter", [W(192794253)], "hoch", "OSM-Name Haus zum Ritter, Punkt im Grundriss", "Wohnhaus"),
 4381: ("Haus zum Steinbock", [W(193278839)], "hoch", "OSM-Adresse Oberstadt 16, Name Zum Steinbock", "Wohnhaus"),
 4383: ("Korn- und Kaufhaus", [W(313613897)], "hoch", "OSM-Adresse Herrenacker 15 (heute Haus der Wirtschaft)", "Behörde"),
 4385: ("Kirche St. Johann", [W(159312646)], "hoch", "OSM-Name St. Johann, Punkt im Grundriss, Kirche mit 46 m Turm", "Kirche"),
 4387: ("Rathaus", [W(766171206)], "hoch", "OSM townhall Rathauslaube, Punkt im Grundriss, Vordergasse 73", "Behörde"),
 4392: ("Stadthaus (Haus zur Freudenquelle)", [W(775617976)], "hoch", "OSM-Name Stadthaus, Punkt im Grundriss", "Behörde"),
 4393: ("Zunfthaus zur Gerberstube", [W(193312868)], "hoch", "OSM-Adresse Bachstrasse 8, Name Gerberstube, Wikidata Q29524988", "Zunfthaus"),
 4394: ("Zunfthaus Schmiedstube", [W(775100460)], "mittel", "Punkt im Grundriss (Vordergasse 61, Südseite); keine Adresse in OSM", "Zunfthaus"),
 4395: ("Bachschulhaus", [W(172344915)], "hoch", "OSM-Adresse Bachstrasse 62, Schulhaus Bach", "Schule"),
 4404: ("Haberhaus", [W(192996567)], "hoch", "OSM-Adresse Neustadt 51, Name Haberhaus", "Wohnhaus"),
 4407: ("Haus zum Freudenfels", [W(775384299)], "hoch", "OSM-Adresse Safrangasse 8", "Wohnhaus"),
 4433: ("Zunfthaus zum Rüden", [W(1163028406)], "hoch", "OSM-Name Zunfthaus zum Rüden", "Zunfthaus"),
 4434: ("Kaufleutstube", [W(758220755)], "mittel", "Punkt im Grundriss (Vordergasse 58, Nordseite), der Grundriss ist ein ganzer Block von 1197 m²", "Zunfthaus"),
 8503: (None, ["building-osm-relation-5856244"], "hoch", "OSM-Name Museum zu Allerheiligen; der KGS-Punkt liegt 200 m westlich des Klosters, der Name entscheidet", "Museum"),
 8817: ("Staatsarchiv Schaffhausen", [W(904853121)], "hoch", "OSM-Adresse Rathausbogen 4", "Behörde"),
 8878: ("Grosses Haus (Stadtarchiv Schaffhausen)", [W(758209267)], "hoch", "gleiche Adresse wie Grosses Haus, Fronwagplatz 24", "Behörde"),
 9286: ("Ehemalige Kammgarnspinnerei", [W(98091086)], "mittel", "Punkt im Grundriss, Industriebau Baumgartenstrasse", "Industrie"),
 9344: ("Stadtbibliothek (ehemalige Kornschütte)", [W(159297832)], "mittel", "Punkt im Grundriss, Münsterplatz 1 (öffentliches Gebäude)", "Behörde"),
 10872: ("Kindergarten Munothalde", [W(172344943)], "hoch", "OSM-Adresse Munothaldenweg 1", "Schule"),
 11703: ("Kantonsarchäologie Schaffhausen (Haus zum Rosenberg)", [W(525406694)], "hoch", "OSM-Adresse Herrenacker 3, Name Zum Rosenberg", "Behörde"),
}
# Parts of the Stadtbefestigung (KGS 10160) that are mapped as buildings.
FORTIFICATION = [
 ("Munot", [W(4812268)], "hoch", "bereits modelliert (architecture.json)", "Turm"),
 ("Schwabentor", [W(25783730)], "hoch", "OSM-Name, Wikidata Q1396832", "Turm"),
 ("Obertorturm", [W(25783729)], "hoch", "OSM-Name, Wikidata Q2011336", "Turm"),
 ("Unterer Diebsturm", [W(25783981)], "hoch", "OSM-Name, Wikidata Q1220108 (KGS: «Under Diebsturm»)", "Turm"),
 ("Römerturm", [W(192606470)], "mittel", "unbenannter Turm östlich des Munots am Rhein; die Stadtbefestigung nennt «Munot mit östlichem Wehrgang und Römerturm»", "Turm"),
 ("Finstertorturm", [W(187486699)], "niedrig", "OSM-Name Finstertorturm (1350); ob das der «Finsterwaldturm» der KGS-Liste ist, ist nicht belegt, Name bleibt wie in OSM", "Turm"),
]
tags = {}
import xml.etree.ElementTree as ET
r = ET.parse(STUDY / "district.osm").getroot()
for kind in ("way", "relation"):
    for e in r.iter(kind):
        tags[f"building-osm-{kind}-{e.get('id')}"] = {x.get("k"): x.get("v") for x in e.iter("tag")}
lon0, lat0 = 8.6365, 47.6957
kx, ky = 111320 * math.cos(math.radians(lat0)), 111132
B = {}
for f in glob.glob(str(ROOT / "Tyaicoon/generated/schaffhausen-altstadt-tiles/tile-*.json")):
    for b in json.load(open(f))["buildings"]:
        g = b["geometry"]; polys = [g["coordinates"]] if g["type"] == "Polygon" else g["coordinates"]
        ring = [((c[0] - lon0) * kx, -(c[1] - lat0) * ky) for c in polys[0][0]]
        B[b["id"]] = dict(area=round(Polygon(ring).buffer(0).area), height=b["properties"].get("height_m"))
rows = []
for k, o in kgs.items():
    if not o["in_district"]: continue
    if k in IDENT:
        name, ids, conf, basis, group = IDENT[k]
        shown = name or tags.get(ids[0], {}).get("name")
        status_ = ("erledigt (ohne Foto geschätzt)" if k in ESTIMATED else "erledigt") if (k in DONE or k in ESTIMATED) else "offen"
        rows.append(dict(kgs=k, objekt=o["name"], anzeige=shown, osm=ids, sicherheit=conf, grundlage=basis, gruppe=group,
                         adresse=o["address"], hoehe_m=max(B[i]["height"] for i in ids), grundflaeche_m2=sum(B[i]["area"] for i in ids), status=status_))
    elif k == 10160:
        for name, ids, conf, basis, group in FORTIFICATION:
            rows.append(dict(kgs=k, objekt=f"Stadtbefestigung: {name}", anzeige=name if name != "Finstertorturm" else tags[ids[0]].get("name"), osm=ids, sicherheit=conf,
                             grundlage=basis, gruppe=group, adresse="", hoehe_m=max(B[i]["height"] for i in ids), grundflaeche_m2=sum(B[i]["area"] for i in ids),
                             status="erledigt" if name in DONE_TOWERS else "offen"))
    else:
        rows.append(dict(kgs=k, objekt=o["name"], anzeige=None, osm=[], sicherheit="keine", grundlage="kein einzelnes Gebäude: Gesamtanlage (Altstadt als Fläche)" if k == 9661 else "nicht zugeordnet",
                         gruppe="Gesamtanlage", adresse=o["address"], hoehe_m=None, grundflaeche_m2=None, status="übersprungen"))
# the station (not in the KGS list) stays as done
order = {"Turm": 0, "Kirche": 0, "Museum": 2, "Behörde": 3, "Zunfthaus": 4, "Schule": 5, "Industrie": 6, "Wohnhaus": 7, "Gesamtanlage": 9}
rows.sort(key=lambda r: (order[r["gruppe"]], -(r["hoehe_m"] or 0)))
for n, row in enumerate(rows, 1): row["rang"] = n
outside = [dict(kgs=o["kgs"], objekt=o["name"], adresse=o["address"], lon=o["lon"], lat=o["lat"]) for o in kgs.values() if not o["in_district"]]
json.dump(dict(stand="2026-12-19", hinweis="Quelle: KGS-Inventar A-Objekte Schaffhausen (Liste des Benutzers). Das Gebiet wird nicht erweitert: Objekte ausserhalb sind übersprungen.",
               gebiet=[8.63, 47.6912, 8.643, 47.7002], objekte=rows, ausserhalb=outside),
          open(STUDY / "reference/kgs-identifikation.json", "w"), ensure_ascii=False, indent=1)
# Wikipedia pages (German) by Wikidata item, from wikidata-a.json (reference/); a building without a page gets no link
wd = json.load(open(STUDY / "reference/wikidata-a.json"))
WIKI_BY_BUILDING = {   # parts of the Stadtbefestigung, the Münster and the station: items looked up on Wikidata
    "building-osm-way-4812268": "Q680695", "building-osm-way-25783730": "Q1396832", "building-osm-way-25783729": "Q2011336",
    "building-osm-way-25783981": "Q1220108", "building-osm-way-23792130": "Q690055", "building-osm-way-25463272": "Q323537",
    "building-osm-relation-5856244": "Q1954786"}
def page(qid):
    title = wd.get(qid, {}).get("de")
    return dict(title=title, url="https://de.wikipedia.org/wiki/" + title.replace(" ", "_")) if title else None
for row in rows:
    qid = kgs[row["kgs"]].get("wikidata")
    if row["objekt"].startswith("Stadtbefestigung:") or row["kgs"] == 4373:
        row["wikipedia"] = None
    else:
        row["wikipedia"] = page(qid)
for row in rows:
    for i in row["osm"]:
        if i in WIKI_BY_BUILDING:
            row["wikipedia"] = page(WIKI_BY_BUILDING[i]) if len(row["osm"]) == 1 or row["kgs"] != 4373 else row["wikipedia"]
wiki_for = {}
for row in rows:
    if row.get("wikipedia"):
        for i in row["osm"]: wiki_for.setdefault(i, row["wikipedia"])
for i, q in WIKI_BY_BUILDING.items():
    if page(q): wiki_for[i] = page(q)
json.dump(dict(stand="2026-12-19", hinweis="Quelle: KGS-Inventar A-Objekte Schaffhausen (Liste des Benutzers). Das Gebiet wird nicht erweitert: Objekte ausserhalb sind übersprungen.",
               gebiet=[8.63, 47.6912, 8.643, 47.7002], objekte=rows, ausserhalb=outside),
          open(STUDY / "reference/kgs-identifikation.json", "w"), ensure_ascii=False, indent=1)
# names into the profile (name only; an existing override keeps its height keys)
area = json.load(open(STUDY / "area.json"))
named = {}
for row in rows:
    if row["anzeige"] and len(row["osm"]) and row["sicherheit"] != "niedrig":
        for i in row["osm"]:
            if tags.get(i, {}).get("name") != row["anzeige"] or True:
                named[i] = row["anzeige"]
named["building-osm-way-758209267"] = "Grosses Haus (Stadtarchiv Schaffhausen)"
linked = 0
for i, w in wiki_for.items():
    entry = area["building_overrides"].setdefault(i, {})
    if entry.get("wikipedia") != w: entry["wikipedia"] = w; linked += 1
print(linked, "Wikipedia links written")
keep = {"building-osm-way-4812268", "building-osm-way-25463272", "building-osm-relation-5856244", "building-osm-way-25783730",
        "building-osm-way-25783729", "building-osm-way-25783981"}  # keep their OSM names
changed = 0
for i, name in named.items():
    if i in keep: continue
    entry = area["building_overrides"].setdefault(i, {})
    if entry.get("name") != name: entry["name"] = name; changed += 1
json.dump(area, open(STUDY / "area.json", "w"), indent=2, ensure_ascii=False)
print(len(rows), "rows;", changed, "names written;", len(outside), "outside")
with open(STUDY / "reference/KGS-A-Objekte.md", "w") as md:
    md.write("# KGS-A-Objekte der Stadt Schaffhausen im Spiel\n\nQuelle: Liste des Benutzers (KGS-Inventar, Kategorie A), Koordinaten LV03. Stand 2026-12-19. "
             "Reihenfolge der Bearbeitung: Türme, Kirchen, Museum, Behörden, Zunfthäuser, Schulen, Industrie, Wohnhäuser. Das Spielgebiet wird nicht erweitert.\n\n"
             "## Im Spielgebiet\n\n| Rang | KGS | Objekt | Anzeige im Spiel | Gebäude (OSM) | Sicherheit | Höhe | Gruppe | Wikipedia | Status |\n|---|---|---|---|---|---|---|---|---|---|\n")
    for r_ in rows:
        md.write(f"| {r_['rang']} | {r_['kgs']} | {r_['objekt']} | {r_['anzeige'] or '–'} | {', '.join(i.replace('building-osm-','') for i in r_['osm']) or '–'} | {r_['sicherheit']} | {r_['hoehe_m'] or '–'} | {r_['gruppe']} | {('[' + r_['wikipedia']['title'] + '](' + r_['wikipedia']['url'] + ')') if r_.get('wikipedia') else '–'} | {r_['status']} |\n")
    md.write("\n## Ausserhalb des Spielgebiets (übersprungen)\n\n| KGS | Objekt | Adresse |\n|---|---|---|\n")
    for o in outside: md.write(f"| {o['kgs']} | {o['objekt']} | {o['adresse']} |\n")
