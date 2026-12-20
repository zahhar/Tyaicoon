import assert from 'node:assert/strict';
import test from 'node:test';
import {area} from '../src/sites/plan.js';
import {cover, fill, pitInterior} from '../src/sites/pit.js';

const polygon = [[0, 0], [30, 0], [30, 20], [0, 20]];
const triangleArea = tri => { let sum = 0; for (let i = 0; i < tri.length; i += 3) sum += area([tri[i], tri[i + 1], tri[i + 2]]); return sum; };

test('the opening of a pit covers its outline, cell by cell and cut at the edge', () => {
  assert.ok(Math.abs(triangleArea(fill(polygon, 3)) - 600) < 1);
  const lshape = [[0, 0], [20, 0], [20, 7], [8, 7], [8, 20], [0, 20]];
  assert.ok(Math.abs(triangleArea(fill(lshape, 3)) - area(lshape)) < 3, 'a bent outline is covered where it is, not in its box');
  assert.ok(Math.abs(triangleArea(fill([[0.4, 0.4], [10.1, 0.7], [9.2, 7.9]], 3)) - area([[0.4, 0.4], [10.1, 0.7], [9.2, 7.9]])) < 2);
});

test('a part kept open is left out of the opening', () => {
  const open = (x) => x < 12 || x > 18;
  const covered = triangleArea(fill(polygon, 3, open));
  assert.ok(covered < 600 - 100 && covered > 600 - 150, `the strip of about 6 m by 20 m stays closed: ${covered}`);
  const {cells} = cover(polygon, 3, open);
  assert.ok(cells.every(([x]) => open(x + 1.5)));
});

test('the walls and floor are built from the same outline, with colours and no gap in the count', () => {
  const geometry = pitInterior(polygon, {ground: () => 0, depth: 2.8});
  const positions = geometry.getAttribute('position'), colors = geometry.getAttribute('color');
  assert.equal(positions.count, colors.count);
  assert.equal(positions.count % 3, 0);
  let low = Infinity, high = -Infinity;
  for (let i = 0; i < positions.count; i++) { low = Math.min(low, positions.getY(i)); high = Math.max(high, positions.getY(i)); }
  assert.ok(Math.abs(low - (0.65 - 2.8)) < 1e-6 && Math.abs(high - 0.65) < 1e-6, 'from the rim down to the floor');
  const walled = pitInterior(polygon, {ground: () => 0, depth: 2.8, keep: x => x < 12 || x > 18});
  assert.ok(walled.getAttribute('position').count > geometry.getAttribute('position').count - 200, 'walls stand along the closed strip');
});
