import assert from 'node:assert/strict';
import test from 'node:test';
import {DEFAULT_SWEEP_DISTANCES, SWEEP_PREFIX, auditGeometry, auditTile, isSweepView, markdownReport, mergeReports, summarize, sweepViews} from '../src/geometry-audit.js';
import {footprintShape} from '../src/footprint-shape.js';
import {computeTile} from '../src/geometry.js';
import {tileInfo} from '../src/tile-build.js';
import {buildingEntryGroups, isIrregularHip} from '../scripts/lib/audit-building-groups.mjs';

// Fictional data only. Triangles are hand-made: a unit-normal-up quad grid with a known area per triangle.

// `cells` x `cells` squares of `size` metres facing up, as a triangle soup: 2 * cells^2 triangles of size^2 / 2 m2.
function grid(cells, size) {
  const corners = [];
  for (let j = 0; j < cells; j++) for (let i = 0; i < cells; i++) {
    const a = [i * size, 0, j * size], b = [(i + 1) * size, 0, j * size], c = [i * size, 0, (j + 1) * size], d = [(i + 1) * size, 0, (j + 1) * size];
    corners.push(a, c, b, b, c, d);
  }
  const position = new Float32Array(corners.flat()), normal = new Float32Array(corners.length * 3);
  for (let i = 0; i < corners.length; i++) normal.set([0, 1, 0], i * 3);
  return {attributes: {position: {array: position, itemSize: 3}, normal: {array: normal, itemSize: 3}}, index: null};
}

function concat(...packs) {
  const join = name => Float32Array.from(packs.flatMap(pack => [...pack.attributes[name].array]));
  return {attributes: {position: {array: join('position'), itemSize: 3}, normal: {array: join('normal'), itemSize: 3}}, index: null};
}

// Top-down, 10 px per metre (1000 px, 90 degree field, 50 m): a 1 m2 triangle pair is 100 px2 each half.
const near = {name: 'near', distance: 50, tilt: 0, heightPx: 1000, fovDeg: 90};
// 1 px per metre at 500 m: a 0.5 m2 triangle is 0.5 px2 (under 1), a 8 m2 triangle is 8 px2.
const far = {name: 'far', distance: 500, tilt: 0, heightPx: 1000, fovDeg: 90};

// A roof batch of three entries: a gabled building of 2 triangles of 0.5 m2 (grid 1 x 1 m), an irregular hip of 8 triangles
// of 0.5 m2 (2 x 2 cells of 1 m), a gabled building of 2 triangles of 8 m2 (one 4 m cell).
function roofBatch() {
  return {type: 'batch', material: 'fabric:roof', geometry: concat(grid(1, 1), grid(2, 1), grid(1, 4)), entries: Int32Array.from([2, 0, 1]), ends: Float64Array.from([2, 10, 12])};
}
const entryGroups = {form: ['hipped:irregular', 'gabled', 'gabled'], family: ['plaster', 'brick', 'brick']};

test('roof triangles are split by entry group with buildings, size and sub-pixel shares', () => {
  const audit = auditTile({items: [roofBatch()]}, {views: [near, far], entryGroups});
  const roofs = audit.categories.roofs;
  assert.equal(roofs.triangles, 12);
  // Entry order in the batch is 2, 0, 1: the first run (2 triangles) is entry 2 'gabled'.
  assert.deepEqual(Object.keys(roofs.groups), ['form', 'family']);
  const {form, family} = roofs.groups;
  assert.deepEqual(Object.keys(form).sort(), ['gabled', 'hipped:irregular']);
  assert.equal(form.gabled.buildings, 2);
  assert.equal(form.gabled.triangles, 4);
  assert.equal(form['hipped:irregular'].buildings, 1);
  assert.equal(form['hipped:irregular'].triangles, 8);
  assert.equal(form['hipped:irregular'].trianglesPerBuilding, 8);
  assert.equal(form.gabled.trianglesPerBuilding, 2);
  // Gabled entry 2 is the first run (0.5 m2 triangles) and entry 1 the last (8 m2 triangles).
  assert.equal(form.gabled.views.far.under1px, 2);
  assert.equal(form.gabled.views.far.shareUnder1px, 0.5);
  assert.equal(form['hipped:irregular'].views.far.under1px, 8);
  assert.equal(form['hipped:irregular'].views.far.shareUnder1px, 1);
  assert.equal(form['hipped:irregular'].views.near.under1px, 0);
  assert.ok(Math.abs(form['hipped:irregular'].medianAreaM2 - 0.5) / 0.5 < 0.3, String(form['hipped:irregular'].medianAreaM2));
  assert.equal(family.plaster.triangles, 8);
  assert.equal(family.brick.buildings, 2);
  // The groups of a dimension partition the category.
  for (const table of Object.values(roofs.groups)) {
    assert.equal(Object.values(table).reduce((sum, g) => sum + g.triangles, 0), roofs.triangles);
    assert.equal(Object.values(table).reduce((sum, g) => sum + g.views.far.under1px, 0), roofs.views.far.under1px);
  }
  // Nothing else is grouped, except the landmark materials; the total carries no groups.
  assert.equal(audit.total.groups, undefined);
});

test('triangles after the last end and entries without a key are filed as unmapped', () => {
  const batch = {...roofBatch(), ends: Float64Array.from([2, 10, 10])};
  const audit = auditTile({items: [batch]}, {views: [far], entryGroups: {form: ['a', 'b']}});
  // The first run belongs to entry 2, which has no key; the third run is empty; the last two triangles are after the
  // last end. Both are 'unmapped' (2 + 2 triangles); only the first counts as a building.
  const {form} = audit.categories.roofs.groups;
  assert.equal(form.a.triangles, 8);
  assert.equal(form.unmapped.triangles, 4);
  assert.equal(form.unmapped.buildings, 1);
  assert.equal(form.b, undefined);
});

test('walls and other categories are not grouped without entry groups, and landmarks group by material', () => {
  const plain = auditTile({items: [roofBatch()]}, {views: [far]});
  assert.equal(plain.categories.roofs.groups, undefined);
  const landmarks = auditTile({items: [
    {type: 'landmarks', material: 'landmarkFinish:brick', geometry: grid(2, 1), ends: Float64Array.from([4, 8])},
    {type: 'landmarks', material: 'landmark', geometry: grid(1, 1)},
  ]}, {views: [far]});
  const {material} = landmarks.categories.landmarks.groups;
  assert.equal(material['landmarkFinish:brick'].buildings, 2);
  assert.equal(material['landmarkFinish:brick'].triangles, 8);
  assert.equal(material.landmark.triangles, 2);
});

test('mergeReports sums groups across leaves and summarize ranks waste by absolute count', () => {
  const leaf = () => auditTile({items: [roofBatch(), {type: 'mesh', material: 'tile:landcover', geometry: grid(1, 1)}]}, {views: [far], entryGroups});
  const merged = mergeReports([leaf().categories.roofs, leaf().categories.roofs]);
  assert.equal(merged.groups.form['hipped:irregular'].triangles, 16);
  assert.equal(merged.groups.form['hipped:irregular'].buildings, 2);
  assert.equal(merged.groups.form.gabled.views.far.under1px, 4);
  assert.equal(merged.groups.form.gabled.trianglesPerBuilding, 2);

  const summary = summarize([{key: '0,0', audit: leaf()}, {key: '1,0', audit: leaf()}]);
  const roofs = summary.categories.roofs;
  assert.equal(roofs.groups.form['hipped:irregular'].triangles, 16);
  // Ground: 2 triangles x 2 leaves, all 0.5 px2 (100 percent under 1 px2) but only 4 triangles; the roofs have more in
  // absolute terms even at a lower share.
  assert.equal(summary.categories.ground.views.far.shareUnder1px, 1);
  assert.equal(summary.waste[0].category, 'roofs');
  assert.equal(summary.waste[0].scope, 'category');
  // Per leaf, 2 + 8 roof triangles of 0.5 m2 are under 1 px2 at 'far' (the two of 8 m2 are not), two leaves.
  assert.equal(summary.waste[0].under1px, 2 * (2 + 8));
  const counts = summary.waste.map(row => row.under1px);
  assert.deepEqual(counts, [...counts].sort((a, b) => b - a));
  const irregular = summary.waste.find(row => row.group === 'hipped:irregular');
  assert.equal(irregular.dimension, 'form');
  assert.equal(irregular.under1px, 16);
  assert.ok(Math.abs(irregular.shareOfViewUnder1px - 16 / summary.total.views.far.under1px) < 1e-9);
  // Families are not ranked (they partition the same triangles as the forms).
  assert.ok(!summary.waste.some(row => row.dimension === 'family'));
  const markdown = markdownReport(summary);
  assert.match(markdown, /### roofs by building form/);
  assert.match(markdown, /hipped:irregular \| 2 \| 16 \|/);
  assert.match(markdown, /### roofs by building family/);
  assert.match(markdown, /### Wasted triangles, largest first/);
});

test('sweep views are named by profile and distance and do not leak into the review tables or findings', () => {
  const sweep = {distances: [100, 500, 1000], profiles: [{name: 'phone', heightPx: 1000}, {name: 'desktop', heightPx: 2000}], tilt: 0, fovDeg: 90};
  const views = sweepViews(sweep);
  assert.equal(views.length, 6);
  assert.deepEqual(views[0], {name: 'sweep:phone:100', distance: 100, tilt: 0, heightPx: 1000, fovDeg: 90});
  assert.ok(views.every(view => isSweepView(view.name) && view.name.startsWith(SWEEP_PREFIX)));
  assert.deepEqual([...DEFAULT_SWEEP_DISTANCES], [300, 600, 900, 1500, 2500, 4000, 6000]);

  // Triangles facing up: 12 roof triangles (10 of 0.5 m2, 2 of 8 m2) and 2 ground triangles of 0.5 m2. With a 90 degree
  // field, pxPerM = heightPx / 2 / distance: the phone (1000 px) has 5 px/m at 100 m, 1 at 500 m and 0.5 at 1000 m; the
  // desktop (2000 px) has 2 px/m at 500 m and 1 at 1000 m.
  const audit = auditTile({items: [roofBatch(), {type: 'mesh', material: 'tile:landcover', geometry: grid(1, 1)}]}, {views: [near, ...views], entryGroups});
  assert.equal(audit.categories.roofs.views['sweep:phone:100'].histogram, undefined);
  assert.equal(audit.categories.roofs.groups.form.gabled.views['sweep:phone:100'].histogram, undefined);
  const summary = summarize([{key: '0,0', audit}], {sweep, budgets: {subPixelMinTriangles: 1, subPixelShare: 0.01}});
  assert.ok(summary.findings.every(f => !String(f.metric).includes('sweep')));
  assert.ok(summary.waste.every(row => !isSweepView(row.view)));
  const phone = summary.sweep.profiles.phone;
  assert.equal(phone.heightPx, 1000);
  const total = phone.rows[0];
  assert.equal(total.category, 'total');
  assert.equal(total.triangles, 14);
  // Phone, 90 degree field: pxPerM = 500 / distance. A 0.5 m2 triangle: 0.5 * (500/d)^2 px2; an 8 m2 one 8 * (500/d)^2.
  const at = distance => total.at.find(a => a.distance === distance);
  assert.equal(at(100).under1px, 0);
  // At 500 m (1 px/m): the 12 small triangles are 0.5 px2 and the two big ones 8 px2.
  assert.equal(at(500).under1px, 12);
  assert.equal(at(500).under4px, 12);
  // At 1000 m (0.5 px/m): small 0.125 px2, big 2 px2.
  assert.equal(at(1000).under1px, 12);
  assert.equal(at(1000).under4px, 14);
  assert.equal(at(100).under4px, 0);
  const roofRow = phone.rows.find(r => r.category === 'roofs' && !r.group);
  assert.equal(roofRow.at.find(a => a.distance === 500).under1px, 10);
  assert.equal(roofRow.at.find(a => a.distance === 1000).under4px, 12);
  const irregular = phone.rows.find(r => r.group === 'hipped:irregular');
  assert.equal(irregular.dimension, 'form');
  assert.equal(irregular.at.find(a => a.distance === 500).under1px, 8);
  const desktop = summary.sweep.profiles.desktop.rows[0];
  // Desktop at 1000 m is 1 px/m: the same as the phone at 500 m.
  assert.equal(desktop.at.find(a => a.distance === 1000).under1px, 12);
  const markdown = markdownReport(summary);
  assert.match(markdown, /## Distance sweep/);
  assert.match(markdown, /### phone \(1000 px tall\), under 1 px2/);
  assert.match(markdown, /### desktop \(2000 px tall\), under 4 px2/);
  assert.match(markdown, /\| roofs \/ hipped:irregular \| 8 \|/);
  // The review table has only the real views as columns.
  assert.ok(!/<1 px2 sweep/.test(markdown));
  assert.match(markdown, /<1 px2 near/);
});

test('a sweep distance far enough makes every triangle sub-pixel, and none is under 1 px2 up close', () => {
  const report = auditGeometry(grid(4, 1), {views: sweepViews({distances: [10, 10000], profiles: [{name: 'p', heightPx: 1000}], tilt: 0, fovDeg: 90})});
  assert.equal(report.views['sweep:p:10'].under1px, 0);
  assert.equal(report.views['sweep:p:10000'].under1px, 32);
  assert.equal(report.views['sweep:p:10000'].under4px, 32);
  assert.equal(report.views['sweep:p:10000'].shareUnder1px, 1);
});

// --- Building forms from the source features ---------------------------------------------------------------------

const ORIGIN = [25.255, 54.7];
const metresLon = 111320 * Math.cos(ORIGIN[1] * Math.PI / 180), metresLat = 111132;
const lonLat = (x, z) => [ORIGIN[0] + x / metresLon, ORIGIN[1] - z / metresLat];
const ring = points => [...points, points[0]].map(([x, z]) => lonLat(x, z));
const square = (x0, z0, x1, z1) => [ring([[x0, z0], [x1, z0], [x1, z1], [x0, z1]])];
const manifest = {version: 3, origin: ORIGIN, tile_size_m: 500, bbox: [...lonLat(0, 2000), ...lonLat(2000, 0)], terrain: {datum_m: 100}, totals: {land_cover: 0}};

function fictionalTile() {
  const fabric = (id, polygon, height, family, roof) => ({type: 'Feature', id, geometry: {type: 'Polygon', coordinates: polygon},
    properties: {height_m: height, height_status: 'Observed', fabric: {family, roof}}});
  const courtyard = [ring([[1300, 800], [1352, 800], [1352, 836], [1300, 836]]), ring([[1314, 812], [1314, 824], [1338, 824], [1338, 812]]).reverse()];
  return {
    version: 3, column: 2, row: 1, bbox: [...lonLat(1000, 1000), ...lonLat(1500, 500)],
    buildings: [
      fabric('hip', square(1100, 700, 1124, 716), 14, 'plaster', 'hipped'),
      fabric('gable', square(1140, 700, 1160, 712), 9, 'brick', 'gabled'),
      fabric('slab', square(1180, 700, 1210, 722), 22, 'panel', 'flat'),
      fabric('wing', [ring([[1100, 760], [1130, 760], [1130, 772], [1112, 772], [1112, 790], [1100, 790]])], 12, 'plaster', 'hipped'),
      fabric('court', courtyard, 16, 'office', 'hipped'),
    ],
    geography: [], context: [], vegetation: [], land_cover: null, architecture: [],
    terrain: {bbox: [lonLat(900, 1100)[0], lonLat(1600, 400)[1], lonLat(1600, 400)[0], lonLat(900, 1100)[1]], rows: 8, columns: 8,
      elevations: Array.from({length: 64}, (_, i) => 120 + (i % 8) * 0.5 + Math.floor(i / 8) * 0.25)},
  };
}

test('the irregular hip predicate follows the roof builder: an L wing and a courtyard are irregular, a rectangle is not', () => {
  const tile = fictionalTile();
  const project = ([lon, lat]) => [(lon - ORIGIN[0]) * metresLon, (ORIGIN[1] - lat) * metresLat];
  const verdict = id => {
    const feature = tile.buildings.find(b => b.id === id);
    return isIrregularHip(footprintShape(feature.geometry.coordinates, project), feature.properties.height_m);
  };
  assert.equal(verdict('hip'), false);
  assert.equal(verdict('wing'), true);
  assert.equal(verdict('court'), true);
});

test('entries of a real tile build map back to their source features: form, irregular hip and family', () => {
  const info = tileInfo(manifest), tile = fictionalTile();
  const result = computeTile(tile, info);
  const groups = buildingEntryGroups(tile, result, info);
  const entries = result.entries.refs.length;
  assert.equal(groups.form.length, entries);
  assert.equal(entries, 5);
  const byId = Object.fromEntries(Array.from(result.entries.refs, (ref, i) => [tile.buildings[ref].id, {form: groups.form[i], family: groups.family[i]}]));
  assert.deepEqual(byId, {
    hip: {form: 'hipped', family: 'plaster'}, gable: {form: 'gabled', family: 'brick'}, slab: {form: 'flat', family: 'panel'},
    wing: {form: 'hipped:irregular', family: 'plaster'}, court: {form: 'hipped:irregular', family: 'office'},
  });

  const audit = auditTile(result, {views: [near], entryGroups: groups});
  for (const category of ['roofs', 'walls']) {
    const {form, family} = audit.categories[category].groups;
    assert.deepEqual(Object.keys(form).sort(), ['flat', 'gabled', 'hipped', 'hipped:irregular']);
    assert.equal(form['hipped:irregular'].buildings, 2);
    assert.equal(Object.values(form).reduce((sum, g) => sum + g.triangles, 0), audit.categories[category].triangles);
    assert.equal(Object.values(family).reduce((sum, g) => sum + g.triangles, 0), audit.categories[category].triangles);
    assert.equal(form.unmapped, undefined);
  }
  // The irregular hips are cut on a grid: far more triangles per building than a plain hipped roof.
  const {form} = audit.categories.roofs.groups;
  assert.ok(form['hipped:irregular'].trianglesPerBuilding > 3 * form.hipped.trianglesPerBuilding,
    `${form['hipped:irregular'].trianglesPerBuilding} vs ${form.hipped.trianglesPerBuilding}`);
});

test('a feature without fabric is massing, a missing one unknown, a multi-part footprint is irregular when any part is', () => {
  const rect = square(0, 0, 20, 10), wing = [ring([[0, 0], [30, 0], [30, 12], [12, 12], [12, 30], [0, 30]])];
  const tile = {
    column: 0, row: 0, bbox: [...lonLat(0, 500), ...lonLat(500, 0)],
    buildings: [
      {id: 'plain', geometry: {type: 'Polygon', coordinates: rect}, properties: {height_m: 8}},
      {id: 'multi', geometry: {type: 'MultiPolygon', coordinates: [rect, wing]}, properties: {height_m: 8, fabric: {family: 'brick', roof: 'hipped'}}},
    ],
  };
  const info = {origin: ORIGIN, tile_size_m: 500, bbox: manifest.bbox};
  const groups = buildingEntryGroups(tile, {entries: {refs: Int32Array.from([0, 1, 1, -1, 2 ** 24 + 3])}}, info);
  assert.deepEqual(groups.form, ['massing', 'hipped:irregular', 'hipped:irregular', 'unknown', 'unknown']);
  assert.deepEqual(groups.family, ['massing', 'brick', 'brick', 'unknown', 'unknown']);
  // A stub predicate decides the irregular case; the cache gives one verdict per feature.
  let calls = 0;
  const stub = buildingEntryGroups(tile, {entries: {refs: Int32Array.from([1, 1])}}, info, {irregular: () => { calls++; return false; }});
  assert.deepEqual(stub.form, ['hipped', 'hipped']);
  assert.equal(calls, 2); // two polygons, once per feature
});
