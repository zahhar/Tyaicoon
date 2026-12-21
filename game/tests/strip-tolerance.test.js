import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {computeStreetSpace} from '../src/street-space.js';
import {computeTile} from '../src/geometry.js';
import {parentInfo} from '../src/hlod.js';
import {tileInfo} from '../src/tile-build.js';

// Fictional streets only. `geometry.strip_tolerance_m` (opt-in leaf setting, docs/GEOMETRY-AUDIT.md) merges the sample points of
// kerbs, markings and trolley wires that lie within the tolerance of the line through their neighbours, in plan and in height.
const project = point => point;
const road = (id, coordinates, properties) => ({
  id, geometry: {type: 'LineString', coordinates},
  properties: {kind: 'road', surface: 'asphalt', width: 9, lanes: 3, ...properties},
});
const arc = (cx, cz, radius, from, to, n) => Array.from({length: n + 1}, (_, i) => {
  const t = from + (to - from) * i / n;
  return [cx + radius * Math.cos(t), cz + radius * Math.sin(t)];
});
const hill = (x, z) => 2.2 * Math.exp(-(((x - 70) / 18) ** 2 + ((z - 120) / 40) ** 2));
const slope = (x, z) => 0.004 * x - 0.002 * z + hill(x, z);
const flat = () => 0;
const sidewalks = {sidewalk: {left: 'yes', right: 'yes'}};
const network = () => [
  road('main', [[0, 0], [40, 0], [60, 0], [100, 0], [140, 0]], {width: 8, lanes: 2, ...sidewalks, trolleyWire: true, transitLanes: [1]}),
  road('side', [[60, 0], [60, 45]], {width: 5, lanes: 1, ...sidewalks}),
  road('bend', arc(0, 60, 80, -0.9, 0.5, 28).map(([x, z]) => [x + 10, z + 20]), {width: 9, lanes: 3, ...sidewalks, cycleway: {right: 'lane'}}),
  road('over', [[0, 120], [35, 120], [70, 120], [105, 120], [140, 120]], {width: 7, lanes: 2, ...sidewalks}),
  {id: 'zebra', geometry: {type: 'Point', coordinates: [30, 0]}, properties: {kind: 'crossing', roadBearing: 90, roadWidth: 8}},
];

function digest(street) {
  const hash = crypto.createHash('sha256');
  for (const {kind, geometry, features, ends} of [...street.surfaces].sort((a, b) => a.kind.localeCompare(b.kind))) {
    hash.update(kind);
    for (const name of Object.keys(geometry.attributes).sort()) {
      const {array} = geometry.attributes[name];
      hash.update(Buffer.from(array.buffer, array.byteOffset, array.byteLength));
    }
    hash.update(JSON.stringify(ends));
    hash.update(JSON.stringify(features.map(f => f.id)));
  }
  for (const {kind, matrices} of [...street.furniture].sort((a, b) => a.kind.localeCompare(b.kind))) {
    hash.update(kind);
    hash.update(Buffer.from(matrices.buffer, matrices.byteOffset, matrices.byteLength));
  }
  return hash.digest('hex');
}
// Output of the code before the setting existed, on network() over `slope`: a leaf, and a level-1 parent with shifted uvs.
const BEFORE_LEAF = 'c255d6f3ba75d59085022500278b3c53085367ea0d7fdab640834a4da64fb11e';
const BEFORE_PARENT = '0109eb37155dccf52bccf0b4711fc240e4f812ebb69445ca4de701da522a6f49';

const build = (features, elevation, options = {}) => computeStreetSpace(features, project, elevation, new Map(), options);
const surfaceOf = (street, kind) => street.surfaces.find(surface => surface.kind === kind);
const triangles = surface => (surface ? surface.geometry.attributes.position.array.length / 9 : 0);

// The steps of a kerb or strip batch: runs of six vertices that lie flat are a step's top (aL aR bL / aR bR bL); vertical ones
// (kerb faces) are skipped.
function steps(surface) {
  const P = surface.geometry.attributes.position.array, out = [];
  for (let g = 0; g + 18 <= P.length; g += 18) {
    const v = k => [P[g + 3 * k], P[g + 3 * k + 1], P[g + 3 * k + 2]];
    const u = [v(1)[0] - v(0)[0], v(1)[1] - v(0)[1], v(1)[2] - v(0)[2]], w = [v(2)[0] - v(0)[0], v(2)[1] - v(0)[1], v(2)[2] - v(0)[2]];
    const n = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
    if (Math.abs(n[1]) / Math.hypot(...n) > 0.5) out.push({aL: v(0), aR: v(1), bL: v(2), bR: v(4)});
  }
  return out;
}
// Single-quad strips (markings, wires) are six vertices a step.
function flatSteps(surface) {
  const P = surface.geometry.attributes.position.array, out = [];
  for (let g = 0; g + 18 <= P.length; g += 18) {
    const v = k => [P[g + 3 * k], P[g + 3 * k + 1], P[g + 3 * k + 2]];
    out.push({aL: v(0), aR: v(1), bL: v(2), bR: v(4)});
  }
  return out;
}
const edgeSegments = list => list.flatMap(s => [[s.aL, s.bL], [s.aR, s.bR]]);
const edgePoints = list => list.flatMap(s => [s.aL, s.aR, s.bL, s.bR]);
// Largest distance of the baseline's edge points from the simplified edges, as {plan, height} at the nearest segment
// (nearest in the larger of the two).
function deviation(before, after) {
  const segments = edgeSegments(after);
  let plan = 0, height = 0;
  for (const p of edgePoints(before)) {
    let best = null;
    for (const [a, b] of segments) {
      const dx = b[0] - a[0], dz = b[2] - a[2], squared = dx * dx + dz * dz;
      const t = squared < 1e-12 ? 0 : Math.min(1, Math.max(0, ((p[0] - a[0]) * dx + (p[2] - a[2]) * dz) / squared));
      const d = {plan: Math.hypot(p[0] - a[0] - t * dx, p[2] - a[2] - t * dz), height: Math.abs(p[1] - (a[1] + (b[1] - a[1]) * t))};
      if (!best || Math.max(d.plan, d.height) < Math.max(best.plan, best.height)) best = d;
    }
    plan = Math.max(plan, best.plan);
    height = Math.max(height, best.height);
  }
  return {plan, height};
}
const has = (points, p) => points.some(q => Math.hypot(q[0] - p[0], q[1] - p[1], q[2] - p[2]) < 1e-6);

test('without the setting the street is bit-identical to the code before it, in leaves and in parents', () => {
  for (const options of [{}, {stripTolerance: 0}, {stripTolerance: undefined}, {stripTolerance: -1}, {stripTolerance: 0, dropBelow: 0}]) {
    assert.equal(digest(build(network(), slope, options)), BEFORE_LEAF, JSON.stringify(options));
  }
  const parent = {uvOrigin: [3.5, -12], dropBelow: 0.5};
  assert.equal(digest(build(network(), slope, parent)), BEFORE_PARENT);
  // A parent ignores the setting: it leaves thin strips out anyway and is never touched by it.
  for (const stripTolerance of [0.005, 0.02]) assert.equal(digest(build(network(), slope, {...parent, stripTolerance})), BEFORE_PARENT, String(stripTolerance));
});

test('a straight kerb on flat ground is one segment, its markings and wires follow the same rule', () => {
  const features = [road('flat', [[0, 0], [40, 0], [100, 0]], {width: 8, lanes: 2, ...sidewalks, trolleyWire: true})];
  const before = build(features, flat), after = build(features, flat, {stripTolerance: 0.005});
  assert.ok(triangles(surfaceOf(before, 'kerb')) > 100);
  // One top and two faces, two triangles each, for each of the two kerbs.
  assert.equal(triangles(surfaceOf(after, 'kerb')), 12);
  const xs = new Set(surfaceOf(after, 'kerb').geometry.attributes.position.array.filter((_, i) => i % 3 === 0));
  assert.deepEqual([...xs].sort((a, b) => a - b), [0, 100]);
  // The wire (two of them over the one lane) runs the whole way: two triangles each.
  assert.equal(triangles(surfaceOf(after, 'wire')), 4);
  // The surfaces that are not thin are untouched.
  for (const kind of ['asphalt', 'pavement']) assert.deepEqual(surfaceOf(after, kind).geometry.attributes.position.array, surfaceOf(before, kind).geometry.attributes.position.array, kind);
});

test('a curved kerb keeps its shape within the tolerance and still has fewer segments', () => {
  const features = [road('bend', arc(0, 60, 80, -0.9, 0.5, 40), {width: 9, lanes: 3, ...sidewalks, cycleway: {right: 'lane'}})];
  const before = build(features, flat);
  for (const tolerance of [0.005, 0.01, 0.02]) {
    const after = build(features, flat, {stripTolerance: tolerance});
    for (const kind of ['kerb', 'marking']) {
      const [b, a] = [surfaceOf(before, kind), surfaceOf(after, kind)];
      assert.ok(triangles(a) < triangles(b), `${kind} ${tolerance}: ${triangles(a)} < ${triangles(b)}`);
      const {plan, height} = deviation(kind === 'kerb' ? steps(b) : flatSteps(b), kind === 'kerb' ? steps(a) : flatSteps(a));
      assert.ok(plan <= tolerance + 1e-9 && height <= tolerance + 1e-9, `${kind} ${tolerance}: plan ${plan}, height ${height}`);
    }
    // A bend of radius 80 m is not a straight line: more than the two kerbs' end segments remain.
    assert.ok(triangles(surfaceOf(after, 'kerb')) > 12 * 3, String(tolerance));
  }
  // A coarser tolerance never keeps more.
  const counts = [0.005, 0.01, 0.02].map(stripTolerance => triangles(surfaceOf(build(features, flat, {stripTolerance}), 'kerb')));
  assert.ok(counts[0] >= counts[1] && counts[1] >= counts[2], counts.join(' >= '));
});

test('a kerb over a hill keeps its height within the tolerance and keeps the crest', () => {
  const features = [road('over', [[0, 120], [35, 120], [70, 120], [105, 120], [140, 120]], {width: 7, lanes: 2, ...sidewalks})];
  const before = build(features, slope);
  const baseKerb = surfaceOf(before, 'kerb');
  const top = surface => Math.max(...steps(surface).flatMap(s => [s.aL[1], s.aR[1], s.bL[1], s.bR[1]]));
  for (const tolerance of [0.005, 0.01, 0.02]) {
    const after = build(features, slope, {stripTolerance: tolerance});
    const kerb = surfaceOf(after, 'kerb');
    assert.ok(triangles(kerb) < triangles(baseKerb), String(tolerance));
    // The hill is 2.2 m high over 18 m: far more than the two end segments remain.
    assert.ok(triangles(kerb) > 12 * 2, `${tolerance}: ${triangles(kerb)}`);
    const {plan, height} = deviation(steps(baseKerb), steps(kerb));
    assert.ok(plan <= tolerance + 1e-9 && height <= tolerance + 1e-9, `${tolerance}: plan ${plan}, height ${height}`);
    assert.ok(top(kerb) >= top(baseKerb) - tolerance - 1e-9, `${tolerance}: crest ${top(kerb)} against ${top(baseKerb)}`);
  }
});

test('the ends of a strip and the junction nodes of its way do not move', () => {
  const features = network().slice(0, 2);
  const before = build(features, slope), after = build(features, slope, {stripTolerance: 0.02});
  // Both ends of every run of the kerb and of every marking dash are samples the simplified strip still has.
  for (const kind of ['kerb', 'marking', 'wire']) {
    const [b, a] = [surfaceOf(before, kind), surfaceOf(after, kind)];
    const [oldSteps, newSteps] = kind === 'kerb' ? [steps(b), steps(a)] : [flatSteps(b), flatSteps(a)];
    const kept = edgePoints(newSteps);
    const near = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]) < 1e-3;
    const starts = oldSteps.filter((s, i) => !i || !near(oldSteps[i - 1].bL, s.aL));
    const finishes = oldSteps.filter((s, i) => i === oldSteps.length - 1 || !near(s.bL, oldSteps[i + 1].aL));
    assert.ok(starts.length > 0);
    for (const s of starts) assert.ok(kept.some(p => near(p, s.aL)) && kept.some(p => near(p, s.aR)), `${kind}: a start moved`);
    for (const s of finishes) assert.ok(kept.some(p => near(p, s.bL)) && kept.some(p => near(p, s.bR)), `${kind}: an end moved`);
  }
  // The trolley wire passes the side street's node at x = 60 and keeps a vertex there, at the height it had.
  const wire = steps => edgePoints(steps).filter(p => Math.abs(p[0] - 60) < 1e-6);
  const [wireBefore, wireAfter] = [wire(flatSteps(surfaceOf(before, 'wire'))), wire(flatSteps(surfaceOf(after, 'wire')))];
  assert.ok(wireAfter.length >= 4);
  for (const p of wireAfter) assert.ok(has(wireBefore, p), `the vertex ${p} is one the wire had`);
  // Only the node and the two ends remain on that straight wire: two segments a wire.
  assert.equal(triangles(surfaceOf(after, 'wire')), 8);
  // Without the lock the node would have gone: the same way without the side street has one segment a wire.
  assert.equal(triangles(surfaceOf(build(features.slice(0, 1), slope, {stripTolerance: 0.02}), 'wire')), 4);
});

test('the setting reaches the leaf build info, a bad value is ignored and HLOD parents never carry it', () => {
  const manifest = {version: 3, origin: [25.255, 54.7], tile_size_m: 500, bbox: [25.2, 54.6, 25.3, 54.7], terrain: {datum_m: 100}, totals: {land_cover: 0}};
  assert.equal('stripTolerance' in tileInfo(manifest), false);
  for (const value of [0, -0.01, '0.01', null, true]) assert.equal('stripTolerance' in tileInfo({...manifest, geometry: {strip_tolerance_m: value}}), false, String(value));
  const info = tileInfo({...manifest, geometry: {strip_tolerance_m: 0.01}});
  assert.equal(info.stripTolerance, 0.01);
  assert.equal('stripTolerance' in parentInfo(info, {level: 2, leaves: [{column: 0, row: 0}]}), false);
  assert.equal('stripTolerance' in parentInfo(info, {level: 1, leaves: [{column: 0, row: 0}]}), false);
});

// The same through computeTile: a fictional tile with a straight street and a bridge deck.
const ORIGIN = [25.255, 54.7];
const metresLon = 111320 * Math.cos(ORIGIN[1] * Math.PI / 180), metresLat = 111132;
const lonLat = (x, z) => [ORIGIN[0] + x / metresLon, ORIGIN[1] - z / metresLat];
const manifest = {version: 3, origin: ORIGIN, tile_size_m: 500, bbox: [...lonLat(0, 2000), ...lonLat(2000, 0)], terrain: {datum_m: 100}, totals: {land_cover: 0}};
function streetTile() {
  const way = (id, points, properties) => ({type: 'Feature', id, geometry: {type: 'LineString', coordinates: points.map(([x, z]) => lonLat(x, z))},
    properties: {kind: 'road', surface: 'asphalt', width: 8, lanes: 2, ...sidewalks, ...properties}});
  return {
    version: 3, column: 2, row: 1, bbox: [...lonLat(1000, 1000), ...lonLat(1500, 500)],
    buildings: [], geography: [way('street-1', [[1050, 700], [1150, 700], [1250, 700], [1400, 700]], {trolleyWire: true})],
    context: [], vegetation: [], land_cover: null, architecture: [],
    terrain: {bbox: [lonLat(900, 1100)[0], lonLat(1600, 400)[1], lonLat(1600, 400)[0], lonLat(900, 1100)[1]], rows: 8, columns: 8,
      elevations: Array.from({length: 64}, (_, i) => 120 + (i % 8) * 0.5 + Math.floor(i / 8) * 0.25)},
  };
}

test('computeTile with the setting has fewer kerb, marking and wire triangles and unchanged surfaces', () => {
  const tile = streetTile();
  const plain = computeTile(tile, tileInfo(manifest));
  const merged = computeTile(tile, tileInfo({...manifest, geometry: {strip_tolerance_m: 0.01}}));
  const find = (result, kind) => result.street.surfaces.find(surface => surface.kind === kind);
  const count = surface => (surface.geometry.index ? surface.geometry.index.length : surface.geometry.attributes.position.array.length / 3) / 3;
  for (const kind of ['kerb', 'wire']) assert.ok(count(find(merged, kind)) < count(find(plain, kind)), kind);
  for (const kind of ['asphalt', 'pavement']) assert.equal(count(find(merged, kind)), count(find(plain, kind)), kind);
  assert.deepEqual(merged.street.surfaces.map(surface => surface.kind), plain.street.surfaces.map(surface => surface.kind));
  // Every entry reference still points at a feature: ends are in step with the triangles.
  for (const surface of merged.street.surfaces) {
    assert.equal(surface.ends.length, surface.features.length, surface.kind);
    assert.equal(surface.ends.at(-1), count(surface), surface.kind);
  }
});
