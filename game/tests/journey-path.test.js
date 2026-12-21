// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {flightNetwork} from '../src/flight-frame.js';
import {journeyPath} from '../src/journey-path.js';
import {flightAirframe} from '../src/flight-speeds.js';

const rad = Math.PI / 180;
const near = (a, b, tolerance = .001) => assert.ok(Math.abs(a - b) < tolerance, `${a} vs ${b}`);
const heading = (a, degrees) => near(Math.atan2(Math.sin(a - degrees * rad), Math.cos(a - degrees * rad)), 0);
const bounds = [-3200, -3150, 5650, 3950];
const edgeDistance = ({x, z}) => Math.min(Math.abs(x - bounds[0]), Math.abs(x - bounds[2]),
  Math.abs(z - bounds[1]), Math.abs(z - bounds[3]));
const model = flightAirframe('A320');
const mainAxle = (model.mainGear - .5) * model.length;

function airfield() {
  const ends = [
    {designator: '09', threshold: [0, 10], elevation_m: 25, heading_deg: 90},
    {designator: '27', threshold: [2400, 10], elevation_m: 27, heading_deg: 270}
  ];
  return {runways: [{ends, length_m: 2400, width_m: 45}]};
}

test('departure rolls along the runway before climbing to the map edge on the onward bearing', () => {
  const path = journeyPath(airfield(), 'departure', 145, {bounds});
  const t = path.timeline, start = path.sample(0), roll = path.sample(t['takeoff-roll']);
  const rotate = path.sample(t.rotation), lift = path.sample(t.climb), end = path.sample(path.duration);
  assert.equal(path.runway, '09');
  assert.equal(start.phase, 'lineup');
  assert.ok(start.x < roll.x && roll.x < rotate.x && rotate.x < lift.x && lift.x < 2400);
  assert.ok(roll.speed < rotate.speed);
  near(start.y, start.ground);
  near(roll.z, 10);
  near(rotate.z, 10);
  assert.ok(lift.pitch > 0);
  assert.ok(lift.gear > end.gear);
  assert.ok(end.y > lift.y + 100);
  heading(end.heading, 145);
  near(edgeDistance(end), 0, 1);
});

test('arrival approaches from the other airport, lowers gear, flares and slows on the runway', () => {
  const path = journeyPath(airfield(), 'arrival', 145, {bounds});
  const t = path.timeline, approach = path.sample(0), final = path.sample(t.final + .01);
  const flare = path.sample(t.flare + .2), touch = path.sample(t.rollout), stop = path.sample(path.duration);
  assert.equal(path.runway, '27');
  assert.equal(approach.phase, 'inbound');
  heading(approach.heading, 325);
  near(edgeDistance(approach), 0, 1);
  heading(final.heading, 270);
  assert.equal(final.gear, 1);
  assert.ok(approach.gear < final.gear);
  assert.ok(approach.y > final.y && final.y > flare.y);
  assert.ok(touch.pitch > flare.pitch);
  assert.ok(stop.speed < touch.speed / 4);
  assert.ok(touch.x > stop.x && stop.x > 0);
  near(stop.z, 10);
  near(stop.y, stop.ground);
});

test('right-angle and reciprocal journeys sample continuously in either direction', () => {
  const field = airfield();
  // Only 09 has the usable distance, so a reciprocal course needs a full turn.
  field.runways[0].ends[1].displaced_m = 700;
  for (const bearing of [0, 90, 180, 270]) {
    for (const direction of ['departure', 'arrival']) {
      const path = journeyPath(field, direction, bearing, {bounds});
      assert.equal(path.runway, '09');
      const edge = path.sample(direction === 'departure' ? path.duration : 0);
      heading(edge.heading, direction === 'arrival' ? bearing + 180 : bearing);
      assert.deepEqual(path.sample(-1), path.sample(0));
      assert.deepEqual(path.sample(path.duration + 1), path.sample(path.duration));
      for (let t = .001; t < path.duration; t += .001) {
        const a = path.sample(t), b = path.sample(t - .001);
        assert.ok(Math.abs(a.bank) <= 19 * rad);
        assert.ok(a.y - mainAxle * Math.sin(a.pitch) >= a.ground - .001);
        assert.ok(a.x >= bounds[0] - 1 && a.x <= bounds[2] + 1);
        assert.ok(a.z >= bounds[1] - 1 && a.z <= bounds[3] + 1);
        assert.ok(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z) < 10);
        assert.ok(Math.abs(Math.atan2(Math.sin(a.heading - b.heading), Math.cos(a.heading - b.heading))) < .03);
      }
    }
  }
});

test('mapped line-up starts on the hold and joins the runway centerline', () => {
  const {block} = JSON.parse(readFileSync(new URL('../../tests/fixtures/airfield-network-vectors.json', import.meta.url)));
  const network = flightNetwork(block, block.airfields[0].id);
  const path = journeyPath(network, 'departure', 270);
  const end = network.runways[0].ends.find(row => row.designator === '27');
  const hold = network.holdFor(network.runways[0].id, end.designator);
  const out = {};
  assert.equal(path.sample(0, out), out);
  near(out.x, network.nodes[hold.node][0]);
  near(out.z, network.nodes[hold.node][1]);
  heading(path.sample(path.timeline['takeoff-roll']).heading, 270);
});

const velocity = (before, after, dt) => ['x', 'y', 'z'].map(key => (after[key] - before[key]) / dt);
const angularRate = (before, after, key, dt) => {
  const change = after[key] - before[key];
  return Math.atan2(Math.sin(change), Math.cos(change)) / (dt * rad);
};

test('line-up reaches the runway with matching position velocity and heading rate', () => {
  const {block} = JSON.parse(readFileSync(new URL('../../tests/fixtures/airfield-network-vectors.json', import.meta.url)));
  const network = flightNetwork(block, block.airfields[0].id);
  const path = journeyPath(network, 'departure', 278);
  const joint = path.timeline['takeoff-roll'], dt = .001;
  const before = path.sample(joint - dt), at = path.sample(joint), after = path.sample(joint + dt);
  for (const [i, v] of velocity(before, at, dt).entries())
    near(v, velocity(at, after, dt)[i], .02);
  near(angularRate(before, at, 'heading', dt), angularRate(at, after, 'heading', dt), .01);
  for (let t = dt; t < joint; t += dt)
    assert.ok(Math.abs(angularRate(path.sample(t - dt), path.sample(t), 'heading', dt)) < 90);
});

test('small course changes allow time to bank and ease into the rollout and climb', () => {
  const dt = .001;
  for (const [direction, bearing] of [['departure', 98], ['arrival', 278]]) {
    const path = journeyPath(airfield(), direction, bearing, {bounds});
    const {turn, outbound, approach, final} = path.timeline;
    const turnStart = turn ?? approach, turnEnd = outbound ?? final;
    assert.ok(turnEnd - turnStart > 1);
    for (let t = turnStart; t <= turnEnd; t += dt) {
      const [a, b] = [path.sample(t - dt), path.sample(t)];
      assert.ok(Math.abs(angularRate(a, b, 'heading', dt)) < 18);
      assert.ok(Math.abs(angularRate(a, b, 'bank', dt)) < 26);
    }
    for (const t of Object.values(path.timeline).slice(1)) {
      const [a, b, c] = [path.sample(t - dt), path.sample(t), path.sample(t + dt)];
      for (const [i, v] of velocity(a, b, dt).entries())
        near(v, velocity(b, c, dt)[i], .04);
      for (const key of ['heading', 'pitch', 'bank'])
        near(angularRate(a, b, key, dt), angularRate(b, c, key, dt), .2);
      near(a.speed, c.speed, .08);
    }
  }
});

test('ground phases follow one stable snapshot of the rendered runway surface', () => {
  const field = airfield();
  const surface = (x, z) => 11 + x * .004 + Math.sin(x / 190) * 2 - z * .002;
  let terrainReads = 0;
  field.terrainHeight = (x, z) => {
    terrainReads++;
    return surface(x, z);
  };
  const paths = ['departure', 'arrival'].map(direction => journeyPath(field, direction, 145, {bounds}));
  assert.ok(terrainReads > 0);
  field.terrainHeight = () => { throw new Error('Terrain changed after the journey began'); };
  for (const p of paths) {
    for (let t = 0; t < p.duration; t += .01) {
      const pose = p.sample(t);
      if (['lineup', 'takeoff-roll', 'rotation', 'rollout'].includes(pose.phase)) {
        near(pose.ground, surface(pose.x, pose.z), .002);
        near(pose.y - mainAxle * Math.sin(pose.pitch), pose.ground);
      }
    }
  }
});

test('airborne climb and approach clear a hill with a smooth, frozen height profile', () => {
  const dt = .001;
  for (const [direction, hillX, bearing] of [['departure', 2800, 90], ['arrival', -1200, 270]]) {
    const field = airfield();
    const surface = x => 180 * Math.exp(-((x - hillX) ** 2) / 22000);
    field.terrainHeight = surface;
    const path = journeyPath(field, direction, bearing, {bounds});
    field.terrainHeight = () => { throw new Error('Terrain changed after the journey began'); };
    let samplesOverHill = 0;
    for (let t = dt; t < path.duration - dt; t += dt) {
      const pose = path.sample(t);
      if (Math.abs(pose.x - hillX) > 250) continue;
      assert.ok(pose.y - surface(pose.x) >= 11, `${direction} clearance at x=${pose.x}`);
      const verticalSpeedChange = (path.sample(t + dt).y + path.sample(t - dt).y - 2 * pose.y) / dt;
      assert.ok(Math.abs(verticalSpeedChange) < 4, `${direction} vertical velocity change at x=${pose.x}`);
      samplesOverHill++;
    }
    assert.ok(samplesOverHill > 100);
  }
});

test('a scene clipped at the threshold starts arrival aligned on an in-bounds final', () => {
  const path = journeyPath(airfield(), 'arrival', 0, {bounds: [0, -100, 2400, 100]});
  const first = path.sample(0);
  assert.equal(first.phase, 'final');
  near(first.x, 2400);
  assert.ok(path.timeline.flare - path.timeline.final > .5);
  assert.ok(path.timeline.rollout > path.timeline.flare);
  for (let t = 0; t <= path.duration; t += .002) {
    const pose = path.sample(t);
    heading(pose.heading, 270);
    near(pose.z, 10);
    near(pose.bank, 0);
    assert.ok(pose.x >= 0 && pose.x <= 2400);
  }
});

test('requires a valid A320 runway end and bearing', () => {
  const field = airfield();
  field.runways[0].width_m = 29;
  assert.throws(() => journeyPath(field, 'departure', 0), /usable runway/);
  assert.throws(() => journeyPath(airfield(), 'arrival', NaN), /bearing/);
});
