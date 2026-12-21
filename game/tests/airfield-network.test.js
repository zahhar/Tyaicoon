// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createAirfieldNetwork, poseAt, unpackAirfield, HEADING_WINDOW_M, MIN_TURN_RADIUS_M} from '../src/airfield-network.js';

const vectors = JSON.parse(readFileSync(new URL('../../tests/fixtures/airfield-network-vectors.json', import.meta.url)));
const networks = Object.fromEntries(vectors.block.airfields.map(f => [f.id, createAirfieldNetwork(vectors.block, {airfield: f.id})]));
const pairs = flat => Array.from({length: flat.length / 2}, (_, i) => [flat[2 * i], flat[2 * i + 1]]);

test('the shared vectors give the same routes, lengths, nodes and poses as the harness', () => {
  for (const q of vectors.queries) {
    const net = networks[q.airfield];
    const route = net.route(q.from, q.to);
    if (!q.ok) {
      assert.equal(route, null, JSON.stringify(q));
      assert.ok(net.reason.length > 0);
      assert.equal(net.reason, q.reason, 'reason text is shared');
      continue;
    }
    assert.ok(route, `${JSON.stringify(q.from)} to ${JSON.stringify(q.to)}: ${net.reason}`);
    assert.ok(Math.abs(route.length - q.length) < 0.011, `${route.length} vs ${q.length}`);
    assert.equal(route.backtrack, q.backtrack);
    assert.equal(route.crossesRunway, q.crossesRunway);
    assert.deepEqual(Array.from(route.nodes), q.nodes);
    assert.deepEqual(Array.from(route.edges), q.edges);
    q.poses.forEach((expect, k) => {
      const pose = poseAt(route, route.length * k / 4);
      assert.ok(Math.abs(pose.x - expect[0]) < 0.02 && Math.abs(pose.z - expect[1]) < 0.02, `pose ${k}`);
      assert.ok(Math.abs(((pose.heading - expect[2] + 540) % 360) - 180) < 0.1, `heading ${k}: ${pose.heading} vs ${expect[2]}`);
    });
  }
});

test('holdFor, exitsFor and pushback follow the shared vectors', () => {
  for (const v of vectors.holdFor) {
    assert.equal(networks[v.airfield].holdFor(v.runway, v.end, v.stand ?? undefined).id, v.id);
  }
  for (const v of vectors.exitsFor) {
    assert.deepEqual(networks[v.airfield].exitsFor(v.runway, v.end).map(x => x.id), v.ids);
  }
  for (const v of vectors.pushback) {
    const push = networks[v.airfield].pushback(v.stand, v.to);
    assert.ok(Math.abs(push.length - v.length) < 0.011);
    assert.equal(push.headingStart, v.headingStart);
    assert.ok(Math.abs(push.headingAfter - v.headingAfter) < 0.11);
    assert.equal(push.node, v.node);
    assert.equal(push.status, 'Synthetic');
    assert.deepEqual(pairs(push.points).map(p => p.map(n => Math.round(n * 100) / 100)), v.points);
  }
});

test('a route is Float32Array pairs, cached, and a route to itself is empty', () => {
  const net = networks.APRN;
  const a = net.route({stand: 'w120'}, {stand: 'w125'});
  assert.ok(a.points instanceof Float32Array);
  assert.equal(a.points.length % 2, 0);
  assert.equal(net.route({stand: 'w120'}, {stand: 'w125'}), a);
  const same = net.route('w120', 'w120');
  assert.equal(same.length, 0);
  assert.equal(same.points.length, 4);                       // a defined route of no length: the node twice
  assert.deepEqual(Array.from(same.nodes), [net.stand('w120').node]);
  assert.equal(same.edges.length, 0);
});

test('exit to stand, stand to stand and stand to hold avoid runways and other stands lead-ins', () => {
  const net = networks.APRN;
  const kinds = route => Array.from(route.edges, i => net.edges[i][2]);
  const exit = net.exitsFor('w101', '27').find(x => x.ref === 'B2');
  const toStand = net.route({exit}, {stand: 'w125'});
  assert.equal(toStand.backtrack, false);
  assert.deepEqual(kinds(toStand).filter(k => k === 'runway'), []);
  assert.equal(kinds(toStand).filter(k => k === 'lead_in').length, 1);
  const between = net.route({stand: 'w122'}, {stand: 'w125'});
  assert.equal(kinds(between).filter(k => k === 'lead_in').length, 2);
  const hold = net.holdFor('w101', '09', 'w120');
  assert.equal(hold.ref, 'B1');
  const toHold = net.route({stand: 'w120'}, {hold});
  assert.equal(toHold.nodes.at(-1), hold.node);
  assert.equal(net.stand('w120').bridge, true);
});

test('a rapid exit is listed for the direction it points only', () => {
  const net = networks.APRN;
  assert.ok(net.exitsFor('w101', '09').some(x => x.ref === 'E1' && x.kind === 'rapid'));
  assert.ok(!net.exitsFor('w101', '27').some(x => x.ref === 'E1'));
  assert.ok(net.exitsFor('w101', 1, {all: true}).some(x => x.ref === 'E1' && !x.usable));
});

test('a stand reachable only along the runway gets a backtrack route', () => {
  const net = networks.STUB;
  const exit = net.exitsFor('w1', '27').find(x => x.ref === 'T2');
  assert.equal(exit, undefined);                              // T2 leads nowhere: it is not a usable exit
  const dead = net.exitsFor('w1', '27', {all: true}).find(x => x.ref === 'T2');
  assert.equal(dead.usable, false);
  const route = net.route({exit: dead}, {stand: net.data.stands[0].id});
  assert.ok(route);
  assert.equal(route.backtrack, true);
});

test('no route returns null with a reason', () => {
  const net = networks.APRN;
  assert.equal(net.route({stand: 'nope'}, {stand: 'w120'}), null);
  assert.match(net.reason, /unknown stand/);
  assert.equal(net.route({node: 1e6}, {node: 0}), null);
  assert.match(net.reason, /unknown node/);
  assert.equal(net.holdFor('w101', '18'), null);
  assert.match(net.reason, /unknown runway end/);
  const island = structuredClone(vectors.block);
  const f = island.airfields[0];
  const count = f.nodes.length / 2;
  let x = 0, z = 0;
  for (let i = 0; i < f.nodes.length; i += 2) { x += f.nodes[i]; z += f.nodes[i + 1]; }
  f.nodes.push(500000 - x, 500000 - z, 10000, 0);                // two nodes at (5000, 5000) and (5100, 5000), centimetre deltas
  f.edges.push([count, count + 1, 0, 0, 0]);
  const lone = createAirfieldNetwork(island, {airfield: 'APRN'});
  assert.equal(lone.route({node: count + 1}, {stand: 'w120'}), null);
  assert.match(lone.reason, /separate parts/);
  const again = lone.route({node: count + 1}, {stand: 'w120'});       // from the cache: the same answer with the same reason
  assert.equal(again, null);
  assert.match(lone.reason, /separate parts/);
});

test('the pose is continuous: the heading never turns faster than 8 degrees per metre, even through corners and arcs', () => {
  const net = networks.APRN;
  const exit = net.exitsFor('w101', '27').find(x => x.ref === 'B2');
  for (const to of ['w120', 'w125', 'w122']) {
    const route = net.route({exit}, {stand: to});
    const step = 0.5;
    let last = null;
    for (let d = 0; d <= route.length; d += step) {
      const pose = poseAt(route, d);
      if (last !== null) {
        const jump = Math.abs((pose.heading - last + 540) % 360 - 180);
        assert.ok(jump / step < 8, `jump ${jump.toFixed(1)} degrees at ${d} m of ${to}`);
      }
      last = pose.heading;
    }
    assert.ok(HEADING_WINDOW_M > 0);
  }
});

test('poseAt: headings run clockwise from north with z south, positions clamp to the route', () => {
  const route = pts => {
    return {points: Float32Array.from(pts.flat()), flat: Float64Array.from(pts.flat())};
  };
  const near = (a, b) => Math.abs(((a - b + 540) % 360) - 180) < 1e-4;
  assert.ok(near(poseAt(route([[0, 0], [0, -100]]), 50).heading, 0));
  assert.ok(near(poseAt(route([[0, 0], [100, 0]]), 50).heading, 90));
  assert.ok(near(poseAt(route([[0, 0], [0, 100]]), 50).heading, 180));
  assert.ok(near(poseAt(route([[0, 0], [-100, 0]]), 50).heading, 270));
  const r = route([[0, 0], [100, 0]]);
  assert.equal(poseAt(r, 1e9).x, 100);
  assert.equal(poseAt(r, -5).x, 0);
});

test('the router is lazy behind the debug flag or an active schedule', async () => {
  const {readdirSync, readFileSync: read} = await import('node:fs');
  const dir = new URL('../src/', import.meta.url);
  const importers = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.js')) continue;
    const source = read(new URL(name, dir), 'utf8');
    if (/from\s+['"]\.\/airfield-network(-debug)?\.js['"]/.test(source) || /import\(\s*['"]\.\/airfield-network(-debug)?\.js['"]\s*\)/.test(source)) importers.push(name);
  }
  assert.deepEqual(importers.sort(), ['airfield-network-debug.js', 'flight-frame.js', 'main.js']);
  const main = read(new URL('main.js', dir), 'utf8');
  assert.ok(!/^import .*airfield-network/m.test(main), 'main.js must not import it statically');
  assert.match(main, /params\.get\('airfieldNetwork'\) === '1'[^\n]*import\('\.\/airfield-network-debug\.js'\)/);
  assert.match(main, /if \(clock && data\.flight_day && data\.airfield_network\) \{\s*import\('\.\/flight-entry\.js'\)/);
  // The debug view must not pull a module the entry already holds (tiles.js) into its own chunk: that made the bundler split the
  // entry's own module out and preload it (found in review).
  const debug = read(new URL('airfield-network-debug.js', dir), 'utf8');
  assert.ok(!/from\s+['"]\.\/tiles\.js['"]/.test(debug), 'the debug view must not import tiles.js');
  assert.match(debug, /dispose:/);
});

test('poseAt never returns NaN: a NaN distance throws, and a distance beyond the route clamps', () => {
  const net = networks.APRN;
  const route = net.route({stand: 'w120'}, {stand: 'w125'});
  assert.throws(() => poseAt(route, NaN), RangeError);
  const end = poseAt(route, Infinity);
  assert.ok(Number.isFinite(end.x) && Number.isFinite(end.z) && Number.isFinite(end.heading));
  const start = poseAt(route, -Infinity);
  assert.ok(Number.isFinite(start.x) && Number.isFinite(start.heading));
  const nowhere = net.route('w120', 'w120');
  const still = poseAt(nowhere, 5);
  assert.ok(Number.isFinite(still.x) && Number.isFinite(still.heading));
});

test('poseAt turns at a bounded rate on a route of short legs (5 m): a corner is rounded, not turned on the spot', () => {
  const zigzag = [[0, 0], [0, -5], [5, -5], [5, -10], [10, -10], [10, -15], [15, -15]];
  const route = {points: Float32Array.from(zigzag.flat()), flat: Float64Array.from(zigzag.flat())};
  const step = 0.25;
  let last = null, worst = 0;
  const total = 30;
  for (let d = 0; d <= total; d += step) {
    const pose = poseAt(route, d);
    if (last !== null) worst = Math.max(worst, Math.abs((pose.heading - last + 540) % 360 - 180) / step);
    last = pose.heading;
  }
  assert.ok(worst < 60, `worst heading rate ${worst.toFixed(1)} degrees per metre`);
  assert.ok(MIN_TURN_RADIUS_M > 0);
});

test('every edge shape of the fixture turns less than 120 degrees at a vertex', () => {
  for (const f of vectors.block.airfields.filter(f => !f.id.startsWith('R'))) {
    const rec = unpackAirfield(f);
    for (const e of rec.edges) {
      const pts = [rec.nodes[e[0]], ...Array.from({length: e[6].length / 2}, (_, i) => [e[6][2 * i], e[6][2 * i + 1]]), rec.nodes[e[1]]];
      for (let i = 1; i < pts.length - 1; i++) {
        const a = Math.atan2(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]), b = Math.atan2(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
        assert.ok(Math.abs((b - a + 3 * Math.PI) % (2 * Math.PI) - Math.PI) * 180 / Math.PI < 120);
      }
    }
  }
});

test('the frame: with a frame or a project function every point is in game world metres, converted once at load', () => {
  // A block whose origin is not the world's: the world is the city frame of another origin minus a centre, as in a tiled scene.
  const block = vectors.block;
  const city = ([lon, lat], [lon0, lat0]) => [(lon - lon0) * 111320 * Math.cos(lat0 * Math.PI / 180), (lat0 - lat) * 111132];
  const origin = [block.origin[0] + 0.01, block.origin[1] + 0.004], centre = [123.4, -56.7];
  const frame = {project: p => { const [x, z] = city(p, origin); return [x - centre[0], z - centre[1]]; }};
  const plain = networks.APRN, world = createAirfieldNetwork(block, {airfield: 'APRN', frame});
  const toWorld = (x, z) => frame.project([block.origin[0] + x / (111320 * Math.cos(block.origin[1] * Math.PI / 180)), block.origin[1] - z / 111132]);
  const sample = plain.stand('w123');
  const [wx, wz] = toWorld(...sample.stop);
  assert.ok(Math.abs(world.stand('w123').stop[0] - wx) < 1e-6 && Math.abs(world.stand('w123').stop[1] - wz) < 1e-6);
  assert.ok(Math.abs(world.stand('w123').stop[0] - sample.stop[0]) > 100, 'the world frame is not the block frame');
  const route = world.route({exit: world.exitsFor('w101', '27')[0]}, {stand: 'w125'});
  const flat = plain.route({exit: plain.exitsFor('w101', '27')[0]}, {stand: 'w125'});
  assert.equal(route.points.length, flat.points.length);
  for (let i = 0; i < flat.points.length; i += 2) {
    const [x, z] = toWorld(flat.points[i], flat.points[i + 1]);
    assert.ok(Math.hypot(route.points[i] - x, route.points[i + 1] - z) < 0.01, `point ${i / 2}`);
  }
  const pose = world.poseAt(route, route.length / 2);
  const [px, pz] = toWorld(...(([x, z]) => [x, z])([plain.poseAt(flat, flat.length / 2).x, plain.poseAt(flat, flat.length / 2).z]));
  assert.ok(Math.hypot(pose.x - px, pose.z - pz) < 0.05);
  assert.ok(Math.abs(route.length - flat.length) < 0.5);             // the lengths agree to the scale of the two frames
  for (const r of world.runways) for (const end of r.ends) assert.ok(Math.abs(end.threshold[0]) < 5e4 && end.threshold[0] !== plain.runways[0].ends[0].threshold[0]);
  const viaProject = createAirfieldNetwork(block, {airfield: 'APRN', project: frame.project});
  assert.deepEqual(Array.from(viaProject.route('w120', 'w121').points), Array.from(world.route('w120', 'w121').points));
});
