import test from 'node:test';
import assert from 'node:assert/strict';
import {mosaicSampler, transferables} from '../src/geometry.js';
import {packTerrainMosaic} from '../src/terrain-transfer.js';

const grid = (column, elevations) => ({
  column, row: 0,
  terrain: {bbox: [column, 0, column + 1, 1], rows: 2, columns: 2, elevations},
});

test('a transferred parent samples the same heights at interiors and tile boundaries', () => {
  const windows = [grid(0, [NaN, 110.123456789, 121, 115]), grid(1, [110.123456789, 130, 115, 150])];
  const packed = packTerrainMosaic(windows);
  const transfers = transferables(packed);
  const received = structuredClone(packed, {transfer: [...transfers]});
  assert.equal(packed[0].terrain.elevations.byteLength, 0);
  assert.ok(received[0].terrain.elevations instanceof Float64Array);
  assert.ok(Array.isArray(windows[0].terrain.elevations));
  const sample = windows => mosaicSampler(windows, (x, z) => [x, 1 - z], 100, [0, 0], 1).elevation;
  const before = sample(windows), after = sample(received);
  for (const x of [0, 0.3, 0.99, 1, 1.1, 2]) {
    for (const z of [0, 0.4, 1]) assert.equal(after(x, z), before(x, z));
  }
});

test('missing samples, sparse grids and absent terrain survive the message unchanged', () => {
  for (const windows of [null, undefined, [], [{terrain: null}], [grid(0, [112, null, 0, 130])],
    [grid(0, [110, , 120, 130])], [grid(0, [undefined, 110, 0, 120])]]) {
    assert.deepEqual(structuredClone(packTerrainMosaic(windows)), windows);
  }
});

test('existing terrain views share one transfer even when the result uses the same buffer', () => {
  const heights = new Float64Array([1, 2, 3, 4, 5, 6, 7, 8]);
  const packed = packTerrainMosaic([grid(0, heights.subarray(0, 4)), grid(1, heights.subarray(4))]);
  const transfers = transferables(packed, transferables({heights}));
  assert.equal(transfers.size, 1);
  const received = structuredClone(packed, {transfer: [...transfers]});
  assert.deepEqual([...received[1].terrain.elevations], [5, 6, 7, 8]);
});
