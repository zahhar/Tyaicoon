"""Study-local: apply the user's second photo round (Rosenberg, Kaufleutstube, Stadtbibliothek, Staatsarchiv, Münster porch, Stadttheater)."""
import json
a = json.load(open('architecture.json'))
by = lambda t: next(e for e in a if e['target'] == t)
SRC = [{"name": "swissSURFACE3D, Bundesamt für Landestopografie swisstopo", "url": "https://www.swisstopo.admin.ch/de/hoehenmodell-swisssurface3d",
        "license": "swisstopo OGD, Quellenangabe ©swisstopo", "date": "2024-01-01", "status": "Derived"}]
def user(f, what): return {"name": f"Foto des Benutzers {f}: {what}", "url": "", "license": "vom Benutzer bereitgestellt, nur Vorlage", "date": "2026-12-20", "status": "Observed"}
BAR = "#f2f0ea"
def W(face, sill, h, w, axes=None, bay=None, frame="#a9a79c", glass="#566772", **k):
    d = {"face": face, "sill_m": sill, "height_m": h, "width_m": w, "frame": {"color": frame, "width_m": k.pop("fw", 0.2)}, "glass": glass, "bars": {"color": BAR, "rows": 3, "width_m": 0.04}}
    if axes is not None: d["axes_m"] = axes
    if bay is not None: d["bay_m"] = bay
    d.update(k); return d

# --- Haus zum Rosenberg (Herrenacker 3), photo refs/rosenberg.png
F = "#d4cdba"
e = by('building-osm-way-525406694'); p = e['params']
p.update({"wall": "#e9e6df", "trim": F})
p['cornice'] = {"height_m": 0.8, "projection_m": 0.8, "color": "#cdc7b8", "faces": ["e3"]}
p.pop('oriel', None)
p['windows'] = [W("e3", 1.0, 2.5, 1.5, axes=[1.9, 5.3, 8.7], frame=F, fw=0.3, glass="#6a5a3a", bars={"color": "#a7822f", "rows": 4, "width_m": 0.06}),
                W("e3", 5.0, 2.3, 1.4, axes=[1.9, 5.3, 8.7, 12.1], frame=F, fw=0.3, glass="#566772", bars={"color": "#a7822f", "rows": 4, "width_m": 0.06}),
                W("e3", 8.6, 2.1, 1.3, axes=[1.9, 5.3, 8.7, 12.1], frame=F, fw=0.3, glass="#566772", bars={"color": "#a7822f", "rows": 4, "width_m": 0.06}),
                W("e3", 11.9, 1.3, 0.9, axes=[3.6, 7.0, 10.4], frame=F, fw=0.2),
                W(["e0", "e1", "e4", "e5", "e7"], 1.1, 1.9, 1.2, bay=3.2, frame=F), W(["e0", "e1", "e4", "e5", "e7"], 5.0, 1.9, 1.2, bay=3.2, frame=F), W(["e0", "e1", "e4", "e5", "e7"], 8.6, 1.9, 1.2, bay=3.2, frame=F)]
p['door'] = {"face": "e3", "s_m": 12.2, "width_m": 1.6, "height_m": 2.9, "arch": False, "surround": F, "color": "#8a4f2b", "cartouche": {"height_m": 0.3, "width_m": 2.6, "color": F}}
p['roof'] = {"kind": "hip", "pitch_deg": 36, "max_rise_m": 4.6, "color": "#6f5546", "top_color": "#6f5546"}
e['evidence'] = ("Abgeleitet nach dem Foto des Benutzers refs/rosenberg.png (Herrenacker 3, «zum Rosenberg»): hell verputzte Fassade mit vier Achsen (drei Fenster und das Portal rechts im Erdgeschoss), "
                 "profilierten Steineinfassungen, braunen Sprossenfenstern in drei Reihen und kleinen Dachfenstern unter dem Gesims. Grundriss aus OpenStreetMap (175 m²), die Front (14.1 m) liegt nach Osten; "
                 "Traufe etwa 14.4 m, First etwa 19 m (swissSURFACE3D 2024). Der Schriftzug und das Namensschild sind nicht gezeichnet.")
e['sources'] = SRC + [user('refs/rosenberg.png', 'Herrenacker 3')] + [s for s in e['sources'] if 'openstreetmap' in s['url']]

# --- Kaufleutstube, photo refs/kaufleutstube.jpeg (grey-lilac corner house)
L = "#b2b4c6"
e = by('building-osm-way-758220755'); p = e['params']
p['wall'] = "#f2f1f2"; p['trim'] = L
p['rustication'] = {"faces": ["e12"], "height_m": 4.4, "colors": ["#b4b6c8", "#aaadc0", "#bbbdce"], "course_m": 0.6, "block_m": 3.0, "seed": 6}
p['corners'] = {"kind": "quoins", "width_m": 1.0, "step_m": 0.7, "color": "#b4b6c8", "faces": ["e12"]}
p['cornice'] = {"height_m": 0.8, "projection_m": 0.9, "color": "#c6c8d4", "faces": ["e12"]}
gl = "#4e3326"
p['windows'] = [W("e12", 5.2, 2.5, 1.4, bay=3.0, frame=L, glass=gl, bars={"color": "#6a4a38", "rows": 4, "width_m": 0.05}, fw=0.3),
                W("e12", 8.9, 2.5, 1.4, bay=3.0, frame=L, glass=gl, bars={"color": "#6a4a38", "rows": 4, "width_m": 0.05}, fw=0.3),
                W("e12", 12.6, 1.8, 1.2, bay=3.0, frame=L, glass=gl, bars={"color": "#6a4a38", "rows": 4, "width_m": 0.05}, fw=0.3),
                W("e12", 1.3, 2.4, 1.2, bay=3.0, frame="#c0c2d0", glass="#6b5a46")] + [w for w in p['windows'] if isinstance(w['face'], list)]
e['evidence'] += " Nach dem Foto des Benutzers refs/kaufleutstube.jpeg: hellviolettgrau gequaderter Sockel und Eckquader, weisse Obergeschosse mit grauvioletten Einfassungen, braune Sprossenfenster und vergoldete Brüstungsgitter; das Eckhaus steht an der Gasse, seine Lage im OSM-Block bleibt unsicher."
e['sources'].append(user('refs/kaufleutstube.jpeg', 'Kaufleutstube, Eckhaus'))

# --- Stadtbibliothek, photo refs/stadtbibliothek.jpg (confirmed: salmon-red building under the Münster tower)
R = "#dc6b5b"; S = "#cbbf9b"
e = by('building-osm-way-159297832'); p = e['params']
p['wall'] = R; p['trim'] = S
def sw(sill, h): return {"face": ["v+", "v-"], "sill_m": sill, "height_m": h, "width_m": 2.5, "bay_m": 4.4, "lights": 3, "mullion_m": 0.1, "frame": {"color": S, "width_m": 0.2}, "glass": "#2b3a45", "bars": {"color": "#ece9e0", "rows": 3, "width_m": 0.04}}
p['windows'] = [sw(1.5, 1.8), sw(5.0, 1.8)] + [x for x in p['windows'] if x['face'] == ["u+", "u-"]]
p['corners'] = {"kind": "quoins", "width_m": 0.6, "step_m": 0.55, "color": "#e6dfcc", "faces": ["u+", "u-"]}
p['roof'].update({"color": "#5b4a3a", "alt": "#655343", "rise_m": 5.2, "overhang_m": 0.9})
p['door'] = {"face": "v+", "s_m": 20.5, "width_m": 1.5, "height_m": 3.3, "arch": True, "surround": "#d8d2bc", "color": "#6a3f2a", "cartouche": {"height_m": 1.9, "width_m": 2.2, "color": "#d8d2bc"}}
e['evidence'] = ("Abgeleitet. Bestätigt durch das Foto des Benutzers refs/stadtbibliothek.jpg: lachsroter Verputz, dunkelbraunes Ziegeldach mit kleinen Gauben (nicht gezeichnet), steingerahmte dreiteilige Fenster in zwei Reihen, "
                 "Portal mit Vasen in der Mitte; dahinter der Münsterturm. Grundriss aus OpenStreetMap (502 m²), Traufe etwa 10.6 m, First etwa 15 m (swissSURFACE3D 2024). Fensterzahl und Portallage sind nach dem Foto geschätzt.")
e['sources'].append(user('refs/stadtbibliothek.jpg', 'Stadtbibliothek, Münsterturm dahinter'))

# --- Staatsarchiv, photo refs/Staatsarchiv.jpg
e = by('building-osm-way-904853121'); p = e['params']
G = "#bcb8a2"
p['wall'] = "#f6f4f0"; p['trim'] = G
p['corners'] = {"kind": "quoins", "width_m": 1.2, "step_m": 0.7, "color": "#c9c4ad", "faces": ["e0", "e2", "e3", "e4", "e5"]}
fl = ["e0", "e2", "e3", "e4", "e5"]
def sa(sill, h): return {"face": fl, "sill_m": sill, "height_m": h, "width_m": 2.6, "bay_m": 4.0, "lights": 3, "mullion_m": 0.14, "frame": {"color": G, "width_m": 0.24}, "glass": "#7a3b35", "bars": {"color": "#f6f4f0", "rows": 3, "width_m": 0.04}, "ledge": "#b7b29c"}
p['windows'] = [sa(1.0, 1.7), sa(5.0, 2.0), sa(8.6, 2.0), sa(12.0, 1.7)]
p['oriel'] = {"face": "e3", "s_m": 6.1, "width_m": 8.0, "from_y_m": 7.7, "to_y_m": 8.1, "projection_m": 3.0, "taper_m": 0.2, "color": "#4f7a68", "base_color": "#4f7a68", "base_m": 0.0, "roof_rise_m": 0.25, "roof_color": "#5f8f7a"}
p['cornice'] = {"height_m": 1.0, "projection_m": 0.8, "color": "#d6d1bb"}
e['evidence'] = ("Abgeleitet nach dem Foto des Benutzers refs/Staatsarchiv.jpg: weiss verputzter Bau mit dreiteiligen Fenstern in Sandsteineinfassung mit roten Rahmen, breiten Sandstein-Eckquadern, "
                 "Zahnschnitt-Gesims mit Kupferrand und einer Loggia mit Kupferdach auf gedrehten Eisenstützen über Bogenhalle (nur das Kupferdach der Loggia ist angedeutet). Grundriss aus OpenStreetMap (216 m²), "
                 "Traufe etwa 14.4 m (swissSURFACE3D 2024). Welche Seite die Loggia trägt, ist geschätzt.")
e['sources'].append(user('refs/Staatsarchiv.jpg', 'Staatsarchiv, Rathausbogen 4'))

# --- Münster: pale limestone, a west porch of seven arches (refs/allerheiligen4.jpeg), wings of the cloister
e = by('building-osm-way-25463272')
tp = e['params']['parts'][0]['params'] if e['recipe'] == 'composite' else e['params']
S2 = "#d3ccb7"
b = tp['body']; b['color'] = S2; b['roof'].update({"color": "#5a463b", "gable_color": S2}); b['wings'].update({"color": "#d9d1bb"}); b['wings']['roof'].update({"color": "#6a4c3e", "gable_color": "#d9d1bb"})
if e['recipe'] != 'composite':
    e['recipe'] = 'composite'
    e['params'] = {"parts": [{"recipe": "tiered_tower", "params": tp}]}
parts = [x for x in e['params']['parts'] if x['recipe'] != 'town_house']
parts.append({"recipe": "town_house", "params": {
    "bearing_deg": 87, "centre_m": [-35.4, -0.8], "width_u_m": 5.2, "width_v_m": 15.6, "eave_m": 4.7, "wall": "#d3ccb7", "trim": "#a4584a",
    "arcade": {"face": "u-", "count": 7, "pier_m": 0.6, "height_m": 3.7, "color": "#a4584a", "arch_color": "#b0675a", "opening": "#2a2220", "ring_m": 0.18},
    "roof": {"kind": "hip", "rise_m": 2.7, "overhang_m": 0.5, "color": "#4f4540", "alt": "#585049"}}})
e['params']['parts'] = parts
e['evidence'] += " Nach den Fotos des Benutzers refs/allerheiligen1..4, munsterkirche1..3: helle Kalksteinmauern, dunkelbraune Ziegeldächer und eine Vorhalle mit sieben Rundbögen auf rotbraunen Sandsteinpfeilern an der Westfront (refs/allerheiligen4.jpeg)."
e['sources'].append(user('refs/allerheiligen4.jpeg, allerheiligen1..2', 'Münster und Kloster Allerheiligen'))

# --- Stadttheater Schaffhausen (Herrenacker 22), photos refs/stadttheater1..3
T = "#d3cebe"
a = [x for x in a if x['target'] != 'building-osm-way-159312643']
a.append({"target": "building-osm-way-159312643", "recipe": "town_house", "name": "Stadttheater Schaffhausen",
  "params": {"footprint": True, "eave_m": 14.2, "wall": "#e8e5dc", "trim": T,
    "plinth": {"height_m": 0.5, "color": "#bdb8a8"},
    "cornice": {"height_m": 1.0, "projection_m": 1.7, "color": "#d6d1c0", "under": "#7a5a44", "faces": ["e1", "e3", "e4", "e5"]},
    "oriel": {"face": "e1", "s_m": 9.3, "width_m": 17.6, "from_y_m": 4.1, "to_y_m": 4.45, "projection_m": 2.5, "taper_m": 0.3, "color": "#7b7468", "base_color": "#7b7468", "base_m": 0.0, "roof_rise_m": 0.05, "roof_color": "#6f6a60"},
    "windows": [W("e1", 0.3, 3.4, 1.9, axes=[3.1, 6.2, 9.3, 12.4, 15.5], frame=T, fw=0.15, glass="#3b4a53", bars={"color": "#d9d6c8", "rows": 5, "width_m": 0.06}),
                W("e1", 5.0, 3.3, 1.9, axes=[3.1, 6.2, 9.3, 12.4, 15.5], frame=T, fw=0.25, glass="#3b4a53", bars={"color": "#d9d6c8", "rows": 5, "width_m": 0.06}),
                W("e1", 9.3, 3.3, 1.9, axes=[3.1, 6.2, 9.3, 12.4, 15.5], frame=T, fw=0.25, glass="#3b4a53", bars={"color": "#d9d6c8", "rows": 5, "width_m": 0.06}),
                W(["e6", "e9", "e11", "e12", "e13", "e16", "e19"], 4.0, 2.0, 1.2, bay=3.6, frame=T), W(["e6", "e9", "e11", "e12", "e13", "e16", "e19"], 8.5, 2.0, 1.2, bay=3.6, frame=T)],
    "roof": {"kind": "hip", "pitch_deg": 18, "max_rise_m": 4.6, "color": "#4a4640", "top_color": "#4a4640"}},
  "evidence": ("Abgeleitet nach den Fotos des Benutzers refs/stadttheater1..3: hell verputzter Bau der 1950er Jahre mit fünf Achsen hoher Sprossenfenster in zwei Reihen und steinernen Pfeilern, Vordach über den fünf Glastüren, "
               "weit vorkragendem Gesims mit Konsolen und niedrigem dunklem Zeltdach; seitlich geschlossene helle Wandflächen. Grundriss aus OpenStreetMap (959 m², 20 Ecken), die Front (18.6 m) liegt nach Westen zum Herrenacker. "
               "Traufe etwa 14 m, First etwa 19 m (swissSURFACE3D 2024). Schriftzug, Plakate und Blumenkästen sind nicht gezeichnet."),
  "sources": SRC + [user('refs/stadttheater1..3', 'Stadttheater, Herrenacker 22'), {"name": "OpenStreetMap contributors", "url": "https://www.openstreetmap.org/way/159312643", "license": "ODbL 1.0", "date": "2026-12-16", "status": "Observed"}]})
json.dump(a, open('architecture.json', 'w'), ensure_ascii=False, indent=1)

ar = json.load(open('area.json'))
o = ar['building_overrides']
rec = o.setdefault('building-osm-way-159312643', {})
rec['wikipedia'] = {"title": "Stadttheater Schaffhausen", "url": "https://de.wikipedia.org/wiki/Stadttheater_Schaffhausen"}
json.dump(ar, open('area.json', 'w'), indent=2, ensure_ascii=False)
print('ok', rec)
