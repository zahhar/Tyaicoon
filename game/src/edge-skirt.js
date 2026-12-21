// Tile edge skirts (REPORT.md section 36): a vertical strip along a tile's square where its ground and the base
// terrain beside it stand at different heights. The base is discarded under a drawn tile (base-layer.js updateMask),
// so while the neighbour across an edge is not drawn the step between the two surfaces is open, and the camera sees
// the sky through it: the white seams while loading. Synthetic geometry, not observed: the strip spans the lower of
// the two heights minus SKIRT_BELOW_M up to the higher. Each vertex carries the world point just beyond the edge
// (attribute `beyond`) and just inside it (`within`); base-layer.js clipBeyondDrawn discards the strip where the
// base is masked beyond (a drawn neighbour's ground has taken over, so a strip above the tile never stands as a fence
// between tiles) or not masked within (the base still covers the step there, as near the detailed coverage border).
import * as THREE from 'three';

export const EDGE_SKIRT_COLOR = '#7a705c';
const STEP_M = 5, MIN_STEP_M = 0.3, SKIRT_BELOW_M = 1, INSET_M = 0.25, BEYOND_M = 25, WITHIN_M = 10;

// A river can span the whole city. Group its immutable shoreline segments by
// z so each horizontal ray crosses only the edges in the sample's band.
const shorelines = new WeakMap();
function shoreline(surface) {
  if (shorelines.has(surface)) return shorelines.get(surface);
  const [x0, z0, x1, z1] = surface.bounds;
  const step = Math.max(100, (z1 - z0) / 128);
  const band = z => Math.floor((z - z0) / step);
  const rows = Array.from({length: band(z1) + 1}, () => []);
  for (const ring of surface.rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j];
      if (a[1] === b[1]) continue;
      const last = band(Math.max(a[1], b[1]));
      for (let k = band(Math.min(a[1], b[1])); k <= last; k++) rows[k].push(a, b);
    }
  }
  const contains = (x, z) => {
    if (x < x0 || z < z0 || x > x1 || z > z1) return false;
    const row = rows[band(z)];
    let inside = false;
    // Keep pointInRings' endpoint order, strict ties and parity across holes.
    for (let i = 0; i < row.length; i += 2) {
      const a = row[i], b = row[i + 1];
      if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
    }
    return inside;
  };
  shorelines.set(surface, contains);
  return contains;
}

export function wetNear(surfaces, [x0, z0, x1, z1]) {
  const near = [];
  for (const surface of surfaces ?? []) {
    const b = surface.bounds;
    if (b[0] <= x1 && b[2] >= x0 && b[1] <= z1 && b[3] >= z0) near.push(shoreline(surface));
  }
  return near.length ? (x, z) => near.some(contains => contains(x, z)) : null;
}

// square [x0, z0, x1, z1] and the heights in world metres; wetAt(x, z) true where water covers the point (the bank
// wall and the water surface close those edges); grounds, the rectangles where the tile has ground (an HLOD parent's
// leaves; a parent's square edge outside them has no ground to close). Returns {positions, beyond, within} in tile-local
// metres, or null.
export function tileEdgeSkirt(square, elevation, baseElevation, {wetAt = null, grounds = null, origin = [0, 0], step = STEP_M} = {}) {
  if (!elevation || !baseElevation) return null;
  const [x0, z0, x1, z1] = square;
  const positions = [], beyond = [], within = [];
  // Each edge with its outward normal.
  const edges = [[x0, z0, x1, z0, 0, -1], [x1, z0, x1, z1, 1, 0], [x1, z1, x0, z1, 0, 1], [x0, z1, x0, z0, -1, 0]];
  for (const [ax, az, bx, bz, nx, nz] of edges) {
    const length = Math.hypot(bx - ax, bz - az), steps = Math.max(1, Math.ceil(length / step));
    const sample = k => {
      const x = ax + (bx - ax) * k / steps, z = az + (bz - az) * k / steps;
      const tile = elevation(x - nx * INSET_M, z - nz * INSET_M), base = baseElevation(x + nx * INSET_M, z + nz * INSET_M);
      return {x, z, tile, base, ok: Number.isFinite(tile) && Number.isFinite(base)};
    };
    let p = sample(0);
    for (let k = 1; k <= steps; k++) {
      const q = sample(k);
      const open = p.ok && q.ok && Math.max(Math.abs(p.tile - p.base), Math.abs(q.tile - q.base)) >= MIN_STEP_M;
      const mx = (p.x + q.x) / 2, mz = (p.z + q.z) / 2;
      const ix = mx - nx * INSET_M, iz = mz - nz * INSET_M;
      const grounded = !grounds || grounds.some(([a, b, c, d]) => ix >= a && ix <= c && iz >= b && iz <= d);
      if (open && grounded && !(wetAt && wetAt(ix, iz))) {
        const lo = s => [s.x - origin[0], Math.min(s.tile, s.base) - SKIRT_BELOW_M, s.z - origin[1]];
        const hi = s => [s.x - origin[0], Math.max(s.tile, s.base), s.z - origin[1]];
        positions.push(...lo(p), ...hi(p), ...lo(q), ...lo(q), ...hi(p), ...hi(q));
        const out = [mx + nx * BEYOND_M, mz + nz * BEYOND_M], inner = [mx - nx * WITHIN_M, mz - nz * WITHIN_M];
        for (let i = 0; i < 6; i++) { beyond.push(...out); within.push(...inner); }
      }
      p = q;
    }
  }
  return positions.length ? {positions: new Float32Array(positions), beyond: new Float32Array(beyond), within: new Float32Array(within)} : null;
}

// The mesh for tileEdgeSkirt's arrays, on a shared material that clipBeyondDrawn has prepared.
export function edgeSkirtMesh(arrays, material) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(arrays.positions, 3));
  geometry.setAttribute('beyond', new THREE.BufferAttribute(arrays.beyond, 2));
  geometry.setAttribute('within', new THREE.BufferAttribute(arrays.within, 2));
  geometry.computeVertexNormals();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'Tile edge skirt';
  mesh.receiveShadow = true;
  return mesh;
}
