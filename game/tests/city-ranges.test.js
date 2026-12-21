import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {bankSections, trimTerrainRows} from '../src/city-ranges.js';
import {installWater} from '../src/hydrography.js';

function draw(mesh, camera, material = mesh.material) {
  const {geometry} = mesh;
  const {index, drawRange} = geometry;
  camera.updateMatrixWorld();
  mesh.onBeforeRender(null, null, camera, geometry, material, null);
  const result = {...geometry.drawRange, index: geometry.index};
  mesh.onAfterRender(null, null, camera, geometry, material, null);
  assert.equal(geometry.index, index);
  assert.equal(geometry.drawRange, drawRange);
  return result;
}

// An independent check for every face. The local plane test is conservative
// even for a triangle crossing the view with all three corners outside it.
function checkFaces(mesh, camera, range) {
  const {index, attributes: {position}} = mesh.geometry;
  const clip = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    .multiply(mesh.matrixWorld);
  const view = new THREE.Frustum().setFromProjectionMatrix(clip);
  const face = new THREE.Triangle(), box = new THREE.Box3();
  let visible = 0, drawn = 0;
  const n = index?.count ?? position.count;
  for (let i = 0; i < n; i += 3) {
    const offset = range.start + drawn;
    const first = index ? offset : range.index?.getX(offset) ?? offset;
    const kept = drawn < range.count && first === i;
    if (kept) {
      if (!index && range.index) {
        assert.equal(range.index.getX(offset + 1), i + 1);
        assert.equal(range.index.getX(offset + 2), i + 2);
      }
      drawn += 3;
    }
    face.setFromAttributeAndIndices(position, index?.getX(i) ?? i,
      index?.getX(i + 1) ?? i + 1, index?.getX(i + 2) ?? i + 2);
    box.makeEmpty().expandByPoint(face.a).expandByPoint(face.b).expandByPoint(face.c);
    if (view.intersectsBox(box)) {
      visible++;
      assert.ok(kept, 'missing visible face ' + i / 3);
    }
  }
  assert.equal(drawn, Math.min(n, range.count));
  return visible;
}

test('tilted views trim complete rows without clipping the uneven grid or changing its original index', () => {
  const width = 91, height = 76, position = [], indices = [];
  for (let z = 0; z < height; z++) for (let x = 0; x < width; x++) {
    position.push(x * 10, 30 * Math.cos(x + z), z * 10);
    const i = z * width + x;
    if (x + 1 < width && z + 1 < height) indices.push(i, i + width, i + 1, i + 1, i + width, i + width + 1);
  }
  const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
  geometry.setIndex(indices);
  geometry.computeBoundingBox();
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
  mesh.position.set(-500, 35, -600);
  mesh.rotation.y = Math.PI / 10;
  mesh.updateMatrixWorld();
  const camera = new THREE.PerspectiveCamera(42, 1.8, 1, 2000);
  trimTerrainRows(mesh, width, height);
  for (const z of [0, 170, 375, 690, 745]) {
    const target = new THREE.Vector3(457, 0, z).applyMatrix4(mesh.matrixWorld);
    camera.position.copy(target).add(new THREE.Vector3(-65, 110, 63));
    camera.lookAt(target);
    const range = draw(mesh, camera);
    assert.equal(range.index, geometry.index);
    assert.ok(range.count < indices.length);
    assert.ok(checkFaces(mesh, camera, range) > 0);
    assert.equal(draw(mesh, camera, mesh.material.clone()).count, Infinity);
  }
  geometry.setDrawRange(6, 12);
  assert.equal(draw(mesh, camera).count, 12);
});

test('a deep river cut includes its lower starting corner even when the previous wall is shallow', () => {
  const sections = bankSections(), positions = [];
  function edge(x, bottom, end, newRing) {
    sections.segment(positions.length / 3, {x, z: 0, bottom, top: 0}, {x: x+1, z: 0, bottom: end, top: 0}, newRing);
    positions.push(x,0,0, x,bottom,0, x+1,end,0, x,0,0, x+1,end,0, x+1,0,0);
  }
  edge(0, -1, -1, true);
  edge(1, -10, -1, false);
  for (let i=0; i<1500; i++) edge(100+i, -1, -1, i===0);
  const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const bank = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
  sections.install(bank);
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 20);
  camera.position.set(1, -9, 10);
  const range = draw(bank, camera);
  assert.equal(range.count, 12);
  assert.ok(checkFaces(bank, camera, range) > 0);
});

test('separate shorelines draw in source order, restore all faces for picking and reuse an unchanged index', () => {
  const features = Array.from({length: 10}, (_, i) => {
    const x = (i % 2 ? i : 10 - i) * 700;
    return {properties: {role: 'surface', waterType: 'pond'},
      geometry: {coordinates: [[[x, 0], [x + 300, 0], [x + 300, 220], [x, 220], [x, 0]]]}};
  });
  const group = new THREE.Group();
  const water = installWater({version: 1, features}, {project: point => point, elevation: () => 0}, group, 0, false);
  const bank = group.children.find(mesh => !water.pickable.includes(mesh));
  const camera = new THREE.OrthographicCamera(-480, 480, 180, -180, 1, 2000);
  let shared;
  for (const x of [1000, 4000, 7250]) {
    camera.position.set(x, 500, 450);
    camera.lookAt(x, 0, 125);
    const range = draw(bank, camera);
    assert.ok(range.count < bank.geometry.attributes.position.count / 2);
    assert.ok(checkFaces(bank, camera, range) > 0);
    const {index} = range, {version} = index;
    shared ??= index;
    assert.equal(index, shared);
    assert.equal(draw(bank, camera).index.version, version);
    camera.zoom = .05;
    camera.updateProjectionMatrix();
    assert.equal(draw(bank, camera).index, null);
    camera.zoom = 1;
    camera.updateProjectionMatrix();
    assert.ok(checkFaces(bank, camera, draw(bank, camera)) > 0);
  }
  camera.position.set(-3000, 250, 0);
  camera.lookAt(-3000, 0, 0);
  assert.equal(draw(bank, camera).count, 0);
  const ray = new THREE.Raycaster(new THREE.Vector3(7050, 0, -5), new THREE.Vector3(0, 0, 1));
  assert.ok(ray.intersectObject(bank).length);
  let released;
  bank.geometry.addEventListener('dispose', () => { released = bank.geometry.index; });
  bank.geometry.dispose();
  assert.equal(released, shared);
  assert.equal(bank.geometry.index, null);
});
