// Leaner worker geometry (docs/MUNICIPAL.md, roof geometry budget). Two independent steps on the merged
// batches of one tile, both working on typed arrays so that they run in the tile worker and in Node:
//
//   weldEntries      lossless indexing. A batch is triangle soup (three vertices per triangle) in which every
//                    entry (one footprint part, feature-ranges.js `ends`) owns a contiguous run of triangles.
//                    Vertices that are bit for bit equal in every attribute are stored once per entry; the
//                    triangle order does not change, so `ends` and picking by faceIndex stay valid, and
//                    `vertexEnds` delimits each entry's vertices the way landmark batches do (architecture.js).
//   simplifyEntries  opt-in lossy step for roofs (`info.roofTolerance`, metres): per entry, zero-area triangles
//                    are dropped and the rest is simplified by meshoptimizer with locked borders and an
//                    absolute position error, keeping existing vertices and their attributes.
//
// meshoptimizer's WebAssembly loads asynchronously and only when a scene asks for the simplifier: callers await
// geometryReady() before the first computeTile of a scene whose info.roofTolerance is above zero.

let simplifier = null;
let loading = null;

// Resolves once the simplifier is usable. Rejects (and may be called again) when the module cannot be loaded.
export function geometryReady() {
  loading ??= import('meshoptimizer/simplifier').then(async ({MeshoptSimplifier}) => {
    await MeshoptSimplifier.ready;
    if (!MeshoptSimplifier.supported) throw new Error('WebAssembly is not available for the mesh simplifier');
    simplifier = MeshoptSimplifier;
  }).catch(error => {
    loading = null;
    throw error;
  });
  return loading;
}

export const simplifierReady = () => simplifier !== null;

// The words an attribute is compared by: its raw bits, so that -0, NaN and every float differ exactly as they do
// in memory. `per` is the number of words of one vertex.
function wordsOf({array, itemSize}) {
  const bytes = array.BYTES_PER_ELEMENT * itemSize;
  const Words = bytes % 2 ? Uint8Array : bytes % 4 ? Uint16Array : Uint32Array;
  return {words: new Words(array.buffer, array.byteOffset, array.byteLength / Words.BYTES_PER_ELEMENT), per: bytes / Words.BYTES_PER_ELEMENT};
}

const pow2 = n => 2 ** Math.ceil(Math.log2(Math.max(8, n)));

// attributes: {name: {array, itemSize, ...}} (other fields, such as `normalized`, are carried over), one vertex per `array` row, non-indexed: triangle t has vertices
// 3t..3t+2. ends: cumulative triangle counts per entry. Returns {attributes, index, vertexEnds}: every entry's
// vertices without bit-exact duplicates (in order of first use, never shared between entries), the index of
// the same triangles in the same order, and the cumulative vertex counts per entry. Expanding the result
// (expandIndexed) reproduces the input bit for bit.
export function weldEntries(attributes, ends) {
  const names = Object.keys(attributes);
  const total = ends.length ? ends[ends.length - 1] * 3 : 0;
  for (const name of names) {
    if (attributes[name].array.length !== total * attributes[name].itemSize) {
      throw new Error(`Attribute ${name} does not match the batch's ${total} vertices`);
    }
  }
  const views = names.map(name => wordsOf(attributes[name]));
  let longest = 0;
  for (let e = 0, first = 0; e < ends.length; e++) {
    longest = Math.max(longest, ends[e] * 3 - first);
    first = ends[e] * 3;
  }
  const size = pow2(2 * longest);
  const table = new Int32Array(size), stamp = new Int32Array(size);
  const source = new Uint32Array(total), local = new Uint32Array(total);
  const vertexEnds = new Int32Array(ends.length);
  let unique = 0, first = 0;
  const same = (a, b) => {
    for (const {words, per} of views) {
      for (let k = 0, i = a * per, j = b * per; k < per; k++) if (words[i + k] !== words[j + k]) return false;
    }
    return true;
  };
  for (let e = 0; e < ends.length; e++) {
    const last = ends[e] * 3, base = unique, mark = e + 1;
    const range = pow2(2 * (last - first)) - 1;
    for (let v = first; v < last; v++) {
      let hash = 2166136261;
      for (const {words, per} of views) {
        for (let k = v * per, end = k + per; k < end; k++) hash = Math.imul(hash ^ words[k], 16777619);
      }
      hash ^= hash >>> 15;
      hash = Math.imul(hash, 0x2c1b3c6d);
      hash ^= hash >>> 13;
      let slot = hash & range;
      for (;;) {
        if (stamp[slot] !== mark) {
          stamp[slot] = mark;
          table[slot] = unique;
          source[unique] = v;
          local[v] = unique++ - base;
          break;
        }
        const found = table[slot];
        if (same(source[found], v)) {
          local[v] = found - base;
          break;
        }
        slot = (slot + 1) & range;
      }
    }
    vertexEnds[e] = unique;
    first = last;
  }
  const out = {};
  for (const name of names) {
    const {array, itemSize} = attributes[name];
    const welded = new array.constructor(unique * itemSize);
    for (let u = 0; u < unique; u++) {
      for (let c = 0, from = source[u] * itemSize, to = u * itemSize; c < itemSize; c++) welded[to + c] = array[from + c];
    }
    out[name] = {...attributes[name], array: welded};
  }
  const index = new (unique > 65535 ? Uint32Array : Uint16Array)(total);
  for (let e = 0, v = 0; e < ends.length; e++) {
    const offset = e ? vertexEnds[e - 1] : 0;
    for (const last = ends[e] * 3; v < last; v++) index[v] = local[v] + offset;
  }
  return {attributes: out, index, vertexEnds};
}

// The non-indexed arrays an indexed result stands for (tests, tools): attribute rows in index order.
export function expandIndexed(attributes, index) {
  const out = {};
  for (const [name, {array, itemSize}] of Object.entries(attributes)) {
    const soup = new array.constructor(index.length * itemSize);
    for (let i = 0; i < index.length; i++) {
      for (let c = 0, from = index[i] * itemSize, to = i * itemSize; c < itemSize; c++) soup[to + c] = array[from + c];
    }
    out[name] = {array: soup, itemSize};
  }
  return out;
}

// Triangles of an entry whose area is below this (m^2) have no visible surface: zero-area slivers where the
// roof builder cut a face twice at one point.
export const ZERO_AREA = 1e-8;

// Weight of the vertex normal in the simplification error. Position alone would merge the vertices of smoothly shaded
// hips into far larger triangles whose interpolated normal differs by tens of degrees from the surface (measured on
// Vilnius leaves: p95 30 degrees at 3 cm); with weight 1 the p95 is under 1 degree and p99 under 6.
export const NORMAL_WEIGHT = 1;

// Simplifies each entry of an indexed batch (weldEntries result plus `ends`) by at most `tolerance` metres.
// `positions` names the position attribute; `normals` (name or null) adds a normal attribute to the error at
// `normalWeight` (meshoptimizer simplifyWithAttributes), so that only vertices whose shading would not change
// much are merged. Entry borders (eaves, courtyard edges, anything open) are locked, so every footprint keeps
// its outline exactly; only vertices that exist already are kept. Returns {attributes, index, ends,
// vertexEnds, stats} with the vertices of each entry compacted (order kept) and `ends` rewritten.
export function simplifyEntries({attributes, index, ends, vertexEnds}, tolerance, {positions = 'position', normals = null, normalWeight = NORMAL_WEIGHT} = {}) {
  if (!simplifier) throw new Error('The mesh simplifier is not ready: await geometryReady() before building tiles with a roof tolerance');
  const position = attributes[positions].array;
  const attribute = normals ? attributes[normals].array : null;
  const names = Object.keys(attributes);
  const keptIndex = new Uint32Array(index.length);
  const nextEnds = new Float64Array(ends.length), nextVertexEnds = new Int32Array(ends.length);
  const vertexKeep = new Uint32Array(position.length / 3);
  const stats = {before: index.length / 3, after: 0, zeroArea: 0, verticesBefore: position.length / 3, verticesAfter: 0};
  const weights = [normalWeight, normalWeight, normalWeight];
  let triangle = 0, outTriangles = 0, outVertices = 0;
  for (let e = 0; e < ends.length; e++) {
    const t0 = triangle, t1 = ends[e], v0 = e ? vertexEnds[e - 1] : 0, v1 = vertexEnds[e];
    triangle = t1;
    // Local triangles without zero-area ones.
    const local = new Uint32Array((t1 - t0) * 3);
    let count = 0;
    for (let t = t0; t < t1; t++) {
      const a = index[t * 3] - v0, b = index[t * 3 + 1] - v0, c = index[t * 3 + 2] - v0;
      if (a === b || b === c || a === c) { stats.zeroArea++; continue; }
      const ax = position[(v0 + a) * 3], ay = position[(v0 + a) * 3 + 1], az = position[(v0 + a) * 3 + 2];
      const ux = position[(v0 + b) * 3] - ax, uy = position[(v0 + b) * 3 + 1] - ay, uz = position[(v0 + b) * 3 + 2] - az;
      const vx = position[(v0 + c) * 3] - ax, vy = position[(v0 + c) * 3 + 1] - ay, vz = position[(v0 + c) * 3 + 2] - az;
      const area = 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
      if (area < ZERO_AREA) { stats.zeroArea++; continue; }
      local[count++] = a; local[count++] = b; local[count++] = c;
    }
    let result = local.subarray(0, count);
    if (count >= 12) {
      const flags = ['ErrorAbsolute', 'LockBorder'];
      const [simplified] = attribute
        ? simplifier.simplifyWithAttributes(result, position.subarray(v0 * 3, v1 * 3), 3, attribute.subarray(v0 * 3, v1 * 3), 3, weights, null, 0, tolerance, flags)
        : simplifier.simplify(result, position.subarray(v0 * 3, v1 * 3), 3, 0, tolerance, flags);
      result = simplified;
    }
    // Keep the vertices still used, in their original order.
    const used = vertexKeep.subarray(v0, v1);
    used.fill(0);
    for (let i = 0; i < result.length; i++) used[result[i]] = 1;
    let next = 0;
    for (let v = 0; v < used.length; v++) used[v] = used[v] ? ++next : 0;
    for (let i = 0; i < result.length; i++) keptIndex[outTriangles * 3 + i] = used[result[i]] - 1 + outVertices;
    outTriangles += result.length / 3;
    outVertices += next;
    nextEnds[e] = outTriangles;
    nextVertexEnds[e] = outVertices;
  }
  const out = {};
  for (const name of names) {
    const {array, itemSize} = attributes[name];
    const kept = new array.constructor(outVertices * itemSize);
    let entryStart = 0;
    for (let e = 0; e < ends.length; e++) {
      const v0 = e ? vertexEnds[e - 1] : 0, v1 = vertexEnds[e];
      // vertexKeep still holds the 1-based rank of each kept vertex of this entry.
      for (let v = v0; v < v1; v++) {
        if (!vertexKeep[v]) continue;
        kept.set(array.subarray(v * itemSize, (v + 1) * itemSize), (entryStart + vertexKeep[v] - 1) * itemSize);
      }
      entryStart = nextVertexEnds[e];
    }
    out[name] = {array: kept, itemSize};
  }
  const finalIndex = new (outVertices > 65535 ? Uint32Array : Uint16Array)(outTriangles * 3);
  for (let i = 0; i < finalIndex.length; i++) finalIndex[i] = keptIndex[i];
  stats.after = outTriangles;
  stats.verticesAfter = outVertices;
  return {attributes: out, index: finalIndex, ends: nextEnds, vertexEnds: nextVertexEnds, stats};
}
