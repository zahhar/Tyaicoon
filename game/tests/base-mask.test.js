import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createDrawnMask} from '../src/base-layer.js';

// Emulate the WebGL2 row stride and element offset independently of the CPU mask.
function mockRenderer() {
  const props = {}, uploads = [], state = new Map();
  const gl = {
    RED: 1, RG: 2, UNPACK_ROW_LENGTH: 'rowLength', UNPACK_ALIGNMENT: 'alignment',
    pixelStorei(key, value) { state.set(key, value); },
    texSubImage2D(target, level, x, y, w, h, stride, type, data, offset) {
      uploads.push({x, y, w, h, stride});
      assert.equal(state.get('alignment'), 1);
      for (let row = 0; row < h; row++) {
        const start = offset + row * state.get('rowLength') * stride;
        props.__webglTexture.set(data.subarray(start, start + w * stride), ((y + row) * props.width + x) * stride);
      }
    },
  };
  return {
    props, uploads, state: {bindTexture(target, handle) { assert.equal(handle, props.__webglTexture); }},
    getContext: () => gl, properties: {get: () => props},
    rowLength: () => state.get('rowLength'),
    draw(texture) {
      props.__webglTexture = texture.image.data.slice();
      props.__version = texture.version;
      props.width = texture.image.width;
    },
  };
}

for (const stride of [1, 2]) test(`drawn mask matches full rebuilds through pans and overlap (${stride} channels)`, () => {
  const width = 11, height = 7, base = [-100, -60, 120, 80];
  const ground = new Map([
    ['a', [-120, -100, 19, 20]], ['b', [-40, -20, 40, 40]],
    ['c', [39, -21, 200, 39]], ['outside', [140, 80, 160, 100]],
  ]);
  const core = Uint8Array.from({length: width * height}, (_, i) => i % 3 ? 255 : 0);
  const coverage = stride === 2 ? core.map((v, i) => i % 2 ? 255 : 0) : null;
  const renderer = mockRenderer();
  const mask = createDrawnMask(renderer, ground, base, width, height, core, coverage);
  assert.equal(mask.texture.format, coverage ? THREE.RGFormat : THREE.RedFormat);
  assert.equal(mask.texture.generateMipmaps, false);
  assert.equal(mask.texture.minFilter, THREE.NearestFilter);
  assert.equal(mask.texture.flipY, false);
  mask.update(new Set(['a']));
  assert.equal(renderer.uploads.length, 0);
  renderer.draw(mask.texture);
  const version = mask.texture.version;

  function check(keys, changed) {
    assert.equal(mask.update(new Set(keys)), changed);
    assert.equal(mask.count, keys.length);
    const expected = new Uint8Array(width * height * stride);
    for (let i = 0; i < width * height; i++) {
      const x = base[0] + (i % width) * 20, z = base[1] + Math.floor(i / width) * 20;
      for (const key of keys) {
        const box = ground.get(key);
        if (!box || x < box[0] || z < box[1] || x + 20 > box[2] || z + 20 > box[3]) continue;
        expected[i * stride] = core[i];
        if (coverage) expected[i * stride + 1] = coverage[i];
      }
    }
    assert.deepEqual(mask.texture.image.data, expected);
    assert.deepEqual(renderer.props.__webglTexture, expected);
    assert.equal(mask.texture.version, version);
    assert.equal(renderer.rowLength(), 0);
  }
  check(['a', 'b'], true);
  assert.deepEqual(renderer.uploads, [{x: 3, y: 2, w: 4, h: 3, stride}]);
  check(['b', 'a'], false);
  check(['a', 'b', 'outside', 'unknown'], false);
  assert.equal(renderer.uploads.length, 1);
  check(['b'], true);
  check(['c', 'a'], true);
  check(['a', 'b', 'c'], true);
  check([], true);
});

test('a pending full upload or missing texture keeps the latest CPU mask', () => {
  const renderer = mockRenderer();
  const mask = createDrawnMask(renderer, new Map([['a', [0, 0, 20, 20]]]), [0, 0, 40, 20], 2, 1, Uint8Array.of(255, 255));
  renderer.draw(mask.texture);
  mask.texture.needsUpdate = true;
  mask.update(new Set(['a']));
  assert.deepEqual([...mask.texture.image.data], [255, 0]);
  renderer.draw(mask.texture);
  delete renderer.props.__webglTexture;
  mask.update(new Set());
  assert.deepEqual([...mask.texture.image.data], [0, 0]);
  assert.equal(renderer.uploads.length, 0);
  assert.ok(mask.texture.version > renderer.props.__version);
});
