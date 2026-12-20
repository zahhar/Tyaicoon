"""Study-local: write the Munot area (fortress, vineyard rows, town wall) and the covered walkway into architecture.json.
Run with the engine .venv python from the study folder: ../Tyaicoon/.venv/bin/python reference/munot_build.py"""
import json
import xml.etree.ElementTree as ET
from math import hypot
from pyproj import Transformer

arch = json.load(open('architecture.json'))
to_ll = Transformer.from_crs(2056, 4326, always_xy=True)
O = (2690150.0, 1283560.0)            # reference point of the relative coordinates used while measuring
def ll(x, y): return list(to_ll.transform(O[0] + x, O[1] + y))

root = ET.parse('district.osm').getroot()
nodes = {n.get('id'): (float(n.get('lon')), float(n.get('lat'))) for n in root.iter('node')}
vine = next(w for w in root.iter('way') if w.get('id') == '4812832')
vine_pts = [nodes[n.get('ref')] for n in vine.findall('nd')][:-1]

SRC = [{"name": "swissSURFACE3D, Bundesamt für Landestopografie swisstopo", "url": "https://www.swisstopo.admin.ch/de/hoehenmodell-swisssurface3d",
        "license": "swisstopo OGD, Quellenangabe ©swisstopo", "date": "2024-01-01", "status": "Derived"},
       {"name": "SWISSIMAGE, Bundesamt für Landestopografie swisstopo", "url": "https://www.swisstopo.admin.ch/de/orthofoto-swissimage-10",
        "license": "swisstopo OGD, Quellenangabe ©swisstopo", "date": "2026-12-16", "status": "Observed"},
       {"name": "Fotos des Benutzers: refs/munot1.webp, munot2.jpg, munot3.jpg, munot5.jpeg, munot6.jpg, munot-turm.jpg, munot-romerturm.jpg", "url": "",
        "license": "vom Benutzer bereitgestellt (Quellen: Burgenwelt u. a.), nur Vorlage", "date": "2026-12-20", "status": "Observed"},
       {"name": "OpenStreetMap contributors", "url": "https://www.openstreetmap.org/way/4812268", "license": "ODbL 1.0", "date": "2026-12-16", "status": "Observed"}]

STONE = ["#d9d0b9", "#cdc4ab", "#e1d9c4", "#c6bda3", "#d3cab2"]
DRUM = ["#e3ded0", "#d7d1bf", "#ebe6d8", "#cfc9b6"]

munot = {
  "round_sides": 40,
  "body": {"height_m": 20.5, "color": "#e0dacb", "roof": {"kind": "flat", "color": "#c9c6bd"}},
  "towers": [
    {"tiers": [{"plan": "round", "width_m": 56.4, "height_m": 20.5, "color": "#d6d0bf", "courses": {"colors": DRUM, "seed": 5, "min_m": 0.45, "max_m": 0.9},
                "openings": {"count": 22, "width_m": 0.55, "height_m": 1.0, "sill_m": 13.0, "color": "#2a2623"}}],
     "cap": {"kind": "flat", "height_m": 0, "color": "#d6d0bf"}},
    {"tiers": [{"plan": "round", "width_m": 54, "inner_width_m": 38, "height_m": 4.6, "color": "#86705f"}], "base_m": 20.5,
     "cap": {"kind": "flat", "height_m": 0, "color": "#86705f"}},
    {"at": "tower",
     "tiers": [
       {"plan": "round", "width_m": 10.5, "top_width_m": 10.0, "height_m": 29.0, "color": "#cfc6ad",
        "courses": {"colors": STONE, "seed": 11, "min_m": 0.4, "max_m": 0.85},
        "openings": {"count": 3, "width_m": 0.5, "height_m": 0.7, "sill_m": 16.0, "color": "#2a2623"},
        "cornice": {"height_m": 0.9, "overhang_m": 0.8, "color": "#d3caae"}},
       {"plan": "octagon", "width_m": 11.2, "height_m": 4.4, "color": "#f0ebdf",
        "timber": {"color": "#8d3a2e", "radius_m": 0.13},
        "openings": {"count": 4, "width_m": 1.5, "height_m": 1.3, "sill_m": 1.6, "color": "#3d4a52"}}],
     "cap": {"kind": "cone", "sides": 8, "width_m": 13.6, "height_m": 7.6, "color": "#6f5546"}},
    {"at": "tower", "base_m": 40.2,
     "tiers": [{"plan": "octagon", "width_m": 1.7, "height_m": 2.0, "color": "#6a3f2e",
                "openings": {"count": 4, "width_m": 0.5, "height_m": 0.9, "sill_m": 0.5, "color": "#1f1a17"}}],
     "cap": {"kind": "cone", "sides": 8, "width_m": 2.4, "height_m": 3.0, "color": "#5f8f7a"},
     "finial": {"height_m": 1.9, "color": "#3a3a3a", "orb_m": 0.45}},
  ],
}
anchors = {"tower": [8.63982, 47.69669]}
for i, p in enumerate(vine_pts): anchors[f"v{i}"] = list(p)
wall = [(1, 33), (-20, 32), (-50, 32.5), (-90, 34)]
for i, (x, y) in enumerate(wall): anchors[f"w{i}"] = ll(x, y)

old = next(e for e in arch if e['target'] == 'building-osm-way-4812268')
arch = [e for e in arch if e['target'] not in ('building-osm-way-4812268', 'building-osm-way-100100841')]
arch.append({
  "target": "building-osm-way-4812268", "recipe": "composite", "name": "Munot", "anchors": anchors,
  "params": {"parts": [
    {"recipe": "tiered_tower", "params": munot},
    {"recipe": "vine_rows", "params": {"ring": [f"v{i}" for i in range(len(vine_pts))], "row_spacing_m": 2.3, "height_m": 1.7, "width_m": 0.95,
                                       "step_m": 3.2, "margin_m": 1.5, "colors": ["#5f9a3c", "#6aa645", "#548c35"]}},
    {"recipe": "curtain_wall", "params": {"line": [f"w{i}" for i in range(len(wall))], "height_m": 1.4, "top": "inner", "thickness_m": 1.5, "sink_m": 1.0,
                                           "stone": ["#d9d2bd", "#cdc5ae"], "cap": "#8b8574", "course_m": 0.7,
                                           "merlon": {"every_m": 2.4, "width_m": 1.3, "height_m": 1.0, "depth_m": 1.0}}}]},
  "evidence": ("Abgeleitet. Fotos des Benutzers (refs/munot1.webp, munot2.jpg, munot3.jpg, munot5.jpeg, munot6.jpg, munot-turm.jpg): runde Bastion von 56 m Durchmesser aus hellem "
               "Kalkstein mit Ziegelring auf dem Rand, runder Treppenturm an der Südseite mit Bruchsteinmauerwerk, darüber ein weiss-rot verputztes Fachwerkgeschoss, achteckiges "
               "Ziegeldach und ein Dachreiter mit grüner Kupferhaube. Höhen aus swissSURFACE3D 2024: Plattform 20.5 m (Median), Ziegelrand 25.1 m, Turmspitze 47.6 m über dem "
               "Graben (422.4 m). Der Rebberg (OSM-Fläche landuse=vineyard) liegt südlich und trägt Rebzeilen von etwa 2.3 m Abstand, die dem Gefälle folgen; die Stadtmauer "
               "(Zinnenmauer, nach dem Foto munot6.jpg und dem Orthofoto) läuft vom Munot nach Westen am oberen Rand des Rebbergs. Rebzeilen, Zinnenzahl und Mauerhöhe sind "
               "geschätzt; der Dachaufbau mit Lukarne und die kleinen Ecktürme am Rand sind nicht gezeichnet."),
  "sources": SRC})

# covered walkway: from the Munot wall (30.4, 25.2) down to the Römerturm (about 58 m)
a, b = (30.4, 25.2), (70.6, -16.6)
arch.append({
  "target": "building-osm-way-100100841", "recipe": "arcaded_walkway", "name": "Wehrgang zum Römerturm",
  "anchors": {"a": ll(*a), "b": ll(*b)},
  "params": {"line": ["a", "b"], "eave_m": [[0, 9.6], [10, 8.2], [58, 8.0]], "wall_width_m": 1.6, "bay_m": 5.6, "pier_m": 1.5, "gallery_m": 1.9,
             "roof": {"rise_m": 2.4, "half_width_m": 2.5, "color": "#7a5a4a", "alt": "#86665a", "course_m": 0.5},
             "wall": "#e8e4d6", "arch_color": "#dcd7c6", "timber": "#4a382c", "opening": "#241d19"},
  "evidence": ("Abgeleitet. Der gedeckte Wehrgang vom Munot zum Römerturm (Fotos refs/munot1.webp, munot2.jpg, munot5.jpeg, munot-romerturm.jpg): weiss verputzte Bogenhalle auf "
               "Pfeilern mit dunkler Holzgalerie und einem Ziegeldach, das mit dem Hang fällt. Die Achse (58 m) und die Höhen stammen aus swissSURFACE3D 2024 (Dachfirst etwa 10.5 m "
               "über dem Gelände); der OSM-Umriss («Gebäude» von 108 m) wird ersetzt, der untere Teil ohne Dach entfällt. Bogenweite und Anzahl sind nach den Fotos geschätzt."),
  "sources": SRC})
json.dump(arch, open('architecture.json', 'w'), ensure_ascii=False, indent=1)
print('ok', len(vine_pts), 'vineyard points')
