// An excavation under the surface. The ground is one opaque surface, so a pit is cut with the stencil buffer in three passes:
//   1. `cap` (the outline of the pit, a little above the ground, drawn after everything else) marks the pixels where the outline is
//      the nearest thing: where a house, a car or a person stands in front of the pit the mark is not set, so they stay in front;
//   2. `reset` writes a far depth under the marked pixels, so the walls and the floor can be depth-tested among themselves;
//   3. `inside` (walls, floor, pipes) is drawn only on the marked pixels.
// All of it is drawn in the transparent pass, after the roads' markings (which are transparent too), so the pit covers them. Everything on
// the site that stands above the ground is drawn after these (renderOrder 110) and is depth-tested as usual.
import * as THREE from 'three';
import {clipToBox, contains, oriented} from './plan.js';

export const ORDER = {cap: 100, reset: 101, inside: 102, site: 110};
// The asphalt of the streets lies 0.65 m above the terrain model, so the outline stands above that and the walls start at it.
const RIM_M = 0.65, LIFT_M = 1.2;

const stencilKeep = {stencilZPass: THREE.KeepStencilOp, stencilFail: THREE.KeepStencilOp, stencilZFail: THREE.KeepStencilOp};
const stencilMark = new THREE.MeshBasicMaterial({transparent: true, colorWrite: false, depthWrite: false, depthTest: true, side: THREE.DoubleSide,
  stencilWrite: true, stencilRef: 1, stencilFunc: THREE.AlwaysStencilFunc, stencilZPass: THREE.ReplaceStencilOp, stencilFail: THREE.KeepStencilOp, stencilZFail: THREE.KeepStencilOp});
const stencilDeep = new THREE.MeshBasicMaterial({transparent: true, colorWrite: false, depthWrite: true, depthTest: true, depthFunc: THREE.AlwaysDepth, side: THREE.DoubleSide,
  stencilWrite: true, stencilRef: 1, stencilFunc: THREE.EqualStencilFunc, ...stencilKeep});
export const insideMaterial = new THREE.MeshStandardMaterial({transparent: true, vertexColors: true, roughness: 0.95, metalness: 0, side: THREE.FrontSide,
  stencilWrite: true, stencilRef: 1, stencilFunc: THREE.EqualStencilFunc, ...stencilKeep});
insideMaterial.userData.snow = 0;   // a dug pit holds no snow cover (christmas/snow-cover.js), or its floor would read as white as the street

// Triangles (x, z points) covering the ring: whole cells where they lie inside, the cut-off part where the outline crosses them.
export function fill(ring, cell = 3, keep = null) { return cover(ring, cell, keep).triangles; }

// The same, with the whole cells that were taken (`cells`: [x, z] of each one's corner), for the walls along the cut-out parts.
export function cover(ring, cell = 3, keep = null) {
  const r = oriented(ring), cells = [];
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const [x, z] of r) { x0 = Math.min(x0, x); z0 = Math.min(z0, z); x1 = Math.max(x1, x); z1 = Math.max(z1, z); }
  const triangles = [];
  for (let x = Math.floor(x0 / cell) * cell; x < x1; x += cell) for (let z = Math.floor(z0 / cell) * cell; z < z1; z += cell) {
    if (keep && !keep(x + cell / 2, z + cell / 2)) continue;
    const corners = [[x, z], [x + cell, z], [x + cell, z + cell], [x, z + cell]];
    if (corners.every(([cx, cz]) => contains(r, cx, cz)) && contains(r, x + cell / 2, z + cell / 2)) {
      triangles.push(corners[0], corners[1], corners[2], corners[0], corners[2], corners[3]);
      cells.push([x, z]);
      continue;
    }
    const piece = clipToBox(r, [x, z, x + cell, z + cell]);
    if (piece.length < 3) continue;
    const faces = THREE.ShapeUtils.triangulateShape(piece.map(([px, pz]) => new THREE.Vector2(px, pz)), []);
    for (const face of faces) for (const i of face) triangles.push(piece[i]);
  }
  return {triangles, cells, cell};
}

function flatGeometry(triangles, height) {
  const positions = new Float32Array(triangles.length * 3);
  triangles.forEach(([x, z], i) => positions.set([x, height(x, z), z], i * 3));
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  g.computeBoundingSphere();
  return g;
}

// Walls and floor of a pit with vertical earth walls, facing into the pit, with per-vertex colours.
export function pitInterior(ring, {ground: terrain, depth, step = 3, keep = null}) {
  const ground = (x, z) => terrain(x, z) + RIM_M;
  const r = oriented(ring), positions = [], colors = [], color = new THREE.Color();
  const tri = (a, b, c, rgb) => { for (const p of [a, b, c]) { positions.push(...p); colors.push(rgb.r, rgb.g, rgb.b); } };
  const covered = cover(r, 4, keep), floor = covered.triangles;
  color.set(0x564d44);
  for (let i = 0; i < floor.length; i += 3) {
    const p = [0, 1, 2].map(k => [floor[i + k][0], ground(floor[i + k][0], floor[i + k][1]) - depth, floor[i + k][1]]);
    // the floor faces up: (b - a) x (c - a) has a positive y when the points run so; flip otherwise
    const ny = (p[1][2] - p[0][2]) * (p[2][0] - p[0][0]) - (p[1][0] - p[0][0]) * (p[2][2] - p[0][2]);
    if (ny >= 0) tri(p[0], p[1], p[2], color); else tri(p[0], p[2], p[1], color);
  }
  const upper = new THREE.Color(0xa07c52), lower = new THREE.Color(0x6a4f36), seam = new THREE.Color(0x835e3d);
  const lerp = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
  for (let i = 0; i < r.length; i++) {
    const [ax, az] = r[i], [bx, bz] = r[(i + 1) % r.length];
    const length = Math.hypot(bx - ax, bz - az);
    if (length < 0.2) continue;
    const pieces = Math.max(1, Math.round(length / step)), dx = (bx - ax) / length, dz = (bz - az) / length;
    // the direction into the pit: try one side of the edge and keep the one that lies inside
    const side = contains(r, (ax + bx) / 2 - dz * 0.4, (az + bz) / 2 + dx * 0.4) ? 1 : -1, inX = -dz * side, inZ = dx * side;
    for (let k = 0; k < pieces; k++) {
      const p0 = [ax + (bx - ax) * k / pieces, az + (bz - az) * k / pieces], p1 = [ax + (bx - ax) * (k + 1) / pieces, az + (bz - az) * (k + 1) / pieces];
      const t0 = [p0[0], ground(...p0), p0[1]], t1 = [p1[0], ground(...p1), p1[1]];
      const b0 = [p0[0], t0[1] - depth, p0[1]], b1 = [p1[0], t1[1] - depth, p1[1]];
      for (let band = 0; band < 3; band++) {
        const [a, b, c, d] = [lerp(t0, b0, band / 3), lerp(t1, b1, band / 3), lerp(t1, b1, (band + 1) / 3), lerp(t0, b0, (band + 1) / 3)];
        color.copy(upper).lerp(lower, (band + 0.5) / 3);
        if ((k + band) % 2) color.lerp(seam, 0.35);
        // (b - a) x (c - a): its horizontal part must point into the pit
        const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
        const nx = uy * vz - uz * vy, nz = ux * vy - uy * vx;
        if (nx * inX + nz * inZ >= 0) { tri(a, b, c, color); tri(a, c, d, color); } else { tri(a, c, b, color); tri(a, d, c, color); }
      }
    }
  }
  // along the parts cut out of the pit (a road that stays open), a cell's side that faces a cell not taken gets a wall too
  if (keep) {
    const taken = new Set(covered.cells.map(([x, z]) => `${x},${z}`)), c = covered.cell;
    for (const [x, z] of covered.cells) {
      for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
        if (taken.has(`${x + dx * c},${z + dz * c}`)) continue;
        const ncx = x + c / 2 + dx * c, ncz = z + c / 2 + dz * c;
        if (!contains(r, ncx, ncz) || keep(ncx, ncz)) continue;
        const a = dx ? [x + (dx > 0 ? c : 0), z] : [x, z + (dz > 0 ? c : 0)], b = dx ? [a[0], z + c] : [x + c, a[1]];
        const t0 = [a[0], ground(...a), a[1]], t1 = [b[0], ground(...b), b[1]], b0 = [a[0], t0[1] - depth, a[1]], b1 = [b[0], t1[1] - depth, b[1]];
        color.copy(upper).lerp(lower, 0.35);
        const u = [t1[0] - t0[0], t1[1] - t0[1], t1[2] - t0[2]], v = [b0[0] - t0[0], b0[1] - t0[1], b0[2] - t0[2]];
        const nx = u[1] * v[2] - u[2] * v[1], nz = u[0] * v[1] - u[1] * v[0];
        // the wall faces into the pit, away from the cut-out cell: towards (-dx, -dz)
        if (nx * -dx + nz * -dz >= 0) { tri(t0, t1, b1, color); tri(t0, b1, b0, color); } else { tri(t0, b1, t1, color); tri(t0, b0, b1, color); }
      }
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  g.computeVertexNormals();
  g.computeBoundingSphere();
  return g;
}

// The three passes for one pit. `ground(x, z)` is the surface height, `depth` the depth of the floor below it.
export function pitMeshes(ring, {ground, depth, keep = null}) {
  const triangles = fill(ring, 3, keep);
  if (!triangles.length) return null;
  const cap = new THREE.Mesh(flatGeometry(triangles, (x, z) => ground(x, z) + LIFT_M), stencilMark);
  let low = Infinity;
  for (const [x, z] of ring) low = Math.min(low, ground(x, z) - depth);
  const reset = new THREE.Mesh(flatGeometry(triangles, () => low - 4), stencilDeep);
  const inside = new THREE.Mesh(pitInterior(ring, {ground, depth, keep}), insideMaterial);
  for (const [mesh, order] of [[cap, ORDER.cap], [reset, ORDER.reset], [inside, ORDER.inside]]) { mesh.renderOrder = order; mesh.frustumCulled = false; }
  return {cap, reset, inside, count: triangles.length / 3};
}
