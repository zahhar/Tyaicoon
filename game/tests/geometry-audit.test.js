import assert from 'node:assert/strict';
import test from 'node:test';
import {MeshoptSimplifier} from 'meshoptimizer';
import {DEFAULT_BUDGETS, INSTANCE_TRIANGLES, auditGeometry, auditTile, categoryOf, markdownReport, mergeReports, pixelsPerMetre, projectedPixelArea, summarize} from '../src/geometry-audit.js';

await MeshoptSimplifier.ready;

// A flat grid of `cells` x `cells` squares of `size` metres in the xz plane at height 0, facing up. Non-indexed
// (triangle soup, flat normals) unless `indexed`.
function grid(cells, size, {indexed = false, origin = [0, 0]} = {}) {
  const side = cells + 1;
  const vertex = (i, j) => [origin[0] + i * size, 0, origin[1] + j * size];
  if (indexed) {
    const position = new Float32Array(side * side * 3), normal = new Float32Array(side * side * 3);
    for (let j = 0; j < side; j++) for (let i = 0; i < side; i++) { position.set(vertex(i, j), (j * side + i) * 3); normal.set([0, 1, 0], (j * side + i) * 3); }
    const index = new Uint32Array(cells * cells * 6);
    let at = 0;
    for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) {
      const a = j * side + i, b = a + 1, c = a + side, d = c + 1;
      index.set([a, c, b, b, c, d], at); at += 6;
    }
    return {attributes: {position: {array: position, itemSize: 3}, normal: {array: normal, itemSize: 3}}, index};
  }
  const corners = [];
  for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) {
    const a = vertex(i, j), b = vertex(i + 1, j), c = vertex(i, j + 1), d = vertex(i + 1, j + 1);
    corners.push(a, c, b, b, c, d);
  }
  const position = new Float32Array(corners.flat()), normal = new Float32Array(corners.length * 3);
  for (let i = 0; i < corners.length; i++) normal.set([0, 1, 0], i * 3);
  return {attributes: {position: {array: position, itemSize: 3}, normal: {array: normal, itemSize: 3}}, index: null};
}

// Top-down view of 10 px per metre: 1000 px tall, 90 degree field of view, 50 m away.
const topDown = {name: 'top', distance: 50, tilt: 0, heightPx: 1000, fovDeg: 90};

test('a quad stored as a triangle soup welds to four vertices and says what indexing saves', () => {
  const quad = grid(1, 10);
  const report = auditGeometry(quad);
  assert.equal(report.triangles, 2);
  assert.equal(report.vertices, 6);
  assert.equal(report.indexed, false);
  assert.equal(report.bytesPerVertex, 24);
  assert.equal(report.uniqueVertices, 4);
  assert.equal(report.verticesPerTriangle, 3);
  assert.equal(report.weldedVerticesPerTriangle, 2);
  // 6 * 24 = 144 bytes as stored; 4 * 24 + 6 * 2 (Uint16 index) = 108 bytes welded.
  assert.equal(report.indexSavingBytes, 36);
  assert.equal(report.area, 100);
  const indexed = auditGeometry(grid(1, 10, {indexed: true}));
  assert.equal(indexed.indexed, true);
  assert.equal(indexed.uniqueVertices, 4);
  assert.equal(indexed.area, 100);
  // Already welded, but a 4-vertex mesh does not need a Uint32 index: 6 * 2 bytes instead of 6 * 4.
  assert.equal(indexed.indexSavingBytes, 12);
});

test('different normals keep coincident positions apart when welding', () => {
  const quad = grid(1, 10);
  // Slot 3 is the second use of a corner (the soup repeats two of the four corners): it now differs from the first.
  quad.attributes.normal.array.set([0, 0, 1], 3 * 3);
  assert.equal(auditGeometry(quad).uniqueVertices, 5);
});

test('a degenerate triangle is counted and has no projected area', () => {
  const position = new Float32Array([0, 0, 0, 1, 0, 0, 0, 0, 1, 5, 5, 5, 5, 5, 5, 6, 5, 5]);
  const report = auditGeometry({attributes: {position: {array: position, itemSize: 3}}, index: null}, {views: [topDown]});
  assert.equal(report.triangles, 2);
  assert.equal(report.degenerate, 1);
  assert.equal(report.areaHistogram['<1e-8'], 1);
  assert.equal(report.area, 0.5);
  // The healthy half square metre is 10 px per metre squared = 50 px2; the degenerate one counts as under 1 px2.
  assert.equal(report.views.top.under1px, 1);
  assert.equal(report.views.top.under4px, 1);
});

test('projected pixel area follows pixels per metre, tilt and the facing of the surface', () => {
  assert.ok(Math.abs(pixelsPerMetre(topDown) - 10) < 1e-9);
  // 100 m2 facing the camera at 10 px/m: 10 000 px2.
  assert.ok(Math.abs(projectedPixelArea(100, [0, 1, 0], topDown) - 10000) < 1e-6);
  // A vertical wall seen from straight above has no projected area.
  assert.ok(projectedPixelArea(100, [1, 0, 0], topDown) < 1e-6);
  // Tilt is the angle from vertical: at 60 degrees a roof shows cos(60) = half its area.
  assert.ok(Math.abs(projectedPixelArea(100, [0, 1, 0], {...topDown, tilt: 60}) - 5000) < 1e-6);
  // Farther away is smaller by the square of the distance.
  assert.ok(Math.abs(projectedPixelArea(100, [0, 1, 0], {...topDown, distance: 100}) - 2500) < 1e-6);

  const report = auditGeometry(grid(1, 10), {views: [topDown, {name: 'far', distance: 5000, tilt: 0, heightPx: 1000, fovDeg: 90}]});
  // Two triangles of 5000 px2 each at the near view, 0.5 px2 at the far one.
  assert.equal(report.views.top.shareUnder1px, 0);
  assert.ok(report.views.top.medianPx2 >= 3000 && report.views.top.medianPx2 <= 10000, String(report.views.top.medianPx2));
  assert.equal(report.views.far.shareUnder1px, 1);
  assert.equal(report.views.far.shareUnder4px, 1);
});

test('a cut-up plane is lossless redundancy to the simplifier, and entry borders stay locked', () => {
  const soup = grid(10, 1);
  assert.equal(soup.index, null);
  const report = auditGeometry(soup, {simplifier: MeshoptSimplifier, views: [topDown]});
  assert.equal(report.triangles, 200);
  const {lossless, views} = report.reducible;
  // The outer border is locked: 40 border vertices need at least 38 triangles, everything inside merges.
  assert.ok(lossless.triangles >= 38 && lossless.triangles <= 60, String(lossless.triangles));
  assert.ok(lossless.share > 0.7);
  assert.ok(views.top.triangles <= lossless.triangles);
  assert.equal(lossless.saved, 200 - lossless.triangles);

  // Two halves as separate entries keep their shared border, so less merges than in one piece.
  const left = grid(10, 1), right = grid(10, 1, {origin: [10, 0]});
  const pair = {attributes: {
    position: {array: Float32Array.from([...left.attributes.position.array, ...right.attributes.position.array]), itemSize: 3},
    normal: {array: Float32Array.from([...left.attributes.normal.array, ...right.attributes.normal.array]), itemSize: 3},
  }, index: null};
  const whole = auditGeometry(pair, {simplifier: MeshoptSimplifier}).reducible.lossless.triangles;
  const entries = auditGeometry(pair, {simplifier: MeshoptSimplifier, ends: Float64Array.from([200, 400])}).reducible.lossless.triangles;
  assert.ok(entries > whole, `${entries} should exceed ${whole}`);
});

test('reports of indexed and non-indexed geometry merge into one', () => {
  const a = auditGeometry(grid(2, 1), {views: [topDown]});
  const b = auditGeometry(grid(3, 1, {indexed: true}), {views: [topDown]});
  const sum = mergeReports([a, b]);
  assert.equal(sum.geometries, 2);
  assert.equal(sum.triangles, a.triangles + b.triangles);
  assert.equal(sum.indexed, false);
  assert.equal(sum.uniqueVertices, a.uniqueVertices + b.uniqueVertices);
  assert.equal(sum.views.top.under1px, a.views.top.under1px + b.views.top.under1px);
  assert.equal(sum.area, a.area + b.area);
});

function fakeTile() {
  const soup = grid(4, 1);
  const instances = n => new Float32Array(16 * n);
  return {
    items: [
      {type: 'batch', material: 'fabric:roof', geometry: soup, ends: Float64Array.from([16, 32])},
      {type: 'batch', material: 'fabric:wall', geometry: grid(1, 1)},
      {type: 'landmarks', material: 'landmark', geometry: grid(1, 1, {indexed: true})},
      {type: 'mesh', material: 'tile:landcover', geometry: grid(2, 5)},
      {type: 'mesh', material: 'tile:plaza:3', geometry: grid(1, 5)},
      {type: 'mesh', material: 'geo:bridge', geometry: grid(1, 5)},
      {type: 'mesh', material: 'geo:water', geometry: grid(1, 5)},
      {type: 'mesh', material: 'mystery:thing', geometry: grid(1, 5)},
      {type: 'street'}, {type: 'vegetation'},
    ],
    street: {surfaces: [{kind: 'asphalt', geometry: grid(2, 3), ends: Float64Array.from([8])}], furniture: [{kind: 'signalLens', matrices: instances(5)}, {kind: 'face:B1', matrices: instances(2)}]},
    decks: [{street: {surfaces: [{kind: 'asphalt', geometry: grid(1, 3)}], furniture: [{kind: 'pole', matrices: instances(3)}]}}],
    vegetation: [{n: 10}, {n: 5}],
    counts: {buildings: 2},
  };
}

test('a tile result is split into stable categories with instanced content estimated', () => {
  const audit = auditTile(fakeTile(), {views: [topDown]});
  assert.deepEqual(Object.keys(audit.categories), [
    'bridges-tunnels', 'geography:water', 'ground', 'landmarks', 'other:mystery:thing', 'plazas', 'roofs', 'street-deck:asphalt', 'street:asphalt', 'walls']);
  assert.equal(audit.categories.roofs.triangles, 32);
  assert.equal(audit.categories.ground.triangles, 8);
  assert.equal(audit.categories['street:asphalt'].triangles, 8);
  assert.equal(audit.categories.landmarks.indexed, true);
  assert.equal(audit.triangles, 32 + 2 + 2 + 8 + 2 + 2 + 2 + 2 + 8 + 2);
  const {trees, furniture} = audit.instanced;
  assert.equal(trees.count, 15);
  assert.equal(trees.triangles.near, 15 * INSTANCE_TRIANGLES.tree.near);
  assert.equal(trees.triangles.impostor, 30);
  assert.equal(furniture.kinds.signalLens.instances, 5);
  assert.equal(furniture.kinds.signalLens.triangles, 5 * 80);
  assert.equal(furniture.kinds['face:B1'].trianglesPerInstance, 2);
  assert.equal(furniture.kinds.pole.trianglesPerInstance, 12);
  assert.equal(furniture.triangles, 400 + 4 + 36);
  assert.ok(audit.leaf.bytes > 0);
  assert.equal(categoryOf({type: 'mesh', material: ['court:tennis', 'x']}), 'courts');
  assert.equal(categoryOf({type: 'mesh', material: 'shell:metal'}), 'landmarks');
});

test('the summary ranks findings by what they would save and respects budgets', () => {
  const tiles = [{key: '0,0', audit: auditTile(fakeTile(), {views: [topDown], simplifier: MeshoptSimplifier})}, {key: '1,0', audit: auditTile(fakeTile(), {views: [topDown], simplifier: MeshoptSimplifier})}];
  const strict = {indexSavingMinBytes: 1, indexSavingShare: 0.01, losslessShare: 0.01, reducibleMinTriangles: 1, viewShare: 0.01,
    subPixelMinTriangles: 1, subPixelShare: 0.01, leafTriangles: 10, quantiseMinBytes: 1, quantiseShare: 0.01, treeNearOverStatic: 1};
  const summary = summarize(tiles, {budgets: strict});
  assert.equal(summary.leaves, 2);
  assert.equal(summary.total.triangles, tiles[0].audit.triangles * 2);
  assert.equal(summary.categories.roofs.triangles, 64);
  assert.ok(Math.abs(Object.values(summary.categories).reduce((s, c) => s + c.shareOfTriangles, 0) - 1) < 1e-9);
  const rungs = new Set(summary.findings.map(f => f.rung));
  for (const rung of ['index and weld', 'simplify, locked borders', 'quantise attributes', 'LOD or impostor', 'budgets']) assert.ok(rungs.has(rung), `${rung} in ${[...rungs]}`);
  const impacts = summary.findings.map(f => f.impact);
  assert.deepEqual(impacts, [...impacts].sort((a, b) => b - a));
  assert.ok(summary.findings.every(f => f.message && f.remedy && f.saving));
  assert.equal(summary.heaviest.length, 2);
  // With the default budgets a tiny tile is within every limit.
  assert.deepEqual(summarize(tiles).findings.map(f => f.rung).filter(r => r !== 'LOD or impostor'), []);
  assert.equal(DEFAULT_BUDGETS.leafVertices, 600000);
  assert.match(markdownReport(summary), /## Findings[\s\S]*Heaviest leaves/);
});
