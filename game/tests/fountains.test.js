import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {installFountains} from '../src/fountains.js';

const model = {
  project: ([lon, lat]) => [lon * 100, lat * 100],
  elevation: () => 0,
};
const basin = {
  type: 'Feature', id: 'basin-a', properties: {kind: 'fountain', structure: 'fountain-basin', basin_material: 'granite'},
  geometry: {type: 'Polygon', coordinates: [[[0, 0], [.04, 0], [.04, .04], [0, .04], [0, 0]]]},
};
const layer = {type: 'FeatureCollection', version: 1, features: [basin]};

test('fountain basin keeps its horizontal footprint and dry seasonal state', () => {
  const scene = new THREE.Scene();
  const result = installFountains(layer, model, scene);
  assert.ok(result);
  const bowl = result.pickable[0];
  bowl.geometry.computeBoundingBox();
  assert.ok(bowl.geometry.boundingBox.max.x - bowl.geometry.boundingBox.min.x > 3.9);
  assert.ok(bowl.geometry.boundingBox.max.z - bowl.geometry.boundingBox.min.z > 3.9);
  assert.equal(result.pickable[1].visible, false, 'water should be off at the survey date');
});

test('summer preview renders a rotated 4 by 10 flush nozzle grid', () => {
  const interactive = {type: 'FeatureCollection', version: 1, features: [{
    ...basin, id: 'lukiskes', properties: {...basin.properties, family: 'interactive_jets', render: {jet_grid: [4, 10], footprint_m: [10, 21.536], max_jet_height_m: 3}},
    geometry: {type: 'Polygon', coordinates: [[[0, .02], [.02, .04], [.04, .02], [.02, 0], [0, .02]]]},
  }]};
  const scene = new THREE.Scene();
  const result = installFountains(interactive, model, scene, {summer: true});
  const [nozzles, plumes] = result.pickable.filter(mesh => mesh.isInstancedMesh);
  assert.equal(nozzles.count, 40);
  assert.equal(plumes.count, 40);
  for (let i = 0; i < nozzles.count; i++) {
    const matrix = new THREE.Matrix4(); nozzles.getMatrixAt(i, matrix);
    const x = matrix.elements[12], z = matrix.elements[14];
    assert.ok(Math.abs(x) + Math.abs(z) < 2.8, 'nozzle should stay inside the diamond basin');
  }
  const camera = {position: new THREE.Vector3(2, 1, 2)};
  assert.equal(result.tick(1000, camera), true);
  const a = new THREE.Matrix4(), b = new THREE.Matrix4();
  plumes.getMatrixAt(0, a);
  result.tick(1420, camera);
  plumes.getMatrixAt(0, b);
  assert.notEqual(a.elements[5], b.elements[5], 'summer jet height should change over time');
});

test('point fountains receive a compact basin treatment', () => {
  const scene = new THREE.Scene();
  const pointLayer = {type: 'FeatureCollection', version: 1, features: [{
    type: 'Feature', id: 'point-a', properties: {kind: 'fountain', structure: 'fountain-basin', radius_m: 3},
    geometry: {type: 'Point', coordinates: [.2, .2]},
  }]};
  const result = installFountains(pointLayer, model, scene);
  assert.ok(result.pickable.length >= 2);
  assert.equal(result.pickable[1].visible, false);
});

test('water jet points stay absent at the survey date and use the supplied water level in summer', () => {
  const pointLayer = {type: 'FeatureCollection', version: 1, features: [{
    type: 'Feature', id: 'jet-a', properties: {kind: 'fountain', structure: 'fountain-basin', family: 'water_jet'},
    geometry: {type: 'Point', coordinates: [.2, .2]},
  }]};
  const winterScene = new THREE.Scene();
  const winter = installFountains(pointLayer, model, winterScene);
  assert.equal(winter.pickable.length, 0);
  const summerScene = new THREE.Scene();
  let ground = 0;
  const summer = installFountains(pointLayer, {...model, elevation: () => ground}, summerScene, {summer: true, waterElevation: () => 4});
  assert.equal(summer.pickable.length, 1, 'only a seasonal plume should be created');
  const plume = summer.pickable[0];
  assert.equal(plume.count, 1);
  const matrix = new THREE.Matrix4(); plume.getMatrixAt(0, matrix);
  assert.ok(Math.abs(matrix.elements[13] - 4.425) < .001, 'plume should start at the supplied water surface');
  ground = 3;
  summer.tick(2000);
  assert.equal(summer.pickable.length, 1);
  const loaded = summer.pickable[0];
  loaded.getMatrixAt(0, matrix);
  assert.ok(Math.abs(loaded.parent.position.y + matrix.elements[13] - 4.425) < .001);

});

test('Opera cascade retains four broad stone steps while seasonal sheets stay dry in winter', () => {
  const feature = {...basin, id: 'opera', properties: {...basin.properties, family: 'stepped_cascade', basin_material: 'pink granite'},
    geometry: {type: 'Polygon', coordinates: [[[0, 0], [.12, .08], [.10, .10], [-.02, .02], [0, 0]]]}};
  const scene = new THREE.Scene();
  const result = installFountains({type: 'FeatureCollection', version: 1, features: [feature]}, model, scene);
  const solid = result.pickable.filter(mesh => mesh.geometry.type === 'BoxGeometry' && mesh.visible);
  const wet = result.pickable.filter(mesh => mesh.geometry.type === 'BoxGeometry' && !mesh.visible);
  assert.equal(solid.length, 12, 'four treads with raised sides');
  assert.equal(wet.length, 8, 'each tread has a surface and a fall');
  assert.ok(solid.every(mesh => mesh.geometry.parameters.depth < 5));
});

test('Town Hall tiered bowl keeps its raised stone silhouette and seasonal water', () => {
  const feature = {...basin, id: 'town-hall', properties: {...basin.properties, family: 'tiered_bowl', render: {footprint_m: [16, 14]}},
    geometry: {type: 'Point', coordinates: [.2, .2]}};
  const scene = new THREE.Scene();
  const result = installFountains({type: 'FeatureCollection', version: 1, features: [feature]}, model, scene);
  const cylinders = result.pickable.filter(mesh => mesh.geometry.type === 'CylinderGeometry');
  assert.ok(cylinders.some(mesh => mesh.position.y > 1), 'upper bowl should rise above the plaza');
  assert.ok(cylinders.some(mesh => mesh.geometry.parameters.height === .035 && !mesh.visible), 'bowl water should be seasonal');
  const jets = result.pickable.find(mesh => mesh.isInstancedMesh);
  assert.equal(jets.count, 9);
});

test('streamed terrain reshapes a sloping basin and replaces its pick targets', () => {
  let slope = 0;
  const terrain = {...model, elevation: (x, z) => 2 + slope * x};
  const result = installFountains(layer, terrain, new THREE.Scene(), {summer: true});
  const first = result.pickable[0], count = result.pickable.length;
  const height = first.geometry.attributes.position.getY(0);
  slope = .5;
  result.tick(2000);
  assert.equal(result.pickable.length, count);
  assert.equal(first.parent.parent, null);
  assert.ok(result.pickable[0].geometry.attributes.position.getY(0) > height);
});

test('a fountain measures its ground again only after the terrain changed', () => {
  let slope = 0, queries = 0;
  const terrain = {...model, elevation: (x, z) => { queries++; return 2 + slope * x; }};
  const result = installFountains(layer, terrain, new THREE.Scene(), {summer: true});
  result.tick(2000);
  const measured = queries;
  slope = .5;
  result.tick(3500);
  result.tick(5000);
  assert.equal(queries, measured, 'no elevation queries while nothing arrived');
  const first = result.pickable[0], height = first.geometry.attributes.position.getY(0);
  result.terrainChanged();
  result.tick(6500);
  assert.ok(queries > measured);
  assert.ok(result.pickable[0].geometry.attributes.position.getY(0) > height, 'the basin follows the new ground');
});

test('a still camera can ask for animated fountain frames less often', () => {
  const result = installFountains(layer, model, new THREE.Scene(), {summer: true});
  const camera = {position: new THREE.Vector3(2, 1, 2)};
  result.tick(1000, camera);
  assert.equal(result.tick(1060, camera, 100), false, 'within the interval');
  assert.equal(result.tick(1110, camera, 100), true);
});

test('a base whose heights arrive after a fountain tick still re-grounds the basin (Survey fountain presets)', async () => {
  // The order of a Survey fountain preset outside the detailed tiles: the base's elevation callback is installed, a
  // fountain tick measures the ground before the heights arrive, then the heights arrive.
  const {remeasureOnBase} = await import('../src/fountains.js');
  let slope = 0, arrive;
  const terrain = {...model, elevation: (x, z) => 2 + slope * x};
  const result = installFountains(layer, terrain, new THREE.Scene(), {summer: true});
  result.tick(1000);
  const ready = new Promise(resolve => { arrive = resolve; });
  remeasureOnBase(() => result, ready);
  result.tick(2500);                     // measured with the old ground
  const before = result.pickable[0].geometry.attributes.position.getY(0);
  slope = .5; arrive();                  // the heights arrive
  await ready; await Promise.resolve();
  result.tick(4000);
  assert.ok(result.pickable[0].geometry.attributes.position.getY(0) > before, 'the basin follows the arrived heights');
  // Without the call on arrival the basin would keep the old ground.
  const stale = installFountains(layer, terrain, new THREE.Scene(), {summer: true});
  slope = 0; stale.tick(1000); stale.terrainChanged(); stale.tick(2500);
  const kept = stale.pickable[0].geometry.attributes.position.getY(0);
  slope = .5; stale.tick(4000);
  assert.equal(stale.pickable[0].geometry.attributes.position.getY(0), kept);
});
