import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {streetBatches} from '../src/street-batches.js';
import {installFade, setFading} from '../src/hlod-fade.js';

function setup() {
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-12, 12, 12, -12, 1, 100);
  const material = new THREE.MeshStandardMaterial(), geometry = new THREE.BoxGeometry();
  const batches = streetBatches(scene);
  const pooled = scene.getObjectByName('Street batches');
  function add(x, {size = 1, ad = false, change = () => {}} = {}) {
    const group = new THREE.Group(), streetSpace = new THREE.Group();
    group.position.set(x, 0, -20);
    const parent = ad ? new THREE.Group() : streetSpace;
    parent.name = ad ? 'Outdoor advertising' : 'Street space';
    group.add(parent);
    const mesh = new THREE.InstancedMesh(geometry, material, size);
    mesh.name = ad ? '' : 'stopFrame';
    mesh.receiveShadow = true;
    mesh.userData.featureAt = hit => x + '/' + hit.instanceId;
    for (let i = 0; i < size; i++) mesh.setMatrixAt(i, new THREE.Matrix4().makeRotationY(.25).setPosition(0, i, 0));
    change(mesh);
    parent.add(mesh);
    scene.add(group);
    const record = {result: {group, streetSpace}, fade: {value: new THREE.Vector2(.5, 0)}};
    batches.add(record);
    installFade(group, record);
    return {mesh, record, parent, group};
  }
  function draw(check) {
    scene.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    scene.onBeforeRender(null, scene, camera);
    try { check(pooled.visible ? pooled.children.filter(m => m.visible) : []); }
    finally { scene.onAfterRender(null, scene, camera); }
    assert.equal(pooled.visible, false);
  }
  return {scene, material, geometry, camera, pooled, batches, add, draw};
}

test('visible street parts share a draw, retain their transforms and remain independently pickable', () => {
  const {add, draw, camera} = setup();
  const a = add(-5, {size: 2}), b = add(5), far = add(45);
  const saved = a.mesh.instanceMatrix.array.slice();
  let version;
  draw(([proxy]) => {
    assert.equal(proxy.count, 3);
    assert.ok(!a.mesh.visible && !b.mesh.visible && far.mesh.visible);
    version = proxy.instanceMatrix.version;
    for (let i = 0; i < 3; i++) {
      const expected = new THREE.Matrix4(), actual = new THREE.Matrix4();
      const mesh = i < 2 ? a.mesh : b.mesh;
      mesh.getMatrixAt(i % 2, expected);
      proxy.getMatrixAt(i, actual);
      assert.deepEqual(actual.premultiply(proxy.matrixWorld), expected.premultiply(mesh.matrixWorld));
    }
  });
  assert.ok(a.mesh.visible && b.mesh.visible);
  assert.deepEqual(a.mesh.instanceMatrix.array, saved);
  const ray = new THREE.Raycaster(new THREE.Vector3(-5, 1, 0), new THREE.Vector3(0, 0, -1));
  assert.equal(a.mesh.userData.featureAt(ray.intersectObject(a.mesh)[0]), '-5/1');
  draw(([proxy]) => assert.equal(proxy.instanceMatrix.version, version));
  camera.position.x = 45;
  draw(list => assert.equal(list.length, 0));
  camera.position.x = 0;
  draw(([proxy]) => assert.equal(proxy.count, 3));
});

test('hidden tiles, fade twins, material overrides and hidden street groups keep their own state', () => {
  const {add, draw, scene, material} = setup();
  const a = add(1), b = add(3);
  const single = () => draw(list => assert.equal(list.length, 0));
  for (const object of [a.mesh, a.parent, a.group]) {
    object.visible = false;
    single();
    assert.equal(object.visible, false);
    object.visible = true;
  }
  setFading(b.group, b.record, true);
  single();
  setFading(b.group, b.record, false);
  b.mesh.material = material.clone();
  single();
  b.mesh.material = material;
  scene.overrideMaterial = new THREE.MeshBasicMaterial();
  single();
  scene.overrideMaterial = null;
  draw(([proxy]) => assert.equal(proxy.count, 2));
});

test('glass, signals, shadow casters and other layers are never pooled', () => {
  for (const change of [
    m => { m.material.transparent = true; },
    m => m.setColorAt(0, new THREE.Color()),
    m => { m.castShadow = true; },
    m => { m.rotation.y = Math.PI / 2; },
    m => m.layers.set(4),
  ]) {
    const {add, draw} = setup();
    add(-1, {change});
    add(1, {change});
    draw(list => assert.equal(list.length, 0));
  }
});

test('a missed after-render callback does not retain a hidden source through tile eviction', () => {
  const {add, scene, camera, draw, batches} = setup();
  const a = add(1), b = add(2);
  scene.updateMatrixWorld(true);
  scene.onBeforeRender(null, scene, camera);
  assert.equal(a.mesh.visible, false);
  b.group.removeFromParent();
  batches.remove(b.record);
  assert.equal(a.mesh.visible, true);
  draw(list => assert.equal(list.length, 0));
});

test('a tile offset change refreshes the buffer and the sort bound', () => {
  const {add, draw} = setup();
  add(-3);
  const b = add(1);
  draw(([proxy]) => assert.equal(proxy.boundingSphere.center.x, 2));
  b.group.position.x = 7;
  draw(([proxy]) => {
    assert.equal(proxy.boundingSphere.center.x, 5);
    assert.equal(proxy.instanceMatrix.array[28], 10);
  });
});

test('ad buffers grow, release after eviction and never own the shared material or geometry', () => {
  const {add, draw, material, geometry, pooled, batches} = setup();
  const removed = [];
  for (const resource of [material, geometry]) resource.addEventListener('dispose', () => removed.push('shared'));
  const a = add(1, {ad: true}), b = add(2, {ad: true});
  draw(([m]) => m.addEventListener('dispose', () => removed.push('first')));
  const c = add(-2, {ad: true});
  draw(([m]) => {
    assert.equal(m.count, 3);
    m.addEventListener('dispose', () => removed.push('second'));
  });
  for (const {record, group} of [b, a, c]) {
    group.removeFromParent();
    record.result = null;
    batches.remove(record);
  }
  assert.deepEqual(removed, ['first', 'second']);
  assert.equal(pooled.children.length, 0);
});
