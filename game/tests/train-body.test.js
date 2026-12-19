import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {buildTrain, carLengths, styleOf} from '../src/train-body.js';

const colours = geometry => {
  const found = new Map(), c = geometry.attributes.color, p = geometry.attributes.position;
  for (let i = 0; i < c.count; i++) {
    const key = [c.getX(i), c.getY(i), c.getZ(i)].map(v => v.toFixed(2)).join(',');
    found.set(key, [...(found.get(key) ?? []), p.getZ(i)]);
  }
  return found;
};

test('the style follows the rule, else the height of the car', () => {
  assert.equal(styleOf({style: 'gtw'}), 'gtw');
  assert.equal(styleOf({height_m: 4.6}), 'dosto');
  assert.equal(styleOf({height_m: 3.9}), 'emu');
  assert.equal(styleOf({style: 'tram', height_m: 3.9}), 'emu', 'an unknown style falls back');
});

test('the cars and the gaps between them add up to the length of the consist', () => {
  for (const consist of [{cars: 6, length_m: 151.9, height_m: 4.6}, {cars: 3, length_m: 54.5, style: 'gtw'}, {cars: 1, length_m: 25}, {cars: 4, length_m: 69.6, style: 'gtw'}]) {
    const {gap, lengths} = carLengths(consist);
    assert.equal(lengths.length, consist.cars);
    assert.ok(Math.abs(lengths.reduce((a, b) => a + b, 0) + gap * (consist.cars - 1) - consist.length_m) < 1e-9);
  }
  const {lengths} = carLengths({cars: 3, length_m: 54.5, style: 'gtw'});
  assert.ok(lengths[1] < lengths[0] * 0.7, 'the middle module of an articulated unit is short');
});

test('a train is its cars, front car first, each with its own length', () => {
  const train = buildTrain({cars: 4, length_m: 100, height_m: 4.6, width_m: 2.8, body: '#f3f3f1', accent: '#eb0000'});
  assert.equal(train.children.length, 4);
  const total = train.children.reduce((a, car) => a + car.userData.length, 0) + train.userData.gap * 3;
  assert.ok(Math.abs(total - 100) < 1e-9);
  assert.equal(train.userData.style, 'dosto');
  train.userData.dispose();
});

test('only the front car has head lights and a destination sign, only the rear car tail lights', () => {
  const train = buildTrain({cars: 3, length_m: 54.5, style: 'gtw', height_m: 3.9, width_m: 2.9});
  const lamps = train.children.map(car => colours(car.children[1].geometry));
  const white = '1.00,0.90,0.67', red = '1.00,0.02,0.01', amber = '1.00,0.42,0.02';
  assert.ok(lamps[0].has(white) && lamps[0].has(amber) && !lamps[0].has(red));
  assert.ok(lamps[2].has(red) && !lamps[2].has(white));
  assert.equal(lamps[1].size, 0, 'the middle car has no lamps');
  assert.ok(lamps[0].get(white).every(z => z > 0), 'the head lights are at the +z end the train runs towards');
  assert.ok(lamps[2].get(red).every(z => z < 0), 'the tail lights are at the other end');
  const single = buildTrain({cars: 1, length_m: 25, height_m: 3.9, width_m: 2.9});
  const both = colours(single.children[0].children[1].geometry);
  assert.ok(both.has(white) && both.has(red), 'a one-car train has both ends');
});

test('the livery colours reach the body', () => {
  const body = train => colours(train.children[0].children[0].geometry);
  const tint = hex => { const c = new THREE.Color(hex); return [c.r, c.g, c.b].map(v => v.toFixed(2)).join(','); };
  const yellow = body(buildTrain({cars: 2, length_m: 40, lower: '#f2c500', door: '#f2c500', style: 'gtw'}));
  assert.ok(yellow.has(tint('#f2c500')), 'a lower band and doors in the skirt colour of the rule');
  const plain = body(buildTrain({cars: 2, length_m: 40, style: 'gtw'}));
  assert.ok(!plain.has(tint('#f2c500')));
});
