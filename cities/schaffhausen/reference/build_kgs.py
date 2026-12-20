"""Study-local: the KGS A-list of Schaffhausen (pasted by the user, 2026-12-19) as data, with WGS84 and the district test.
Run with the Tyaicoon venv:  ../../Tyaicoon/.venv/bin/python build_kgs.py   -> kgs-a-objekte.json"""
import json
from pyproj import Transformer

# (KGS-Nr, Objekt, Kat., Typ, Standort, E_LV03, N_LV03, Wikidata, Bemerkung)
ROWS = [
 (4369,"Altes Zeughaus (Regierungsgebäude)","A","G","Beckenstube 7",689774,283417,"Q1460172",""),
 (4372,"Doppelhaus Wasserquelle und Zieglerburg","A","G","Vordergasse 26, 28",689966,283534,"Q29524815",""),
 (4373,"Ehemalige Benediktinerabtei Allerheiligen","A","G","Münsterplatz",689900,283400,"Q323537","Umfasst Kloster, Klosterkirche, Erhard- und Michaeliskapelle, Infirmerie und Noviziat, Beginenhaus, Vorgängerbauten I-III."),
 (4374,"Fronwagturm mit astronomischer Uhr","A","G","Fronwagplatz 4",689682,283543,"Q29524838",""),
 (4375,"Zunfthaus Herrenstube","A","G","Fronwagplatz 3",689690,283539,"Q29524956",""),
 (4376,"Grosses Haus","A","G","Fronwagplatz 24",689709,283643,"Q29524866",""),
 (4377,"Haus zum Goldenen Ochsen","A","G","Vorstadt 17",689722,283732,"Q29524874",""),
 (4378,"Haus zum Korallenbaum (mit Haus zur Münz)","A","G","Herrenacker 2",689740,283430,"Q29524886",""),
 (4379,"Haus zum Luchs","A","G","Herrenacker 9",689654,283415,"Q29524896",""),
 (4380,"Haus zum Ritter","A","G","Vordergasse 65",689797,283526,"Q1375438",""),
 (4381,"Haus zum Steinbock","A","G","Oberstadt 16",689622,283578,"Q29524909",""),
 (4382,"Grüthalde, neolithische Landsiedlung","A","F","Herblingen",692910,287850,"Q29524934",""),
 (4383,"Korn- und Kaufhaus","A","G","Herrenacker 15",689621,283450,"Q29524925",""),
 (4385,"Kirche St. Johann","A","G","Vordergasse 42",689890,283560,"Q27682306",""),
 (4387,"Rathaus und Archiv mit Schatzgewölbe","A","G","Vordergasse 73",689752,283513,"Q2132483",""),
 (4388,"Schweizersbild, paläolithische Wohnhöhle","A","F","Herblingen, Schweizersbild",690130,286610,"Q2256725",""),
 (4389,"Sonnenburggut (Haupthaus, Pächterhaus, Wirtschaftsgebäude)","A","G","Sonnenburggutstrasse 53",688628,283904,"Q1475540",""),
 (4392,"Stadthaus (Haus zur Freudenquelle)","A","G","Krummgasse 2",689765,283616,"Q2327286",""),
 (4393,"Zunfthaus zur Gerberstube","A","G","Bachstrasse 8",690067,283514,"Q29524988",""),
 (4394,"Zunfthaus Schmiedstube","A","G","Vordergasse 61",689821,283525,"Q29524969",""),
 (4395,"Bachschulhaus","A","G","Bachstrasse 62",689918,283851,"Q29524805",""),
 (4404,"Haberhaus","A","G","Neustadt 51",689588,283430,"Q1566766",""),
 (4407,"Haus zum Freudenfels","A","G","Safrangasse 8",689825,283659,"Q29787518",""),
 (4425,"Katholische Kirche St. Maria","A","G","Promenadenstrasse 27.1",689296,283438,"Q2223011",""),
 (4433,"Zunfthaus zum Rüden","A","G","Oberstadt 20",689597,283581,"Q29524977",""),
 (4434,"Kaufleutstube","A","G","Vordergasse 58",689815,283544,"Q1259928",""),
 (8503,"Museum zu Allerheiligen","A","S","Klosterstrasse 16",689681,283390,"Q1954786",""),
 (8800,"Konzernarchiv der Georg Fischer AG","A","S","Amsler-Laffon-Strasse 9",690446,284894,"Q27488766",""),
 (8817,"Staatsarchiv Schaffhausen","A","S","Rathausbogen 4",689750,283480,"Q14848078",""),
 (8878,"Stadtarchiv Schaffhausen","A","S","Fronwagplatz 24",689715,283641,"Q18028114",""),
 (9040,"Giesserei +GF+, Werk I","A","G","Mühlentalstrasse 78",689410,284378,"Q29524850",""),
 (9286,"Ehemalige Kammgarnspinnerei (Produktions- und Verwaltungsgebäude)","A","G","Baumgartenstrasse 19, 23",689898,283345,"Q29524829",""),
 (9344,"Stadtbibliothek","A","S","Münsterplatz 1",689962,283440,"Q2326916",""),
 (9661,"Schaffhausen, mittelalterlich-neuzeitliche Stadt","A","F","",689800,283550,"Q29524796",""),
 (10160,"Stadtbefestigung","A","G","",690162,283615,"Q18004954","Umfasst Stadtmauer, Schwabentor, Finsterwaldturm, Under Diebsturm, Munot, Römerturm, Obertorturm und Schanze."),
 (10450,"Waldfriedhof (Friedhofanlage und Abdankungshalle)","A","G","Rheinhardstrasse 1",691016,284880,"Q2541524",""),
 (10872,"Kindergarten Munothalde","A","G","Munothaldenweg 1",690066,283650,"Q29787619",""),
 (11703,"Archive und Sammlungen der Kantonsarchäologie Schaffhausen","A","S","Herrenacker 3",689722,283421,"Q29524948",""),
]
t = Transformer.from_crs(21781, 4326, always_xy=True)
BBOX = (8.63, 47.6912, 8.643, 47.7002)
out = []
for kgs, name, cat, typ, loc, e, n, qid, note in ROWS:
    lon, lat = t.transform(e, n)
    inside = BBOX[0] <= lon <= BBOX[2] and BBOX[1] <= lat <= BBOX[3]
    out.append(dict(kgs=kgs, name=name, category=cat, type=typ, address=loc, lv03=[e, n], lon=round(lon, 6), lat=round(lat, 6),
                    wikidata=qid, note=note, in_district=inside))
json.dump(dict(source="KGS-Inventar, A-Objekte der Stadt Schaffhausen (Liste vom Benutzer, 2026-12-19); Koordinaten LV03 (EPSG:21781)",
               bbox=BBOX, objects=out), open("kgs-a-objekte.json", "w"), ensure_ascii=False, indent=1)
print(sum(o["in_district"] for o in out), "of", len(out), "inside the district")
for o in out: print("IN " if o["in_district"] else "out", o["kgs"], o["name"][:50], o["lon"], o["lat"])
