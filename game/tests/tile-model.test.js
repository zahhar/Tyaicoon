import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {buildPickBVH} from '../src/pick-bvh.js';
import {createTileModel} from '../src/tiles.js';

function roof(x, z, height) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(4, height, 4), new THREE.MeshBasicMaterial());
  mesh.position.set(x, height / 2, z);
  const bounds = new THREE.Box3().setFromObject(mesh);
  return {result: {bounds, buildingBatches: [mesh]}};
}

test('a vertical probe skips distant batches and keeps roofs crossing a tile edge and overlapping parents', () => {
  const leaf = roof(10, -5, 6), parent = roof(12, -5, 12);
  leaf.square = [0, -10, 10, 0];
  parent.entry = {parent: true};
  const tall = parent.result.buildingBatches[0];
  buildPickBVH(tall.geometry);
  const distant = [roof(30, -5, 5), roof(12, -20, 5)];
  for (const tile of distant) tile.result.buildingBatches[0].raycast = () => assert.fail('distant probe');
  let loaded = [...distant, leaf, parent];
  const model = createTileModel({frame: {}, loaded: () => loaded}, {});
  const ray = new THREE.Raycaster(new THREE.Vector3(12, 100, -5), new THREE.Vector3(0, -1, 0));
  ray.firstHitOnly = true;
  assert.equal(model.pickRoof(ray).point.y, 12);
  tall.visible = false;
  assert.equal(model.pickRoof(ray).point.y, 6);
  loaded = distant;
  assert.equal(model.pickRoof(ray), undefined);
});

test('a finite roof probe skips batches below its range and includes the exact cutoff', () => {
  const low = roof(0, 0, 8), edge = roof(0, 0, 9);
  low.result.buildingBatches[0].raycast = () => assert.fail('roof below cutoff');
  const loaded = [low, edge];
  const model = createTileModel({frame: {}, loaded: () => loaded}, {});
  const ray = new THREE.Raycaster(new THREE.Vector3(0, 100, 0), new THREE.Vector3(0, -1, 0), 0, 91);
  assert.equal(model.pickRoof(ray).point.y, 9);
  ray.far = 90;
  assert.equal(model.pickRoof(ray), undefined);
});

test('roofs without measured bounds remain candidates for camera collision', () => {
  const loaded = [roof(0, 0, 5), roof(0, 0, 9)];
  delete loaded[0].result.bounds;
  loaded[1].result.bounds.makeEmpty();
  const model = createTileModel({frame: {}, loaded: () => loaded}, {});
  const ray = new THREE.Raycaster(new THREE.Vector3(0, 100, 0), new THREE.Vector3(0, -1, 0), 0, 95);
  assert.equal(model.pickRoof(ray).point.y, 9);
  loaded[1].result.buildingBatches[0].visible = false;
  assert.equal(model.pickRoof(ray).point.y, 5);
  ray.far = 94;
  assert.equal(model.pickRoof(ray), undefined);
});

test('road and monument decks keep the first loaded function and follow tile swaps', () => {
  const first = () => 1, second = () => 2;
  const a = {result: {roadDecks: new Map([['shared', first], ['a', first]]), monumentDecks: new Map([['shared', second]])}};
  const b = {result: {roadDecks: new Map([['shared', second]]), monumentDecks: new Map([['shared', first]])}};
  let loaded = [{result: {}}, a, b];
  const {roadDecks, monumentDecks} = createTileModel({frame: {}, loaded: () => loaded}, {});
  assert.equal(roadDecks.has('a'), true);
  assert.equal(roadDecks.get('shared'), first);
  assert.equal(monumentDecks.get('shared'), second);
  loaded = [b];
  assert.equal(roadDecks.get('shared'), second);
  assert.equal(roadDecks.has('a'), false);
  assert.equal(roadDecks.get('a'), undefined);
  assert.equal(monumentDecks.get('shared'), first);
  loaded = [];
  assert.equal(monumentDecks.has('shared'), false);
  assert.equal(roadDecks.has('shared'), false);
});

function terrain(square, height) {
  return {square, result: {elevation: () => height}};
}

test('the terrain grid matches the first containing square at edges, corners and overlapping levels', () => {
  const frame = {tileSize: 10, center: [5, -7]};
  const west = terrain([-15, -3, -5, 7], 1), east = terrain([-5, -3, 5, 7], 2);
  const south = terrain([-5, 7, 5, 17], 3), parent = terrain([-15, -3, 5, 17], 4);
  let loaded = [west, east, south, parent];
  const model = createTileModel({frame, loaded: () => loaded}, {});
  model.setBaseElevation(() => 0, (x, z, height) => height + 10);
  const snapshot = model.elevationSnapshot();
  for (const order of [loaded, [south, east, west, parent], [parent, east, west]]) {
    loaded = order;
    for (const x of [-15, -12, -5 - 1e-8, -5, -5 + 1e-8, 0, 5, 5 + 1e-8]) {
      for (const z of [-3 - 1e-8, -3, 0, 7 - 1e-8, 7, 7 + 1e-8, 17]) {
        const match = loaded.find(({square: [x0, z0, x1, z1]}) => x0 <= x && x <= x1 && z0 <= z && z <= z1);
        assert.equal(model.elevation(x, z), match ? match.result.elevation() + 10 : 0, `at ${x}, ${z}`);
      }
    }
  }
  assert.equal(snapshot(-5, 7), 11);
  assert.equal(model.elevation(-5, 7), 14);
  // The blend of the base is part of the snapshot: one set later does not reach it, nor does one set before and removed.
  model.setBaseElevation(() => 0, (x, z, height) => height + 20);
  assert.equal(snapshot(-5, 7), 11);
  assert.equal(model.elevation(-5, 7), 24);
  const before = createTileModel({frame, loaded: () => [west]}, {}), plain = before.elevationSnapshot();
  before.setBaseElevation(() => 0, (x, z, height) => height + 10);
  assert.equal(plain(-10, 0), 1);
  assert.equal(before.elevation(-10, 0), 11);
});

for (const tileSize of [10, null]) {
  test(`terrain with tile size ${tileSize} checks the base only outside and falls back to the nearest tile`, () => {
    const frame = {tileSize, center: [0, 0]};
    let loaded = [terrain([0, 0, 10, 10], 2), terrain([20, 0, 30, 10], 3)];
    const model = createTileModel({frame, loaded: () => loaded}, {});
    let calls = 0;
    model.setBaseElevation(x => { calls++; return x > 30 ? 0 : null; });
    assert.equal(model.elevation(10, 5), 2);
    assert.equal(model.elevation(21, 5), 3);
    assert.equal(calls, 0);
    assert.equal(model.elevation(15, 5), 2);
    assert.equal(model.elevation(17, 5), 3);
    assert.equal(model.elevation(31, 5), 0);
    assert.equal(calls, 3);
    loaded = [];
    assert.equal(model.elevation(5, 5), 0);
    assert.equal(calls, 4);
  });
}
