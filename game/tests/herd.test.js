import assert from 'node:assert/strict';
import test from 'node:test';
import {BOUND, createHerd, mulberry32, pointInRing} from '../src/wildlife/herd.js';

const RING = [[0, 0], [60, 0], [60, 40], [0, 40]];
const HOUSE = [[20, 10], [30, 10], [30, 20], [20, 20]];
const valid = (x, z) => !pointInRing(HOUSE, x, z);
const make = (extra = {}) => createHerd({ring: RING, count: 9, stags: 2, seed: 7, valid, elevation: (x, z) => x * 0.1, ...extra});

test('animals start inside the area and clear of the house', () => {
  const {animals} = make();
  assert.equal(animals.length, 9);
  assert.equal(animals.filter(a => a.stag).length, 2);
  for (const a of animals) {
    assert.ok(pointInRing(RING, a.x, a.z));
    assert.ok(valid(a.x, a.z));
    assert.ok(Math.abs(a.y - a.x * 0.1) < 1e-9);
  }
});

test('the herd wanders, never leaves the area or enters the house, and sometimes bounds', () => {
  const herd = make();
  let bounded = 0, walked = 0, moved = 0;
  const start = herd.animals.map(a => [a.x, a.z]);
  for (let step = 0; step < 6000; step++) {
    herd.update(0.05);
    for (const a of herd.animals) {
      assert.ok(pointInRing(RING, a.x, a.z), 'inside the area');
      assert.ok(valid(a.x, a.z), 'outside the house');
      if (a.gait === 'bound') { bounded++; assert.ok(a.lift >= 0 && a.lift <= BOUND.height * 1.2); }
      if (a.gait === 'walk') walked++;
    }
  }
  herd.animals.forEach((a, i) => { if (Math.hypot(a.x - start[i][0], a.z - start[i][1]) > 3) moved++; });
  assert.ok(bounded > 50, `bounding steps: ${bounded}`);
  assert.ok(walked > 200, `walking steps: ${walked}`);
  assert.ok(moved >= 5, `animals that moved: ${moved}`);
});

test('a bounding animal lifts off the ground in arcs and a standing one stays down', () => {
  const herd = make();
  let top = 0, standingLift = 0;
  for (let step = 0; step < 4000; step++) {
    herd.update(0.04);
    for (const a of herd.animals) {
      if (a.gait === 'bound') top = Math.max(top, a.lift);
      if (a.gait === 'idle') standingLift = Math.max(standingLift, a.lift);
    }
  }
  assert.ok(top > 0.5, `highest leap ${top}`);
  assert.equal(standingLift, 0);
});

test('the same seed gives the same herd and a different seed another', () => {
  const run = seed => { const h = make({seed}); for (let i = 0; i < 300; i++) h.update(0.05); return h.animals.map(a => a.x.toFixed(3) + a.z.toFixed(3)).join(); };
  assert.equal(run(3), run(3));
  assert.notEqual(run(3), run(4));
});

test('an area with no free spot makes no animals, and the generator is in [0, 1)', () => {
  assert.equal(createHerd({ring: RING, count: 5, valid: () => false}).animals.length, 0);
  const r = mulberry32(1);
  for (let i = 0; i < 100; i++) { const v = r(); assert.ok(v >= 0 && v < 1); }
});
