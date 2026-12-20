"""Study-local: replace OSM height tags/levels that sit well below swissSURFACE3D roof returns.

Uses the same 2 m raster as ./city lidar (diag/surface.npz) and the harness roof_height coverage rule.
Writes building_overrides into ../area.json. Run from the Tyaicoon root with its venv.
"""
import json, sys
from pathlib import Path
import numpy as np
from pyproj import Transformer
from shapely import transform as sh_transform
from shapely import contains_xy
from shapely.geometry import shape

sys.path.insert(0, ".")
from harness.lidar_surface import roof_height

study = Path(__file__).resolve().parents[1]
scene = json.loads(Path("generated/schaffhausen-altstadt/scene.json").read_text())
z = np.load(study / "diag/surface.npz")
xs, ys = z["west_east"], z["north_south"]
above = z["roof_top"] - z["ground"]
t = Transformer.from_crs(4326, 2056, always_xy=True)
area_path = study / "area.json"
area = json.loads(area_path.read_text())
SKIP = set(area.get("_lidar_override_skip", []))  # landmarks reviewed separately
overrides, report = {}, []
roofs = {}
URL = "https://www.swisstopo.admin.ch/en/height-model-swisssurface3d"
for b in scene["buildings"]["features"]:
    p = b["properties"]
    if b["id"] in SKIP:
        continue
    poly = sh_transform(shape(b["geometry"]), lambda c: np.column_stack(t.transform(c[:, 0], c[:, 1])))
    # Roof form from the spread of classified building cells, only where OSM has no roof:shape.
    # A roof that OpenStreetMap itself tags is kept; a roof an earlier run inferred (its source is swisstopo) is inferred again.
    if not p.get("roof_shape") or "openstreetmap.org" not in (p.get("roof_source") or ""):
        w, s_, e, n = poly.bounds
        c0, c1 = np.searchsorted(xs, [w, e]); r0, r1 = np.searchsorted(ys, [s_, n])
        inside = contains_xy(poly, xs[None, c0:c1], ys[r0:r1, None])
        cells = above[r0:r1, c0:c1][inside]
        cells = cells[np.isfinite(cells) & (cells >= 1.0)]
        if cells.size >= max(6, poly.area / 12):
            spread = float(np.percentile(cells, 90) - np.percentile(cells, 25))
            rect = poly.minimum_rotated_rectangle
            sides = sorted(np.hypot(*np.diff(np.asarray(rect.exterior.coords)[:3], axis=0).T))
            if spread >= 2.5:
                form = "gabled" if sides[1] >= 1.3 * sides[0] else "hipped"
            elif spread < 1.0:
                form = "flat"
            else:
                form = None
            if form:
                roofs[b["id"]] = dict(roof_shape=form, url=URL, roof_method=(
                    f"swissSURFACE3D 2024 building cells: {spread:.1f} m between 25th and 90th percentile "
                    + ("(pitched; ridge along the longer side)" if form != "flat" else "(flat)")))
    if "swissSURFACE3D 2024 building cells; replaces" in p["height_method"]:
        # Already replaced on an earlier run: carry the reviewed height forward unchanged.
        overrides[b["id"]] = dict(height_m=p["height_m"], height_status="Derived", height_method=p["height_method"], url=URL)
        report.append((b["id"], p.get("name"), None, p["height_m"]))
        continue
    if p["height_status"] == "Derived":
        continue
    h = roof_height(poly, xs, ys, above)
    if h is None or h - p["height_m"] <= 3:
        continue
    overrides[b["id"]] = dict(
        height_m=h, height_status="Derived",
        height_method=f"90th percentile of 2 m swissSURFACE3D 2024 building cells; replaces {p['height_method'].lower()} ({p['height_m']:.1f} m)",
        url=URL,
    )
    report.append((b["id"], p.get("name"), p["height_m"], h))
for key, roof in roofs.items():
    overrides[key] = dict(overrides.get(key, {}), **roof)
import collections
print("roof forms", collections.Counter(r["roof_shape"] for r in roofs.values()))
names = {k: v["name"] for k, v in area.get("building_overrides", {}).items() if "name" in v}
kept = {k: v for k, v in area.get("building_overrides", {}).items() if "swissSURFACE3D" not in v.get("height_method", "") + v.get("roof_method", "")}
merged = {**kept}
for key, record in overrides.items():
    merged[key] = {**kept.get(key, {}), **record}   # a name set by hand survives a measured height or roof
for key, name in names.items():
    merged[key] = {**merged.get(key, {}), "name": name}
area["building_overrides"] = merged
area_path.write_text(json.dumps(area, indent=2, ensure_ascii=False) + "\n")
print(f"{len(overrides)} overrides written ({len(report)} heights)")
for r in sorted((r for r in report if r[2] is not None), key=lambda r: r[2] - r[3])[:12]:
    print(r)
