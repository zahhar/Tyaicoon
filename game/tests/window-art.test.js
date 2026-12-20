import assert from 'node:assert/strict';
import test from 'node:test';
import {FONT, nearestWall, wallPanels, wordCells, wordWidth} from '../src/window-art.js';

test('every letter is three columns by five rows, and the word has one empty column between letters', () => {
  for (const [letter, rows] of Object.entries(FONT)) { assert.equal(rows.length, 5, letter); assert.ok(rows.every(r => r.length === 3), letter); }
  assert.equal(wordWidth('SH'), 7);
  const cells = wordCells('SH');
  assert.ok(cells.every(([c, r]) => c >= 0 && c < 7 && r >= 0 && r < 5));
  assert.ok(!cells.some(([c]) => c === 3), 'the gap between S and H stays dark');
  assert.equal(cells.length, [...FONT.S.join(''), ...FONT.H.join('')].filter(c => c === 'X').length);
});

test('the wall nearest to a point is picked among the long ones', () => {
  const ring = [[0, 0], [40, 0], [40, 12], [0, 12]];
  const wall = nearestWall(ring, 20, -2);
  assert.deepEqual([wall.a, wall.b], [[0, 0], [40, 0]]);
  assert.equal(nearestWall(ring, 41, 6, 14).length, 40, 'the 12 m end wall is too short');
  assert.equal(nearestWall([[0, 0], [5, 0], [5, 5], [0, 5]], 2, 2, 14), null);
});

test('the panels of a wall spell the word for someone standing outside, whichever way the ring runs', () => {
  const wall = {a: [0, 0], b: [42, 0], length: 42};
  const read = (outward, ring = wall) => {
    const panels = wallPanels(ring, outward, {storeys: 5, storeyHeight: 2.5, word: 'SH'});
    const grid = [];
    for (const p of panels) { (grid[Math.round((p.y - 2.0) / 2.5)] ??= []).push(p); }
    return grid.map(row => row.sort((a, b) => a.x - b.x).map(p => p.lit ? 'X' : '.').join('')).reverse();   // top storey first, west to east
  };
  // the wall runs west to east along z = 0; standing to the south (outward z > 0, looking north) the viewer's right is east
  const south = read([0, 1]);
  assert.equal(south.length, 5);
  assert.ok(south.every(row => row.length === 13));
  const letters = south.map(row => row.slice(3, 10));
  assert.deepEqual(letters, ['XXX.X.X', 'X...X.X', 'XXX.XXX', '..X.X.X', 'XXX.X.X'], 'S then H, left to right');
  assert.ok(south.every(row => row.slice(0, 3) === '...' && row.slice(10) === '...'), 'the other windows stay dark');
  // from the north the same wall is seen the other way round: east to west is left to right there
  const north = read([0, -1]).map(row => row.slice(3, 10));
  assert.deepEqual(north, letters.map(row => [...row].reverse().join('')));
  // the same wall given the other way round (the ring runs east to west) spells the same word for the same viewer
  assert.deepEqual(read([0, 1], {a: [42, 0], b: [0, 0], length: 42}).map(row => row.slice(3, 10)), letters);
});
