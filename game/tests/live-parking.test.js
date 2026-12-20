import assert from 'node:assert/strict';
import test from 'node:test';
import {readHouse, tone} from '../src/live/parking.js';

const body = {herrenacker: {name: 'Herrenacker', kurzparker: {kapazitaet: 294, belegt: 49, frei: 245, belegtProzent: 17, freiProzent: 83}},
  schifflaende: {name: 'Schifflände', kurzparker: {kapazitaet: 54, belegt: 54, frei: 0}}, broken: {name: 'x', kurzparker: {kapazitaet: 0}}};

test('the free places of a house are read from the operator\'s answer', () => {
  assert.deepEqual(readHouse(body, 'herrenacker'), {name: 'Herrenacker', capacity: 294, free: 245, occupied: 49, freePercent: 83, occupiedPercent: 17});
  const full = readHouse(body, 'schifflaende');
  assert.equal(full.free, 0);
  assert.equal(full.occupiedPercent, 100);
});

test('an answer without figures for a house, or without a capacity, gives none', () => {
  assert.equal(readHouse(body, 'bahnhof'), null);
  assert.equal(readHouse(body, 'broken'), null);
  assert.equal(readHouse(null, 'herrenacker'), null);
  assert.equal(readHouse({a: {kurzparker: {kapazitaet: 10}}}, 'a'), null, 'no free and no occupied count');
});

test('a house with only its occupied count has the rest free, and the free count stays within the capacity', () => {
  assert.equal(readHouse({a: {kurzparker: {kapazitaet: 100, belegt: 30}}}, 'a').free, 70);
  assert.equal(readHouse({a: {kurzparker: {kapazitaet: 100, frei: 400}}}, 'a').free, 100);
  assert.equal(readHouse({a: {kurzparker: {kapazitaet: 100, frei: -5}}}, 'a').free, 0);
});

test('the tone says how roomy a house is', () => {
  assert.equal(tone({free: 245, freePercent: 83}), 'roomy');
  assert.equal(tone({free: 30, freePercent: 30}), 'busy');
  assert.equal(tone({free: 5, freePercent: 9}), 'tight');
  assert.equal(tone({free: 0, freePercent: 0}), 'full');
});
