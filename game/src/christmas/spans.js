// Where a string of lights can hang across a street: from one house wall to the one opposite. Pure geometry in scene metres
// (x east, z south). A ray goes out to both sides of the street's centre line at regular steps; a step becomes a span when
// both rays hit a building wall nearly square on, the gap is a street's width, and both walls are tall enough to carry it.

const CELL_M = 16;

const key = (i, j) => i * 73856093 ^ j * 19349663;

export function indexBuildings(buildings) {
  const cells = new Map();
  const edges = [];
  const add = (i, j, value) => {
    const k = key(i, j);
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push(value);
  };
  for (const building of buildings) {
    const ring = building.ring;
    for (let n = 0; n < ring.length; n++) {
      const [ax, az] = ring[n], [bx, bz] = ring[(n + 1) % ring.length];
      if (ax === bx && az === bz) continue;
      const edge = {ax, az, bx, bz, building};
      edges.push(edge);
      const i0 = Math.floor(Math.min(ax, bx) / CELL_M), i1 = Math.floor(Math.max(ax, bx) / CELL_M);
      const j0 = Math.floor(Math.min(az, bz) / CELL_M), j1 = Math.floor(Math.max(az, bz) / CELL_M);
      for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) add(i, j, edge);
    }
  }
  return {cells, edges, edgesNear(x, z, reach) {
    const found = new Set();
    for (let i = Math.floor((x - reach) / CELL_M); i <= Math.floor((x + reach) / CELL_M); i++)
      for (let j = Math.floor((z - reach) / CELL_M); j <= Math.floor((z + reach) / CELL_M); j++)
        for (const edge of cells.get(key(i, j)) ?? []) found.add(edge);
    return found;
  }};
}

export function inside(ring, x, z) {
  let yes = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [a, b] = ring[i], [c, d] = ring[j];
    if ((b > z) !== (d > z) && x < ((c - a) * (z - b)) / (d - b) + a) yes = !yes;
  }
  return yes;
}

export function insideAny(index, x, z) {
  for (const edge of index.edgesNear(x, z, 1)) if (inside(edge.building.ring, x, z)) return true;
  return false;
}

// Nearest wall hit by the ray from (ox, oz) along the unit vector (dx, dz): {t, x, z, edge, square} or null.
export function cast(index, ox, oz, dx, dz, reach) {
  let best = null;
  const mx = ox + dx * reach / 2, mz = oz + dz * reach / 2;
  for (const edge of index.edgesNear(mx, mz, reach / 2 + 1)) {
    const ex = edge.bx - edge.ax, ez = edge.bz - edge.az;
    const denominator = dx * ez - dz * ex;
    if (Math.abs(denominator) < 1e-9) continue;
    const t = ((edge.ax - ox) * ez - (edge.az - oz) * ex) / denominator;
    const u = ((edge.ax - ox) * dz - (edge.az - oz) * dx) / denominator;
    if (t <= 0.05 || t > reach || u < 0 || u > 1) continue;
    if (!best || t < best.t) {
      const length = Math.hypot(ex, ez);
      best = {t, x: ox + dx * t, z: oz + dz * t, edge, square: Math.abs(dx * ez - dz * ex) / length};
    }
  }
  return best;
}

const hash = (x, z) => {
  const n = Math.sin(x * 12.9898 + z * 78.233) * 43758.5453;
  return n - Math.floor(n);
};

/**
 * @param roads     [{points: [[x, z], ...]}]  centre lines of the streets that may carry lights
 * @param buildings [{ring: [[x, z], ...], height}]
 * @returns [{a: {x, z, height}, b: {x, z, height}, mid: {x, z}, tangent: [tx, tz], length, hang, star}]
 *          `a`, `b`: attachment points on the two walls, set a hand's width out from the wall; `hang` the height
 *          above ground at which the string is fixed; `star`: a star hangs from this one.
 */
export function findSpans({roads, buildings, step = 22, minSpan = 4, maxSpan = 19, reach = 11, minWall = 5.5, square = 0.6, apart = 9, limit = 600}) {
  const index = indexBuildings(buildings);
  const spans = [];
  const taken = new Map();
  const near = (x, z) => {
    const i = Math.floor(x / apart), j = Math.floor(z / apart);
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++)
      for (const [px, pz] of taken.get(key(i + di, j + dj)) ?? []) if (Math.hypot(px - x, pz - z) < apart) return true;
    return false;
  };
  for (const road of roads) {
    const points = road.points;
    let walked = 0, next = step / 2;
    for (let n = 1; n < points.length; n++) {
      const [x0, z0] = points[n - 1], [x1, z1] = points[n];
      const length = Math.hypot(x1 - x0, z1 - z0);
      if (length < 1e-6) continue;
      const tx = (x1 - x0) / length, tz = (z1 - z0) / length;
      while (next <= walked + length) {
        const along = next - walked;
        next += step;
        const x = x0 + tx * along, z = z0 + tz * along;
        if (insideAny(index, x, z)) continue;
        const left = cast(index, x, z, -tz, tx, reach), right = cast(index, x, z, tz, -tx, reach);
        if (!left || !right || inside(left.edge.building.ring, x, z) || inside(right.edge.building.ring, x, z)) continue;
        const gap = left.t + right.t;
        if (gap < minSpan || gap > maxSpan || left.square < square || right.square < square) continue;
        const ha = left.edge.building.height, hb = right.edge.building.height;
        if (!(ha >= minWall && hb >= minWall)) continue;
        const mx = (left.x + right.x) / 2, mz = (left.z + right.z) / 2;
        if (near(mx, mz)) continue;
        const cell = key(Math.floor(mx / apart), Math.floor(mz / apart));
        if (!taken.has(cell)) taken.set(cell, []);
        taken.get(cell).push([mx, mz]);
        const out = 0.08;  // a hand's width off the wall, towards the street
        const a = {x: left.x + tz * out, z: left.z - tx * out, height: ha};
        const b = {x: right.x - tz * out, z: right.z + tx * out, height: hb};
        const carry = Math.min(ha, hb) - 1.3;
        const hang = Math.max(4.6, Math.min(6.6 + 0.5 * (hash(mx, mz) - 0.5), carry));
        spans.push({a, b, mid: {x: mx, z: mz}, tangent: [tx, tz], length: gap, hang, star: hash(mz, mx) < 0.45});
        if (spans.length >= limit) return spans;
      }
      walked += length;
    }
  }
  return spans;
}

// Points of a hanging string from `a` to `b`: a parabola with `sag` metres of droop at the middle. Heights are added to
// the ground height at each end, so a string across a sloping street stays level with its walls.
export function festoon(a, b, ya, yb, sag, spacing = 1.15) {
  const length = Math.hypot(b.x - a.x, b.z - a.z);
  const count = Math.max(3, Math.round(length / spacing));
  const points = [];
  for (let i = 0; i <= count; i++) {
    const f = i / count;
    points.push([a.x + (b.x - a.x) * f, ya + (yb - ya) * f - sag * 4 * f * (1 - f), a.z + (b.z - a.z) * f]);
  }
  return points;
}
