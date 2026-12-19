import assert from 'node:assert/strict';
import test from 'node:test';
import {cast, festoon, findSpans, indexBuildings, insideAny} from '../src/christmas/spans.js';

// A fictional lane: two rows of houses, 8 m apart, either side of an east-west street along z = 0.
const house = (x0, x1, z0, z1, height) => ({ring: [[x0, z0], [x1, z0], [x1, z1], [x0, z1]], height});
const north = [house(-40, -2, -20, -4, 9), house(2, 40, -20, -4, 12)];
const south = [house(-40, 40, 4, 20, 10)];
const street = {points: [[-60, 0], [60, 0]]};

test('a ray finds the nearest wall and how square it meets it', () => {
  const index = indexBuildings(south);
  const hit = cast(index, 0, 0, 0, 1, 11);
  assert.ok(hit);
  assert.ok(Math.abs(hit.t - 4) < 1e-9 && Math.abs(hit.square - 1) < 1e-9);
  assert.equal(cast(index, 0, 0, 0, -1, 11), null);
  assert.equal(cast(index, 0, 0, 0, 1, 3), null, 'out of reach');
});

test('a point inside a footprint is inside, one in the street is not', () => {
  const index = indexBuildings(south);
  assert.equal(insideAny(index, 0, 10), true);
  assert.equal(insideAny(index, 0, 0), false);
});

test('spans cross the street from wall to wall, a hand off each wall', () => {
  const spans = findSpans({roads: [street], buildings: [...north, ...south]});
  assert.ok(spans.length >= 3, 'several spans along 120 m');
  for (const span of spans) {
    assert.ok(Math.abs(span.length - 8) < 1e-6);
    assert.ok(Math.abs(span.a.z - -3.92) < 1e-6 || Math.abs(span.a.z - 3.92) < 1e-6, 'the anchor stands off the wall into the street');
    assert.ok(span.hang >= 4.6 && span.hang <= 6.6 + 0.25 + 1e-9);
    assert.ok(Math.abs(span.a.x - span.b.x) < 1e-6, 'square across the street');
  }
});

test('spans keep apart, skip gaps in the houses, wide gaps and low walls', () => {
  const spans = findSpans({roads: [street], buildings: [...north, ...south]});
  for (let i = 0; i < spans.length; i++) for (let j = i + 1; j < spans.length; j++)
    assert.ok(Math.hypot(spans[i].mid.x - spans[j].mid.x, spans[i].mid.z - spans[j].mid.z) >= 9);
  assert.ok(!spans.some(span => Math.abs(span.mid.x) < 2), 'no wall on the north side at the gap between the houses');
  assert.equal(findSpans({roads: [street], buildings: [...north, house(-40, 40, 14, 20, 10)]}).length, 0, 'a south wall 14 m away is out of the 11 m reach');
  const wide = findSpans({roads: [street], buildings: [...north, house(-40, 40, 14, 20, 10)], maxSpan: 25, reach: 16});
  assert.ok(wide.length > 0);
  assert.equal(findSpans({roads: [street], buildings: [house(-40, 40, -20, -4, 3), ...south]}).length, 0, 'a 3 m wall cannot carry a string');
});

test('a street along a wall with no wall opposite gets no span', () => {
  assert.equal(findSpans({roads: [street], buildings: south}).length, 0);
});

test('a festoon droops by its sag in the middle and keeps both ends', () => {
  const points = festoon({x: 0, z: 0}, {x: 8, z: 0}, 6, 7, 0.5);
  assert.deepEqual(points[0], [0, 6, 0]);
  assert.deepEqual(points.at(-1), [8, 7, 0]);
  const middle = points[Math.floor(points.length / 2)];
  assert.ok(middle[1] < 6.5, 'below the straight line between the ends');
  assert.ok(points.length >= 4);
});
