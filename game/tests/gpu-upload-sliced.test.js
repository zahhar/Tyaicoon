import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {releaseAfterUpload, releasedAfterUpload, textureUploader, uploadMaterialArray, uploadSliced} from '../src/gpu-upload.js';

// The base ground map (4096 px RGBA, 64 MB) goes to the GPU in strips of a few MB over several slices before the first
// draw (base-layer.js). These tests run the real uploader against a recording fake of the GL calls.

function fakeRenderer() {
  const calls = [], store = new Map();
  const gl = {TEXTURE_2D: 3553, TEXTURE_2D_ARRAY: 35866, RGBA: 6408, RG: 33319, RED: 6403, UNSIGNED_BYTE: 5121, NONE: 0,
    UNPACK_FLIP_Y_WEBGL: 1, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 2, UNPACK_ALIGNMENT: 3, UNPACK_COLORSPACE_CONVERSION_WEBGL: 4,
    pixelStorei: (name, value) => calls.push(['pixelStorei', name, value]),
    texSubImage2D: (...args) => calls.push(['texSubImage2D', ...args]),
    texSubImage3D: (...args) => calls.push(['texSubImage3D', ...args]),
    generateMipmap: target => calls.push(['generateMipmap', target])};
  const renderer = {
    calls,
    getContext: () => gl,
    state: {bindTexture: (target, handle) => calls.push(['bindTexture', target, handle])},
    properties: {get: texture => { if (!store.has(texture)) store.set(texture, {}); return store.get(texture); }},
    initTexture(texture) {
      const properties = store.get(texture) ?? (store.set(texture, {}), store.get(texture));
      properties.__webglTexture ??= {handle: 'texture'};
      properties.__version = texture.version;
      calls.push(['initTexture', texture.source.dataReady]);
    },
  };
  return renderer;
}
const mapOf = (size, release = false) => {
  const data = new Uint8Array(size * size * 4).map((_, i) => i % 251);
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  if (release) releaseAfterUpload(texture);
  return {texture, data};
};

test('facade arrays upload consecutive layer ranges and notify the material after the final mipmap', () => {
  const renderer = fakeRenderer();
  const data = new Uint8Array(8 * 4 * 4 * 5);
  const texture = new THREE.DataArrayTexture(data, 8, 4, 5);
  texture.generateMipmaps = true;
  texture.needsUpdate = true;
  texture.onUpdate = t => { if (t.source.dataReady) renderer.calls.push(['ready']); };
  const step = textureUploader(renderer, texture, 256);
  assert.equal(step(), false);
  assert.equal(step(), false);
  assert.equal(renderer.calls.some(([op]) => op === 'ready' || op === 'generateMipmap'), false);
  assert.equal(step(), true);
  assert.equal(step(), true);
  const ranges = renderer.calls.filter(([op]) => op === 'texSubImage3D');
  assert.deepEqual(ranges.map(call => [call[5], call[8], call[12]]), [[0, 2, 0], [2, 2, 256], [4, 1, 512]]);
  for (const call of ranges) assert.equal(call[11], data);
  assert.deepEqual(renderer.calls.slice(-2), [['generateMipmap', 35866], ['ready']]);
});

test('a growing material array requests one foreground slot per batch, including the first', async () => {
  const renderer = fakeRenderer();
  const texture = new THREE.DataArrayTexture(new Uint8Array(1024 * 512 * 4 * 3), 1024, 512, 3);
  texture.needsUpdate = true;
  const slots = [];
  await uploadMaterialArray(renderer, texture, async (last, live, rank) => {
    slots.push([last, live(), rank(), renderer.calls.filter(([op]) => op === 'texSubImage3D').length]);
    return 17 * slots.length;
  });
  assert.deepEqual(slots, [[null, true, -1, 0], [17, true, -1, 1]]);
});

test('non-RGBA array uploads keep Three layer updates and stop when disposed', () => {
  const renderer = fakeRenderer();
  const texture = new THREE.DataArrayTexture(new Uint8Array(48), 4, 4, 3);
  texture.format = THREE.RedFormat;
  texture.needsUpdate = true;
  const step = textureUploader(renderer, texture, 16);
  assert.equal(step(), false);
  assert.deepEqual([...texture.layerUpdates], [0]);
  renderer.properties.get(texture).__webglTexture = null;
  assert.equal(step(), true);
  assert.ok(!renderer.calls.some(([op]) => op === 'texSubImage3D'));
});

test('strips cover every row once, in order, with the mipmaps made once after the last strip', () => {
  const renderer = fakeRenderer(), {texture, data} = mapOf(1024);   // 4 MB, strips of 1 MB: 256 rows each
  const step = textureUploader(renderer, texture, 1 << 20);
  let steps = 0;
  while (!step()) steps++;
  const strips = renderer.calls.filter(call => call[0] === 'texSubImage2D');
  assert.equal(strips.length, 4);
  let row = 0;
  for (const [, , level, x, y, width, height, , , pixels, offset] of strips) {
    assert.deepEqual([level, x, width], [0, 0, 1024]);
    assert.equal(y, row);
    assert.equal(offset, row * 1024 * 4);
    assert.equal(pixels, data, 'the strip reads the one pixel array, at an offset');
    row += height;
  }
  assert.equal(row, 1024);
  assert.equal(renderer.calls.filter(call => call[0] === 'generateMipmap').length, 1);
  assert.equal(renderer.calls.at(-1)[0], 'generateMipmap', 'the mipmaps follow the last strip');
  // Storage is allocated with the data marked not ready (three skips the pixels), then it is ready again.
  assert.deepEqual(renderer.calls.find(call => call[0] === 'initTexture'), ['initTexture', false]);
  assert.equal(texture.source.dataReady, true);
  assert.equal(step(), true, 'finished stays finished');
  assert.equal(steps, 3);
});

test('the pixel-store state of every strip matches three for an RGBA ground map', () => {
  const renderer = fakeRenderer(), {texture} = mapOf(512);
  texture.flipY = false;
  const step = textureUploader(renderer, texture, 256 * 1024);
  step();
  const stores = Object.fromEntries(renderer.calls.filter(call => call[0] === 'pixelStorei').map(([, name, value]) => [name, value]));
  assert.deepEqual(stores, {1: false, 2: false, 3: texture.unpackAlignment, 4: 0});
});

test('a strip height that does not divide the texture ends on the last row', () => {
  const renderer = fakeRenderer(), {texture} = mapOf(1000);   // 4 MB, strips of 3 MB: 786 rows then 214
  const step = textureUploader(renderer, texture, 3 << 20);
  while (!step());
  const heights = renderer.calls.filter(call => call[0] === 'texSubImage2D').map(call => [call[4], call[6]]);
  assert.deepEqual(heights, [[0, 786], [786, 214]]);
});

test('a map that is released after the upload keeps its pixels until the last strip', () => {
  const renderer = fakeRenderer(), {texture} = mapOf(1024, true);
  assert.ok(releasedAfterUpload(texture));
  const step = textureUploader(renderer, texture, 1 << 20);
  for (let i = 0; i < 3; i++) { step(); assert.ok(texture.image.data, 'strip ' + i); }
  assert.equal(step(), true);
  assert.equal(texture.image.data, null);
});

test('uploadSliced pauses between slices of the budget and finishes the upload', async () => {
  const renderer = fakeRenderer(), {texture} = mapOf(1024);
  const step = textureUploader(renderer, texture, 256 * 1024);   // 16 strips
  let now = 0, pauses = 0, strips = 0;
  const counted = () => { strips++; now += 2; return step(); };   // each strip takes 2 ms on the fake clock
  await uploadSliced(counted, async () => { pauses++; }, {sliceMs: 6, clock: () => now});
  assert.equal(strips, 16);
  assert.equal(pauses, 5, 'a pause after every third strip (6 ms), none after the last');
  assert.equal(renderer.calls.filter(call => call[0] === 'texSubImage2D').length, 16);
});

test('uploadSliced can wait one pause before the first strip and runs an empty upload at once', async () => {
  const order = [];
  await uploadSliced(() => { order.push('step'); return true; }, async () => { order.push('pause'); }, {pauseFirst: true});
  assert.deepEqual(order, ['pause', 'step']);
  order.length = 0;
  await uploadSliced(() => { order.push('step'); return true; }, async () => { order.push('pause'); });
  assert.deepEqual(order, ['step']);
});
