import assert from 'node:assert/strict';
import test from 'node:test';
import {deckAt, deckLevel, deckTriangles, hull, isRailBridge, railBridges} from '../src/rail-bridge.js';

// A fictional cutting: the ground is 10 m high everywhere except a trench 5 m deep along x in [-8, 8] (the road under the
// bridge, which runs east-west), with the tracks north-south at z, 4 m apart.
const ground = (x, z) => (Math.abs(z) < 8 ? 5 : 10);
const project = ([lon, lat]) => [lon, lat];
const rail = (id, points, extra = {}) => ({id, properties: {kind: 'rail', bridge: true, ...extra}, geometry: {type: 'LineString', coordinates: points}});

test('only a rail way mapped as a bridge counts', () => {
  assert.ok(isRailBridge(rail('a', [[0, -12], [0, 12]])));
  assert.ok(!isRailBridge(rail('a', [[0, -12], [0, 12]], {bridge: false})));
  assert.ok(!isRailBridge(rail('a', [[0, -12], [0, 12]], {kind: 'road'})));
  assert.ok(!isRailBridge(rail('a', [[0, -12], [0, 12]], {tunnel: true})));
});

test('the deck stands at the level of the track beyond its ends, not at the floor of the cutting', () => {
  assert.equal(deckLevel([[0, -6], [0, 6]], ground), 10, 'ends on the ramp: the probes find the embankment');
  assert.equal(deckLevel([[0, -12], [0, 12]], ground), 10);
  assert.equal(deckLevel([[0, -6], [0, 6]], () => 7), 7);
});

test('ways that touch make one bridge; ways far apart make two', () => {
  const features = [rail('a', [[0, -12], [0, 12]]), rail('b', [[4, -12], [4, 12]]), rail('far', [[80, -12], [80, 12]]),
    {id: 'ballast', properties: {kind: 'rail'}, geometry: {type: 'LineString', coordinates: [[0, 30], [0, 50]]}}];
  const bridges = railBridges(features, project, ground);
  assert.equal(bridges.length, 2);
  const two = bridges.find(b => b.ids.length === 2);
  assert.deepEqual(two.ids.sort(), ['a', 'b']);
  assert.equal(two.level, 10);
  assert.equal(two.hull.length, 4);
});

test('the trains ride the deck level on the ways and the ground elsewhere', () => {
  const bridges = railBridges([rail('a', [[0, -12], [0, 12]])], project, ground);
  assert.equal(deckAt(bridges, 0, 0), 10);
  assert.equal(deckAt(bridges, 2, 5), 10);
  assert.equal(deckAt(bridges, 6, 0), null, 'beside the slab');
  assert.equal(deckAt(bridges, 0, 20), null, 'past its end');
});

test('the deck is a slab with a fascia and an abutment wall where the ground beside it is lower', () => {
  const [bridge] = railBridges([rail('a', [[0, -6], [0, 6]])], project, (x, z) => (Math.abs(z) < 7 ? 5 : 10));
  const {deck, girder} = deckTriangles(bridge, (x, z) => (Math.abs(z) < 7 ? 5 : 10));
  assert.equal(deck.length % 9, 0);
  assert.equal(girder.length % 9, 0);
  assert.ok(deck.length > 0 && girder.length > 0);
  const ys = deck.filter((_, i) => i % 3 === 1);
  assert.ok(Math.max(...ys) > 10.18, 'slab top and parapet above the track level');
  const low = girder.filter((_, i) => i % 3 === 1);
  assert.ok(Math.min(...low) < 10 - 1.1, 'abutment walls reach below the underside');
  const flat = deckTriangles(bridge, () => 10);
  assert.ok(flat.girder.length < girder.length, 'no wall where the ground is level with the deck');
});

test('the hull of scattered points is their convex outline', () => {
  const outline = hull([[0, 0], [4, 0], [4, 4], [0, 4], [2, 2], [1, 1], [3, 0.5]]);
  assert.equal(outline.length, 4);
});
