import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createStreaming} from '../src/tiles.js';

function fixture() {
  const scene = new THREE.Scene();
  scene.matrixAutoUpdate = false;
  const manifest = {version: 3, bbox: [0, 0, 1, 1], tile_size_m: 500, tiles: []};
  const {root} = createStreaming({manifest, scene, workers: 0});
  const tile = new THREE.Group();
  tile.position.x = 50;
  tile.matrixAutoUpdate = false;
  tile.updateMatrix();
  tile.visible = false;
  const roof = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
  roof.matrixAutoUpdate = false;
  tile.add(roof);
  root.add(tile);
  tile.updateMatrixWorld(true);
  return {scene, root, tile, roof};
}

test('hidden tiles keep roof probes valid and resume child updates on their first visible frame', () => {
  const {scene, tile, roof} = fixture();
  let visits = 0;
  roof.updateMatrixWorld = function (force) {
    visits++;
    THREE.Mesh.prototype.updateMatrixWorld.call(this, force);
  };
  const lamp = new THREE.Object3D();
  lamp.position.x = -40;
  lamp.updateMatrix();
  lamp.matrixAutoUpdate = false;
  const caster = new THREE.Object3D();
  caster.position.x = 6;
  tile.add(lamp, caster);
  scene.updateMatrixWorld();
  assert.equal(visits, 0);
  const ray = new THREE.Raycaster(new THREE.Vector3(50, 5, 0), new THREE.Vector3(0, -1, 0));
  assert.equal(ray.intersectObject(roof)[0].point.y, 1);
  tile.visible = true;
  scene.updateMatrixWorld();
  assert.equal(visits, 1);
  assert.equal(lamp.matrixWorld.elements[12], 10);
  assert.equal(caster.matrixWorld.elements[12], 56);
  caster.position.x = 16;
  scene.updateMatrixWorld();
  assert.equal(caster.matrixWorld.elements[12], 66);
});

test('forced and dirty transforms reach hidden tiles, including automatic updates', () => {
  const {scene, root, tile, roof} = fixture();
  root.position.x = 10;
  root.updateMatrix();
  scene.updateMatrixWorld();
  assert.equal(roof.matrixWorld.elements[12], 60);
  tile.position.x = 30;
  tile.updateMatrix();
  scene.updateMatrixWorld();
  assert.equal(roof.matrixWorld.elements[12], 40);
  roof.position.x = 12;
  roof.updateMatrix();
  scene.updateMatrixWorld(true);
  assert.equal(roof.matrixWorld.elements[12], 52);
  tile.matrixAutoUpdate = true;
  tile.position.x = 40;
  scene.updateMatrixWorld();
  assert.equal(roof.matrixWorld.elements[12], 62);
});
