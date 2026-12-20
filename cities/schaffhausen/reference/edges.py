"""Study-local: list the edges of a cut footprint as the town_house recipe names them in footprint mode (e0, e1, ...).
usage: edges.py NAME [min_length]   (engine .venv python, run from the study folder; needs diag/NAME.npz from lidar_cut.py)
For each edge: length, compass bearing of its outward normal, and how open the ground beyond it is (share of lidar points within
1-5 m outside that are lower than 6 m above the ground: a street or square; a party wall to a neighbour shows ~0 %)."""
import sys
from math import atan2, degrees, hypot
import numpy as np
from shapely.geometry import Polygon
sys.path.insert(0, '../Tyaicoon')
from harness.landmark_next import _sides

name = sys.argv[1]; minlen = float(sys.argv[2]) if len(sys.argv) > 2 else 1.5
d = np.load(f'diag/{name}.npz'); pts = d['points']; ring = d['ring']
c = np.array(Polygon(ring).centroid.coords[0])
local = [(x - c[0], -(y - c[1])) for x, y in ring]          # x east, z south
gz = pts[pts[:, 3] == 2][:, 2]
ground = float(np.median(gz[np.abs(gz - np.median(gz)) < 6])) if len(gz) else 0.0
print(f'{name}: {len(local) - 1} vertices, centroid LV95 {c.round(1).tolist()}, ground ~{ground:.1f}')
for i, s in enumerate(_sides(local)):
    if s.length < minlen: continue
    # outward normal in (x east, z south) -> compass bearing: east=sin, north=-z
    bearing = degrees(atan2(s.nx, -s.nz)) % 360
    mx, mz = s.at(0.5)
    px, py = c[0] + mx, c[1] - mz                            # LV95 midpoint
    out = np.array([s.nx, -s.nz])
    rel = pts[:, :2] - np.array([px, py])
    along = rel @ np.array([s.dx, -s.dz]) / s.length
    across = rel @ out
    m = (abs(along) < s.length / 2) & (across > 1.0) & (across < 5.0)
    low = (pts[m][:, 2] - ground < 6).mean() if m.sum() else float('nan')
    print(f'  e{i:<2d} len {s.length:5.1f} m  faces {bearing:5.0f} deg  open {100*low:3.0f} %  ({m.sum()} pts)')
