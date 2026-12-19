// A railway that runs under a road bridge. Where a mapped road deck crosses a track, the ground model holds the deck (the
// lidar ground there is the deck's surface), so a track draped over it would climb onto the road. The track instead keeps
// the level it has where it enters and leaves the deck, never above the ground: under the bridge it lies inside the
// ground model, out of sight, and the train with it, as in a covered cutting. A deck is a mapped `bridge` way; its
// footprint is the way's width plus a margin. Depends on the ways and the ground only, so the tile geometry (geometry.js)
// and the trains (station-trains.js) agree.
const STEP_M = 2, MARGIN_M = 2.5, PROBES_M = [3, 6, 10, 16, 24, 32], HUMP_M = 1.5;

function nearestOnLine(points, x, z) {
  let best = Infinity, along = 0, run = 0;
  for (let i = 1; i < points.length; i++) {
    const [ax, az] = points[i - 1], [bx, bz] = points[i], dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz, length = Math.sqrt(l2);
    const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
    const d = Math.hypot(ax + dx * t - x, az + dz * t - z);
    if (d < best) { best = d; along = run + t * length; }
    run += length;
  }
  return {distance: best, along};
}

export const isRoadBridge = feature => feature.properties?.kind === 'bridge' && feature.geometry?.type === 'LineString' &&
  !feature.properties.tunnel && !feature.properties.roof_access && !feature.properties.indoor;

export function bridgeFootprints(features, project) {
  return features.filter(isRoadBridge).map(f => ({
    points: f.geometry.coordinates.map(project),
    half: (Number.isFinite(f.properties.width) && f.properties.width > 0 ? f.properties.width : 6) / 2 + MARGIN_M,
  })).filter(f => f.points.length >= 2);
}

// [{id, points, length, runs: [{from, to, y0, y1}]}] for the rail ways that pass under a bridge deck over a hump in the ground.
export function railUnderpasses(features, project, elevation, footprints = bridgeFootprints(features, project)) {
  const found = [];
  if (!footprints.length) return found;
  for (const feature of features) {
    const p = feature.properties ?? {};
    if (p.kind !== 'rail' || p.bridge || p.tunnel || feature.geometry?.type !== 'LineString') continue;
    const points = feature.geometry.coordinates.map(project);
    if (points.length < 2) continue;
    const lengths = [0];
    for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
    const total = lengths.at(-1);
    // A point at distance s along the way; past either end, on the straight extension of the end segment (a way is split where
    // the bridge begins, so the level beside the bridge may lie on the next way).
    const at = s => {
      let i = 1;
      while (i < points.length - 1 && lengths[i] < s) i++;
      const f = (s - lengths[i - 1]) / ((lengths[i] - lengths[i - 1]) || 1);
      const g = s < 0 ? s / ((lengths[1] - lengths[0]) || 1) : f > 1 && i === points.length - 1 ? f : Math.max(0, f);
      return [points[i - 1][0] + (points[i][0] - points[i - 1][0]) * g, points[i - 1][1] + (points[i][1] - points[i - 1][1]) * g];
    };
    const under = s => { const [x, z] = at(s); return footprints.some(f => nearestOnLine(f.points, x, z).distance < f.half); };
    const runs = [];
    let start = null;
    for (let s = 0; s <= total + 1e-6; s += STEP_M) {
      const inside = under(Math.min(s, total));
      if (inside && start === null) start = s;
      if ((!inside || s + STEP_M > total) && start !== null) {
        const end = inside ? total : s - STEP_M;
        const beyond = (edge, sign) => Math.min(...PROBES_M.map(d => {
          const [x, z] = at(edge + sign * d);
          return elevation(x, z);
        }));
        // The track is level through a bridge: the lower of the two sides is the track, the higher is a ramp or a neighbour hump.
        const y0 = Math.min(beyond(start, -1), beyond(end, 1)), y1 = y0;
        let mean = 0, n = 0;
        for (let q = start; q <= end; q += STEP_M) { const [x, z] = at(q); mean += elevation(x, z); n++; }
        // only where the ground inside the footprint stands clearly above the track on either side (a hump)
        if (n && mean / n - Math.min(y0, y1) > HUMP_M) runs.push({from: start, to: end, y0, y1});
        start = null;
      }
    }
    if (runs.length) found.push({id: feature.id, points, lengths, length: total, runs});
  }
  return found;
}

// The track height at a distance `s` along an underpass way, or null outside its runs. Never above `ground`.
export function underHeight(way, s, ground) {
  for (const {from, to, y0, y1} of way.runs) {
    if (s < from - 1e-6 || s > to + 1e-6) continue;
    const t = to > from ? (s - from) / (to - from) : 0;
    return Math.min(y0 + (y1 - y0) * t, ground);
  }
  return null;
}

// Height function for one rail way (geometry.js): the underpass profile where there is one, else the ground.
export function underProfile(way, elevation) {
  return (x, z) => {
    const {along} = nearestOnLine(way.points, x, z);
    return underHeight(way, along, elevation(x, z)) ?? elevation(x, z);
  };
}

// The height under a train at (x, z) when it is on an underpass way, else null.
export function underAt(ways, x, z, elevation, within = 2.5) {
  for (const way of ways) {
    const {distance, along} = nearestOnLine(way.points, x, z);
    if (distance > within) continue;
    const y = underHeight(way, along, elevation(x, z));
    if (y !== null) return y;
  }
  return null;
}
