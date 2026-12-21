import test from 'node:test';
import assert from 'node:assert/strict';
import {makeParent, packTreeStubs} from '../src/tile-build.js';

// Read the same feature table that makeTile uses to resolve worker references.
function features(vegetation) {
  const slim = {ids: {vegetation}};
  return makeParent({}, slim, {}, {}, {}, (_, tile) => ({tile})).tile.vegetation;
}

test('a transferred forest preserves tree IDs and source leaves in picking order', () => {
  const rows = [
    ['osm-node-12147462537-tree-0', 'tree', '-3,4'],
    ['🌳-Ąžuolas', 'tree', '0,5'],
    ['', 'tree', undefined],
    ['tree-4', 'tree', '-3,4'],
  ];
  const transfers = new Set();
  const packed = packTreeStubs(rows, transfers);
  assert.equal(packed.leaves.length, 3);
  const received = structuredClone(packed, {transfer: [...transfers]});
  assert.equal(packed.index.byteLength, 0);
  assert.deepEqual(features(received), features(rows));
});

test('legacy, mixed and annotated vegetation retain the full picking records', () => {
  const tree = ['tree-1', 'tree', '1,0'];
  for (const rows of [null, [], [tree, [42, 'tree', '2,0']], [tree, ['a', 'shrub', '2,0']],
    [tree, ['lit', 'tree', '2,0', {profile: 'park'}]]]) {
    const transfers = new Set();
    assert.equal(packTreeStubs(rows, transfers), rows);
    assert.equal(transfers.size, 0);
  }
});
