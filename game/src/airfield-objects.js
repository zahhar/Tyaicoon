// SPDX-License-Identifier: GPL-3.0-or-later
// The things that stand on an airfield (harness/airfield_objects.py, docs/SCENES.md `airfield_objects`): the control
// tower, windsocks, jet bridges, floodlight masts, the perimeter fence and the ground vehicles at the stands.
//
// The static objects of one tile are merged into ONE non-instanced buffer per tile (`mergeTile`): every part of every row
// of the tile, each vertex carrying its colour, its glow, its distance level and the centre of its object. A tile costs
// one draw call for the solid things and one for its fence, however many rows it has; the far set (towers, masts) is the
// same, a tile of its own. The things never move, so the buffer is built once, when a tile arrives (or the device
// budget changes what is kept). One shared vertex-colour material draws them all. No JS runs per object per frame: the
// level of detail and the distance cut-off are done in the vertex shader from the distance of each vertex's object centre
// to the camera:
//   - a ground vehicle is the full model within GSE_NEAR_M, a box of its footprint to GSE_FAR_M and nothing beyond (both
//     levels sit in the tile's buffer and the shader keeps one);
//   - the fence stops at FENCE_FAR_M, a windsock at SOCK_FAR_M; the tower, the masts and the jet bridges never.
// At night the cab windows, the obstruction light and the mast lamps glow (`night` from the city clock, setNight), and
// the masts also light the ground: the pools of their lamps, aimed at the apron, are handed to the street lighting of
// the tile they stand in (tile-lighting.js, `poolOnly` lamps), within `profile.airfieldMastPools`.
//
// A device draws at most `profile.airfieldObjects` instances (`?airfieldObjects=N` overrides, 0 turns the layer off).
// Tiers go in order of importance, the tower never dropped: tower, masts, jet bridges, windsocks, fence, the vehicles of
// the apron, the equipment of the stands. The first tier that does not fit is thinned evenly (every k-th row by id) and
// the tiers after it are dropped.
import * as THREE from 'three';
import {BRIDGE, CAB_REFERENCE_M, FAR_BOXES, FAR_BOX_TRIANGLES, KIND_BUDGET, MAST_HEADS_DEFAULT, MAST_HEADS_MAX, MAST_HEADS_MIN, PALETTE, PARTS, SOCK_LENGTH_M, buildPart} from './airfield-object-shapes.js';

export {KIND_BUDGET, PARTS};
export const GSE_NEAR_M = 300, GSE_FAR_M = 1500, FENCE_FAR_M = 4000, SOCK_FAR_M = 2500, NEVER_M = 1e9;
export const NIGHT_ON = [0.08, 0.7];
export const MAX_BUDGET = 20000;
export const DEFAULT_BUDGET = 3000;
// The tier of each kind, the first the last to go.
export const TIER = {
  tower: 0, mast: 1, jetbridge: 2, windsock: 3, fence: 4,
  firetruck: 5, followme: 5, deicer: 5, bowser: 5, bus: 5,
  stairs: 6, baggage: 6, beltloader: 6, gpu: 6,
};
export const TIER_COUNT = 7;
export const VEHICLE = {tug: [2.8, 1.5], cart: [3.0, 1.9]};            // length, width (harness/airfield_objects.py VEHICLES)
export const CART_GAP_M = 0.7;
// The light pool of a mast, as a street lamp head with no pole: warm white, centred AHEAD_RATIO x the mast height ahead of it
// along its aim (the bearing of its row: at the stands), RADIUS_RATIO x the height wide (at most MAX_RADIUS_M: a pool
// farther than 60 m from the mast would leave the tile lighting's reach), flat in the middle and soft at the edge, so that
// masts 60 m apart overlap into an even light (street-lighting.js, `flood`).
export const POOL = {style: 'suspended', mountHeight: 18, kelvin: 3200, aheadRatio: 1.4, radiusRatio: 1.9, maxRadius: 55, strength: 0.4};

export const columnIndex = columns => {
  const index = Object.fromEntries(columns.map((name, i) => [name, i]));
  for (const name of ['id', 'lon', 'lat', 'kind', 'heading', 'p1', 'p2', 'p3']) {
    if (index[name] === undefined) throw new Error(`airfield_objects: no column ${name}`);
  }
  return index;
};

// Column-major 4x4 of an instance: translate(x, y, z) * Ry(-yaw) * Rx(pitch) * scale. `yaw` is a bearing in radians
// (0 north, clockwise seen from above); the part's front is -z, so a part of heading 0 faces north (-z) unturned.
export function composeMatrix(out, offset, x, y, z, yaw, pitch, sx, sy, sz) {
  const ct = Math.cos(yaw), st = -Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);   // Ry(theta), theta = -yaw
  const o = offset;
  out[o] = ct * sx; out[o + 1] = 0; out[o + 2] = -st * sx; out[o + 3] = 0;
  out[o + 4] = sp * st * sy; out[o + 5] = cp * sy; out[o + 6] = sp * ct * sy; out[o + 7] = 0;
  out[o + 8] = cp * st * sz; out[o + 9] = -sp * sz; out[o + 10] = cp * ct * sz; out[o + 11] = 0;
  out[o + 12] = x; out[o + 13] = y; out[o + 14] = z; out[o + 15] = 1;
  return out;
}

const rad = degrees => degrees * Math.PI / 180;
const forward = bearing => [Math.sin(bearing), -Math.cos(bearing)];       // (x, z) of a heading in the scene frame (z points south)

// The instances of one row. `ground(x, z)` is the terrain height in scene coordinates. An instance: {part, m (16
// floats), far (a key of FAR_BOXES or null), glow}. Pure: the test of the placement maths.
export function expandRow(kind, row, c, project, ground) {
  const [x, z] = project([row[c.lon], row[c.lat]]);
  const bearing = rad(row[c.heading] ?? 0), [fx, fz] = forward(bearing);
  const p1 = row[c.p1], p2 = row[c.p2], p3 = row[c.p3];
  const out = [];
  const put = (part, px, py, pz, yaw = bearing, pitch = 0, sx = 1, sy = 1, sz = 1, far = null) => {
    out.push({part, m: composeMatrix(new Float32Array(16), 0, px, py, pz, yaw, pitch, sx, sy, sz), far, x: px, y: py, z: pz, yaw});
  };
  // The ground under a vehicle: the highest of its centre and the two ends, so wheels are never in the ground.
  const under = (px, pz, length) => Math.max(ground(px, pz), ground(px + fx * length / 2, pz + fz * length / 2), ground(px - fx * length / 2, pz - fz * length / 2));
  const vehicle = (part, px, pz, length = FAR_BOXES[part].size[2], yaw = bearing) => {
    const [bx, by, bz] = FAR_BOXES[part].size;
    put(part, px, under(px, pz, length), pz, yaw, 0, 1, 1, 1, {key: part, size: [bx, by, bz]});
  };
  switch (kind) {
    case 'tower': {
      const g = ground(x, z), height = p1, diameter = p2, cab = p3 / CAB_REFERENCE_M;
      put('towerShaft', x, g, z, bearing, 0, diameter, height, diameter);
      put('towerCab', x, g + height, z, bearing, 0, cab, cab, cab);
      break;
    }
    case 'windsock': {
      const g = ground(x, z);
      put('windsockPole', x, g, z, bearing, 0, 1, p1, 1);
      const s = p2 / SOCK_LENGTH_M;
      put('windsockSock', x, g + p1, z, bearing, 0, s, s, s);
      break;
    }
    case 'jetbridge': {
      const length = p1, cabAt = length - BRIDGE.cabLength / 2, tunnel = length - BRIDGE.cabLength;
      const cx = x + fx * cabAt, cz = z + fz * cabAt, g0 = ground(x, z), g1 = ground(cx, cz);
      put('bridgeRotunda', x, g0, z);
      put('bridgeTunnel', x, g0, z, bearing, Math.atan2(g1 - g0, length), 1, 1, Math.hypot(tunnel, (g1 - g0) * tunnel / length));
      put('bridgeCab', cx, g1, cz);
      break;
    }
    case 'mast': {
      const g = ground(x, z);
      put('mastPole', x, g, z, bearing, 0, 1, p1, 1);
      put(`mastHead${Math.max(MAST_HEADS_MIN, Math.min(MAST_HEADS_MAX, Math.round(p2 ?? MAST_HEADS_DEFAULT)))}`, x, g + p1, z);
      break;
    }
    case 'fence': {
      const length = p1, g0 = ground(x, z), g1 = ground(x + fx * length, z + fz * length);
      put('fence', x, g0 - 0.05, z, bearing, Math.atan2(g1 - g0, length), 1, p2, Math.hypot(length, g1 - g0));   // from the start's ground, along the slope
      break;
    }
    case 'baggage': {
      const [tl] = VEHICLE.tug, [cl] = VEHICLE.cart, carts = Math.max(1, Math.round(p1 ?? 2));
      vehicle('tug', x, z);
      for (let i = 0; i < carts; i++) {
        const back = tl / 2 + CART_GAP_M + cl / 2 + i * (cl + CART_GAP_M);
        vehicle('cart', x - fx * back, z - fz * back);
      }
      break;
    }
    default:
      if (!FAR_BOXES[kind]) throw new Error(`airfield_objects: unknown kind ${kind}`);
      vehicle(kind, x, z);
  }
  return out;
}

// The rows of one tile (or the far set) as {id, kind, tier, instances}. `names` is the manifest's kind legend.
export function objectRows(rows, columns, names, project, ground) {
  const c = columnIndex(columns);
  const out = [];
  for (const row of rows) {
    const kind = names[row[c.kind]];
    if (!(kind in TIER)) continue;
    out.push({id: String(row[c.id]), kind, tier: TIER[kind], instances: expandRow(kind, row, c, project, ground)});
  }
  return out;
}

// FNV-1a of a row id, 0 to 2^32: what thins the rows of a tier and picks the lit masts, the same whichever tiles are loaded.
export function idHash(id) {
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) { h ^= id.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// Which rows a device with room for `cap` instances keeps: all of a tier, tiers in order, until one does not fit; that
// tier is thinned (the rows whose id hash is 0 modulo k, the smallest k that fits, so a row's fate does not depend on
// which other tiles are loaded or in what order) and the later ones go. Tier 0 (the tower) is never dropped, whatever
// the cap. Returns the kept rows in id order within each tier.
export function selectRows(rows, cap) {
  const tiers = Array.from({length: TIER_COUNT}, () => []);
  for (const row of rows) tiers[row.tier].push(row);
  const kept = [];
  let room = cap;
  for (let tier = 0; tier < TIER_COUNT; tier++) {
    const list = tiers[tier].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const size = list.reduce((sum, row) => sum + row.instances.length, 0);
    if (tier === 0 || size <= room) {
      kept.push(...list);
      room -= size;
      continue;
    }
    for (let k = 2; k <= 4 * list.length + 1 && room > 0; k++) {
      const some = list.filter(row => idHash(row.id) % k === 0);
      if (some.reduce((sum, row) => sum + row.instances.length, 0) <= room) { kept.push(...some); break; }
    }
    break;
  }
  return kept;
}

export function objectBudget(search = globalThis.location?.search ?? '', profile = null) {
  const value = new URLSearchParams(search).get('airfieldObjects');
  if (value !== null && /^\d+$/.test(value)) return Math.min(Number(value), MAX_BUDGET);
  return profile?.airfieldObjects ?? DEFAULT_BUDGET;
}

// Pseudo street lamps for the pools of the masts of a tile: `rows` are mast rows, `square` [x0, z0, x1, z1] the tile in
// the scene frame; at most `room` are made, and only for the masts whose id hash is under `share` (0 to 1: the same masts
// whichever tiles are loaded first). They have no pole or head of their own (`poolOnly`, street-lighting.js).
export function mastPools(rows, columns, names, project, square, room, share = 1) {
  const c = columnIndex(columns);
  const out = [];
  const seen = new Set();
  for (const row of [...rows].sort((a, b) => (String(a[c.id]) < String(b[c.id]) ? -1 : 1))) {
    if (out.length >= room) break;
    if (names[row[c.kind]] !== 'mast' || seen.has(row[c.id])) continue;
    seen.add(row[c.id]);
    if (idHash(String(row[c.id])) / 4294967296 >= share) continue;
    const [x, z] = project([row[c.lon], row[c.lat]]);
    if (square && !(x >= square[0] && x < square[2] && z >= square[1] && z < square[3])) continue;
    const height = row[c.p1] > 0 ? row[c.p1] : 25;
    out.push({
      type: 'Feature', id: `airfield-mast-${row[c.id]}`, order: 0,
      geometry: {type: 'Point', coordinates: [row[c.lon], row[c.lat]]},
      properties: {
        poolOnly: true, height: POOL.mountHeight, style: POOL.style, material: 'steel', streetBearing: 0,
        poolAhead: POOL.aheadRatio * height, poolRadius: Math.min(POOL.maxRadius, POOL.radiusRatio * height), poolStrength: POOL.strength,
        heads: [{bearing: row[c.heading] ?? 0, mountHeight: POOL.mountHeight, kelvin: POOL.kelvin, role: 'path'}],
      },
    });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------------------ drawing
const FENCE_TILE_M = 3, FENCE_HEIGHT_M = 2.4;
function fenceTexture() {          // chain link: a post at the left edge of each 3 m, a top and a bottom rail, a diamond mesh
  const size = 128, data = new Uint8Array(size * size * 4);
  const frac = value => value - Math.floor(value);
  for (let j = 0; j < size; j++) {
    for (let i = 0; i < size; i++) {
      const mu = (i + 0.5) / size * FENCE_TILE_M, mv = (j + 0.5) / size * FENCE_HEIGHT_M;      // metres across and up
      const wire = frac((mu + mv) / 0.14) < 0.14 || frac((mu - mv) / 0.14) < 0.14;
      const frame = mu < 0.07 || mv > FENCE_HEIGHT_M - 0.1 || mv < 0.05;
      const k = 4 * (j * size + i);
      data[k] = data[k + 1] = data[k + 2] = frame ? 80 : 150;
      data[k + 3] = frame ? 255 : wire ? 225 : 38;
    }
  }
  const texture = new THREE.DataTexture(data, size, size);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.generateMipmaps = true;
  texture.anisotropy = 4;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

// The level of an object's vertices: it picks the distance range in `RANGES` (metres from the camera to the object's centre).
export const LEVEL = {structure: 0, sock: 1, near: 2, far: 3};
export const RANGES = [[0, NEVER_M], [0, SOCK_FAR_M], [0, GSE_NEAR_M], [GSE_NEAR_M, GSE_FAR_M]];
const NEAR_PARTS = new Set(['gpu', 'tug', 'cart', 'stairs', 'beltloader', 'bowser', 'bus', 'followme', 'deicer', 'firetruck']);
export const levelOf = part => (part.startsWith('windsock') ? LEVEL.sock : NEAR_PARTS.has(part) ? LEVEL.near : LEVEL.structure);

const GLOW_RGB = 'vec3(1.0, 0.86, 0.55)';
// The vertex cull of a merged buffer: aCentre is the centre of the vertex's object (relative to the mesh), aLevel its level.
const CULL_DECLARE = 'attribute float aLevel;\nattribute vec3 aCentre;\nuniform vec2 uRanges[4];';
const cullGlsl = (viewer) => `
  float aoDist = distance((modelMatrix * vec4(aCentre, 1.0)).xyz, ${viewer});
  vec2 aoRange = uRanges[int(aLevel + 0.5)];
  if (aoDist < aoRange.x || aoDist > aoRange.y) gl_Position = vec4(0., 0., 2., 1.);`;
function patchMaterial(material, night, fence = false) {
  const uRanges = {value: RANGES.map(range => new THREE.Vector2(...range))};
  if (fence) uRanges.value[0].set(0, FENCE_FAR_M);
  material.userData.ranges = uRanges;
  material.customProgramCacheKey = () => (fence ? 'airfield-objects-fence-v2' : 'airfield-objects-v2');
  material.onBeforeCompile = shader => {
    shader.uniforms.uRanges = uRanges;
    shader.uniforms.uNight = night;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\nattribute float aGlow;\nvarying float vGlow;\n${CULL_DECLARE}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n  vGlow = aGlow;${cullGlsl('cameraPosition')}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vGlow;\nuniform float uNight;')
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        totalEmissiveRadiance += ${GLOW_RGB} * vGlow * smoothstep(${NIGHT_ON[0]}, ${NIGHT_ON[1]}, uNight) * 1.6;`);
  };
  return material;
}

// The shadow pass: the same cut-off measured from the viewer's camera (the shadow camera is elsewhere), and the far boxes
// cast nothing, so the full models that stand within GSE_NEAR_M of the viewer are the only vehicle shadows.
function depthMaterial(viewer) {
  const uRanges = {value: RANGES.map(range => new THREE.Vector2(...range))};
  uRanges.value[LEVEL.far].set(1, 0);                 // an empty range: never drawn into the shadow map
  const material = new THREE.MeshDepthMaterial({depthPacking: THREE.RGBADepthPacking});
  material.customProgramCacheKey = () => 'airfield-objects-depth-v2';
  material.onBeforeCompile = shader => {
    shader.uniforms.uRanges = uRanges;
    shader.uniforms.uViewer = viewer;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${CULL_DECLARE}\nuniform vec3 uViewer;`)
      .replace('#include <project_vertex>', `#include <project_vertex>${cullGlsl('uViewer')}`);
  };
  return material;
}

// The materials: vertex colours, one for the solid things and one (with the wire texture) for the fence, both with the
// distance cut-off of RANGES in the vertex shader.
export function createMaterials(night) {
  const base = {vertexColors: true, roughness: 0.66, metalness: 0.12};
  const solid = patchMaterial(new THREE.MeshStandardMaterial(base), night);
  const texture = fenceTexture();
  const fence = patchMaterial(new THREE.MeshStandardMaterial({
    roughness: 0.8, metalness: 0.2, map: texture, vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide,
  }), night, true);
  return {solid, fence, texture};
}

// -------------------------------------------------------------------------------------------------------- merged tiles
const NORMAL_SCALE = 127;
const toByte = value => Math.max(0, Math.min(255, Math.round(value * 255)));
const normalMatrix = new THREE.Matrix3(), matrix4 = new THREE.Matrix4();

// The instances of one tile (or the far set) merged into non-indexed buffers: {solid, fence} (each a BufferGeometry or
// null), positions relative to `origin` [x, z] (the mesh is placed there). Per vertex: position (3 floats), normal (3
// signed bytes), colour (3 bytes, the linear value), glow (1 byte), level (1 byte), the object's centre (3 floats): 32 bytes,
// and a fence vertex 8 more for its texture coordinate. `geometryOf(part)` gives a part's non-indexed geometry.
export function mergeTile(instances, geometryOf, origin) {
  const solid = [], fence = [];
  for (const inst of instances) (inst.part === 'fence' ? fence : solid).push(inst);
  return {solid: buildBuffers(solid, geometryOf, origin, false), fence: buildBuffers(fence, geometryOf, origin, true)};
}

function buildBuffers(list, geometryOf, origin, fence) {
  if (!list.length) return null;
  const [ox, oz] = origin;
  let count = 0;
  for (const inst of list) count += geometryOf(inst.part).getAttribute('position').count + (inst.far ? geometryOf('far').getAttribute('position').count : 0);
  const position = new Float32Array(3 * count), centre = new Float32Array(3 * count), normal = new Int8Array(3 * count);
  const colour = new Uint8Array(3 * count), glow = new Uint8Array(count), level = new Uint8Array(count);
  const uv = fence ? new Float32Array(2 * count) : null;
  let triangles = 0, v = 0;
  const put = (geometry, m, tint, lvl, cx, cy, cz, uScale) => {
    const p = geometry.getAttribute('position').array, n = geometry.getAttribute('normal').array;
    const col = tint ? null : geometry.getAttribute('color').array, g = geometry.getAttribute('aGlow').array;
    const t = geometry.getAttribute('uv')?.array;
    matrix4.fromArray(m);
    normalMatrix.getNormalMatrix(matrix4);
    const e = normalMatrix.elements;
    const vertices = p.length / 3;
    for (let i = 0; i < vertices; i++, v++) {
      const x = p[3 * i], y = p[3 * i + 1], z = p[3 * i + 2];
      position[3 * v] = m[0] * x + m[4] * y + m[8] * z + m[12] - ox;
      position[3 * v + 1] = m[1] * x + m[5] * y + m[9] * z + m[13];
      position[3 * v + 2] = m[2] * x + m[6] * y + m[10] * z + m[14] - oz;
      const nx = n[3 * i], ny = n[3 * i + 1], nz = n[3 * i + 2];
      let wx = e[0] * nx + e[3] * ny + e[6] * nz, wy = e[1] * nx + e[4] * ny + e[7] * nz, wz = e[2] * nx + e[5] * ny + e[8] * nz;
      const len = Math.hypot(wx, wy, wz) || 1;
      normal[3 * v] = Math.round(wx / len * NORMAL_SCALE); normal[3 * v + 1] = Math.round(wy / len * NORMAL_SCALE); normal[3 * v + 2] = Math.round(wz / len * NORMAL_SCALE);
      for (let k = 0; k < 3; k++) colour[3 * v + k] = toByte(tint ? tint[k] : col[3 * i + k]);
      glow[v] = tint ? 0 : toByte(g[i]);
      level[v] = lvl;
      centre[3 * v] = cx - ox; centre[3 * v + 1] = cy; centre[3 * v + 2] = cz - oz;
      if (uv) { uv[2 * v] = t[2 * i] * uScale; uv[2 * v + 1] = t[2 * i + 1]; }
    }
    triangles += vertices / 3;
  };
  for (const inst of list) {
    put(geometryOf(inst.part), inst.m, null, levelOf(inst.part), inst.x, inst.y, inst.z, fence ? Math.hypot(inst.m[8], inst.m[9], inst.m[10]) / FENCE_TILE_M : 1);
    if (inst.far) {
      const [sx, sy, sz] = inst.far.size;
      const m = composeMatrix(new Float32Array(16), 0, inst.x, inst.y, inst.z, inst.yaw, 0, sx, sy, sz);
      const rgb = colourFor(FAR_BOXES[inst.far.key].colour);
      put(geometryOf('far'), m, [rgb.r, rgb.g, rgb.b], LEVEL.far, inst.x, inst.y, inst.z, 1);
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normal, 3, true));
  geometry.setAttribute('color', new THREE.BufferAttribute(colour, 3, true));
  geometry.setAttribute('aGlow', new THREE.BufferAttribute(glow, 1, true));
  geometry.setAttribute('aLevel', new THREE.BufferAttribute(level, 1));
  geometry.setAttribute('aCentre', new THREE.BufferAttribute(centre, 3));
  if (uv) geometry.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geometry.computeBoundingSphere();
  geometry.userData.triangles = triangles;
  geometry.userData.bytes = position.byteLength + centre.byteLength + normal.byteLength + colour.byteLength + glow.byteLength + level.byteLength + (uv?.byteLength ?? 0);
  return geometry;
}

// A short signature of what a tile's buffers are made of: the kept rows and the ground under their instances.
function signature(rows) {
  let h = 2166136261, n = 0;
  for (const row of rows) {
    h = Math.imul(h ^ idHash(row.id), 16777619);
    for (const inst of row.instances) { h = Math.imul(h ^ (Math.round(inst.y * 10) | 0), 16777619); n++; }
  }
  return `${rows.length}:${n}:${h >>> 0}`;
}

export function createAirfieldObjects({scene, manifest, project, render = () => {}, profile = null, search, elevation = null}) {
  const legend = manifest?.airfield_objects;
  const cap = objectBudget(search, profile);
  const poolCap = profile?.airfieldMastPools ?? 24;
  const tiles = new Map();
  const off = () => ({add() {}, remove() {}, setNight() {}, stats: () => ({enabled: false, rows: 0, instances: 0, drawn: 0, cap, drawCalls: 0}),
    dispose() {}, object: null});
  if (!legend || !cap) return off();
  const names = legend.kinds;
  const night = {value: 0};
  const viewer = {value: new THREE.Vector3()};
  const materials = createMaterials(night);
  const depth = depthMaterial(viewer);
  const group = new THREE.Group();
  group.name = 'Airfield objects';
  group.visible = false;
  scene.add(group);
  const geometries = new Map();
  const far = legend.far?.length ? legend.far : null;
  const farMasts = far ? far.filter(row => names[row[columnIndex(legend.columns).kind]] === 'mast').length : 0;
  const share = Math.min(1, poolCap / Math.max(1, farMasts));       // which masts light: by id hash, whichever tiles load first
  const pools = new Map();            // tile key -> number of mast pools handed to the street lighting
  const built = new Map();            // tile key -> {sig, solid, fence, triangles, bytes}
  let nightValue = 0, pending = false, disposed = false, drawn = 0, total = 0, kept = [], triangles = 0, bytes = 0;

  function geometryOf(part) {
    if (part === 'far') {
      if (!geometries.has('far')) {
        const box = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
        box.translate(0, 0.5, 0);
        box.setAttribute('color', new THREE.Float32BufferAttribute(new Array(3 * box.getAttribute('position').count).fill(1), 3));
        box.setAttribute('aGlow', new THREE.Float32BufferAttribute(new Array(box.getAttribute('position').count).fill(0), 1));
        geometries.set('far', box);
      }
      return geometries.get('far');
    }
    if (!geometries.has(part)) geometries.set(part, buildPart(part));
    return geometries.get(part);
  }
  function meshOf(geometry, material, name, key, casts) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `Airfield ${name} (${key})`;
    mesh.position.set(...geometry.userData.origin ?? [0, 0, 0]);
    mesh.castShadow = casts;
    mesh.receiveShadow = true;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.raycast = () => {};
    if (casts) {
      mesh.customDepthMaterial = depth;
      mesh.onBeforeRender = (renderer, sceneArg, camera) => { if (camera.isPerspectiveCamera) viewer.value.setFromMatrixPosition(camera.matrixWorld); };
    }
    group.add(mesh);
    return mesh;
  }
  function drop(entry) {
    for (const mesh of [entry.solid, entry.fence]) {
      if (!mesh) continue;
      group.remove(mesh);
      mesh.geometry.dispose();
    }
  }
  function rebuild() {
    if (disposed) return;
    if (far) tiles.set('far', objectRows(far, legend.columns, names, project, (x, z) => (elevation ? elevation(x, z) ?? 0 : 0)).map(row => ({...row, tile: 'far'})));
    const all = [];
    for (const key of [...tiles.keys()].sort()) all.push(...tiles.get(key));
    kept = selectRows(all, cap);
    const byTile = new Map();
    for (const row of kept) {
      if (!byTile.has(row.tile)) byTile.set(row.tile, []);
      byTile.get(row.tile).push(row);
    }
    for (const [key, entry] of built) {
      if (!byTile.has(key)) { drop(entry); built.delete(key); }
    }
    for (const [key, rows] of byTile) {
      const sig = signature(rows);
      if (built.get(key)?.sig === sig) continue;
      if (built.has(key)) drop(built.get(key));
      const instances = rows.flatMap(row => row.instances);
      const origin = [Math.round(instances.reduce((sum, i) => sum + i.x, 0) / instances.length), Math.round(instances.reduce((sum, i) => sum + i.z, 0) / instances.length)];
      const merged = mergeTile(instances, geometryOf, origin);
      for (const geometry of [merged.solid, merged.fence]) if (geometry) geometry.userData.origin = [origin[0], 0, origin[1]];
      built.set(key, {
        sig, solid: merged.solid && meshOf(merged.solid, materials.solid, 'objects', key, true),
        fence: merged.fence && meshOf(merged.fence, materials.fence, 'fence', key, false),
      });
    }
    drawn = kept.reduce((sum, row) => sum + row.instances.length, 0);
    triangles = 0; bytes = 0;
    for (const entry of built.values()) {
      for (const mesh of [entry.solid, entry.fence]) {
        if (!mesh) continue;
        triangles += mesh.geometry.userData.triangles;
        bytes += mesh.geometry.userData.bytes;
      }
    }
    group.visible = built.size > 0;
  }
  function schedule() {
    if (pending || disposed) return;
    pending = true;
    queueMicrotask(() => { pending = false; if (disposed) return; rebuild(); render(); });
  }
  if (far) schedule();

  const rowsOf = record => record.render?.airfield_objects ?? record.render?.manifest?.airfield_objects?.rows;
  // The pools of the masts of a leaf tile, appended to the lamps the street lighting reads for that tile.
  function lendPools(record, rows) {
    const used = [...pools.values()].reduce((sum, n) => sum + n, 0);
    const room = poolCap - used;
    if (room <= 0 || !record.render) return;
    const lamps = mastPools([...rows, ...(far ?? [])], legend.columns, names, project, record.square, room, share);
    if (!lamps.length) return;
    record.render.street_lighting = [...(record.render.street_lighting ?? []), ...lamps];
    pools.set(record.key, lamps.length);
  }
  return {
    add(record) {
      if (record.entry?.parent || record.key === 'far') return;
      if (far) schedule();                                     // a tile brings ground: the far set's heights may be known now
      if (tiles.has(record.key)) return;
      const rows = rowsOf(record) ?? [];
      lendPools(record, rows);
      if (!rows.length) return;
      const {elevation: own} = record.result ?? {};
      const ground = (x, z) => (own ? own(x, z) : 0);              // scene coordinates, like the tile's own elevation
      const list = objectRows(rows, legend.columns, names, project, ground).map(row => ({...row, tile: record.key}));
      tiles.set(record.key, list);
      total += list.length;
      schedule();
    },
    remove(record) {
      pools.delete(record.key);
      const gone = tiles.get(record.key);
      if (!gone) return;
      tiles.delete(record.key);
      total -= gone.length;
      schedule();
    },
    setNight(value) { nightValue = value; night.value = value; },
    stats: () => ({
      enabled: true, rows: total + (far?.length ?? 0), tiles: tiles.size - (tiles.has('far') ? 1 : 0), far: far?.length ?? 0, cap,
      drawn, drawCalls: [...built.values()].reduce((sum, entry) => sum + (entry.solid ? 1 : 0) + (entry.fence ? 1 : 0), 0), triangles, bytes,
      night: nightValue, mastPools: [...pools.values()].reduce((sum, n) => sum + n, 0), poolCap,
    }),
    dispose() {
      disposed = true;
      pending = false;
      scene.remove(group);
      for (const entry of built.values()) drop(entry);
      built.clear();
      for (const geometry of geometries.values()) geometry.dispose();
      geometries.clear();
      materials.solid.dispose();
      materials.fence.dispose();
      materials.texture.dispose();
      depth.dispose();
      tiles.clear();
      pools.clear();
      total = 0;
    },
    object: group,
  };
}

const colourCache = new Map();
const colourFor = name => {
  if (!colourCache.has(name)) colourCache.set(name, new THREE.Color(PALETTE[name] ?? name));
  return colourCache.get(name);
};
