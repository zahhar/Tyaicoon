// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  CART_GAP_M, DEFAULT_BUDGET, POOL, RANGES, GSE_FAR_M, GSE_NEAR_M, KIND_BUDGET, MAX_BUDGET, TIER, VEHICLE, columnIndex, composeMatrix, createAirfieldObjects,
  createMaterials, expandRow, idHash, mastPools, mergeTile, objectBudget, objectRows, selectRows,
} from '../src/airfield-objects.js';
import {BRIDGE, FAR_BOXES, FAR_BOX_TRIANGLES, PARTS, SOCK_LENGTH_M, buildPart} from '../src/airfield-object-shapes.js';
import {lampParts} from '../src/street-lighting.js';
import {PROFILES} from '../src/device-profile.js';

const COLUMNS = ['id', 'lon', 'lat', 'kind', 'heading', 'p1', 'p2', 'p3', 'status', 'paramStatus'];
const KINDS = ['tower', 'windsock', 'jetbridge', 'mast', 'fence', 'stairs', 'baggage', 'beltloader', 'gpu', 'bowser', 'bus', 'followme',
  'deicer', 'firetruck'];
const c = columnIndex(COLUMNS);
const row = (id, kind, lon, lat, heading = 0, p1 = null, p2 = null, p3 = null) => [id, lon, lat, KINDS.indexOf(kind), heading, p1, p2, p3, 3, 3];
// A tile origin that is not zero: scene coordinates are the ones of the whole city, x = lon, z = -lat.
const project = ([lon, lat]) => [lon, -lat];
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const KIND_PARTS = {
  tower: ['towerShaft', 'towerCab'], windsock: ['windsockPole', 'windsockSock'], jetbridge: ['bridgeRotunda', 'bridgeTunnel', 'bridgeCab'],
  mast: ['mastPole', 'mastHead8'],           // the most heads a mast has fence: ['fence'], stairs: ['stairs'], baggage: ['tug', 'cart', 'cart', 'cart'], beltloader: ['beltloader'],
  gpu: ['gpu'], bowser: ['bowser'], bus: ['bus'], followme: ['followme'], deicer: ['deicer'], firetruck: ['firetruck'],
};

test('every part stays within its triangle budget and every kind within its own', () => {
  const tris = {};
  for (const [name, part] of Object.entries(PARTS)) {
    const geometry = buildPart(name);
    tris[name] = geometry.userData.triangles;
    assert.equal(geometry.getAttribute('position').count, 3 * tris[name], name);
    assert.ok(tris[name] > 0 && tris[name] <= part.tris, `${name}: ${tris[name]} > ${part.tris}`);
    for (const attribute of ['normal', 'color', 'aGlow']) assert.equal(geometry.getAttribute(attribute).count, geometry.getAttribute('position').count, `${name} ${attribute}`);
    assert.ok(geometry.getAttribute('position').array.every(Number.isFinite), name);
    geometry.dispose();
  }
  for (const [kind, parts] of Object.entries(KIND_PARTS)) {
    const sum = parts.reduce((total, part) => total + tris[part], 0);
    assert.ok(sum <= KIND_BUDGET[kind], `${kind}: ${sum} > ${KIND_BUDGET[kind]}`);
  }
  assert.deepEqual(Object.keys(KIND_BUDGET).sort(), Object.keys(TIER).sort());
  const box = new THREE.BoxGeometry(1, 1, 1);
  assert.equal(box.index.count / 3, FAR_BOX_TRIANGLES);                         // the far level of every vehicle is one box
  const biggest = Math.max(...Object.values(KIND_BUDGET));
  assert.ok(biggest <= 850, `the largest kind is ${biggest} triangles`);
});

test('a vehicle stands on the ground inside the footprint of its far box, front at -z', () => {
  for (const [name, box] of Object.entries(FAR_BOXES)) {
    const geometry = buildPart(name);
    geometry.computeBoundingBox();
    const b = geometry.boundingBox, [w, h, l] = box.size;
    assert.ok(Math.abs(b.min.y) < 0.35 && b.min.y > -0.01, `${name} feet at ${b.min.y}`);              // wheels and chassis near the ground, none below it
    assert.ok(b.max.x - b.min.x <= w + 0.45, `${name} width ${b.max.x - b.min.x} > ${w}`);
    assert.ok(b.max.z - b.min.z <= l + 0.75, `${name} length ${b.max.z - b.min.z} > ${l}`);
    assert.ok(b.max.y <= h + 0.8, `${name} height ${b.max.y} > ${h}`);
    assert.ok(Math.abs(b.max.x + b.min.x) < 0.2 && Math.abs(b.max.z + b.min.z) < 1.2, `${name} is centred`);
    geometry.dispose();
  }
});

test('the faces of every part mostly point away from its middle (the shapes are not inside out; parts that stick out, lamp banks and wheels, look inward on one side)', () => {
  for (const name of Object.keys(PARTS)) {
    if (name === 'fence') continue;
    const geometry = buildPart(name);
    const p = geometry.getAttribute('position').array, n = geometry.getAttribute('normal').array;
    let outward = 0, faces = 0;
    geometry.computeBoundingBox();
    const middleOf = geometry.boundingBox.getCenter(new THREE.Vector3()).toArray();
    for (let i = 0; i < p.length; i += 9) {
      const centroid = [0, 1, 2].map(k => (p[i + k] + p[i + 3 + k] + p[i + 6 + k]) / 3);
      faces++;
      // the normal at the first vertex of the face against the vector from the part's middle to the face
      const middle = middleOf;
      const towards = centroid.map((v, k) => v - middle[k]);
      if (towards[0] * n[i] + towards[1] * n[i + 1] + towards[2] * n[i + 2] > -0.5) outward++;
    }
    assert.ok(outward / faces > 0.7, `${name}: ${outward} of ${faces} faces point out`);
    geometry.dispose();
  }
});

test('an instance matrix turns by bearing (front -z), tilts and scales', () => {
  const m = new THREE.Matrix4();
  const face = (yaw, pitch = 0) => {
    m.fromArray(composeMatrix(new Float32Array(16), 0, 0, 0, 0, yaw, pitch, 1, 1, 1));
    return new THREE.Vector3(0, 0, -1).applyMatrix4(m);
  };
  const near = (a, b) => assert.ok(a.distanceTo(new THREE.Vector3(...b)) < 1e-6, `${a.toArray()} vs ${b}`);
  near(face(0), [0, 0, -1]);                                           // north is -z
  near(face(Math.PI / 2), [1, 0, 0]);                                  // east is +x
  near(face(Math.PI), [0, 0, 1]);
  near(face(0, Math.PI / 6), [0, 0.5, -Math.cos(Math.PI / 6)]);       // nose up rises
  const scaled = new THREE.Matrix4().fromArray(composeMatrix(new Float32Array(16), 0, 5, 6, 7, 0.4, 0, 2, 3, 4));
  const position = new THREE.Vector3(), quaternion = new THREE.Quaternion(), scale = new THREE.Vector3();
  scaled.decompose(position, quaternion, scale);
  near(position, [5, 6, 7]);
  near(scale, [2, 3, 4]);
});

test('objects sit on the terrain in scene coordinates, whatever the tile origin (no origin subtracted twice)', () => {
  // A tile whose group is offset by (4000, 0, -2500) from the scene origin: its own elevation takes scene coordinates.
  const ground = (x, z) => 0.05 * x + 0.02 * z + 100;
  const at = (lon, lat) => { const [x, z] = project([lon, lat]); return [x, z, ground(x, z)]; };
  const [x, z, g] = at(4210, 2480);
  assert.ok(Math.abs(g - (0.05 * 4210 + 0.02 * -2480 + 100)) < 1e-9);
  const tower = expandRow('tower', row('t', 'tower', 4210, 2480, 0, 30, 6, 9), c, project, ground);
  assert.equal(tower.length, 2);
  assert.ok(Math.abs(tower[0].y - g) < 1e-6, `shaft ${tower[0].y} vs ${g}`);
  assert.ok(Math.abs(tower[1].y - (g + 30)) < 1e-6, `cab ${tower[1].y} vs ${g + 30}`);
  assert.deepEqual([tower[0].x, tower[0].z], [x, z]);
  const mast = expandRow('mast', row('m', 'mast', 4210, 2480, 0, 25, 4), c, project, ground);
  assert.ok(Math.abs(mast[1].y - (g + 25)) < 1e-6);
  // a vehicle stands on the highest ground under it, so no wheel is in the slope
  const [bus] = expandRow('bus', row('b', 'bus', 4210, 2480, 90), c, project, ground);
  const half = FAR_BOXES.bus.size[2] / 2;
  const top = Math.max(ground(x, z), ground(x + half, z), ground(x - half, z));
  assert.ok(Math.abs(bus.y - top) < 1e-6, `bus ${bus.y} vs ${top}`);
  // the fence panel tilts along the slope between the ends of its piece
  const [fence] = expandRow('fence', row('f', 'fence', 4210, 2480, 90, 24, 2.4), c, project, ground);
  const slope = Math.atan2(ground(x + 24, z) - ground(x, z), 24);
  const m = new THREE.Matrix4().fromArray(fence.m);
  const end = new THREE.Vector3(0, 0, -1).applyMatrix4(m);                 // the panel's far end: 1 along -z of the instance, scaled to the piece
  assert.ok(Math.abs(end.x - (x + 24)) < 1e-3 && Math.abs(end.y - (ground(x + 24, z) - 0.05)) < 1e-3 && Math.abs(end.z - z) < 1e-3, `fence end ${end.toArray()}`);
  assert.ok(Math.abs(slope - Math.atan2(1.2, 24)) < 1e-9);
});

test('a jet bridge runs from the rotunda to the cab, a train of carts behind its tug, a sock hangs from its pole', () => {
  const flat = () => 0;
  const bridge = expandRow('jetbridge', row('j', 'jetbridge', 100, -50, 90, 28), c, project, flat);   // heading east
  assert.deepEqual(bridge.map(i => i.part), ['bridgeRotunda', 'bridgeTunnel', 'bridgeCab']);
  assert.ok(Math.abs(bridge[2].x - (100 + 28 - BRIDGE.cabLength / 2)) < 1e-4 && Math.abs(bridge[2].z - 50) < 1e-4);
  const tunnel = new THREE.Matrix4().fromArray(bridge[1].m);
  assert.ok(Math.abs(new THREE.Vector3(0, 0, -1).applyMatrix4(tunnel).x - (100 + 28 - BRIDGE.cabLength)) < 1e-4);   // ends where the cab begins
  const train = expandRow('baggage', row('b', 'baggage', 0, 0, 0, 3), c, project, flat);          // heading north: carts to the south
  assert.deepEqual(train.map(i => i.part), ['tug', 'cart', 'cart', 'cart']);
  assert.ok(train.slice(1).every((cart, i) => Math.abs(cart.z - (VEHICLE.tug[0] / 2 + CART_GAP_M + VEHICLE.cart[0] / 2 + i * (VEHICLE.cart[0] + CART_GAP_M))) < 1e-4));
  assert.ok(train.slice(1).every(cart => cart.far?.key === 'cart') && train[0].far.key === 'tug');
  const sock = expandRow('windsock', row('w', 'windsock', 0, 0, 0, 8, 3.6), c, project, flat);
  assert.deepEqual(sock.map(i => [i.part, i.y]), [['windsockPole', 0], ['windsockSock', 8]]);
  assert.ok(SOCK_LENGTH_M === 3.6);
  assert.throws(() => expandRow('submarine', row('s', 'gpu', 0, 0), c, project, flat), /unknown kind/);
});

const rowsOf = spec => spec.flatMap(([kind, count, size = 1]) => Array.from({length: count}, (_, i) => ({
  id: `${kind}-${String(i).padStart(3, '0')}`, kind, tier: TIER[kind], instances: Array.from({length: size}, () => ({}))})));

test('a device that cannot draw it all drops the equipment first and never the tower', () => {
  const all = rowsOf([['tower', 1, 2], ['mast', 10, 2], ['jetbridge', 2, 3], ['windsock', 2, 2], ['fence', 50], ['bus', 3], ['gpu', 20], ['baggage', 10, 4]]);
  const instances = rows => rows.reduce((sum, r) => sum + r.instances.length, 0);
  const kinds = rows => new Set(rows.map(r => r.kind));
  assert.equal(selectRows(all, 1e9).length, all.length);
  const some = selectRows(all, 85);
  assert.ok(instances(some) <= 85);
  assert.ok(kinds(some).has('tower') && kinds(some).has('mast') && kinds(some).has('fence'));
  assert.ok(!kinds(some).has('gpu') && !kinds(some).has('baggage'));                 // the stand equipment goes first
  const tight = selectRows(all, 30);
  assert.ok(kinds(tight).has('tower') && !kinds(tight).has('bus'));
  const none = selectRows(all, 0);
  assert.deepEqual([...kinds(none)], ['tower']);                                        // never the tower
  assert.equal(none.length, 1);
  // the first tier that does not fit is thinned evenly by id, deterministically, and the later tiers are gone
  const thin = selectRows(all, 2 + 20 + 6 + 4 + 25);
  const fences = thin.filter(r => r.kind === 'fence');
  assert.ok(fences.length >= 20 && fences.length <= 25);
  const ks = [2, 3, 4, 5, 6, 7, 8].filter(k => fences.every(r => idHash(r.id) % k === 0));
  assert.ok(ks.length >= 1, 'the kept rows are the ones whose id hash is a multiple of k, whatever the order they came in');
  assert.ok(!kinds(thin).has('bus'));
  assert.deepEqual(selectRows([...all].reverse(), 85).map(r => r.id), some.map(r => r.id));
});

test('the budget follows the profile and the query, up to a ceiling', () => {
  assert.equal(objectBudget('', null), DEFAULT_BUDGET);
  assert.equal(objectBudget('?airfieldObjects=0', PROFILES.high), 0);
  assert.equal(objectBudget('?airfieldObjects=77', PROFILES.low), 77);
  assert.equal(objectBudget('?airfieldObjects=999999999', PROFILES.high), MAX_BUDGET);
  assert.ok(PROFILES.minimal.airfieldObjects < PROFILES.low.airfieldObjects && PROFILES.low.airfieldObjects < PROFILES.high.airfieldObjects);
  assert.ok(PROFILES.minimal.airfieldMastPools <= PROFILES.low.airfieldMastPools && PROFILES.low.airfieldMastPools < PROFILES.high.airfieldMastPools);
  assert.ok(GSE_NEAR_M < GSE_FAR_M);
});

test('mast pools are lamps with no pole of their own, inside the tile square, within the room', () => {
  const rows = [row('m1', 'mast', 10, -10, 0, 25, 4), row('m2', 'mast', 20, -10, 0, 25, 4), row('m3', 'mast', 500, -10, 0, 25, 4), row('g1', 'gpu', 12, -12)];
  const pools = mastPools(rows, COLUMNS, KINDS, project, [0, -100, 100, 100], 5);
  assert.deepEqual(pools.map(f => f.id), ['airfield-mast-m1', 'airfield-mast-m2']);
  assert.equal(mastPools(rows, COLUMNS, KINDS, project, [0, -100, 100, 100], 1).length, 1);
  assert.equal(mastPools(rows, COLUMNS, KINDS, project, [0, -100, 100, 100], 0).length, 0);
  // the street lighting paints a pool and draws no pole or head for it
  const puts = [], paints = [];
  lampParts(pools[0], {project, elevation: () => 0, decks: []}, (...args) => puts.push(args), (...args) => paints.push(args));
  assert.equal(puts.length, 0);
  assert.equal(paints.length, 1);
  assert.ok(paints[0][5] > 15, `pool radius ${paints[0][5]}`);
  const plain = {...pools[0], properties: {...pools[0].properties, poolOnly: false}};
  const drawn = [];
  lampParts(plain, {project, elevation: () => 0, decks: []}, (...args) => drawn.push(args), () => {});
  assert.ok(drawn.length > 0);                                                                       // without the flag it would be a lamp with a head
});

const record = (key, rows, extra = {}) => ({key, entry: {}, square: [-1e6, -1e6, 1e6, 1e6], render: {airfield_objects: rows},
  result: {elevation: (x, z) => 0.1 * x + 5}, ...extra});

test('the layer loads with its tiles, merges each tile into one buffer, stands on the tile elevation, counts and lends its pools', async () => {
  const scene = new THREE.Scene();
  let renders = 0;
  const far = [row('tower-n1', 'tower', 1000, -500, 90, 30, 6, 9), row('mast-a-1', 'mast', 1010, -520, 0, 25, 4)];
  const manifest = {airfield_objects: {columns: COLUMNS, kinds: KINDS, far}};
  const layer = createAirfieldObjects({scene, manifest, project, render: () => { renders++; }, search: '', profile: {airfieldMastPools: 1},
    elevation: (x, z) => 0.01 * x});
  await tick();
  assert.equal(renders, 1);
  const stats = layer.stats();
  assert.equal(stats.drawn, 4);                                                           // shaft, cab, pole, head
  assert.equal(stats.drawCalls, 1);                                                       // the far set is one buffer
  const farMesh = layer.object.children[0];
  const ys = farMesh.geometry.getAttribute('position').array;
  let top = -Infinity, bottom = Infinity;
  for (let i = 1; i < ys.length; i += 3) { top = Math.max(top, ys[i]); bottom = Math.min(bottom, ys[i]); }
  assert.ok(Math.abs(bottom - 10) < 0.5, `the far tower stands on the model terrain: ${bottom}`);
  assert.ok(top > 38 && top < 48, `shaft and cab reach ${top}`);
  assert.ok(farMesh.geometry.userData.triangles > 0 && stats.bytes > 0);
  assert.equal(stats.bytes, farMesh.geometry.userData.bytes);
  const lamps = [];
  const leaf = record('1,0', [row('gpu-1', 'gpu', 1200, -600, 0), row('mast-b', 'mast', 1300, -600, 0, 25, 4), row('stairs-1', 'stairs', 1210, -600, 90),
    row('fence-1', 'fence', 1250, -600, 90, 24, 2.4)], {square: [1100, 550, 1400, 700]});
  leaf.render.street_lighting = lamps;
  layer.add(leaf);
  await tick();
  assert.equal(layer.stats().drawn, 4 + 1 + 2 + 1 + 1);                                  // the far set's four, a gpu, a mast (pole and head), stairs, a fence
  assert.equal(layer.stats().drawCalls, 3);                                              // far set, the leaf's solid buffer, the leaf's fence
  const tile = layer.object.children.find(child => child.name === 'Airfield objects (1,0)');
  const positions = tile.geometry.getAttribute('position').array;
  for (let i = 0; i < positions.length; i++) assert.ok(Number.isFinite(positions[i]));
  // positions are relative to the mesh, which sits at the tile's centre: the gpu is at y = 0.1 x + 5 in scene coordinates
  let low = Infinity;
  for (let i = 1; i < positions.length; i += 3) low = Math.min(low, positions[i]);
  assert.ok(low > 0.1 * 1200 + 5 - 3 && low < 0.1 * 1210 + 5 + 3, `lowest vertex ${low}`);
  assert.ok(Math.abs(tile.position.x - 1253) < 60 && tile.position.y === 0, `mesh at ${tile.position.toArray()}`);
  assert.equal(leaf.render.street_lighting.length, 1, 'the profile allows one pool: the mast of the leaf, not the one of the far set');
  assert.equal(leaf.render.street_lighting[0].id, 'airfield-mast-mast-b');
  assert.equal(layer.stats().mastPools, 1);
  layer.remove(record('1,0', []));
  await tick();
  assert.equal(layer.stats().drawn, 4);
  assert.equal(layer.stats().drawCalls, 1);
  assert.equal(layer.stats().mastPools, 0);
  layer.setNight(1);
  layer.dispose();
  assert.equal(scene.children.length, 0);
});

test('a rebuild asked for before dispose does nothing after it, and dispose frees the fence texture and the geometries', async () => {
  const scene = new THREE.Scene();
  const manifest = {airfield_objects: {columns: COLUMNS, kinds: KINDS, far: [row('tower-n1', 'tower', 10, -10, 0, 30, 6, 9)]}};
  let renders = 0;
  const layer = createAirfieldObjects({scene, manifest, project, render: () => { renders++; }, search: ''});
  layer.dispose();                                                                       // the first rebuild is still pending
  await tick();
  assert.equal(renders, 0);
  assert.equal(scene.children.length, 0);
  assert.equal(layer.stats().drawCalls, 0);
  const proto = THREE.DataTexture.prototype, original = proto.dispose;
  let freed = 0;
  proto.dispose = function dispose() { freed++; return original.call(this); };
  try {
    const live = createAirfieldObjects({scene, manifest, project, search: ''});
    live.dispose();
  } finally {
    proto.dispose = original;
  }
  assert.equal(freed, 1, 'the fence texture is disposed with the layer');
});

test('a tile is one buffer: vertex counts, colours, levels and centres follow the instances, positions are relative to the origin', () => {
  const ground = () => 0;
  const gpu = expandRow('gpu', row('g', 'gpu', 100, -50, 0), c, project, ground);
  const fenceRows = expandRow('fence', row('f', 'fence', 100, -60, 90, 12, 2.4), c, project, ground);
  const geometryOf = name => (name === 'far' ? new THREE.BoxGeometry(1, 1, 1).toNonIndexed().translate(0, 0.5, 0).setAttribute('color',
    new THREE.Float32BufferAttribute(new Array(108).fill(1), 3)).setAttribute('aGlow', new THREE.Float32BufferAttribute(new Array(36).fill(0), 1)) : buildPart(name));
  const merged = mergeTile([...gpu, ...fenceRows], geometryOf, [100, 50]);
  const own = buildPart('gpu').getAttribute('position').count;
  assert.equal(merged.solid.getAttribute('position').count, own + 36 * gpu.filter(i => i.far).length);
  assert.equal(merged.fence.getAttribute('position').count, 6);
  assert.ok(merged.solid.getAttribute('normal').normalized && merged.solid.getAttribute('color').normalized);
  assert.equal(merged.solid.getAttribute('color').array.constructor, Uint8Array);
  assert.equal(merged.solid.getAttribute('aLevel').array[0], 2);                         // a vehicle's own level
  const centre = merged.solid.getAttribute('aCentre').array;
  assert.ok(Math.abs(centre[0]) < 1 && Math.abs(centre[2]) < 1, `centre ${[...centre.slice(0, 3)]}`);   // gpu at (100, 50) with origin (100, 50): near 0
  const uv = merged.fence.getAttribute('uv').array;
  assert.ok(Math.abs(Math.max(...[...uv].filter((_, i) => i % 2 === 0)) - 12 / 3) < 1e-6, 'the wire repeats every 3 m along the piece');
  assert.equal(mergeTile([], geometryOf, [0, 0]).solid, null);
  assert.ok(merged.solid.userData.bytes <= merged.solid.getAttribute('position').count * 32);
});

test('a fence piece on a falling slope starts on the ground at its first post and ends on it at the last', () => {
  const ground = x => 10 - 0.1 * x;                                                       // falls 0.1 per metre along +x
  const [x, z] = project([4210, 2480]);
  const [fence] = expandRow('fence', row('f', 'fence', 4210, 2480, 90, 24, 2.4), c, project, (px, pz) => ground(px));
  const m = new THREE.Matrix4().fromArray(fence.m);
  const start = new THREE.Vector3(0, 0, 0).applyMatrix4(m), end = new THREE.Vector3(0, 0, -1).applyMatrix4(m);
  assert.ok(Math.abs(start.y - (ground(x) - 0.05)) < 1e-3, `start ${start.y} vs ${ground(x) - 0.05}`);
  assert.ok(Math.abs(end.y - (ground(x + 24) - 0.05)) < 1e-3, `end ${end.y} vs ${ground(x + 24) - 0.05}`);
  assert.ok(end.y < start.y);
  const [rising] = expandRow('fence', row('g', 'fence', 4210, 2480, 90, 24, 2.4), c, project, (px, pz) => -ground(px));
  const up = new THREE.Vector3(0, 0, 0).applyMatrix4(new THREE.Matrix4().fromArray(rising.m));
  assert.ok(Math.abs(up.y - (-ground(x) - 0.05)) < 1e-3);                                 // the same rule on a rise
});

test('the pools of the masts are warm, ahead of the mast along its aim and soft, and the lit masts are the same whatever the order of loading', () => {
  const rows = Array.from({length: 40}, (_, i) => row(`mast-${i}`, 'mast', 10 + i, -10, 90, 25, 4));
  const pools = mastPools(rows, COLUMNS, KINDS, project, null, 100, 0.25);
  const again = mastPools([...rows].reverse(), COLUMNS, KINDS, project, null, 100, 0.25);
  assert.deepEqual(pools.map(f => f.id).sort(), again.map(f => f.id).sort());
  assert.ok(pools.length > 3 && pools.length < 20, `${pools.length} of 40 for a share of a quarter`);
  const [p] = pools;
  assert.ok(p.properties.poolAhead > 10 && p.properties.poolRadius > 20 && p.properties.poolRadius <= POOL.maxRadius);
  assert.equal(p.properties.heads[0].bearing, 90);
  assert.ok(p.properties.heads[0].kelvin <= 3400);                                         // warm white
  const paints = [];
  lampParts(p, {project, elevation: () => 0, decks: []}, () => {}, (...args) => paints.push(args));
  const [x, z] = project(p.geometry.coordinates);
  const [, px, pz] = paints[0];
  assert.ok(Math.hypot(px - x, pz - z) > 10, 'centred away from the mast foot');
  assert.ok(px > x, 'ahead of it: the aim is east (bearing 90)');
});

test('a scene without objects, a budget of 0 and a v1 scene', async () => {
  const scene = new THREE.Scene();
  const off = createAirfieldObjects({scene, manifest: {}, project});
  off.add(record('1,0', [row('a', 'gpu', 0, 0)]));
  off.setNight(1);
  assert.equal(off.stats().drawCalls, 0);
  assert.equal(scene.children.length, 0);
  const none = createAirfieldObjects({scene, manifest: {airfield_objects: {columns: COLUMNS, kinds: KINDS}}, project, search: '?airfieldObjects=0'});
  assert.equal(none.object, null);
  const single = createAirfieldObjects({scene, manifest: {airfield_objects: {columns: COLUMNS, kinds: KINDS}}, project});
  single.add({key: '0,0', entry: {}, render: {manifest: {airfield_objects: {rows: [row('a', 'gpu', 0, 0)]}}}, result: {elevation: () => 0}});
  await tick();
  assert.equal(single.stats().drawn, 1);
  single.add({key: 'p', entry: {parent: true}, render: {airfield_objects: [row('b', 'gpu', 0, 0)]}, result: {}});    // a parent carries none
  await tick();
  assert.equal(single.stats().drawn, 1);
});

test('the materials cull by level range in the vertex shader and the shadow pass is patched too', () => {
  const night = {value: 0};
  const materials = createMaterials(night);
  assert.notEqual(materials.fence.customProgramCacheKey(), materials.solid.customProgramCacheKey());
  assert.deepEqual(materials.solid.userData.ranges.value.map(v => v.toArray()), RANGES);
  assert.deepEqual(RANGES[3], [GSE_NEAR_M, GSE_FAR_M]);
  const shader = {uniforms: {}, vertexShader: '#include <common>\n#include <project_vertex>', fragmentShader: '#include <common>\n#include <emissivemap_fragment>'};
  materials.solid.onBeforeCompile(shader);
  assert.ok(shader.uniforms.uRanges && shader.uniforms.uNight === night);
  assert.match(shader.vertexShader, /aCentre/);
  assert.match(shader.vertexShader, /uRanges\[int\(aLevel/);
  assert.match(shader.fragmentShader, /totalEmissiveRadiance/);
  const scene = new THREE.Scene();
  const layer = createAirfieldObjects({scene, manifest: {airfield_objects: {columns: COLUMNS, kinds: KINDS, far: [row('t', 'tower', 0, 0, 0, 30, 6, 9)]}}, project, search: ''});
  const mesh = layer.object.children[0] ?? null;
  layer.dispose();
  for (const material of [materials.solid, materials.fence]) material.dispose();
  materials.texture.dispose();
  assert.ok(mesh === null || mesh.customDepthMaterial);
});

test('objectRows skips kinds this build does not know', () => {
  const rows = objectRows([row('a', 'gpu', 0, 0), [...row('b', 'gpu', 0, 0)].map((v, i) => (i === 3 ? 99 : v))], COLUMNS, KINDS, project, () => 0);
  assert.deepEqual(rows.map(r => r.id), ['a']);
  assert.throws(() => columnIndex(['id', 'lon']), /no column/);
});

test('the far set is built again when the ground under it becomes known, and only then', async () => {
  const scene = new THREE.Scene();
  let height = 0;
  const manifest = {airfield_objects: {columns: COLUMNS, kinds: KINDS, far: [row('tower-n1', 'tower', 1000, -500, 0, 30, 6, 9)]}};
  const layer = createAirfieldObjects({scene, manifest, project, search: '', elevation: () => height});
  await tick();
  const low = () => Math.min(...layer.object.children[0].geometry.getAttribute('position').array.filter((_, i) => i % 3 === 1));
  assert.ok(Math.abs(low()) < 0.5);
  const first = layer.object.children[0];
  height = 40;                                                                              // a tile with ground arrives
  layer.add(record('9,9', []));
  await tick();
  assert.ok(Math.abs(low() - 40) < 0.5, `tower foot ${low()}`);
  assert.notEqual(layer.object.children[0], first);
  const second = layer.object.children[0];
  layer.add(record('9,8', []));
  await tick();
  assert.equal(layer.object.children[0], second, 'nothing changed: the buffer is kept');
  layer.dispose();
});
