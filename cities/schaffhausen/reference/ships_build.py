"""Study-local: the two Rhine cruise ships (refs/ship1.webp, ship2.jpeg, ship3.webp) as models on points of the river."""
import json, math
a = json.load(open('architecture.json'))
a = [e for e in a if not e['target'].startswith('vessel-')]
SRC = [{"name": "Fotos des Benutzers: refs/ship1.webp (MS Schaffhausen), refs/ship2.jpeg und ship3.webp (MS Konstanz)", "url": "", "license": "vom Benutzer bereitgestellt, nur Vorlage", "date": "2026-12-20", "status": "Observed"},
       {"name": "OpenStreetMap contributors", "url": "https://www.openstreetmap.org/node/274768323", "license": "ODbL 1.0", "date": "2026-12-16", "status": "Observed"}]
# the water plane of the Rhine surface (scene hydrography, osm-relation-1679977): 391.303 m at (8.63854, 47.69382), east -0.000488 per m, north +0.001418 per m
def level(lon, lat):
    dx = (lon - 8.638543583092828) * 111320 * math.cos(math.radians(47.6957)); dz = (lat - 47.69381785) * 111132
    return round(391.303 + dx * -0.000487835636688437 + dz * 0.0014184556360975085, 2)
LINKS = {'vessel-schaffhausen': 'https://www.urh.ch/', 'vessel-konstanz': 'https://www.urh.ch/schiff-hotel'}
ships = [
 ("vessel-schaffhausen", "MS Schaffhausen", 8.6412, 47.69523, 83,
  {"length_m": 46, "beam_m": 7.6, "freeboard_m": 1.15, "draft_m": 1.1,
   "saloon": {"from": -0.38, "to": 0.24, "height_m": 2.4, "width_m": 5.8}, "upper": {"from": -0.38, "to": 0.04, "canopy_height_m": 2.15},
   "wheelhouse": {"from": 0.10, "to": 0.26, "height_m": 2.3, "width_m": 3.8}, "mast": {"height_m": 3.0, "flag": "#2f6fb0"}},
  "Fahrgastschiff der Schweizerischen Schifffahrtsgesellschaft Untersee und Rhein, hier vor dem Güterhof an der Schifflände festgemacht (Bug rheinaufwärts nach Osten). Nach dem Foto refs/ship1.webp: weisser Rumpf mit rotem Zierstreifen am Schanzkleid, ein Salonaufbau mit durchgehendem Fensterband, darüber ein offenes Oberdeck mit weissem Sonnendach im Heck und das Steuerhaus vorn. Länge und Breite (etwa 46 × 7.6 m) sind geschätzt, der Schriftzug «SCHAFFHAUSEN» am Bug ist nicht gezeichnet."),
 ("vessel-konstanz", "Schiff Hotel", 8.64265, 47.69523, 97,
  {"length_m": 22, "beam_m": 4.6, "freeboard_m": 0.95, "draft_m": 0.8,
   "saloon": {"from": -0.30, "to": 0.12, "height_m": 2.0, "width_m": 3.4}, "upper": None,
   "wheelhouse": {"from": -0.02, "to": 0.16, "height_m": 2.0, "width_m": 2.6}, "mast": {"height_m": 2.2, "flag": "#2f6fb0"}},
  "Das kleine Fahrgastschiff «Konstanz» derselben Gesellschaft, als «Schiff Hotel» benannt (Link zu urh.ch/schiff-hotel); im Winter am Ufer festgemacht, an der Landestelle Schifflände am östlichen Ende des Rheinabschnitts der Karte (Bug rheinaufwärts). Nach den Fotos refs/ship2.jpeg und ship3.webp: weisser Rumpf mit rotem Zierstreifen, ein niedriger Salon mit Fenstern und ein weisses Steuerhaus mit rot gerandetem Dach. Länge und Breite (etwa 22 × 4.6 m) sind geschätzt, der Schriftzug «KONSTANZ» ist nicht gezeichnet."),
]
for target, name, lon, lat, heading, params, evidence in ships:
    params = {k: v for k, v in params.items() if v is not None}
    a.append({"target": target, "recipe": "river_vessel", "name": name, "place": {"lon": lon, "lat": lat, "name": name, "link": LINKS[target]},
              "params": {"heading_deg": heading, "level_m": level(lon, lat), "hull": "#f4f2ee", "stripe": "#c8352b", "bottom": "#7a2a24", "deck": "#b8b2a4",
                         "glass": "#27343d", "roof": "#f6f4ef", **params},
              "evidence": "Abgeleitet. " + evidence + f" Der Wasserspiegel ({level(lon, lat)} m) folgt der geneigten Wasserfläche des Rheins in der Szene.",
              "sources": SRC})
json.dump(a, open('architecture.json', 'w'), ensure_ascii=False, indent=1)
print([(t, level(lo, la)) for t, _, lo, la, *_ in ships])
