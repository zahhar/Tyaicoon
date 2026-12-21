// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {degreesOn, followSeasons} from '../src/season.js';
import {isBare, paintCrown, treeRank} from '../src/foliage.js';
import {computeVegetation, makeVegetation, packVegetation, partTrees, streamedVegetation, vegetationResources} from '../src/vegetation.js';
import {atlasLayout, createFadeUniforms, crownBounds, lastBranchDistance, lodFade, pixelScale} from '../src/tree-impostors.js';

const trees = Array.from({length: 100}, (_, i) => ({
  id: 'tree-' + i, geometry: {type: 'Point', coordinates: [i % 10, Math.floor(i / 10)]},
  properties: {kind: 'tree', form: i === 99 ? 'conifer' : i % 2 ? 'lime' : 'birch', height_m: 6},
}));

test('tree order survives tile offsets, reordering and repeat visits', () => {
  function bare(day, features = trees, origin = 0) {
    const stage = degreesOn('2026-' + day);
    return features.filter(({id, geometry, properties}) => {
      const [x, z] = geometry.coordinates;
      return isBare(properties.form, treeRank(id, x - origin, z - origin), stage);
    }).map(t => t.id).sort();
  }
  const first = bare('10-28'), later = bare('11-09'), spring = bare('04-13');
  assert.ok(first.length > 0 && first.length < later.length && later.length < 99);
  assert.deepEqual(first, bare('10-28', trees.toReversed(), 250));
  assert.ok(first.every(id => later.includes(id)));
  assert.equal(bare('12-01').length, 99);
  assert.equal(bare('03-15').length, 99);
  assert.ok(spring.length > 0 && spring.length < 99);
  assert.ok(bare('04-22').every(id => spring.includes(id)));
  assert.equal(bare('05-01').length, 0);
});

test('early autumn mixes green and pale trees, blossom is staggered and restricted to short trees', () => {
  const green = [.13, .22, .1];
  function paint(day, rank, height = 6, form = 'lime') {
    const rgb = [...green];
    paintCrown(rgb, 0, form, rank, height, degreesOn('2026-' + day));
    return rgb;
  }
  assert.deepEqual(paint('09-22', .8), green);
  assert.ok(paint('09-22', .1)[0] > green[0] && paint('09-22', .1)[0] < paint('10-14', .1)[0]);
  assert.deepEqual(paint('10-14', .1, 6, 'conifer'), green);
  assert.deepEqual(paint('01-20', .1, 6, 'conifer'), green);
  const blooming = day => trees.filter(({id}) => paint(day, treeRank(id))[2] > .4);
  const first = blooming('04-26'), peak = blooming('05-05');
  assert.ok(first.length > 0 && first.length < peak.length && peak.length < trees.length);
  assert.ok(first.every(t => peak.includes(t)));
  assert.ok(peak.every(t => paint('05-05', treeRank(t.id), 10)[2] < .4));
  assert.equal(blooming('05-18').length, 0);
  assert.deepEqual(paint('06-01', .1), green);
});

// Synthetic atlas, as in vegetation.test.js. No browser, texture bake or GPU needed.
function withImpostors(resources) {
  const names = ['lime', 'birch', 'conifer', 'dead'];
  const atlas = {layout: atlasLayout(names), albedo: new THREE.Texture(), forms: {}};
  const perForm = new Map();
  for (const form of names) {
    const model = resources.recipe(form), bounds = crownBounds(model.far ?? model.branches);
    atlas.forms[form] = {...bounds, unit: bounds, prescale: new THREE.Vector3(1, 1, 1)};
    perForm.set(form, {live: Boolean(model.far), bounds, mid: model.material ?? resources.wood,
      nearSprays: model.material, nearBranches: resources.wood, impostor: resources.wood});
  }
  resources.configureTrees({mode: 'impostor', impostors: {ready: true, atlas, perForm, fade: createFadeUniforms(),
    rampStart: -1000, renderer: {getDrawingBufferSize: size => size.set(1440, 960)}}});
}

test('bare branch distance keeps the first visible Bayer sample even during the atlas ramp', () => {
  for (const threshold of [0, 3, 10, 24, 50]) {
    for (const band of [0, 2, 8, 24]) {
      const options = {threshold, band, pxScale: 900};
      const limit = lastBranchDistance(options.pxScale, threshold, band);
      if (!Number.isFinite(limit)) continue;
      const {fade} = lodFade(8, 8 * limit, options);
      assert.ok(fade < 0.5 / 16);
    }
  }
  assert.equal(lastBranchDistance(900, 0, 8), Infinity);
});

test('fully faded branches leave only the main pass and return within the cached LOD interval', () => {
  const resources = vegetationResources();
  withImpostors(resources);
  const source = Array.from({length: 240}, (_, i) => ({
    id: 'bare-' + i, geometry: {type: 'Point', coordinates: [i % 20 - 10, 0]},
    properties: {kind: 'tree', form: 'dead', height_m: 6},
  }));
  const bounds = crownBounds(resources.recipe('dead').branches);
  const distance = pixelScale(960, 42) * 6 * bounds.span / 20.25;
  for (const cascaded of [true, false]) {
    const model = makeVegetation(computeVegetation(source, p => p, () => 0), resources);
    const scene = new THREE.Scene(), sun = new THREE.Group();
    sun.name = 'sun-cascades';
    const hooks = sun.userData.beforeCascade = new Set();
    if (cascaded) scene.add(sun);
    scene.add(model.vegetation);
    model.vegetation.position.set(3125, 0, -800);
    const view = new THREE.PerspectiveCamera(42, 1, 1, 4000);
    const main = model.vegetation.getObjectByName('dead overview');
    const draw = delta => {
      view.position.set(3125, 6 * bounds.center.y, distance + delta - 800);
      view.updateMatrixWorld();
      model.updateVegetation(view);
      scene.onBeforeRender(null, scene, view);
      for (const hook of hooks) hook(0, view);
      assert.equal(partTrees(main).length, main.count);
      assert.equal(model.vegetation.getObjectByName('dead impostors').count, source.length);
      if (cascaded) assert.equal(model.vegetation.getObjectByName('dead overview shadow 0').count, source.length);
    };
    for (const delta of [3, -3, 3, -3]) {
      draw(delta);
      assert.equal(main.count, cascaded && delta > 0 ? 0 : source.length);
      for (let i = 0; i < main.count; i++) assert.equal(main.userData.featureAt({instanceId: i}).id, source[i].id);
      if (!main.count) {
        // A pick of the empty mesh caches an empty bounding sphere.
        new THREE.Raycaster().intersectObject(main);
      } else {
        main.updateWorldMatrix(true, false);
        const origin = new THREE.Vector3(3115, 2, -795);
        const ray = new THREE.Raycaster(origin, new THREE.Vector3(0, 0, -1));
        const [hit] = ray.intersectObject(main);
        assert.ok(hit, 'the branch mesh must remain pickable after the fade reverses');
        assert.equal(main.userData.featureAt(hit), source[hit.instanceId]);
      }
    }
    // A render-target resize can change the fade without moving the camera.
    resources.trees.impostors.renderer.getDrawingBufferSize = size => size.set(1440, 900);
    draw(-3);
    assert.equal(main.count, cascaded ? 0 : source.length);
    resources.trees.impostors.renderer.getDrawingBufferSize = size => size.set(1440, 960);
    model.vegetation.scale.y = 1.1;
    draw(3);
    assert.equal(main.count, source.length, 'nonuniform scaling requires the original shader test');
    model.detach();
  }
});

test('winter turns upload the final transforms and colours after swaps and buffer growth', () => {
  const resources = vegetationResources();
  withImpostors(resources);
  const source = Array.from({length: 511}, (_, i) => ({
    id: 'tree-' + i, geometry: {type: 'Point', coordinates: [i * 193 % 390 - 195, i * 271 % 330 - 165]},
    properties: {kind: 'tree', form: 'dead', height_m: 5 + i % 7},
  }));
  const cells = computeVegetation(source, p => p, () => 0);
  const model = makeVegetation(cells, resources);
  const scene = new THREE.Scene(), sun = new THREE.Group();
  sun.name = 'sun-cascades';
  const hooks = sun.userData.beforeCascade = new Set();
  scene.add(sun, model.vegetation);
  const view = new THREE.PerspectiveCamera(42, 1, 1, 4000);
  const shadow = new THREE.OrthographicCamera(-90, 90, 100, -100, 1, 2000);
  const gpu = new Map();
  function replay(attr) {
    let copy = gpu.get(attr);
    if (!copy || (copy.version !== attr.version && !attr.updateRanges.length)) {
      copy = {array: attr.array.slice()};
      gpu.set(attr, copy);
    } else if (copy.version !== attr.version) {
      let end = 0;
      for (const range of attr.updateRanges) {
        assert.ok(range.start >= end);
        end = range.start + range.count;
        assert.ok(end <= attr.array.length);
        copy.array.set(attr.array.subarray(range.start, end), range.start);
      }
    }
    copy.version = attr.version;
    attr.clearUpdateRanges();
    return copy.array;
  }
  for (const angle of [0, 0.1, 1, 1.3, 3.2, 4, 4.1, 0]) {
    view.position.set(260 * Math.sin(angle), 100, 260 * Math.cos(angle));
    view.lookAt(0, 0, 0);
    view.updateMatrixWorld();
    shadow.position.set(155 * Math.cos(angle), 500, 140 * Math.sin(angle));
    shadow.lookAt(0, 0, 0);
    shadow.updateMatrixWorld();
    model.updateVegetation(view);
    scene.onBeforeRender(null, scene, view);
    for (const hook of hooks) hook(0, shadow);
    for (const name of ['dead overview', 'dead overview shadow 0', 'dead impostors']) {
      const mesh = model.vegetation.getObjectByName(name);
      const transforms = replay(mesh.instanceMatrix), colours = replay(mesh.instanceColor);
      for (let instanceId = 0; instanceId < mesh.count; instanceId++) {
        const {id} = mesh.userData.featureAt({instanceId});
        const entry = cells[0].entries[Number(id.slice(5))];
        assert.deepEqual(transforms.slice(16 * instanceId, 16 * instanceId + 16), Float32Array.from(entry.matrix.elements));
        assert.deepEqual(colours.slice(3 * instanceId, 3 * instanceId + 3), Float32Array.from(entry.bark.toArray()));
      }
    }
  }
});

test('loaded and newly streamed trees agree as days pass, including after releasing packed worker cells', () => {
  const show = followSeasons(new URLSearchParams());
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 4000);
  for (const impostors of [false, true]) {
    const resources = vegetationResources();
    if (impostors) withImpostors(resources);
    const cells = computeVegetation(trees, p => p, () => 0);
    const packed = packVegetation(cells, t => trees.indexOf(t), true).cells;
    const original = packed[0].leaf.slice();
    function stream() {
      const steps = streamedVegetation(packed, i => trees[i], resources);
      for (let step = steps.next(); ; step = steps.next()) if (step.done) return step.value;
    }
    function snapshot(model, distance) {
      camera.position.set(0, 5, distance);
      camera.updateMatrixWorld();
      model.updateVegetation(camera);
      return Object.fromEntries(model.vegetation.children.filter(m => m.count).map(m => [
        m.name, {ids: partTrees(m).map(f => f.id), colors: m.instanceColor?.array.slice(0, m.count * 3)},
      ]));
    }
    show('2026-07-14');
    const active = stream();
    const baseline = snapshot(active, 10);
    assert.deepEqual(baseline, snapshot(makeVegetation(cells, resources), 10));
    for (const day of ['09-19', '10-14', '11-02', '12-04', '01-19', '03-15', '04-15', '05-05', '06-01']) {
      show('2026-' + day);
      const fresh = stream();
      const near = snapshot(active, 10);
      assert.deepEqual(near, snapshot(fresh, 10), day);
      assert.deepEqual(near['conifer leaf sprays'], baseline['conifer leaf sprays']);
      assert.deepEqual(near.Trunks, baseline.Trunks);
      if (day === '11-02' || day === '04-15') {
        assert.ok(near['dead overview'].ids.length > 0);
        assert.equal(near['dead overview'].ids.length + near['lime leaf sprays'].ids.length +
          near['birch leaf sprays'].ids.length, 99);
      }
      if (day === '01-19' || day === '03-15') {
        assert.equal(near['dead overview'].ids.length, 99);
        assert.equal(near['lime leaf sprays'], undefined);
      }
      if (day === '06-01') assert.deepEqual(near, baseline);
      const far = snapshot(active, 2500);
      assert.deepEqual(far, snapshot(fresh, 2500), day);
      if (day === '12-04') assert.equal(far[impostors ? 'dead impostors' : 'dead overview'].ids.length, 99);
    }
    assert.deepEqual(packed[0].leaf, original);
  }
});
