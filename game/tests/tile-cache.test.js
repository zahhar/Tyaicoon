import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createTileManager} from '../src/tiles.js';

function fixture(options = {}) {
  const tiles = [0, 1].map(column => ({column, row: 0, file: column + '.json', bytes: column ? 300 : 10}));
  const manifest = {version: 3, kind: 'city-tiles', origin: [0,0], bbox: [-.01,-.01,.01,.01], tile_size_m: 500, tiles};
  const camera = new THREE.PerspectiveCamera(20, 1, 1, 200);
  let time = 0;
  const manager = createTileManager({manifest, now: () => time, budgetBytes: 12000,
    fetchJson: async () => ({version: 3, buildings: []}),
    builder: {
      async build(render, {entry}) { return {group: new THREE.Group(), bytes: entry.column ? 100 : 900}; },
      buildParent() { throw new Error('unexpected parent'); },
    }, ...options});
  async function move(x, ms) {
    time = ms;
    const target = new THREE.Vector3(x, 0, 250);
    camera.position.set(x, 100, 251);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    manager.update(camera, target, 130);
    await manager.ready();
    assert.equal(manager.stats().failed, 0);
  }
  return {manager, move, left: manager.records.get('0,0')};
}

test('picking prefers the exact feature, then the most recently attached leaf still loaded', async () => {
  const {manager, move, left} = fixture();
  const right = manager.records.get('1,0');
  const a = {id: 'same'}, b = {id: 'same'}, common = {id: 'shared'};
  left.entry.render = {version: 3, vegetation: [a, common], geography: [{id: 'context', context: true}]};
  right.entry.render = {version: 3, buildings: [b, common], street_lighting: [{id: 0}]};
  await move(425, 0);
  await move(690, 100);
  assert.equal(manager.ownerOf(a), left);
  assert.equal(manager.ownerOf(b), right);
  assert.equal(manager.ownerOf(common), right);
  assert.equal(manager.ownerOf({...a}), right);
  assert.equal(manager.ownerOf({id: 0}), right);
  assert.equal(manager.ownerOf({id: 'context'}), undefined);
  await move(290, 200);
  await move(290, 20000);
  assert.equal(right.state, 'idle');
  assert.equal(manager.ownerOf({...b}), left);
  assert.equal(manager.ownerOf({id: 0}), undefined);
  await move(690, 20100);
  assert.equal(manager.ownerOf({...b}), right);
  manager.dispose();
  assert.equal(manager.ownerOf(a), undefined);
});

test('architecture details can resolve an owner without a picked feature', async () => {
  const spec = {target: 'arch'};
  const {manager, move, left} = fixture({
    fetchJson: async () => ({architecture: {arch: {name: 'Clock tower'}}}),
  });
  left.entry.render = {version: 3, architecture: [spec]};
  left.entry.props = 'properties.json';
  await move(425, 0);
  assert.equal(manager.detailsNow(null, spec), null);
  const details = await manager.details(null, spec);
  assert.equal(details.architecture.name, 'Clock tower');
  assert.deepEqual(manager.detailsNow(null, spec), details);
  manager.dispose();
});

test('a short reversal reuses the prepared mesh without a second upload, then releases it on expiry', async () => {
  const {manager, move, left} = fixture();
  await move(425, 0);
  const mesh = left.result.group;
  await move(690, 100);
  assert.equal(left.displayed, false);
  await move(425, 8300);
  assert.equal(left.result.group, mesh);
  assert.equal(manager.stats().preparedReturns, 1);
  assert.equal(manager.stats().rebuilt, 0);
  await move(690, 8400);
  await move(690, 20300);
  assert.equal(left.state, 'idle');
  manager.dispose();
});

test('independent desktop GPU and heap budgets protect complementary tiles and respond to pressure', async () => {
  const {manager, move, left} = fixture({unloadFactor: 100, budgetBytes: 1050});
  await move(425, 0);
  await move(690, 5000);
  assert.equal(manager.stats().gpuBytes, 1000);
  assert.equal(manager.stats().heapBytes, 930);
  assert.equal(manager.totalBytes(), 1000);
  manager.setBudget(690);
  assert.equal(left.state, 'idle');
  assert.equal(manager.totalBytes(), 900);
  manager.dispose();
});

test('a long move, a finite ceiling, deterministic captures and disabled retention release distant tiles immediately', async () => {
  for (const options of [{}, {ceilingBytes: 100000}, {ordered: true}, {keepRecentSelections: false}]) {
    const {manager, move, left} = fixture(options);
    await move(425, 0);
    await move(Object.keys(options).length ? 690 : 940, 100);
    assert.equal(left.state, 'idle');
    manager.dispose();
  }
});

test('a late upload rejection cannot evict the replacement after a turn', async () => {
  let fail;
  const {manager, move, left} = fixture({
    prepare(record) {
      if (!record.column && !fail) return new Promise((resolve, reject) => { fail = reject; });
    },
  });
  const first = move(425, 0);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(left.prepared, false);
  await move(940, 100);
  await first;
  assert.equal(left.state, 'idle');
  await move(425, 200);
  const current = left.result;
  fail(new DOMException('Stale upload', 'AbortError'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(left.result, current);
  assert.equal(left.prepared, true);
  assert.equal(manager.stats().rebuilt, 1);
  manager.dispose();
});

test('an attached texture and fixed light field count toward the GPU budget after upload', async () => {
  const {manager, move} = fixture({
    builder: {
      async build() { return {group: new THREE.Group(), lightField: {pixels: new Uint8Array(64)}}; },
      buildParent() { throw new Error('unexpected parent'); },
    },
    onChange({type, record}) {
      if (type !== 'added') return;
      const map = new THREE.DataTexture(new Uint8Array(256), 8, 8);
      record.result.group.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial({map})));
      record.result.lightField.pixels = null;
    },
    prepare(record) { record.result.group.children[0].material.map.image.data = null; },
  });
  await move(425, 0);
  assert.equal(manager.stats().gpuBytes, 320);
  assert.equal(manager.stats().heapBytes, 30);
  manager.dispose();
});

test('turning away cancels posted downloads but preserves runtime merges', async () => {
  for (const baked of [false, true]) {
    const tiles = Array.from({length: 6}, (_, column) => ({column, row: 0, file: column + '.json'}));
    const manifest = {version: 3, kind: 'city-tiles', origin: [0,0], bbox: [-.01,-.01,.01,.01], tile_size_m: 500, tiles};
    let active, finish;
    const manager = createTileManager({manifest, builder: {
      buildParent(spec, {signal, onPosted}) {
        active = signal;
        onPosted(baked);
        return new Promise(resolve => { finish = resolve; });
      },
    }});
    const camera = new THREE.PerspectiveCamera(20, 1, 1, 1400);
    camera.userData.viewportHeight = 1;
    const point = x => {
      const target = new THREE.Vector3(x, 0, 250);
      camera.position.set(x, 900, 251);
      camera.lookAt(target);
      camera.updateMatrixWorld(true);
      manager.update(camera, target, 1200);
    };
    point(500);
    assert.equal(active.aborted, false);
    point(-2500);
    assert.equal(active.aborted, baked);
    finish({group: new THREE.Group()});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(manager.stats().built, Number(!baked));
    manager.dispose();
  }
});

test('a known destination prioritizes six nearby blocks without changing the displayed view', async () => {
  const tiles = Array.from({length: 9}, (_, i) => ({column: i % 3, row: Math.floor(i / 3), file: i + '.json'}));
  const manifest = {version: 3, kind: 'city-tiles', origin: [0,0], bbox: [-.01,-.01,.01,.01], tile_size_m: 500, tiles};
  const camera = new THREE.PerspectiveCamera(90, 1, 1, 1600);
  camera.userData.viewportHeight = 3000;
  const target = new THREE.Vector3(250, 0, 250);
  camera.position.set(250, 80, 251);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  const goal = {target: {x: 750, y: 0, z: 750}, distance: 650, polar: .01, azimuth: 0};
  for (const [options, expected] of [[{}, 6], [{keepRecentSelections: false}, 4], [{ordered: true}, 0]]) {
    const {manager} = fixture({manifest, ...options});
    manager.update(camera, target, 100, goal);
    await manager.ready();
    assert.deepEqual(manager.wanted().map(record => record.key), ['0,0']);
    const priority = [...manager.records.values()].filter(record => manager.uploadPriority(record) < 0);
    assert.equal(priority.length, expected);
    assert.ok(priority.every(record => !record.entry.parent));
    manager.dispose();
  }
});

test('a tile dropped twice by a weak connection still arrives, and a missing one is not asked for forever', async () => {
  for (const [failures, built, requests] of [[2, 1, 3], [Infinity, 0, 7]]) {
    let asked = 0;
    const errors = console.error;
    console.error = () => {};
    const {manager} = fixture({retryFailedMs: 1, fetchJson: async () => {
      if (asked++ < failures) throw new TypeError('Failed to fetch');
      return {version: 3, buildings: []};
    }});
    try {
      const camera = new THREE.PerspectiveCamera(20, 1, 1, 200), target = new THREE.Vector3(250, 0, 250);
      camera.position.set(250, 100, 251);
      camera.lookAt(target);
      camera.updateMatrixWorld(true);
      manager.update(camera, target, 130);
      // Six retries wait 1 + 2 + ... + 32 ms; leave room for a seventh that must not come.
      await new Promise(resolve => setTimeout(resolve, 400));
      assert.equal(manager.stats().built, built);
      assert.equal(asked, requests);
    } finally {
      console.error = errors;
      manager.dispose();
    }
  }
});

test('a disposed manager asks for nothing more', async () => {
  let asked = 0;
  const errors = console.error;
  console.error = () => {};
  const {manager} = fixture({retryFailedMs: 1, fetchJson: async () => { asked++; throw new TypeError('Failed to fetch'); }});
  try {
    const camera = new THREE.PerspectiveCamera(20, 1, 1, 200), target = new THREE.Vector3(250, 0, 250);
    camera.position.set(250, 100, 251);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    manager.update(camera, target, 130);
    await manager.ready();
    manager.dispose();
    assert.equal(asked, 1);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(asked, 1);
  } finally {
    console.error = errors;
  }
});

test('a tile that arrived has all its tries again on the next visit', async () => {
  let asked = 0, time = 0;
  const errors = console.error;
  console.error = () => {};
  // Requests 1 to 6 and the first one of the second visit are dropped.
  const {manager, left} = fixture({retryFailedMs: 1, keepRecentSelections: false, now: () => time, fetchJson: async url => {
    if (url.endsWith('0.json') && (++asked < 7 || asked === 8)) throw new TypeError('Failed to fetch');
    return {version: 3, buildings: []};
  }});
  const camera = new THREE.PerspectiveCamera(20, 1, 1, 200);
  const look = (x, ms) => {
    time = ms;
    const target = new THREE.Vector3(x, 0, 250);
    camera.position.set(x, 100, 251);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    manager.update(camera, target, 130);
  };
  const until = async done => {
    for (let k = 0; k < 400 && !done(); k++) await new Promise(resolve => setTimeout(resolve, 5));
  };
  try {
    look(250, 0);
    await until(() => left.state === 'built');
    assert.equal(asked, 7);
    look(850, 60000);
    await manager.ready();
    assert.equal(left.state, 'idle');
    look(250, 120000);
    await until(() => asked >= 9 && left.state === 'built');
    assert.equal(asked, 9);
    assert.equal(left.state, 'built');
    assert.equal(manager.stats().retried, 7);
  } finally {
    console.error = errors;
    manager.dispose();
  }
});

test('a tile counts from where its content reaches, not only from its square', async () => {
  const tiles = [0, 1].map(column => ({column, row: 0, file: column + '.json', bytes: 10}));
  // A street of the second tile (x 500..1000) runs back to about x 220, into the view of a camera over the first.
  tiles[1].content_bounds = [.002, -.0045, .009, 0];
  for (const [content_bounds, expected] of [[undefined, 1], [tiles[1].content_bounds, 2]]) {
    const {manager, move} = fixture({manifest: {version: 3, kind: 'city-tiles', origin: [0,0], bbox: [-.01,-.01,.01,.01],
      tile_size_m: 500, tiles: [tiles[0], {...tiles[1], content_bounds}]}});
    await move(250, 0);
    assert.equal(manager.stats().built, expected);
    assert.deepEqual(manager.records.get('1,0').square, [500, 0, 1000, 500]);
    manager.dispose();
  }
});

test('a parent that may not be drawn still opens for a child that reaches near', () => {
  const tiles = [0, 1, 2, 3, 4].map(column => ({column, row: 0, file: column + '.json', bytes: 10}));
  tiles[2].content_bounds = [.002, -.0045, .014, 0];
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 5000), target = new THREE.Vector3(250, 0, 250);
  camera.position.set(250, 100, 251);
  camera.lookAt(target);
  camera.updateMatrixWorld(true);
  camera.userData.viewportHeight = 1000;
  for (const maxParentLevel of [0, 1]) {
    const {manager} = fixture({maxParentLevel, ceilingBytes: 192 * 2 ** 20,
      manifest: {version: 3, kind: 'city-tiles', origin: [0,0], bbox: [-.02,-.02,.02,.02], tile_size_m: 500, tiles},
      builder: {prefetch() {}, build() {}, buildParent() {}}});
    assert.deepEqual(manager.prefetchFor(camera, target, 700), ['0,0', '2,0']);
    manager.dispose();
  }
});
