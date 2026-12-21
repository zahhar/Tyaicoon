import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createTileManager} from '../src/tiles.js';

// A fictional strip of five 500 m leaves. Leaf 0 holds the camera. Leaves 1 to 4 each own a street that runs back
// under the camera's neighbourhood: their squares are 250 m or more away, the boxes of their mapped content come within
// 40 to 120 m of it, so each is wanted for its reach alone. Leaf 0 costs 900 bytes, a long-street leaf 100.
const WEST = [290, 320, 350, 370];                       // where the street of leaf 1..4 comes closest, metres east of the eye
const lon = metres => metres / 111320;
function strip(overrides = {}) {
  const tiles = [0, 1, 2, 3, 4].map(column => ({column, row: 0, file: column + '.json', bytes: column ? 5 : 45,
    ...(column ? {content_bounds: [lon(WEST[column - 1]), -.0045, lon(500 * (column + 1)), 0]} : {})}));
  return {version: 3, kind: 'city-tiles', origin: [0, 0], bbox: [-.02, -.02, .02, .02], tile_size_m: 500, tiles, ...overrides};
}

function fixture({options = {}, manifest = strip(), hold = false, costs = {}} = {}) {
  let time = 0;
  const gates = new Map();
  const manager = createTileManager({manifest, now: () => time, unloadFactor: 1000, idleUnloadMs: 1e9, graceMs: 3000,
    fetchJson: async () => ({version: 3, buildings: []}),
    builder: {
      async build(render, {entry}) {
        if (hold) await new Promise(resolve => gates.set(entry.column, resolve));
        return {group: new THREE.Group(), bytes: costs[entry.column] ?? (entry.column ? 100 : 900)};
      },
      buildParent() { throw new Error('unexpected parent'); },
    }, maxParentLevel: 0, ...options});
  const camera = new THREE.PerspectiveCamera(80, 1, 1, 400);
  function look(x, ms = time) {
    time = ms;
    const target = new THREE.Vector3(x, 0, 250);
    camera.position.set(x, 100, 251);
    camera.lookAt(target);
    camera.updateMatrixWorld(true);
    manager.update(camera, target, 130);
  }
  const wanted = () => manager.wanted().map(record => record.key).sort();
  return {manager, look, wanted, gates, time: () => time};
}

async function settle(manager) {
  for (let i = 0; i < 50 && ![...manager.records.values()].every(r => r.state === 'idle' || r.state === 'built'); i++) {
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

test('a reach-only leaf is admitted while the view stays under the tile budget', () => {
  const {manager, look, wanted} = fixture({options: {budgetBytes: 1500, ceilingBytes: 2000}});
  look(250);
  assert.deepEqual(wanted(), ['0,0', '1,0', '2,0', '3,0', '4,0']);   // 900 + 4 x 100 is under 1,500
  assert.equal(manager.stats().reachWanted, 4);
  assert.equal(manager.stats().reachAdmitted, 4);
  assert.ok(manager.records.get('0,0').reachOnly === false && manager.records.get('1,0').reachOnly);
  manager.dispose();
});

test('at the budget a reach-only leaf is not admitted, nearest first, and the profile limit caps the number', () => {
  let rig = fixture({options: {budgetBytes: 950, ceilingBytes: 2000}});
  rig.look(250);
  assert.deepEqual(rig.wanted(), ['0,0']);                            // 900 + 100 would pass 950
  assert.equal(rig.manager.stats().reachWanted, 4);
  assert.equal(rig.manager.stats().reachAdmitted, 0);
  rig.manager.dispose();
  rig = fixture({options: {budgetBytes: 1150, ceilingBytes: 2000}});  // room for two
  rig.look(250);
  assert.deepEqual(rig.wanted(), ['0,0', '1,0', '2,0']);              // the two nearest streets
  rig.manager.dispose();
  rig = fixture({options: {budgetBytes: 1500, ceilingBytes: 2000, maxReachLeaves: 1}});
  rig.look(250);
  assert.deepEqual(rig.wanted(), ['0,0', '1,0']);
  rig.manager.dispose();
  rig = fixture({options: {budgetBytes: 1500, ceilingBytes: 2000, maxReachLeaves: 0}});
  rig.look(250);
  assert.deepEqual(rig.wanted(), ['0,0']);
  rig.manager.dispose();
});

test('the leaves of the squares in view start before a reach-only leaf and are never held back by one', async () => {
  const {manager, look, gates} = fixture({options: {budgetBytes: 1500, ceilingBytes: 2000}, hold: true});
  look(250);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(manager.records.get('0,0').state, 'building');
  assert.equal(manager.wanted().at(-1).reachOnly, true);
  for (const release of gates.values()) release();
  await settle(manager);
  assert.equal(manager.records.get('0,0').state, 'built');
  manager.dispose();
});

test('under pressure the tiles kept for a street go before an in-square tile, whatever their age', async () => {
  const {manager, look, time} = fixture({options: {budgetBytes: 1500, ceilingBytes: 2000}});
  look(250, 0);
  await manager.ready();
  await settle(manager);
  assert.equal(manager.totalBytes(), 1300);
  const square = manager.records.get('0,0'), reach = manager.records.get('1,0');
  assert.ok(reach.reachOnly);
  look(-1500, 200000);                                                // nothing is wanted any more
  await manager.ready();
  // The street's tile was wanted more recently than the square's: age alone would keep it.
  reach.lastWantedAt = square.lastWantedAt + 500;
  manager.setBudget(1250);                                            // 1,300 bytes held: one 100-byte tile too many
  assert.equal(square.state, 'built');
  const gone = ['1,0', '2,0', '3,0', '4,0'].filter(key => manager.records.get(key).state === 'idle');
  assert.ok(gone.length >= 1 && manager.totalBytes() <= 1250);
  assert.ok(time() > 0);
  manager.setBudget(500);                                             // now only the square can go
  assert.equal(square.state, 'idle');
  manager.dispose();
});

test('a reach-only leaf never takes the load past the ceiling, with a build already in flight counted', async () => {
  // A small leaf (100) is built, so the mean cost of a tile is 100. The leaf of the square under the camera (900) is
  // then still building when its four streets are asked for. The budget is roomy, so all four are wanted. Counting
  // the build in flight at the mean would let them all start (the load would read 200); at its own cost it leaves no
  // room under the 1,000 ceiling for any of them.
  const {manager, look, gates} = fixture({options: {budgetBytes: 5000, ceilingBytes: 1000}, hold: true});
  look(2250, 0);
  await new Promise(resolve => setTimeout(resolve, 5));
  gates.get(4)();
  await settle(manager);
  assert.equal(manager.totalBytes(), 100);
  look(250, 100);
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(manager.records.get('0,0').state, 'building');
  assert.equal(manager.stats().reachAdmitted, 4);
  assert.deepEqual([1, 2, 3, 4].map(column => manager.records.get(column + ',0').state).slice(0, 3), ['idle', 'idle', 'idle']);
  gates.get(0)();
  await settle(manager);
  look(260, 200);
  await settle(manager);
  assert.ok(manager.totalBytes() <= 1000, `${manager.totalBytes()} bytes held`);
  assert.ok(manager.stats().peakBytes <= 1000, `${manager.stats().peakBytes} bytes at the peak`);
  manager.dispose();
});

test('the mean-mode start of a leaf of a square in view still overshoots the ceiling by its own size; a reach-only leaf does not', async () => {
  // Why the phone overshot its ceiling in a flight: fits() in mean mode asks only whether the load so far is under the
  // ceiling, so a leaf starts at 900 of 1,000 and ends at 1,800.
  const tiles = [0, 1].map(column => ({column, row: 0, file: column + '.json', bytes: 45}));
  const rig = fixture({manifest: strip({tiles}), costs: {1: 900}, options: {ceilingBytes: 1000, budgetBytes: 1000}});
  rig.look(250, 0);
  await rig.manager.ready();
  rig.look(520, 100);                                                  // the square of leaf 1 comes into view
  await rig.manager.ready();
  await settle(rig.manager);
  assert.equal(rig.manager.records.get('1,0').state, 'built');
  assert.equal(rig.manager.totalBytes(), 1800);
  rig.manager.dispose();
  const strict = fixture({options: {ceilingBytes: 1000, budgetBytes: 1000}});
  strict.look(250, 0);
  await strict.manager.ready();
  await settle(strict.manager);
  assert.ok(strict.manager.totalBytes() <= 1000);
  strict.manager.dispose();
});

test('without a ceiling and without a limit every reach-only leaf is wanted, as before the limit existed', async () => {
  const {manager, look, wanted} = fixture({options: {budgetBytes: 950}});
  look(250);
  assert.deepEqual(wanted(), ['0,0', '1,0', '2,0', '3,0', '4,0']);
  assert.equal(manager.stats().reachWanted, undefined);
  assert.ok(manager.wanted().every(record => record.reachOnly === undefined));
  await manager.ready();
  await settle(manager);
  assert.equal(manager.records.get('4,0').state, 'built');
  manager.dispose();
  // A limit alone counts the leaves, with no memory test.
  const capped = fixture({options: {budgetBytes: 950, maxReachLeaves: 2}});
  capped.look(250);
  assert.deepEqual(capped.wanted(), ['0,0', '1,0', '2,0']);
  capped.manager.dispose();
});

test('reachManaged: false switches the policy off even under a ceiling', async () => {
  const {manager, look, wanted} = fixture({options: {budgetBytes: 950, ceilingBytes: 2000, maxReachLeaves: 1, reachManaged: false}});
  look(250);
  assert.deepEqual(wanted(), ['0,0', '1,0', '2,0', '3,0', '4,0']);
  assert.equal(manager.stats().reachWanted, undefined);
  manager.dispose();
});
