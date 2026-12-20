import assert from 'node:assert/strict';
import test from 'node:test';
import {along, area, centroid, clipToBox, contains, inset, oriented, clockwise, openRing, rng, spots, edgeDistance} from '../src/sites/plan.js';

const square = (s, x = 0, z = 0) => [[x, z], [x + s, z], [x + s, z + s], [x, z + s]];

test('area, orientation and the closing point', () => {
  assert.equal(area(square(10)), 100);
  assert.equal(clockwise(square(10)), true, 'x east, z south: this order runs clockwise on the map');
  assert.equal(clockwise(oriented(square(10).reverse())), true);
  assert.equal(openRing([...square(4), [0, 0]]).length, 4);
  assert.deepEqual(centroid(square(10)), [5, 5]);
});

test('containment and the distance to the nearest edge', () => {
  assert.equal(contains(square(10), 5, 5), true);
  assert.equal(contains(square(10), 15, 5), false);
  const {distance, edge} = edgeDistance(square(10), 5, 2);
  assert.equal(distance, 2);
  assert.equal(edge, 0);
});

test('a ring is cut to the box and keeps what lies inside', () => {
  const ring = [[-1, 0.2], [1, 0.2], [1, 0.8], [-1, 0.8]];
  const out = clipToBox(ring, [0, 0, 2, 1]);
  assert.ok(out.length >= 4);
  assert.ok(out.every(([x]) => x >= 0 && x <= 1));
  assert.deepEqual(clipToBox([[5, 5], [6, 5], [6, 6]], [0, 0, 2, 1]), []);
  assert.equal(clipToBox(ring, [-5, -5, 5, 5]).length, 4);
});

test('an inset ring stays inside, smaller by the margin; a ring too thin keeps its shape', () => {
  const sq = square(20), inner = inset(sq, 2);
  assert.ok(inner.every(([x, z]) => contains(sq, x, z)));
  assert.ok(Math.abs(area(inner) - 256) < 1, 'a 20 m square shrinks to 16 m');
  assert.equal(area(inset(square(3), 2)), 9);
});

test('points along a ring are evenly spaced and carry the direction of their edge', () => {
  const pts = along(square(10), 2);
  assert.equal(pts.length, 20);
  assert.deepEqual([pts[0].dx, pts[0].dz], [1, 0]);
  assert.ok(pts.every(p => Math.abs(Math.hypot(p.dx, p.dz) - 1) < 1e-9));
});

test('working spots are far from the edge and from each other, roomiest first', () => {
  const found = spots(square(40), {count: 4, gap: 12, margin: 4});
  assert.ok(found.length >= 2 && found.length <= 4);
  assert.ok(found[0].room >= found[found.length - 1].room);
  for (const [i, a] of found.entries()) {
    assert.ok(a.room >= 4);
    for (const b of found.slice(i + 1)) assert.ok(Math.hypot(a.x - b.x, a.z - b.z) >= 12);
  }
  assert.deepEqual(spots(square(5), {count: 3, gap: 12, margin: 4}), [], 'a plot too small for its margin has none');
});

test('the random sequence of a seed repeats', () => {
  const a = rng(42), b = rng(42);
  assert.deepEqual([a(), a(), a()], [b(), b(), b()]);
  assert.notEqual(rng(1)(), rng(2)());
});
