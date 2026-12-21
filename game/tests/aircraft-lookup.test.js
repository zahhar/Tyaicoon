import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three';
import { createAircraftLayer, lookupAircraft } from '../src/aircraft.js';

test('explicit aliases preserve family size and engine layout', () => {
  const cases = {
    Q400: 'DH8D', DH8C: 'DH8D', B752: 'A321', B753: 'A321',
    B712: 'CRJ9', E295: 'E195', E75L: 'E190', A20N: 'A320S',
    B39M: 'B38M', B789: 'A333', ' a319s ': 'A319S'
  };
  for (const [input, expected] of Object.entries(cases))
    assert.equal(lookupAircraft(input).airframe.type, expected, input);
  for (const input of ['A21garbage', 'B73broken', 'Q400extra', '__proto__', null, 123])
    assert.equal(lookupAircraft(input).airframe.type, 'A320');
  const catalogue = { QZX: { code: 'QZX', name: 'Fictional' } };
  assert.equal(lookupAircraft('Q400', 'qzx', catalogue).livery.code, 'QZX');
});

test('invalid poses leave the last valid instance transform untouched', () => {
  const layer = createAircraftLayer({ atlas: () => new T.Texture() });
  const aircraft = layer.createAircraft('A320', 'QZX');
  const mesh = layer.group.children.find(o => o.isInstancedMesh);
  const matrix = new T.Matrix4();
  const read = () => { mesh.getMatrixAt(0, matrix); return [...matrix.elements]; };
  aircraft.setPose(new T.Vector3(12, 34, 56), .7, .2, -.1);
  const valid = read();
  const version = mesh.instanceMatrix.version;
  for (const args of [
    [], [undefined], [null], [42], ['xyz'], [[]], [[1, 2]],
    [[1, NaN, 3]], [[1, 2, Infinity]], [[1, 2, 1e100]],
    [{ x: 1, y: 2 }], [{ x: '1', y: 2, z: 3 }],
    [[1, 2, 3], NaN], [[1, 2, 3], 0, Infinity],
    [[1, 2, 3], 0, 0, 1e100], [[1, 2, 3], null]
  ]) {
    assert.doesNotThrow(() => aircraft.setPose(...args));
    assert.deepEqual(read(), valid);
    assert.equal(mesh.instanceMatrix.version, version);
  }
  aircraft.setPose(new Float32Array([1, 2, 3]));
  assert.notDeepEqual(read(), valid);
  layer.dispose();
});
