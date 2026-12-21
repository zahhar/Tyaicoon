import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {PROFILES} from '../src/device-profile.js';
import {auditTile} from '../src/geometry-audit.js';
import {computeTile} from '../src/geometry.js';
import {parentInfo} from '../src/hlod.js';
import {pixelScale} from '../src/hlod.js';
import {createTileModel} from '../src/tiles.js';
import {tileInfo} from '../src/tile-build.js';
import {buildPickBVH} from '../src/pick-bvh.js';
import {createLandmarkBatches, entryGeometry, highlightLandmarks, landmarkBatchMesh, landmarkGeometry, landmarkMaterial} from '../src/architecture.js';
import {meshElements, orientedSecondExtent, partElementSize} from '../src/landmark-elements.js';
import {
  LANDMARK_TIER_HYSTERESIS, LANDMARK_TIER_SIZES, applyLandmarkDetail, entryOrderIndex, landmarkDetailTier, neededSize, tierOfSize,
  tieredEntryIndexAt, tieredEntryRange, triangleEntries, untieredItem,
} from '../src/landmark-tiers.js';
import {PARTS, PART_TIERS, digest, fictionalLeaf, geometryData, manifest, modelSpec, texturedSpec} from './landmark-fixtures.js';

// Fictional landmarks only (docs/GEOMETRY-AUDIT.md, "Landmark detail tiers"). The elements of a landmark that are small are
// written last in the index, in size tiers, and far from the camera only a prefix of the index is drawn.
const project = ([x, z]) => [x, z];
const flat = () => 0;
const FOV = 42, PHONE = 1278;

// Digests of the output before landmark tiers existed (the code at the commit this setting was added on, same fixtures).
const BEFORE = {
  model: 'fb8287760d51afe72c1a32bdc6aa2fa7823b7e28a8aa0a9144ca6f80f3c3ba1c',
  textured: 'ba4b1e58cc69a34fc80bcdbc7150f4264a645c04530fe1185c1c0d81fe920f91',
  leafItems: 'cc0a42ab4227df06578a5532980f7c329ecac65ae53126011b3aacac67a7684f',
  leafLandmarks: '6293d69316491df2d5702b3d6aeb9786ce9f2576f8c5f2befa59dc4fcd98321b',
};

const triples = (index, from = 0, to = index.length / 3) => {
  const out = [];
  for (let t = from; t < to; t++) out.push(`${index[3 * t]},${index[3 * t + 1]},${index[3 * t + 2]}`);
  return out.sort();
};
const bitsEqual = (a, b) => a.constructor === b.constructor && a.length === b.length
  && Buffer.compare(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), new Uint8Array(b.buffer, b.byteOffset, b.byteLength)) === 0;
const triangleCount = part => landmarkGeometry({origin: [0, 0], parts: [part]}, project, flat).geometry.index.count / 3;

test('a tier is the number of bounds above the size, and the bounds are the ones of the plan', () => {
  assert.deepEqual([...LANDMARK_TIER_SIZES], [2.5, 1.6, 1.0, 0.6, 0.35, 0.2]);
  const cases = [[50, 0], [2.5, 0], [2.4999, 1], [1.6, 1], [1.5999, 2], [1.0, 2], [0.99, 3], [0.6, 3], [0.5, 4], [0.35, 4], [0.34, 5], [0.2, 5], [0.1999, 6], [0, 6], [NaN, 0]];
  for (const [size, tier] of cases) assert.equal(tierOfSize(size), tier, String(size));
  assert.equal(tierOfSize(0.7, [1, 0.5]), 1);
});

test('element sizes: thin and long counts as thin, a mesh part is judged per detached piece', () => {
  assert.equal(partElementSize(PARTS.slab), 12);
  assert.equal(partElementSize({kind: 'box', size: [30, 0.1, 0.1]}), 0.1);
  assert.equal(partElementSize({kind: 'box', size: [0.1, 30, 4]}), 4);
  assert.equal(partElementSize(PARTS.mast), 1.2);
  assert.equal(partElementSize({kind: 'cylinder', top: 0, bottom: 1.5, height: 20, sides: 8}), 3);
  assert.equal(partElementSize({kind: 'beam', radius: 0.065, start: [0, 0, 0], end: [0, 0, 50]}), 0.13);
  assert.equal(partElementSize({kind: 'sphere', size: [0.2, 4, 3]}), 3);
  assert.equal(partElementSize({kind: 'mesh', vertices: [], faces: []}), null);
  // Two pieces in one mesh: a 5 m panel and a 0.3 m plate far from it.
  const {vertices, faces} = PARTS.panels;
  const elements = meshElements(vertices, faces.flat());
  assert.equal(elements.count, 2);
  assert.deepEqual([...elements.triangleElement], [0, 0, 1, 1]);
  assert.ok(Math.abs(elements.sizes[0] - 5) < 1e-9 && Math.abs(elements.sizes[1] - 0.3) < 1e-9, [...elements.sizes].join());
  // Pieces that touch (a shared position within 1 mm) are one element; a triangle with a missing vertex belongs to none.
  const touching = meshElements([[0, 0, 0], [1, 0, 0], [0, 1, 0], [1.0004, 0, 0], [2, 0, 0], [1, 1, 0], [9, 9, 9]], [0, 1, 2, 3, 4, 5, 6, 7, 99]);
  assert.equal(touching.count, 1);
  assert.deepEqual([...touching.triangleElement], [0, 0, -1]);
  // A strip 40 m long and 0.15 m wide at an angle in plan and height is 0.15 m, whatever the frame.
  const along = [0.6, 0.3, 0.74], norm = Math.hypot(...along), across = [-0.74, 0, 0.6].map(v => v / Math.hypot(0.74, 0.6));
  const corner = (s, t) => along.map((v, i) => v / norm * s + across[i] * t);
  const strip = [[0, 0], [40, 0], [40, 0.15], [0, 0.15]].map(([s, t]) => corner(s, t));
  const slanted = meshElements(strip, [0, 1, 2, 0, 2, 3]);
  assert.ok(Math.abs(slanted.sizes[0] - 0.15) < 1e-6, String(slanted.sizes[0]));
  // Degenerate input falls back to the axis-aligned box: one point, two points, collinear points.
  assert.equal(orientedSecondExtent(new Float64Array([1, 2, 3]), 1), 0);
  assert.equal(orientedSecondExtent(new Float64Array([0, 0, 0, 3, 0, 0]), 2), 0);
  assert.equal(orientedSecondExtent(new Float64Array([0, 0, 0, 1, 0, 0, 3, 0, 0]), 3), 0);
});

test('landmarkGeometry with tiers writes the same vertices and triangles, base first, and says how many each tier has', () => {
  const spec = modelSpec('m', [3, 4]), base = (x, z) => 0.01 * x - 0.02 * z;
  const off = landmarkGeometry(spec, project, base), on = landmarkGeometry(spec, project, base, [0, 0], {tiers: true});
  assert.deepEqual(Object.keys(off), ['geometry', 'finishes'], 'the result has no tiers key without the option');
  // Vertex layout, positions, colours and normals are the same bits; only the index is reordered.
  assert.deepEqual(Object.keys(on.geometry.attributes), Object.keys(off.geometry.attributes));
  for (const name of Object.keys(off.geometry.attributes)) assert.ok(bitsEqual(on.geometry.attributes[name].array, off.geometry.attributes[name].array), name);
  assert.equal(on.geometry.index.array.constructor, off.geometry.index.array.constructor);
  assert.deepEqual(triples(on.geometry.index.array), triples(off.geometry.index.array));
  // Expected triangles per tier from the parts alone.
  const expected = new Array(7).fill(0);
  for (const [name, tier] of Object.entries(PART_TIERS)) expected[tier] += triangleCount(PARTS[name]);
  expected[0] += 2;
  expected[5] += 2;
  assert.deepEqual(on.tiers.counts, expected);
  assert.deepEqual(on.tiers.sizes, [...LANDMARK_TIER_SIZES]);
  assert.equal(expected.reduce((a, b) => a + b, 0), on.geometry.index.count / 3);
  // The first triangles are the base ones: the slab, the hall and the panel (vertices 0-23, 24-47 and 48+).
  const names = Object.keys(PARTS), first = {};
  let vertices = 0;
  for (const name of names) { first[name] = vertices; vertices += landmarkGeometry({origin: [0, 0], parts: [PARTS[name]]}, project, flat).geometry.attributes.position.count; }
  const partOf = vertex => names.findLast(name => first[name] <= vertex);
  const index = on.geometry.index.array;
  let at = 0;
  for (const [tier, count] of expected.entries()) {
    for (let t = 0; t < count; t++, at++) {
      const part = partOf(index[3 * at]);
      if (part === 'panels') assert.equal(tier, index[3 * at] - first.panels < 4 ? 0 : 5, 'panel piece');
      else assert.equal(PART_TIERS[part], tier, `${part} in tier ${tier}`);
    }
  }
  // Inside a tier the triangles keep their order.
  assert.deepEqual([...index.subarray(0, 3)], [...off.geometry.index.array.subarray(0, 3)]);
});

test('a model with no element below the base, a textured model and a model without parts stay as they are', () => {
  const big = modelSpec('b', [0, 0], ['slab', 'hall']);
  const result = landmarkGeometry(big, project, flat, [0, 0], {tiers: true});
  assert.equal(result.tiers, null);
  assert.ok(bitsEqual(result.geometry.index.array, landmarkGeometry(big, project, flat).geometry.index.array));
  const textured = landmarkGeometry(texturedSpec('t', [0, 0]), project, flat, [0, 0], {tiers: true});
  assert.ok(!('tiers' in textured), 'textured: all base, nothing to report');
  assert.deepEqual(textured.finishes, ['paving', null]);
  assert.ok(bitsEqual(textured.geometry.index.array, landmarkGeometry(texturedSpec('t', [0, 0]), project, flat).geometry.index.array));
  assert.equal(landmarkGeometry({origin: [0, 0], parts: []}, project, flat, [0, 0], {tiers: true}).tiers, null);
});

test('with the option off nothing changes: digests of the code before tiers existed', () => {
  assert.equal(digest(geometryData(landmarkGeometry(modelSpec('m', [3, 4]), project, (x, z) => 0.01 * x - 0.02 * z))), BEFORE.model);
  assert.equal(digest(geometryData(landmarkGeometry(texturedSpec('t', [3, 4]), project, () => 1))), BEFORE.textured);
  for (const option of [{}, {tiers: false}, {tiers: 0}, {dropBelow: 0, tiers: undefined}]) {
    assert.equal(digest(geometryData(landmarkGeometry(modelSpec('m', [3, 4]), project, (x, z) => 0.01 * x - 0.02 * z, [0, 0], option))), BEFORE.model, JSON.stringify(option));
  }
  const leaf = computeTile(fictionalLeaf(), tileInfo(manifest));
  assert.equal(digest(leaf.items), BEFORE.leafItems);
  assert.equal(digest(leaf.landmarks), BEFORE.leafLandmarks);
  for (const item of leaf.items) assert.ok(!('tierEnds' in item), item.type);
});

// Batches of three landmarks (two tiered, one textured) and a shell without tiers, tiered and not.
function batches(tiered) {
  const made = createLandmarkBatches();
  const material = 'landmark';
  const entries = [];
  const entry = name => { const e = {index: entries.length, name}; entries.push(e); return e; };
  const specs = [['a', modelSpec('a', [0, 0])], ['b', modelSpec('b', [40, 0], ['mast', 'rail', 'panels', 'slab'])], ['c', modelSpec('c', [80, 0], ['hall', 'wire'])]];
  for (const [name, spec] of specs) {
    const {geometry, tiers} = landmarkGeometry(spec, project, flat, [0, 0], tiered ? {tiers: true} : {});
    made.add(geometry, material, {entry: entry(name), list: 'buildings', tiers});
  }
  // A model written without tiers (as a model of an untiered tile would be) in the same batch: all of it is base. And a textured
  // model with groups (two finishes), which has no tiers and goes to a batch of its own.
  const shell = landmarkGeometry(modelSpec('s', [120, 0], ['hall', 'rail']), project, flat);
  made.add(shell.geometry, material, {entry: entry('shell'), list: 'buildings'});
  const finish = landmarkGeometry(texturedSpec('t', [120, 0]), project, flat, [0, 0], tiered ? {tiers: true} : {});
  made.add(finish.geometry, ['landmarkFinish:paving'], {entry: entry('textured'), list: 'buildings', tiers: finish.tiers});
  return {records: made.finish(), entries};
}

test('a tiered batch writes its index tier by tier across entries and keeps everything else', () => {
  const off = batches(false).records, on = batches(true).records;
  assert.equal(on.length, off.length);
  const plain = on.find(r => r.material === 'landmark'), reference = off.find(r => r.material === 'landmark');
  assert.ok(plain.tierEnds && !reference.tierEnds);
  assert.ok(!on.find(r => r.material === 'landmarkFinish:paving').tierEnds, 'a batch with only untiered pieces is untiered');
  // Same vertices, entries, counts: the layout does not change.
  assert.deepEqual(plain.entries.map(e => e.name), reference.entries.map(e => e.name));
  assert.deepEqual(plain.ends, reference.ends);
  assert.deepEqual(plain.vertexEnds, reference.vertexEnds);
  for (const name of Object.keys(reference.geometry.attributes)) assert.ok(bitsEqual(plain.geometry.attributes[name].array, reference.geometry.attributes[name].array), name);
  assert.deepEqual(plain.geometry.boundingSphere.center, reference.geometry.boundingSphere.center);
  assert.equal(plain.geometry.index.array.constructor, reference.geometry.index.array.constructor);
  // Tier ends rise, end at the batch's triangles and count the tiers plus the base; the thresholds come with them.
  const total = reference.ends.at(-1);
  assert.equal(plain.tierEnds.length, LANDMARK_TIER_SIZES.length + 1);
  assert.deepEqual([...plain.tierSizes], [...LANDMARK_TIER_SIZES]);
  for (let k = 1; k < plain.tierEnds.length; k++) assert.ok(plain.tierEnds[k] >= plain.tierEnds[k - 1], `tier ${k}`);
  assert.equal(plain.tierEnds.at(-1), total);
  assert.equal(plain.geometry.index.count, total * 3);
  assert.ok(plain.tierEnds[0] > 0 && plain.tierEnds[0] < total);
  // The same triangles as the untiered batch, in another order.
  assert.deepEqual(triples(plain.geometry.index.array), triples(reference.geometry.index.array));
  assert.notDeepEqual([...plain.geometry.index.array], [...reference.geometry.index.array]);
  // Every triangle belongs to the entry whose vertex run holds its vertices; the per-tier tables say the same.
  const count = plain.entries.length, owner = triangleEntries(plain.tierEnds, plain.tierEntryEnds, count);
  assert.equal(owner.length, total);
  const index = plain.geometry.index.array;
  for (let t = 0; t < total; t++) {
    const e = owner[t];
    const first = e ? plain.vertexEnds[e - 1] : 0;
    for (let k = 0; k < 3; k++) assert.ok(index[3 * t + k] >= first && index[3 * t + k] < plain.vertexEnds[e], `triangle ${t} of entry ${e}`);
    assert.equal(tieredEntryIndexAt(plain.tierEnds, plain.tierEntryEnds, count, t), e, `lookup of triangle ${t}`);
  }
  assert.equal(tieredEntryIndexAt(plain.tierEnds, plain.tierEntryEnds, count, total), count, 'beyond the batch');
  // Each entry owns as many triangles as it did, and its slices of the tiers are inside the tier.
  const counts = new Array(count).fill(0);
  for (const e of owner) counts[e]++;
  assert.deepEqual(counts.map((n, i) => counts.slice(0, i + 1).reduce((sum, m) => sum + m, 0)), [...plain.ends]);
  for (let tier = 0; tier < plain.tierEnds.length; tier++) {
    for (let e = 0; e < count; e++) {
      const [a, b] = tieredEntryRange(plain.tierEnds, plain.tierEntryEnds, count, e, tier);
      assert.ok(a >= (tier ? plain.tierEnds[tier - 1] : 0) && b <= plain.tierEnds[tier] && a <= b, `entry ${e} tier ${tier}`);
    }
  }
  // The untiered model is all base, so no triangle of it is beyond tierEnds[0].
  const shell = plain.entries.findIndex(e => e.name === 'shell');
  assert.ok(owner.subarray(plain.tierEnds[0]).every(e => e !== shell));
  assert.equal(owner.subarray(0, plain.tierEnds[0]).filter(e => e === shell).length, shell === -1 ? 0 : plain.ends[shell] - plain.ends[shell - 1]);
  assert.ok(shell > 0);
  // Back in entry order it is the untiered batch's index, entry by entry (as sets: the order inside an entry follows its tiers).
  const ordered = entryOrderIndex(index, plain.tierEnds, plain.tierEntryEnds, plain.ends);
  plain.ends.forEach((end, i) => {
    const from = i ? plain.ends[i - 1] : 0;
    assert.deepEqual(triples(ordered, from, end), triples(reference.geometry.index.array, from, end), `entry ${i}`);
  });
});

test('picking on a tiered batch finds the entry of any triangle, drawn or not', () => {
  const {records, entries} = batches(true);
  const record = records.find(r => r.tierEnds), mesh = landmarkBatchMesh({...record, material: landmarkMaterial()});
  const total = record.ends.at(-1), owner = triangleEntries(record.tierEnds, record.tierEntryEnds, record.entries.length);
  for (let t = 0; t < total; t++) assert.equal(mesh.userData.entryAt({faceIndex: t}), record.entries[owner[t]], `face ${t}`);
  assert.equal(mesh.userData.featureAt({faceIndex: 0}), undefined);
  assert.equal(mesh.userData.landmarkTiers.entryCount, record.entries.length);
  // A real ray: straight down onto the tall hall of landmark c hits the roof; the entry is c's, with and without a draw range.
  const target = record.entries.find(e => e.name === 'c');
  const ray = () => new THREE.Raycaster(new THREE.Vector3(80, 100, 0), new THREE.Vector3(0, -1, 0));
  const [hit] = ray().intersectObject(mesh);
  assert.equal(mesh.userData.entryAt(hit), target);
  mesh.geometry.drawRange.count = record.tierEnds[0] * 3;
  assert.equal(mesh.userData.entryAt(ray().intersectObject(mesh)[0]), target);
  // The pick tree is built over the whole index even while a prefix is drawn, and answers the same.
  // (Without a tree, three.js's own raycast stays inside the draw range; the tree has every triangle, so a click can land on
  // a small element that is not drawn, which still selects its landmark.)
  const small = new THREE.Raycaster(new THREE.Vector3(40 - 11, 6.5, 0), new THREE.Vector3(1, 0, 0), 0, 25);  // only landmark b's rail and mast are in reach
  assert.equal(small.intersectObject(mesh).length, 0, 'the rail of landmark b is a tier-6 element: not drawn, not hit');
  buildPickBVH(mesh.geometry);
  const near = small.intersectObject(mesh)[0];
  assert.equal(mesh.userData.entryAt(near).name, 'b', 'with the tree the whole index is searched');
  mesh.geometry.boundsTree = undefined;
});

test('entryGeometry of a tiered batch holds the same vertices and triangles as the untiered one, and the highlight shows all of them', () => {
  const off = batches(false).records.find(r => r.material === 'landmark'), on = batches(true).records.find(r => r.tierEnds);
  const tiers = {sizes: on.tierSizes, ends: on.tierEnds, entryEnds: on.tierEntryEnds, entryCount: on.entries.length};
  for (const chosen of [[0], [1], [2], [3], [0, 2], [1, 3], [0, 1, 2, 3]]) {
    const a = entryGeometry(off.geometry, chosen, off.ends, off.vertexEnds), b = entryGeometry(on.geometry, chosen, on.ends, on.vertexEnds, tiers);
    assert.equal(b.index.count, a.index.count, `entries ${chosen}`);
    for (const name of Object.keys(a.attributes)) assert.ok(bitsEqual(b.attributes[name].array, a.attributes[name].array), name);
    assert.deepEqual(triples(b.index.array), triples(a.index.array), `entries ${chosen}`);
  }
  // Through the mesh: the highlight copies every triangle of the landmark even while the batch draws only its base.
  const mesh = landmarkBatchMesh({...on, material: landmarkMaterial()});
  mesh.geometry.drawRange.count = on.tierEnds[0] * 3;
  const [highlight] = highlightLandmarks([mesh], entry => entry.name === 'a');
  assert.equal(highlight.geometry.index.count, on.ends[0] * 3);
  assert.equal(highlight.geometry.drawRange.count, Infinity);
  assert.equal(highlight.parent, mesh);
  assert.equal(mesh.geometry.drawRange.count, on.tierEnds[0] * 3, 'the batch keeps its range');
  // The untiered mesh behaves as before.
  const plain = landmarkBatchMesh({...off, material: landmarkMaterial()});
  assert.equal(plain.userData.landmarkTiers, undefined);
  assert.equal(plain.userData.entryAt({faceIndex: off.ends[0]}), off.entries[1]);
});

test('the decision: a tier is drawn while its upper bound exceeds the needed size, with hysteresis', () => {
  const view = {viewportHeight: PHONE, fovDegrees: FOV, minPixels: 1.5};
  const scale = pixelScale(PHONE, FOV);
  assert.ok(Math.abs(neededSize(1000, PHONE, FOV, 1.5) - 1.5 * 1000 / scale) < 1e-12);
  const top = LANDMARK_TIER_SIZES.length;
  // Close: everything. At the home view's 454 m the needed size is 0.41 m: tiers 5 and 6 (upper bounds 0.35 and 0.2) are gone.
  assert.equal(landmarkDetailTier({...view, distance: 5}), top);
  assert.equal(landmarkDetailTier({...view, distance: 454}), 4);
  // Far away only the base is drawn; the base is never dropped.
  assert.equal(landmarkDetailTier({...view, distance: 1e6}), 0);
  assert.equal(landmarkDetailTier({...view, distance: 0}), top);
  // minPixels 0 (or no view) draws everything, whatever the distance.
  assert.equal(landmarkDetailTier({...view, minPixels: 0, distance: 1e6}), top);
  assert.equal(landmarkDetailTier({...view, viewportHeight: 0, distance: 1e6}), top);
  assert.equal(landmarkDetailTier({...view, minPixels: -1, distance: 1e6}), top);
  // The edge of tier k: its upper bound is sizes[k - 1]. Drawn up to the bound, dropped beyond it; compared at the bound itself,
  // "greater than" drops it.
  const edge = k => LANDMARK_TIER_SIZES[k - 1] * scale / 1.5;
  for (let k = 1; k <= top; k++) {
    assert.ok(landmarkDetailTier({...view, distance: edge(k) * 0.999}) >= k, `tier ${k} inside its edge`);
    assert.ok(landmarkDetailTier({...view, distance: edge(k) * 1.001}) < k, `tier ${k} beyond its edge`);
    assert.ok(landmarkDetailTier({...view, distance: edge(k)}) < k, `tier ${k} at its edge`);
  }
  // Hysteresis: a dropped tier returns only once the camera is 15% inside the edge; a drawn one stays out to the edge.
  const k = 3, e = edge(k);
  assert.equal(landmarkDetailTier({...view, distance: e * 1.001, current: k}), k - 1, 'dropped beyond the edge');
  assert.equal(landmarkDetailTier({...view, distance: e * 0.999, current: k - 1}), k - 1, 'not back right inside the edge');
  assert.equal(landmarkDetailTier({...view, distance: e / (1 + LANDMARK_TIER_HYSTERESIS) * 1.001, current: k - 1}), k - 1);
  assert.equal(landmarkDetailTier({...view, distance: e / (1 + LANDMARK_TIER_HYSTERESIS) * 0.999, current: k - 1}), k);
  assert.equal(landmarkDetailTier({...view, distance: e * 0.999, current: k}), k, 'stays while drawn');
  // Coming from far in one step restores several tiers; going out drops several.
  assert.equal(landmarkDetailTier({...view, distance: 5, current: 0}), top);
  assert.equal(landmarkDetailTier({...view, distance: 1e6, current: top}), 0);
  // Fewer tiers (a batch with other thresholds) are handled by its own sizes.
  assert.equal(landmarkDetailTier({...view, distance: 5, sizes: [1, 0.5], current: 2}), 2);
  assert.equal(landmarkDetailTier({...view, distance: 1e6, sizes: [1, 0.5]}), 0);
  assert.equal(Object.isFrozen(LANDMARK_TIER_SIZES), true);
});

const tieredMesh = () => {
  const {records} = batches(true);
  const record = records.find(r => r.tierEnds);
  return landmarkBatchMesh({...record, material: landmarkMaterial()});
};

test('applying the rule sets the draw range to the end of the highest tier and restores the whole index', () => {
  const mesh = tieredMesh(), tiers = mesh.userData.landmarkTiers, full = mesh.geometry.index.count;
  const view = {viewportHeight: PHONE, fovDegrees: FOV, minPixels: 1.5};
  assert.equal(mesh.geometry.drawRange.count, Infinity);
  assert.equal(applyLandmarkDetail([mesh], {...view, distance: 1e6}), 1);
  assert.equal(mesh.geometry.drawRange.start, 0);
  assert.equal(mesh.geometry.drawRange.count, tiers.ends[0] * 3);
  assert.ok(tiers.ends[0] * 3 < full);
  assert.equal(applyLandmarkDetail([mesh], {...view, distance: 1e6}), 0);
  // A middle tier draws the prefix up to its end.
  assert.equal(applyLandmarkDetail([mesh], {...view, distance: 300}), 1);
  const tier = mesh.userData.landmarkTier;
  assert.ok(tier > 0 && tier < tiers.sizes.length, String(tier));
  assert.equal(mesh.geometry.drawRange.count, tiers.ends[tier] * 3);
  // Back close, or the rule off: the default range again (what static ranges and uploads expect), not a large number.
  assert.equal(applyLandmarkDetail([mesh], {...view, distance: 1}), 1);
  assert.equal(mesh.geometry.drawRange.count, Infinity);
  applyLandmarkDetail([mesh], {...view, distance: 1e6});
  assert.equal(applyLandmarkDetail([mesh], {...view, minPixels: 0, distance: 1e6}), 1);
  assert.equal(mesh.geometry.drawRange.count, Infinity);
  assert.equal(mesh.geometry.drawRange.start, 0);
  // Meshes that are not tiered are left alone.
  const plain = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  assert.equal(applyLandmarkDetail([plain], {...view, distance: 1e6}), 0);
  assert.equal(plain.geometry.drawRange.count, Infinity);
});

test('the tile model applies it to the drawn leaves by their own distance, never to parents, and restores on off', () => {
  const record = (x0, parent = false) => ({
    entry: {parent}, result: {tieredLandmarks: [tieredMesh()]}, box: new THREE.Box3(new THREE.Vector3(x0, 0, 0), new THREE.Vector3(x0 + 500, 40, 500)),
  });
  const near = record(0), far = record(3000), parent = record(6000, true), bare = {entry: {parent: false}, result: {}, box: near.box};
  const loaded = [near, far, parent, bare];
  const model = createTileModel({frame: {}, loaded: () => loaded}, {});
  const camera = new THREE.PerspectiveCamera(FOV, 1, 1, 1e5);
  camera.position.set(-100, 300, 0);
  const range = r => r.result.tieredLandmarks[0].geometry.drawRange.count;
  // 1.5 px at 279 m needs 0.25 m, at 3.1 km 2.8 m: the far leaf is cut to the base and the near one loses its two smallest tiers.
  assert.equal(model.updateLandmarkDetail(camera, 1.5, PHONE), 2);
  assert.equal(range(far), far.result.tieredLandmarks[0].userData.landmarkTiers.ends[0] * 3);
  assert.equal(range(near), near.result.tieredLandmarks[0].userData.landmarkTiers.ends[5] * 3);
  assert.equal(range(parent), Infinity);
  assert.equal(model.updateLandmarkDetail(camera, 1.5, PHONE), 0);
  // The camera moves next to the near leaf: it is whole again; the far one is not touched.
  camera.position.set(100, 60, 100);
  assert.equal(model.updateLandmarkDetail(camera, 1.5, PHONE), 1);
  assert.equal(range(near), Infinity);
  assert.notEqual(range(far), Infinity);
  // The rule off puts everything back, once.
  assert.equal(model.updateLandmarkDetail(camera, 0, PHONE), 0);
  assert.equal(range(far), Infinity);
  assert.equal(far.result.tieredLandmarks[0].geometry.drawRange.start, 0);
});

test('the phone profiles have the rule on, desktop off', () => {
  // Desktop draws every tier; the phone profiles leave out what is smaller than three quarters of a pixel.
  for (const profile of Object.values(PROFILES)) assert.equal(profile.landmarkDetailMinPixels, profile.name === 'high' ? 0 : 0.75, profile.name);
});

test('the setting reaches the leaf through the manifest, and parents never have it', () => {
  assert.equal('landmarkTiers' in tileInfo(manifest), false);
  for (const value of [false, 0, 1, 'true', null, [true], {}]) assert.equal('landmarkTiers' in tileInfo({...manifest, geometry: {landmark_tiers: value}}), false, JSON.stringify(value));
  const info = tileInfo({...manifest, geometry: {landmark_tiers: true}});
  assert.equal(info.landmarkTiers, true);
  assert.equal('landmarkTiers' in parentInfo(info, {level: 1, leaves: [{column: 2, row: 1}]}), false);
  assert.equal('landmarkTiers' in parentInfo(info, {level: 3, leaves: [{column: 2, row: 1}]}), false);
  // computeTile of a parent ignores it even if it is passed: a parent has no landmark batches and nothing is tiered.
  const parent = computeTile({...fictionalLeaf(), level: 1}, {...info, level: 1, dropBelow: 0.5, leafSize: 500});
  assert.equal(parent.items.some(item => item.type === 'landmarks' || 'tierEnds' in item), false);
});

test('a leaf with the setting has the same landmark triangles, vertices and bytes, in another order', () => {
  const tile = fictionalLeaf();
  const off = computeTile(tile, tileInfo(manifest)), on = computeTile(tile, tileInfo({...manifest, geometry: {landmark_tiers: true}}));
  const offItems = off.items.filter(item => item.type === 'landmarks'), onItems = on.items.filter(item => item.type === 'landmarks');
  assert.equal(onItems.length, offItems.length);
  assert.deepEqual(on.landmarks.refs, off.landmarks.refs);
  assert.deepEqual(on.landmarks.specs, off.landmarks.specs);
  // Everything that is not a landmark batch is the same bits.
  assert.equal(digest(on.items.filter(item => item.type !== 'landmarks')), digest(off.items.filter(item => item.type !== 'landmarks')));
  let tiered = 0, bytes = {on: 0, off: 0};
  onItems.forEach((item, i) => {
    const old = offItems[i];
    assert.equal(item.material, old.material);
    assert.deepEqual(item.ends, old.ends);
    assert.deepEqual(item.entries, old.entries);
    assert.deepEqual(item.vertexEnds, old.vertexEnds);
    for (const name of Object.keys(old.geometry.attributes)) assert.ok(bitsEqual(item.geometry.attributes[name].array, old.geometry.attributes[name].array), name);
    assert.deepEqual(item.geometry.sphere, old.geometry.sphere);
    assert.equal(item.geometry.index.length, old.geometry.index.length);
    assert.deepEqual(triples(item.geometry.index), triples(old.geometry.index));
    bytes.on += item.geometry.index.byteLength; bytes.off += old.geometry.index.byteLength;
    if (!item.tierEnds) { assert.ok(bitsEqual(item.geometry.index, old.geometry.index), 'untiered batches are untouched'); return; }
    tiered++;
    assert.equal(item.tierEnds.at(-1), item.ends.at(-1));
    // Per entry the same triangles, found by the tier tables.
    const count = item.entries.length;
    item.ends.forEach((end, e) => {
      const from = e ? item.ends[e - 1] : 0, mine = [];
      for (let tier = 0; tier < item.tierEnds.length; tier++) {
        const [a, b] = tieredEntryRange(item.tierEnds, item.tierEntryEnds, count, e, tier);
        mine.push(...triples(item.geometry.index, a, b));
      }
      assert.deepEqual(mine.sort(), triples(old.geometry.index, from, end), `entry ${e}`);
    });
  });
  assert.ok(tiered >= 2, 'the hall batch and the memorial batch are tiered');
  assert.equal(bytes.on, bytes.off, 'the index has the same size');
  const textured = onItems.find(item => item.material === 'landmarkFinish:paving');
  assert.ok(!textured.tierEnds, 'a textured model is all base');
  // The audit reads a tiered batch in entry order: the same figures as the untiered leaf.
  const audit = result => auditTile(result).categories.landmarks;
  const a = audit(on), b = audit(off);
  assert.equal(a.triangles, b.triangles);
  assert.deepEqual(a.groups, b.groups);
  assert.equal(a.bytes, b.bytes);
  // untieredItem restores entry order and drops the tier fields, and leaves other items alone.
  const item = onItems.find(it => it.tierEnds), restored = untieredItem(item);
  assert.ok(!('tierEnds' in restored) && !('tierEntryEnds' in restored) && !('tierSizes' in restored));
  assert.equal(restored.geometry.index.length, item.geometry.index.length);
  assert.equal(untieredItem(textured), textured);
  const plain = on.items.find(it => it.type === 'batch');
  assert.equal(untieredItem(plain), plain);
});

test('a model made only of small pieces keeps its largest elements in the base', () => {
  // A fictional memorial: a 0.5 m plinth, a 0.4 m figure and a 5 cm rail. Nothing reaches the 2.5 m base bound, yet the
  // plinth and the figure (at least LANDMARK_BASE_SHARE of the largest element) stay base; only the rail is detail.
  const spec = {origin: [0, 0], parts: [
    {kind: 'box', size: [0.5, 0.5, 0.5], center: [0, 0.25, 0], color: '#888888'},
    {kind: 'box', size: [0.4, 0.9, 0.4], center: [0, 0.95, 0], color: '#888888'},
    {kind: 'box', size: [2, 0.05, 0.05], center: [0, 0.3, 1], color: '#888888'},
  ]};
  const {tiers} = landmarkGeometry(spec, () => [0, 0], () => 0, [0, 0], {tiers: true});
  assert.equal(tiers.counts[0], 24);
  assert.equal(tiers.counts.at(-1), 12);
  assert.equal(tiers.counts.reduce((sum, n) => sum + n, 0), 36);
});
