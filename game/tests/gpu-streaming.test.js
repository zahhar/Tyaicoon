import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {compileTile, tileGeometryUploader, tileTextures} from '../src/gpu-streaming.js';
import {setFading} from '../src/hlod-fade.js';
import {installShaderCompile} from '../src/shader-compile.js';

test('tile textures include lighting and scan shared materials once per preparation', () => {
  const group = new THREE.Group(), geometry = new THREE.BoxGeometry();
  const light = new THREE.Texture(), shared = new THREE.Texture(), second = new THREE.Texture();
  const first = new THREE.MeshBasicMaterial(), other = new THREE.MeshBasicMaterial({map: second});
  let reads = 0;
  Object.defineProperty(first, 'map', {enumerable: true, get() { reads++; return shared; }});
  group.add(new THREE.Mesh(geometry, first), new THREE.Mesh(geometry, [first, other]));
  assert.deepEqual([...tileTextures(group, [light, shared])], [light, shared, second]);
  assert.equal(reads, 1);
  other.map = light;
  assert.deepEqual([...tileTextures(group)], [shared, light]);
  assert.equal(reads, 2);
});

test('empty level copies warm each shape once and retain every live or modified instance buffer', async () => {
  const group = new THREE.Group(), shared = new THREE.BoxGeometry(), empty = new THREE.PlaneGeometry();
  const material = new THREE.MeshBasicMaterial();
  function batch(geometry, capacity = 16, count = 0) {
    const mesh = new THREE.InstancedMesh(geometry, material, capacity);
    mesh.count = count;
    mesh.visible = count > 0;
    group.add(mesh);
    return mesh;
  }
  batch(shared);
  const a = batch(shared, 8, 2), b = batch(shared, 8, 1);
  batch(shared);
  const large = batch(shared, 100), edited = batch(shared);
  edited.instanceMatrix.needsUpdate = true;
  const coloured = batch(shared);
  coloured.setColorAt(0, new THREE.Color('red'));
  coloured.instanceColor.needsUpdate = true;
  const only = batch(empty);
  batch(empty);
  const sent = [];
  const renderer = {
    info: {render: {}, autoReset: true},
    getRenderTarget: () => null, setRenderTarget() {}, async compileAsync() {},
    render(scene) {
      for (const mesh of scene.children) {
        assert.equal(mesh.geometry.drawRange.count, 0);
        sent.push(mesh.instanceMatrix);
      }
    },
  };
  const step = tileGeometryUploader(renderer, group, 2048);
  assert.equal(step(), false);
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; !step(); i++) assert.ok(i < 10);
  assert.deepEqual(sent, [a, b, large, edited, coloured, only].map(m => m.instanceMatrix));
  assert.equal(empty.drawRange.count, Infinity);
  assert.equal(shared.drawRange.count, Infinity);
  assert.equal(group.children.length, 9);
});

function compile(renderer, group, record, live = () => true) {
  return compileTile(renderer, group, new THREE.PerspectiveCamera(), new THREE.Scene(), live,
    () => setFading(group, record, true), () => setFading(group, record, false));
}

test('a single compile submits base and fade materials for each distinct mesh and shadow variant', async () => {
  const group = new THREE.Group(), record = {};
  group.visible = false;
  const material = new THREE.MeshStandardMaterial({vertexColors: true}), shader = new THREE.ShaderMaterial();
  const geometry = new THREE.BoxGeometry(), alpha = geometry.clone();
  alpha.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(4 * alpha.attributes.position.count), 4));
  const originals = [material, shader];
  const mixed = new THREE.Mesh(geometry, originals);
  const plain = new THREE.Mesh(geometry, material);
  const instanced = new THREE.InstancedMesh(geometry, material, 1);
  const caster = new THREE.InstancedMesh(geometry, material, 1);
  caster.visible = false;
  caster.castShadow = true;
  caster.layers.set(4);
  const tinted = new THREE.InstancedMesh(geometry, material, 1);
  tinted.setColorAt(0, new THREE.Color());
  const receiver = new THREE.Mesh(geometry, material);
  receiver.receiveShadow = true;
  const rgba = new THREE.Mesh(alpha, material);
  group.add(mixed, plain, instanced, caster, tinted, receiver, rgba);
  let calls = 0;
  const renderer = {
    async compileAsync(views, camera, scene, live) {
      calls++;
      assert.equal(live(), true);
      assert.equal(group.visible, false);
      assert.equal(mixed.material, originals);
      assert.equal(caster.material, material);
      const byMaterial = new Map();
      views.traverse(object => {
        for (const m of [object.material].flat()) {
          if (!byMaterial.has(m)) byMaterial.set(m, []);
          byMaterial.get(m).push(object.id);
        }
      });
      assert.equal(byMaterial.size, 3);
      const expected = [mixed, instanced, caster, tinted, receiver, rgba].map(object => object.id);
      assert.deepEqual(byMaterial.get(material), expected);
      assert.deepEqual(byMaterial.get(record.twins.get(material)), expected);
      assert.deepEqual(byMaterial.get(shader), [mixed.id]);
    },
  };
  await compile(renderer, group, record);
  assert.equal(calls, 1);
});

test('tile cancellation stops waiting for linked programs without touching disposed materials', async () => {
  const group = new THREE.Group(), record = {}, mesh = new THREE.Mesh();
  group.visible = false;
  group.add(mesh);
  const base = mesh.material;
  let current = false, calls = 0, polls = 0;
  const program = {program: {}, isReady() { polls++; return false; }};
  const renderer = {
    getContext: () => ({isContextLost: () => false}), info: {programs: []},
    properties: {get: () => ({programs: new Map([['pending', program]])})},
    compile(views) {
      calls++;
      const materials = new Set();
      views.traverse(object => [object.material].flat().forEach(m => materials.add(m)));
      return materials;
    },
  };
  installShaderCompile(renderer, {waitMs: 200});
  await compile(renderer, group, record, () => current);
  assert.equal(calls, 0);
  assert.equal(record.twins, undefined);
  current = true;
  const waiting = compile(renderer, group, record, () => current);
  assert.equal(mesh.material, base);
  current = false;
  record.twins.get(base).dispose();
  base.dispose();
  group.clear();
  await waiting;
  assert.equal(calls, 1);
  assert.equal(polls, 1);
  assert.equal(group.visible, false);
});

test('a failed compile restores hidden tile lights and material bindings', () => {
  const group = new THREE.Group(), mesh = new THREE.Mesh(), original = mesh.material;
  group.visible = false;
  group.add(mesh, new THREE.PointLight());
  const renderer = {compileAsync(views) {
    let lights = 0;
    views.traverseVisible(object => { if (object.isLight) lights++; });
    assert.equal(lights, 1);
    throw new Error('test compile error');
  }};
  assert.throws(() => compile(renderer, group, {}), /test compile error/);
  assert.equal(mesh.material, original);
  assert.equal(group.visible, false);
});
