import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {fabricRoof} from '../src/fabric-roofs.js';
import {geometryReady} from '../src/geometry-optimize.js';
import crypto from 'node:crypto';
import {appendOrdinaryBuilding, ordinaryBuilding} from '../src/building-fabric.js';
import {parentInfo} from '../src/hlod.js';
import {tileInfo} from '../src/tile-build.js';
import {computeTile} from '../src/geometry.js';

// Fictional footprints only. `roof detail` (opt-in leaf setting, docs/GEOMETRY-AUDIT.md): exact must keep
// the eave, stay inside the height envelope, follow the analytic field, stay watertight and use fewer triangles than the full roof.
const shapeOf = (outer, ...holes) => {
  const shape = new THREE.Shape(outer.map(([x, y]) => new THREE.Vector2(x, y)));
  for (const hole of holes) shape.holes.push(new THREE.Path(hole.map(([x, y]) => new THREE.Vector2(x, y))));
  return shape;
};
const fixtures = {
  L: shapeOf([[0, 0], [60, 0], [60, 40], [40, 40], [40, 14], [0, 14]]),
  U: shapeOf([[0, 0], [70, 0], [70, 50], [50, 50], [50, 15], [20, 15], [20, 50], [0, 50]]),
  courtyard: shapeOf([[0, 0], [48, 0], [48, 32], [0, 32]], [[12, 8], [12, 24], [36, 24], [36, 8]]),
  bent: shapeOf([[0, 0], [30, 0], [52, 12], [58, 34], [46, 36], [42, 20], [26, 12], [0, 12]]),
  // The same L with a duplicated corner (a zero-length eave edge), as footprints from real data sometimes have.
  duplicated: shapeOf([[0, 0], [60, 0], [60, 40], [40, 40], [40, 40], [40, 14], [0, 14]]),
  tee: shapeOf([[0, 0], [50, 0], [50, 12], [32, 12], [32, 40], [18, 40], [18, 12], [0, 12]]),
};
const HEIGHT = 15;

const cross = (a, b, c) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);

// The roof surface as faces with a height per corner, in face order (faceSamples holds corner after corner).
function heightAt(roof, x, y) {
  for (let f = 0; f < roof.faces.length; f++) {
    const [a, b, c] = roof.faces[f], det = cross(a, b, c);
    if (Math.abs(det) < 1e-12) continue;
    const u = cross({x, y}, b, c) / det, v = cross(a, {x, y}, c) / det, w = 1 - u - v;
    if (u < -1e-9 || v < -1e-9 || w < -1e-9) continue;
    const s = roof.faceSamples;
    return u * s[3 * f].height + v * s[3 * f + 1].height + w * s[3 * f + 2].height;
  }
  return null;
}

// Max and mean vertical distance to the analytic field (roof.aboveEave), over a dense lattice of points of the roof.
function deviation(roof, bounds, step = 0.37) {
  let max = 0, sum = 0, count = 0;
  for (let x = bounds[0] + 0.011; x < bounds[2]; x += step) {
    for (let y = bounds[1] + 0.017; y < bounds[3]; y += step) {
      const h = heightAt(roof, x, y);
      if (h === null) continue;
      const d = Math.abs(h - roof.aboveEave(new THREE.Vector2(x, y)));
      max = Math.max(max, d); sum += d; count++;
    }
  }
  return {max, mean: sum / count, count};
}

// Geometrically watertight: after splitting every triangle edge at the mesh vertices that lie on it (the merge keeps
// collinear vertices on a face's boundary), each piece is shared by exactly two triangles unless it lies on the eave
// ring, and the height of such a vertex equals the edge's own height there (no crack).
function leaks(roof) {
  const key = p => `${Math.round(p.x * 1e5)},${Math.round(p.y * 1e5)}`;
  const vertices = new Map();
  roof.faces.forEach((face, f) => face.forEach((p, i) => vertices.set(key(p), {p, height: roof.faceSamples[3 * f + i].height})));
  const ring = [];
  for (const r of roof.rings) r.forEach((p, i) => ring.push([p, r[(i + 1) % r.length]]));
  const onRing = (p, q) => {
    const m = {x: (p.x + q.x) / 2, y: (p.y + q.y) / 2};
    return ring.some(([a, b]) => Math.abs(cross(a, b, m)) < 1e-4 * Math.hypot(b.x - a.x, b.y - a.y) &&
      (m.x - a.x) * (m.x - b.x) + (m.y - a.y) * (m.y - b.y) <= 1e-6);
  };
  const shared = new Map();
  let crack = 0;
  roof.faces.forEach((face, f) => face.forEach((a, i) => {
    const b = face[(i + 1) % 3], ha = roof.faceSamples[3 * f + i].height, hb = roof.faceSamples[3 * f + (i + 1) % 3].height;
    const dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
    if (length2 < 1e-12) return;
    const stops = [[0, a], [1, b]];
    for (const [k, {p, height}] of vertices) {
      if (k === key(a) || k === key(b)) continue;
      const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / length2;
      if (t <= 0 || t >= 1 || Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy) > 1e-4) continue;
      crack = Math.max(crack, Math.abs(ha + t * (hb - ha) - height));
      stops.push([t, p]);
    }
    stops.sort((m, n) => m[0] - n[0]);
    for (let s = 1; s < stops.length; s++) {
      const ka = key(stops[s - 1][1]), kb = key(stops[s][1]), id = ka < kb ? ka + '|' + kb : kb + '|' + ka;
      shared.set(id, (shared.get(id) ?? 0) + 1);
      if (!shared.has(id + '#')) shared.set(id + '#', [stops[s - 1][1], stops[s][1]]);
    }
  }));
  let open = 0, over = 0;
  for (const [id, count] of shared) {
    if (id.endsWith('#')) continue;
    const [p, q] = shared.get(id + '#');
    if (count > 2) over++;
    else if (count === 1 && !onRing(p, q)) open++;
    else if (count === 2 && onRing(p, q)) over++;
  }
  return {open, over, crack};
}


const variants = ['exact'];
const boundsOf = shape => {
  const points = shape.getPoints();
  return [Math.min(...points.map(p => p.x)), Math.min(...points.map(p => p.y)), Math.max(...points.map(p => p.x)), Math.max(...points.map(p => p.y))];
};
const area = poly => Math.abs(THREE.ShapeUtils.area(poly));
const onRingAt = (roof, p) => roof.rings.some(ring => ring.some((a, i) => {
  const b = ring[(i + 1) % ring.length], length = a.distanceTo(b);
  return length > 0 && Math.abs(cross(a, b, p)) / length < 1e-6 && (p.x - a.x) * (p.x - b.x) + (p.y - a.y) * (p.y - b.y) <= 1e-9;
}));

// The full form is the reference: these hashes were taken from the code before the roof detail setting existed, over
// footprints, roof names and option sets. A change to the default output changes them.
test('without a detail the roof is bit-identical to the one before the setting existed', () => {
  const hash = crypto.createHash('sha256');
  const footprints = [fixtures.L, fixtures.courtyard, shapeOf([[0, 0], [24, 0], [24, 16], [0, 16]])];
  for (const shape of footprints) for (const name of ['hipped', 'gabled', 'flat']) for (const options of [{}, {minGrid: 4}, {mergeCells: false}, {detail: ''}, {detail: 'unknown'}]) {
    const roof = fabricRoof(shape, name, 14, options);
    const numbers = [];
    roof.faces.forEach((face, f) => face.forEach((p, k) => {
      numbers.push(p.x, p.y);
      const sample = roof.faceSamples?.[3 * f + k];
      if (sample) numbers.push(sample.height, sample.normal.x, sample.normal.y, sample.normal.z);
    }));
    // {detail: ''} and an unknown detail must give the same bytes as {}: the digest is of {} (three times, the others are checked below).
    if (!('detail' in options)) {
      hash.update(new Float64Array(numbers));
      hash.update(JSON.stringify([roof.rise, roof.faces.length, roof.ends.length]));
    } else assert.deepEqual(numbers, (() => {
      const plain = fabricRoof(shape, name, 14), expected = [];
      plain.faces.forEach((face, f) => face.forEach((p, k) => {
        expected.push(p.x, p.y);
        const sample = plain.faceSamples?.[3 * f + k];
        if (sample) expected.push(sample.height, sample.normal.x, sample.normal.y, sample.normal.z);
      }));
      return expected;
    })());
  }
  assert.equal(hash.digest('hex'), '63ff29f53fedb1eccbc5a8defd0ba02091c1ee79db04d15f20a8fb177146a051');
});

for (const [name, shape] of Object.entries(fixtures)) {
  test(`roof detail on the ${name} footprint: same eave, inside the envelope, watertight, no degenerates, fewer triangles`, () => {
    const full = fabricRoof(shape, 'hipped', HEIGHT), bounds = boundsOf(shape);
    const fullDeviation = deviation(full, bounds);
    for (const detail of variants) {
      const roof = fabricRoof(shape, 'hipped', HEIGHT, {detail});
      assert.ok(roof.faceSamples, detail);
      // The eave outline, height and rise are the full form's; the surface covers exactly the footprint.
      assert.deepEqual(roof.rings.map(ring => ring.map(p => [p.x, p.y])), full.rings.map(ring => ring.map(p => [p.x, p.y])), detail);
      assert.equal(roof.rise, full.rise, detail);
      assert.ok(Math.abs(roof.faces.reduce((sum, face) => sum + area(face), 0) - area(shape.getPoints()) + (shape.holes.reduce((sum, hole) => sum + area(hole.getPoints()), 0))) < 1e-4, `${detail} covers the footprint`);
      // No vertex above the rise or below the eave, and every vertex on the eave outline sits at the eave.
      roof.faces.forEach((face, f) => face.forEach((p, k) => {
        const h = roof.faceSamples[3 * f + k].height;
        assert.ok(h >= 0 && h <= roof.rise + 1e-9, `${detail}: height ${h} within 0..${roof.rise}`);
        if (onRingAt(roof, p)) assert.ok(h < 1e-9, `${detail}: eave vertex at ${h}`);
      }));
      for (const face of roof.faces) assert.ok(area(face) >= 1e-6, `${detail}: no degenerate triangle`);
      const {open, over, crack} = leaks(roof);
      assert.deepEqual({open, over}, {open: 0, over: 0}, `${detail} is watertight`);
      assert.ok(crack < 1e-6, `${detail}: no height step at a T junction (${crack})`);
      assert.ok(roof.faces.length < full.faces.length, `${detail}: ${roof.faces.length} triangles of ${full.faces.length}`);
      // The analytic field is the target: report and bound the vertical deviation.
      const d = deviation(roof, bounds);
      assert.ok(d.count > 1000, detail);
      assert.ok(d.max < 0.03 * roof.rise, `${detail}: max ${d.max.toFixed(3)} m of rise ${roof.rise.toFixed(2)} m`);
      assert.ok(d.mean < fullDeviation.mean / 5, `${detail}: mean ${d.mean} against the full form's ${fullDeviation.mean}`);
      assert.ok(roof.faces.length * 4 < full.faces.length, `${detail}: ${roof.faces.length} of ${full.faces.length} triangles`);
    }
  });
}

test('the exact roof lies in the planes of the field: every face with one normal is flat and faces its own normal', () => {
  for (const [name, shape] of Object.entries(fixtures)) {
    const roof = fabricRoof(shape, 'hipped', HEIGHT, {detail: 'exact'});
    let flat = 0;
    roof.faces.forEach((face, f) => {
      const samples = roof.faceSamples.slice(3 * f, 3 * f + 3);
      if (!samples.every(s => s.normal.distanceTo(samples[0].normal) < 1e-9)) return;
      // Lift the corners (3D z is -y, as the building writes them) and compare the geometric normal with the stored one.
      const [a, b, c] = face.map((p, k) => new THREE.Vector3(p.x, samples[k].height, -p.y));
      const geometric = b.clone().sub(a).cross(c.clone().sub(a)).normalize();
      if (geometric.y < 0) geometric.negate();
      assert.ok(geometric.distanceTo(samples[0].normal) < 1e-6, `${name}: face ${f} normal`);
      flat++;
    });
    assert.ok(flat > roof.faces.length * 0.8, `${name}: ${flat} of ${roof.faces.length} faces have one plane normal`);
  }
});

test('a detail changes only the roof of a building: walls, bands and doors stay as in the full leaf, the arrays stay consistent', () => {
  const feature = {id: 'detail-1', properties: {height_m: 15, fabric: {family: 'plaster', roof: 'hipped'}}};
  const full = {positions: [], uvs: [], colors: []};
  const fullPart = appendOrdinaryBuilding(feature, fixtures.L, 2, () => 1.5, full, [0, 0]);
  const plain = {positions: [], uvs: [], colors: []};
  appendOrdinaryBuilding(feature, fixtures.L, 2, () => 1.5, plain, [0, 0], {roofDetail: ''});
  assert.deepEqual(plain, full);
  for (const roofDetail of variants) {
    const out = {positions: [], uvs: [], colors: []};
    const part = appendOrdinaryBuilding(feature, fixtures.L, 2, () => 1.5, out, [0, 0], {roofDetail});
    assert.equal(part.wallEnd, fullPart.wallEnd, roofDetail);
    assert.deepEqual(out.positions.slice(0, 3 * part.wallEnd), full.positions.slice(0, 3 * fullPart.wallEnd), `${roofDetail}: walls`);
    assert.deepEqual(out.uvs.slice(0, 2 * part.wallEnd), full.uvs.slice(0, 2 * fullPart.wallEnd), `${roofDetail}: wall uvs`);
    assert.ok(part.end < fullPart.end, `${roofDetail}: ${part.end} vertices of ${fullPart.end}`);
    assert.equal(out.positions.length / 3, part.end);
    assert.equal(out.uvs.length / 2, part.end);
    assert.equal(out.colors.length / 3, part.end);
    // The roof surface comes first (a normal per corner), then the roof fittings (chimney) that have no stored normals.
    assert.ok(part.surfaceNormals.length % 9 === 0 && part.surfaceNormals.length <= 3 * (part.end - part.surfaceStart), roofDetail);
    assert.equal(part.roofDeckY, fullPart.roofDeckY);
    // A parent's coarser grid still wins: with roofGrid the setting is ignored.
    const far = {positions: [], uvs: [], colors: []}, farDetail = {positions: [], uvs: [], colors: []};
    appendOrdinaryBuilding(feature, fixtures.L, 2, () => 1.5, far, [0, 0], {dropBelow: 1, roofGrid: 4});
    appendOrdinaryBuilding(feature, fixtures.L, 2, () => 1.5, farDetail, [0, 0], {dropBelow: 1, roofGrid: 4, roofDetail});
    assert.deepEqual(farDetail, far, `${roofDetail}: parents unaffected`);
  }
});

test('the manifest setting reaches the leaf build info, unknown values are ignored and HLOD parents never carry it', () => {
  const manifest = {version: 3, origin: [25.255, 54.7], tile_size_m: 500, bbox: [25.2, 54.6, 25.3, 54.7], terrain: {datum_m: 100}, totals: {land_cover: 0}};
  assert.equal('roofDetail' in tileInfo(manifest), false);
  assert.equal('roofDetail' in tileInfo({...manifest, geometry: {roof_detail: 'something'}}), false);
  for (const detail of variants) {
    const info = tileInfo({...manifest, geometry: {roof_detail: detail}});
    assert.equal(info.roofDetail, detail);
    assert.equal('roofDetail' in parentInfo(info, {level: 2, leaves: [{column: 0, row: 0}]}), false, detail);
  }
});

// The same through computeTile: a fictional tile with a wing and a courtyard block (irregular hips) beside a plain hip and a gable.
const ORIGIN = [25.255, 54.7];
const metresLon = 111320 * Math.cos(ORIGIN[1] * Math.PI / 180), metresLat = 111132;
const lonLat = (x, z) => [ORIGIN[0] + x / metresLon, ORIGIN[1] - z / metresLat];
const ring = points => [...points, points[0]].map(([x, z]) => lonLat(x, z));
const manifest = {version: 3, origin: ORIGIN, tile_size_m: 500, bbox: [...lonLat(0, 2000), ...lonLat(2000, 0)], terrain: {datum_m: 100}, totals: {land_cover: 0}};
function fictionalTile() {
  const fabric = (id, polygon, height, family, roof) => ({type: 'Feature', id, geometry: {type: 'Polygon', coordinates: polygon},
    properties: {height_m: height, height_status: 'Observed', fabric: {family, roof}}});
  return {
    version: 3, column: 2, row: 1, bbox: [...lonLat(1000, 1000), ...lonLat(1500, 500)],
    buildings: [
      fabric('hip', [ring([[1100, 700], [1124, 700], [1124, 716], [1100, 716]])], 14, 'plaster', 'hipped'),
      fabric('gable', [ring([[1140, 700], [1160, 700], [1160, 712], [1140, 712]])], 9, 'brick', 'gabled'),
      fabric('wing', [ring([[1100, 760], [1160, 760], [1160, 800], [1140, 800], [1140, 774], [1100, 774]])], 14, 'plaster', 'hipped'),
      fabric('court', [ring([[1300, 800], [1348, 800], [1348, 832], [1300, 832]]), ring([[1312, 808], [1312, 824], [1336, 824], [1336, 808]]).reverse()], 16, 'office', 'hipped'),
    ],
    geography: [], context: [], vegetation: [], land_cover: null, architecture: [],
    terrain: {bbox: [lonLat(900, 1100)[0], lonLat(1600, 400)[1], lonLat(1600, 400)[0], lonLat(900, 1100)[1]], rows: 8, columns: 8,
      elevations: Array.from({length: 64}, (_, i) => 120 + (i % 8) * 0.5 + Math.floor(i / 8) * 0.25)},
  };
}

test('computeTile with a roof detail changes the roofs of irregular hips only', () => {
  const tile = fictionalTile(), plain = computeTile(tile, tileInfo(manifest));
  const find = (result, material) => result.items.find(item => item.material === material);
  const triangles = item => item.geometry.index.length / 3;
  assert.deepEqual(computeTile(tile, tileInfo({...manifest, geometry: {roof_detail: 'nonsense'}})).items.map(item => item.material), plain.items.map(item => item.material));
  for (const detail of variants) {
    const result = computeTile(tile, tileInfo({...manifest, geometry: {roof_detail: detail}}));
    const [roofs, oldRoofs] = [find(result, 'fabric:roof'), find(plain, 'fabric:roof')];
    assert.ok(triangles(roofs) < triangles(oldRoofs), `${detail}: ${triangles(roofs)} < ${triangles(oldRoofs)}`);
    assert.equal(roofs.ends.at(-1), triangles(roofs), detail);
    assert.equal(roofs.vertexEnds.at(-1), roofs.geometry.attributes.position.array.length / 3, detail);
    assert.deepEqual([...roofs.entries], [...oldRoofs.entries], `${detail}: every footprint keeps its entry`);
    assert.ok(roofs.ends.every((end, i) => end >= (i ? roofs.ends[i - 1] : 0)), detail);
    assert.deepEqual(find(result, 'fabric:wall'), find(plain, 'fabric:wall'), `${detail}: walls are the full leaf's`);
    const count = roofs.geometry.attributes.position.array.length / 3;
    assert.ok(roofs.geometry.index.every(v => v < count), detail);
    for (const name of ['uv', 'color', 'normal', 'fabricLayer']) assert.equal(roofs.geometry.attributes[name].array.length / roofs.geometry.attributes[name].itemSize, count, `${detail} ${name}`);
    assert.ok([...roofs.geometry.attributes.normal.array].every(Number.isFinite), detail);
    // The gable and the plain hip (entries 0 and 1) keep their triangles; the entries of the wing and the courtyard shrink.
    const per = item => item.ends.map((end, i) => end - (i ? item.ends[i - 1] : 0));
    const [now, before] = [per(roofs), per(oldRoofs)];
    assert.deepEqual(now.slice(0, 2), before.slice(0, 2), `${detail}: regular roofs untouched`);
    assert.ok(now[2] < before[2] && now[3] < before[3], `${detail}: ${now} against ${before}`);
  }
});

test('a footprint built as one mesh (roof fittings) takes the detail too', () => {
  const feature = {id: 'detail-mesh', properties: {height_m: 15, fabric: {family: 'plaster', roof: 'hipped'}}};
  const build = options => ordinaryBuilding(feature, fixtures.U, 2, () => 1.5, () => [], [0, 0], options);
  const full = build(), exact = build({roofDetail: 'exact'});
  assert.ok(exact.geometry.attributes.position.count < full.geometry.attributes.position.count);
  assert.equal(exact.userData.fabricPart.wallEnd, full.userData.fabricPart.wallEnd);
  assert.equal(exact.userData.roofDeckY, full.userData.roofDeckY);
});

test('a duplicated footprint vertex gives a finite, watertight roof that falls back to sampled cells where it must', () => {
  const roof = fabricRoof(fixtures.duplicated, 'hipped', HEIGHT, {detail: 'exact'});
  for (const [k, sample] of roof.faceSamples.entries()) {
    assert.ok(Number.isFinite(sample.height) && [sample.normal.x, sample.normal.y, sample.normal.z].every(Number.isFinite), `sample ${k}`);
  }
  for (const face of roof.faces) assert.ok(face.every(p => Number.isFinite(p.x) && Number.isFinite(p.y)));
  const {open, over} = leaks(roof);
  assert.deepEqual({open, over}, {open: 0, over: 0});
  assert.ok(roof.faces.length < fabricRoof(fixtures.duplicated, 'hipped', HEIGHT).faces.length);
});

// geometry.roof_tolerance_m (the opt-in simplifier) works on the indexed batches after the roof is built, so it takes the exact
// roof as input: both settings together build, keep every entry and stay consistent.
test('roof_detail and roof_tolerance_m together build a consistent tile', async () => {
  await geometryReady();
  const tile = fictionalTile();
  const both = computeTile(tile, tileInfo({...manifest, geometry: {roof_detail: 'exact', roof_tolerance_m: 0.03}}));
  const exact = computeTile(tile, tileInfo({...manifest, geometry: {roof_detail: 'exact'}}));
  const find = (result, material) => result.items.find(item => item.material === material);
  const [roofs, before] = [find(both, 'fabric:roof'), find(exact, 'fabric:roof')];
  const triangles = item => item.geometry.index.length / 3;
  assert.ok(triangles(roofs) <= triangles(before), `${triangles(roofs)} <= ${triangles(before)}`);
  assert.equal(roofs.ends.at(-1), triangles(roofs));
  assert.equal(roofs.vertexEnds.at(-1), roofs.geometry.attributes.position.array.length / 3);
  assert.deepEqual([...roofs.entries], [...before.entries]);
  assert.ok(roofs.ends.every((end, i) => end >= (i ? roofs.ends[i - 1] : 0)));
  const count = roofs.geometry.attributes.position.array.length / 3;
  assert.ok(roofs.geometry.index.every(v => v < count));
  for (const name of ['uv', 'color', 'normal', 'fabricLayer']) assert.equal(roofs.geometry.attributes[name].array.length / roofs.geometry.attributes[name].itemSize, count, name);
  assert.ok([...roofs.geometry.attributes.position.array, ...roofs.geometry.attributes.normal.array].every(Number.isFinite));
  assert.deepEqual(find(both, 'fabric:wall'), find(exact, 'fabric:wall'), 'walls are untouched by both');
});

test('an HLOD parent built from an info with roofDetail is bit-identical to one built without it', () => {
  const tile = fictionalTile(), leaf = tileInfo({...manifest, geometry: {roof_detail: 'exact'}});
  assert.equal(leaf.roofDetail, 'exact');
  const plain = tileInfo(manifest);
  for (const level of [1, 2]) {
    const withDetail = computeTile(tile, parentInfo(leaf, {level, leaves: [{column: 2, row: 1}]}));
    const without = computeTile(tile, parentInfo(plain, {level, leaves: [{column: 2, row: 1}]}));
    assert.deepEqual(withDetail, without, `level ${level}`);
  }
  // Fed the setting directly, a parent's roof grid still wins over the detail.
  const direct = {...parentInfo(plain, {level: 2, leaves: [{column: 2, row: 1}]}), roofDetail: 'exact'};
  assert.deepEqual(computeTile(tile, direct), computeTile(tile, parentInfo(plain, {level: 2, leaves: [{column: 2, row: 1}]})));
});
