import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {computeVegetation, drawnTrees, makeVegetation, packVegetation, partTrees, streamedVegetation, vegetationResources} from '../src/vegetation.js';

function grove(count = 333, coordinates = i =>
  [100 * Math.floor(i / 64) + 3 * (i % 8), 3 * (Math.floor(i / 8) % 8)]) {
  const trees = Array.from({length: count}, (_, i) => ({
    id: 'lime' + i,
    geometry: {type: 'Point', coordinates: coordinates(i)},
    properties: {kind: 'tree', form: 'lime', height_m: 8 + i % 5},
  }));
  const cells = computeVegetation(trees, p => p, () => 0, undefined, {cellSize: 1000});
  const {vegetation, updateVegetation} = makeVegetation(cells);
  const scene = new THREE.Scene(), sun = new THREE.Group();
  sun.name = 'sun-cascades';
  sun.userData.beforeCascade = new Set();
  scene.add(vegetation, sun);
  function draw(view, shadow) {
    view.updateMatrixWorld();
    shadow.updateMatrixWorld();
    updateVegetation(view);
    scene.onBeforeRender(null, scene, view);
    for (const hook of sun.userData.beforeCascade) hook(0, shadow);
  }
  return {draw, entries: cells[0].entries, mesh: name => vegetation.getObjectByName('lime ' + name)};
}

// Scalar reference for the original per-tree pass. Keep the same exit margin,
// swap-removals and ordered joins so a picking ID must match in every slot.
function reference(spheres, order, camera) {
  const frustum = new THREE.Frustum().setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const joining = [];
  spheres.forEach(({center, radius}, id) => {
    const slot = order.indexOf(id);
    const visible = frustum.intersectsSphere(new THREE.Sphere(center, radius + (slot >= 0 ? 20 : 0)));
    if (visible && slot < 0) joining.push(id);
    if (!visible && slot >= 0) {
      order[slot] = order.at(-1);
      order.pop();
    }
  });
  order.push(...joining);
}

test('block culling matches per-tree visibility, order and picking for independent camera passes', () => {
  const {draw, entries, mesh} = grove();
  const view = new THREE.PerspectiveCamera(42, 1.4, 1, 1500);
  const shadow = new THREE.OrthographicCamera(-100, 100, 100, -100, 1, 1000);
  const spheres = entries.map(({matrix}) => {
    const s = mesh('overview').geometry.boundingSphere.clone().applyMatrix4(matrix);
    s.center.set(...s.center.toArray().map(Math.fround));
    s.radius = Math.fround(s.radius);
    return s;
  });
  const mainOrder = entries.map((_, i) => i), shadowOrder = [];
  for (const x of [70, 71, 83, 106, 170, 172, 300, 505, 9000, 508, 305, 110, 75]) {
    view.position.set(x, 140, 210);
    view.lookAt(x + 33, 5, 0);
    shadow.position.set(510 - x, 0, 300);
    draw(view, shadow);
    for (const [part, camera, order] of [[mesh('overview'), view, mainOrder], [mesh('overview shadow 0'), shadow, shadowOrder]]) {
      reference(spheres, order, camera);
      assert.deepEqual(drawnTrees(part), order);
      order.forEach((i, instanceId) => {
        assert.equal(part.userData.featureAt({instanceId}), entries[i].feature);
        assert.equal(part.instanceMatrix.array[instanceId * 16 + 12], entries[i].x);
      });
    }
  }
});

test('dropping just the last tree changes the draw count without requesting a full upload', () => {
  const {draw, mesh} = grove(3, i => [20 + 100*i, 0]);
  const view = new THREE.OrthographicCamera(-130, 130, 80, -80, 1, 1000);
  const shadow = view.clone();
  view.position.set(120, 0, 500);
  shadow.position.copy(view.position);
  draw(view, shadow);
  const trees = mesh('overview');
  assert.deepEqual(drawnTrees(trees), [0, 1, 2]);
  const versions = () => [trees.instanceMatrix.version, trees.instanceColor?.version];
  const before = versions();
  view.position.x -= 80;
  draw(view, shadow);
  assert.deepEqual(drawnTrees(trees), [0, 1]);
  assert.deepEqual(versions(), before);
  view.position.x += 80;
  draw(view, shadow);
  assert.deepEqual(drawnTrees(trees), [0, 1, 2]);
  assert.ok(trees.instanceMatrix.version > before[0]);
});

test('spatially interleaved trees keep scalar order, colours and picking across large turns', () => {
  // Alternate a grove, a single street and a small unindexed batch. Each
  // turn has both exits and entries, including slot 31 and partial words.
  for (const [count, width] of [[653, 860], [191, 0], [119, 420]]) {
    const {draw, entries, mesh} = grove(count, i => [(i * 193) % (width + 1), i * 271 % 580]);
    const view = new THREE.PerspectiveCamera(42, 1.4, 1, 1500);
    const shadow = new THREE.OrthographicCamera(-135, 135, 140, -140, 1, 1500);
    const spheres = entries.map(({matrix}) => {
      const sphere = mesh('overview').geometry.boundingSphere.clone().applyMatrix4(matrix);
      sphere.center.set(...sphere.center.toArray().map(Math.fround));
      sphere.radius = Math.fround(sphere.radius);
      return sphere;
    });
    const mainOrder = entries.map((_, i) => i), shadowOrder = [];
    for (const angle of [0, 0.05, 0.18, 1.6, 1.8, 3.5, 4.7, 5.2, 0, 0]) {
      const centre = width / 2;
      view.position.set(centre + 360 * Math.sin(angle), 165, 290 + 360 * Math.cos(angle));
      view.lookAt(centre, 0, 290);
      shadow.position.set(centre + 190 * Math.cos(angle), 700, 290 + 130 * Math.sin(angle));
      shadow.lookAt(centre, 5, 290);
      draw(view, shadow);
      for (const [part, camera, order] of [[mesh('overview'), view, mainOrder], [mesh('overview shadow 0'), shadow, shadowOrder]]) {
        reference(spheres, order, camera);
        assert.deepEqual(drawnTrees(part), order);
        order.forEach((id, instanceId) => {
          assert.equal(part.userData.featureAt({instanceId}), entries[id].feature);
          const tint = entries[id].leaf;
          assert.equal(part.instanceColor.array[3 * instanceId], Math.fround(tint.r));
          assert.equal(part.instanceColor.array[3 * instanceId + 1], Math.fround(tint.g));
          assert.equal(part.instanceColor.array[3 * instanceId + 2], Math.fround(tint.b));
        });
      }
    }
  }
});

test('fully visible blocks track detail changes even with a stationary shadow camera', () => {
  const {draw, mesh} = grove();
  const view = new THREE.OrthographicCamera(-1000, 1000, 1000, -1000, 1, 2000);
  const shadow = view.clone();
  shadow.position.z = 300;
  for (const [x, z] of [[0, 300], [0, 55], [100, 55], [101, 55], [500, 300], [500, 55]]) {
    view.position.set(x, 5, z);
    draw(view, shadow);
    for (const name of ['overview', 'branches']) {
      if (!mesh(name)) continue;
      const expected = new Set(partTrees(mesh(name)));
      for (const part of [mesh(name), mesh(name + ' shadow 0')]) {
        assert.equal(part.count, expected.size);
        for (let instanceId = 0; instanceId < part.count; instanceId++) {
          assert.ok(expected.has(part.userData.featureAt({instanceId})));
        }
      }
    }
    if (z === 55) assert.ok(mesh('branches').count > 0);
  }
});

test('packed bounds use source precision at the frustum edge for interleaved tree forms', () => {
  const trees = Array.from({length: 16}, (_, i) => ({
    id: String(i),
    geometry: {type: 'Point', coordinates: [16000 + i * 7.387, 0]},
    properties: {kind: 'tree', form: i % 2 ? 'lime' : 'birch', height_m: 8 + i / 3},
  }));
  const cells = computeVegetation(trees, p => p, () => 0);
  const resources = vegetationResources();
  for (const precision of [Float64Array, Float32Array]) {
    const packed = packVegetation(cells, t => Number(t.id)).cells;
    packed[0].matrix = precision.from(packed[0].matrix);
    const steps = streamedVegetation(packed, i => trees[i], resources);
    let result = steps.next();
    while (!result.done) result = steps.next();
    const {vegetation, updateVegetation} = result.value;
    const scene = new THREE.Scene();
    scene.add(vegetation);
    const camera = new THREE.OrthographicCamera(-64, 64, 64, -64, 1, 1000);
    function draw(left) {
      camera.position.set(left + 64, 0, 300);
      camera.updateMatrixWorld();
      updateVegetation(camera);
      scene.onBeforeRender(null, scene, camera);
    }
    trees.forEach((tree, i) => {
      const mesh = vegetation.getObjectByName(tree.properties.form + ' overview');
      const matrix = new THREE.Matrix4().fromArray(packed[0].matrix, i * 16);
      const sphere = mesh.geometry.boundingSphere.clone().applyMatrix4(matrix);
      const edge = Math.fround(sphere.center.x) + Math.fround(sphere.radius);
      // Start outside to avoid the 20 m exit margin. A premature rounding of
      // the source transform shifts this edge even when the GPU matrix matches.
      draw(50000);
      draw(edge + 1e-8);
      assert.ok(!drawnTrees(mesh).includes(i >> 1));
      draw(edge - 1e-8);
      const instanceId = drawnTrees(mesh).indexOf(i >> 1);
      assert.ok(instanceId >= 0);
      assert.equal(mesh.userData.featureAt({instanceId}), tree);
      assert.deepEqual(mesh.instanceMatrix.array.slice(instanceId * 16, instanceId * 16 + 16), Float32Array.from(matrix.elements));
    });
  }
});
