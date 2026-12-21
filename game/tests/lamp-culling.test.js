import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {lampCuller} from '../src/lamp-culling.js';
import {lampMeshes} from '../src/street-lighting.js';

function batch(n, shadow = false) {
  const shape = new THREE.SphereGeometry(1);
  const items = Array.from({length: n}, (_, i) => [
    new THREE.Matrix4().makeTranslation(4 * i - 60, 0, -20),
    new THREE.Color(i / 128, 0, 0), {id: i},
  ]);
  const [mesh] = lampMeshes([{items, form: 'lens'}], {lens: shape}, {bodies: new THREE.MeshBasicMaterial()});
  mesh.castShadow = shadow;
  return mesh;
}

test('lamp culling keeps partial lenses, original hit records and colors through reversals', () => {
  const mesh = batch(31);
  const group = new THREE.Group();
  group.position.x = 7;
  group.add(mesh);
  group.updateMatrixWorld(true);
  const camera = new THREE.OrthographicCamera(-12, 12, 10, -10, 1, 100);
  const cull = lampCuller([mesh]);
  const matrix = new THREE.Matrix4(), tint = new THREE.Color();
  for (const x of [7, 7.9, 47, -38, -400, 7, 82, 19, 7]) {
    camera.position.x = x;
    camera.updateMatrixWorld();
    cull(camera);
    const visible = new Set();
    for (let i = 0; i < mesh.count; i++) {
      mesh.getMatrixAt(i, matrix);
      mesh.getColorAt(i, tint);
      const id = mesh.userData.featureAt({instanceId: i}).id;
      assert.equal(matrix.elements[12], 4 * id - 60);
      assert.equal(tint.r, id / 128);
      visible.add(id);
    }
    const expected = new Set(Array.from({length: 31}, (_, i) => i).filter(i => Math.abs(4 * i - 60 + 7 - x) <= 13.1));
    assert.deepEqual(visible, expected);
    assert.equal(mesh.count, expected.size);
    const version = mesh.instanceMatrix.version;
    cull(camera);
    assert.equal(mesh.instanceMatrix.version, version);
  }
  group.visible = false;
  camera.position.x = 500;
  camera.updateMatrixWorld();
  cull(camera);
  assert.ok(mesh.count);
  group.visible = true;
  cull(camera);
  assert.equal(mesh.count, 0);
  camera.position.x = 7;
  camera.left = -100;
  camera.right = 100;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();
  cull(camera);
  assert.equal(mesh.count, 31);
});

test('tiny lamp batches and shadow casters keep all instances', () => {
  assert.equal(lampCuller([]), null);
  assert.equal(lampCuller([batch(15), batch(31, true)]), null);
});
