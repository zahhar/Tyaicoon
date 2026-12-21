import * as THREE from 'three';
import {isBare, foliage, paintCrown, treeRank} from './foliage.js';
import {
  addDitherFade,
  bakeImpostorAtlasAsync,
  createFadeUniforms,
  casterPartsFor,
  createImpostorMaterial,
  impostorGeometryFor,
  lastBranchDistance,
  updateFadeUniforms,
} from './tree-impostors.js';
import {CASCADE_LAYERS} from './cascades.js';

const TAU = Math.PI * 2;
// Batch cells: one per vegetation group (a version 3 tile, an HLOD parent or a whole version 1 scene), so
// each part (trunks, pits, each form's crowns and near detail) is one draw call per group. Level selection
// is per tree, so the cell size changes batching and culling, not which level a tree gets.
const tileSize = Infinity;
const detailDistance = 70;

// Tree quality (docs/MUNICIPAL.md). 'impostor' (default since 2026-12-05, approved by project) adds the
// far impostor level and dithered cross-fades between near, mid and impostor. ?trees=two keeps the earlier
// near + mid ("overview") pair. Which cascades each part casts
// into is decided per part (see `part` and impostorLevels), through per-cascade shadow copies on
// cascades.js CASCADE_LAYERS. TREE_LAYERS / TREE_CASCADE_LAYERS are no longer used by vegetation; they
// stay exported because main.js still passes them in impostor mode (harmless: nothing is on those layers).
export const TREE_LAYERS = {main: 3, midShadow: 4, farCaster: 5, trunk: 6};
export const TREE_CASCADE_LAYERS = [[3, 4, 6], [3, 4], [5]];
export function treeOptions(params) {
  const detail = Number(params.get('treeDetail'));
  return {
    mode: params.get('trees') === 'two' ? 'two' : 'impostor',
    detailDistance: detail > 0 ? detail : detailDistance,
  };
}
const forms = {
  lime: {bottom: 0.34, spread: 0.64, foliage: '#658359', bark: '#615947', lobes: 6},
  broadleaf: {bottom: 0.3, spread: 0.72, foliage: '#5b7854', bark: '#635849', lobes: 5},
  birch: {bottom: 0.36, spread: 0.49, foliage: '#799164', bark: '#c5c6b7', lobes: 5},
  columnar: {bottom: 0.23, spread: 0.33, foliage: '#658353', bark: '#716d59', lobes: 7},
  conifer: {bottom: 0.19, spread: 0.48, foliage: '#46685b', bark: '#6f5344', lobes: 8},
  dead: {bottom: 0.34, spread: 0.58, bark: '#7b7262', lobes: 5},
  stump: {bottom: 1, spread: 0.15, bark: '#685a49', lobes: 0},
};

function hash(text) {
  let n = 2166136261;
  for (const c of String(text)) n = Math.imul(n ^ c.charCodeAt(0), 16777619);
  return n >>> 0;
}
function random(seed) {
  return () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}
const vector = (x, y, z) => new THREE.Vector3(x, y, z);

function geometry(vertices, indices, colors, uv) {
  const mesh = new THREE.BufferGeometry();
  mesh.setAttribute('position', new THREE.Float32BufferAttribute(vertices, 3));
  mesh.setIndex(indices);
  mesh.computeVertexNormals();
  if (colors) mesh.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  if (uv) mesh.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  mesh.computeBoundingSphere();
  return mesh;
}

// Paint overlapping sprays of small leaves into one shared, cut-out atlas tile.
// Empty texels retain the leaf color so minification leaves no dark fringe.
function foliageTexture(needles) {
  const size = 128,
    rgba = new Uint8Array(size * size * 4);
  const next = random(needles ? 4921 : 7429);
  rgba.fill(229);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 0;
  function leaf(x, y, angle, length, width, shade) {
    const cos = Math.cos(angle),
      sin = Math.sin(angle),
      reach = Math.ceil(length + width);
    for (let j = Math.max(0, Math.floor(y - reach)); j < Math.min(size, y + reach); j++) {
      for (let i = Math.max(0, Math.floor(x - reach)); i < Math.min(size, x + reach); i++) {
        const along = ((i - x) * cos + (j - y) * sin) / length;
        const across = (-(i - x) * sin + (j - y) * cos) / width;
        if (along * along + across * across > 1 || Math.abs(across) > (1 - along * along) * 1.13) continue;
        const offset = (j * size + i) * 4;
        const value = shade + (across > 0 ? 6 : 0);
        rgba.set([value, value, value, 255], offset);
      }
    }
  }
  for (let k = 0; k < 18; k++) {
    const direction = k * 2.399963;
    const ring = k < 10 ? 34 + next() * 5 : next() * 22;
    const x = 64 + ring * Math.cos(direction),
      y = 64 + ring * Math.sin(direction);
    const variation = 9 * next();
    for (let i = 0; i < 40; i++) {
      const offset = TAU * next(),
        r = Math.sqrt(next()) * (needles ? 16 : 17);
      const xx = x + Math.cos(offset) * r,
        yy = y + Math.sin(offset) * r;
      const length = needles ? 4 + next() * 6 : 2.8 + next() * 2.9;
      const width = needles ? 0.85 + next() : 1.8 + next() * 2.2;
      leaf(xx, yy, direction + (next() - 0.5) * 2.5, length, width, 181 + Math.floor(variation + next() * 57));
    }
  }
  for (let y = 61; y <= 67; y++)
    for (let x = 61; x <= 67; x++) rgba.set([210, 210, 210, 255], (y * size + x) * 4);
  const map = new THREE.DataTexture(rgba, size, size);
  map.colorSpace = THREE.SRGBColorSpace;
  map.magFilter = THREE.LinearFilter;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.generateMipmaps = true;
  map.needsUpdate = true;
  return map;
}

function silhouette(form, u, angle) {
  const lobes = forms[form].lobes;
  const irregular = 0.93 + 0.07 * Math.cos(lobes * angle + u * 4) + 0.04 * Math.sin(angle * 3 - u * 7);
  let profile;
  if (form === 'conifer') profile = (1 - u) ** 0.76 * (0.82 + 0.18 * Math.cos(u * TAU * 3));
  else if (form === 'columnar') profile = Math.sin(Math.PI * u) ** 0.36;
  else if (form === 'lime') profile = Math.sin(Math.PI * u ** 0.83) ** 0.63;
  else profile = Math.sin(Math.PI * u) ** 0.53;
  return 0.5 * irregular * profile;
}

function crownSprays(form, coarse) {
  const spec = forms[form],
    next = random(hash(form));
  const vertices = [],
    colors = [],
    uv = [],
    indices = [];
  const count = coarse ? 38 : form === 'birch' ? 126 : 174;
  for (let i = 0; i < count; i++) {
    const u = (i + 0.5) / count,
      angle = i * 2.399963 + 0.28 * next();
    const r = silhouette(form, u, angle) * (0.59 + 0.3 * next());
    const center = vector(Math.cos(angle) * r, spec.bottom + (1 - spec.bottom) * u, Math.sin(angle) * r);
    const rotation = angle + (next() - 0.5) * 1.1;
    const around = vector(-Math.sin(rotation), 0, Math.cos(rotation));
    const sweep = (form === 'conifer' ? 0.9 : 0.2) + (next() - 0.5) * 1.6;
    const across = vector(
      Math.cos(rotation) * Math.sin(sweep),
      Math.cos(sweep) * spec.spread,
      Math.sin(rotation) * Math.sin(sweep),
    );
    around.y = (next() - 0.5) * 0.32;
    const span = (coarse ? 0.26 : 0.16) * (0.74 + 0.3 * next()) * (0.58 + 0.42 * Math.sin(Math.PI * u) ** 0.45);
    const start = vertices.length / 3;
    const tone = 0.68 + 0.16 * u + 0.15 * next();
    for (const [s, t] of [
      [-1, -1],
      [1, -1],
      [-1, 1],
      [1, 1],
    ]) {
      const point = center
        .clone()
        .addScaledVector(around, s * span)
        .addScaledVector(across, t * span);
      vertices.push(point.x, point.y, point.z);
      colors.push(tone, tone, tone);
      uv.push((s + 1) / 2, (t + 1) / 2);
    }
    indices.push(start, start + 2, start + 1, start + 1, start + 2, start + 3);
  }
  // Fit the outer twigs to the recorded height and modeled crown diameter.
  let spread = 0,
    bottom = Infinity,
    top = -Infinity;
  for (let i = 0; i < vertices.length; i += 3) {
    spread = Math.max(spread, Math.hypot(vertices[i], vertices[i + 2]));
    bottom = Math.min(bottom, vertices[i + 1]);
    top = Math.max(top, vertices[i + 1]);
  }
  for (let i = 0; i < vertices.length; i += 3) {
    vertices[i] *= 0.5 / spread;
    vertices[i + 1] = spec.bottom + ((1 - spec.bottom) * (vertices[i + 1] - bottom)) / (top - bottom);
    vertices[i + 2] *= 0.5 / spread;
  }
  // An inset, scalloped core represents the shaded interior visible through leaf gaps.
  // Its opaque centre texel keeps the same material for both distances.
  const sides = 9,
    root = vertices.length / 3;
  const levels = [0.13, 0.3, 0.56, 0.77, 0.91];
  for (let j = 0; j < levels.length; j++)
    for (let i = 0; i < sides; i++) {
      const u = levels[j],
        angle = (TAU * (i + (j % 2) * 0.28)) / sides;
      const r = 0.48 * silhouette(form, u, angle);
      vertices.push(Math.cos(angle) * r, spec.bottom + u * (1 - spec.bottom), Math.sin(angle) * r);
      const shade = 0.69 + u * 0.14 + 0.09 * next();
      colors.push(shade, shade, shade);
      uv.push(0.5, 0.5);
      if (j) {
        const a = root + (j - 1) * sides + i,
          b = root + (j - 1) * sides + ((i + 1) % sides);
        indices.push(a, a + sides, b, b, a + sides, b + sides);
      }
    }
  for (let i = 1; i < sides - 1; i++) indices.push(root, root + i, root + i + 1);
  const mesh = geometry(vertices, indices, colors, uv);
  // Light the volume of the crown so the two faces of a spray vary smoothly across it.
  const normals = mesh.attributes.normal;
  for (let i = 0; i < vertices.length; i += 3) {
    const n = vector(vertices[i], 0.2 + (vertices[i + 1] - 0.65) * 0.5, vertices[i + 2]).normalize();
    normals.setXYZ(i / 3, n.x, n.y, n.z);
  }
  return mesh;
}

function scaffold(form) {
  const spec = forms[form],
    next = random(hash(form) + 9),
    vertices = [],
    indices = [];
  function limb(a, b, lower, upper) {
    const direction = b.clone().sub(a).normalize();
    const right = vector(0, 0, 1).cross(direction).normalize();
    const across = direction.clone().cross(right);
    const start = vertices.length / 3;
    for (const [p, radius] of [
      [a, lower],
      [b, upper],
    ])
      for (let i = 0; i < 5; i++) {
        const angle = (TAU * i) / 5;
        const v = p
          .clone()
          .addScaledVector(right, radius * Math.cos(angle))
          .addScaledVector(across, radius * Math.sin(angle));
        vertices.push(v.x, v.y, v.z);
      }
    for (let i = 0; i < 5; i++) {
      const j = (i + 1) % 5;
      indices.push(start + i, start + j, start + i + 5, start + j, start + j + 5, start + i + 5);
    }
  }
  const start = spec.bottom * 0.7;
  limb(vector(0, start, 0), vector(0.014, 0.9, 0.009), 0.018, 0.003);
  for (let i = 0; i < 16; i++) {
    const angle = i * 2.399963 + next() * 0.25;
    const u = i / 18,
      y = start + (0.85 - start) * u;
    const radius = 0.35 * (form === 'conifer' ? 1 - u : 0.64 + 0.36 * Math.sin(Math.PI * u));
    const origin = vector(0.014 * u, y, 0.009 * u);
    const elbow = vector(Math.cos(angle) * radius * 0.48, y + 0.055, Math.sin(angle) * radius * 0.48);
    const endY = Math.min(0.89, y + 0.095 + 0.06 * next());
    const liveForm = form === 'dead' ? 'broadleaf' : form;
    const uEnd = THREE.MathUtils.clamp((endY - spec.bottom) / (1 - spec.bottom), 0.05, 0.96);
    const endRadius = Math.min(radius, silhouette(liveForm, uEnd, angle + 0.13) * 0.64);
    const end = vector(Math.cos(angle + 0.13) * endRadius, endY, Math.sin(angle + 0.13) * endRadius);
    limb(origin, elbow, 0.015 * (1 - u * 0.7), 0.008);
    limb(elbow, end, 0.009, 0.002);
    for (const side of [-1, 1]) {
      const tip = vector(
        Math.cos(angle + side * 0.45) * endRadius * 0.82,
        end.y + 0.02 + next() * 0.018,
        Math.sin(angle + side * 0.45) * endRadius * 0.82,
      );
      limb(elbow.clone().lerp(end, 0.35), tip, 0.006, 0.0013);
    }
  }
  return geometry(vertices, indices);
}

function sizeTree(feature, project, elevation, pavingAt) {
  const p = feature.properties,
    seed = random(hash(feature.id));
  const form = Object.hasOwn(forms, p.form) ? p.form : p.leaf_type === 'needleleaved' ? 'conifer' : 'broadleaf';
  const spec = forms[form];
  const height = p.height_m > 0 ? p.height_m : form === 'stump' ? 0.45 : 6 + seed() * 5;
  const width = p.crown_diameter_m > 0 ? p.crown_diameter_m : spec.spread * height;
  const diameter = p.trunk_diameter_m > 0 ? p.trunk_diameter_m : Math.max(0.12, height * 0.028);
  const [x, z] = project(feature.geometry.coordinates);
  const paving = pavingAt(x, z);
  const y = elevation(x, z) + (paving?.height ?? 0);
  const m = new THREE.Matrix4().makeRotationY(seed() * TAU);
  m.scale(vector(width, height, width * (0.88 + 0.18 * seed())));
  m.setPosition(x, y, z);
  const stemHeight = form === 'stump' ? height : height * (spec.bottom + 0.06);
  const stem = new THREE.Matrix4().makeScale(diameter, stemHeight + 0.12, diameter);
  stem.setPosition(x, y - 0.12, z);
  const light = 0.81 + 0.3 * seed();
  const leaf = new THREE.Color(spec.foliage ?? '#787668').multiplyScalar(light);
  leaf.offsetHSL((seed() - 0.5) * 0.026, (seed() - 0.5) * 0.055, 0);
  const bark = new THREE.Color(spec.bark).multiplyScalar(0.85 + 0.25 * seed());
  return {feature, form, x, y, z, matrix: m, stem, leaf, bark, paving};
}

// Culled instanced parts (docs/MUNICIPAL.md). Each part (trunks, pits, a form's mid crowns, near
// branches or sprays, impostors, shadow stand-ins, far casters) is one InstancedMesh per vegetation group
// (a version 3 tile, an HLOD parent or a whole version 1 scene), so it costs one draw per camera. The group
// culls per tree itself: just before a main-pass render (scene.onBeforeRender) it writes the trees of the
// part's level that the camera can see into the instance buffer, and each shadow cascade gets its own
// shadow-only copy on CASCADE_LAYERS[i], filled just before that cascade renders (cascades.js
// beforeCascade). Instances keep the tree order, so the result does not depend on the view.
// Without cascades (a plain light) the main mesh casts and the per-cascade copies are not made.
const _frustum = new THREE.Frustum(), _sphere = new THREE.Sphere(), _view = new THREE.Matrix4();

// flags: Uint8Array per tree (shown at the main pass, or null for shadow-only parts); cast: one entry per
// cascade, a flags array (often the same array) or null for no shadow in that cascade.
// Matrices and colours per tree list are shared by every part over that list (a form's mid crowns, near
// detail, impostors, stand-ins and casters all use the same instance matrices).
const _shared = new WeakMap();
function sharedArray(trees, key, size, populate) {
  if (!_shared.has(trees)) _shared.set(trees, new Map());
  const cache = _shared.get(trees);
  if (!cache.has(key)) {
    const array = new Float32Array(trees.length * size);
    populate(array);
    cache.set(key, array);
  }
  return cache.get(key);
}
// Streamed cells already have full precision transforms and colours. Read them
// in place instead of allocating two matrices and two colours per tree.
const _matrix = new THREE.Matrix4();
function transformOf(tree, key) {
  if (!tree.packed) return tree[key];
  const index = key === 'matrix' ? tree.index : tree[key];
  return _matrix.fromArray(tree.packed[key], index * 16);
}
// A part uses one cell, in source order. A filtered form or a sparse stem/pit
// list can have its own indices. Full lists need just one typed-array copy.
function instanceArray(trees, key, size) {
  return sharedArray(trees, key, size, out => {
    const values = trees[0]?.packed?.[key];
    if (!values) {
      for (let i = 0; i < trees.length; i++) trees[i][key].toArray(out, i * size);
    } else if (trees[0].packed.regroup) {
      // At a change of day the new batch may span several old batches.
      for (let i = 0; i < trees.length; i++) {
        const {packed, index} = trees[i];
        for (let j = 0; j < size; j++) out[i * size + j] = packed[key][index * size + j];
      }
    } else if (values.length === out.length) {
      out.set(values);
    } else {
      const field = key === 'stem' || key === 'pit' ? key : 'index';
      for (let i = 0; i < trees.length; i++) {
        const from = trees[i][field] * size, to = i * size;
        for (let j = 0; j < size; j++) out[to + j] = values[from + j];
      }
    }
  });
}
function packedSpheres(out, sphere, trees, transform, packed, src) {
  // Match Sphere.applyMatrix4 without unpacking a Matrix4 for each tree.
  // Only a Float32 source can use the rounded GPU copy for these bounds.
  const m = packed instanceof Float32Array ? src : packed;
  const dense = m.length === src.length, field = transform === 'matrix' ? 'index' : transform;
  const {x, y, z} = sphere.center;
  for (let i = 0; i < trees.length; i++) {
    const k = (dense ? i : trees[i][field]) * 16, o = i * 4;
    const a = m[k], b = m[k + 1], c = m[k + 2];
    const d = m[k + 4], e = m[k + 5], f = m[k + 6];
    const g = m[k + 8], h = m[k + 9], j = m[k + 10];
    const w = 1 / (m[k + 3] * x + m[k + 7] * y + m[k + 11] * z + m[k + 15]);
    out[o] = (a * x + d * y + g * z + m[k + 12]) * w;
    out[o + 1] = (b * x + e * y + h * z + m[k + 13]) * w;
    out[o + 2] = (c * x + f * y + j * z + m[k + 14]) * w;
    out[o + 3] = sphere.radius * Math.sqrt(Math.max(
      a * a + b * b + c * c, d * d + e * e + f * f, g * g + h * h + j * j));
  }
}
function part(shape, material, trees, transform, tint, name, {flags, cast, receiveShadow = true} = {}) {
  const n = trees.length;
  const src = instanceArray(trees, transform, 16);
  const colors = tint ? (_shared.get(trees).get('paint:' + tint) ?? instanceArray(trees, tint, 3)) : null;
  if (!shape.boundingSphere) shape.computeBoundingSphere();
  const spheres = sharedArray(trees, 's:' + transform + ':' + shape.id, 4, out => {
    const packed = trees[0]?.packed?.[transform];
    if (packed) return packedSpheres(out, shape.boundingSphere, trees, transform, packed, src);
    for (let i = 0; i < n; i++) {
      _sphere.copy(shape.boundingSphere).applyMatrix4(trees[i][transform]);
      _sphere.center.toArray(out, i * 4);
      out[i * 4 + 3] = _sphere.radius;
    }
  });
  const full = flags === undefined;
  if (full) flags = new Uint8Array(n).fill(1);
  const tp = {name, shape, material, trees, transform, n, src, colors, spheres, flags, cast: cast ?? [flags, flags, flags],
    receiveShadow, version: 0, main: null, shadows: []};
  if (flags) {
    tp.main = instanced(tp, name, false, full);
    tp.main.receiveShadow = receiveShadow;
    if (!full) fill(tp.main, tp, flags);
  }
  return tp;
}
// Per mesh state, kept out of userData (Material/Object3D.copy JSON-clone userData).
const _state = new WeakMap();
// Trunks, pits and overview crowns initially contain the full list in source order.
// Shadow and detail copies grow from small buffers as their trees come into view.
function instanced(tp, name, castShadow, full = false) {
  const capacity = full ? tp.n : Math.min(tp.n, 16);
  const mesh = new THREE.InstancedMesh(tp.shape, tp.material, full ? 0 : capacity);
  // Only the instance attributes change, including on the late shadow copies.
  mesh.matrixAutoUpdate = false;
  mesh.matrixWorldNeedsUpdate = true;
  mesh.name = name;
  mesh.frustumCulled = false;
  mesh.castShadow = castShadow;
  mesh.receiveShadow = false;
  const state = {part: tp, order: new Int32Array(capacity), slot: new Int32Array(tp.n), version: -1};
  if (full) {
    // Copy once. Culling will reorder these buffers, so they cannot alias the shared source arrays.
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(tp.src.slice(), 16);
    if (tp.colors) mesh.instanceColor = new THREE.InstancedBufferAttribute(tp.colors.slice(), 3);
    for (let i = 0; i < tp.n; i++) state.order[i] = state.slot[i] = i;
    mesh.count = tp.n;
  } else {
    state.slot.fill(-1);
    if (tp.colors) mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3);
    mesh.count = 0;
  }
  mesh.visible = mesh.count > 0;
  _state.set(mesh, state);
  if (!castShadow) mesh.raycast = pickInstances;
  mesh.userData.featureAt = (hit) => tp.trees[state.order[hit.instanceId]]?.feature;
  return mesh;
}
// Three caches the sphere used for both render sorting and picking. Refit
// it only on a pick after new trees have joined the batch.
function pickInstances(raycaster, hits) {
  const state = _state.get(this);
  if (state.refit) {
    this.computeBoundingSphere();
    state.refit = false;
  }
  THREE.InstancedMesh.prototype.raycast.call(this, raycaster, hits);
}
function grow(mesh, tp, state, count) {
  const capacity = Math.min(tp.n, Math.max(count, state.order.length * 2));
  const matrices = new Float32Array(capacity * 16), colors = tp.colors ? new Float32Array(capacity * 3) : null;
  matrices.set(mesh.instanceMatrix.array.subarray(0, mesh.count * 16));
  if (colors) colors.set(mesh.instanceColor.array.subarray(0, mesh.count * 3));
  const order = new Int32Array(capacity);
  order.set(state.order.subarray(0, mesh.count));
  mesh.dispose(); // releases the GPU buffers of the old instance attributes
  mesh.instanceMatrix = new THREE.InstancedBufferAttribute(matrices, 16);
  if (colors) mesh.instanceColor = new THREE.InstancedBufferAttribute(colors, 3);
  state.order = order;
  state.grown = true; // a new buffer is uploaded whole
}
// Culling margin before a shown tree is dropped (hysteresis): a tree joins when its bounding sphere
// touches the view, and leaves only when it is this far outside it.
const KEEP_MARGIN_M = 20;
// A run of adjacent feature IDs can span a whole tile. Index the source
// slots by location once, sharing the permutation across all crown levels.
// The instance buffers, feature IDs and LOD arrays stay in their original order.
const _grids = new WeakMap();
function treeGrid(trees) {
  const cached = _grids.get(trees);
  if (cached) return cached;
  const n = trees.length, side = Math.min(64, Math.ceil(Math.sqrt(n / 80)));
  let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
  for (const t of trees) {
    x0 = Math.min(x0, t.x); x1 = Math.max(x1, t.x);
    z0 = Math.min(z0, t.z); z1 = Math.max(z1, t.z);
  }
  const sx = side / (x1 - x0 || 1), sz = side / (z1 - z0 || 1);
  const cell = t => Math.min(side - 1, Math.floor((t.x - x0) * sx)) +
    side * Math.min(side - 1, Math.floor((t.z - z0) * sz));
  const ends = new Uint32Array(side * side), ids = new Uint32Array(n);
  for (const t of trees) ends[cell(t)]++;
  let total = 0;
  for (let i = 0; i < ends.length; i++) {
    const count = ends[i];
    ends[i] = total;
    total += count;
  }
  for (let i = 0; i < n; i++) ids[ends[cell(trees[i])]++] = i;
  let blocks = 0;
  for (let i = 0; i < ends.length; i++) {
    if (ends[i] > (blocks ? ends[blocks - 1] : 0)) ends[blocks++] = ends[i];
  }
  const grid = {ids, ends: ends.subarray(0, blocks)};
  _grids.set(trees, grid);
  return grid;
}
const _crossing = [];
function blockVisibility(boxes, offset, planes) {
  const x0 = boxes[offset], y0 = boxes[offset + 1], z0 = boxes[offset + 2];
  const x1 = boxes[offset + 3], y1 = boxes[offset + 4], z1 = boxes[offset + 5];
  _crossing.length = 0;
  for (let k = 0; k < planes.length; k++) {
    const {normal, constant} = planes[k], {x, y, z} = normal;
    if (x * (x < 0 ? x0 : x1) + y * (y < 0 ? y0 : y1) + z * (z < 0 ? z0 : z1) + constant < 0) return -1;
    if (x * (x < 0 ? x1 : x0) + y * (y < 0 ? y1 : y0) + z * (z < 0 ? z1 : z0) + constant < 0) _crossing.push(planes[k]);
  }
  return _crossing.length ? 0 : 1;
}
let _touched = new Int32Array(0);
let _changes = new Int32Array(0);
function clearInstances(mesh) {
  const state = _state.get(mesh);
  state.inside = false;
  state.blocks?.fill(0);
  if (!mesh.count) return;
  state.slot.fill(-1);
  mesh.count = 0;
  mesh.visible = false;
}

// Keeps the mesh's instances equal to the flagged trees inside the view (all flagged trees before attachment).
// Incremental: leaving trees are replaced by the last instance (swap-remove), joining trees are appended, and
// only the changed instances are uploaded (attribute update ranges). A whole-list rewrite on every camera move
// re-uploaded the group's buffers every frame: 4 s of bufferSubData in an 8 s orbit of the frozen pilot,
// a version 1 scene that is one group. The instance order therefore depends on the history, not the view.
function fill(mesh, tp, flags, planes = null, moved = true) {
  const state = _state.get(mesh);
  if (!moved && state.version === tp.version) return;
  // Near and shadow-only levels often stay empty for many camera moves.
  const changed = state.version !== tp.version;
  if (changed) state.active = flags?.includes(1);
  // A part created while the camera is still needs its first culling pass.
  state.version = planes ? tp.version : -1;
  if (!state.active) {
    if (changed) clearInstances(mesh);
    return;
  }
  // A wholly visible group keeps exactly the flagged instances as the view moves.
  const inside = planes?.length === 0;
  if (inside && state.inside && !changed) return;
  state.inside = inside;
  const sp = tp.spheres, slot = state.slot;
  let count = mesh.count;
  // Two bit sets put changes back into source order before swap-removing
  // and appending. Only changed bits need to be visited in each word.
  const words = Math.ceil(tp.n / 32);
  if (_changes.length < 2 * words) _changes = new Int32Array(2 * words);
  let leaving = 0, joining = 0;
  const boxes = planes && tp.boxes;
  // Each camera has independent slots and history. Only a crossing block
  // needs individual sphere tests, including its per-tree exit margin.
  const history = boxes && (state.blocks ??= new Int8Array(boxes.length / 6));
  const grid = boxes && tp.grid;
  for (let start = 0, block = 0, end; start < tp.n; start = end, block++) {
    end = grid ? grid.ends[block] : tp.n;
    const side = boxes ? blockVisibility(boxes, block * 6, planes) : 0;
    if (history) {
      if (side && side === history[block] && (side < 0 || !changed)) continue;
      history[block] = side;
    }
    const checks = side ? null : boxes ? _crossing : planes;
    for (let j = start; j < end; j++) {
      const i = grid ? grid.ids[j] : j;
      const shown = slot[i] >= 0;
      let want = side >= 0 && flags[i] !== 0;
      if (want && checks) {
        const x = sp[i * 4], y = sp[i * 4 + 1], z = sp[i * 4 + 2], r = sp[i * 4 + 3] + (shown ? KEEP_MARGIN_M : 0);
        for (let k = 0; k < checks.length && want; k++) {
          const {normal, constant} = checks[k];
          want = normal.x * x + normal.y * y + normal.z * z + constant >= -r;
        }
      }
      if (want !== shown) {
        _changes[(want ? words : 0) + (i >>> 5)] |= 1 << (i & 31);
        if (want) joining++;
        else leaving++;
      }
    }
  }
  if (!leaving && !joining) return;
  if (joining) state.refit = true;
  // Resolve the final order before touching the instance buffers. A swap
  // may itself be removed later in the same turn. Record each slot once.
  if (_touched.length < words) _touched = new Int32Array(words);
  const kept = count - leaving;
  for (let word = 0; leaving && word < words; word++) {
    let bits = _changes[word];
    _changes[word] = 0;
    while (bits) {
      const tree = word * 32 + 31 - Math.clz32(bits & -bits);
      bits &= bits - 1;
      const at = slot[tree], last = count - 1;
      if (at !== last) {
        const moved = state.order[last];
        state.order[at] = moved;
        slot[moved] = at;
        if (at < kept) _touched[at >>> 5] |= 1 << (at & 31);
      }
      slot[tree] = -1;
      count--;
      leaving--;
    }
  }
  if (count + joining > state.order.length) grow(mesh, tp, state, count + joining);
  for (let word = 0; joining && word < words; word++) {
    let bits = _changes[word + words];
    _changes[word + words] = 0;
    while (bits) {
      const tree = word * 32 + 31 - Math.clz32(bits & -bits);
      bits &= bits - 1;
      state.order[count] = tree;
      slot[tree] = count++;
      joining--;
    }
  }
  mesh.count = count;
  mesh.visible = count > 0;
  // Joining trees form one contiguous tail. Only the surviving prefix
  // needs a sparse scan. Emit sorted ranges without sorting slot numbers.
  const matrices = mesh.instanceMatrix.array, colors = mesh.instanceColor?.array;
  const write = at => {
    const tree = state.order[at];
    for (let i = 0; i < 16; i++) matrices[at * 16 + i] = tp.src[tree * 16 + i];
    if (colors) for (let i = 0; i < 3; i++) colors[at * 3 + i] = tp.colors[tree * 3 + i];
  };
  let first = -1, last = -1;
  const extend = (start, end) => {
    // Merge gaps up to 2 KiB to avoid a WebGL transfer per tree.
    if (first < 0 || start - last > 32) {
      if (first >= 0 && !state.grown) {
        mesh.instanceMatrix.addUpdateRange(first * 16, (last - first + 1) * 16);
        mesh.instanceColor?.addUpdateRange(first * 3, (last - first + 1) * 3);
      }
      first = start;
    }
    last = end;
  };
  for (let word = 0; word * 32 < kept; word++) {
    let bits = _touched[word];
    if (!bits) continue;
    _touched[word] = 0;
    while (bits) {
      const at = word * 32 + 31 - Math.clz32(bits & -bits);
      bits &= bits - 1;
      write(at);
      extend(at, at);
    }
  }
  if (count > kept) {
    for (let at = kept; at < count; at++) write(at);
    extend(kept, count - 1);
  }
  if (first < 0) return;
  extend(Infinity, Infinity); // flush the final range
  state.grown = false;
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
}
// Marks a part's flags as changed (after writing tp.flags or a cast array in place, or replacing them).
function touch(tp) {
  tp.version++;
  // Before the group is hooked into a scene, keep the main mesh showing every flagged tree; afterwards
  // the next render fills it for its camera.
  if (tp.main && tp.flags && !tp.shadowsMade) fill(tp.main, tp, tp.flags);
}
// The scene's render hook for vegetation, made outside attach on purpose: inside, the closure shared attach's
// context and kept the first tile with trees, and through it its whole group, alive for the session (REPORT.md
// section 33).
function installSceneHooks(root) {
  const hooks = (root.userData.vegetationRenders = new Set());
  const previous = root.onBeforeRender;
  root.onBeforeRender = function (renderer, scene, camera, target) {
    previous.call(this, renderer, scene, camera, target);
    for (const hook of hooks) hook(camera);
  };
}
// A cached tile can stay attached but hidden after a turn. Three.js skips its
// subtree when drawing, but our scene and shadow hooks run outside that traversal.
function visibleGroup(group) {
  for (let node = group; node; node = node.parent) if (!node.visible) return false;
  return true;
}
// Hooks a group into the scene's main renders and the cascades. Returns false when the group is not in
// a scene yet. Called from updateVegetation; idempotent.
function attach(group, state) {
  if (state.attached) return true;
  let root = group;
  while (root.parent) root = root.parent;
  if (!root.isScene) return false;
  state.attached = true;
  if (!root.userData.vegetationRenders) installSceneHooks(root);
  const cascades = root.getObjectByName('sun-cascades')?.userData.beforeCascade;
  state.cascaded = Boolean(cascades);
  const alive = () => {
    let o = group;
    while (o.parent) o = o.parent;
    return o === root;
  };
  // Parts share the group's local frustum. Each pass has its own meshes, so
  // compare the matrix once per pass and check only the flags on each mesh.
  const views = [], crossing = [];
  function cull(camera, cascade = -1) {
    _view.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(group.matrixWorld);
    const previous = views[cascade + 1] ??= new THREE.Matrix4();
    const moved = !previous.equals(_view);
    if (moved) previous.copy(_view);
    _frustum.setFromProjectionMatrix(_view);
    // Drop planes that contain the entire group, including the exit margin.
    // Each cascade uses its own camera and retains its own instance slots.
    const {min, max} = state.bounds;
    let outside = false;
    crossing.length = 0;
    for (const plane of _frustum.planes) {
      const {x, y, z} = plane.normal;
      if (x * (x < 0 ? min.x : max.x) + y * (y < 0 ? min.y : max.y) +
          z * (z < 0 ? min.z : max.z) + plane.constant < 0) {
        outside = true;
        break;
      }
      if (x * (x < 0 ? max.x : min.x) + y * (y < 0 ? max.y : min.y) +
          z * (z < 0 ? max.z : min.z) + plane.constant < 0) crossing.push(plane);
    }
    for (const tp of state.parts) {
      const mesh = cascade < 0 ? tp.main : tp.shadows[cascade];
      if (!mesh) continue;
      if (outside) clearInstances(mesh);
      else fill(mesh, tp, cascade < 0 ? tp.flags : tp.cast[cascade], crossing, moved);
    }
  }
  const main = (camera) => {
    if (!alive()) return root.userData.vegetationRenders.delete(main);
    if (!visibleGroup(group)) return;
    cull(camera);
  };
  root.userData.vegetationRenders.add(main);
  // Unhooked when the tile is disposed (tile-build.js): the hooks hold the group, and through its parent the
  // whole tile, and they otherwise go only at the next render that calls them. A cascade that does not re-render
  // kept every tile unloaded since its last render alive (REPORT.md section 33).
  state.detach = () => {
    root.userData.vegetationRenders?.delete(main);
    if (state.shadowHook) cascades?.delete(state.shadowHook);
    state.attached = false;
  };
  if (cascades) {
    const shadow = (index, camera) => {
      if (!alive()) return cascades.delete(shadow);
      if (!visibleGroup(group)) return;
      state.hadShadowPass = true;
      group.updateWorldMatrix(true, false);
      cull(camera, index);
    };
    cascades.add(shadow);
    state.shadowHook = shadow;
  }
  for (const tp of state.parts) shadowCopies(group, state, tp);
  return true;
}
// Per-cascade shadow copies of a part, or the main mesh casting when there are no cascades.
function shadowCopies(group, state, tp) {
  if (!state.attached || tp.shadowsMade) return;
  tp.shadowsMade = true;
  if (!state.cascaded) {
    if (tp.main) tp.main.castShadow = tp.cast.some(Boolean);
    return;
  }
  tp.cast.forEach((flags, index) => {
    if (!flags || index >= CASCADE_LAYERS.length) return;
    const mesh = instanced(tp, tp.name + ' shadow ' + index, true);
    mesh.layers.set(CASCADE_LAYERS[index]);
    mesh.userData.shadowOnly = true;
    tp.shadows[index] = mesh;
    group.add(mesh);
  });
}
function addPart(group, state, tp) {
  // Enclose the same rounded spheres as fill(), including trees kept just
  // outside the view. New detail and shadow parts can only widen the box.
  const bounds = new THREE.Box3();
  // One box per occupied grid cell, shared by all passes. Keep full precision when
  // adding the radius to a large coordinate at the edge of a frustum.
  if (tp.n >= 160) {
    tp.grid = treeGrid(tp.trees);
    tp.boxes = new Float64Array(tp.grid.ends.length * 6);
  }
  for (let start = 0, offset = 0, end; start < tp.n; start = end, offset += 6) {
    bounds.makeEmpty();
    let radius = 0;
    end = tp.grid ? tp.grid.ends[offset / 6] : tp.n;
    for (let j = start; j < end; j++) {
      const i = (tp.grid ? tp.grid.ids[j] : j) * 4;
      bounds.expandByPoint(_sphere.center.fromArray(tp.spheres, i));
      radius = Math.max(radius, tp.spheres[i + 3]);
    }
    bounds.expandByScalar(radius + KEEP_MARGIN_M);
    state.bounds.union(bounds);
    if (tp.boxes) {
      bounds.min.toArray(tp.boxes, offset);
      bounds.max.toArray(tp.boxes, offset + 3);
    }
  }
  state.parts.push(tp);
  if (tp.main) group.add(tp.main);
  shadowCopies(group, state, tp);
  return tp;
}
// Test and inspection helper: indices (into the part's trees) of the instances a mesh currently draws.
export function drawnTrees(mesh) {
  return Array.from(_state.get(mesh).order.subarray(0, mesh.count));
}
// Test and inspection helper: the trees a part shows at the main pass (level only, before culling).
export function partTrees(mesh) {
  const tp = _state.get(mesh).part;
  return tp.trees.filter((t, i) => tp.flags?.[i]).map((t) => t.feature);
}

// Compute part (worker-safe): trees sized and placed, grouped in cells (tileSize), tree pits oriented.
// HLOD parents (docs/MUNICIPAL.md) pass `cellSize` (one batch per form over the whole parent) and
// `dropBelow` (pits smaller than this are left out; trees always stay).
export function computeVegetation(features, project, elevation, pavingAt = () => undefined, {cellSize = tileSize, dropBelow = 0} = {}) {
  const cells = new Map();
  for (const feature of features) {
    const p = feature.properties;
    if (
      p?.kind !== 'tree' ||
      feature.geometry?.type !== 'Point' ||
      p.tunnel ||
      p.indoor ||
      p.location === 'underground'
    )
      continue;
    const tree = sizeTree(feature, project, elevation, pavingAt);
    const tx = Math.floor(tree.x / cellSize),
      tz = Math.floor(tree.z / cellSize),
      id = tx + ',' + tz;
    if (!cells.has(id)) cells.set(id, {tx, tz, size: cellSize, entries: []});
    cells.get(id).entries.push(tree);
  }
  for (const {entries} of cells.values()) {
    for (const t of entries) {
      // Trunks narrower than dropBelow are left out of HLOD parents (the crown stays).
      if (dropBelow && t.stem.elements[0] < dropBelow) t.noTrunk = true;
      if (!t.paving) continue;
      const {from, to} = t.paving;
      const normal = vector(
        elevation(t.x - 0.5, t.z) - elevation(t.x + 0.5, t.z),
        1,
        elevation(t.x, t.z - 0.5) - elevation(t.x, t.z + 0.5),
      ).normalize();
      const q = new THREE.Quaternion().setFromUnitVectors(vector(0, 1, 0), normal);
      q.multiply(
        new THREE.Quaternion().setFromAxisAngle(
          vector(0, 1, 0),
          -Math.atan2(to[1] - from[1], to[0] - from[0]),
        ),
      );
      const size = Math.min(1.15, t.paving.radius * 1.4);
      if (size < dropBelow) {
        t.paving = undefined;
        continue;
      }
      t.pit = new THREE.Matrix4().compose(vector(t.x, t.y + 0.012, t.z), q, vector(size, 1, size));
    }
  }
  return [...cells.values()];
}

const formNames = Object.keys(forms);
// Typed arrays for postMessage; `ref` maps a feature to a number the receiver can resolve.
export function packVegetation(cells, ref, sparse = false) {
  const transfer = [];
  const packed = cells.map(({tx, tz, size, entries}) => {
    const n = entries.length;
    // The visibility flags already encode where the matrices belong.
    // Avoid a pair of full 128-byte transforms per tree on phones when
    // the trunk is below the display threshold or the tree has no pit.
    const stems = sparse ? entries.reduce((sum, t) => sum + !t.noTrunk, 0) : n;
    const pits = sparse ? entries.reduce((sum, t) => sum + Boolean(t.pit), 0) : n;
    let stemAt = 0, pitAt = 0;
    const cell = {
      tx, tz, size, n, refs: new Int32Array(n), forms: new Uint8Array(n), hasPit: new Uint8Array(n), noTrunk: new Uint8Array(n),
      position: new Float64Array(n * 3), matrix: new Float64Array(n * 16), stem: new Float64Array(stems * 16),
      pit: new Float64Array(pits * 16), leaf: new Float64Array(n * 3), bark: new Float64Array(n * 3),
    };
    entries.forEach((t, i) => {
      cell.refs[i] = ref(t.feature);
      cell.forms[i] = formNames.indexOf(t.form);
      cell.position.set([t.x, t.y, t.z], i * 3);
      t.matrix.toArray(cell.matrix, i * 16);
      if (!sparse || !t.noTrunk) t.stem.toArray(cell.stem, stemAt++ * 16);
      if (t.noTrunk) cell.noTrunk[i] = 1;
      if (t.pit) {
        cell.hasPit[i] = 1;
        t.pit.toArray(cell.pit, (sparse ? pitAt++ : i) * 16);
      }
      t.leaf.toArray(cell.leaf, i * 3);
      t.bark.toArray(cell.bark, i * 3);
    });
    for (const key of ['refs', 'forms', 'hasPit', 'noTrunk', 'position', 'matrix', 'stem', 'pit', 'leaf', 'bark']) transfer.push(cell[key].buffer);
    return cell;
  });
  return {cells: packed, transfer};
}

// Synchronous scene construction and tests consume the same steps without
// yielding to the browser. Streamed tiles share the tile builder's time slice.
function complete(steps) {
  for (let result = steps.next(); ; result = steps.next()) if (result.done) return result.value;
}

export function unpackVegetation(packed, resolve) {
  return complete(readCells(packed, resolve, false));
}

function* readCells(packed, resolve, views) {
  const cells = [];
  for (const cell of packed) {
    const entries = [];
    // Dense legacy and baked cells keep their original indexing.
    const sparseStems = cell.stem.length < cell.n * 16;
    const sparsePits = cell.pit.length < cell.n * 16;
    let stemAt = 0, pitAt = 0;
    for (let i = 0; i < cell.n; i++) {
      const stem = sparseStems && cell.noTrunk[i] ? undefined : stemAt++;
      const pit = cell.hasPit[i] ? (sparsePits ? pitAt++ : i) : undefined;
      const tree = {
        feature: resolve(cell.refs[i]),
        form: formNames[cell.forms[i]],
        x: cell.position[i * 3], y: cell.position[i * 3 + 1], z: cell.position[i * 3 + 2],
        paving: cell.hasPit[i] ? true : undefined,
        noTrunk: cell.noTrunk?.[i] ? true : undefined,
      };
      if (views) {
        tree.packed = cell;
        tree.index = i;
        tree.stem = stem;
        tree.pit = pit;
      } else {
        tree.matrix = new THREE.Matrix4().fromArray(cell.matrix, i * 16);
        tree.stem = stem === undefined ? undefined : new THREE.Matrix4().fromArray(cell.stem, stem * 16);
        tree.pit = pit === undefined ? undefined : new THREE.Matrix4().fromArray(cell.pit, pit * 16);
        tree.leaf = new THREE.Color().fromArray(cell.leaf, i * 3);
        tree.bark = new THREE.Color().fromArray(cell.bark, i * 3);
      }
      entries.push(tree);
      if ((i & 4095) === 4095) yield;
    }
    cells.push({tx: cell.tx, tz: cell.tz, size: cell.size, entries});
  }
  return cells;
}

// Materials, shapes and per-form recipes; tiles share one set (tile-build.js).
// trees: quality settings read by every tile's updateVegetation; configureTrees() changes them and
// enableImpostors(renderer) bakes the impostor atlas once, on the main thread (never in a worker).
export function vegetationResources() {
  const recipes = new Map();
  const wood = new THREE.MeshStandardMaterial({roughness: 1});
  const pitMaterial = new THREE.MeshStandardMaterial({color: '#51493c', roughness: 1});
  const maps = new Map();
  const stemShape = new THREE.CylinderGeometry(0.37, 0.55, 1, 7).translate(0, 0.5, 0);
  const pitShape = new THREE.BoxGeometry(1, 0.018, 1);
  function recipe(form) {
    if (!recipes.has(form)) {
      const live = Boolean(forms[form].foliage);
      const needles = form === 'conifer';
      if (live && !maps.has(needles)) {
        const material = new THREE.MeshStandardMaterial({
          map: foliageTexture(needles),
          alphaTest: 0.4,
          side: THREE.DoubleSide,
          roughness: 1,
          vertexColors: true,
          // Keep accepted leaf texels opaque when the canvas is composited over the page.
        });
        // Leaves are lit by the crown's outward normals, on both sides of each spray.
        material.onBeforeCompile = (shader) => {
          shader.fragmentShader = shader.fragmentShader.replace(
            '#include <normal_fragment_begin>',
            '#include <normal_fragment_begin>\nnormal *= faceDirection;',
          );
        };
        maps.set(needles, material);
      }
      recipes.set(form, {
        branches: scaffold(form),
        far: live ? crownSprays(form, true) : null,
        sprays: live ? crownSprays(form, false) : null,
        material: maps.get(needles),
      });
    }
    return recipes.get(form);
  }
  const trees = {
    mode: 'two', detailDistance, nearBand: 10, threshold: 24, band: 8, coverageFill: 0.5, rampMs: 600,
    // Impostor-level trees cast into cascades 0-1 up to here (the far edge of cascade 1, 700 m, plus
    // slack), as caster slices ('caster') or full mid crowns ('mid').
    shadowReach: 800,
    shadowNear: 'caster',
    // Classification slack in metres: sets are widened by it, so they stay valid until the eye moves this far.
    slack: 12,
    impostors: null,
  };
  function configureTrees(options = {}) {
    Object.assign(trees, options);
    if (trees.impostors) {
      trees.impostors.fade.lodNearDistance.value = trees.detailDistance;
      trees.impostors.fade.lodNearBand.value = trees.nearBand;
    }
  }
  // Bakes the atlas from each form's real mid level (the overview geometry and material) and creates the
  // dithered material set. Asynchronous (one form per frame, post-processing in a worker; no task over
  // 50 ms): until it resolves, trees keep the two-level look, then the switch threshold ramps from 0 to
  // its value over `rampMs`, so trees cross to impostors through the dither band instead of at once.
  // options.requestRender is called every frame of the ramp. Idempotent; returns a promise.
  // Resolves when impostors are baked, compiled and the ramp is over (screenshots wait for it).
  let settle, baked;
  const settled = new Promise((resolve) => (settle = resolve));
  const bakedOnGpu = new Promise((resolve) => (baked = resolve));
  function impostorsSettled() {
    return trees.mode === 'impostor' ? settled : Promise.resolve();
  }
  // Resolves once the GPU part of the bake (render and read-back) is done; the viewer waits for it before
  // it reports ready, so no read-back stalls a running frame loop.
  function impostorsBaked() {
    return trees.mode === 'impostor' && trees.pending ? bakedOnGpu : Promise.resolve();
  }
  function enableImpostors(renderer, {requestRender, ...options} = {}) {
    configureTrees({...options, mode: 'impostor'});
    if (trees.pending) return trees.pending;
    trees.pending = enable(renderer, requestRender);
    return trees.pending;
  }
  async function enable(renderer, requestRender) {
    const started = performance.now();
    const names = formNames.filter((form) => form !== 'stump');
    const sources = names.map((form) => {
      const model = recipe(form);
      const spread = forms[form].spread;
      return {name: form, geometry: model.far ?? model.branches, material: model.far ? model.material : wood,
        prescale: new THREE.Vector3(spread, 1, spread)};
    });
    const atlas = await bakeImpostorAtlasAsync(renderer, sources, {coverageFill: trees.coverageFill, onBaked: baked});
    const fade = createFadeUniforms({threshold: trees.threshold, band: trees.band,
      nearDistance: trees.detailDistance, nearBand: trees.nearBand});
    const dithered = (base, role, form, useNear = true) => {
      const material = base.clone();
      material.onBeforeCompile = base.onBeforeCompile;
      const {center, span} = atlas.forms[form].unit;
      addDitherFade(material, {role, shared: fade, center, span, useNear});
      return material;
    };
    const perForm = new Map();
    for (const form of names) {
      const model = recipe(form);
      const live = Boolean(model.far);
      perForm.set(form, {
        live,
        bounds: atlas.forms[form].unit,
        mid: dithered(live ? model.material : wood, 'mid', form, live),
        nearSprays: live ? dithered(model.material, 'near', form) : null,
        nearBranches: live ? dithered(wood, 'near', form) : null,
        impostor: createImpostorMaterial(atlas, form, {fade: {shared: fade}, alphaToCoverage: trees.coverage ?? !live}),
      });
    }
    const impostors = {atlas, fade, perForm, renderer, bakeMs: performance.now() - started, rampStart: Infinity, ready: false};
    // Compile the new programs off the critical path (KHR_parallel_shader_compile through compileAsync)
    // before any group switches, with the first group's scene lights; see `prepare`.
    impostors.prepare = (root, camera) => {
      impostors.preparing ??= (async () => {
        const scene = new THREE.Scene();
        const instanced = (geometry, material, tint) => {
          const mesh = new THREE.InstancedMesh(geometry, material, 1);
          mesh.setColorAt(0, tint);
          mesh.receiveShadow = true; // the same program variant as the real parts
          return mesh;
        };
        const white = new THREE.Color(1, 1, 1);
        for (const [form, set] of perForm) {
          const model = recipe(form);
          scene.add(instanced(model.far ?? model.branches, set.mid, white), instanced(impostorGeometryFor(atlas, form), set.impostor, white));
          if (set.live) scene.add(instanced(model.sprays, set.nearSprays, white), instanced(model.branches, set.nearBranches, white));
        }
        try {
          await renderer.compileAsync(scene, camera, root);
        } catch {
          // Compiling at first use instead is slower but correct.
        }
        impostors.ready = true;
        impostors.rampStart = performance.now();
        const tick = () => {
          requestRender?.();
          if (performance.now() - impostors.rampStart <= trees.rampMs + 100) requestAnimationFrame(tick);
          else settle();
        };
        tick();
      })();
    };
    trees.impostors = impostors;
    requestRender?.();
    return impostors;
  }
  return {wood, pitMaterial, stemShape, pitShape, recipe, trees, configureTrees, enableImpostors, impostorsSettled, impostorsBaked};
}

export function buildVegetation(features, project, elevation, pavingAt = () => undefined) {
  return makeVegetation(computeVegetation(features, project, elevation, pavingAt));
}

// Make part: per group one culled instanced part per tree part (see `part`), with near detail chosen by
// updateVegetation. The camera is compared in the group's own frame, so a tile group placed at its origin
// works unchanged.
export function makeVegetation(cellList, resources = vegetationResources()) {
  return complete(vegetationSteps(cellList, resources, false));
}

export function* streamedVegetation(packed, resolve, resources) {
  const cells = yield* readCells(packed, resolve, true);
  yield;
  return yield* vegetationSteps(cells, resources, true);
}

function* vegetationSteps(cellList, resources, streamed) {
  const group = new THREE.Group();
  group.name = 'Vegetation';
  const {wood, pitMaterial, stemShape, pitShape, recipe} = resources;
  const state = {parts: [], bounds: new THREE.Box3(), attached: false, cascaded: false, hadShadowPass: false};
  const settings = resources.trees ?? {mode: 'two', detailDistance};
  const prepareLevels = streamed && settings.mode === 'impostor' && settings.impostors?.ready;
  let stage = foliage;
  const cells = new Map();
  for (const {tx, tz, size = tileSize, entries} of cellList) {
    // The near test uses the trees' own extent (cells may be unbounded).
    const box = {x0: Infinity, z0: Infinity, x1: -Infinity, z1: -Infinity};
    for (let i = 0; i < entries.length; i++) {
      if (i && !(i & 8191)) yield;
      const t = entries[i];
      box.x0 = Math.min(box.x0, t.x); box.x1 = Math.max(box.x1, t.x);
      box.z0 = Math.min(box.z0, t.z); box.z1 = Math.max(box.z1, t.z);
    }
    const cell = {tx, tz, size, box, entries, lod: [], forms: [], hadNear: false};
    cells.set(tx + ',' + tz, cell);
    yield;
    const stems = entries.some(t => t.noTrunk) ? entries.filter(t => !t.noTrunk) : entries;
    if (stems.length) cell.trunks = addPart(group, state, part(stemShape, wood, stems, 'stem', 'bark', 'Trunks'));
    yield;
    const pits = entries.filter((t) => t.paving);
    if (pits.length) addPart(group, state, part(pitShape, pitMaterial, pits, 'pit', null, 'Tree pits', {cast: [null, null, null]}));
    yield* crowns(cell, prepareLevels);
  }

  function* crowns(cell, defer) {
    // Use the existing leafless scaffold and its atlas slot. The tree keeps its
    // own species, dimensions, trunk, feature and picking identity at every LOD.
    const byForm = new Map();
    for (let i = 0; i < cell.entries.length; i++) {
      if (i && !(i & 8191)) yield;
      const t = cell.entries[i];
      if (t.form === 'stump') continue;
      const rank = stage.bare > 0 && stage.bare < 1 ? treeRank(t.feature?.id, t.x, t.z) : 0;
      const form = stage.bare && isBare(t.form, rank, stage) ? 'dead' : t.form;
      if (!byForm.has(form)) byForm.set(form, []);
      byForm.get(form).push(t);
    }
    for (const [form, trees] of byForm) {
      yield;
      const model = recipe(form);
      if (stage.season !== 'summer' && form !== 'conifer') {
        const key = model.far ? 'leaf' : 'bark';
        const matrices = instanceArray(trees, 'matrix', 16);
        const source = instanceArray(trees, key, 3);
        const colors = sharedArray(trees, 'paint:' + key, 3, out => out.set(source));
        for (let i = 0; i < trees.length; i++) {
          if (i && !(i & 4095)) yield;
          const t = trees[i];
          const rank = model.far ? treeRank(t.feature?.id, t.x, t.z) : 0;
          paintCrown(colors, i * 3, t.form, rank, matrices[i * 16 + 5], stage);
        }
      }
      // When the atlas is ready the first camera pass chooses every level.
      // No full overview buffer is needed just to clear it again.
      const distant = addPart(group, state, part(model.far ?? model.branches, model.far ? model.material : wood, trees,
        'matrix', model.far ? 'leaf' : 'bark', form + ' overview', defer ? {flags: new Uint8Array(trees.length)} : undefined));
      if (model.far) cell.lod.push({form, trees, model, distant, near: []});
      cell.forms.push({form, trees, model, distant});
    }
  }
  let previous = vector(Infinity, Infinity, Infinity);
  const eye = new THREE.Vector3();
  let levels = prepareLevels ? yield* impostorLevels(group, state, cells, resources) : null;
  function updateVegetation(camera) {
    attach(group, state);
    // Let a new group set up its meshes for shader warm-up. Once ready, leave
    // its last eye and flags intact until the tile is drawn again.
    if ((levels || stage !== foliage) && !visibleGroup(group)) return;
    if (stage !== foliage) {
      stage = foliage;
      // Only a new leaf stage can change the batches. Keep stems and pits, retire
      // the old instances and reuse the same recipes, textures and impostor atlas.
      state.parts = state.parts.filter(tp => {
        if (tp.transform !== 'matrix') return true;
        for (const mesh of [tp.main, ...tp.shadows]) retireInstances(mesh);
        return false;
      });
      for (const cell of cells.values()) {
        for (const {trees, distant} of cell.forms) {
          if (trees[0].packed !== null) continue;
          // Impostors have released the worker cell. Reuse its compact, unpainted
          // instance data until the new levels take over in this same update.
          const packed = {regroup: true, matrix: distant.src,
            leaf: instanceArray(trees, 'leaf', 3), bark: instanceArray(trees, 'bark', 3)};
          trees.forEach((t, i) => { t.packed = packed; t.index = i; });
        }
        cell.forms.length = cell.lod.length = 0;
        complete(crowns(cell, Boolean(levels)));
      }
      levels = null;
      previous.set(Infinity, Infinity, Infinity);
    }
    // worldToLocal updates the group's matrix through every parent (tile groups).
    eye.copy(camera.position);
    group.worldToLocal(eye);
    if (settings.mode === 'impostor' && settings.impostors && !settings.impostors.ready) {
      let root = group;
      while (root.parent) root = root.parent;
      if (root.isScene) settings.impostors.prepare(root, camera);
    }
    if (settings.mode === 'impostor' && settings.impostors?.ready) {
      if (!group.visible) return;
      levels ??= complete(impostorLevels(group, state, cells, resources));
      return levels.update(eye, camera);
    }
    const detailDistance = settings.detailDistance;
    if (!visibleGroup(group) || previous.distanceToSquared(eye) < 9) return;
    previous.copy(eye);
    for (const cell of cells.values()) {
      const dx = eye.x - THREE.MathUtils.clamp(eye.x, cell.box.x0, cell.box.x1);
      const dz = eye.z - THREE.MathUtils.clamp(eye.z, cell.box.z0, cell.box.z1);
      const close = dx * dx + dz * dz <= detailDistance ** 2;
      if (!close && !cell.hadNear) continue;
      cell.hadNear = false;
      for (const data of cell.lod) {
        const {trees, model, distant, form} = data;
        const near = close
          ? trees.filter(
              (t) =>
                (t.x - previous.x) ** 2 + (t.y + 5 - previous.y) ** 2 + (t.z - previous.z) ** 2 <=
                detailDistance ** 2,
            )
          : [];
        if (near.length) cell.hadNear = true;
        if (data.near.length === near.length && near.every((t, i) => data.near[i] === t)) continue;
        data.near = near;
        const detailed = new Set(near);
        trees.forEach((t, i) => (distant.flags[i] = detailed.has(t) ? 0 : 1));
        touch(distant);
        if (!data.branches) {
          const flags = new Uint8Array(trees.length);
          data.branches = addPart(group, state, part(model.branches, wood, trees, 'matrix', 'bark', form + ' branches', {flags}));
          data.sprays = addPart(group, state, part(model.sprays, model.material, trees, 'matrix', 'leaf', form + ' leaf sprays', {flags}));
        }
        trees.forEach((t, i) => (data.branches.flags[i] = detailed.has(t) ? 1 : 0));
        touch(data.branches);
        touch(data.sprays);
      }
    }
  }
  function pickVegetation(ray) {
    if (!group.visible) return;
    return ray.intersectObjects(
      group.children.filter((mesh) => mesh.visible && !mesh.userData.shadowOnly),
      false,
    )[0];
  }
  // detach(): the tile is going away; drop its render and cascade hooks now (attach).
  return {vegetation: group, updateVegetation, pickVegetation, detach: () => state.detach?.()};
}

// A retired mesh leaves the tile, so the tile's later dispose traversal
// cannot release its instance buffers. Geometry and materials stay shared.
function retireInstances(mesh) {
  if (!mesh) return;
  mesh.removeFromParent();
  mesh.dispose();
}

// Impostor quality for one vegetation group: converts the default parts once, then keeps near, mid,
// impostor and shadow-only sets per form. The dither shaders decide every pixel; the sets only have to
// contain each tree wherever its level can be visible, so they are widened by `slack` metres and rebuilt
// when the eye has moved that far, or when the viewport, fov or detail distance changed. Cascades:
// trunks cast into cascade 0 only (below one texel of cascade 1), near and mid crowns into 0-1,
// impostor-level trees within shadowReach into 0-1 through stand-ins, and every tree into cascade 2
// through the far caster slices.
function* impostorLevels(group, state, cells, resources) {
  const settings = resources.trees;
  const {fade, perForm, atlas} = settings.impostors;
  const {wood, recipe} = resources;
  const data = [];
  const scratch = new THREE.Vector3();
  for (const cell of cells.values()) {
    if (cell.trunks) {
      const all = cell.trunks.flags;
      cell.trunks.cast = [all, null, null];
      for (const mesh of cell.trunks.shadows.splice(1)) retireInstances(mesh);
    }
    // Two-level near detail made before the switch is dropped; impostor mode keeps its own.
    for (const old of cell.lod) {
      for (const tp of [old.branches, old.sprays]) {
        if (!tp) continue;
        state.parts.splice(state.parts.indexOf(tp), 1);
        for (const mesh of [tp.main, ...tp.shadows]) retireInstances(mesh);
      }
    }
    cell.lod.length = 0;
    for (const entry of cell.forms) {
      yield;
      const {form, trees, distant} = entry;
      const set = perForm.get(form);
      const model = recipe(form);
      const n = trees.length;
      const tint = set.live ? 'leaf' : 'bark';
      for (const mesh of [distant.main, ...distant.shadows]) if (mesh) mesh.material = set.mid;
      distant.material = set.mid;
      distant.flags.fill(0);
      // Shadows use the full, undithered scaffold, even when every main
      // camera sample has faded to the billboard.
      const bare = form === 'dead';
      const casters = bare ? new Uint8Array(n) : distant.flags;
      distant.cast = [casters, casters, null];
      for (const mesh of distant.shadows.splice(2)) retireInstances(mesh);
      touch(distant);
      const near = new Uint8Array(n), impostor = new Uint8Array(n), shadow = new Uint8Array(n), all = new Uint8Array(n).fill(1);
      const casterShape = casterPartsFor(atlas, form);
      const make = (shape, material, name, transformTint, options) => addPart(group, state, part(shape, material, trees, 'matrix', transformTint, name, options));
      const branches = set.live ? make(model.branches, set.nearBranches, form + ' branches', 'bark', {flags: near, cast: [near, near, null]}) : null;
      const sprays = set.live ? make(model.sprays, set.nearSprays, form + ' leaf sprays', 'leaf', {flags: near, cast: [near, near, null]}) : null;
      yield;
      const item = {
        form, trees, live: set.live, distant, branches, sprays,
        fringe: bare ? [] : null,
        crowns: new Float64Array(4 * n), bounds: new THREE.Box3(), tallest: 0, allFar: false,
        impostor: make(impostorGeometryFor(atlas, form), set.impostor, form + ' impostors', tint, {flags: impostor, cast: [null, null, null]}),
        // Shadow-only stand-ins for impostor-level trees in cascades 0-1: the far caster slices (default,
        // 6 triangles) or the full mid crown (`shadowNear: 'mid'`, about 155).
        shadow: settings.shadowNear === 'mid'
          ? make(model.far ?? model.branches, model.far ? model.material : wood, form + ' near shadow', tint, {flags: null, cast: [shadow, shadow, null]})
          : make(casterShape.geometry, casterShape.material, form + ' near shadow', tint, {flags: null, cast: [shadow, shadow, null]}),
        // Colours are unused in a shadow pass, but give the casters the same depth program as the mid
        // crowns (instance colour is part of the program key), so no program links at the switch.
        caster: make(casterShape.geometry, casterShape.material, form + ' impostor casters', tint, {flags: null, cast: [null, null, all]}),
        flags: {near, impostor, shadow},
      };
      // Per tree: crown height and centre (shader: span * |instance y axis| and the transformed bounds
      // centre) and the near-distance point (origin raised 5 m, as the two-level code measures it).
      yield;
      for (let i = 0; i < trees.length; i++) {
        if (i && !(i & 8191)) yield;
        const t = trees[i];
        const matrix = transformOf(t, 'matrix');
        const height = set.bounds.span * scratch.setFromMatrixColumn(matrix, 1).length();
        scratch.copy(set.bounds.center).applyMatrix4(matrix).toArray(item.crowns, 4 * i);
        item.crowns[4 * i + 3] = height;
        item.tallest = Math.max(item.tallest, height);
        item.bounds.expandByPoint(scratch);
        item.bounds.expandByPoint(scratch.set(t.x, t.y + 5, t.z));
      }
      data.push(item);
    }
    // All parts and crown tests have their own arrays now. The two-level
    // path still needs its source until this one-way switch has finished.
    if (cell.entries[0]?.packed !== undefined) {
      // A bare batch has no sprays yet. Keep its original leaf colours for spring.
      for (const {form, trees} of cell.forms) if (form === 'dead') instanceArray(trees, 'leaf', 3);
      for (const tree of cell.entries) tree.packed = null;
    }
  }
  // New tiles can finish shader preparation before their first shadow pass.
  // Only an earlier pass can leave old casters behind, even for a tile now hidden.
  // Without cascade hooks, retain the original refresh for custom renderers.
  if (state.attached && (!state.cascaded || state.hadShadowPass)) {
    let root = group;
    while (root.parent) root = root.parent;
    const cascadeGroup = root.getObjectByName?.('sun-cascades');
    if (cascadeGroup?.userData.invalidate) cascadeGroup.userData.invalidate('all');
    else if (cascadeGroup) {
      for (const light of cascadeGroup.children) if (light.isDirectionalLight) light.shadow.needsUpdate = true;
      settings.impostors.renderer.shadowMap.needsUpdate = true;
    }
  }
  const lastEye = new THREE.Vector3();
  let lastKey;
  // Only trees within one movement margin of the fade edge can change
  // while the normal LOD classification is cached.
  function trimBranches(item, eye, range) {
    const {fringe, crowns, distant} = item;
    let changed = false;
    for (let j = 0; j < fringe.length; j++) {
      const i = fringe[j], k = 4 * i;
      const dx = crowns[k] - eye.x, dy = crowns[k + 1] - eye.y, dz = crowns[k + 2] - eye.z;
      const limit = crowns[k + 3] * range + 0.1;
      const visible = dx * dx + dy * dy + dz * dz <= limit * limit ? 1 : 0;
      if (distant.flags[i] !== visible) {
        distant.flags[i] = visible;
        changed = true;
      }
    }
    if (changed) touch(distant);
  }
  function update(eye, camera) {
    const pxScale = updateFadeUniforms(fade, settings.impostors.renderer, camera);
    const {detailDistance: D, nearBand: nb, band, slack: M, shadowReach} = settings;
    // Ramp after the switch from two levels: the threshold grows from 0, so no tree changes at once.
    const ramp = Math.min(1, (performance.now() - settings.impostors.rampStart) / Math.max(1, settings.rampMs));
    const threshold = settings.threshold * ramp;
    fade.lodThreshold.value = threshold;
    fade.lodNearDistance.value = D;
    fade.lodNearBand.value = nb;
    // The local crown span matches the shader on translated city tiles.
    // Fall back to the full batch for custom camera rigs or scaled groups.
    const m = group.matrixWorld.elements;
    const canTrim = state.cascaded && camera.isPerspectiveCamera && !camera.parent &&
      m[0] === 1 && m[5] === 1 && m[10] === 1 && !(m[1] || m[2] || m[4] || m[6] || m[8] || m[9]);
    const range = canTrim ? lastBranchDistance(pxScale, threshold, fade.lodBand.value) : Infinity;
    const key = [pxScale, D, nb, threshold, band, M, shadowReach, range].join();
    // Every form in this group uses the same eye and detail thresholds.
    if (key === lastKey && lastEye.distanceTo(eye) < M) {
      for (const item of data) if (item.fringe?.length) trimBranches(item, eye, range);
      return;
    }
    lastKey = key;
    lastEye.copy(eye);
    const nearEnd = D + nb / 2 + M, midStart = D - nb / 2 - M;
    const limit = Math.max(nearEnd, midStart);
    const midScale = Math.max(threshold - band / 2, 1e-3), farScale = threshold + band / 2;
    for (const item of data) {
      const {near, impostor, shadow} = item.flags, mid = item.distant.flags;
      const cast = item.distant.cast[0], fringe = item.fringe;
      // The box contains both distance-test points for every tree. Even the
      // tallest crown must be past both fades and the last near shadow.
      const closest = item.bounds.distanceToPoint(eye);
      const span = item.tallest * pxScale;
      const allFar = closest > Math.max(limit, shadowReach, span / midScale + M, span / farScale - M);
      if (allFar && item.allFar) continue;
      item.allFar = allFar;
      // These parts share a tree list but have independent flags. A distant
      // fade crossing does not invalidate branches, sprays or shadow slots.
      let nearChanged = false, midChanged = false, impostorChanged = false, shadowChanged = false;
      if (fringe) fringe.length = 0;
      if (allFar) {
        near.fill(0); mid.fill(0); shadow.fill(0); impostor.fill(1);
        if (fringe) cast.fill(0);
        nearChanged = midChanged = impostorChanged = shadowChanged = true;
      } else {
        const {trees, crowns} = item;
        const checkNear = item.live && closest <= limit;
        for (let i = 0; i < trees.length; i++) {
          let dN = Infinity;
          if (checkNear) {
            const t = trees[i], dx = t.x - eye.x, dz = t.z - eye.z;
            if (Math.abs(dx) <= limit && Math.abs(dz) <= limit) dN = Math.hypot(dx, t.y + 5 - eye.y, dz);
          }
          const dx = crowns[4 * i] - eye.x, dy = crowns[4 * i + 1] - eye.y, dz = crowns[4 * i + 2] - eye.z;
          const dC = Math.sqrt(dx * dx + dy * dy + dz * dz);
          const pixels = crowns[4 * i + 3] * pxScale;
          const isNear = dN <= nearEnd ? 1 : 0;
          const isMid = dN >= midStart && dC <= pixels / midScale + M ? 1 : 0;
          const isImpostor = dC >= pixels / farScale - M ? 1 : 0;
          const isShadow = !isMid && !isNear && dC <= shadowReach ? 1 : 0;
          if (near[i] !== isNear) { near[i] = isNear; nearChanged = true; }
          let visible = isMid;
          if (fringe) {
            if (cast[i] !== isMid) { cast[i] = isMid; midChanged = true; }
            if (isMid) {
              const edge = crowns[4 * i + 3] * range + 0.1;
              if (Math.abs(dC - edge) <= M) fringe.push(i);
              if (dC > edge) visible = 0;
            }
          }
          if (mid[i] !== visible) { mid[i] = visible; midChanged = true; }
          if (impostor[i] !== isImpostor) { impostor[i] = isImpostor; impostorChanged = true; }
          if (shadow[i] !== isShadow) { shadow[i] = isShadow; shadowChanged = true; }
        }
      }
      if (nearChanged && item.branches) { touch(item.branches); touch(item.sprays); }
      if (midChanged) touch(item.distant);
      if (impostorChanged) touch(item.impostor);
      if (shadowChanged) touch(item.shadow);
    }
  }
  return {update, items: data};
}
