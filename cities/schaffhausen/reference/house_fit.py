"""Study-local: fit a box to a cut building (diag/NAME.npz from lidar_cut.py) and report what a town_house entry needs.
usage: house_fit.py NAME   (engine .venv python). Prints, for the minimum rotated rectangle of the footprint:
bearing of its long side, centroid-based box extents in (u, v), which sides face open ground (low points beyond the wall),
roof heights above the ground at the walls (eave, ridge), and a roof profile across the short axis."""
import sys
import numpy as np
from math import atan2, cos, degrees, hypot, radians, sin
from shapely.geometry import Polygon, Point

name = sys.argv[1]
d = np.load(f'diag/{name}.npz'); pts = d['points']; ring = d['ring']
poly = Polygon(ring); c = np.array(poly.centroid.coords[0])
rect = list(poly.minimum_rotated_rectangle.exterior.coords)[:4]
edges = [(np.array(rect[(i + 1) % 4]) - np.array(rect[i])) for i in range(4)]
lens = [np.hypot(*e) for e in edges]
long = edges[int(np.argmax(lens))]
bearing = (degrees(atan2(long[0], long[1])) % 180)  # compass bearing of the long side (0..180)
print(f'{name}: footprint area {poly.area:.0f} m2, rect {min(lens):.1f} x {max(lens):.1f} m, long side bearing {bearing:.0f} deg')
gz = pts[pts[:, 3] == 2]
roof = pts[(pts[:, 3] == 6) | (pts[:, 3] == 1)]
roof = roof[[poly.buffer(0.5).contains(Point(p[0], p[1])) for p in roof]]
ring_b = poly.buffer(3).difference(poly)
g_near = np.array([p[2] for p in gz if ring_b.contains(Point(p[0], p[1]))])
ground = np.median(g_near) if len(g_near) else float(np.median(gz[:, 2]))
print(f'ground beside the walls: median {ground:.1f} (min {g_near.min():.1f} max {g_near.max():.1f})' if len(g_near) else 'no ground beside')
rz = roof[:, 2] - ground
print(f'roof points above that ground: p5 {np.percentile(rz,5):.1f} p25 {np.percentile(rz,25):.1f} p50 {np.percentile(rz,50):.1f} p90 {np.percentile(rz,90):.1f} max {rz.max():.1f}')
for b in (bearing, bearing + 90):
    br = radians(b); u = np.array([sin(br), cos(br)]); v = np.array([-cos(br), sin(br)])
    uv = (ring - c) @ np.c_[u, v]
    print(f'  bearing {b % 360:.0f}: u {uv[:,0].min():.1f}..{uv[:,0].max():.1f}  v {uv[:,1].min():.1f}..{uv[:,1].max():.1f}')
    # open-ground test: share of ground-class points within 4 m beyond each side vs non-ground
    for side, (axis, sign) in {'u+': (u, 1), 'u-': (u, -1), 'v+': (v, 1), 'v-': (v, -1)}.items():
        ext = ((ring - c) @ axis * sign).max()
        rel = (pts[:, :2] - c) @ axis * sign
        other = (pts[:, :2] - c) @ (v if axis is u else u)
        lim = (ring - c) @ (v if axis is u else u)
        m = (rel > ext + 0.5) & (rel < ext + 5) & (other > lim.min()) & (other < lim.max())
        hi = pts[m][:, 3] != 2
        high = (pts[m][:, 2] - ground > 5).mean() if m.any() else 0
        print(f'     {side}: wall at {ext:+.1f}; {m.sum()} pts within 5 m beyond, {100*high:.0f}% higher than 5 m (a neighbour if high)')
br = radians(bearing); u = np.array([sin(br), cos(br)]); v = np.array([-cos(br), sin(br)])
rel = (roof[:, :2] - c); ru, rv = rel @ u, rel @ v
print('roof height (p90) in a grid, rows = u (from +), cols = v:')
vs = np.arange(np.floor((ring - c) @ v).min() if False else ((ring - c) @ v).min(), ((ring - c) @ v).max() + 0.1, max(1.0, (((ring - c) @ v).max() - ((ring - c) @ v).min()) / 12))
us = np.arange(((ring - c) @ u).max(), ((ring - c) @ u).min() - 0.1, -max(1.5, (((ring - c) @ u).max() - ((ring - c) @ u).min()) / 12))
print('       ' + ' '.join(f'{x:5.1f}' for x in vs))
for a in us:
    row = []
    for b in vs:
        m = (abs(ru - a) < 0.9) & (abs(rv - b) < 0.9)
        row.append(f'{np.percentile(rz[m],90):5.1f}' if m.sum() > 2 else '    .')
    print(f'{a:5.1f}  ' + ' '.join(row))
