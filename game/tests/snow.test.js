// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {PerspectiveCamera, ShaderChunk, ShaderLib, UniformsUtils} from 'three';
import {installSnow} from '../src/snow.js';
import {iceCover, weather, setWeather} from '../src/weather.js';
import {dressTheSeason} from '../src/foliage.js';
import {followSeasons} from '../src/season.js';
import {createSharedResources} from '../src/tile-build.js';
import {landCoverMaterial} from '../src/land-cover.js';
import {fadePartner} from '../src/hlod-fade.js';
import {installWater} from '../src/hydrography.js';
import {createImpostorMaterial} from '../src/tree-impostors.js';

function shaderFor(material) {
  const lib = material.isMeshBasicMaterial ? ShaderLib.basic : ShaderLib.standard;
  const shader = {...lib, uniforms: UniformsUtils.clone(lib.uniforms)};
  material.onBeforeCompile(shader);
  return shader;
}

const originalChunks = {...ShaderChunk};

test('zero snow skips the added code and live updates reach already cloned uniforms', () => {
  installSnow();
  installSnow();
  assert.equal(weather.snow, 0);
  for (const kind of ['physical', 'lambert']) {
    const key = `lights_${kind}_fragment`;
    assert.ok(ShaderChunk[key].endsWith(originalChunks[key]));
    const addition = ShaderChunk[key].slice(0, -originalChunks[key].length).trim();
    assert.match(addition, /^#ifndef SNOW_CLEARED\s+if \(cityWeather.snow > 0\.0\) \{[\s\S]+\}\s+#endif$/);
    assert.match(addition, /0\.94 \* smoothstep\(0\.28, 0\.62, up\)/);
    assert.match(addition, /snowPatches\(p, up, sunny\) \* slope/);
    assert.equal(addition.match(/if \(cityWeather.snow/g).length, 1);
  }
  const copies = [ShaderLib.standard, ShaderLib.physical, ShaderLib.lambert].map(lib => UniformsUtils.clone(lib.uniforms));
  for (const snow of [0.2, 1, 0]) {
    setWeather({snow});
    for (const copy of copies) {
      assert.equal(copy.cityWeather.value.snow, snow);
      assert.equal(copy.cityWeather.value.ice, iceCover(snow));
    }
  }
});

test('patches use world metres on terrain and on roofs, including fade twins', () => {
  installSnow();
  const ground = landCoverMaterial({features: []});
  const shared = createSharedResources();
  for (const material of [ground, fadePartner(ground)]) {
    const {vertexShader, fragmentShader} = shaderFor(material);
    assert.match(fragmentShader, /bool clearedApron/);
    assert.match(ShaderChunk.lights_physical_fragment, /if \(clearedApron\) cover = 0.0/);
    assert.ok(vertexShader.includes('groundMetres = (modelMatrix * vec4(position, 1.0)).xz'));
    assert.match(fragmentShader, /#define SNOW_GROUND/);
  }
  const roof = shared.fabric.roof;
  for (const material of [roof, fadePartner(roof)]) {
    assert.doesNotMatch(shaderFor(material).fragmentShader, /#define SNOW_(GROUND|BASE|WATER)/);
  }
  const body = ShaderChunk.lights_physical_fragment;
  assert.ok(body.includes('groundMetres / 3.0'));
  assert.ok(body.includes('(cameraPosition.xz - (vViewPosition * mat3(viewMatrix)).xz) / 3.0'));
  ground.dispose();
  shared.dispose();
});

test('both lighting models threshold two noise scales and fade to even cover at distance', () => {
  installSnow();
  for (const kind of ['physical', 'lambert']) {
    const key = `lights_${kind}_pars_fragment`;
    const mask = ShaderChunk[key].slice(0, -originalChunks[key].length);
    assert.doesNotMatch(mask, /texture|gl_FragCoord/);
    assert.equal(mask.match(/snowNoise\(/g).length, 3); // One definition, two samples.
    assert.ok(mask.includes('if (amount == 1.0 || up < 0.28) return amount'));
    assert.ok(mask.includes('fwidth(p)'));
    assert.ok(mask.includes('0.75 * sunny')); // The sunny side of a roof whitens last.
    assert.ok(mask.includes('smoothstep(-edge, edge, amount - rank)'));
    assert.ok(mask.includes('mix(mask, amount, far * (1.0 - pitched))'));
  }
});

test('street and water treatments survive HLOD fades without changing dry material properties', () => {
  installSnow();
  const shared = createSharedResources();
  const geo = kind => shared.material('geo:' + kind, {color: '#607080'});
  const street = shared.streetMaterials('main');
  for (const mat of [street('asphalt'), street('stone'), street('marking'), street('transit'),
    street('cyclePavers'), geo('road'), geo('bridge')]) {
    assert.match(shaderFor(fadePartner(mat)).fragmentShader, /#define SNOW_CLEARED/);
    assert.ok(mat.roughness <= 1);
  }
  const water = shaderFor(fadePartner(geo('water')));
  assert.equal(water.uniforms.cityWeather.value, weather);
  assert.doesNotMatch(water.fragmentShader, /snowPatches/);
  const lighting = ShaderChunk.lights_physical_fragment;
  assert.match(lighting, /#ifdef SNOW_WATER\s+float cover = cityWeather\.ice;/);
  assert.ok(lighting.includes('mix(cover, cityWeather.ice, painted.y)'));
  assert.match(water.fragmentShader, /cityWeather\.ice/);
  const lake = {properties: {role: 'surface'}, geometry: {coordinates: [[[0,0],[1,0],[1,1],[0,0]]]}};
  const layer = installWater({version: 1, features: [lake]}, {project: p => p, elevation: () => 0}, {add() {}}, 0, false);
  const surface = layer.pickable[0].material;
  assert.equal(surface.roughness, 0.47);
  assert.match(shaderFor(surface).fragmentShader, /#define SNOW_WATER/);
  assert.match(shaderFor(surface).fragmentShader, /detail\*=1\.-cityWeather\.ice/);
  const camera = new PerspectiveCamera();
  camera.position.set(0, 3, 3);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  setWeather({snow: 0.5});
  assert.equal(layer.tick(-50, camera), true);
  setWeather({snow: 1});
  assert.equal(layer.tick(0, camera), false);
  setWeather({snow: 0});
  assert.equal(layer.tick(50, camera), true);
  shared.dispose();
});

test('seasonal grass is live on cloned uniforms and bypassed on summer and winter days', () => {
  installSnow();
  dressTheSeason();
  dressTheSeason();
  const {cityGrass} = UniformsUtils.clone(ShaderLib.standard.uniforms);
  const show = followSeasons(new URLSearchParams());
  show('2026-04-20');
  assert.ok(cityGrass.value.tint < 0);
  show('2026-10-14');
  assert.equal(cityGrass.value.tint, 1);
  for (const date of ['2026-01-20', '2026-07-14']) {
    show(date);
    assert.ok(cityGrass.value.tint === 0);
  }
  assert.equal(ShaderChunk.lights_physical_fragment.match(/if \(cityGrass.tint != 0.0\)/g).length, 1);
});

test('fabric colour and tree impostor normals are resolved before snow', () => {
  installSnow();
  const shared = createSharedResources();
  const tree = createImpostorMaterial({forms: {tree: {offset: [0,0], frame: [1,1]}},
    layout: {views: 1, width: 1, height: 1}}, 'tree');
  for (const [material, hook] of [[shared.fabric.roof, 'texture( fabricMap'], [tree, 'normal = normalize(vImpNormalMatrix']]) {
    const {fragmentShader, uniforms} = shaderFor(fadePartner(material));
    assert.equal(uniforms.cityWeather.value, weather);
    assert.ok(fragmentShader.includes(hook) && fragmentShader.indexOf(hook) < fragmentShader.indexOf('#include <lights_physical_fragment>'));
    assert.doesNotMatch(fragmentShader, /#define SNOW_CLEARED/);
  }
  shared.dispose();
});
