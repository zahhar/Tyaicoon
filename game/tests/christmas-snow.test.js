import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {installSnowCover, patchSnow, snowCover} from '../src/christmas/snow-cover.js';
import {applyMood, mix, mood} from '../src/christmas/mood.js';
import {remember, wanted} from '../src/christmas/state.js';

const fragment = 'void main() {\n  #include <emissivemap_fragment>\n  #include <opaque_fragment>\n}';

test('the snow patch adds one uniform and one block after the emissive chunk, and only once', () => {
  const shader = {fragmentShader: fragment, uniforms: {}};
  assert.equal(patchSnow(shader), true);
  assert.ok(shader.uniforms.uSnowCover === snowCover, 'the amount is the shared uniform');
  assert.match(shader.fragmentShader, /^uniform float uSnowCover;/);
  assert.ok(shader.fragmentShader.indexOf('snowFacing') > shader.fragmentShader.indexOf('#include <emissivemap_fragment>'));
  const once = shader.fragmentShader;
  assert.equal(patchSnow(shader), false);
  assert.equal(shader.fragmentShader, once);
  assert.equal(patchSnow({fragmentShader: 'void main() {}', uniforms: {}}), false, 'a shader without the chunk is left alone');
});

test('a surface keeps a share of the snow set by material.userData.snow', () => {
  const full = {fragmentShader: fragment, uniforms: {}}, plowed = {fragmentShader: fragment, uniforms: {}};
  patchSnow(full, 1);
  patchSnow(plowed, 0.25);
  assert.match(full.fragmentShader, /uSnowCover \* 1\.000/);
  assert.match(plowed.fragmentShader, /uSnowCover \* 0\.250/);
});

test('every material compiles its own hook and then the snow patch, with a key that tells them apart', () => {
  installSnowCover();
  const plain = new THREE.MeshStandardMaterial();
  const custom = new THREE.MeshStandardMaterial();
  let ran = 0;
  custom.onBeforeCompile = shader => { ran++; shader.fragmentShader += '\n// custom'; };
  const a = {fragmentShader: fragment, uniforms: {}}, b = {fragmentShader: fragment, uniforms: {}};
  plain.onBeforeCompile(a, null);
  custom.onBeforeCompile(b, null);
  assert.match(a.fragmentShader, /snowFacing/);
  assert.match(b.fragmentShader, /snowFacing/);
  assert.match(b.fragmentShader, /\/\/ custom/);
  assert.equal(ran, 1);
  assert.notEqual(plain.customProgramCacheKey(), custom.customProgramCacheKey());
  const road = new THREE.MeshStandardMaterial();
  road.userData.snow = 0.2;
  assert.notEqual(plain.customProgramCacheKey(), road.customProgramCacheKey(), 'a different snow share is a different program');
});

test('a material that copies another material\'s hook is patched once', () => {
  const source = new THREE.MeshStandardMaterial();
  source.onBeforeCompile = shader => { shader.fragmentShader += '\n// source'; };
  const copy = new THREE.MeshStandardMaterial();
  copy.onBeforeCompile = source.onBeforeCompile;
  const shader = {fragmentShader: fragment, uniforms: {}};
  copy.onBeforeCompile(shader, null);
  assert.equal(shader.fragmentShader.match(/uniform float uSnowCover;/g).length, 1);
  assert.equal(shader.fragmentShader.match(/float snowFacing/g).length, 1);
});

test('the mood cools the day sky, deepens the dusk, and leaves everything alone when off', () => {
  const light = () => ({background: 0xf0f4ff, night: 0, hemisphere: {sky: 0xaabbff, ground: 0x444444, intensity: 1}, sunLight: {color: 0xffffff, intensity: 2}});
  mood.amount = 0;
  assert.deepEqual(applyMood(light()), light());
  mood.amount = 1;
  const day = applyMood(light());
  assert.notEqual(day.background, 0xf0f4ff);
  assert.ok(day.hemisphere.intensity > 1);
  assert.ok(day.sunLight.intensity < 2, 'a softer sun');
  assert.ok((day.hemisphere.ground & 255) > 0x44, 'snow lightens the ground bounce');
  const dusk = applyMood({...light(), night: 1});
  assert.ok(((dusk.background >> 16) & 255) < ((day.background >> 16) & 255), 'the night keeps a darker, bluer sky');
  assert.equal(mood.night, 1);
  mood.amount = 0;
});

test('colours mix channel by channel', () => {
  assert.equal(mix(0x000000, 0xffffff, 0.5), 0x808080);
  assert.equal(mix(0xff0000, 0x0000ff, 0), 0xff0000);
  assert.equal(mix(0xff0000, 0x0000ff, 2), 0x0000ff);
});

test('the mode comes from ?christmas first, then from the session', () => {
  const storage = new Map();
  const fake = {getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value)};
  assert.equal(wanted('', fake), false);
  remember(true, fake);
  assert.equal(wanted('', fake), true);
  assert.equal(wanted('?christmas=0', fake), false, 'the address wins');
  remember(false, fake);
  assert.equal(wanted('?christmas=1', fake), true);
  assert.equal(wanted('?theme=winter', fake), true, 'the winter theme by name');
  assert.equal(wanted('?theme=default', {getItem: () => '1'}), false, 'the address wins over the remembered choice');
  assert.equal(wanted('?christmas=0&theme=winter', fake), false);
  assert.equal(wanted('', fake), false);
  assert.equal(wanted('', {getItem() { throw new Error('storage is off'); }}), false);
});
