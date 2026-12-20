"""Study-local: tie the in-district KGS-B objects to scene buildings, write kgs-b-identifikation.json and KGS-B-Objekte.md, and put
the display names into area.json `building_overrides` (name only). Run from the Tyaicoon root with its venv; rebuild afterwards
(./city lidar ... && ./city build ...). The matches were reviewed by hand against match_kgs_b.py."""
import glob, json, math
import xml.etree.ElementTree as ET
from pathlib import Path
from shapely.geometry import Polygon
ROOT = Path("/Users/Zahhar_Kirillov/Development"); STUDY = ROOT / "schaffhausen-study"
kgs = {o["kgs"]: o for o in json.load(open(STUDY / "reference/kgs-b-objekte.json"))["objects"]}
W = lambda *ids: [f"building-osm-way-{i}" for i in ids]
R_ = lambda i: f"building-osm-relation-{i}"
# kgs: (display name or None = keep the mapped name, ids, confidence, basis, group)
ADDR, NAME, IN = "OSM-Adresse", "OSM-Name", "Punkt im Grundriss"
IDENT = {
 4390: (None, W(904853121), "hoch", f"{ADDR} Rathausbogen 4 (zugleich Staatsarchiv, KGS 8817)", "Behörde"),
 4391: ("Stadtbibliothek (ehemalige Kornschütte)", W(159297832), "mittel", f"{IN}, Münsterplatz 1", "Behörde"),
 4396: (None, W(23792130), "hoch", "Bahnhofsgebäude, bereits modelliert", "Bahnhof"),
 4400: ("Doppelhaus zum Goldenen Falken", W(806365952), "mittel", f"{IN} (Vorstadt 40, 42); Nachbarn tragen die Nummern 38 und 44", "Wohnhaus"),
 4401: ("Gelbes Haus", W(775613144), "mittel", IN, "Wohnhaus"),
 4403: ("Güterhof", [R_(2178304)], "hoch", f"{ADDR} Freier Platz 10", "Behörde"),
 4405: ("Haus Zun Drey Königen / Haus zur Weissen Straussfeder", W(193305285), "hoch", f"{NAME} «Zu den Drei Königen»", "Wohnhaus"),
 4406: ("Haus zur Fels", W(775384297), "hoch", f"{ADDR} Walther-Bringolf-Platz 13", "Wohnhaus"),
 4408: ("Haus zum Glas", W(775100451), "mittel", f"{IN}; Reihenfolge der Nachbarn (37, 39, 43) passt", "Wohnhaus"),
 4409: ("Haus zum Grossen Käfig", W(193285924), "hoch", f"{ADDR} Vorstadt 43, {NAME}", "Wohnhaus"),
 4410: ("Haus zum Safran", W(775384300), "hoch", f"{ADDR} Safrangasse 6", "Wohnhaus"),
 4411: ("Haus zum Schönmaien", W(775100463), "mittel", IN, "Wohnhaus"),
 4413: ("Haus zur Engelburg", W(766174402), "mittel", f"{IN}; Nachbar trägt Vordergasse 80", "Wohnhaus"),
 4414: ("Haus zur Hoffnungsburg", W(526021593), "hoch", f"{NAME} «Zur Hoffnungsburg» (Eckhaus Neustadt/Herrenacker)", "Wohnhaus"),
 4415: ("Haus zur Taube", W(757891179), "hoch", f"{ADDR} Fronwagplatz 5", "Wohnhaus"),
 4416: ("Haus zur Weissen Rose", W(768686318), "hoch", f"{ADDR} Rosengasse 16", "Wohnhaus"),
 4422: ("Oberhaus", W(774669034), "hoch", f"{ADDR} Oberstadt 23", "Wohnhaus"),
 4426: ("Restaurant Schweizerhalle (ehemaliger Salzhof)", W(172350518), "mittel", f"{IN}; OSM nennt das Haus «Schweizerhof»", "Wohnhaus"),
 4435: ("Zunfthaus zur Schneiderstube", W(775100455), "mittel", f"{IN} (Schneidergang 7)", "Zunfthaus"),
 4436: ("Zur Gerbe", W(775377697), "mittel", IN, "Wohnhaus"),
 9021: ("Kantonsschule Schaffhausen (Bau B)", W(172344958), "mittel", f"{IN}; OSM «Bau B» ist der grosse Hauptbau", "Schule"),
 10159: ("Rheinbad (Rhybadi)", W(172520314), "hoch", f"{ADDR} Rheinuferstrasse 1, {NAME} Rhybadi", "Behörde"),
 10764: ("Schulhaus Gelbhausgarten", W(172344953), "hoch", f"{ADDR} Bachstrasse 64, {NAME} Schulhaus Gega (Gelbhausgarten)", "Schule"),
 10765: ("Uhrenfabrik IWC", W(759995192, 193312988), "mittel", f"{NAME} IWC, Baumgartenstrasse 15; zwei Gebäude tragen den Namen", "Industrie"),
 10874: ("Kantonsschule Schaffhausen (Bau A)", W(172344956), "mittel", f"{ADDR} Pestalozzistrasse 18, {NAME} Bau A", "Schule"),
 10877: ("City-Garage", W(200418314), "hoch", f"{ADDR} Spitalstrasse 27", "Industrie"),
 10878: ("Kino Orient", W(775377722), "hoch", f"{ADDR} Stadthausgasse 13", "Behörde"),
 14427: ("Haus zum Unteren Fels", W(895723172), "mittel", f"{IN}; Nachbarn tragen die Nummern 8 und 10", "Wohnhaus"),
 14428: ("Haus zum Jakobsbrunnen", W(895723176), "hoch", f"{ADDR} Unterstadt 14", "Wohnhaus"),
 14429: ("Haus zum Lindenbaum (Anteil Weisser Schlüssel)", W(895723181), "hoch", f"{ADDR} Unterstadt 26", "Wohnhaus"),
 14430: ("Haus Weisser Schlüssel", W(895723182), "hoch", f"{ADDR} Unterstadt 28", "Wohnhaus"),
 14434: ("Haus zum Paradiesvogel / zum Goldenen Sternen", W(775100439), "mittel", f"{IN} (Vordergasse 31, 33)", "Wohnhaus"),
 14435: ("Haus zur Güldenen Rose", W(775100444), "hoch", f"{ADDR} Vordergasse 39", "Wohnhaus"),
 14438: ("Haus zum Sittich", W(775100448), "mittel", IN, "Wohnhaus"),
 14439: ("Haus zur Palme / zur Laterne", W(776309136), "hoch", f"{ADDR} Oberstadt 11", "Wohnhaus"),
 14440: ("Haus zum Goldenen Widder", W(193278841), "mittel", f"{IN} (Oberstadt 14); Nachbar ist das Haus zum Steinbock", "Wohnhaus"),
 14441: ("Haus zum Otter", W(778655183), "hoch", f"{ADDR} Vorstadt 25", "Wohnhaus"),
 14442: ("Hauptsitz Kantonalbank", W(187486708), "hoch", f"{ADDR} Vorstadt 53, {NAME} Schaffhauser Kantonalbank", "Behörde"),
 14443: ("Haus zur Farb, Hinterhaus", W(805366229), "hoch", f"{ADDR} Vorstadt 67", "Wohnhaus"),
 14444: ("Haus zum Kronsberg / zum Bogen", W(806365990), "mittel", f"{IN} (Vorstadt 46)", "Wohnhaus"),
 14445: ("Haus zum Hagelstein", W(806365956), "hoch", f"{NAME} «Zum Hagelstein»", "Wohnhaus"),
 14446: ("Haus zum Rothen Löwen", W(775615956), "hoch", f"{ADDR} Vorstadt 16", "Wohnhaus"),
 14447: ("Haus zum Äusseren Engel", W(775615976), "hoch", f"{ADDR} Vorstadt 2", "Wohnhaus"),
 14448: (None, W(25783732), "hoch", f"{NAME} «Turm am Ort», Wikidata Q29880099", "Turm"),
 14449: ("Haus zum Hinteren Schild", W(775613150), "hoch", f"{NAME} «Zum Hinteren Schild»", "Wohnhaus"),
 14450: ("Haus zum Einhorn", W(757943232), "mittel", f"{IN} (Fronwagplatz 8)", "Wohnhaus"),
 14451: ("Haus zum Hinteren Glücksrad", W(775613148), "mittel", f"{IN} (Stadthausgasse 23); das Nachbarhaus ist der Hintere Schild", "Wohnhaus"),
 14452: ("Haus zum Oberen Höfli", W(775384305), "mittel", IN, "Wohnhaus"),
 14453: ("Haus zur Treu", W(775377718), "mittel", IN, "Wohnhaus"),
 14455: ("Haus zur Oberen Zufriedenheit", W(894394893), "hoch", f"{ADDR} Rosengässchen 4", "Wohnhaus"),
 14456: ("Haus zum Elephant", W(775384293), "mittel", f"{IN} (Repfergasse 21)", "Wohnhaus"),
 14457: ("Haus zur Rosenburg", W(894711210), "hoch", f"{ADDR} Walther-Bringolf-Platz 11", "Wohnhaus"),
 14458: ("Haus zum Eichenen Fass", W(894394897), "hoch", f"{ADDR} Webergasse 13", "Wohnhaus"),
 14459: ("Haus zum Grossen Erker", W(894711222), "hoch", f"{ADDR} Webergasse 31", "Wohnhaus"),
 14460: ("Haus zum Hinteren Zitronenbaum", W(775100413), "hoch", f"{NAME} «Zum Hinteren Zitronenbaum»", "Wohnhaus"),
 14461: ("Haus zur Hinteren Glocke", W(775100406), "hoch", f"{NAME} «Zur Hinteren Glocke»", "Wohnhaus"),
 14462: ("Haus zum Apfelbaum", W(768685250), "mittel", f"{IN} (Beckenstube 2)", "Wohnhaus"),
 14463: ("Haus zum Weissen Trauben / zur Heiterkeit", W(768685251), "mittel", f"{IN} (Beckenstube 4, 6); sehr kleiner Grundriss", "Wohnhaus"),
 14464: ("Stadttheater", W(159312643), "hoch", f"{ADDR} Herrenacker 22, {NAME} Stadttheater Schaffhausen", "Behörde"),
 14465: ("Haus zur Oberen Tanne", W(776309127), "hoch", f"{ADDR} Tanne 7", "Wohnhaus"),
 14466: ("Restaurant Tanne", W(776309143), "mittel", f"{IN} (Tanne 3)", "Wohnhaus"),
 14467: ("Haus zum Schäfer", W(776309155), "hoch", f"{ADDR} Herrenacker 20", "Wohnhaus"),
 14468: ("Haus zur Oberen Glocke", W(313613896), "mittel", f"{NAME} «Haus zur Glocke», Punkt im Grundriss (Herrenacker 13)", "Wohnhaus"),
 14469: ("Wirtschaft zum Frieden", W(526021591), "hoch", f"{ADDR} Herrenacker 11, {NAME} Zum Frieden", "Wohnhaus"),
 14470: ("Musikschule", W(192118657), "hoch", f"{ADDR} Rosengasse 26", "Behörde"),
 14471: ("Haus zum Dorrer", W(776309151), "hoch", f"{ADDR} Neustadt 66", "Wohnhaus"),
 14472: ("Haus zur Beckenburg / zum Vulkan", W(760171888, 760171887), "hoch", f"{NAME} «Zur Beckenburg» (Neustadt 1) und «Zum Vulkan» (Neustadt 3)", "Wohnhaus"),
 14473: ("Haus zum Grünen Eck", W(760171880), "mittel", f"{IN} (Neustadt 2)", "Wohnhaus"),
 14474: ("Haus zur Gerechtigkeit", W(776071986), "hoch", f"{ADDR} Neustadt 8", "Wohnhaus"),
 14476: ("Haus zur Oberen Giesserei", W(776071970), "hoch", f"{ADDR} Neustadt 14", "Wohnhaus"),
 14477: ("Kantonales Gefängnis (Untersuchungsgefängnis)", W(524779944), "hoch", f"{ADDR} Beckenstube 3, {NAME} Untersuchungsgefängnis", "Behörde"),
 14478: ("Ochsenschür", W(775384310), "hoch", f"{NAME} Ochseschüür", "Wohnhaus"),
 14479: ("Haus zum Steigeck", W(218003762), "hoch", f"{ADDR} Vordersteig 1", "Wohnhaus"),
 14480: ("Villa Freiburg", W(172344914), "hoch", f"{ADDR} Pestalozzistrasse 2, {NAME} Villa Freiburg", "Villa"),
 14489: ("Ehemaliges Pfarrhaus", W(172344933), "hoch", f"{ADDR} Pfarrweg 1", "Wohnhaus"),
 14496: ("Villa Solitude", W(172233158), "hoch", f"{ADDR} Korallenstrasse 2", "Villa"),
 14501: ("Fröbel'scher Kindergarten", W(218007151), "hoch", f"{NAME} Fröbel’scher Kindergarten", "Schule"),
 14524: ("Villa Seldenau", W(172527001), "hoch", f"{ADDR} Hintersteig 1", "Villa"),
 14525: ("Zollkreisdirektion", W(802595264), "hoch", f"{ADDR} Bahnhofstrasse 62 (heute BAZG)", "Behörde"),
 14542: ("Häuser zum Blauen Trauben / zum Kleinen Trauben / zum Weissen Trauben / zum Bären", W(802595263), "mittel", f"{IN} (Vorstadt 35–41); ein Grundriss für mehrere Häuser", "Wohnhaus"),
 14637: ("Musikpavillon im Mosergarten", W(192483611), "mittel", f"{IN}; kleiner Bau im Mosergarten", "Pavillon"),
 16854: ("Samson Haus", W(775100443), "hoch", f"{NAME} Samson Haus, Vordergasse 37", "Wohnhaus"),
}
NOT_NAMED = {  # in the district, but no single building can be named
 4421: ("Brunnen (Kleindenkmal)", "Mohrenbrunnen auf dem Fronwagplatz; in OSM als Brunnenpunkt, im Spiel keine Brunnenschicht"),
 4424: ("Brunnen (Kleindenkmal)", "Platzbrunnen; in OSM als Brunnenpunkt, im Spiel keine Brunnenschicht"),
 4429: ("Brunnen (Kleindenkmal)", "Tellenbrunnen; Trinkwasserpunkt in OSM, im Spiel keine Brunnenschicht"),
 4431: ("Brunnen (Kleindenkmal)", "Landsknechtbrunnen; in OSM als Brunnenpunkt, im Spiel keine Brunnenschicht"),
 14526: ("Brücke", "Bahnbrücke über den Rhein: Verkehrsbauwerk, kein Gebäude"),
 5259: ("Block", "Der Punkt liegt in einem Block von 2088 m² (Unterstadt 38–44); welches Haus gemeint ist, ist offen"),
 14431: ("Block", "Der Punkt liegt in einem Block von 2790 m² (Unterstadt/Bachstrasse); welches Haus gemeint ist, ist offen"),
 14432: ("Block", "Der Punkt liegt im Block von 2088 m² (Unterstadt 38, 40); welches Haus gemeint ist, ist offen"),
 14433: ("Block", "Der Punkt liegt im Block von 2790 m² (Unterstadt 29); welches Haus gemeint ist, ist offen"),
 14488: ("Block", "Der Punkt liegt in einem Gebäude von 1109 m² an der Bachstrasse; Zuordnung unsicher"),
}
tags = {}
r = ET.parse(STUDY / "district.osm").getroot()
for kind in ("way", "relation"):
    for e in r.iter(kind): tags[f"building-osm-{kind}-{e.get('id')}"] = {x.get("k"): x.get("v") for x in e.iter("tag")}
lon0, lat0 = 8.6365, 47.6957; kx, ky = 111320 * math.cos(math.radians(lat0)), 111132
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
        status = "erledigt" if k in (4396,) else "offen"
        rows.append(dict(kgs=k, objekt=o["name"], anzeige=name or tags.get(ids[0], {}).get("name"), osm=ids, sicherheit=conf, grundlage=basis, gruppe=group, adresse=o["address"],
                         hoehe_m=max(B[i]["height"] for i in ids), grundflaeche_m2=sum(B[i]["area"] for i in ids), status=status, hinweis=o["note"]))
    else:
        why = NOT_NAMED.get(k, ("nicht zugeordnet", ""))
        rows.append(dict(kgs=k, objekt=o["name"], anzeige=None, osm=[], sicherheit="keine", grundlage=why[1], gruppe=why[0], adresse=o["address"], hoehe_m=None, grundflaeche_m2=None,
                         status="übersprungen", hinweis=o["note"]))
order = {"Turm": 0, "Kirche": 0, "Bahnhof": 1, "Behörde": 2, "Schule": 3, "Industrie": 4, "Zunfthaus": 5, "Villa": 6, "Pavillon": 7, "Wohnhaus": 8}
rows.sort(key=lambda x: (order.get(x["gruppe"], 9), -(x["hoehe_m"] or 0)))
for n, row in enumerate(rows, 1): row["rang"] = n
outside = [dict(kgs=o["kgs"], objekt=o["name"], adresse=o["address"], typ=o["type"]) for o in kgs.values() if not o["in_district"]]
json.dump(dict(stand="2026-12-19", hinweis="Quelle: KGS-Inventar B-Objekte Schaffhausen (Liste des Benutzers). Das Gebiet wird nicht erweitert.", gebiet=[8.63, 47.6912, 8.643, 47.7002],
               objekte=rows, ausserhalb=outside), open(STUDY / "reference/kgs-b-identifikation.json", "w"), ensure_ascii=False, indent=1)
area = json.load(open(STUDY / "area.json")); changed = 0
skip = {"building-osm-way-23792130", "building-osm-way-25783732", "building-osm-way-904853121"}  # station, Turm am Ort, Staatsarchiv keep their names
for row in rows:
    if row["anzeige"] and row["osm"] and row["sicherheit"] in ("hoch", "mittel") and row["status"] != "erledigt":
        for i in row["osm"]:
            if i in skip: continue
            entry = area["building_overrides"].setdefault(i, {})
            if entry.get("name") != row["anzeige"]: entry["name"] = row["anzeige"]; changed += 1
json.dump(area, open(STUDY / "area.json", "w"), indent=2, ensure_ascii=False)
print(len(rows), "rows;", changed, "names written;", len(outside), "outside")
with open(STUDY / "reference/KGS-B-Objekte.md", "w") as md:
    md.write("# KGS-B-Objekte der Stadt Schaffhausen im Spiel\n\nQuelle: Liste des Benutzers (KGS-Inventar, Kategorie B), Koordinaten LV03. Stand 2026-12-19. Daneben die A-Liste: [KGS-A-Objekte.md](KGS-A-Objekte.md). "
             "Das Spielgebiet wird nicht erweitert. Reihenfolge der späteren Bearbeitung: Turm, öffentliche Bauten und Schulen, Industrie, Zunfthaus, Villen, Wohnhäuser (je höchste zuerst).\n\n"
             "Sicherheit: **hoch** = OSM-Adresse oder -Name stimmt; **mittel** = der KGS-Punkt liegt im Grundriss (Nachbarn geprüft), der Name ist gesetzt; **keine** = kein Gebäude benannt.\n\n"
             "## Im Spielgebiet\n\n| Rang | KGS | Objekt | Anzeige im Spiel | Gebäude (OSM) | Sicherheit | Höhe | Gruppe | Status | Grundlage |\n|---|---|---|---|---|---|---|---|---|---|\n")
    for x in rows:
        md.write(f"| {x['rang']} | {x['kgs']} | {x['objekt']} | {x['anzeige'] or '–'} | {', '.join(i.replace('building-osm-', '') for i in x['osm']) or '–'} | {x['sicherheit']} | {x['hoehe_m'] or '–'} | {x['gruppe']} | {x['status']} | {x['grundlage']} |\n")
    md.write("\n## Ausserhalb des Spielgebiets (übersprungen)\n\n| KGS | Objekt | Typ | Adresse |\n|---|---|---|---|\n")
    for o in outside: md.write(f"| {o['kgs']} | {o['objekt']} | {o['typ']} | {o['adresse']} |\n")
