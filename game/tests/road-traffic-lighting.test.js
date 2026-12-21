import assert from 'node:assert/strict';
import test from 'node:test';
import {Color, Matrix4, Scene} from 'three';
import {blendTailColor, duskTrafficLighting, trafficLampPoints} from '../src/road-traffic-lighting.js';
import {createTrafficLod} from '../src/traffic-lod.js';

test('near vehicle lamps ramp smoothly through dusk and stay bounded', () => {
  const day = duskTrafficLighting(8), dusk = duskTrafficLighting(-1), night = duskTrafficLighting(-8);
  assert.equal(day.dusk, 0);
  assert.equal(day.headIntensity, .25);
  assert.equal(day.tailIntensity, .12);
  assert.ok(dusk.dusk > 0 && dusk.dusk < 1);
  assert.ok(dusk.headIntensity > day.headIntensity && dusk.headIntensity < night.headIntensity);
  assert.ok(dusk.tailIntensity > day.tailIntensity && dusk.tailIntensity < night.tailIntensity);
  assert.equal(night.dusk, 1);
  assert.equal(night.headIntensity, 2);
  assert.equal(night.tailIntensity, .95);
  assert.equal(duskTrafficLighting(-1).dusk, dusk.dusk);
});

test('tail lamps retain a red appearance and brighten continuously', () => {
  const day = blendTailColor(new Color(), 0), dusk = blendTailColor(new Color(), .5), night = blendTailColor(new Color(), 1);
  assert.ok(day.r > day.g && day.g > day.b);
  assert.ok(dusk.r > dusk.g && dusk.g > dusk.b);
  assert.ok(night.r > night.g && night.g > night.b);
  assert.ok(dusk.r > day.r && night.r > dusk.r);
  assert.ok(blendTailColor(new Color(), 4).equals(night));
  assert.ok(blendTailColor(new Color(), -2).equals(day));
});

test('far boxes and specks accept fractional dusk lamp intensity in one instanced mesh', () => {
  const scene = new Scene(), lod = createTrafficLod({scene, capacity: 2});
  const spec = {body: 'sedan', length: 4.7, width: 1.8, height: 1.5};
  lod.begin();
  lod.place({id: 'dusk', spec, matrix: new Matrix4(), paint: '#888', night: .4, braking: false, seconds: 0});
  lod.place({id: 'night-speck', spec, matrix: new Matrix4(), paint: '#888', night: .8, braking: false, seconds: 0, speck: true});
  lod.end();
  const lights = scene.children.map(mesh => Array.from(mesh.geometry.getAttribute('trafficLights').array.slice(0, 4)));
  assert.equal(scene.children.length, 2);
  assert.ok(Math.abs(lights[0][0] - .4) < 1e-6 && Math.abs(lights[0][1]) < 1e-6);
  assert.ok(Math.abs(lights[1][0] - .8) < 1e-6 && Math.abs(lights[1][1]) < 1e-6);
  lod.dispose();
});

test('lamp points rotate with a vehicle, share a bounded draw and clear by day', () => {
  const scene = new Scene(), lamp = trafficLampPoints(scene, 1);
  const object = scene.children[0], matrix = new Matrix4().makeRotationY(Math.PI/2);
  matrix.setPosition(3, 10, 4);
  const car = {length: 4, height: 1.6, width: 2};
  lamp.begin(1);
  const first = lamp.place(matrix, car);
  lamp.place(matrix, car);
  lamp.end();
  assert.equal(object.geometry.drawRange.count, 4);
  const positions = object.geometry.attributes.position;
  assert.ok(positions.getZ(0) < 2 && positions.getZ(3) > 6);
  assert.ok(positions.getX(0) < 3 && positions.getX(1) > 3);
  const x = positions.getX(0);
  lamp.move(first, matrix.clone().setPosition(4,10,4), car);
  lamp.upload();
  assert.ok(Math.abs(positions.getX(0)-x-1)<1e-6);
  assert.equal(object.geometry.drawRange.count, 4);
  assert.ok(object.material.depthTest);
  lamp.begin(0);
  lamp.place(matrix, car);
  lamp.end();
  assert.equal(object.visible, false);
  assert.equal(object.geometry.drawRange.count, 0);
  lamp.dispose();
  assert.equal(scene.children.length, 0);
});
