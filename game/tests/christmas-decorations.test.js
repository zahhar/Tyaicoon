import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {createDecorations} from '../src/christmas/decorations.js';

const flat = () => 10;
const span = {a: {x: 0, z: -4, height: 9}, b: {x: 0, z: 4, height: 9}, mid: {x: 0, z: 0}, tangent: [0, 1], length: 8, hang: 6, star: true};

test('a string of lights across a street becomes beads, a cable, a star and a glow for each light', () => {
  const scene = new THREE.Scene();
  const decorations = createDecorations({scene});
  const stats = decorations.build({spans: [span], places: [], elevation: flat, clearAt: () => true});
  assert.equal(stats.spans, 1);
  assert.ok(stats.lights >= 7, 'a bead about every metre, plus the glow of the star');
  assert.equal(stats.stars, 1);
  const kinds = decorations.group.children.map(child => child.constructor.name);
  assert.ok(kinds.includes('LineSegments') && kinds.includes('Points') && kinds.includes('InstancedMesh'));
  decorations.build({spans: [], places: [], elevation: flat});
  assert.equal(decorations.group.children.length, 0, 'a rebuild leaves nothing of the earlier build');
  decorations.dispose();
});

test('a tree, a market and a rink are set out where they fit and left out where they do not', () => {
  const scene = new THREE.Scene();
  const decorations = createDecorations({scene});
  const places = [{kind: 'market', x: 0, z: 0, count: 6, radius_m: 12}, {kind: 'rink', x: 60, z: 0, radius_m: 8, depth_m: 5}];
  const open = decorations.build({spans: [], places, elevation: flat, clearAt: () => true});
  assert.equal(open.trees, 1, 'a market stands around a tree');
  assert.equal(open.stalls, 6);
  assert.equal(open.rinks, 1);
  assert.equal(open.snowmen, 1);
  const blocked = decorations.build({spans: [], places, elevation: flat, clearAt: () => false});
  assert.equal(blocked.stalls, 0);
  assert.equal(blocked.rinks, 0);
  const steep = decorations.build({spans: [], places: [places[1]], elevation: (x, z) => x * 0.5, clearAt: () => true});
  assert.equal(steep.rinks, 0, 'a rink needs level ground');
  decorations.dispose();
});

test('the lamps glow with the night and the group hides with the mode', () => {
  const scene = new THREE.Scene();
  const decorations = createDecorations({scene});
  decorations.build({spans: [span], places: [], elevation: flat});
  const glow = decorations.group.children.find(child => child.isPoints).material;
  decorations.setNight(0);
  assert.equal(glow.uniforms.uNight.value, 0);
  decorations.setNight(1);
  assert.equal(glow.uniforms.uNight.value, 1);
  decorations.setVisible(false);
  assert.equal(decorations.group.visible, false);
  decorations.dispose();
});
