// The ground plan of a construction site, in metres (x east, z south, as the scene): plain functions on rings of [x, z] points, no scene objects.
// Rings are open (the closing point is dropped).

export function openRing(ring) {
  const r = ring.slice();
  const [a, b] = [r[0], r[r.length - 1]];
  if (r.length > 1 && a[0] === b[0] && a[1] === b[1]) r.pop();
  return r;
}

// Twice the signed area is positive for a clockwise ring in the scene's x east, z south frame.
export function signedArea(ring) {
  let s = 0;
  for (let i = 0; i < ring.length; i++) { const [x0, z0] = ring[i], [x1, z1] = ring[(i + 1) % ring.length]; s += x0 * z1 - x1 * z0; }
  return s / 2;
}
export const area = ring => Math.abs(signedArea(ring));
export const clockwise = ring => signedArea(ring) > 0;
export const oriented = ring => clockwise(ring) ? ring : ring.slice().reverse();

export function centroid(ring) {
  let x = 0, z = 0;
  for (const p of ring) { x += p[0]; z += p[1]; }
  return [x / ring.length, z / ring.length];
}

export function contains(ring, x, z) {
  let on = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if (zi > z !== zj > z && x < (xj - xi) * (z - zi) / (zj - zi) + xi) on = !on;
  }
  return on;
}

export function boxOf(ring) {
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const [x, z] of ring) { x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z); }
  return [x0, z0, x1, z1];
}

// Distance from a point to the nearest edge of the ring, and that edge's index.
export function edgeDistance(ring, x, z) {
  let best = Infinity, at = 0;
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % ring.length];
    const dx = bx - ax, dz = bz - az, l = dx * dx + dz * dz;
    const f = l ? Math.max(0, Math.min(1, ((x - ax) * dx + (z - az) * dz) / l)) : 0;
    const d = Math.hypot(x - (ax + dx * f), z - (az + dz * f));
    if (d < best) { best = d; at = i; }
  }
  return {distance: best, edge: at};
}

// The part of a lon/lat ring inside a box [west, south, east, north] (Sutherland-Hodgman). Empty when nothing is left.
export function clipToBox(ring, [west, south, east, north]) {
  const edges = [
    [p => p[0] >= west, (a, b) => [west, a[1] + (b[1] - a[1]) * (west - a[0]) / (b[0] - a[0])]],
    [p => p[0] <= east, (a, b) => [east, a[1] + (b[1] - a[1]) * (east - a[0]) / (b[0] - a[0])]],
    [p => p[1] >= south, (a, b) => [a[0] + (b[0] - a[0]) * (south - a[1]) / (b[1] - a[1]), south]],
    [p => p[1] <= north, (a, b) => [a[0] + (b[0] - a[0]) * (north - a[1]) / (b[1] - a[1]), north]],
  ];
  let out = openRing(ring);
  for (const [inside, cut] of edges) {
    const input = out;
    out = [];
    for (let i = 0; i < input.length; i++) {
      const a = input[i], b = input[(i + 1) % input.length];
      if (inside(b)) { if (!inside(a)) out.push(cut(a, b)); out.push(b); } else if (inside(a)) out.push(cut(a, b));
    }
    if (!out.length) return [];
  }
  return out;
}

// The ring moved inwards by `d` metres at every corner (along the corner's bisector, mitre capped); a ring too thin for it is returned as it was.
export function inset(ring, d) {
  const r = oriented(ring), n = r.length;
  const out = [];
  for (let i = 0; i < n; i++) {
    const p = r[(i + n - 1) % n], c = r[i], q = r[(i + 1) % n];
    const unit = (a, b) => { const dx = b[0] - a[0], dz = b[1] - a[1], l = Math.hypot(dx, dz) || 1; return [dx / l, dz / l]; };
    const [ux, uz] = unit(p, c), [vx, vz] = unit(c, q);
    // clockwise in x east, z south: the inside lies to the right of the walking direction: (-uz, ux) rotated is (uz * -1...) computed per edge
    const n1 = [-uz, ux], n2 = [-vz, vx];
    let bx = n1[0] + n2[0], bz = n1[1] + n2[1];
    const bl = Math.hypot(bx, bz);
    if (bl < 1e-6) { out.push(c.slice()); continue; }
    bx /= bl; bz /= bl;
    const cos = Math.max(0.35, bx * n1[0] + bz * n1[1]);
    out.push([c[0] + bx * d / cos, c[1] + bz * d / cos]);
  }
  const insideAll = out.every(([x, z]) => contains(r, x, z));
  return insideAll && area(out) > 4 ? out : r;
}

// Points along the ring every `spacing` metres, each with the direction of the edge it lies on.
export function along(ring, spacing, offset = 0) {
  const out = [];
  let carry = offset;
  for (let i = 0; i < ring.length; i++) {
    const [ax, az] = ring[i], [bx, bz] = ring[(i + 1) % ring.length];
    const dx = bx - ax, dz = bz - az, l = Math.hypot(dx, dz);
    if (!l) continue;
    let s = carry;
    for (; s < l; s += spacing) out.push({x: ax + dx * s / l, z: az + dz * s / l, dx: dx / l, dz: dz / l, edge: i});
    carry = s - l;
  }
  return out;
}

// A deterministic 0..1 sequence from a number: sites look the same on every load.
export function rng(seed) {
  let s = (Math.floor(seed) % 2147483646 + 2147483646) % 2147483646 + 1;
  return () => { s = s * 48271 % 2147483647; return (s - 1) / 2147483646; };
}

// Up to `count` working spots inside the ring, each at least `gap` metres from the others and `margin` from the edge, the roomiest first.
export function spots(ring, {count, gap, margin, cell = 3}) {
  const [x0, z0, x1, z1] = boxOf(ring), candidates = [];
  for (let x = x0 + cell / 2; x < x1; x += cell) for (let z = z0 + cell / 2; z < z1; z += cell) {
    if (!contains(ring, x, z)) continue;
    const {distance, edge} = edgeDistance(ring, x, z);
    if (distance >= margin) candidates.push({x, z, room: distance, edge});
  }
  candidates.sort((a, b) => b.room - a.room || a.x - b.x || a.z - b.z);
  const chosen = [];
  for (const c of candidates) {
    if (chosen.length >= count) break;
    if (chosen.every(o => Math.hypot(o.x - c.x, o.z - c.z) >= gap)) chosen.push(c);
  }
  return chosen;
}
