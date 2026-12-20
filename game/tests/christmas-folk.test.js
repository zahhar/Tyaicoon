import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createFolk, person} from '../src/christmas/folk.js';

const flat = () => 2;

test('a person is one mesh of vertex colours, children smaller than adults', () => {
  const adult = person({scale: 1}), child = person({scale: 0.66});
  assert.ok(adult.geometry.getAttribute('color').count > 100);
  assert.ok(child.scale.x < adult.scale.x);
});

test('a rink gets skaters in proportion to its ice, a shovelling lane, a snowman crew and carol singers get their people', () => {
  const scene = new THREE.Scene(), folk = createFolk({scene});
  const small = folk.build({rinks: [{x: 0, y: 0, z: 0, rx: 9, rz: 5.5}], places: [], elevation: flat});
  const large = folk.build({rinks: [{x: 0, y: 0, z: 0, rx: 22, rz: 12}], places: [], elevation: flat});
  assert.ok(small.skaters >= 4 && large.skaters > small.skaters && large.skaters <= 16);
  const stats = folk.build({rinks: [], elevation: flat, places: [{activity: 'shovel', x: 10, z: 10}, {activity: 'snowman', x: -10, z: 5}, {activity: 'carol', x: 4, z: -8}]});
  assert.equal(stats.activities, 3);
  assert.deepEqual(folk.actors.map(a => a.kind).sort(), ['carol', 'carol', 'carol', 'carol', 'carol', 'shovel', 'snowman']);
  folk.setVisible(true);
  folk.update(5000, flat);
  const shoveler = folk.actors.find(a => a.kind === 'shovel');
  assert.ok(Math.abs(shoveler.object.position.x - 10) <= 2.3 + 1e-9, 'the shoveller works along a short lane');
  folk.build({rinks: [], places: [], elevation: flat});
  assert.equal(folk.count, 0, 'a new build leaves nothing of the old people');
  folk.dispose();
});

test('skaters stay on the ice', () => {
  const folk = createFolk({scene: new THREE.Scene()});
  folk.build({rinks: [{x: 5, y: 1, z: -3, rx: 20, rz: 10}], places: [], elevation: flat});
  for (const t of [0, 3000, 17000, 90000]) {
    folk.update(t, flat);
    for (const a of folk.actors) {
      const dx = (a.object.position.x - 5) / 20, dz = (a.object.position.z + 3) / 10;
      assert.ok(dx * dx + dz * dz <= 1, `at ${t} ms a skater is outside the ice`);
    }
  }
});
