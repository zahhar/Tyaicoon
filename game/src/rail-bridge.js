// A railway on a bridge (rail ways mapped `bridge=yes`, harness/geography_osm.py) runs level on a deck, not draped over the
// ground under it: the ground there is the cutting of the road it crosses. The mapped ways that touch each other make one
// bridge (a throat of five tracks and a siding is one deck). Its level is the track height where the ways leave the ground,
// measured a little beyond their ends so that a way ending on the ramp of a cutting still finds the embankment. The level
// depends on the ways and the ground only, so the tile geometry (geometry.js) and the trains (station-trains.js) agree on it.
//
// The deck is the convex hull of the slabs of its ways: a flat concrete slab with a girder fascia round it, a low parapet
// along the sides that run with the tracks, and an abutment wall wherever the ground beside it lies below the slab.
const PROBES_M = [0, 4, 8, 12];
const JOIN_M = 5;
export const SLAB_HALF_M = 2.9, SLAB_DEPTH_M = 1.1, PARAPET_M = 0.6, PARAPET_WIDTH_M = 0.3, TOP_M = 0.18;

export const isRailBridge = feature => feature.properties?.kind === 'rail' && Boolean(feature.properties.bridge) &&
  feature.geometry?.type === 'LineString' && !feature.properties.tunnel;

function segmentDistance(a, b, c, d) {
  // Smallest distance between segments a-b and c-d (they are short: sampling is enough for a join test).
  let best = Infinity;
  for (let i = 0; i <= 8; i++) {
    const p = [a[0] + (b[0] - a[0]) * i / 8, a[1] + (b[1] - a[1]) * i / 8];
    const dx = d[0] - c[0], dz = d[1] - c[1], l2 = dx * dx + dz * dz;
    const t = l2 ? Math.max(0, Math.min(1, ((p[0] - c[0]) * dx + (p[1] - c[1]) * dz) / l2)) : 0;
    best = Math.min(best, Math.hypot(p[0] - c[0] - dx * t, p[1] - c[1] - dz * t));
  }
  return best;
}

function near(one, other) {
  for (let i = 1; i < one.length; i++) for (let j = 1; j < other.length; j++)
    if (segmentDistance(one[i - 1], one[i], other[j - 1], other[j]) < JOIN_M) return true;
  return false;
}

export function hull(points) {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = list => {
    const out = [];
    for (const p of list) {
      while (out.length >= 2 && cross(out.at(-2), out.at(-1), p) <= 0) out.pop();
      out.push(p);
    }
    out.pop();
    return out;
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

export function deckLevel(points, elevation) {
  const end = (a, b) => {
    const dx = a[0] - b[0], dz = a[1] - b[1], length = Math.hypot(dx, dz) || 1;
    let high = -Infinity;
    for (const probe of PROBES_M) high = Math.max(high, elevation(a[0] + dx / length * probe, a[1] + dz / length * probe));
    return high;
  };
  return Math.max(end(points[0], points[1]), end(points.at(-1), points.at(-2)));
}

// [{ids, ways: [[x, z]...], level, hull, direction}] for the rail bridges among `features` (GeoJSON, lon/lat), in scene metres.
export function railBridges(features, project, elevation) {
  const ways = [];
  for (const feature of features) {
    if (!isRailBridge(feature)) continue;
    const points = feature.geometry.coordinates.map(project);
    if (points.length >= 2) ways.push({id: feature.id, points});
  }
  const group = ways.map((_, i) => i);
  const find = i => (group[i] === i ? i : (group[i] = find(group[i])));
  for (let i = 0; i < ways.length; i++) for (let j = i + 1; j < ways.length; j++)
    if (near(ways[i].points, ways[j].points)) group[find(j)] = find(i);
  const byGroup = new Map();
  ways.forEach((way, i) => { const root = find(i); byGroup.set(root, [...(byGroup.get(root) ?? []), way]); });
  return [...byGroup.values()].map(members => {
    const level = Math.max(...members.map(w => deckLevel(w.points, elevation)));
    let dx = 0, dz = 0;
    for (const {points} of members) {
      const a = points[0], b = points.at(-1);
      const sx = Math.sign(dx * (b[0] - a[0]) + dz * (b[1] - a[1])) || 1;
      dx += sx * (b[0] - a[0]); dz += sx * (b[1] - a[1]);
    }
    const length = Math.hypot(dx, dz) || 1;
    const direction = [dx / length, dz / length], side = [-direction[1], direction[0]];
    const corners = [];
    for (const {points} of members) for (const p of points)
      for (const s of [-1, 1]) corners.push([p[0] + side[0] * s * SLAB_HALF_M, p[1] + side[1] * s * SLAB_HALF_M]);
    return {ids: members.map(w => w.id), ways: members.map(w => w.points), level, hull: hull(corners), direction};
  });
}

// The deck height at (x, z) when it lies on a bridge slab, else null.
export function deckAt(bridges, x, z, half = SLAB_HALF_M) {
  let best = null, nearest = half * half;
  for (const {ways, level} of bridges) for (const points of ways) {
    for (let i = 1; i < points.length; i++) {
      const [ax, az] = points[i - 1], [bx, bz] = points[i], dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
      const t = l2 ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l2)) : 0;
      const d = (ax + t * dx - x) ** 2 + (az + t * dz - z) ** 2;
      if (d <= nearest) { nearest = d; best = level; }
    }
  }
  return best;
}

// Triangle lists (x, y, z, nine numbers per triangle) of a bridge: `deck` (slab top and parapets) and `girder` (the fascia,
// the underside and the abutment walls, darker).
export function deckTriangles(bridge, elevation) {
  const deck = [], girder = [];
  const quad = (out, a, b, c, d) => out.push(...a, ...b, ...c, ...b, ...d, ...c);
  const {level, hull: ring, direction} = bridge;
  if (ring.length < 3) return {deck, girder};
  const top = level + TOP_M, bottom = level - SLAB_DEPTH_M;
  const centre = ring.reduce((s, p) => [s[0] + p[0] / ring.length, s[1] + p[1] / ring.length], [0, 0]);
  const P = (p, y) => [p[0], y, p[1]];
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length];
    deck.push(...P(centre, top), ...P(a, top), ...P(b, top));
    girder.push(...P(centre, bottom), ...P(b, bottom), ...P(a, bottom));
    quad(girder, P(a, bottom), P(b, bottom), P(a, top), P(b, top));                                    // fascia
    const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!length) continue;
    const ex = (b[0] - a[0]) / length, ez = (b[1] - a[1]) / length;
    // inward normal (the ring is wound counter-clockwise in x/z by the hull)
    const nx = -ez, nz = ex;
    if (Math.abs(ex * direction[0] + ez * direction[1]) > 0.7) {                                       // a side that runs with the tracks
      const at = (p, across, y) => [p[0] + nx * across, y, p[1] + nz * across];
      const head = top + PARAPET_M;
      quad(deck, at(a, 0, top), at(b, 0, top), at(a, 0, head), at(b, 0, head));
      quad(deck, at(a, PARAPET_WIDTH_M, top), at(b, PARAPET_WIDTH_M, top), at(a, PARAPET_WIDTH_M, head), at(b, PARAPET_WIDTH_M, head));
      quad(deck, at(a, 0, head), at(b, 0, head), at(a, PARAPET_WIDTH_M, head), at(b, PARAPET_WIDTH_M, head));
    }
    // abutment wall down to the ground where the ground beside the edge is below the slab
    const steps = Math.max(1, Math.ceil(length / 2));
    for (let k = 0; k < steps; k++) {
      const p = [a[0] + ex * length * k / steps, a[1] + ez * length * k / steps];
      const q = [a[0] + ex * length * (k + 1) / steps, a[1] + ez * length * (k + 1) / steps];
      const gp = elevation(p[0] - nx * 0.4, p[1] - nz * 0.4), gq = elevation(q[0] - nx * 0.4, q[1] - nz * 0.4);
      if (Math.min(gp, gq) < bottom - 0.05) {
        quad(girder, P(p, bottom), P(q, bottom), P(p, Math.min(gp, bottom) - 0.4), P(q, Math.min(gq, bottom) - 0.4));
      }
    }
  }
  return {deck, girder};
}
