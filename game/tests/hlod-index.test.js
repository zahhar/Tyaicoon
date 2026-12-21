import assert from 'node:assert/strict';
import test from 'node:test';
import {Worker} from 'node:worker_threads';
import {expandIndexed} from '../src/geometry-optimize.js';
import {indexOutput, transferables} from '../src/geometry.js';
import {parentInfo} from '../src/hlod.js';
import {parentOutput, encodeBaked, decodeBaked, firstDifference} from '../src/hlod-bake.js';
import {tileInfo} from '../src/tile-build.js';
import {lampAt, lampPosition} from '../src/lamp-transfer.js';

// Fictional data only. A parent's output (built from its leaves' render files, or decoded from a baked file) is
// triangle soup; indexOutput turns it into the leaves' indexed form after the fact (geometry.js).
const ORIGIN = [25.255, 54.7];
const metresLon = 111320 * Math.cos(ORIGIN[1] * Math.PI / 180), metresLat = 111132;
const lonLat = (x, z) => [ORIGIN[0] + x / metresLon, ORIGIN[1] - z / metresLat];
const square = (x0, z0, x1, z1) => [[lonLat(x0, z0), lonLat(x1, z0), lonLat(x1, z1), lonLat(x0, z1), lonLat(x0, z0)]];
const ring = points => [...points, points[0]].map(([x, z]) => lonLat(x, z));
const manifest = {version: 3, origin: ORIGIN, tile_size_m: 500, bbox: [...lonLat(0, 2000), ...lonLat(2000, 0)],
  terrain: {datum_m: 100}, totals: {land_cover: 0}};

function leaf(column, row, shift = 0) {
  const fabric = (id, polygon, height, family, roof) => ({type: 'Feature', id: `${id}-${column}-${row}`, geometry: {type: 'Polygon', coordinates: polygon},
    properties: {height_m: height, height_status: 'Observed', fabric: {family, roof}}});
  const courtyard = [ring([[1300 + shift, 800], [1352 + shift, 800], [1352 + shift, 836], [1300 + shift, 836]]),
    ring([[1314 + shift, 812], [1314 + shift, 824], [1338 + shift, 824], [1338 + shift, 812]]).reverse()];
  return {
    version: 3, column, row, bbox: [...lonLat(1000, 1000), ...lonLat(1500, 500)],
    buildings: [
      fabric('hip', square(1100 + shift, 700, 1124 + shift, 716), 14, 'plaster', 'hipped'),
      fabric('gable', square(1140 + shift, 700, 1160 + shift, 712), 9, 'brick', 'gabled'),
      fabric('slab', square(1180 + shift, 700, 1210 + shift, 722), 22, 'panel', 'flat'),
      fabric('wing', [ring([[1100 + shift, 760], [1130 + shift, 760], [1130 + shift, 772], [1112 + shift, 772], [1112 + shift, 790], [1100 + shift, 790]])], 12, 'plaster', 'hipped'),
      fabric('court', courtyard, 16, 'office', 'hipped'),
    ],
    geography: [{type: 'Feature', id: `street-${column}-${row}`, geometry: {type: 'LineString', coordinates: [lonLat(1050, 650), lonLat(1480, 660)]},
      properties: {kind: 'road', surface: 'asphalt', width: 8, lanes: 2, sidewalk: {left: 'yes', right: 'yes'}}}],
    context: [], vegetation: [], land_cover: null, architecture: [], street_lighting: [], street_lighting_context: [],
    terrain: {bbox: [lonLat(900, 1100)[0], lonLat(1600, 400)[1], lonLat(1600, 400)[0], lonLat(900, 1100)[1]], rows: 8, columns: 8,
      elevations: Array.from({length: 64}, (_, i) => 120 + (i % 8) * 0.5 + Math.floor(i / 8) * 0.25)},
  };
}

const node = {level: 1, column: 1, row: 0};
const children = () => [leaf(2, 1)];
const infoFor = extra => parentInfo({...tileInfo(manifest), ...extra}, {level: 1, leaves: [{column: 2, row: 1}]});
const build = extra => parentOutput(children(), node, infoFor(extra)).result;
const same = (a, b) => a.constructor === b.constructor && a.length === b.length
  && Buffer.compare(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), new Uint8Array(b.buffer, b.byteOffset, b.byteLength)) === 0;

const byteLength = geometry => Object.values(geometry.attributes).reduce((sum, {array}) => sum + array.byteLength, 0) + (geometry.index?.byteLength ?? 0);
// Every geometry of a result, in a fixed order, with what goes with it: {geometry, ends, vertexEnds, heightColors}.
function geometries(result) {
  const found = [];
  for (const item of result.items) if (item.geometry) found.push({label: `${item.type} ${item.material}`, ...item});
  for (const street of [result.street, ...result.decks.map(deck => deck.street)]) {
    for (const surface of street.surfaces) found.push({label: `street ${surface.kind}`, ...surface});
  }
  return found;
}

test('a parent is soup when built, and indexing it expands back to the soup bit for bit', () => {
  const soup = build(), result = structuredClone(soup);
  const before = geometries(soup);
  assert.ok(before.length > 4);
  for (const {label, geometry} of before) assert.equal(geometry.index, null, label);
  assert.equal(indexOutput(result, infoFor()), result);
  const after = geometries(result);
  assert.equal(after.length, before.length);
  let welded = 0, batches = 0;
  after.forEach((now, i) => {
    const old = before[i];
    assert.equal(now.label, old.label);
    assert.deepEqual(now.geometry.groups, old.geometry.groups);
    assert.deepEqual(now.geometry.sphere, old.geometry.sphere);
    if (!now.geometry.index) {
      assert.equal(now.vertexEnds, undefined, now.label);
      assert.deepEqual(now.geometry, old.geometry, now.label);
      return;
    }
    welded++;
    const expanded = expandIndexed(now.geometry.attributes, now.geometry.index);
    assert.deepEqual(Object.keys(now.geometry.attributes), Object.keys(old.geometry.attributes));
    for (const [name, attribute] of Object.entries(old.geometry.attributes)) {
      assert.ok(same(expanded[name].array, attribute.array), `${now.label} ${name}`);
      assert.equal(now.geometry.attributes[name].itemSize, attribute.itemSize);
      assert.equal(now.geometry.attributes[name].normalized, attribute.normalized);
    }
    if (old.heightColors) {
      batches++;
      assert.ok(same(expandIndexed({heightColor: {array: now.heightColors, itemSize: 3}}, now.geometry.index).heightColor.array, old.heightColors), `${now.label} height colours`);
    }
  });
  assert.ok(welded >= 3, 'the fabric batches and the ground are indexed');
  assert.ok(batches >= 2, 'walls and roofs carry height colours');
  assert.ok(result.items.some(item => item.type === 'batch' && item.vertexEnds), 'batches carry vertex runs');
});

test('entries keep their triangle ends and get consistent vertex runs', () => {
  const soup = build(), result = indexOutput(structuredClone(soup), infoFor());
  const before = geometries(soup);
  let checked = 0;
  geometries(result).forEach((now, i) => {
    assert.deepEqual(now.ends, before[i].ends, now.label);
    assert.deepEqual(now.entries, before[i].entries, now.label);
    assert.deepEqual(now.features, before[i].features, now.label);
    if (!now.geometry.index) return;
    // Single meshes are one entry and carry no ends; batches and street surfaces do.
    if (now.type === 'mesh') return assert.ok(!now.ends && !now.vertexEnds, now.label);
    checked++;
    const {ends, vertexEnds, geometry} = now;
    assert.ok(ends && vertexEnds, now.label);
    assert.equal(vertexEnds.length, ends.length);
    assert.equal(vertexEnds.at(-1), geometry.attributes.position.array.length / 3);
    assert.equal(geometry.index.length, ends.at(-1) * 3);
    if (now.heightColors) assert.equal(now.heightColors.length, vertexEnds.at(-1) * 3);
    for (let e = 0, first = 0; e < ends.length; e++) {
      const low = e ? vertexEnds[e - 1] : 0, high = vertexEnds[e];
      for (let k = first * 3; k < ends[e] * 3; k++) assert.ok(geometry.index[k] >= low && geometry.index[k] < high, `${now.label} entry ${e}`);
      first = ends[e];
    }
  });
  assert.ok(checked >= 3);
});

test('indexing does not make a parent larger and its buffers are all new, so each transfers once', () => {
  const soup = build(), result = indexOutput(structuredClone(soup), infoFor());
  const sum = list => list.reduce((total, {geometry, heightColors}) => total + byteLength(geometry) + (heightColors?.byteLength ?? 0), 0);
  assert.ok(sum(geometries(result)) < sum(geometries(soup)));
  geometries(result).forEach(({label, geometry}, i) => assert.ok(byteLength(geometry) <= byteLength(geometries(soup)[i].geometry), label));
  // A lean parent counts its normals at one byte a component, and may keep a mesh the float price would weld.
  const lean = indexOutput(structuredClone(soup), infoFor({lean: true}));
  assert.ok(geometries(lean).filter(({geometry}) => geometry.index).length <= geometries(result).filter(({geometry}) => geometry.index).length);
  const buffers = [...transferables(result)];
  assert.equal(new Set(buffers).size, buffers.length);
  const arrays = [];
  for (const {geometry, heightColors} of geometries(result)) arrays.push(...Object.values(geometry.attributes).map(a => a.array), geometry.index, heightColors);
  const used = arrays.filter(Boolean);
  assert.equal(new Set(used.map(array => array.buffer)).size, used.length, 'no two arrays share a buffer');
  // Indexing twice changes nothing.
  const again = structuredClone(result);
  indexOutput(again, infoFor());
  assert.deepEqual(again, result);
});

test('info.indexed === false and version 1 frames leave the soup alone', () => {
  const soup = build({indexed: false});
  const clone = structuredClone(soup);
  indexOutput(clone, infoFor({indexed: false}));
  assert.deepEqual(clone, soup);
  for (const {label, geometry, vertexEnds} of geometries(clone)) assert.ok(!geometry.index && !vertexEnds, label);
  const v1 = structuredClone(build());
  v1.frame.v1 = true;
  indexOutput(v1, infoFor());
  for (const {label, geometry} of geometries(v1)) assert.equal(geometry.index, null, label);
});

test('a baked parent indexes to the same output as the one built at runtime', async () => {
  const output = parentOutput(children(), node, infoFor());
  const value = {result: output.result, slim: output.slim, parcels: output.parcels};
  const input = {generator: 'gen', key: 'inputs'};
  const bytes = encodeBaked(value, {...input, codecs: ['runs']});
  const decoded = (await decodeBaked(bytes, input)).value;
  assert.equal(firstDifference(value, decoded), null);
  const runtime = indexOutput(structuredClone(value.result), infoFor());
  indexOutput(decoded.result, infoFor());
  assert.equal(firstDifference(runtime, decoded.result), null);
  assert.ok(geometries(decoded.result).some(({geometry}) => geometry.index));
});

// The tile worker with a parent job: its answer is indexed on both paths, and every buffer transfers (a buffer in the
// list twice, or one already detached, makes postMessage throw).
function parentInWorker(parent, info) {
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
      message.error || message.bakedFailed ? reject(new Error(message.error ?? message.bakedFailed)) : resolve(message);
    });
    worker.once('error', reject);
    worker.postMessage({id: 1, parent, info});
  });
}

test('runtime and baked coarse parents transfer exact heights and retain light and inspection data', async () => {
  const [child] = children();
  const lamp = {id: 'test-light', geometry: {type: 'Point', coordinates: lonLat(1122, 711)},
    order: 4, properties: {height: 8, style: 'bowl', streetBearing: 45, heads: [{bearing: 30, kelvin: 3000}]}};
  child.street_lighting.push(lamp);
  const spec = {level: 2, column: 0, row: 0};
  const info = parentInfo(tileInfo(manifest), {...spec, leaves: [child]});
  const output = parentOutput([child], spec, info);
  const bytes = encodeBaked(output, {generator: 'gen', key: 'inputs', codecs: ['runs']});
  const buffers = [new TextEncoder().encode(JSON.stringify(child)).buffer];
  const built = await parentInWorker({urls: ['unused'], buffers, ...spec}, info);
  const url = 'data:application/octet-stream;base64,' + Buffer.from(bytes).toString('base64');
  const baked = await parentInWorker({urls: [], ...spec, baked: {url, generator: 'gen', key: 'inputs'}}, info);
  for (const {result, slim} of [built, baked]) {
    const heights = slim.terrainMosaic[0].terrain.elevations;
    assert.ok(heights instanceof Float64Array);
    assert.deepEqual([...heights], child.terrain.elevations);
    assert.deepEqual(result.lightField.pixels, output.result.lightField.pixels);
    assert.equal(typeof slim.street_lighting.rows[0], 'string');
    assert.deepEqual(lampPosition(slim.street_lighting, 0), lamp.geometry.coordinates);
    assert.deepEqual(lampAt(slim.street_lighting, 0), {...lamp, inspectionLeaf: '2,1'});
  }
});

test('the tile worker answers with an indexed parent, built at runtime or decoded from a baked file', async () => {
  const encoder = new TextEncoder();
  for (const lean of [false, true]) {
    const info = infoFor(lean ? {lean: true} : {});
    // What the worker posts is what indexOutput then compactNormals (lean) make of the soup.
    const soup = parentOutput(children(), node, info).result;
    const expected = indexOutput(structuredClone(soup), info);
    const buffers = children().map(child => encoder.encode(JSON.stringify(child)).buffer);
    const built = await parentInWorker({urls: ['unused'], buffers, ...node}, info);
    const output = parentOutput(children(), node, info);
    const bytes = encodeBaked({result: output.result, slim: output.slim, parcels: output.parcels}, {generator: 'gen', key: 'inputs', codecs: ['runs']});
    const baked = await parentInWorker({urls: [], ...node, baked: {url: `data:application/octet-stream;base64,${Buffer.from(bytes).toString('base64')}`, generator: 'gen', key: 'inputs'}}, info);
    for (const message of [built, baked]) {
      const found = geometries(message.result);
      assert.equal(found.length, geometries(expected).length);
      assert.ok(found.filter(({geometry}) => geometry.index).length >= 3, `lean ${lean}`);
      const wanted = geometries(expected);
      found.forEach(({label, geometry, vertexEnds}, i) => {
        assert.equal(Boolean(geometry.index), Boolean(wanted[i].geometry.index), label);
        if (geometry.index) assert.ok(same(geometry.index, wanted[i].geometry.index), label);
        if (vertexEnds) assert.ok(same(vertexEnds, wanted[i].vertexEnds), label);
      });
      found.forEach(({label, geometry, vertexEnds}) => assert.equal(Boolean(geometry.index), Boolean(vertexEnds) || label.startsWith('mesh'), label));
      for (const item of message.result.items) {
        if (item.type === 'batch') assert.equal(item.heightColors === null || item.heightColors === undefined, lean);
        if (lean && (item.type === 'batch' || item.type === 'mesh')) assert.ok(item.geometry.attributes.normal.normalized);
      }
    }
    assert.equal(built.timings.baked, false);
    assert.equal(baked.timings.baked, true);
  }
});
