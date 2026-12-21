import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {buildVegetation, computeVegetation, drawnTrees, makeVegetation, packVegetation, partTrees, streamedVegetation, vegetationResources} from '../src/vegetation.js';
import {atlasLayout, createFadeUniforms, crownBounds} from '../src/tree-impostors.js';
import {buildStreetSpace} from '../src/street-space.js';

const project = (p) => p;
const elevation = (x, z) => z * 0.05;
const tree = (id, x, z, props) => ({
  id,
  geometry: {type: 'Point', coordinates: [x, z]},
  properties: {kind: 'tree', ...props},
});
// One instanced part per group; the level a part shows is its per-tree flags (culling happens per camera).
const shown = (mesh) => partTrees(mesh);
function bounds(mesh) {
  const box = new THREE.Box3(),
    m = new THREE.Matrix4(),
    position = new THREE.Vector3();
  mesh.getMatrixAt(0, m);
  const a = mesh.geometry.attributes.position;
  for (let i = 0; i < a.count; i++) box.expandByPoint(position.fromBufferAttribute(a, i).applyMatrix4(m));
  return box;
}

test('one feature stays selectable across detail levels and hiding the layer disables picking', () => {
  const lime = tree('lime', 0, 0, {form: 'lime', height_m: 8, crown_diameter_m: 4, trunk_diameter_m: 0.2});
  const oak = tree('oak', 230, 0, {form: 'lime', height_m: 12});
  const {vegetation, updateVegetation, pickVegetation} = buildVegetation([lime, oak], project, elevation);
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(1, 2, -3);
  updateVegetation(camera);
  const overview = vegetation.getObjectByName('lime overview');
  const twigs = vegetation.getObjectByName('lime leaf sprays');
  assert.deepEqual(shown(overview), [oak]);
  assert.deepEqual(shown(twigs), [lime]);
  assert.equal(twigs.userData.featureAt({instanceId: 0}), lime);
  const closeBounds = bounds(twigs);
  assert.ok(closeBounds.max.y < 8.5 && closeBounds.max.y > 7.5);
  assert.ok(closeBounds.max.x < 2.6 && closeBounds.min.x < -1.6);
  vegetation.updateMatrixWorld(true);
  const ray = new THREE.Raycaster(new THREE.Vector3(0, 1, -6), new THREE.Vector3(0, 0, 1));
  assert.equal(pickVegetation(ray).object.userData.featureAt(pickVegetation(ray)), lime);
  camera.position.set(0, 800, 0);
  updateVegetation(camera);
  assert.deepEqual(shown(twigs), []);
  assert.deepEqual(shown(overview), [lime, oak]);
  // Instance order follows the history (lime joined last); every instance maps back to its tree.
  assert.deepEqual(new Set([0, 1].map((instanceId) => overview.userData.featureAt({instanceId}))), new Set([lime, oak]));
  vegetation.visible = false;
  assert.equal(pickVegetation(ray), undefined);
});

test('recorded dimensions, dead wood, terrain contact, and legacy tree points', () => {
  const stump = tree('stump', 1, 4, {form: 'stump', height_m: 0.45, trunk_diameter_m: 0.7});
  const dead = tree('dead', 3, 4, {form: 'dead', height_m: 6, trunk_diameter_m: 0.22});
  const legacy = tree('old', 12, 4, {});
  const paver = () => ({height: 0.71, radius: 0.9, from: [0, 0], to: [1, 0]});
  const {vegetation} = buildVegetation([stump, dead, legacy], project, elevation, paver);
  assert.equal(shown(vegetation.getObjectByName('Trunks')).length, 3);
  assert.equal(shown(vegetation.getObjectByName('Tree pits')).length, 3);
  assert.equal(shown(vegetation.getObjectByName('dead overview')).length, 1);
  assert.equal(shown(vegetation.getObjectByName('broadleaf overview')).length, 1);
  assert.equal(vegetation.getObjectByName('stump overview'), undefined);
  const mat = new THREE.Matrix4();
  vegetation.getObjectByName('Trunks').getMatrixAt(0, mat);
  const bottom = new THREE.Vector3(0, 0, 0).applyMatrix4(mat);
  const top = new THREE.Vector3(0, 1, 0).applyMatrix4(mat);
  assert.ok(bottom.y < elevation(1, 4) + 0.71);
  assert.ok(Math.abs(top.y - (elevation(1, 4) + 0.71 + 0.45)) < 0.0001);
  assert.equal(buildStreetSpace([legacy], project, elevation).children.length, 0);
});

test('crown silhouette, bark and leaf detail depend on botanical form and remain repeatable', () => {
  const a = tree('tree a', 0, 0, {form: 'lime', height_m: 7});
  const b = tree('tree b', 2, 3, {form: 'conifer', height_m: 7});
  const render = () => {
    const model = buildVegetation([a, b], project, elevation);
    model.updateVegetation(new THREE.PerspectiveCamera());
    return model.vegetation;
  };
  const group = render(),
    rebuilt = render();
  const first = group.getObjectByName('lime leaf sprays');
  const pine = group.getObjectByName('conifer leaf sprays');
  assert.notDeepEqual(
    first.geometry.attributes.position.array.slice(0, 24),
    pine.geometry.attributes.position.array.slice(0, 24),
  );
  assert.deepEqual(first.instanceMatrix.array, rebuilt.getObjectByName('lime leaf sprays').instanceMatrix.array);
  assert.notEqual(first.material.map, pine.material.map);
  assert.ok(first.material.map.image.data.some((value, filter) => filter % 4 === 3 && value === 0));
});

test('one draw per part: a group keeps one batch per part and form, however far apart its trees are', () => {
  const features = [];
  for (let i = 0; i < 40; i++) features.push(tree('t' + i, (i % 8) * 300, Math.floor(i / 8) * 300, {form: i % 2 ? 'lime' : 'birch', height_m: 9}));
  const {vegetation, updateVegetation} = buildVegetation(features, project, elevation, () => ({height: 0, radius: 0.6, from: [0, 0], to: [1, 0]}));
  const camera = new THREE.PerspectiveCamera();
  camera.position.set(0, 2, 0);
  updateVegetation(camera);
  const names = vegetation.children.map((mesh) => mesh.name).sort();
  // Near detail batches are created when a form first has a near tree (no lime is near here).
  assert.deepEqual(names, ['Tree pits', 'Trunks', 'birch branches', 'birch leaf sprays', 'birch overview', 'lime overview']);
  assert.ok(vegetation.children.every((mesh) => mesh.isInstancedMesh && !mesh.frustumCulled));
  // Near detail for the tree at the camera only; everything else stays at the mid level.
  assert.deepEqual(shown(vegetation.getObjectByName('birch leaf sprays')).map((f) => f.id), ['t0']);
  assert.equal(shown(vegetation.getObjectByName('birch overview')).length, 19);
});

test('full batches preserve matrices, tints and picking before culling and after refilling', () => {
  const trees = Array.from({length: 40}, (_, i) => tree('full' + i, i * 40, 0, {form: 'lime', height_m: 8 + i % 5}));
  const cells = computeVegetation(trees, project, elevation, () => ({height: 0, radius: .6, from: [0, 0], to: [1, 0]}));
  const {vegetation, updateVegetation} = makeVegetation(cells);
  const parts = [['Trunks', 'stem', 'bark'], ['Tree pits', 'pit'], ['lime overview', 'matrix', 'leaf']];
  function verify(initial) {
    for (const [name, transform, tint] of parts) {
      const mesh = vegetation.getObjectByName(name);
      assert.equal(mesh.count, trees.length);
      assert.ok(mesh.visible);
      const ids = drawnTrees(mesh);
      assert.equal(new Set(ids).size, trees.length);
      ids.forEach((id, i) => {
        if (initial) assert.equal(id, i);
        const t = cells[0].entries[id];
        assert.equal(mesh.userData.featureAt({instanceId: i}), t.feature);
        assert.deepEqual(mesh.instanceMatrix.array.slice(16*i, 16*i+16), Float32Array.from(t[transform].elements));
        if (tint) assert.deepEqual(mesh.instanceColor.array.slice(3*i, 3*i+3), Float32Array.from(t[tint].toArray()));
        else assert.equal(mesh.instanceColor, null);
      });
    }
  }
  verify(true);
  const scene = new THREE.Scene();
  scene.add(vegetation);
  const camera = new THREE.OrthographicCamera(-40, 40, 40, -40, 1, 500);
  camera.position.set(800, 0, 200);
  camera.updateMatrixWorld();
  updateVegetation(camera);
  scene.onBeforeRender(null, scene, camera);
  const trunks = vegetation.getObjectByName('Trunks');
  assert.ok(trunks.count > 0 && trunks.count < trees.length);
  camera.left = -1000;
  camera.right = 1000;
  camera.updateProjectionMatrix();
  scene.onBeforeRender(null, scene, camera);
  verify(false);
});

test('each camera draws only the trees it can see, and each cascade gets its own culled shadow copy', async () => {
  const {createCascades} = await import('../src/cascades.js');
  const features = [];
  for (let i = 0; i < 20; i++) features.push(tree('c' + i, i * 100, 0, {form: 'lime', height_m: 10}));
  const {vegetation, updateVegetation} = buildVegetation(features, project, () => 0);
  const scene = new THREE.Scene();
  const renderer = {shadowMap: {autoUpdate: false, needsUpdate: false, render() {}}};
  const cascades = createCascades(renderer, scene, {});
  scene.add(vegetation);
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 5000);
  camera.position.set(-50, 20, 0);
  camera.lookAt(1000, 0, 0); // looking along the row
  camera.updateMatrixWorld(); // the renderer does this before scene.onBeforeRender
  scene.updateMatrixWorld(true);
  updateVegetation(camera);
  const crowns = vegetation.getObjectByName('lime overview');
  const copies = [0, 1, 2].map((i) => vegetation.getObjectByName('lime overview shadow ' + i));
  assert.ok(copies.every((mesh) => mesh && mesh.castShadow && mesh.userData.shadowOnly) && !crowns.castShadow);
  scene.onBeforeRender(null, scene, camera);
  assert.equal(crowns.count, 19); // the tree at the camera (x = 0) is near detail
  camera.lookAt(-1000, 0, 0); // looking away: nothing behind
  camera.updateMatrixWorld();
  scene.onBeforeRender(null, scene, camera);
  assert.equal(crowns.count, 0);
  assert.equal(crowns.visible, false);
  // A cascade's shadow copy is filled just before that cascade renders, for its own box.
  const shadowCamera = new THREE.OrthographicCamera(-150, 150, 150, -150, 0, 2000);
  shadowCamera.position.set(500, 1000, 0);
  shadowCamera.lookAt(500, 0, 0);
  shadowCamera.updateMatrixWorld();
  for (const hook of cascades.group.userData.beforeCascade) hook(1, shadowCamera);
  assert.deepEqual(drawnTrees(copies[1]).sort(), [4, 5, 6]);
  // Removed groups unhook themselves.
  vegetation.removeFromParent();
  scene.onBeforeRender(null, scene, camera);
  for (const hook of cascades.group.userData.beforeCascade) hook(1, shadowCamera);
  assert.equal(cascades.group.userData.beforeCascade.size, 0);
});

test('a stationary shadow camera picks up new detail parts and moved tiles independently of the view', () => {
  const {vegetation, updateVegetation} = buildVegetation([
    tree('near', 0, 0, {form: 'lime'}),
    tree('other', 200, 0, {form: 'lime'}),
  ], project, () => 0);
  const scene = new THREE.Scene(), tile = new THREE.Group(), sun = new THREE.Group();
  sun.name = 'sun-cascades';
  sun.userData.beforeCascade = new Set();
  scene.add(tile, sun);
  tile.add(vegetation);
  const shadow = new THREE.OrthographicCamera(-40, 40, 40, -40, 1, 1000);
  shadow.position.set(0, 300, 0);
  shadow.lookAt(0, 0, 0);
  shadow.updateMatrixWorld();
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 1000);
  function draw(distance) {
    camera.position.set(0, 10, distance);
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
    updateVegetation(camera);
    scene.onBeforeRender(null, scene, camera);
    for (const hook of sun.userData.beforeCascade) hook(0, shadow);
  }
  draw(150);
  const crowns = vegetation.getObjectByName('lime overview shadow 0');
  assert.deepEqual(drawnTrees(crowns), [0]);
  draw(20);
  const branches = vegetation.getObjectByName('lime branches shadow 0');
  assert.deepEqual(drawnTrees(crowns), []);
  assert.deepEqual(drawnTrees(branches), [0]);
  draw(150);
  assert.deepEqual(drawnTrees(branches), []);
  assert.deepEqual(drawnTrees(crowns), [0]);
  // A cached tile stays attached. Neither pass should touch the buffers while
  // hidden, and the first visible frame must reflect its new position.
  tile.visible = false;
  tile.position.x = -200;
  const main = vegetation.getObjectByName('lime overview');
  const before = drawnTrees(main);
  draw(150);
  assert.deepEqual(drawnTrees(main), before);
  assert.deepEqual(drawnTrees(crowns), [0]);
  tile.visible = true;
  draw(150);
  assert.deepEqual(drawnTrees(crowns), [1]);
  assert.deepEqual(drawnTrees(main), [1]);
});

test('culling updates only the changed instances and keeps a margin before dropping a tree', () => {
  const features = [];
  for (let i = 0; i < 50; i++) features.push(tree('u' + i, i * 40, 0, {form: 'birch', height_m: 8}));
  const {vegetation, updateVegetation} = buildVegetation(features, project, () => 0);
  const scene = new THREE.Scene();
  scene.add(vegetation);
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 5000);
  const look = (x) => {
    camera.position.set(x, 30, 200);
    camera.lookAt(x, 0, 0);
    camera.updateMatrixWorld();
    scene.updateMatrixWorld(true);
    scene.onBeforeRender(null, scene, camera);
  };
  camera.position.set(1000, 30, 200);
  updateVegetation(camera);
  const crowns = vegetation.getObjectByName('birch overview');
  look(1000);
  const first = new Set(drawnTrees(crowns));
  crowns.instanceMatrix.clearUpdateRanges();
  look(1010); // a small pan: a few trees change, the rest keep their slots
  const second = drawnTrees(crowns);
  assert.ok(second.length >= first.size - 1 && second.length <= first.size + 2);
  const uploaded = crowns.instanceMatrix.updateRanges.reduce((sum, r) => sum + r.count, 0) / 16;
  assert.ok(uploaded <= 4, `uploaded ${uploaded} instances`);
  // Every drawn instance holds its tree's matrix.
  const m = new THREE.Matrix4();
  second.forEach((t, slot) => {
    crowns.getMatrixAt(slot, m);
    assert.ok(Math.abs(m.elements[12] - t * 40) < 1e-6);
  });
});

test('a whole group leaving the view keeps the exit margin and starts with empty slots on return', () => {
  const stump = tree('stump', 0, 0, {form: 'stump'});
  const {vegetation, updateVegetation} = buildVegetation([stump], project, elevation);
  const scene = new THREE.Scene();
  scene.add(vegetation);
  const camera = new THREE.OrthographicCamera(-10, 10, 10, -10, 1, 200);
  const trunks = vegetation.getObjectByName('Trunks');
  function pan(x, expected) {
    camera.position.set(x, 0, 100);
    camera.updateMatrixWorld();
    updateVegetation(camera);
    scene.onBeforeRender(null, scene, camera);
    assert.deepEqual(drawnTrees(trunks), expected);
    assert.equal(trunks.visible, expected.length > 0);
  }
  pan(0, [0]);
  pan(25, [0]); // 15 m outside, still within the 20 m exit margin
  pan(60, []);
  pan(25, []); // not yet in view
  pan(0, [0]);
  assert.equal(trunks.userData.featureAt({instanceId: 0}), stump);
});

function enableLimeImpostors(resources) {
  const model = resources.recipe('lime');
  const bounds = crownBounds(model.far);
  const atlas = {layout: atlasLayout(['lime']), albedo: new THREE.Texture(),
    forms: {lime: {...bounds, unit: bounds, prescale: new THREE.Vector3(1, 1, 1)}}};
  const perForm = new Map([['lime', {live: true, bounds, mid: model.material, nearSprays: model.material,
    nearBranches: resources.wood, impostor: resources.wood}]]);
  resources.configureTrees({mode: 'impostor', detailDistance: 70, nearBand: 10, slack: 12, impostors: {
    ready: true, atlas, perForm, fade: createFadeUniforms(), rampStart: -1000,
    renderer: {getDrawingBufferSize: size => size.set(1440, 960)},
  }});
}

test('streamed trees match synchronous rendering across pans, zooms and shadow passes', () => {
  const trees = Array.from({length: 120}, (_, i) => tree(String(i), i * 19, i % 8 * 32, {form: 'lime', height_m: 8 + i % 5}));
  const cells = computeVegetation(trees, project, elevation, x =>
    x % 2 ? undefined : {height: 0, radius: .6, from: [0, 0], to: [1, 0]});
  cells[0].entries.forEach((t, i) => { if (i % 3 === 0) t.noTrunk = true; });
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 3000);
  const snapshot = ({vegetation, updateVegetation}) => {
    const scene = new THREE.Scene(), sun = new THREE.Group();
    sun.name = 'sun-cascades';
    sun.userData.beforeCascade = new Set();
    scene.add(sun, vegetation);
    vegetation.position.set(123, 0, -76);
    vegetation.updateMatrixWorld(true);
    return [0, 700, 2500, 100000, 30].map(x => {
      camera.position.set(123 + x, 20, x === 700 ? 1000 : 0);
      camera.updateMatrixWorld();
      updateVegetation(camera);
      scene.updateMatrixWorld();
      scene.onBeforeRender(null, scene, camera);
      for (let i = 0; i < 3; i++) for (const hook of sun.userData.beforeCascade) hook(i, camera);
      return vegetation.children.filter(mesh => mesh.count).map(mesh => {
        assert.equal(mesh.matrixWorld.elements[12], 123);
        return [mesh.name, Array.from({length: mesh.count}, (_, instanceId) => mesh.userData.featureAt({instanceId}).id),
          mesh.instanceMatrix.array.slice(0, mesh.count * 16), mesh.instanceColor?.array.slice(0, mesh.count * 3)];
      }).sort(([a],[b]) => a.localeCompare(b));
    });
  };
  for (const ready of [false, true]) {
    const resources = vegetationResources();
    if (ready) enableLimeImpostors(resources);
    const expected = snapshot(makeVegetation(cells, resources));
    for (const sparse of [false, true]) {
      const packed = packVegetation(cells, f => +f.id, sparse);
      const steps = streamedVegetation(packed.cells, i => trees[i], resources);
      let step = steps.next(), count = 0;
      while (!step.done) { count++; step = steps.next(); }
      assert.ok(count > 2);
      assert.deepEqual(snapshot(step.value), expected);
    }
  }
});

test('impostors refresh previous shadow casters even offscreen and skip newly streamed trees', () => {
  for (const previousPass of [false, true]) for (const hidden of [false, true]) {
    const resources = vegetationResources();
    const cells = computeVegetation([tree('a', 0, 0, {form: 'lime'})], project, elevation);
    const {vegetation, updateVegetation} = makeVegetation(cells, resources);
    const scene = new THREE.Scene(), tile = new THREE.Group(), sun = new THREE.Group();
    const requests = [];
    sun.name = 'sun-cascades';
    sun.userData.beforeCascade = new Set();
    sun.userData.invalidate = which => requests.push(which);
    scene.add(sun, tile);
    tile.add(vegetation);
    const eye = new THREE.PerspectiveCamera(42, 1, 1, 1000);
    eye.position.set(0, 20, 200);
    eye.lookAt(0, 20, 400);
    eye.updateMatrixWorld();
    const shadow = new THREE.OrthographicCamera(-50, 50, 50, -50, 1, 1000);
    shadow.position.set(0, 300, 0);
    shadow.lookAt(0, 0, 0);
    shadow.updateMatrixWorld();
    tile.visible = previousPass;
    updateVegetation(eye);
    scene.onBeforeRender(null, scene, eye);
    for (const hook of sun.userData.beforeCascade) hook(2, shadow);
    const old = vegetation.getObjectByName('lime overview shadow 2');
    assert.equal(old.count, previousPass ? 1 : 0);
    const retired = [old, vegetation.getObjectByName('Trunks shadow 1'), vegetation.getObjectByName('Trunks shadow 2')];
    const disposed = [];
    for (const mesh of retired) mesh.addEventListener('dispose', () => disposed.push(mesh.name));
    old.geometry.addEventListener('dispose', () => assert.fail('Crown geometry is shared'));
    tile.visible = !hidden;
    enableLimeImpostors(resources);
    updateVegetation(eye);
    updateVegetation(eye);
    assert.deepEqual(requests, previousPass ? ['all'] : []);
    assert.deepEqual(disposed.sort(), retired.map(mesh => mesh.name).sort());
    assert.equal(old.parent, null);
    tile.visible = true;
    updateVegetation(eye);
    for (const hook of sun.userData.beforeCascade) hook(2, shadow);
    assert.deepEqual(drawnTrees(vegetation.getObjectByName('lime impostor casters shadow 2')), [0]);
  }
});

test('impostor near and mid sets include the exact fade and slack boundaries', () => {
  const resources = vegetationResources();
  enableLimeImpostors(resources);
  const trees = [52.99, 53, 87, 87.01].map(x => tree(String(x), x, 0, {form: 'lime', height_m: 12}));
  const {vegetation, updateVegetation} = makeVegetation(computeVegetation(trees, project, elevation), resources);
  const camera = new THREE.PerspectiveCamera(42);
  camera.position.set(0, 5, 0);
  updateVegetation(camera);
  assert.deepEqual(shown(vegetation.getObjectByName('lime branches')), trees.slice(0, 3));
  assert.deepEqual(shown(vegetation.getObjectByName('lime overview')), trees.slice(1));
});
