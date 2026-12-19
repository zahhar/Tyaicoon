import assert from 'node:assert/strict';
import test from 'node:test';
import {bridgeFootprints, railUnderpasses, underAt, underHeight, underProfile} from '../src/rail-underpass.js';

// A fictional junction: the track runs north-south along x = 0 at height 3 m; a road bridge runs east-west across it at z = 0,
// 8 m wide, and the ground model holds the bridge deck at 10 m for 20 m either side of the road (a hump).
const ground = (x, z) => (Math.abs(z) < 20 ? 10 : 3);
const project = ([x, z]) => [x, z];
const road = {id: 'deck', properties: {kind: 'bridge', width: 8}, geometry: {type: 'LineString', coordinates: [[-30, 0], [30, 0]]}};
const track = (id, coordinates, extra = {}) => ({id, properties: {kind: 'rail', ...extra}, geometry: {type: 'LineString', coordinates}});
// the way is split at the bridge, as OSM splits it: this one starts inside the hump
const north = track('north', [[0, 5], [0, -60]]);
const south = track('south', [[0, 60], [0, -5]]);

test('a bridge footprint is its way plus a margin', () => {
  const [one] = bridgeFootprints([road, track('x', [[0, 0], [0, 1]])], project);
  assert.equal(one.half, 4 + 2.5);
  assert.equal(bridgeFootprints([{...road, properties: {kind: 'bridge', tunnel: true}}], project).length, 0);
});

test('a track under a deck keeps the level it has beside the hump, even when its way starts inside the hump', () => {
  const ways = railUnderpasses([road, north, south], project, ground);
  assert.equal(ways.length, 2);
  for (const way of ways) for (const run of way.runs) assert.equal(run.y0, 3);
  const [first] = ways.find(w => w.id === 'north').runs;
  assert.equal(first.from, 0);
  assert.ok(first.to > 0);
});

test('under the bridge the height is the track level, never above the ground; beside it the ground', () => {
  const ways = railUnderpasses([road, north, south], project, ground);
  const way = ways.find(w => w.id === 'north');
  assert.equal(underHeight(way, 2, ground(0, 3)), 3);
  assert.equal(underHeight(way, 2, 1), 1, 'never above the ground');
  assert.equal(underHeight(way, 40, 3), null);
  const profile = underProfile(way, ground);
  assert.equal(profile(0, 3), 3);
  assert.equal(profile(0, -50), 3, 'beyond the hump the ground and the track level agree');
  assert.equal(underAt(ways, 0, 3, ground), 3);
  assert.equal(underAt(ways, 9, 3, ground), null, 'a train far from the way');
});

test('no hump, no underpass: a track under a bridge over level ground is left alone', () => {
  assert.equal(railUnderpasses([road, north, south], project, () => 3).length, 0);
  assert.equal(railUnderpasses([north, south], project, ground).length, 0, 'no bridge');
  assert.equal(railUnderpasses([road, track('on', [[0, 60], [0, -60]], {bridge: true})], project, ground).length, 0, 'a rail bridge is not an underpass');
});
