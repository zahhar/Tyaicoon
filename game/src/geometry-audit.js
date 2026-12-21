// SPDX-License-Identifier: GPL-3.0-or-later
// Geometry audit (docs/GEOMETRY-AUDIT.md): where a tile's triangles go, how big they are on the screen and how much
// of that is redundant. Pure ES module, no three.js: it reads the plain packed geometry that computeTile
// (geometry.js) returns from a worker, `{attributes: {position: {array, itemSize}, ...}, index}`, indexed or
// not. The simplifier (meshoptimizer's MeshoptSimplifier, already ready) is injected, so browser builds
// that never audit do not load it.
//
// The checks follow the usual best-practice ladder; every finding names its rung:
//   1. index and weld          2. remove degenerate triangles       3. simplify within a screen-space error
//   (locked borders)           4. LOD / impostors by projected size   5. quantise attributes
//   6. budgets in CI (DEFAULT_BUDGETS, game/scripts/check-triangles.mjs --strict)
import {untieredItem} from './landmark-tiers.js';

// --- Constants ----------------------------------------------------------------------------------------

// Triangles of an instanced thing, per instance. Instanced content is not in the position arrays, so it is
// estimated from these figures. Tree figures: building each form's recipe in Node (vegetation.js
// vegetationResources().recipe) gives a scaffold of 650 triangles, near sprays 427, far (mid) sprays 155; the
// trunk stem is a 7-sided cylinder, 28; the impostor is a quad, 2. So near = 650 + 427 + 28, mid = 155 + 28.
// These are the figures of a live broadleaf or conifer form: a dead tree has no crown (about 680 near), a
// stump is only a trunk, so the table is an upper bound per tree. A paving pit (12) is not counted.
// Near trees are drawn within the profile's detail radius (70 m default, 45 m high-pixel-ratio phones,
// 30 m lowest, vegetation.js detailDistance and device-profile.js treeDetailMetres), mid trees out to the impostor
// switch, impostors beyond it; the frame mode of check-triangles.mjs measures what is really drawn.
// Furniture figures follow street-space.js streetInstanceGeometry: a unit box (12) by default, a plane for
// a sign face (2), a 8 x 6 sphere for a signal lens (80) and transport-stops.js stopGeometry, an extruded arch
// (measured: 100) for the stop vault and rib.
export const INSTANCE_TRIANGLES = Object.freeze({
  tree: Object.freeze({near: 1105, mid: 183, impostor: 2}),
  furniture: Object.freeze({default: 12, signalLens: 80, stopVault: 100, stopRib: 100, facePrefix: 2}),
});

export function furnitureTriangles(kind) {
  const table = INSTANCE_TRIANGLES.furniture;
  if (kind.startsWith('face:')) return table.facePrefix;
  return table[kind] ?? table.default;
}

// Budgets (docs/GEOMETRY-AUDIT.md). A finding is raised when a measured value crosses its threshold; a budget
// can be overridden per run (check-triangles.mjs --budget key=value). Share values are 0..1.
export const DEFAULT_BUDGETS = Object.freeze({
  // Rung 1: a category stored as triangle soup that indexing would shrink by this share and at least this much.
  indexSavingShare: 0.15,
  indexSavingMinBytes: 1 << 20,
  // Rung 2: degenerate triangles (area under 1e-8 m2) as a share of a category.
  degenerateShare: 0.0005,
  degenerateMinTriangles: 100,
  // Rung 3: triangles that simplification would remove at 1 mm (lossless redundancy), and at half a pixel at a view.
  losslessShare: 0.05,
  viewShare: 0.25,
  reducibleMinTriangles: 10000,
  // Rung 4: triangles under one pixel at a review view.
  subPixelShare: 0.3,
  subPixelMinTriangles: 20000,
  // Rung 4, instanced: trees drawn all at near level would exceed this multiple of the static triangles.
  treeNearOverStatic: 1,
  // Rung 5: attributes that a quantised layout would shrink by this share and at least this much.
  quantiseShare: 0.2,
  quantiseMinBytes: 1 << 20,
  // Rung 6: per leaf. Vertices and MB are the phone budget of game/scripts/tile-budget.mjs (BUDGET); the triangle
  // limit is a working figure to tune against measured frame times, not a measured limit.
  leafVertices: 600000,
  leafMegabytes: 30,
  leafTriangles: 300000,
});

export const DEGENERATE_AREA_M2 = 1e-8;

// Compact bytes per vertex a quantised layout would use, per attribute (Int8/Int16 octahedral normals, Uint8
// colours, half-float or Uint16 uvs, Uint8 layer). Attributes not listed are left alone.
export const QUANTISED_BYTES = Object.freeze({normal: 4, color: 4, uv: 4, fabricLayer: 1});

// Review views. {name, distance (m), tilt (deg), heightPx, fovDeg = 42}.
// tilt is the polar angle of the camera offset measured from straight up (camera-math.js: 0 = top-down, 90 =
// horizon), the same as experience.home.tilt_deg, so a tilt of 55 looks 35 degrees below the horizontal.
export const DEFAULT_FOV_DEG = 42;
const HEADINGS = 8;

// Pixels per metre of a surface facing the camera at the look-at distance:
//   pxPerM = (heightPx / 2) / (tan(fov / 2) * distance)
// Perspective foreshortening away from the view centre is ignored: nearer content is bigger, farther smaller.
export function pixelsPerMetre(view) {
  const fov = (view.fovDeg ?? DEFAULT_FOV_DEG) * Math.PI / 180;
  return (view.heightPx / 2) / (Math.tan(fov / 2) * view.distance);
}

// Projected area of one triangle in px2 at a view:  area_m2 * pxPerM^2 * mean over 8 headings of |n . v|,
// where n is the unit face normal (y up) and v the unit viewing direction
// v = (sin(tilt) cos(h), -cos(tilt), sin(tilt) sin(h)), h = k * 45 degrees. The average over headings makes the figure
// independent of which way the player has turned the camera. A roof that faces straight up has
// |n . v| = cos(tilt), a wall at the horizon sin(tilt) / pi * 2 on average.
export function projectedPixelArea(areaM2, normal, view) {
  return areaM2 * pixelsPerMetre(view) ** 2 * headingMeanDot(normal[0], normal[1], normal[2], viewBasis(view));
}

function viewBasis(view) {
  const tilt = view.tilt * Math.PI / 180;
  const cos = new Float64Array(HEADINGS), sin = new Float64Array(HEADINGS);
  for (let k = 0; k < HEADINGS; k++) { cos[k] = Math.cos(k * 2 * Math.PI / HEADINGS); sin[k] = Math.sin(k * 2 * Math.PI / HEADINGS); }
  return {vy: -Math.cos(tilt), h: Math.sin(tilt), cos, sin};
}

function headingMeanDot(nx, ny, nz, {vy, h, cos, sin}) {
  const base = ny * vy;
  let sum = 0;
  for (let k = 0; k < HEADINGS; k++) sum += Math.abs(base + h * (nx * cos[k] + nz * sin[k]));
  return sum / HEADINGS;
}

// --- Histograms -----------------------------------------------------------------------------------------

// Triangle area in m2, one bucket per decade: label '1e-8' holds [1e-8, 1e-7), the first bucket everything
// below 1e-8 (degenerate), the last 1e4 and up.
export const AREA_BUCKETS = Object.freeze(['<1e-8', '1e-8', '1e-7', '1e-6', '1e-5', '1e-4', '1e-3', '1e-2', '1e-1', '1', '10', '100', '1e3', '>=1e4']);
function areaBucket(area) {
  if (area < 1e-8) return 0;
  if (area >= 1e4) return AREA_BUCKETS.length - 1;
  return Math.min(AREA_BUCKETS.length - 2, Math.max(1, Math.floor(Math.log10(area)) + 9));
}

// Projected area in px2, a quarter decade per bucket from 1e-4 (bucket 0 also holds smaller) to 1e6: the exact
// shares under 1 px2 and 4 px2 are counted separately, the median is interpolated inside its bucket.
const PX_FIRST_EXP = -4, PX_PER_DECADE = 4, PX_BUCKETS = 40;
function pixelBucket(px) {
  if (!(px > 1e-4)) return 0;
  return Math.min(PX_BUCKETS - 1, Math.floor((Math.log10(px) - PX_FIRST_EXP) * PX_PER_DECADE));
}
function histogramMedian(counts, total) {
  if (!total) return 0;
  let seen = 0;
  for (let i = 0; i < counts.length; i++) {
    if (seen + counts[i] >= total / 2) {
      const low = 10 ** (PX_FIRST_EXP + i / PX_PER_DECADE), fraction = counts[i] ? (total / 2 - seen) / counts[i] : 0;
      return low * 10 ** (fraction / PX_PER_DECADE);
    }
    seen += counts[i];
  }
  return 10 ** (PX_FIRST_EXP + counts.length / PX_PER_DECADE);
}

// Triangle area in m2 in a quarter decade per bucket from 1e-6 (bucket 0 also holds smaller) to 1e4, for the median
// triangle area of a group.
const AREA_FIRST_EXP = -6, AREA_BUCKETS_PER_DECADE = 4, AREA_QUARTER_BUCKETS = 40;
function areaQuarterBucket(area) {
  if (!(area > 1e-6)) return 0;
  return Math.min(AREA_QUARTER_BUCKETS - 1, Math.floor((Math.log10(area) - AREA_FIRST_EXP) * AREA_BUCKETS_PER_DECADE));
}
function areaQuarterMedian(counts, total) {
  if (!total) return 0;
  let seen = 0;
  for (let i = 0; i < counts.length; i++) {
    if (seen + counts[i] >= total / 2) {
      const low = 10 ** (AREA_FIRST_EXP + i / AREA_BUCKETS_PER_DECADE), fraction = counts[i] ? (total / 2 - seen) / counts[i] : 0;
      return low * 10 ** (fraction / AREA_BUCKETS_PER_DECADE);
    }
    seen += counts[i];
  }
  return 10 ** (AREA_FIRST_EXP + counts.length / AREA_BUCKETS_PER_DECADE);
}

// Distance sweep views (see sweepViews) carry this prefix. They count triangles under 1 px2 and 4 px2 only (no
// histogram, no median) and never appear in the review tables or raise findings.
export const SWEEP_PREFIX = 'sweep:';
export const isSweepView = name => String(name).startsWith(SWEEP_PREFIX);

// --- Vertex layout and welding ----------------------------------------------------------------------------

function floatArray(array) {
  return array instanceof Float32Array || array instanceof Float64Array;
}

function layoutOf(pack) {
  const position = pack.attributes?.position;
  if (!position || position.itemSize !== 3 || !floatArray(position.array)) {
    throw new Error('geometry-audit: expects a float position attribute with itemSize 3 (dequantise first)');
  }
  const parts = [];
  let bytesPerVertex = 0;
  for (const [name, attribute] of Object.entries(pack.attributes)) {
    const {array, itemSize} = attribute;
    const stride = itemSize * array.BYTES_PER_ELEMENT;
    parts.push({name, bytes: new Uint8Array(array.buffer, array.byteOffset, array.byteLength), stride, array, itemSize, normalized: Boolean(attribute.normalized)});
    bytesPerVertex += stride;
  }
  return {parts, bytesPerVertex, vertices: position.array.length / 3};
}

function triangleCountOf(pack, layout) {
  return Math.floor((pack.index ? pack.index.length : layout.vertices) / 3);
}

function equalVertices(parts, i, j) {
  for (const {bytes, stride} of parts) {
    for (let k = 0, a = i * stride, b = j * stride; k < stride; k++) if (bytes[a + k] !== bytes[b + k]) return false;
  }
  return true;
}

function hashVertex(parts, i) {
  let h = 2166136261;
  for (const {bytes, stride} of parts) {
    for (let k = 0, a = i * stride; k < stride; k++) h = Math.imul(h ^ bytes[a + k], 16777619);
  }
  return h >>> 0;
}

let tableScratch = new Int32Array(1 << 12);

// Bit-exact welding over every attribute. `slots` are vertex ids in draw order (index values, or consecutive
// numbers for non-indexed geometry); returns the welded id of every slot, the original vertex of each welded id
// and their count.
function weld(layout, slots) {
  const n = slots.length;
  let size = 1 << 4;
  while (size < n * 2) size <<= 1;
  if (tableScratch.length < size) tableScratch = new Int32Array(size);
  const table = tableScratch;
  table.fill(-1, 0, size);
  const mask = size - 1, remap = new Uint32Array(n), unique = new Uint32Array(n);
  let count = 0;
  for (let s = 0; s < n; s++) {
    const vertex = slots[s];
    let at = hashVertex(layout.parts, vertex) & mask;
    for (;;) {
      const found = table[at];
      if (found < 0) { table[at] = count; unique[count] = vertex; remap[s] = count++; break; }
      const other = unique[found];
      if (other === vertex || equalVertices(layout.parts, vertex, other)) { remap[s] = found; break; }
      at = (at + 1) & mask;
    }
  }
  return {remap, unique: unique.subarray(0, count), count};
}

// The vertex ids of triangles [first, last) in draw order.
function slotsOf(pack, first, last) {
  const slots = new Uint32Array((last - first) * 3);
  if (pack.index) for (let i = 0; i < slots.length; i++) slots[i] = pack.index[first * 3 + i];
  else for (let i = 0; i < slots.length; i++) slots[i] = first * 3 + i;
  return slots;
}

// --- Per-geometry audit ---------------------------------------------------------------------------------------

function emptyRaw() {
  return {
    geometries: 0, indexedGeometries: 0, triangles: 0, vertices: 0, bytes: 0, indexBytes: 0,
    uniqueVertices: 0, indexSavingBytes: 0, degenerate: 0, area: 0, quantiseSavingBytes: 0,
    areaCounts: new Array(AREA_BUCKETS.length).fill(0), attributeBytes: {}, views: {},
    reducible: null, groups: {},
  };
}

function viewRaw(view) {
  return {pxPerM: pixelsPerMetre(view), distance: view.distance, tilt: view.tilt, heightPx: view.heightPx,
    under1px: 0, under4px: 0, histogram: isSweepView(view.name) ? null : new Array(PX_BUCKETS).fill(0)};
}

// A group of entries inside a category (building form, family, material): the same figures as a category, but
// only what is cheap to sum. `buildings` counts entries (footprint parts) that wrote triangles.
function emptyGroup() {
  return {buildings: 0, triangles: 0, area: 0, areaCounts: new Array(AREA_QUARTER_BUCKETS).fill(0), views: {}};
}

function groupView(name) {
  return {under1px: 0, under4px: 0, histogram: isSweepView(name) ? null : new Array(PX_BUCKETS).fill(0)};
}

function accumulate(raw, pack, options) {
  const layout = layoutOf(pack);
  const triangles = triangleCountOf(pack, layout);
  const index = pack.index ?? null;
  const P = pack.attributes.position.array;
  raw.geometries++;
  if (index) raw.indexedGeometries++;
  raw.triangles += triangles;
  raw.vertices += layout.vertices;
  raw.indexBytes += index ? index.byteLength : 0;
  let attributeBytes = 0;
  for (const {name, array, itemSize, bytes} of layout.parts) {
    raw.attributeBytes[name] = (raw.attributeBytes[name] ?? 0) + bytes.byteLength;
    attributeBytes += bytes.byteLength;
    const target = QUANTISED_BYTES[name], now = itemSize * array.BYTES_PER_ELEMENT;
    if (target !== undefined && now > target) raw.quantiseSavingBytes += (now - target) * layout.vertices;
  }
  raw.bytes += attributeBytes + (index ? index.byteLength : 0);

  // Bit-exact unique vertices (over the vertices the triangles use) and what a welded, indexed layout costs.
  const welded = weld(layout, index ? index.subarray(0, triangles * 3) : slotsOf(pack, 0, triangles));
  raw.uniqueVertices += welded.count;
  const weldedBytes = welded.count * layout.bytesPerVertex + triangles * 3 * (welded.count > 65535 ? 4 : 2);
  raw.indexSavingBytes += Math.max(0, attributeBytes + (index ? index.byteLength : 0) - weldedBytes);

  const views = (options.views ?? []).map(view => ({name: view.name, basis: viewBasis(view), scale2: pixelsPerMetre(view) ** 2}));
  for (const view of options.views ?? []) raw.views[view.name] ??= viewRaw(view);
  const counters = views.map(view => raw.views[view.name]);
  const pixels = new Float64Array(views.length);
  // Groups (options.groupRuns = {ends, dims: {dimension: [key per run]}}): run r is triangles [ends[r - 1], ends[r]);
  // triangles after the last end are filed under 'unmapped'. Several dimensions partition the same triangles.
  const runs = options.groupRuns ?? null;
  const dimensions = runs ? Object.keys(runs.dims) : [];
  const bounds = runs ? Array.from(runs.ends, end => Math.min(triangles, Math.max(0, Math.floor(end)))) : [];
  if (runs) bounds.push(triangles);
  let run = 0, open = null;
  const openRun = () => {
    open = dimensions.map(dimension => {
      const key = run < runs.ends.length ? runs.dims[dimension][run] ?? 'unmapped' : 'unmapped';
      const group = (raw.groups[dimension] ??= {})[key] ??= emptyGroup();
      if (run < runs.ends.length) group.buildings++;
      return {group, counters: views.map(view => group.views[view.name] ??= groupView(view.name))};
    });
  };
  for (let t = 0; t < triangles; t++) {
    if (runs) {
      let moved = false;
      while (run < bounds.length - 1 && t >= bounds[run]) { run++; moved = true; }
      if (moved || !open) openRun();
    }
    const a = (index ? index[t * 3] : t * 3) * 3, b = (index ? index[t * 3 + 1] : t * 3 + 1) * 3, c = (index ? index[t * 3 + 2] : t * 3 + 2) * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const twice = Math.hypot(nx, ny, nz), area = twice / 2;
    raw.area += area;
    raw.areaCounts[areaBucket(area)]++;
    const degenerate = !(area >= DEGENERATE_AREA_M2);
    if (degenerate) raw.degenerate++;
    for (let k = 0; k < views.length; k++) {
      const counter = counters[k];
      const px = degenerate ? 0 : area * views[k].scale2 * headingMeanDot(nx / twice, ny / twice, nz / twice, views[k].basis);
      pixels[k] = px;
      if (px < 1) counter.under1px++;
      if (px < 4) counter.under4px++;
      if (counter.histogram) counter.histogram[pixelBucket(px)]++;
    }
    if (open) {
      const bucket = areaQuarterBucket(area);
      for (const {group, counters: groupCounters} of open) {
        group.triangles++;
        group.area += area;
        group.areaCounts[bucket]++;
        for (let k = 0; k < views.length; k++) {
          const counter = groupCounters[k], px = pixels[k];
          if (px < 1) counter.under1px++;
          if (px < 4) counter.under4px++;
          if (counter.histogram) counter.histogram[pixelBucket(px)]++;
        }
      }
    }
  }

  if (options.simplifier && triangles) reduce(raw, pack, layout, triangles, options);
}

const SIMPLIFY_FLAGS = ['ErrorAbsolute', 'LockBorder'];
const DEFAULT_ATTRIBUTE_WEIGHTS = Object.freeze({normal: 1, color: 0.5});
export const LOSSLESS_ERROR_M = 0.001;

function attributePlan(layout, weights) {
  const plan = [];
  let stride = 0;
  for (const part of layout.parts) {
    const weight = weights[part.name];
    if (part.name === 'position' || !(weight > 0)) continue;
    plan.push({...part, weight, offset: stride});
    stride += part.itemSize;
  }
  return {plan, stride, weights: plan.flatMap(({weight, itemSize}) => new Array(itemSize).fill(weight))};
}

function readNormalised(array, at, normalized) {
  const value = array[at];
  if (!normalized) return value;
  if (array instanceof Uint8Array) return value / 255;
  if (array instanceof Uint16Array) return value / 65535;
  if (array instanceof Int8Array) return Math.max(value / 127, -1);
  if (array instanceof Int16Array) return Math.max(value / 32767, -1);
  return value;
}

// Per range of triangles (one entry of `ends`), weld by every attribute, then simplify with locked borders at
// each requested error, in metres. Borders are locked so entries (buildings, features) never move against their
// neighbours; a range that is the whole geometry keeps only its outer border. Returns the triangles left per error.
function simplifyRange(pack, layout, first, last, errors, options, plan) {
  const slots = slotsOf(pack, first, last);
  const {remap, unique, count} = weld(layout, slots);
  const P = pack.attributes.position.array;
  const positions = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    positions[i * 3] = P[unique[i] * 3]; positions[i * 3 + 1] = P[unique[i] * 3 + 1]; positions[i * 3 + 2] = P[unique[i] * 3 + 2];
  }
  let attributes = null;
  if (plan.stride) {
    attributes = new Float32Array(count * plan.stride);
    for (const {array, itemSize, offset, normalized} of plan.plan) {
      for (let i = 0; i < count; i++) {
        for (let j = 0; j < itemSize; j++) attributes[i * plan.stride + offset + j] = readNormalised(array, unique[i] * itemSize + j, normalized);
      }
    }
  }
  return errors.map(error => {
    const [out] = attributes
      ? options.simplifier.simplifyWithAttributes(remap, positions, 3, attributes, plan.stride, plan.weights, null, 0, error, SIMPLIFY_FLAGS)
      : options.simplifier.simplify(remap, positions, 3, 0, error, SIMPLIFY_FLAGS);
    return out.length / 3;
  });
}

function reduce(raw, pack, layout, triangles, options) {
  const names = options.simplifyViews ?? (options.views ?? []).map(view => view.name);
  const chosen = (options.views ?? []).filter(view => names.includes(view.name));
  const halfPixel = options.simplifyPixels ?? 0.5;
  const errors = [options.losslessError ?? LOSSLESS_ERROR_M, ...chosen.map(view => halfPixel / pixelsPerMetre(view))];
  const plan = attributePlan(layout, options.attributeWeights ?? DEFAULT_ATTRIBUTE_WEIGHTS);
  const ends = pack.ends ?? options.ends;
  const left = errors.map(() => 0);
  let first = 0;
  const ranges = ends?.length ? Array.from(ends, end => Math.min(triangles, Math.max(0, Math.floor(end)))) : [triangles];
  for (const end of ranges) {
    if (end > first) simplifyRange(pack, layout, first, end, errors, options, plan).forEach((n, i) => { left[i] += n; });
    first = Math.max(first, end);
  }
  // Triangles after the last end belong to no entry: keep them as they are.
  const rest = triangles - first;
  raw.reducible ??= {base: 0, lossless: 0, views: {}};
  raw.reducible.base += triangles;
  raw.reducible.lossless += left[0] + rest;
  chosen.forEach((view, i) => {
    const entry = raw.reducible.views[view.name] ??= {errorM: errors[i + 1], triangles: 0};
    entry.triangles += left[i + 1] + rest;
  });
}

// Adds the derived figures to a raw sum. Everything in the result that is not derived is additive, so reports
// can be summed again (mergeReports).
function finish(raw) {
  const {triangles, vertices} = raw;
  const out = {
    geometries: raw.geometries, triangles, vertices, bytes: raw.bytes, indexBytes: raw.indexBytes,
    indexedGeometries: raw.indexedGeometries, indexed: raw.geometries > 0 && raw.indexedGeometries === raw.geometries,
    bytesPerVertex: vertices ? round((raw.bytes - raw.indexBytes) / vertices, 2) : 0,
    verticesPerTriangle: triangles ? round(vertices / triangles, 3) : 0,
    uniqueVertices: raw.uniqueVertices, weldedVerticesPerTriangle: triangles ? round(raw.uniqueVertices / triangles, 3) : 0,
    indexSavingBytes: Math.round(raw.indexSavingBytes),
    degenerate: raw.degenerate, degenerateShare: triangles ? raw.degenerate / triangles : 0,
    area: round(raw.area, 2),
    areaCounts: raw.areaCounts.slice(),
    areaHistogram: Object.fromEntries(AREA_BUCKETS.map((label, i) => [label, raw.areaCounts[i]])),
    attributeBytes: {...raw.attributeBytes}, quantiseSavingBytes: Math.round(raw.quantiseSavingBytes),
    views: {},
  };
  for (const [name, view] of Object.entries(raw.views)) {
    out.views[name] = {
      pxPerM: round(view.pxPerM, 4), distance: view.distance, tilt: view.tilt, heightPx: view.heightPx,
      under1px: view.under1px, under4px: view.under4px,
      shareUnder1px: triangles ? view.under1px / triangles : 0, shareUnder4px: triangles ? view.under4px / triangles : 0,
      ...(view.histogram ? {medianPx2: round(histogramMedian(view.histogram, triangles), 3), histogram: view.histogram.slice()} : {}),
    };
  }
  if (Object.keys(raw.groups).length) out.groups = finishGroups(raw.groups);
  if (raw.reducible) {
    const {base} = raw.reducible;
    out.reducible = {
      baseTriangles: base,
      lossless: {errorM: LOSSLESS_ERROR_M, triangles: raw.reducible.lossless, saved: base - raw.reducible.lossless, share: base ? (base - raw.reducible.lossless) / base : 0},
      views: Object.fromEntries(Object.entries(raw.reducible.views).map(([name, v]) => [name, {errorM: round(v.errorM, 5), triangles: v.triangles, saved: base - v.triangles, share: base ? (base - v.triangles) / base : 0}])),
    };
  }
  return out;
}

// Groups of one category: {dimension: {key: {buildings, triangles, trianglesPerBuilding, area, medianAreaM2, areaCounts,
// views[name]: {under1px, under4px, shareUnder1px, shareUnder4px, medianPx2?, histogram?}}}}, biggest group first.
function finishGroups(groups) {
  const out = {};
  for (const [dimension, table] of Object.entries(groups)) {
    out[dimension] = {};
    for (const [key, g] of Object.entries(table).sort(([, a], [, b]) => b.triangles - a.triangles)) {
      const {triangles, buildings} = g;
      const views = {};
      for (const [name, v] of Object.entries(g.views)) {
        views[name] = {
          under1px: v.under1px, under4px: v.under4px,
          shareUnder1px: triangles ? v.under1px / triangles : 0, shareUnder4px: triangles ? v.under4px / triangles : 0,
          ...(v.histogram ? {medianPx2: round(histogramMedian(v.histogram, triangles), 3), histogram: v.histogram.slice()} : {}),
        };
      }
      out[dimension][key] = {
        buildings, triangles, trianglesPerBuilding: buildings ? round(triangles / buildings, 1) : 0, area: round(g.area, 2),
        medianAreaM2: Number(areaQuarterMedian(g.areaCounts, triangles).toPrecision(3)), areaCounts: g.areaCounts.slice(), views,
      };
    }
  }
  return out;
}

function round(value, digits) {
  const scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

// Metrics of one packed geometry {attributes, index, ends?}. options:
//   views: [{name, distance, tilt, heightPx, fovDeg?}]   review views (see pixelsPerMetre, projectedPixelArea)
//   simplifier: a ready MeshoptSimplifier; simplifyViews: names of views to simplify for (default all),
//     simplifyPixels: error in pixels at those views (default 0.5), losslessError: metres (default 1 mm),
//     attributeWeights: {name: weight} the simplification keeps (default normal 1, colour 0.5)
//   ends: triangle ends of the entries (geometry.ends); simplification runs per entry with locked borders
// Result fields (all additive except the derived ones, so mergeReports can sum reports):
//   triangles, vertices, bytes, bytesPerVertex, indexed, verticesPerTriangle,
//   uniqueVertices (bit-exact over all attributes) and indexSavingBytes (bytes saved if welded with a
//   Uint16/Uint32 index), degenerate (area under 1e-8 m2), area (m2), areaHistogram (decades),
//   attributeBytes and quantiseSavingBytes (if normals, colours, uvs and layers were stored compactly),
//   views[name] {shareUnder1px, shareUnder4px, medianPx2, ...}, reducible {lossless, views[name]} with a simplifier.
export function auditGeometry(pack, options = {}) {
  const raw = emptyRaw();
  accumulate(raw, pack, pack.ends && !options.ends ? {...options, ends: pack.ends} : options);
  return finish(raw);
}

// Sum reports (of geometries, categories or leaves) into one.
// `groups: false` leaves the building and material groups out (a total of categories has no meaningful groups).
export function mergeReports(reports, {groups = true} = {}) {
  const raw = emptyRaw();
  for (const report of reports) addReport(raw, report, groups);
  return finish(raw);
}

function addReport(raw, report, withGroups = true) {
  for (const key of ['geometries', 'indexedGeometries', 'triangles', 'vertices', 'bytes', 'indexBytes', 'uniqueVertices', 'indexSavingBytes', 'degenerate', 'area', 'quantiseSavingBytes']) {
    raw[key] += report[key] ?? 0;
  }
  report.areaCounts.forEach((n, i) => { raw.areaCounts[i] += n; });
  for (const [name, bytes] of Object.entries(report.attributeBytes)) raw.attributeBytes[name] = (raw.attributeBytes[name] ?? 0) + bytes;
  for (const [name, view] of Object.entries(report.views)) {
    const into = raw.views[name] ??= {pxPerM: view.pxPerM, distance: view.distance, tilt: view.tilt, heightPx: view.heightPx, under1px: 0, under4px: 0, histogram: view.histogram ? new Array(PX_BUCKETS).fill(0) : null};
    into.under1px += view.under1px;
    into.under4px += view.under4px;
    view.histogram?.forEach((n, i) => { into.histogram[i] += n; });
  }
  if (withGroups) {
    for (const [dimension, table] of Object.entries(report.groups ?? {})) {
      for (const [key, g] of Object.entries(table)) {
        const into = (raw.groups[dimension] ??= {})[key] ??= emptyGroup();
        into.buildings += g.buildings;
        into.triangles += g.triangles;
        into.area += g.area;
        g.areaCounts.forEach((n, i) => { into.areaCounts[i] += n; });
        for (const [name, v] of Object.entries(g.views)) {
          const view = into.views[name] ??= {under1px: 0, under4px: 0, histogram: v.histogram ? new Array(PX_BUCKETS).fill(0) : null};
          view.under1px += v.under1px;
          view.under4px += v.under4px;
          v.histogram?.forEach((n, i) => { view.histogram[i] += n; });
        }
      }
    }
  }
  if (report.reducible) {
    raw.reducible ??= {base: 0, lossless: 0, views: {}};
    raw.reducible.base += report.reducible.baseTriangles;
    raw.reducible.lossless += report.reducible.lossless.triangles;
    for (const [name, view] of Object.entries(report.reducible.views)) {
      const into = raw.reducible.views[name] ??= {errorM: view.errorM, triangles: 0};
      into.triangles += view.triangles;
    }
  }
}

// --- Per-tile audit -------------------------------------------------------------------------------------------

export const CATEGORY_LABELS = Object.freeze({
  roofs: 'Roofs (building fabric batch)', walls: 'Walls (building fabric batch)', landmarks: 'Landmarks and building shells',
  ground: 'Ground (land cover)', plazas: 'Plazas', 'bridges-tunnels': 'Bridges and tunnels', courts: 'Courts',
});

// Stable category of a piece of static geometry. `type` and `material` are an item of computeTile's result
// (materials are shared keys, tile-build.js `material`, a trailing :number is dropped); `scope` and `kind` name a
// street surface ('street' main street space, 'deck' a deck's own street space).
export function categoryOf({type, material, scope, kind}) {
  if (scope === 'street') return `street:${kind}`;
  if (scope === 'deck') return `street-deck:${kind}`;
  const key = String((Array.isArray(material) ? material[0] : material) ?? '').replace(/:\d+$/, '');
  if (type === 'landmarks' || /^(landmark$|landmarkFinish:|shell:|status:)/.test(key)) return 'landmarks';
  if (key === 'fabric:roof') return 'roofs';
  if (key === 'fabric:wall') return 'walls';
  if (key === 'tile:landcover') return 'ground';
  if (key === 'tile:plaza') return 'plazas';
  if (key === 'geo:bridge' || key === 'geo:tunnel') return 'bridges-tunnels';
  if (key.startsWith('court:')) return 'courts';
  if (key.startsWith('geo:')) return `geography:${key.slice(4)}`;
  return `other:${key || type || 'unknown'}`;
}

export function categoryLabel(name) {
  if (CATEGORY_LABELS[name]) return CATEGORY_LABELS[name];
  if (name.startsWith('street:')) return `Street surface, ${name.slice(7)}`;
  if (name.startsWith('street-deck:')) return `Deck street surface, ${name.slice(12)}`;
  if (name.startsWith('geography:')) return `Geography, ${name.slice(10)}`;
  return name;
}

// Typed-array bytes and vertices of a whole computeTile result, the way a worker transfers it (each buffer once).
export function leafFootprint(result) {
  const buffers = new Set();
  const walk = value => {
    if (ArrayBuffer.isView(value)) buffers.add(value.buffer);
    else if (Array.isArray(value)) for (const item of value) walk(item);
    else if (value && typeof value === 'object') for (const item of Object.values(value)) walk(item);
  };
  walk(result);
  let bytes = 0;
  for (const buffer of buffers) bytes += buffer.byteLength;
  return {bytes, megabytes: round(bytes / 1048576, 1)};
}

// The runs of an item whose triangles are split into groups (see accumulate, options.groupRuns), or null.
//   Building batches of the roofs and walls categories: options.entryGroups = {dimension: [key per tile-wide entry]}
//   (the script builds it from the tile's source features, scripts/lib/audit-building-groups.mjs); item.entries maps
//   the batch's runs to those entries.
//   Landmarks: one dimension, 'material' (the batch's material key), one run per entry of the batch.
function groupRunsOf(category, item, options) {
  if ((category === 'roofs' || category === 'walls') && options.entryGroups && item.entries && item.ends) {
    const dims = {};
    for (const [dimension, keys] of Object.entries(options.entryGroups)) dims[dimension] = Array.from(item.entries, entry => keys[entry]);
    return {ends: item.ends, dims};
  }
  if (category === 'landmarks') {
    const material = String((Array.isArray(item.material) ? item.material[0] : item.material) ?? 'unknown').replace(/:\d+$/, '');
    const ends = item.ends?.length ? item.ends : [Infinity];
    return {ends, dims: {material: Array.from(ends, () => material)}};
  }
  return null;
}

// Audit of one leaf (a computeTile result): static geometry by category, then the instanced content estimated
// from INSTANCE_TRIANGLES. Same options as auditGeometry, plus entryGroups (see groupRunsOf).
export function auditTile(result, options = {}) {
  const raws = new Map();
  const add = (category, pack, ends, groupRuns = null) => {
    if (!pack?.attributes?.position) return;
    if (!raws.has(category)) raws.set(category, emptyRaw());
    accumulate(raws.get(category), pack, {...options, ends: ends || undefined, groupRuns});
  };
  for (const listed of result.items ?? []) {
    // A tiered landmark batch (landmark-tiers.js) writes its index by size tier; `ends` are then counts, not ranges. The audit
    // reads it in entry order, as an untiered batch is, so its per-entry figures do not depend on the setting.
    const item = untieredItem(listed);
    if (!item.geometry) continue;
    const category = categoryOf(item);
    add(category, item.geometry, item.ends, groupRunsOf(category, item, options));
  }
  const furniture = new Map();
  const streets = [[result.street, 'street'], ...(result.decks ?? []).map(deck => [deck.street, 'deck'])];
  for (const [street, scope] of streets) {
    for (const surface of street?.surfaces ?? []) add(categoryOf({scope, kind: surface.kind}), surface.geometry, surface.ends);
    for (const {kind, matrices} of street?.furniture ?? []) furniture.set(kind, (furniture.get(kind) ?? 0) + matrices.length / 16);
  }
  const categories = {};
  for (const [name, raw] of [...raws].sort(([a], [b]) => a.localeCompare(b))) categories[name] = finish(raw);
  const total = mergeReports(Object.values(categories), {groups: false});
  const trees = (result.vegetation ?? []).reduce((sum, cell) => sum + (cell.n ?? 0), 0);
  const furnitureKinds = {};
  let furnitureTotal = 0;
  for (const [kind, instances] of [...furniture].sort(([a], [b]) => a.localeCompare(b))) {
    const per = furnitureTriangles(kind);
    furnitureKinds[kind] = {instances, trianglesPerInstance: per, triangles: instances * per};
    furnitureTotal += instances * per;
  }
  const {tree} = INSTANCE_TRIANGLES;
  return {
    triangles: total.triangles,
    categories, total,
    instanced: {
      trees: {count: trees, triangles: {near: trees * tree.near, mid: trees * tree.mid, impostor: trees * tree.impostor}},
      furniture: {instances: Object.values(furnitureKinds).reduce((s, k) => s + k.instances, 0), triangles: furnitureTotal, kinds: furnitureKinds},
    },
    leaf: {vertices: total.vertices, ...leafFootprint(result)},
    counts: result.counts ?? null,
  };
}

// --- Summary and findings ------------------------------------------------------------------------------------

const pct = share => `${(share * 100).toFixed(share < 0.1 ? 1 : 0)}%`;
const mb = bytes => `${(bytes / 1048576).toFixed(1)} MB`;
const count = n => Math.round(n).toLocaleString('en-US');

// tiles: [{key, audit}] with audit from auditTile. Returns totals per category with their share of the total,
// instanced totals, the heaviest leaves and `findings`: plain-English statements ranked by `impact`, the larger of
// the saved share of all triangles and the saved share of all bytes. Each finding: {category, metric, value,
// threshold, saving: {triangles?, bytes?}, impact, rung, remedy, message}.
export function summarize(tiles, options = {}) {
  const budgets = {...DEFAULT_BUDGETS, ...options.budgets};
  const grouped = new Map();
  for (const {audit} of tiles) {
    for (const [name, report] of Object.entries(audit.categories)) {
      if (!grouped.has(name)) grouped.set(name, []);
      grouped.get(name).push(report);
    }
  }
  const total = mergeReports(tiles.map(({audit}) => audit.total));
  const categories = {};
  for (const [name, reports] of [...grouped].sort(([, a], [, b]) => b.reduce((s, r) => s + r.triangles, 0) - a.reduce((s, r) => s + r.triangles, 0))) {
    const merged = mergeReports(reports);
    categories[name] = {...merged, label: categoryLabel(name), shareOfTriangles: total.triangles ? merged.triangles / total.triangles : 0, shareOfBytes: total.bytes ? merged.bytes / total.bytes : 0};
  }
  const trees = {count: 0, triangles: {near: 0, mid: 0, impostor: 0}};
  const furniture = {instances: 0, triangles: 0, kinds: {}};
  for (const {audit} of tiles) {
    trees.count += audit.instanced.trees.count;
    for (const level of Object.keys(trees.triangles)) trees.triangles[level] += audit.instanced.trees.triangles[level];
    furniture.instances += audit.instanced.furniture.instances;
    furniture.triangles += audit.instanced.furniture.triangles;
    for (const [kind, info] of Object.entries(audit.instanced.furniture.kinds)) {
      const into = furniture.kinds[kind] ??= {instances: 0, trianglesPerInstance: info.trianglesPerInstance, triangles: 0};
      into.instances += info.instances;
      into.triangles += info.triangles;
    }
  }
  const heaviest = tiles.map(({key, audit}) => ({
    key, triangles: audit.triangles, vertices: audit.leaf.vertices, megabytes: audit.leaf.megabytes, trees: audit.instanced.trees.count,
    topCategory: Object.entries(audit.categories).sort(([, a], [, b]) => b.triangles - a.triangles)[0]?.[0] ?? null,
  })).sort((a, b) => b.triangles - a.triangles).slice(0, options.top ?? 10);
  const summary = {leaves: tiles.length, budgets, total, categories, instanced: {trees, furniture}, heaviest, findings: []};
  summary.findings = findingsFor(summary, tiles, budgets);
  summary.waste = wasteRanking(summary, options.wasteTop ?? 20);
  if (options.sweep) summary.sweep = sweepTable(summary, options.sweep);
  return summary;
}

function findingsFor(summary, tiles, budgets) {
  const {total, categories, instanced} = summary;
  const findings = [];
  const add = finding => {
    const saved = finding.saving ?? {};
    const impact = Math.max(total.triangles ? (saved.triangles ?? 0) / total.triangles : 0, total.bytes ? (saved.bytes ?? 0) / total.bytes : 0);
    findings.push({...finding, impact});
  };
  for (const [name, c] of Object.entries(categories)) {
    if (c.indexSavingBytes >= budgets.indexSavingMinBytes && c.bytes && c.indexSavingBytes / c.bytes >= budgets.indexSavingShare) {
      add({category: name, metric: 'indexSavingBytes', value: c.indexSavingBytes, threshold: budgets.indexSavingShare, rung: 'index and weld',
        saving: {bytes: c.indexSavingBytes}, remedy: 'Index and weld: share vertices and use a Uint16/Uint32 index.',
        message: `${name}: ${c.indexed ? 'indexed' : 'stored as triangle soup'} with ${c.verticesPerTriangle} vertices per triangle (${c.weldedVerticesPerTriangle} when welded); welding would save ${mb(c.indexSavingBytes)} (${pct(c.indexSavingBytes / c.bytes)} of its bytes).`});
    }
    if (c.degenerate >= budgets.degenerateMinTriangles && c.degenerateShare >= budgets.degenerateShare) {
      add({category: name, metric: 'degenerate', value: c.degenerate, threshold: budgets.degenerateShare, rung: 'remove degenerates',
        saving: {triangles: c.degenerate}, remedy: 'Remove degenerate triangles (area under 1e-8 m2) when the batch is built.',
        message: `${name}: ${count(c.degenerate)} degenerate triangles (${pct(c.degenerateShare)} of ${count(c.triangles)}).`});
    }
    const lossless = c.reducible?.lossless;
    if (lossless && lossless.saved >= budgets.reducibleMinTriangles && lossless.share >= budgets.losslessShare) {
      add({category: name, metric: 'reducible.lossless', value: lossless.share, threshold: budgets.losslessShare, rung: 'simplify, locked borders',
        saving: {triangles: lossless.saved}, remedy: 'Simplify per entry with locked borders at 1 mm (merge coplanar and collinear triangles); attribute-preserving, no visible change.',
        message: `${name}: ${count(lossless.saved)} of ${count(c.triangles)} triangles (${pct(lossless.share)}) are redundant at 1 mm error.`});
    }
    for (const [view, v] of Object.entries(c.reducible?.views ?? {})) {
      if (v.saved >= budgets.reducibleMinTriangles && v.share >= budgets.viewShare) {
        add({category: name, metric: `reducible.${view}`, value: v.share, threshold: budgets.viewShare, rung: 'simplify, locked borders',
          saving: {triangles: v.saved}, remedy: 'Simplify within a screen-space error (half a pixel at the view) with locked borders, or switch to a coarser family by distance.',
          message: `${name}: ${count(v.saved)} of ${count(c.triangles)} triangles (${pct(v.share)}) are wasted at ${view} (error under half a pixel, ${(v.errorM * 100).toFixed(1)} cm).`});
      }
    }
    for (const [view, v] of Object.entries(c.views).filter(([name]) => !isSweepView(name))) {
      if (v.under1px >= budgets.subPixelMinTriangles && v.shareUnder1px >= budgets.subPixelShare) {
        add({category: name, metric: `views.${view}.shareUnder1px`, value: v.shareUnder1px, threshold: budgets.subPixelShare, rung: 'LOD or impostor',
          saving: {triangles: v.under1px}, remedy: 'Choose the LOD or an impostor by projected size: triangles under one pixel add vertex cost and shimmer and no detail.',
          message: `${name}: ${pct(v.shareUnder1px)} of its ${count(c.triangles)} triangles cover under 1 px2 at ${view} (median ${v.medianPx2} px2).`});
      }
    }
    if (c.quantiseSavingBytes >= budgets.quantiseMinBytes && c.bytes && c.quantiseSavingBytes / c.bytes >= budgets.quantiseShare) {
      add({category: name, metric: 'quantiseSavingBytes', value: c.quantiseSavingBytes, threshold: budgets.quantiseShare, rung: 'quantise attributes',
        saving: {bytes: c.quantiseSavingBytes}, remedy: 'Quantise attributes: octahedral or Int8 normals, Uint8 colours, half-float or Uint16 uvs, Uint8 layers.',
        message: `${name}: ${c.bytesPerVertex} bytes per vertex; compact attributes would save ${mb(c.quantiseSavingBytes)} (${pct(c.quantiseSavingBytes / c.bytes)} of its bytes).`});
    }
  }
  const trees = instanced.trees;
  if (trees.count && total.triangles && trees.triangles.near >= budgets.treeNearOverStatic * total.triangles) {
    add({category: 'instanced:trees', metric: 'trees.near', value: trees.triangles.near, threshold: budgets.treeNearOverStatic, rung: 'LOD or impostor',
      saving: {triangles: trees.count * (INSTANCE_TRIANGLES.tree.near - INSTANCE_TRIANGLES.tree.mid)},
      remedy: 'Keep the near tree level inside the profile radius and the mid and impostor levels beyond; check what is really drawn with check-triangles.mjs --url.',
      message: `${count(trees.count)} trees would be ${count(trees.triangles.near)} triangles if all were drawn near, ${(trees.triangles.near / total.triangles).toFixed(1)} times the static geometry; the near radius (30 to 70 m) is what holds this down.`});
  }
  for (const [metric, limit, label, read] of [
    ['leafVertices', budgets.leafVertices, 'vertices', leaf => leaf.audit.leaf.vertices],
    ['leafMegabytes', budgets.leafMegabytes, 'MB of typed arrays', leaf => leaf.audit.leaf.megabytes],
    ['leafTriangles', budgets.leafTriangles, 'static triangles', leaf => leaf.audit.triangles],
  ]) {
    const over = tiles.filter(leaf => read(leaf) > limit).sort((a, b) => read(b) - read(a));
    if (over.length) {
      add({category: 'leaf', metric, value: read(over[0]), threshold: limit, rung: 'budgets', saving: {},
        remedy: 'A leaf over budget needs a coarser family or a split tile, not a heavier phone load.',
        message: `${over.length} leaves exceed ${count(limit)} ${label}; the worst is ${over[0].key} with ${count(read(over[0]))}.`});
    }
  }
  return findings.sort((a, b) => b.impact - a.impact);
}

// --- Wasted triangles -------------------------------------------------------------------------------------------

// Group dimensions that take part in the ranking. 'family' is left out: it partitions the same triangles as 'form', so
// listing both would count the roofs twice.
export const WASTE_DIMENSIONS = Object.freeze(['form', 'material']);

// Categories and their groups, at each review view, ranked by the absolute number of triangles under 1 px2 (not the
// share), so the biggest absolute waste comes first. Rows overlap (a group is part of its category): do not add them up.
// Row: {scope: 'category'|'group', category, dimension?, group?, view, triangles, under1px, shareUnder1px, medianPx2,
//       shareOfViewUnder1px (of all triangles under 1 px2 at that view)}.
function wasteRanking(summary, top) {
  const rows = [];
  const push = (scope, category, dimension, group, view, stats, triangles) => {
    const all = summary.total.views[view]?.under1px ?? 0;
    rows.push({scope, category, ...(dimension ? {dimension, group} : {}), view, triangles, under1px: stats.under1px,
      shareUnder1px: triangles ? stats.under1px / triangles : 0, medianPx2: stats.medianPx2 ?? null,
      shareOfViewUnder1px: all ? stats.under1px / all : 0});
  };
  for (const [category, c] of Object.entries(summary.categories)) {
    for (const [view, v] of Object.entries(c.views)) if (!isSweepView(view)) push('category', category, null, null, view, v, c.triangles);
    for (const dimension of WASTE_DIMENSIONS) {
      for (const [key, g] of Object.entries(c.groups?.[dimension] ?? {})) {
        for (const [view, v] of Object.entries(g.views)) if (!isSweepView(view)) push('group', category, dimension, key, view, v, g.triangles);
      }
    }
  }
  return rows.filter(row => row.under1px > 0).sort((a, b) => b.under1px - a.under1px).slice(0, top);
}

// --- Distance sweep -----------------------------------------------------------------------------------------------

export const DEFAULT_SWEEP_DISTANCES = Object.freeze([300, 600, 900, 1500, 2500, 4000, 6000]);

// sweep: {distances: [m], profiles: [{name, heightPx}], tilt (deg), fovDeg?}. One view per profile and distance, named
// `sweep:<profile>:<distance>`; pass them to auditTile next to the review views (the audit machinery is the same).
export function sweepViews(sweep) {
  return sweep.profiles.flatMap(profile => sweep.distances.map(distance => ({
    name: `${SWEEP_PREFIX}${profile.name}:${distance}`, distance, tilt: sweep.tilt, heightPx: profile.heightPx, fovDeg: sweep.fovDeg ?? DEFAULT_FOV_DEG,
  })));
}

// The sweep as data: per profile, rows for the total, every category and the groups of the sweep dimensions, each with the
// triangles under 1 px2 and 4 px2 at every distance. Group rows are limited to groups of at least 0.5 percent of all triangles.
function sweepTable(summary, sweep) {
  const fovDeg = sweep.fovDeg ?? DEFAULT_FOV_DEG;
  const profiles = {};
  for (const profile of sweep.profiles) {
    const read = (stats, triangles, label) => ({
      ...label, triangles,
      at: sweep.distances.map(distance => {
        const v = stats?.[`${SWEEP_PREFIX}${profile.name}:${distance}`];
        return {distance, under1px: v?.under1px ?? 0, under4px: v?.under4px ?? 0,
          shareUnder1px: v?.shareUnder1px ?? 0, shareUnder4px: v?.shareUnder4px ?? 0};
      }),
    });
    const rows = [read(summary.total.views, summary.total.triangles, {category: 'total'})];
    for (const [category, c] of Object.entries(summary.categories)) {
      rows.push(read(c.views, c.triangles, {category}));
      for (const dimension of WASTE_DIMENSIONS) {
        for (const [group, g] of Object.entries(c.groups?.[dimension] ?? {})) {
          if (g.triangles >= 0.005 * summary.total.triangles) rows.push(read(g.views, g.triangles, {category, dimension, group}));
        }
      }
    }
    profiles[profile.name] = {heightPx: profile.heightPx, rows};
  }
  return {tilt: sweep.tilt, fovDeg, distances: [...sweep.distances], profiles};
}

const DIMENSION_LABELS = {form: 'building form (roof form; ":irregular" marks irregular hips)', family: 'building family', material: 'material'};

// One table per category and dimension that has groups: buildings (entries), triangles, triangles per building, median
// triangle area and the share (and count) under 1 px2 at each review view.
function groupTables(summary, views) {
  const lines = [];
  for (const [category, c] of Object.entries(summary.categories)) {
    for (const [dimension, table] of Object.entries(c.groups ?? {})) {
      lines.push('', `### ${category} by ${DIMENSION_LABELS[dimension] ?? dimension}`, '');
      const header = ['Group', 'Buildings', 'Triangles', 'Share', 'Triangles/building', 'Median triangle m2', ...views.map(v => `<1 px2 ${v}`)];
      lines.push(`| ${header.join(' | ')} |`, `|${' --- |'.repeat(header.length)}`);
      for (const [key, g] of Object.entries(table)) {
        lines.push(`| ${[key, count(g.buildings), count(g.triangles), pct(c.triangles ? g.triangles / c.triangles : 0), g.trianglesPerBuilding, g.medianAreaM2,
          ...views.map(v => g.views[v] ? `${pct(g.views[v].shareUnder1px)} (${count(g.views[v].under1px)})` : '')].join(' | ')} |`);
      }
    }
  }
  return lines;
}

// The distance sweep: per profile, the triangles under 1 px2 and then under 4 px2 at every distance, as count (share).
// Rows: the total, categories with at least 0.5 percent of the triangles, and the groups the data holds.
function sweepMarkdown(sweep) {
  const lines = ['', '## Distance sweep', '',
    `Triangles whose projected area is under 1 px2 (then under 4 px2) when the camera looks at the scene from each distance, at the home tilt of ${sweep.tilt} deg and a field of view of ${sweep.fovDeg} deg. All content is taken to be at the look-at distance (see the limits in docs/GEOMETRY-AUDIT.md). Cells read count (share of the row's triangles).`];
  for (const [name, profile] of Object.entries(sweep.profiles)) {
    const rows = profile.rows.filter(r => r.category === 'total' || r.triangles >= 0.005 * profile.rows[0].triangles);
    for (const [label, count1, share1] of [['under 1 px2', 'under1px', 'shareUnder1px'], ['under 4 px2', 'under4px', 'shareUnder4px']]) {
      lines.push('', `### ${name} (${profile.heightPx} px tall), ${label}`, '');
      const header = ['Row', 'Triangles', ...sweep.distances.map(d => `${d} m`)];
      lines.push(`| ${header.join(' | ')} |`, `|${' --- |'.repeat(header.length)}`);
      for (const r of rows) {
        lines.push(`| ${[r.group ? `${r.category} / ${r.group}` : r.category, count(r.triangles), ...r.at.map(a => `${count(a[count1])} (${pct(a[share1])})`)].join(' | ')} |`);
      }
    }
  }
  return lines;
}

// A human table of a summary (check-triangles.mjs --markdown).
export function markdownReport(summary, {title = 'Geometry audit', context = []} = {}) {
  const lines = [`# ${title}`, '', ...context, ''];
  const views = Object.keys(summary.total.views).filter(name => !isSweepView(name));
  lines.push(`Leaves audited: ${summary.leaves}. Static triangles: ${count(summary.total.triangles)}, vertices ${count(summary.total.vertices)}, ${mb(summary.total.bytes)} of geometry.`, '');
  if (views.length) {
    lines.push('Views (pixels per metre, tilt from vertical):', '');
    for (const name of views) {
      const v = summary.total.views[name];
      lines.push(`- ${name}: ${v.distance} m, tilt ${v.tilt} deg, ${v.heightPx} px tall, ${v.pxPerM} px/m`);
    }
    lines.push('');
  }
  lines.push('## Categories', '');
  const reducible = Boolean(summary.total.reducible);
  const header = ['Category', 'Triangles', 'Share', 'Vertices/tri', 'Welded v/tri', 'Indexed', 'Degenerate', ...views.map(v => `<1 px2 ${v}`), ...(reducible ? ['Lossless saving'] : []), 'MB'];
  lines.push(`| ${header.join(' | ')} |`, `|${' --- |'.repeat(header.length)}`);
  const row = (name, c, share) => [name, count(c.triangles), pct(share), c.verticesPerTriangle, c.weldedVerticesPerTriangle, c.indexed ? 'yes' : 'no', count(c.degenerate),
    ...views.map(v => pct(c.views[v]?.shareUnder1px ?? 0)), ...(reducible ? [pct(c.reducible?.lossless.share ?? 0)] : []), (c.bytes / 1048576).toFixed(1)];
  for (const [name, c] of Object.entries(summary.categories)) lines.push(`| ${row(name, c, c.shareOfTriangles).join(' | ')} |`);
  lines.push(`| ${row('**total**', summary.total, 1).join(' | ')} |`);
  lines.push(...groupTables(summary, views));
  const {trees, furniture} = summary.instanced;
  lines.push('', '## Instanced content (estimated, not in the position arrays)', '',
    `- Trees: ${count(trees.count)}. Triangles if all drawn near ${count(trees.triangles.near)}, mid ${count(trees.triangles.mid)}, impostor ${count(trees.triangles.impostor)}.`,
    `- Street furniture: ${count(furniture.instances)} instances, ${count(furniture.triangles)} triangles.`);
  lines.push('', '## Findings', '');
  if (!summary.findings.length) lines.push('No budget exceeded.');
  summary.findings.forEach((f, i) => lines.push(`${i + 1}. **${f.rung}** (${f.category}, ${f.metric}): ${f.message} Saving: ${[f.saving.triangles ? `${count(f.saving.triangles)} triangles` : '', f.saving.bytes ? mb(f.saving.bytes) : ''].filter(Boolean).join(', ') || 'none estimated'}. Remedy: ${f.remedy}`));
  if (summary.waste?.length) {
    lines.push('', '### Wasted triangles, largest first', '',
      'Triangles under 1 px2 by absolute count, per category and group at each review view. A group is part of its category, so rows overlap: do not add them up.', '',
      '| # | Category | Group | View | Under 1 px2 | Share of its triangles | Median px2 | Share of all under 1 px2 at the view |', '| --- | --- | --- | --- | --- | --- | --- | --- |');
    summary.waste.forEach((w, i) => lines.push(`| ${i + 1} | ${w.category} | ${w.group ? `${w.dimension}: ${w.group}` : '(whole category)'} | ${w.view} | ${count(w.under1px)} | ${pct(w.shareUnder1px)} of ${count(w.triangles)} | ${w.medianPx2 ?? ''} | ${pct(w.shareOfViewUnder1px)} |`));
  }
  if (summary.sweep) lines.push(...sweepMarkdown(summary.sweep));
  lines.push('', '## Heaviest leaves', '', '| Leaf | Triangles | Vertices | MB | Trees | Top category |', '| --- | --- | --- | --- | --- | --- |');
  for (const leaf of summary.heaviest) lines.push(`| ${leaf.key} | ${count(leaf.triangles)} | ${count(leaf.vertices)} | ${leaf.megabytes} | ${count(leaf.trees)} | ${leaf.topCategory} |`);
  return lines.join('\n') + '\n';
}
