import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {computeTile, indexOutput, transferables} from '../src/geometry.js';
import {createSharedResources, makeTile, tileInfo} from '../src/tile-build.js';
import {expandIndexed} from '../src/geometry-optimize.js';
import {fadePartner} from '../src/hlod-fade.js';
import {createTileLighting} from '../src/tile-lighting.js';

const manifest = {version: 3, origin: [0, 0], tile_size_m: 500, bbox: [0, -0.005, 0.005, 0]};
const info = tileInfo(manifest);
function path(surface, i) {
  const y = -(i + 1) * 0.0002;
  return {id: 'way-' + i, geometry: {type: 'LineString', coordinates: [[0.0002, y], [0.001, y]]},
    properties: {kind: 'path', width: 2, surface}};
}
const tile = {version: 3, column: 0, row: 0, bbox: manifest.bbox, buildings: [],
  geography: ['grass', 'paving_stones', 'sand', 'ground', 'dirt'].map(path)};

test('only streamed tiles with multiple untextured finishes batch their paths', () => {
  const mixed = computeTile(tile, info);
  const plain = computeTile(tile, {...info, mergeUnpaved: false});
  assert.deepEqual(mixed.street.surfaces.map(s => s.kind), ['unpaved', 'pavement']);
  assert.deepEqual(mixed.street.surfaces[1], plain.street.surfaces[1]);
  assert.deepEqual(computeTile({...tile, v1: true}, info).street.surfaces.map(s => s.kind), ['lawn', 'pavement', 'sand', 'earth']);
  const one = {...tile, geography: tile.geography.slice(3)};
  assert.deepEqual(computeTile(one, info), computeTile(one, {...info, mergeUnpaved: false}));
});

test('indexed leaves and parents retain positions, normals, linear colours and feature boundaries', () => {
  const plain = computeTile(tile, {...info, mergeUnpaved: false, indexed: false});
  const parts = plain.street.surfaces.filter(s => s.kind !== 'pavement');
  const shared = createSharedResources(manifest);
  for (const level of [0, 1]) {
    const result = computeTile(tile, {...info, level});
    if (level) indexOutput(result, info);
    const mixed = result.street.surfaces[0];
    assert.ok(mixed.geometry.index);
    assert.deepEqual([...mixed.features], parts.flatMap(p => [...p.features]));
    assert.equal(mixed.vertexEnds.at(-1), mixed.geometry.attributes.position.array.length / 3);
    const attributes = expandIndexed(mixed.geometry.attributes, mixed.geometry.index);
    assert.equal(attributes.uv, undefined);
    let offset = 0, entry = 0;
    for (const part of parts) {
      const expected = part.geometry.attributes;
      const end = offset + expected.position.array.length;
      for (const key of ['position', 'normal']) assert.deepEqual(attributes[key].array.subarray(offset, end), expected[key].array);
      const colour = shared.streetMaterials('main')(part.kind).color.toArray().map(Math.fround);
      for (let i = offset; i < end; i++) assert.equal(attributes.color.array[i], colour[i % 3]);
      for (const count of part.ends) assert.equal(mixed.ends[entry++], count + offset / 9);
      offset = end;
    }
  }
  shared.dispose();
});

test('merged paths keep snow, lighting, fade and raycasting after transfer and upload', () => {
  const result = computeTile(tile, info);
  const received = structuredClone(result, {transfer: [...transferables(result)]});
  const shared = createSharedResources(manifest);
  const made = makeTile(received, tile, shared);
  const city = createTileLighting({frame: {width: 500, depth: 500}, manifest, model: {project: xy => xy, elevation: () => 0}});
  const record = {key: 'paths', square: [0, 0, 500, 500], render: {}, result: made};
  city.add(record);
  const mesh = made.streetMeshes[0];
  assert.ok(mesh.receiveShadow);
  for (const material of [mesh.material, fadePartner(mesh.material)]) {
    const shader = {...THREE.ShaderLib.standard, uniforms: {}};
    material.onBeforeCompile(shader);
    assert.ok(material.vertexColors);
    assert.equal(material.color.getHex(), 0xffffff);
    assert.equal(material.map, null);
    assert.equal(material.polygonOffset, false);
    assert.match(shader.fragmentShader, /#define SNOW_CLEARED/);
    assert.ok(shader.uniforms.streetIrradiance);
  }
  const {color, normal} = mesh.geometry.attributes;
  color.onUploadCallback();
  normal.onUploadCallback();
  assert.equal(color.array.length, 3);
  for (const i of [0, 2, 3, 4]) {
    const origin = mesh.localToWorld(new THREE.Vector3(50, 20, (i + 1) * 0.0002 * 111132));
    const hit = new THREE.Raycaster(origin, new THREE.Vector3(0, -1, 0)).intersectObject(mesh)[0];
    assert.equal(mesh.userData.featureAt(hit), tile.geography[i]);
  }
  city.remove(record);
  made.dispose();
  shared.dispose();
});
