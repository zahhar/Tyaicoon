import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {fieldLattice, lampParts, lightField} from '../src/street-lighting.js';
import {createTileLighting, latticeWindow, sceneLattice} from '../src/tile-lighting.js';
import {packCoarseLamps} from '../src/lamp-transfer.js';

function lamp(id, x = 0, style = 'pendant') {
  return {id, geometry: {coordinates: [x, 0]}, properties: {
    style, height: 12, streetBearing: 45, material: 'concrete',
    heads: [{bearing: 30, kelvin: 3000, role: 'roadway'}, {bearing: 195, mountHeight: 8, kelvin: 4000}],
  }};
}

function tile(key, lamps, dropBelow = 0) {
  const group = new THREE.Group();
  const surface = new THREE.Mesh();
  surface.userData.lightingReceiver = 'ground';
  group.add(surface);
  const lightField = dropBelow ? {pixels: new Uint8Array(4), width: 1, height: 1, rect: [0, 0, 1, 1]} : null;
  return {key, square: [-40, -40, 40, 40], render: {street_lighting: lamps}, result: {group, dropBelow, lightField}};
}

function lighting(project = xy => xy) {
  const model = {project, elevation: () => 0};
  return createTileLighting({frame: {width: 2000, depth: 2000}, manifest: {}, model});
}

test('street receivers skip daylight samples and read a second field only during a repaint', () => {
  const city = lighting(), record = tile('lit', [lamp('post')]);
  const surface = record.result.group.children[0];
  surface.material = new THREE.MeshStandardMaterial();
  city.add(record);
  const shader = {...THREE.ShaderLib.standard, uniforms: {}};
  surface.material.onBeforeCompile(shader);
  assert.match(shader.fragmentShader, /if \(streetPower != 0\.0\) \{[^}]*texture2D\(streetIrradiance,/);
  assert.match(shader.fragmentShader, /if \(streetBlend != 0\.0\) \{[^}]*mix\([^}]*texture2D\(streetIrradianceNext,/);

  const {streetPower, streetBlend, streetIrradiance, streetIrradianceNext} = shader.uniforms;
  assert.equal(streetPower.value, 0);
  assert.equal(city.tick(0), false);
  city.setIntensity(0.25);
  assert.equal(streetPower.value, 0.25);
  city.tick(100);
  const next = streetIrradianceNext.value;
  assert.notEqual(streetIrradiance.value, next);
  assert.equal(streetBlend.value, 0);
  city.tick(250);
  assert.ok(streetBlend.value > 0 && streetBlend.value < 1);
  city.tick(600);
  assert.equal(streetIrradiance.value, next);
  assert.equal(streetBlend.value, 0);
  city.remove(record);
});

test('all lamp styles fall below the one-metre part filter, but half-metre parents keep heads', () => {
  const styles = ['pendant', 'bowl', 'twin-lantern', 'globe-cluster', 'support', 'suspended', 'railing', 'wall'];
  const lamps = styles.map((style, i) => lamp(i, i, style));
  let retained = 0;
  for (const f of lamps) {
    lampParts(f, {project: xy => xy, elevation: () => 0, decks: []}, (_, __, ___, matrix) => {
      const e = matrix.elements;
      const width = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[8], e[9], e[10]));
      assert.ok(width < 1, f.properties.style);
      if (width >= 0.5) retained++;
    }, () => {});
  }
  const near = lighting();
  near.add(tile('near', lamps, 0.5));
  assert.ok(retained > 0);
  assert.equal(near.meshes.reduce((sum, mesh) => sum + mesh.count, 0), retained);
  const far = lighting(() => assert.fail('fixed coarse fields need no lamp projections'));
  far.add(tile('far', lamps, 1));
  assert.equal(far.meshes.length, 0);
});

test('a coarse parent still lights neighbours across tile edges and projects its lamps only once', () => {
  const shared = lamp('edge', 42);
  const lamps = Array.from({length: 256}, (_, i) => lamp(i, 600 + i));
  lamps.push(shared);
  const transfers = new Set();
  const packed = packCoarseLamps(lamps, transfers);
  const received = structuredClone(packed, {transfer: [...transfers]});
  assert.equal(packed.coordinates.byteLength, 0);
  const parent = tile('parent', received, 2);
  parent.square = [400, -100, 1000, 100];
  let projections = 0;
  const city = lighting(xy => { projections++; return xy; });
  const first = tile('first', []), second = tile('second', []);
  second.render.street_lighting_context = [shared];
  city.add(first);
  city.add(parent);
  const decoded = received.rows.at(-1);
  assert.deepEqual(decoded, shared);
  city.add(second);
  assert.equal(received.rows.at(-1), decoded);
  assert.ok(received.rows.slice(0, -1).every(row => typeof row === 'string'));
  assert.equal(projections, lamps.length + 1);
  city.setIntensity(1);
  const reference = lighting();
  const own = tile('own', [shared]);
  reference.add(own);
  reference.setIntensity(1);
  const expected = reference.prepare(own)[0].image.data;
  assert.ok(expected.some(value => value > 0));
  for (const record of [first, second]) assert.deepEqual(city.prepare(record)[0].image.data, expected);
});

test('a tile light field is a window of the whole-scene field: equal texels, same world rectangle', () => {
  const width = 1660, depth = 1612;
  const lattice = fieldLattice(width, depth);
  const whole = lightField(width, depth);
  const window = latticeWindow(lattice, [-200, -150, 300, 350]);
  const part = lightField(width, depth, lattice, window);
  const pools = [[10, 20, 0.4, 19.6, 9.4, [1, 0.8, 0.6], 0.86], [-180, 330, 2.1, 12, 10, [0.9, 0.9, 1], 1], [290, -140, 1, 30, 14, [1, 1, 1], 0.86]];
  for (const pool of pools) { whole.paint(...pool); part.paint(...pool); }
  const [i0, j0, i1, j1] = window;
  const wx = i1 - i0;
  let lit = 0;
  for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) for (let c = 0; c < 4; c++) {
    const a = whole.texture.image.data[(j * lattice.nx + i) * 4 + c], b = part.texture.image.data[((j - j0) * wx + (i - i0)) * 4 + c];
    assert.equal(b, a);
    if (a) lit++;
  }
  assert.ok(lit > 1000);
  // The window rectangle maps texel edges to world metres like the whole field (texel i centre at
  // ((i + 0.5) / nx - 0.5) * width).
  const [x0, z0, sx, sz] = part.rect;
  assert.ok(Math.abs(x0 - (i0 / lattice.nx - 0.5) * width) < 1e-9 && Math.abs(sx - wx / lattice.nx * width) < 1e-9);
  assert.ok(Math.abs(z0 - (j0 / lattice.nz - 0.5) * depth) < 1e-9 && sz > 0);
  assert.deepEqual(whole.rect, [-width / 2, -depth / 2, width, depth]);
});

test('scene lattice: version 1 density for single districts, 1.25 texels per metre for the city', () => {
  const district = sceneLattice({width: 1660, depth: 1612}, {origin_kind: 'scene'});
  assert.deepEqual(district, fieldLattice(1660, 1612));
  const city = sceneLattice({width: 30000, depth: 31000}, {origin_kind: 'city'});
  assert.equal(city.nx, Math.ceil(30000 * 1.25));
});
