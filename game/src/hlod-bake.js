// Baked HLOD parents (docs/MUNICIPAL.md and 3.1). One generator: a parent's worker output is made by
// parentOutput, from its leaves' render files, with the same modules everywhere. At build time
// game/scripts/bake-parents.mjs runs it in Node and writes the output to one binary file per parent; in the
// browser tile-worker.js either decodes that file or, as fallback, runs parentOutput itself (no baked file, a
// different generator, a failed fetch). Both give the same arrays, byte for byte.
//
// What a parent build answers (tile-worker.js): `result` (geometry.js computeTile, plus the coarse light field),
// `slim` (what the main thread keeps of the merged tile) and `parcels` (land-cover polygons). The parcel raster
// is painted with a 2D canvas, so it stays in the browser (OffscreenCanvas in the worker, after decoding).
//
// File format (little endian):
//   bytes 0-7   magic "VTHLOD02" (format 2; files of format 1, "VTHLOD01", are refused and the parent is built at
//               runtime)
//   bytes 8-11  uint32 header length in bytes
//   header      UTF-8 JSON {format, generator, key, arrays, value}; `value` is the parent output with every
//               typed array replaced by {"\u0000": "<type>", a: index into `arrays`}; numbers JSON cannot
//               hold, undefined, Map and Set are tagged the same way (see encodeValue), and the attributes of
//               each mesh by a "geometry" tag (encodeAttributes: unique vertices, an index, derived normals left
//               out). `arrays[i]` is {t: type, n: element count, c: codec, o: byte offset into the body,
//               l: byte length, codec parameters}; the codecs are listed above `candidates`.
//   padding     to a multiple of 8
//   body        one blob per array, each starting at a multiple of 8
// Every step is lossless: decoding gives the parent output bit for bit, and bake-parents.mjs decodes each file it
// writes and compares (firstDifference) before keeping it.
// Decoding writes every array into its own buffer, so the main thread can release them one by one after upload
// (tile-build.js releaseArray) and the memory estimate (tiles.js heapBytes) sees each array as before.
import * as THREE from 'three';
import {MeshoptDecoder} from 'three/addons/libs/meshopt_decoder.module.js';
import {computeTile, tileFrame, mosaicSampler} from './geometry.js';
import {coarseLightField} from './hlod-light.js';
import {terrainParcels} from './land-cover.js';
import {mergeTiles} from './hlod.js';

export const BAKE_FORMAT = 2;
const MAGIC = 'VTHLOD02';
const TAG = '\u0000';
const TYPES = {Float32Array, Float64Array, Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array};

// Keep the source leaf and light profile with the reduced mesh. A pointer hit refines that leaf.
// Leaf-only sections (business_signs) are deliberately absent from the slim parent.
export function slimTile(tile, children = []) {
  const owners = new Map();
  for (const child of children) {
    const key = child.column + ',' + child.row;
    for (const section of ['buildings','geography','vegetation','street_lighting']) {
      for (const feature of child[section] ?? []) owners.set(feature.id,key);
    }
  }
  const ids = list => list?.map(f => [f.id,f.properties?.kind,owners.get(f.id),f.properties?.buildingLight]) ?? null;
  return {
    version: 3, level: tile.level, column: tile.column, row: tile.row, bbox: tile.bbox,
    ids: {buildings: ids(tile.buildings), geography: ids(tile.geography), context: ids(tile.context), vegetation: ids(tile.vegetation)},
    architecture: tile.architecture.map(spec => ({target: spec.target, origin: spec.origin, overlay: spec.overlay})),
    street_lighting: tile.street_lighting.map(f=>({...f,inspectionLeaf:owners.get(f.id)})), street_lighting_context: tile.street_lighting_context,
    deckOutlines: tile.geography.filter(f => f.properties.structure === 'deck-outline' || f.properties.deck_axis),
    terrainMosaic: tile.terrainMosaic,
  };
}

// The worker output of one HLOD parent from its leaves' parsed render files. `info` is hlod.js parentInfo.
// Returns {result, slim, parcels, timings}; result.landCover.raster is left to the caller (a canvas).
export function parentOutput(children, {level, column, row}, info, now = () => performance.now()) {
  const t0 = now();
  const tile = mergeTiles(children, {level, column, row});
  const slim = slimTile(tile, children);
  const t1 = now();
  const result = computeTile(tile, info);
  const t2 = now();
  // A parent's light pools on one coarse field (hlod-light.js), in its local frame.
  if (result.frame.ground) {
    const frame = tileFrame(tile, info);
    const {elevation} = mosaicSampler(tile.terrainMosaic ?? [], frame.unproject, info.datum_m, frame.offset, info.leafSize ?? 500);
    const g = result.frame.ground;
    result.lightField = coarseLightField([...tile.street_lighting, ...tile.street_lighting_context],
      {project: frame.project, elevation, rect: [g.x0, g.z0, g.x1, g.z1], texel: info.dropBelow});
  }
  const parcels = result.landCover ? terrainParcels(tile) : null;
  return {result, slim, parcels, timings: {merge: t1 - t0, compute: t2 - t1, light: now() - t2}};
}

// ------------------------------------------------------------------------------------------------ codec

function isGeometry(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.index !== null) return false;
  const attributes = value.attributes;
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return false;
  const position = attributes.position;
  if (!(position?.array instanceof Float32Array) || position.itemSize !== 3) return false;
  const count = position.array.length / 3;
  if (count < 48 || count % 3) return false;
  for (const [name, attribute] of Object.entries(attributes)) {
    if (!attribute || Object.keys(attribute).join() !== 'array,itemSize,normalized') return false;
    const {array, itemSize, normalized} = attribute;
    if (!ArrayBuffer.isView(array) || !TYPES[array.constructor.name] || !Number.isInteger(itemSize) || itemSize < 1) return false;
    if (typeof normalized !== 'boolean' || array.length !== count * itemSize || array.constructor === Float64Array) return false;
    if (name === 'normal' && !(array instanceof Float32Array && itemSize === 3)) return false;
  }
  return true;
}

// How often each typed array is referenced; a geometry whose arrays are referenced elsewhere is stored as is.
function countArrays(value, counts = new Map(), seen = new Set()) {
  if (ArrayBuffer.isView(value)) counts.set(value, (counts.get(value) ?? 0) + 1);
  else if (value && typeof value === 'object') {
    if (seen.has(value)) return counts;
    seen.add(value);
    for (const item of value instanceof Map || value instanceof Set ? [...value] : Array.isArray(value) ? value : Object.values(value)) {
      countArrays(item, counts, seen);
    }
  }
  return counts;
}

// The normals geometry.js and building-fabric.js write before their overrides: three's computeVertexNormals of a
// non-indexed geometry (each vertex gets its triangle's face normal, normalised). Used by the encoder to find the
// vertices whose stored normal is something else and by the decoder to rebuild the rest.
export function faceNormals(position) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
  geometry.computeVertexNormals();
  return geometry.getAttribute('normal').array;
}

// Bits of vertex v of each attribute as a string key (exact: bit patterns, NaN and -0 included).
function vertexKey(views, v, buffer) {
  buffer.length = 0;
  for (const {codes, per} of views) for (let k = v * per, end = k + per; k < end; k++) buffer.push(codes[k]);
  return String.fromCharCode.apply(null, buffer);
}

function codesOf(array, itemSize) {
  const bytes = array.BYTES_PER_ELEMENT * itemSize;
  const Codes = bytes % 2 ? Uint8Array : Uint16Array;
  return {codes: new Codes(array.buffer, array.byteOffset, array.byteLength / Codes.BYTES_PER_ELEMENT), per: bytes / Codes.BYTES_PER_ELEMENT};
}

// A geometry of geometry.js packGeometry, non-indexed (every HLOD mesh is), as
// {"\u0000": "geometry", count, names, items, normal, index, streams}: identical vertices (all attributes, bit for bit)
// are stored once and addressed by `index`; normals equal to the face normal of their triangle are left out and
// recomputed on decoding (faceNormals), the others are stored per unique vertex (`normal.flags`, `normal.values`).
// Decoding expands every attribute back to the same non-indexed arrays.
function encodeAttributes(attributes, arrays, seen, options) {
  const names = Object.keys(attributes);
  const position = attributes.position.array, count = position.length / 3;
  const normal = options.normals !== false && attributes.normal ? attributes.normal.array : null;
  let exception = null;
  if (normal) {
    const face = new Uint32Array(faceNormals(position).buffer);
    const stored = new Uint32Array(normal.buffer, normal.byteOffset, normal.length);
    exception = new Uint8Array(count);
    for (let v = 0; v < count; v++) {
      const k = 3 * v;
      if (face[k] !== stored[k] || face[k + 1] !== stored[k + 1] || face[k + 2] !== stored[k + 2]) exception[v] = 1;
    }
  }
  const streams = names.filter(name => !(normal && name === 'normal'));
  let index = null, first = null;
  if (options.index !== false) {
    const views = streams.map(name => codesOf(attributes[name].array, attributes[name].itemSize));
    if (normal) {
      // The normal is part of a vertex only where it is stored (exception); elsewhere it is the face normal.
      const codes = new Uint16Array(count * 7);
      const bits = new Uint16Array(normal.buffer, normal.byteOffset, normal.length * 2);
      for (let v = 0; v < count; v++) {
        if (!exception[v]) continue;
        codes[7 * v] = 1;
        codes.set(bits.subarray(6 * v, 6 * v + 6), 7 * v + 1);
      }
      views.push({codes, per: 7});
    }
    const unique = new Map(), buffer = [];
    index = new Uint32Array(count);
    first = [];
    for (let v = 0; v < count; v++) {
      const key = vertexKey(views, v, buffer);
      let at = unique.get(key);
      if (at === undefined) {
        at = first.length;
        first.push(v);
        unique.set(key, at);
      }
      index[v] = at;
    }
  }
  const pick = (array, itemSize) => {
    if (!first) return array;
    const out = new array.constructor(first.length * itemSize);
    first.forEach((v, i) => {
      for (let k = 0; k < itemSize; k++) out[i * itemSize + k] = array[v * itemSize + k];
    });
    return out;
  };
  const ref = (array, hint) => {
    arrays.push(array);
    options.hints.set(array, hint);
    return arrays.length - 1;
  };
  const out = {[TAG]: 'geometry', count, names, items: names.map(name => [attributes[name].itemSize, attributes[name].normalized])};
  out.streams = streams.map(name => ref(pick(attributes[name].array, attributes[name].itemSize), {width: attributes[name].itemSize}));
  if (index) out.index = ref(index, {index: true});
  if (normal) {
    const flags = pick(exception, 1);
    const values = [];
    flags.forEach((flag, i) => {
      const v = first ? first[i] : i;
      if (flag) for (let k = 0; k < 3; k++) values.push(normal[3 * v + k]);
    });
    out.normal = {flags: ref(flags, {}), values: ref(Float32Array.from(values), {width: 3})};
  }
  return out;
}

function encodeValue(value, arrays, seen, options) {
  if (ArrayBuffer.isView(value)) {
    const type = value.constructor.name;
    if (!TYPES[type]) throw new Error(`Cannot bake ${type}`);
    if (!seen.has(value)) {
      seen.set(value, arrays.length);
      arrays.push(value);
    }
    return {[TAG]: type, a: seen.get(value)};
  }
  if (value === undefined) return {[TAG]: 'undefined'};
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return {[TAG]: 'NaN'};
    if (value === Infinity) return {[TAG]: 'Infinity'};
    if (value === -Infinity) return {[TAG]: '-Infinity'};
    if (Object.is(value, -0)) return {[TAG]: '-0'};
    return value;
  }
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map(item => encodeValue(item, arrays, seen, options));
  if (value instanceof Map) return {[TAG]: 'Map', v: [...value].map(entry => encodeValue(entry, arrays, seen, options))};
  if (value instanceof Set) return {[TAG]: 'Set', v: [...value].map(item => encodeValue(item, arrays, seen, options))};
  if (typeof value === 'object') {
    if (value instanceof ArrayBuffer || value instanceof Date || value instanceof RegExp) throw new Error(`Cannot bake ${value.constructor.name}`);
    const geometry = options.geometry !== false && isGeometry(value)
      && Object.values(value.attributes).every(({array}) => options.counts.get(array) === 1);
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === TAG) throw new Error('Reserved key in baked value');
      out[key] = geometry && key === 'attributes' ? encodeAttributes(item, arrays, seen, options) : encodeValue(item, arrays, seen, options);
    }
    return out;
  }
  throw new Error(`Cannot bake a ${typeof value}`);
}

const align = n => Math.ceil(n / 8) * 8;
const bytesOf = array => new Uint8Array(array.buffer, array.byteOffset, array.byteLength);

// Integer view of an array's bytes (bit patterns compare exactly, NaN and -0 included) and its elements per
// array element.
function bitsOf(array) {
  const size = array.BYTES_PER_ELEMENT;
  const Bits = size === 1 ? Uint8Array : size === 2 ? Uint16Array : Uint32Array;
  return {bits: new Bits(array.buffer, array.byteOffset, array.byteLength / Bits.BYTES_PER_ELEMENT), per: size === 8 ? 2 : 1};
}

// Number of runs of equal `width`-element tuples, or Infinity when the length is not a multiple of width.
function countRuns(bits, width) {
  if (bits.length % width) return Infinity;
  let runs = bits.length ? 1 : 0;
  for (let i = width; i < bits.length; i += width) {
    for (let k = 0; k < width; k++) {
      if (bits[i + k] !== bits[i - width + k]) {
        runs++;
        break;
      }
    }
  }
  return runs;
}

// ---- array codecs. Each turns a typed array into one blob and back, bit for bit. The encoder tries the codecs
// that apply to an array and keeps the one whose blob `measure` (bake-parents.mjs: its gzip size) finds smallest.
//   raw      the bytes
//   runs     {w, r}: r tuples of w elements, then r uint32 repeat counts (colours, flat normals, empty texels)
//   planar   {s, h}: element k of every s-tuple together (matrices, colours), h: and then byte k of every element
//   palette  {w, k, i}: k distinct w-tuples, then one i-byte palette index per tuple (vertex colours, layers)
//   meshopt  {s}: meshoptimizer vertex codec (version 0, decoded by three's meshopt_decoder), s bytes per vertex,
//            in chunks of CHUNK vertices so a decoder never needs more than a few MB of WebAssembly memory
//   mindex   meshoptimizer index sequence codec (keeps the order; the triangle codec may rotate a triangle's
//            corners, which would reorder the expanded vertices) of a Uint32 index, in chunks of 3 * CHUNK
const CHUNK = 1 << 16;

function runsBlob(array, width) {
  const {bits, per} = bitsOf(array);
  const w = width * per;
  const tuples = [], counts = [];
  for (let i = 0; i < bits.length; i += w) {
    let same = tuples.length > 0;
    if (same) for (let k = 0; k < w; k++) if (bits[i + k] !== bits[i - w + k]) { same = false; break; }
    if (same) counts[counts.length - 1]++;
    else {
      tuples.push(i);
      counts.push(1);
    }
  }
  const valueBytes = tuples.length * w * bits.BYTES_PER_ELEMENT;
  const out = new Uint8Array(align(valueBytes) + counts.length * 4);
  const values = new bits.constructor(out.buffer, 0, tuples.length * w);
  tuples.forEach((start, t) => values.set(bits.subarray(start, start + w), t * w));
  new Uint32Array(out.buffer, align(valueBytes), counts.length).set(counts);
  return {entry: {c: 'runs', w: width, r: tuples.length}, blob: out};
}

function planarBlob(array, stride, shuffle) {
  const n = array.length / stride;
  const planar = new array.constructor(array.length);
  for (let i = 0; i < n; i++) for (let k = 0; k < stride; k++) planar[k * n + i] = array[i * stride + k];
  let blob = bytesOf(planar);
  if (shuffle) {
    const size = array.BYTES_PER_ELEMENT, m = array.length, out = new Uint8Array(blob.length);
    for (let i = 0; i < m; i++) for (let b = 0; b < size; b++) out[b * m + i] = blob[i * size + b];
    blob = out;
  }
  return {entry: {c: 'planar', s: stride, h: shuffle ? 1 : 0}, blob};
}

function paletteBlob(array, width) {
  const {bits, per} = bitsOf(array);
  const w = width * per, tuples = bits.length / w;
  const seen = new Map(), palette = [], index = [];
  for (let t = 0; t < tuples; t++) {
    let key = '';
    for (let k = 0; k < w; k++) key += bits[t * w + k] + ',';
    let at = seen.get(key);
    if (at === undefined) {
      if (palette.length / w >= 65536) return null;
      at = palette.length / w;
      seen.set(key, at);
      for (let k = 0; k < w; k++) palette.push(bits[t * w + k]);
    }
    index.push(at);
  }
  const size = palette.length / w <= 256 ? 1 : 2;
  const paletteBytes = palette.length * bits.BYTES_PER_ELEMENT;
  const out = new Uint8Array(align(paletteBytes) + index.length * size);
  new bits.constructor(out.buffer, 0, palette.length).set(palette);
  new (size === 1 ? Uint8Array : Uint16Array)(out.buffer, align(paletteBytes), index.length).set(index);
  return {entry: {c: 'palette', w: width, k: palette.length / w, i: size}, blob: out};
}

// Chunks [length uint32 x chunks, then the chunks]; `encode(first, count)` encodes one chunk.
function chunked(total, size, encode) {
  const parts = [];
  for (let first = 0; first < total; first += size) parts.push(encode(first, Math.min(size, total - first)));
  const out = new Uint8Array(4 * parts.length + parts.reduce((sum, part) => sum + part.length, 0));
  const lengths = new Uint32Array(out.buffer, 0, parts.length);
  let at = 4 * parts.length;
  parts.forEach((part, i) => {
    lengths[i] = part.length;
    out.set(part, at);
    at += part.length;
  });
  return out;
}

function meshoptBlob(array, width, encoder) {
  const stride = width * array.BYTES_PER_ELEMENT, bytes = bytesOf(array), vertices = array.length / width;
  const blob = chunked(vertices, CHUNK, (first, count) =>
    encoder.encodeVertexBufferLevel(bytes.slice(first * stride, (first + count) * stride), count, stride, 2, 0));
  return {entry: {c: 'meshopt', s: stride}, blob};
}

function mindexBlob(index, encoder) {
  const blob = chunked(index.length, 3 * CHUNK, (first, count) =>
    encoder.encodeIndexSequence(bytesOf(index.slice(first, first + count)), count, 4));
  return {entry: {c: 'mindex'}, blob};
}

function candidates(array, hint = {}, encoder) {
  const out = [{entry: {c: 'raw'}, blob: bytesOf(array)}];
  if (array.length < 64) return out;
  const {bits, per} = bitsOf(array);
  let best = null;
  for (const width of [1, 2, 3, 4]) {
    const runs = countRuns(bits, width * per);
    const bytes = runs * (width * array.BYTES_PER_ELEMENT + 4);
    if (!best || bytes < best.bytes) best = {width, bytes};
  }
  if (best.bytes < 0.75 * array.byteLength) out.push(runsBlob(array, best.width));
  if (hint.index && encoder && array instanceof Uint32Array) out.push(mindexBlob(array, encoder));
  const width = hint.width;
  if (width && array.length >= 256) {
    const palette = paletteBlob(array, width);
    if (palette) out.push(palette);
    if (encoder && (width * array.BYTES_PER_ELEMENT) % 4 === 0 && width * array.BYTES_PER_ELEMENT <= 256) out.push(meshoptBlob(array, width, encoder));
  }
  if (array.length >= 1024 && array.BYTES_PER_ELEMENT === 8) {
    for (const stride of [1, 3, 16]) {
      if (array.length % stride) continue;
      if (stride > 1) out.push(planarBlob(array, stride, false));
      out.push(planarBlob(array, stride, true));
    }
  }
  return out;
}

// value: what parentOutput returns (or any structured-clonable value of plain data and typed arrays).
// options: {generator, key, encoder (meshoptimizer's MeshoptEncoder, ready; without it the meshopt codecs are
// not used), measure(bytes) -> size to minimise (default: length); for measurements, geometry/normals/index: false
// leave a step out and codecs: [names] limits the codecs}. Returns a Uint8Array.
export function encodeBaked(value, {generator = null, key = null, encoder = null, measure = bytes => bytes.length, ...steps} = {}) {
  const arrays = [];
  const options = {...steps, hints: new Map(), counts: steps.geometry === false ? null : countArrays(value)};
  const tree = encodeValue(value, arrays, new Map(), options);
  let offset = 0;
  const blobs = [];
  const table = arrays.map(array => {
    // A local preview stores raw arrays. Avoid computing and then discarding
    // run lengths and planar deltas for every tree transform.
    const choices = steps.codecs?.length === 0 ? [{entry: {c: 'raw'}, blob: bytesOf(array)}]
      : candidates(array, options.hints.get(array), encoder);
    const usable = steps.codecs ? choices.filter(({entry}) => entry.c === 'raw' || steps.codecs.includes(entry.c)) : choices;
    let chosen = usable[0], size = usable.length > 1 ? measure(usable[0].blob) : 0;
    for (const choice of usable.slice(1)) {
      const s = measure(choice.blob);
      if (s < size) {
        chosen = choice;
        size = s;
      }
    }
    const entry = {t: array.constructor.name, n: array.length, ...chosen.entry, o: offset, l: chosen.blob.length};
    blobs.push(chosen.blob);
    offset = align(offset + chosen.blob.length);
    return entry;
  });
  const header = new TextEncoder().encode(JSON.stringify({format: BAKE_FORMAT, generator, key, arrays: table, value: tree}));
  const start = align(12 + header.length);
  const out = new Uint8Array(start + offset);
  for (let i = 0; i < 8; i++) out[i] = MAGIC.charCodeAt(i);
  new DataView(out.buffer).setUint32(8, header.length, true);
  out.set(header, 12);
  blobs.forEach((blob, i) => out.set(blob, start + table[i].o));
  return out;
}

// The header alone ({format, generator, key, arrays}), e.g. to check a file without decoding its arrays. A file of
// another format (an older magic) is refused with its format number, so the caller builds the parent at runtime.
export function bakedHeader(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const magic = String.fromCharCode(...view.subarray(0, 8));
  if (!magic.startsWith('VTHLOD')) throw new Error('Not a baked HLOD parent');
  if (magic !== MAGIC) throw new Error(`Baked parent format ${Number(magic.slice(6))}, expected ${BAKE_FORMAT}`);
  const length = new DataView(view.buffer, view.byteOffset, view.byteLength).getUint32(8, true);
  return {length, header: JSON.parse(new TextDecoder().decode(view.subarray(12, 12 + length)))};
}

function unchunk(blob, total, size, decode) {
  const parts = Math.ceil(total / size);
  const lengths = new Uint32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + 4 * parts));
  let at = 4 * parts;
  for (let p = 0; p < parts; p++) {
    const first = p * size;
    decode(first, Math.min(size, total - first), blob.subarray(at, at + lengths[p]));
    at += lengths[p];
  }
}

function decodeArray(entry, view) {
  const Type = TYPES[entry.t];
  const out = new Type(entry.n);
  const blob = view.subarray(entry.o, entry.o + entry.l);
  const bytes = bytesOf(out);
  switch (entry.c) {
    case 'raw':
      bytes.set(blob);
      return out;
    case 'runs': {
      const {bits, per} = bitsOf(out);
      const w = entry.w * per;
      const values = new bits.constructor(blob.buffer.slice(blob.byteOffset, blob.byteOffset + entry.r * w * bits.BYTES_PER_ELEMENT));
      const countsAt = blob.byteOffset + align(values.byteLength);
      const counts = new Uint32Array(blob.buffer.slice(countsAt, countsAt + entry.r * 4));
      let at = 0;
      for (let r = 0; r < entry.r; r++) {
        const base = r * w;
        for (let n = counts[r]; n > 0; n--) for (let k = 0; k < w; k++) bits[at++] = values[base + k];
      }
      return out;
    }
    case 'planar': {
      let planarBytes = blob;
      if (entry.h) {
        const size = Type.BYTES_PER_ELEMENT, m = entry.n;
        planarBytes = new Uint8Array(blob.length);
        for (let i = 0; i < m; i++) for (let b = 0; b < size; b++) planarBytes[i * size + b] = blob[b * m + i];
      }
      const planar = new Type(planarBytes.buffer.slice(planarBytes.byteOffset, planarBytes.byteOffset + planarBytes.length));
      const s = entry.s, n = entry.n / s;
      for (let i = 0; i < n; i++) for (let k = 0; k < s; k++) out[i * s + k] = planar[k * n + i];
      return out;
    }
    case 'palette': {
      const {bits, per} = bitsOf(out);
      const w = entry.w * per;
      const palette = new bits.constructor(blob.buffer.slice(blob.byteOffset, blob.byteOffset + entry.k * w * bits.BYTES_PER_ELEMENT));
      const indexAt = blob.byteOffset + align(palette.byteLength), tuples = bits.length / w;
      const index = new (entry.i === 1 ? Uint8Array : Uint16Array)(blob.buffer.slice(indexAt, indexAt + tuples * entry.i));
      for (let t = 0; t < tuples; t++) {
        const base = index[t] * w;
        for (let k = 0; k < w; k++) bits[t * w + k] = palette[base + k];
      }
      return out;
    }
    case 'meshopt': {
      const stride = entry.s;
      unchunk(blob, bytes.length / stride, CHUNK, (first, count, part) =>
        MeshoptDecoder.decodeVertexBuffer(bytes.subarray(first * stride, (first + count) * stride), count, stride, part));
      return out;
    }
    case 'mindex':
      unchunk(blob, entry.n, 3 * CHUNK, (first, count, part) =>
        MeshoptDecoder.decodeIndexSequence(bytes.subarray(first * 4, (first + count) * 4), count, 4, part));
      return out;
    default:
      throw new Error(`Unknown baked codec ${entry.c}`);
  }
}

function decodeAttributes(tag, arrays) {
  const {count, names, items} = tag;
  const index = tag.index === undefined ? null : arrays[tag.index];
  const expand = (unique, itemSize) => {
    if (!index) return unique;
    const out = new unique.constructor(count * itemSize);
    for (let v = 0; v < count; v++) {
      const from = index[v] * itemSize, to = v * itemSize;
      for (let k = 0; k < itemSize; k++) out[to + k] = unique[from + k];
    }
    return out;
  };
  const attributes = {};
  let stream = 0;
  names.forEach((name, i) => {
    const [itemSize, normalized] = items[i];
    if (name === 'normal' && tag.normal) {
      attributes[name] = {array: null, itemSize, normalized};
      return;
    }
    attributes[name] = {array: expand(arrays[tag.streams[stream++]], itemSize), itemSize, normalized};
  });
  if (tag.normal) {
    const normal = faceNormals(attributes.position.array);
    const flags = arrays[tag.normal.flags], values = arrays[tag.normal.values];
    const slot = new Int32Array(flags.length);
    for (let u = 0, next = 0; u < flags.length; u++) slot[u] = flags[u] ? next++ : -1;
    for (let v = 0; v < count; v++) {
      const at = slot[index ? index[v] : v];
      if (at >= 0) normal.set(values.subarray(3 * at, 3 * at + 3), 3 * v);
    }
    attributes.normal.array = normal;
  }
  return attributes;
}

// bytes: ArrayBuffer or Uint8Array of a baked file. `generator`: the generator hash this viewer was built with;
// a file baked by another generator (or another format) is refused (thrown), so the caller builds the parent at
// runtime instead. Asynchronous because the meshoptimizer decoder (WebAssembly) may have to start first.
export async function decodeBaked(bytes, {generator, key} = {}) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const {length, header} = bakedHeader(view);
  if (header.format !== BAKE_FORMAT) throw new Error(`Baked parent format ${header.format}, expected ${BAKE_FORMAT}`);
  if (generator !== undefined && header.generator !== generator) {
    throw new Error(`Baked parent generator ${header.generator} does not match this viewer (${generator})`);
  }
  if (key !== undefined && header.key !== key) throw new Error('Baked parent inputs do not match the requested tile');
  if (header.arrays.some(entry => entry.c === 'meshopt' || entry.c === 'mindex')) await MeshoptDecoder.ready;
  const body = view.subarray(align(12 + length));
  // Each array is decoded into its own buffer (see the note at the top).
  const arrays = header.arrays.map(entry => decodeArray(entry, body));
  const visit = value => {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) value[i] = visit(value[i]);
      return value;
    }
    if (value === null || typeof value !== 'object') return value;
    const tag = value[TAG];
    if (tag !== undefined) {
      if (TYPES[tag]) return arrays[value.a];
      switch (tag) {
        case 'undefined': return undefined;
        case 'NaN': return NaN;
        case 'Infinity': return Infinity;
        case '-Infinity': return -Infinity;
        case '-0': return -0;
        case 'Map': return new Map(value.v.map(visit));
        case 'Set': return new Set(value.v.map(visit));
        case 'geometry': return decodeAttributes(value, arrays);
        default: throw new Error(`Unknown baked tag ${tag}`);
      }
    }
    for (const key in value) value[key] = visit(value[key]);
    return value;
  };
  return {generator: header.generator, key: header.key, value: visit(header.value)};
}

// Whether two values are the same, typed arrays bit for bit (bake-parents.mjs checks every file it writes).
// Returns null or the path of the first difference.
export function firstDifference(a, b, path = '') {
  if (ArrayBuffer.isView(a) || ArrayBuffer.isView(b)) {
    if (!ArrayBuffer.isView(a) || !ArrayBuffer.isView(b) || a.constructor !== b.constructor || a.length !== b.length) return path;
    const x = bytesOf(a), y = bytesOf(b);
    for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return `${path}[byte ${i}]`;
    return null;
  }
  if (a instanceof Map || a instanceof Set) {
    if (!(b instanceof a.constructor)) return path;
    return firstDifference([...a], [...b], path);
  }
  if (a && typeof a === 'object') {
    if (!b || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return path;
    const keys = Object.keys(a);
    if (keys.join('\u0001') !== Object.keys(b).join('\u0001')) return `${path}{keys}`;
    for (const key of keys) {
      const found = firstDifference(a[key], b[key], `${path}.${key}`);
      if (found !== null) return found;
    }
    return null;
  }
  return Object.is(a, b) ? null : path;
}
