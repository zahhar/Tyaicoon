"""Cut the swissSURFACE3D points round one OSM way and draw a height-above-ground map.
usage: lidar_cut.py WAY_ID NAME [margin_m]   (run with the engine's .venv python)"""
import sys, re, glob, json
import numpy as np, laspy
from pyproj import Transformer
from PIL import Image, ImageDraw
from xml.etree import ElementTree as ET

way, name = sys.argv[1], sys.argv[2]
margin = float(sys.argv[3]) if len(sys.argv) > 3 else 14
root = ET.parse('district.osm').getroot()
nodes = {n.get('id'): (float(n.get('lon')), float(n.get('lat'))) for n in root.iter('node')}
w = next(e for e in root.iter('way') if e.get('id') == way)
ll = [nodes[n.get('ref')] for n in w.findall('nd')]
t = Transformer.from_crs(4326, 2056, always_xy=True)
ring = np.array([t.transform(*p) for p in ll])
x0, y0 = ring.min(0) - margin; x1, y1 = ring.max(0) + margin
pts = []
for path in glob.glob('raw/lidar/*.laz'):
    with laspy.CopcReader.open(path) as r:
        h = r.header
        if x1 < h.mins[0] or x0 > h.maxs[0] or y1 < h.mins[1] or y0 > h.maxs[1]: continue
        p = r.query(laspy.copc.Bounds(mins=np.array([x0, y0]), maxs=np.array([x1, y1])))
        pts.append(np.c_[p.x, p.y, p.z, np.asarray(p.classification)])
pts = np.vstack(pts)
cx, cy = ring[:-1].mean(0)
ground = pts[pts[:, 3] == 2]
res = 0.5
nx, ny = int((x1 - x0) / res) + 1, int((y1 - y0) / res) + 1
G = np.full((ny, nx), np.nan); A = np.full((ny, nx), np.nan)
def cell(p): return ((p[:, 1] - y0) / res).astype(int), ((p[:, 0] - x0) / res).astype(int)
cls = pts[:, 3]
gz = pts[cls == 2]
base = np.median(gz[:, 2]) if len(gz) else pts[:, 2].min()
# ground per cell: lowest ground point; fall back to the footprint-side median
r_, c_ = cell(gz); 
for rr, cc, z in zip(r_, c_, gz[:, 2]):
    if np.isnan(G[rr, cc]) or z < G[rr, cc]: G[rr, cc] = z
up = pts[(cls != 2) & (cls != 0) & (cls != 1) | (cls == 6) | (cls == 1)]
r_, c_ = cell(up)
for rr, cc, z in zip(r_, c_, up[:, 2]):
    if np.isnan(A[rr, cc]) or z > A[rr, cc]: A[rr, cc] = z
# ground reference: median of ground points just outside the ring
d = np.hypot(gz[:, 0] - cx, gz[:, 1] - cy)
ref = np.median(gz[d > np.hypot(*(ring.max(0) - ring.min(0))) / 2, 2]) if len(gz) else base
H = A - ref
np.savez(f'diag/{name}.npz', points=pts, ring=ring, centre=[cx, cy], ref=ref, H=H, x0=x0, y0=y0, res=res)
print(name, 'points', len(pts), 'classes', dict(zip(*np.unique(cls, return_counts=True))), 'ground ref', round(ref, 2))
print('centre LV95', round(cx, 1), round(cy, 1), ' footprint bbox', np.round(ring.max(0) - ring.min(0), 1))
inside = lambda X, Y: __import__('matplotlib') if False else None
mask = np.zeros((ny, nx), bool)
im = Image.new('L', (nx, ny), 0); ImageDraw.Draw(im).polygon([((x - x0) / res, (y - y0) / res) for x, y in ring], fill=1)
mask = np.array(im, bool)
Hin = H[mask]; Hin = Hin[~np.isnan(Hin)]
if len(Hin): print('inside footprint height above ref: max %.1f p95 %.1f median %.1f min %.1f' % (Hin.max(), np.percentile(Hin, 95), np.median(Hin), Hin.min()))
# picture, north up
S = 6
Hn = np.nan_to_num(H, nan=-5)
v = np.clip((Hn + 5) / (max(40, np.nanmax(H)) + 5), 0, 1)
img = Image.fromarray((v * 255).astype(np.uint8)[::-1]).convert('RGB').resize((nx * S // 2, ny * S // 2), Image.NEAREST)
dr = ImageDraw.Draw(img)
dr.line([((x - x0) / res * S / 2, (ny - (y - y0) / res) * S / 2) for x, y in ring], fill=(255, 40, 40), width=2)
img.save(f'diag/{name}.png')
