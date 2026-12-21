import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {
  atlasLayout,
  atlasUV,
  bakeImpostorAtlas,
  bakeImpostorAtlasAsync,
  coverageMips,
  crownBounds,
  dilateAtlas,
  dilateChannels,
  frameBasis,
  frameCoordinate,
  frameDirection,
  lodFade,
  midCrownSources,
  octDecode,
  octEncode,
  pixelScale,
  pixelsPerMetre,
  switchDistance,
} from '../src/tree-impostors.js';

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test('switch distance follows the section 4 pixels-per-metre formula', () => {
  // 42 degrees on a 1400 px canvas: about 1823 / d.
  close(pixelsPerMetre(1, 1400, 42), 1823.6, 0.1);
  // A 6.6 m crown (10 m lime) reaches 24 px at d = 6.6 * 1823.6 / 24.
  const d = switchDistance(6.6, 1400, 42, 24);
  close(d, (6.6 * 1823.6) / 24, 0.1);
  close(6.6 * pixelsPerMetre(d, 1400, 42), 24, 1e-9);
  // Live viewport: half the height halves the distance; a wider fov shortens it.
  close(switchDistance(6.6, 700, 42, 24), d / 2, 1e-9);
  assert.ok(switchDistance(6.6, 1400, 60, 24) < d);
  close(pixelScale(1400, 42) / 100, pixelsPerMetre(100, 1400, 42), 1e-9);
});

test('lod fade is complementary around the threshold band', () => {
  const pxScale = pixelScale(840, 42);
  const d = switchDistance(5, 840, 42, 24);
  const at = (distance) => lodFade(5, distance, {pxScale, threshold: 24, band: 8});
  close(at(d).fade, 0.5, 1e-9);
  assert.deepEqual([at(d).mid, at(d).impostor], [true, true]);
  // 28 px and above: mid only; 20 px and below: impostor only.
  const near = at(switchDistance(5, 840, 42, 28.5)),
    far = at(switchDistance(5, 840, 42, 19.5));
  assert.deepEqual([near.fade, near.mid, near.impostor], [1, true, false]);
  assert.deepEqual([far.fade, far.mid, far.impostor], [0, false, true]);
});

test('hemi-octahedral encode and decode round trip', () => {
  const v = new THREE.Vector3();
  for (let k = 0; k < 2000; k++) {
    const theta = Math.random() * Math.PI * 2,
      y = Math.random();
    const r = Math.sqrt(1 - y * y);
    const d = new THREE.Vector3(r * Math.cos(theta), y, r * Math.sin(theta));
    const [u, w] = octEncode(d);
    assert.ok(Math.abs(u) <= 1 + 1e-12 && Math.abs(w) <= 1 + 1e-12);
    octDecode(u, w, v);
    assert.ok(v.distanceTo(d) < 1e-9, `${d.toArray()} -> ${v.toArray()}`);
  }
  for (let i = 0; i <= 10; i++)
    for (let j = 0; j <= 10; j++) {
      const [u, w] = [i / 5 - 1, j / 5 - 1];
      const [u2, w2] = octEncode(octDecode(u, w));
      close(u2, u, 1e-9);
      close(w2, w, 1e-9);
    }
  // Lower hemisphere clamps to the horizon.
  const below = octDecode(...octEncode(new THREE.Vector3(1, -0.5, 0)));
  assert.ok(below.distanceTo(new THREE.Vector3(1, 0, 0)) < 1e-9);
});

test('grid frames cover the horizon, skip the zenith for even view counts and have orthonormal bases', () => {
  const views = 8;
  const seen = new Set();
  for (let j = 0; j < views; j++)
    for (let i = 0; i < views; i++) {
      const d = frameDirection(i, j, views);
      close(d.length(), 1, 1e-12);
      assert.ok(d.y >= 0);
      const [gi, gj] = frameCoordinate(d, views);
      close(gi, i, 1e-9);
      close(gj, j, 1e-9);
      const {right, up} = frameBasis(d);
      close(right.dot(up), 0, 1e-9);
      close(right.dot(d), 0, 1e-9);
      close(up.dot(d), 0, 1e-9);
      // Right-handed like a three.js camera: right x up = direction (camera looks along -direction).
      assert.ok(new THREE.Vector3().crossVectors(right, up).distanceTo(d) < 1e-9);
      if (i === 0 || j === 0 || i === views - 1 || j === views - 1) close(d.y, 0, 1e-12);
      seen.add(d.toArray().map((x) => x.toFixed(6)).join());
      assert.ok(d.y < 0.99);
    }
  assert.equal(seen.size, views * views);
  // The caster's two vertical planes use exact horizon frames.
  assert.deepEqual(frameCoordinate(new THREE.Vector3(0, 0, 1), views), [7, 0]);
  assert.deepEqual(frameCoordinate(new THREE.Vector3(1, 0, 0), views), [7, 7]);
  // Even the degenerate zenith gets a usable basis.
  const top = frameBasis(new THREE.Vector3(0, 1, 0));
  close(top.right.lengthSq(), 1, 1e-12);
  close(top.up.lengthSq(), 1, 1e-12);
});

test('atlas layout packs one power-of-two tile per form without overlap', () => {
  const names = ['lime', 'broadleaf', 'birch', 'columnar', 'conifer', 'dead'];
  const layout = atlasLayout(names, {views: 8, cell: 64});
  assert.equal(layout.tile, 512);
  assert.deepEqual([layout.width, layout.height], [2048, 1024]);
  const rects = names.map((n) => layout.forms[n]);
  for (const r of rects) {
    assert.ok(r.x + r.size <= layout.width && r.y + r.size <= layout.height);
    close(r.frame[0] * layout.width, 64);
    close(r.frame[1] * layout.height, 64);
  }
  for (let a = 0; a < rects.length; a++)
    for (let b = a + 1; b < rects.length; b++)
      assert.ok(
        rects[a].x + 512 <= rects[b].x || rects[b].x + 512 <= rects[a].x || rects[a].y + 512 <= rects[b].y || rects[b].y + 512 <= rects[a].y,
      );
  // Frame (i, j) of the second form, local (s, t) -> texel space.
  const [u, v] = atlasUV(layout, 'broadleaf', 3, 5, 0.5, 0.25);
  close(u * layout.width, 512 + 3 * 64 + 32);
  close(v * layout.height, 5 * 64 + 16);
  assert.deepEqual([atlasLayout(['one']).width, atlasLayout(['one']).height], [512, 512]);
  assert.deepEqual([atlasLayout(['a', 'b']).width, atlasLayout(['a', 'b']).height], [1024, 512]);
});

test('packed views keep each form and direction in matching colour and normal cells', async () => {
  const sources = await midCrownSources(['lime', 'birch', 'conifer']);
  const options = {views: 2, cell: 2, keepPixels: true, worker: false, frame: async () => {}, dilate: 0};
  for (const bake of [bakeImpostorAtlas, bakeImpostorAtlasAsync]) {
    const original = {}, clear = new THREE.Color(0x123456), tiles = new Map();
    let target = original, alpha = 0.5, clears = 0, renders = 0, pending = 0, peak = 0;
    const renderer = {
      autoClear: true, shadowMap: {enabled: true}, async compileAsync() {},
      getRenderTarget: () => target,
      setRenderTarget(next) { target = next; },
      getClearColor: out => out.copy(clear),
      getClearAlpha: () => alpha,
      setClearColor(color, opacity) { clear.set(color); alpha = opacity; },
      clear(color, depth) {
        assert.deepEqual([color, depth, clear.getHex(), alpha], [true, true, 0, 0]);
        tiles.set(target, new Uint8Array(target.width * target.height * 4));
        clears++;
      },
      render(scene, grid) {
        assert.equal(pending, 0, 'wait for both reads before reusing a target');
        assert.deepEqual([target.width, target.height, grid.cameras.length], [4, 4, 4]);
        const {material, geometry} = scene.children[0];
        const {center} = crownBounds(geometry);
        const form = 1 + Math.floor(renders++ / 2);
        for (const camera of grid.cameras) {
          const [x, y, w, h] = camera.viewport.toArray();
          assert.deepEqual([w, h], [2, 2]);
          const direction = frameDirection(x / w, y / h, options.views);
          close(new THREE.Vector3().setFromMatrixColumn(camera.matrixWorld, 2).distanceTo(direction), 0);
          close(center.clone().project(camera).setZ(0).length(), 0);
          material.onBeforeRender(this, scene, camera);
          if (material.isShaderMaterial) close(material.uniforms.impDirection.value.distanceTo(direction), 0);
          // Mark one texel per viewport so a swapped read buffer or a flipped row is visible.
          tiles.get(target).set([form, x, y, material.isShaderMaterial ? 128 : 255], 4 * (y * target.width + x));
        }
      },
      readRenderTargetPixels(source, x, y, w, h, out) {
        assert.equal(target, original);
        assert.deepEqual([clear.getHex(), alpha, this.autoClear, this.shadowMap.enabled], [0x123456, 0.5, true, true]);
        assert.deepEqual([x, y, w, h], [0, 0, 4, 4]);
        out.set(tiles.get(source));
      },
      async readRenderTargetPixelsAsync(...args) {
        peak = Math.max(peak, ++pending);
        await Promise.resolve();
        this.readRenderTargetPixels(...args);
        pending--;
      },
    };
    const {layout, pixels} = await bake(renderer, sources, options);
    assert.equal(renders, 2 * sources.length);
    assert.equal(clears, renders);
    assert.equal(tiles.size, 2);
    assert.equal(peak, bake === bakeImpostorAtlasAsync ? 2 : 0);
    for (const {index, x, y} of Object.values(layout.forms)) {
      for (const dx of [0, 2]) for (const dy of [0, 2]) {
        const at = 4 * ((y + dy) * layout.width + x + dx);
        assert.deepEqual([...pixels.albedo.slice(at, at + 4)], [index + 1, dx, dy, 255]);
        assert.deepEqual([...pixels.normal.slice(at, at + 4)], [index + 1, dx, dy, 128]);
      }
    }
  }
});

test('dilation reaches diagonal neighbours one step per pass without wrapping rows', () => {
  const data = new Uint8Array(5 * 5 * 4);
  data.set([80, 60, 40, 255], 0);
  data.set([40, 20, 10, 255], 4 * 4);
  const pixel = (x, y) => [...data.slice(4 * (5 * y + x), 4 * (5 * y + x + 1))];
  dilateChannels(data, 5, 5, 1, 4);
  assert.deepEqual(pixel(1, 1), [80, 60, 40, 255]);
  assert.deepEqual(pixel(3, 1), [40, 20, 10, 255]);
  assert.deepEqual(pixel(2, 2), [0, 0, 0, 0]);
  assert.deepEqual(pixel(0, 1), [80, 60, 40, 255]);
  dilateChannels(data, 5, 5, 1, 4);
  assert.deepEqual(pixel(2, 2), [60, 40, 25, 255]);
});

test('dilation fills empty texels from covered neighbours and keeps coverage', () => {
  const w = 4,
    h = 1;
  const color = new Uint8Array([200, 100, 50, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const normal = new Uint8Array([10, 20, 30, 40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  dilateAtlas(color, normal, w, h, 2);
  assert.deepEqual([...color.slice(4, 8)], [200, 100, 50, 0]);
  assert.deepEqual([...color.slice(8, 12)], [200, 100, 50, 0]);
  assert.deepEqual([...color.slice(12, 16)], [0, 0, 0, 0]);
  assert.deepEqual([...normal.slice(4, 8)], [10, 20, 30, 40]);
});

test('mid crown sources are the real vegetation.js overview meshes in unit space', async () => {
  const sources = await midCrownSources();
  assert.deepEqual(
    sources.map((s) => s.name),
    ['lime', 'broadleaf', 'birch', 'columnar', 'conifer', 'dead'],
  );
  for (const s of sources) {
    const b = crownBounds(s.geometry);
    assert.ok(b.top <= 1.0001 && b.bottom >= 0 && b.span > 0.1, s.name);
    assert.ok(b.radius > 0.5 && b.radius < 0.9, `${s.name} radius ${b.radius}`);
    if (s.name !== 'dead') {
      assert.ok(s.material.map && s.material.alphaTest > 0, s.name);
      assert.ok(s.geometry.index.count / 3 < 200, `${s.name} has ${s.geometry.index.count / 3} triangles`);
    }
  }
  const lime = crownBounds(sources[0].geometry);
  close(lime.bottom, 0.34, 1e-6);
  close(lime.span, 0.66, 1e-6);
});

test('coverage-preserving mips keep the share of texels that pass the alpha test per frame cell', () => {
  // Two 8x8 cells: a sparse speckle (25% covered) and an empty one.
  const w = 16, h = 8, data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < 8; x++) if (x % 2 === 0 && y % 2 === 0) data[(y * w + x) * 4 + 3] = 255;
  const levels = coverageMips(data, w, h, 8, 0.3);
  assert.deepEqual(levels.map((l) => [l.width, l.height]), [[16, 8], [8, 4], [4, 2], [2, 1], [1, 1]]);
  const share = (l, cell) => {
    let n = 0, pass = 0;
    for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++, n++) if (l.data[(y * l.width + x) * 4 + 3] >= 0.3 * 255) pass++;
    return pass / n;
  };
  // Box-filtered alpha would be 64/255 everywhere (0% passing); the rescale keeps 25% passing or more.
  assert.ok(share(levels[1], 4) >= 0.25);
  assert.ok(share(levels[2], 2) >= 0.25);
  // The empty cell stays empty.
  for (let y = 0; y < 4; y++) for (let x = 4; x < 8; x++) assert.equal(levels[1].data[(y * 8 + x) * 4 + 3], 0);
});

test('tree quality options: impostors by default at 70 m, two levels only when asked', async () => {
  const {treeOptions} = await import('../src/vegetation.js');
  assert.deepEqual(treeOptions(new URLSearchParams('')), {mode: 'impostor', detailDistance: 70});
  assert.deepEqual(treeOptions(new URLSearchParams('trees=two&treeDetail=120')), {mode: 'two', detailDistance: 120});
  assert.deepEqual(treeOptions(new URLSearchParams('trees=other&treeDetail=-5')), {mode: 'impostor', detailDistance: 70});
});

test('near fade crosses from near to mid over the band around the detail distance', async () => {
  const {nearFade} = await import('../src/tree-impostors.js');
  assert.equal(nearFade(60, 70, 10), 1);
  assert.equal(nearFade(70, 70, 10), 0.5);
  assert.equal(nearFade(80, 70, 10), 0);
  // Band 0: the old hard switch at the detail distance.
  assert.equal(nearFade(70, 70, 0), 1);
  assert.equal(nearFade(70.1, 70, 0), 0);
});

test('dithered and impostor materials clone without serialising textures, and clones share their uniforms', async () => {
  const {addDitherFade, createFadeUniforms, createImpostorMaterial, impostorUniforms} = await import('../src/tree-impostors.js');
  const {fadePartner} = await import('../src/hlod-fade.js');
  const texture = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  const atlas = {layout: {views: 8, width: 8, height: 8}, albedo: texture, normal: texture,
    forms: {lime: {center: new THREE.Vector3(), radius: 1, prescale: new THREE.Vector3(1, 1, 1), offset: [0, 0], frame: [1, 1], unit: {center: new THREE.Vector3(), span: 1}}}};
  const shared = createFadeUniforms();
  const impostor = createImpostorMaterial(atlas, 'lime', {fade: {shared}});
  const mid = new THREE.MeshStandardMaterial({map: texture});
  addDitherFade(mid, {role: 'mid', shared});
  const warnings = [];
  const warn = console.warn;
  console.warn = (...args) => warnings.push(args.join(' '));
  try {
    for (const material of [impostor, mid]) {
      const twin = fadePartner(material); // the HLOD fade twin, made with Material.clone
      assert.notEqual(twin, material);
      const shader = {uniforms: {}, vertexShader: 'void main() {\n#include <beginnormal_vertex>\n#include <begin_vertex>\n#include <project_vertex>\n}',
        fragmentShader: 'void main() {\n#include <map_fragment>\n#include <normal_fragment_maps>\n#include <alphatest_fragment>\n}'};
      twin.onBeforeCompile(shader, null);
      assert.equal(shader.uniforms.lodPxScale, shared.lodPxScale);
      assert.equal(shader.uniforms.lodFade, impostorUniforms(material).lodFade);
      if (material === impostor) assert.equal(shader.uniforms.impAlbedo, impostorUniforms(material).impAlbedo);
    }
  } finally {
    console.warn = warn;
  }
  assert.deepEqual(warnings.filter((w) => /serialize/i.test(w)), []);
});
