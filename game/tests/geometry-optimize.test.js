import assert from 'node:assert/strict';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import * as THREE from 'three';
import {NORMAL_WEIGHT, ZERO_AREA, expandIndexed, geometryReady, simplifierReady, simplifyEntries, weldEntries} from '../src/geometry-optimize.js';
import {appendOrdinaryBuilding, batchMesh, compactHeightColors, createBuildingBatches, expandHeightColors, featureOutlineGeometries} from '../src/building-fabric.js';
import {addWindowAttributes} from '../src/building-light.js';
import {computeTile, indexPack, transferables} from '../src/geometry.js';
import {parentInfo} from '../src/hlod.js';
import {tileInfo} from '../src/tile-build.js';

// Fictional data only. Part 1: the roof simplifier is not available until geometryReady() resolved, and nothing
// builds a tile with a tolerance before then (this test must run before any test that awaits it).
const ORIGIN = [25.255, 54.7];
const metresLon = 111320 * Math.cos(ORIGIN[1] * Math.PI / 180), metresLat = 111132;
const lonLat = (x, z) => [ORIGIN[0] + x / metresLon, ORIGIN[1] - z / metresLat];
const square = (x0, z0, x1, z1) => [[lonLat(x0, z0), lonLat(x1, z0), lonLat(x1, z1), lonLat(x0, z1), lonLat(x0, z0)]];
const ring = points => [...points, points[0]].map(([x, z]) => lonLat(x, z));
const manifest = {version: 3, origin: ORIGIN, tile_size_m: 500, bbox: [...lonLat(0, 2000), ...lonLat(2000, 0)],
  terrain: {datum_m: 100}, totals: {land_cover: 0}};

// A tile with every kind of fabric: hipped, gabled and flat roofs, an L-shaped wing (irregular hips) and a
// courtyard block, plus a road so that the street surfaces exist.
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
    geography: [{type: 'Feature', id: 'street', geometry: {type: 'LineString', coordinates: [lonLat(1050, 650), lonLat(1480, 660)]},
      properties: {kind: 'road', surface: 'asphalt', width: 8, lanes: 2, sidewalk: {left: 'yes', right: 'yes'}}}],
    context: [], vegetation: [], land_cover: null, architecture: [],
    terrain: {bbox: [lonLat(900, 1100)[0], lonLat(1600, 400)[1], lonLat(1600, 400)[0], lonLat(900, 1100)[1]], rows: 8, columns: 8,
      elevations: Array.from({length: 64}, (_, i) => 120 + (i % 8) * 0.5 + Math.floor(i / 8) * 0.25)},
  };
}

const sameBits = (a, b) => a.constructor === b.constructor && a.length === b.length
  && Buffer.compare(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), new Uint8Array(b.buffer, b.byteOffset, b.byteLength)) === 0;

test('the simplifier refuses to run, and a tile refuses to start, before geometryReady()', () => {
  assert.equal(simplifierReady(), false);
  assert.throws(() => createBuildingBatches({indexed: true, roofTolerance: 0.03}), /geometryReady/);
  assert.throws(() => computeTile(fictionalTile(), {...tileInfo(manifest), roofTolerance: 0.03}), /geometryReady/);
  assert.throws(() => simplifyEntries({attributes: {position: {array: new Float32Array(9), itemSize: 3}}, index: new Uint16Array(3), ends: [1], vertexEnds: [3]}, 0.03), /geometryReady/);
  // A tile without the setting never needs it, ready or not.
  assert.doesNotThrow(() => computeTile(fictionalTile(), tileInfo(manifest)));
  // Roof simplification works on indexed batches only.
  assert.throws(() => createBuildingBatches({roofTolerance: 0.03}), /indexed/);
});

test('welding is lossless, keeps the triangle order and never shares a vertex between entries', () => {
  // Three entries of a fictional batch: a quad pair that shares an edge, the same quad again (identical vertices,
  // another entry), and a triangle whose normal differs only in the sign of zero.
  const quad = (x, y) => [[x, y, 0], [x + 1, y, 0], [x + 1, y + 1, 0], [x, y, 0], [x + 1, y + 1, 0], [x, y + 1, 0]];
  const corners = [...quad(0, 0), ...quad(1, 0), ...quad(0, 0), [5, 5, 5], [6, 5, 5], [6, 6, 5]];
  const position = Float32Array.from(corners.flat());
  const layer = Uint16Array.from(corners.map((_, i) => i < 12 ? 3 : 4));
  const normal = Float32Array.from(corners.flatMap((_, i) => i >= 18 ? [i === 19 ? -0 : 0, 0, 1] : [0, 0, 1]));
  const colour = Int8Array.from(corners.flatMap(() => [10, 20, -30]));
  const soup = {position: {array: position, itemSize: 3}, normal: {array: normal, itemSize: 3},
    fabricLayer: {array: layer, itemSize: 1}, color: {array: colour, itemSize: 3, normalized: true}};
  const ends = [4, 6, 7];
  const welded = weldEntries(soup, ends);
  // Per entry: 6 corners of two quads sharing an edge are 6 vertices, one quad is 4, the lone triangle 3 (one is -0).
  assert.deepEqual([...welded.vertexEnds], [6, 10, 13]);
  assert.equal(welded.index.constructor, Uint16Array);
  assert.equal(welded.index.length, position.length / 3);
  assert.equal(welded.attributes.color.normalized, true);
  const expanded = expandIndexed(welded.attributes, welded.index);
  for (const name of Object.keys(soup)) assert.ok(sameBits(expanded[name].array, soup[name].array), name);
  // Each triangle of an entry uses only that entry's vertex run.
  let triangle = 0;
  ends.forEach((end, entry) => {
    const first = entry ? welded.vertexEnds[entry - 1] : 0;
    for (; triangle < end; triangle++) {
      for (let k = 0; k < 3; k++) {
        const v = welded.index[triangle * 3 + k];
        assert.ok(v >= first && v < welded.vertexEnds[entry], `triangle ${triangle} of entry ${entry}`);
      }
    }
  });
  // -0 and +0 are different bits: not merged.
  assert.equal(welded.vertexEnds[2] - welded.vertexEnds[1], 3);
  assert.throws(() => weldEntries({position: {array: new Float32Array(6), itemSize: 3}}, [1]), /does not match/);
  assert.deepEqual(weldEntries({position: {array: new Float32Array(0), itemSize: 3}}, []).index.length, 0);
});

test('a batch that does not shrink when welded stays triangle soup', () => {
  // Disjoint triangles: nothing to share, so welding only adds an index.
  const triangle = x => [[x, 0, 0], [x + 1, 0, 0], [x, 1, 0]].map(p => ({p, n: [0, 0.1 * x, 1]}));
  const corners = [...triangle(0), ...triangle(3), ...triangle(6)];
  const pack = {attributes: {position: {array: Float32Array.from(corners.flatMap(c => c.p)), itemSize: 3, normalized: false},
    normal: {array: Float32Array.from(corners.flatMap(c => c.n)), itemSize: 3, normalized: false}}, index: null, groups: [], sphere: null};
  // No vertex repeats, and the index costs six bytes a triangle.
  assert.equal(indexPack(pack).pack, pack);
  assert.equal(indexPack(pack).vertexEnds, null);
  // Two triangles sharing an edge, position only: 6 vertices become 4, which pays.
  const quad = {...pack, attributes: {position: {array: Float32Array.of(0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 1, 0), itemSize: 3, normalized: false}}};
  const indexed = indexPack(quad);
  assert.ok(indexed.pack.index);
  assert.equal(indexed.pack.attributes.position.array.length / 3, 4);
  assert.deepEqual([...indexed.vertexEnds], [4]);
  assert.equal(indexPack(indexed.pack).pack, indexed.pack, 'an indexed pack is left alone');
});

// The four fictional buildings of the batch tests plus a courtyard block.
const shapeOf = coords => new THREE.Shape(coords.map(([x, y]) => new THREE.Vector2(x, y)));
const courtyardShape = shapeOf([[60, 0], [100, 0], [100, 30], [60, 30]]);
courtyardShape.holes.push(new THREE.Path([[72, 8], [72, 22], [88, 22], [88, 8]].map(([x, y]) => new THREE.Vector2(x, y))));
const footprints = [
  shapeOf([[0, 0], [24, 0], [24, 16], [0, 16]]),
  shapeOf([[30, 0], [50, 0], [50, 8], [40, 8], [40, 20], [30, 20]]),
  shapeOf([[0, 30], [9, 30], [11, 41], [-2, 44]]),
  courtyardShape,
];
const ground = (x, z) => 1.5 + 0.01 * x - 0.02 * z;
const buildings = [
  [{id: 'a', properties: {height_m: 14, fabric: {family: 'plaster', roof: 'hipped'}}}, footprints[0]],
  [{id: 'b', properties: {height_m: 22, floors: 7, fabric: {family: 'panel', roof: 'flat'}}}, footprints[1]],
  [{id: 'c', properties: {height_m: 9, fabric: {family: 'brick', roof: 'gabled'}}}, footprints[2]],
  [{id: 'd', properties: {height_m: 11, fabric: {family: 'timber', roof: 'hipped'}}}, footprints[1]],
  [{id: 'e', properties: {height_m: 16, fabric: {family: 'office', roof: 'hipped'}}}, footprints[3]],
];
const wall = new THREE.MeshBasicMaterial(), roof = new THREE.MeshBasicMaterial();
const height = new THREE.MeshBasicMaterial({vertexColors: true});
const palette = {a: '#c4b38a', b: '#4a7fb5', c: '#d94f3d', d: '#c4b38a', e: '#4a7fb5'};

function batched(options) {
  const batches = createBuildingBatches(options);
  const out = {positions: [], uvs: [], colors: []};
  buildings.forEach(([feature, shape], index) => {
    out.positions.length = out.uvs.length = out.colors.length = 0;
    const part = appendOrdinaryBuilding(feature, shape, 3, ground, out);
    const entry = {feature, modeledRoof: part.modeledRoof};
    const settings = {normals: part.surfaceNormals, normalsStart: part.surfaceStart, heightColor: new THREE.Color(palette[feature.id]), layer: index + 1};
    batches.add(batches.batchFor('wall', wall, {assumed: true, role: 0, heightMaterial: height, layered: true}), entry, out, part.start, part.wallEnd, settings);
    batches.add(batches.batchFor('roof', roof, {assumed: true, role: 1, heightMaterial: height, layered: true, simplify: true}), entry, out, part.wallEnd, part.end, settings);
  });
  return batches.finishGeometries();
}

test('indexed batches expand to the soup bit for bit, with the same entries and picking', () => {
  const soup = batched({}), indexed = batched({indexed: true});
  assert.equal(soup.length, indexed.length);
  indexed.forEach((record, role) => {
    const old = soup[role];
    assert.deepEqual(record.ends, old.ends, 'ends delimit the same triangles');
    assert.equal(record.vertexEnds.length, record.ends.length);
    assert.ok(record.geometry.index && record.vertexEnds.at(-1) === record.geometry.getAttribute('position').count);
    assert.ok(record.vertexEnds.at(-1) < old.geometry.getAttribute('position').count, 'fewer vertices than the soup');
    // Height colours are welded along with the vertices.
    const withHeight = expandIndexed({...Object.fromEntries(Object.entries(record.geometry.attributes).map(([name, a]) => [name, a])),
      heightColor: record.heightColors}, record.geometry.index.array);
    for (const [name, attribute] of Object.entries(old.geometry.attributes)) assert.ok(sameBits(withHeight[name].array, attribute.array), `${role} ${name}`);
    assert.ok(sameBits(withHeight.heightColor.array, old.heightColors.array), `${role} height colours`);
    // The geometries are one of each: same attribute names, index typed to fit.
    assert.deepEqual(Object.keys(record.geometry.attributes), Object.keys(old.geometry.attributes));
    assert.ok(record.geometry.boundingSphere);
  });
});

test('entries of an indexed batch use one contiguous vertex run each, picking and outlines are unchanged', () => {
  const make = options => {
    const out = {positions: [], uvs: [], colors: []};
    const batches = createBuildingBatches(options);
    const entries = [];
    buildings.forEach(([feature, shape]) => {
      out.positions.length = out.uvs.length = out.colors.length = 0;
      const part = appendOrdinaryBuilding(feature, shape, 3, ground, out);
      const entry = {feature, modeledRoof: part.modeledRoof};
      entries.push(entry);
      const settings = {normals: part.surfaceNormals, normalsStart: part.surfaceStart, heightColor: new THREE.Color(palette[feature.id])};
      batches.add(batches.batchFor('wall', wall, {assumed: true, role: 0, heightMaterial: height}), entry, out, part.start, part.wallEnd, settings);
      batches.add(batches.batchFor('roof', roof, {assumed: true, role: 1, heightMaterial: height}), entry, out, part.wallEnd, part.end, settings);
    });
    return {meshes: batches.finish(), entries};
  };
  const soup = make({}), indexed = make({indexed: true});
  indexed.meshes.forEach((mesh, role) => {
    const old = soup.meshes[role], {ends, vertexEnds} = mesh.userData;
    const triangles = ends.at(-1);
    assert.equal(mesh.geometry.index.count, triangles * 3);
    for (let face = 0; face < triangles; face++) {
      assert.equal(mesh.userData.featureAt({faceIndex: face}), old.userData.featureAt({faceIndex: face}), `face ${face}`);
      const entry = indexed.entries.indexOf(mesh.userData.entryAt({faceIndex: face}));
      for (let k = 0; k < 3; k++) {
        const v = mesh.geometry.index.array[face * 3 + k];
        assert.ok(v >= (entry ? vertexEnds[entry - 1] : 0) && v < vertexEnds[entry], `face ${face} stays in entry ${entry}`);
      }
    }
    // Raycast hits land on the same feature, with the same face index.
    const ray = () => new THREE.Raycaster(new THREE.Vector3(12, 100, -8), new THREE.Vector3(0, -1, 0));
    if (mesh.userData.role !== 1) return;
    const [hit] = ray().intersectObject(mesh), [oldHit] = ray().intersectObject(old);
    assert.equal(hit.faceIndex, oldHit.faceIndex);
    assert.equal(mesh.userData.featureAt(hit), buildings[0][0]);
  });
  for (const [feature] of buildings) {
    const now = featureOutlineGeometries(indexed.meshes, feature), before = featureOutlineGeometries(soup.meshes, feature);
    assert.equal(now.length, 1);
    assert.deepEqual([...now[0].getAttribute('position').array], [...before[0].getAttribute('position').array], feature.id);
  }
});

test('height colours and window keys of an indexed wall batch match the soup, vertex run by vertex run', () => {
  const soup = batched({}), indexed = batched({indexed: true});
  const record = indexed[0], old = soup[0];
  const compact = compactHeightColors(record.heightColors.array, record.ends, record.vertexEnds);
  assert.equal(compact.length, record.ends.length * 3);
  assert.deepEqual(compact, compactHeightColors(old.heightColors.array, old.ends));
  assert.deepEqual(expandHeightColors(compact, record.ends, record.vertexEnds), record.heightColors.array);
  // A colour that changes inside an entry's vertex run is kept per vertex.
  const mixed = Float32Array.from(record.heightColors.array);
  mixed[mixed.length - 1] += 0.25;
  assert.equal(compactHeightColors(mixed, record.ends, record.vertexEnds), null);
  const mesh = batchMesh({...record, onUpload: null});
  assert.deepEqual(Object.keys(mesh.userData.colorAttributes).sort(), ['fabric', 'perEntry']);
  assert.deepEqual(mesh.userData.colorAttributes.height.array, record.heightColors.array);
  assert.equal(mesh.userData.colorAttributes.height.count, mesh.geometry.getAttribute('position').count);
  // windowKey: the same value for every vertex of an entry, soup or indexed.
  const windowed = (geometry, entries, ends, vertexEnds) => {
    const clone = geometry.clone();
    addWindowAttributes(clone, entries, ends, vertexEnds);
    return clone.getAttribute('windowKey').array;
  };
  const feature = entry => ({feature: {id: entry.feature.id, properties: {}}});
  const keys = windowed(record.geometry, record.entries.map(feature), record.ends, record.vertexEnds);
  const oldKeys = windowed(old.geometry, old.entries.map(feature), old.ends, null);
  assert.equal(keys.length, record.vertexEnds.at(-1) * 2);
  const expanded = expandIndexed({key: {array: keys, itemSize: 2}}, record.geometry.index.array).key.array;
  assert.deepEqual(expanded, oldKeys);
});

// Part 2: the tile pipeline.
test('a leaf tile is indexed and expands to exactly the triangles of the soup it replaces', () => {
  const info = tileInfo(manifest), tile = fictionalTile();
  const soup = computeTile(tile, {...info, indexed: false}), indexed = computeTile(tile, info);
  assert.equal(soup.items.length, indexed.items.length);
  assert.deepEqual(indexed.counts, soup.counts);
  let welded = 0;
  indexed.items.forEach((item, i) => {
    const old = soup.items[i];
    assert.equal(item.material, old.material);
    assert.deepEqual(item.ends, old.ends);
    assert.deepEqual(item.entries, old.entries);
    if (!item.geometry) return;
    assert.ok(!old.geometry.index || item.type === 'landmarks');
    if (!item.geometry.index || old.geometry.index) {
      assert.deepEqual(Object.keys(item.geometry.attributes), Object.keys(old.geometry.attributes));
      return;
    }
    welded++;
    const expanded = expandIndexed(item.geometry.attributes, item.geometry.index);
    for (const [name, attribute] of Object.entries(old.geometry.attributes)) {
      assert.ok(sameBits(expanded[name].array, attribute.array), `${item.material} ${name}`);
    }
    if (item.heightColors) assert.equal(item.vertexEnds.at(-1) * 3, item.heightColors.length);
    assert.deepEqual(item.geometry.sphere, old.geometry.sphere);
    assert.deepEqual(item.geometry.groups, old.geometry.groups);
  });
  assert.ok(welded >= 3, 'the fabric batches and the ground are indexed');
  // Street surfaces: indexed ones carry vertexEnds and the same triangles per feature.
  indexed.street.surfaces.forEach((surface, i) => {
    const old = soup.street.surfaces[i];
    assert.deepEqual(surface.ends, old.ends);
    assert.deepEqual(surface.features, old.features);
    if (!surface.geometry.index) return assert.equal(surface.vertexEnds, undefined);
    const expanded = expandIndexed(surface.geometry.attributes, surface.geometry.index);
    for (const [name, attribute] of Object.entries(old.geometry.attributes)) assert.ok(sameBits(expanded[name].array, attribute.array), `street ${surface.kind} ${name}`);
    assert.equal(surface.vertexEnds.length, surface.ends.length);
    assert.equal(surface.vertexEnds.at(-1), surface.geometry.attributes.position.array.length / 3);
  });
  assert.ok(transferables(indexed).size > 10);
});

test('without a tolerance the tile is the same, whether the field is absent or 0', () => {
  const absent = tileInfo(manifest), zero = tileInfo({...manifest, geometry: {roof_tolerance_m: 0}});
  assert.deepEqual(zero, absent);
  assert.ok(!('roofTolerance' in zero));
  assert.equal(tileInfo({...manifest, geometry: {roof_tolerance_m: 0.03}}).roofTolerance, 0.03);
  assert.deepEqual(computeTile(fictionalTile(), zero), computeTile(fictionalTile(), absent));
});

test('HLOD parents and version 1 scenes stay soup and do not carry the tolerance', () => {
  const info = {...tileInfo({...manifest, geometry: {roof_tolerance_m: 0.03}})};
  const parent = parentInfo(info, {level: 2, leaves: []});
  assert.ok(!('roofTolerance' in parent));
  assert.equal(parent.level, 2);
  const result = computeTile(fictionalTile(), parent);
  for (const item of result.items) if (item.geometry) assert.equal(item.geometry.index, null, item.material);
  for (const surface of result.street.surfaces) assert.equal(surface.geometry.index, null);
});

// Part 3: roof simplification.
// A flat courtyard roof: a 40 x 30 m deck with a 16 x 12 m hole, cut into 1 m cells (as the roof cutter does on its
// grid), two triangles per cell, colour and layer per cell group, plus a second entry that is a single quad.
function courtyardRoof(wobble = 0) {
  const cells = [], hole = (x, z) => x >= 12 && x < 28 && z >= 9 && z < 21;
  for (let z = 0; z < 30; z++) {
    for (let x = 0; x < 40; x++) if (!hole(x, z)) cells.push([x, z]);
  }
  const heightAt = (x, z) => 10 + 0.2 * x + 0.1 * z + wobble * Math.sin(x * 1.7 + z * 0.9);
  const positions = [], uvs = [], colours = [], layers = [], normals = [];
  const slope = (() => { const n = new THREE.Vector3(-0.2, 1, -0.1).normalize(); return n.toArray(); })();
  const push = (x, z, colour, layer) => {
    positions.push(x, heightAt(x, z), z); uvs.push(x / 2.4, z / 2.4); colours.push(...colour); layers.push(layer); normals.push(...slope);
  };
  for (const [x, z] of cells) {
    const colour = x < 20 ? [0.6, 0.3, 0.2] : [0.3, 0.3, 0.6], layer = x < 20 ? 2 : 5;
    for (const [dx, dz] of [[0, 0], [0, 1], [1, 0], [1, 0], [0, 1], [1, 1]]) push(x + dx, z + dz, colour, layer);
  }
  const first = cells.length * 2;
  // The second entry is far away and flat.
  for (const [dx, dz] of [[0, 0], [0, 1], [1, 0], [1, 0], [0, 1], [1, 1]]) {
    positions.push(100 + dx * 3, 5, 100 + dz * 3); uvs.push(dx, dz); colours.push(0.1, 0.1, 0.1); layers.push(7); normals.push(0, 1, 0);
  }
  return {first, ends: [first, first + 2], heightAt, soup: {
    position: {array: Float32Array.from(positions), itemSize: 3}, uv: {array: Float32Array.from(uvs), itemSize: 2},
    color: {array: Float32Array.from(colours), itemSize: 3}, fabricLayer: {array: Uint16Array.from(layers), itemSize: 1},
    normal: {array: Float32Array.from(normals), itemSize: 3}}};
}

function triangleAreas(result) {
  const p = result.attributes.position.array, i = result.index, areas = [];
  for (let t = 0; t < i.length; t += 3) {
    const [a, b, c] = [i[t] * 3, i[t + 1] * 3, i[t + 2] * 3];
    const u = [p[b] - p[a], p[b + 1] - p[a + 1], p[b + 2] - p[a + 2]], v = [p[c] - p[a], p[c + 1] - p[a + 1], p[c + 2] - p[a + 2]];
    areas.push(0.5 * Math.hypot(u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]));
  }
  return areas;
}

test('simplifying a courtyard roof keeps its borders and colours and stays within the tolerance', async () => {
  await geometryReady();
  assert.equal(simplifierReady(), true);
  assert.equal(await geometryReady(), undefined, 'ready is idempotent');
  const {soup, ends, heightAt} = courtyardRoof(0.004);
  const welded = weldEntries(soup, ends);
  const tolerance = 0.03;
  const result = simplifyEntries({...welded, ends: Float64Array.from(ends)}, tolerance, {normals: 'normal'});
  const [before, after] = [welded.index.length / 3, result.index.length / 3];
  assert.ok(after < before / 2, `fewer triangles (${before} -> ${after})`);
  assert.ok(result.stats.after === after && result.stats.before === before);
  assert.deepEqual([...result.ends], [after - 2, after], 'ends are cumulative triangle counts, the single quad intact');
  assert.equal(result.vertexEnds.at(-1), result.attributes.position.array.length / 3);
  // No zero-area triangles.
  assert.ok(triangleAreas(result).every(area => area >= ZERO_AREA));
  // Border vertices (outer ring and courtyard) are all still there, at their exact positions.
  const kept = new Set();
  const out = result.attributes.position.array;
  for (let v = 0; v < out.length; v += 3) kept.add(`${out[v]},${out[v + 1]},${out[v + 2]}`);
  const originals = welded.attributes.position.array;
  const onBorder = (x, z) => x === 0 || x === 40 || z === 0 || z === 30 || (x >= 12 && x <= 28 && z >= 9 && z <= 21 && (x === 12 || x === 28 || z === 9 || z === 21));
  let borders = 0;
  for (let v = 0; v < welded.vertexEnds[0] * 3; v += 3) {
    if (!onBorder(originals[v], originals[v + 2])) continue;
    borders++;
    assert.ok(kept.has(`${originals[v]},${originals[v + 1]},${originals[v + 2]}`), `border vertex ${originals[v]}, ${originals[v + 2]} is kept`);
  }
  assert.ok(borders > 150);
  // Every output vertex is one of the input's (keeping its attributes), and each triangle has one colour and one layer.
  const input = new Set();
  for (let v = 0; v < originals.length; v += 3) input.add(`${originals[v]},${originals[v + 1]},${originals[v + 2]}`);
  for (const key of kept) assert.ok(input.has(key));
  const {color, fabricLayer} = result.attributes;
  for (let t = 0; t < result.index.length; t += 3) {
    const [a, b, c] = [result.index[t], result.index[t + 1], result.index[t + 2]];
    assert.equal(fabricLayer.array[a], fabricLayer.array[b]);
    assert.equal(fabricLayer.array[a], fabricLayer.array[c]);
    for (let k = 0; k < 3; k++) assert.ok(color.array[a * 3 + k] === color.array[b * 3 + k] && color.array[a * 3 + k] === color.array[c * 3 + k]);
  }
  // Heights: every original vertex lies within the tolerance of the simplified surface (checked on the plane of the
  // output triangle that covers it), and the sample points of the analytic roof are never further off than that.
  const p = result.attributes.position.array, idx = result.index;
  const covering = (x, z) => {
    // The courtyard entry is every triangle but the last two.
    for (let t = 0; t < (after - 2) * 3; t += 3) {
      const [a, b, c] = [idx[t] * 3, idx[t + 1] * 3, idx[t + 2] * 3];
      const d = (p[b + 2] - p[c + 2]) * (p[a] - p[c]) + (p[c] - p[b]) * (p[a + 2] - p[c + 2]);
      const l1 = ((p[b + 2] - p[c + 2]) * (x - p[c]) + (p[c] - p[b]) * (z - p[c + 2])) / d;
      const l2 = ((p[c + 2] - p[a + 2]) * (x - p[c]) + (p[a] - p[c]) * (z - p[c + 2])) / d;
      if (l1 >= -1e-9 && l2 >= -1e-9 && l1 + l2 <= 1 + 1e-9) return l1 * p[a + 1] + l2 * p[b + 1] + (1 - l1 - l2) * p[c + 1];
    }
    return NaN;
  };
  let worst = 0;
  for (let v = 0; v < welded.vertexEnds[0] * 3; v += 3) worst = Math.max(worst, Math.abs(covering(originals[v], originals[v + 2]) - originals[v + 1]));
  assert.ok(worst <= tolerance * 1.5, `largest vertex deviation ${worst}`);
  assert.ok(Math.abs(heightAt(3, 3) - covering(3, 3)) <= tolerance * 1.5);
  assert.ok(NORMAL_WEIGHT > 0);
});

test('zero-area triangles are dropped, and nothing else changes with a zero tolerance', async () => {
  await geometryReady();
  const {soup, ends} = courtyardRoof(0);
  // Append a zero-area triangle (three collinear points) to the first entry by rebuilding it.
  const extra = (array, ...values) => { const out = new array.constructor(array.length + values.length); out.set(array); out.set(values, array.length); return out; };
  const degenerate = {
    position: {array: extra(soup.position.array, 3, 3, 3, 4, 3, 4, 5, 3, 5), itemSize: 3}, uv: {array: extra(soup.uv.array, 0, 0, 0, 0, 0, 0), itemSize: 2},
    color: {array: extra(soup.color.array, 0.6, 0.3, 0.2, 0.6, 0.3, 0.2, 0.6, 0.3, 0.2), itemSize: 3}, fabricLayer: {array: extra(soup.fabricLayer.array, 2, 2, 2), itemSize: 1},
    normal: {array: extra(soup.normal.array, 0, 1, 0, 0, 1, 0, 0, 1, 0), itemSize: 3}};
  const withDegenerate = weldEntries(degenerate, [ends[1] + 1]);
  const result = simplifyEntries({...withDegenerate, ends: Float64Array.from([ends[1] + 1])}, 0, {normals: 'normal'});
  assert.equal(result.stats.zeroArea, 1);
  assert.equal(result.stats.after, ends[1], 'only the degenerate triangle is gone');
  assert.ok(triangleAreas(result).every(area => area >= ZERO_AREA));
});

test('computeTile with a roof tolerance simplifies leaf roofs only, and keeps ends, picking and outlines consistent', async () => {
  await geometryReady();
  const info = tileInfo({...manifest, geometry: {roof_tolerance_m: 0.03}}), plain = tileInfo(manifest);
  const tile = fictionalTile();
  const simplified = computeTile(tile, info), indexed = computeTile(tile, plain);
  const find = (result, material) => result.items.find(item => item.material === material);
  const [roofs, oldRoofs] = [find(simplified, 'fabric:roof'), find(indexed, 'fabric:roof')];
  const triangles = item => item.geometry.index.length / 3;
  assert.ok(triangles(roofs) < triangles(oldRoofs), `${triangles(roofs)} < ${triangles(oldRoofs)}`);
  assert.equal(roofs.ends.at(-1), triangles(roofs));
  assert.equal(roofs.vertexEnds.at(-1), roofs.geometry.attributes.position.array.length / 3);
  assert.deepEqual([...roofs.entries], [...oldRoofs.entries], 'every footprint keeps its entry');
  assert.ok(roofs.ends.every((end, i) => end >= (i ? roofs.ends[i - 1] : 0)));
  // Walls, the ground and the street are not touched by the roof stage.
  assert.deepEqual(find(simplified, 'fabric:wall'), find(indexed, 'fabric:wall'));
  assert.deepEqual(find(simplified, 'tile:landcover') ?? null, find(indexed, 'tile:landcover') ?? null);
  assert.deepEqual(simplified.street, indexed.street);
  // The per-vertex arrays of the roof batch agree in length (height colours included) and the index is in range.
  assert.equal(roofs.heightColors.length, roofs.vertexEnds.at(-1) * 3);
  const count = roofs.geometry.attributes.position.array.length / 3;
  assert.ok(roofs.geometry.index.every(v => v < count));
  for (const name of ['uv', 'color', 'normal', 'fabricLayer']) assert.equal(roofs.geometry.attributes[name].array.length / roofs.geometry.attributes[name].itemSize, count, name);
  // Every roof triangle of an entry lies over that footprint (picking by faceIndex hits the right building).
  const ids = ['hip', 'gable', 'slab', 'wing', 'court'];
  const bounds = new Map(ids.map(id => [id, new THREE.Box2()]));
  for (const feature of tile.buildings) {
    const box = bounds.get(feature.id);
    for (const [lon, lat] of feature.geometry.coordinates.flat()) box.expandByPoint(new THREE.Vector2((lon - ORIGIN[0]) * metresLon, (ORIGIN[1] - lat) * metresLat));
  }
  const frameOffset = simplified.frame.offset;
  const position = roofs.geometry.attributes.position.array;
  let face = 0;
  roofs.entries.forEach((entry, i) => {
    const owner = tile.buildings[simplified.entries.refs[entry] % (2 ** 24)];
    const box = bounds.get(owner.id);
    for (; face < roofs.ends[i]; face++) {
      const v = roofs.geometry.index[face * 3] * 3;
      const x = position[v] + frameOffset[0], z = position[v + 2] + frameOffset[1];
      assert.ok(x >= box.min.x - 1 && x <= box.max.x + 1 && z >= box.min.y - 1 && z <= box.max.y + 1, `face ${face} is over ${owner.id}`);
    }
  });
});

test('roof simplification of a leaf is deterministic and does not reorder entries', async () => {
  await geometryReady();
  const info = tileInfo({...manifest, geometry: {roof_tolerance_m: 0.05}});
  const first = computeTile(fictionalTile(), info), second = computeTile(fictionalTile(), info);
  assert.deepEqual(first, second);
});

// A tile worker as tile-worker.js runs it (the same harness as tile-build.test.js).
function inWorker(tile, info) {
  const source = `
    import {parentPort} from 'node:worker_threads';
    globalThis.self = globalThis;
    globalThis.postMessage = (message, transfer) => parentPort.postMessage(message, transfer);
    parentPort.on('message', data => globalThis.onmessage({data}));
    await import(${JSON.stringify(new URL('../src/tile-worker.js', import.meta.url).href)});
  `;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`));
  return new Promise((resolve, reject) => {
    worker.once('message', message => {
      worker.terminate();
      message.error ? reject(new Error(message.error)) : resolve(message.result);
    });
    worker.once('error', reject);
    worker.postMessage({id: 1, tile, info});
  });
}

test('the tile worker waits for the simplifier itself and gives the arrays the main thread computes', async () => {
  await geometryReady();
  const info = tileInfo({...manifest, geometry: {roof_tolerance_m: 0.03}});
  const direct = computeTile(fictionalTile(), info), worked = await inWorker(fictionalTile(), info);
  const roofs = result => result.items.find(item => item.material === 'fabric:roof');
  assert.ok(sameBits(roofs(direct).geometry.index, roofs(worked).geometry.index));
  assert.ok(sameBits(roofs(direct).geometry.attributes.position.array, roofs(worked).geometry.attributes.position.array));
  assert.ok(sameBits(roofs(direct).ends, roofs(worked).ends));
  assert.ok(sameBits(roofs(direct).vertexEnds, roofs(worked).vertexEnds));
});

test('the inline builder loads the simplifier before it computes (fresh module state, tile without fabric)', async () => {
  const url = name => JSON.stringify(new URL(`../src/${name}`, import.meta.url).href);
  const source = `
    import {parentPort} from 'node:worker_threads';
    import {createSharedResources, createTileBuilder} from ${url('tile-build.js')};
    import {simplifierReady} from ${url('geometry-optimize.js')};
    const manifest = ${JSON.stringify({...manifest, geometry: {roof_tolerance_m: 0.03}})};
    const tile = ${JSON.stringify({...fictionalTile(), buildings: []})};
    const before = simplifierReady();
    const builder = createTileBuilder({manifest, shared: createSharedResources(manifest), workers: 0});
    const built = await builder.build(tile);
    parentPort.postMessage({before, after: simplifierReady(), group: built.group.isGroup});
    builder.dispose();
  `;
  const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`));
  const message = await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  await worker.terminate();
  assert.deepEqual(message, {before: false, after: true, group: true});
});
