import test from 'node:test';
import assert from 'node:assert/strict';
import {buildNetwork, buildNetworkSliced} from '../src/traffic-network.js';
import {createTrafficState} from '../src/traffic-sim.js';

// The viewer builds the routing network in slices on the frames of the start-up; the worker, the screenshot runs and
// the tests build it in one call. Both must give the same network (the traffic simulation is deterministic).

const date = '2026-12-04';
const xy = (x, z) => [x / 111320, -z / 111132];

// A fictional grid of two-way streets with signals, crossings, signal heads, a detector and a turn restriction.
function grid(size = 6, spacing = 90) {
  const node = (i, j) => i * size + j + 1;
  const lanes = [], movements = [], controls = [], crossings = [], heads = [];
  const add = (id, from, to, a, b, way) => lanes.push({id, way, from, to, coordinates: [xy(...a), xy(...b)], speedKph: 50,
    order: 0, direction: 'forward', highway: way % 3 ? 'residential' : 'primary', offsetM: way % 2 ? 1.7 : 0});
  const pos = (i, j) => [j * spacing, i * spacing];
  for (let i = 0; i < size; i++) {
    for (let j = 0; j < size; j++) {
      if (j + 1 < size) {
        add(`e${i}-${j}`, node(i, j), node(i, j + 1), pos(i, j), pos(i, j + 1), 10 + i);
        add(`w${i}-${j}`, node(i, j + 1), node(i, j), pos(i, j + 1), pos(i, j), 10 + i);
      }
      if (i + 1 < size) {
        add(`s${i}-${j}`, node(i, j), node(i + 1, j), pos(i, j), pos(i + 1, j), 40 + j);
        add(`n${i}-${j}`, node(i + 1, j), node(i, j), pos(i + 1, j), pos(i, j), 40 + j);
      }
    }
  }
  const byFrom = new Map(), byTo = new Map();
  for (const lane of lanes) {
    if (!byFrom.has(lane.from)) byFrom.set(lane.from, []);
    if (!byTo.has(lane.to)) byTo.set(lane.to, []);
    byFrom.get(lane.from).push(lane); byTo.get(lane.to).push(lane);
  }
  for (const [at, incoming] of byTo) {
    for (const a of incoming) for (const b of byFrom.get(at)) {
      if (b.to === a.from) continue;
      movements.push({from: a.id, to: b.id, turn: ['through', 'left', 'right'][(movements.length) % 3]});
    }
  }
  for (let i = 1; i < size - 1; i += 2) {
    for (let j = 1; j < size - 1; j += 2) {
      const at = node(i, j), controller = 'ctl' + at;
      const approach = [...byTo.get(at)];
      controls.push({id: 'reg' + at, kind: 'signal', controller, lanes: approach.map(l => l.id), xy: xy(...pos(i, j))});
      controls.push({id: 'sign' + at, kind: 'stop', lanes: [`n${i}-${j}`], xy: xy(...pos(i, j))});
      heads.push({id: 'head' + at, kind: 'signalHead', control: 'reg' + at, controller, bearing: 90 * ((i + j) % 4),
        purpose: 'vehicle', xy: xy(...pos(i, j))});
      heads.push({id: 'walk' + at, kind: 'signalHead', control: 'reg' + at, controller, bearing: 0,
        purpose: 'pedestrian', xy: xy(...pos(i, j))});
      crossings.push({id: 'x' + at, lanes: [`e${i}-${j - 1}`, `w${i}-${j - 1}`], xy: xy(pos(i, j)[0] - 6, pos(i, j)[1])});
    }
  }
  const half = size * spacing / 2;
  return {version: 1, bbox: [-.002, -.01, .02, .002], lanes, movements, crossings, platforms: [],
    controls: [...controls, ...heads], signalPlans: {},
    turnRestrictions: [{id: 'r1', rule: 'no_left_turn', via: null, ways: [10, 41, 42]}, {id: 'r2', rule: 'only_straight_on', via: null, ways: [11, 11, 41]}], half};
}
const weekly = Array.from({length: 7}, (_, d) => Array.from({length: 24}, (_, h) => .3 + .02 * ((d + h) % 7)));
const profile = {weekly, detectors: [{weekly, travelPaths: [[xy(0, 90), xy(360, 90), xy(360, 270)]]}]};

// Everything the build produces, as plain data: objects keyed by their order of discovery (the graph has cycles),
// functions named only (their behaviour is compared separately below).
function canonical(root) {
  const seen = new Map();
  const walk = value => {
    if (typeof value === 'function') return '[function]';
    if (value === undefined) return '[undefined]';
    if (typeof value === 'number') return Object.is(value, -0) ? '-0' : Number.isNaN(value) ? 'NaN' : value;
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return {ref: seen.get(value)};
    seen.set(value, seen.size);
    const id = seen.get(value);
    if (value instanceof Map) return {id, map: [...value].map(([k, v]) => [walk(k), walk(v)])};
    if (value instanceof Set) return {id, set: [...value].map(walk)};
    if (Array.isArray(value)) return {id, list: value.map(walk)};
    if (ArrayBuffer.isView(value)) return {id, typed: Array.from(value)};
    return {id, fields: Object.keys(value).map(key => [key, walk(value[key])])};
  };
  return walk(root);
}
const run = async (steps, limits = {}, options) => buildNetworkSliced(steps, profile, date, limits, options);

test('a sliced build gives the same network as the one-call build, in the same order', async () => {
  const raw = grid();
  const once = buildNetwork(structuredClone(raw), profile, date);
  let pauses = 0;
  const sliced = await run(structuredClone(raw), {}, {sliceMs: 0, pause: async () => { pauses++; }});
  assert.ok(once.lanes.size > 100 && pauses > 10, `built ${once.lanes.size} lanes in ${pauses} slices`);
  assert.ok([...once.lanes.values()].some(lane => lane.signal) && once.heads.size && once.crossings.size && once.constraints.size);
  assert.ok([...once.lanes.values()].some(lane => lane.detector) && [...once.lanes.values()].some(lane => lane.junctionInset));
  assert.deepEqual([...sliced.lanes.keys()], [...once.lanes.keys()]);
  assert.deepEqual(canonical(sliced), canonical(once));
  // The closures answer the same: lookups, lights, walk phases, demand.
  const [x, z] = once.project(xy(135, 130));
  assert.deepEqual([...sliced.near(x, z, 60)].map(l => l.id), [...once.near(x, z, 60)].map(l => l.id));
  for (const yaw of [undefined, 0, 1.2]) {
    const a = once.snap(xy(95, 88), yaw), b = sliced.snap(xy(95, 88), yaw);
    assert.equal(b?.lane.id, a?.lane.id); assert.equal(b?.m, a?.m); assert.equal(b?.distance, a?.distance);
  }
  for (let t = 0; t < 900; t += 7) {
    for (const [id, lane] of once.lanes) {
      assert.equal(sliced.lamp(sliced.lanes.get(id), t), once.lamp(lane, t));
      assert.equal(sliced.laneDemand(sliced.lanes.get(id), t), once.laneDemand(lane, t));
    }
    for (const [id, crossing] of once.crossings) assert.equal(sliced.pedestrian(sliced.crossings.get(id), t), once.pedestrian(crossing, t));
    for (const id of once.heads.keys()) assert.equal(sliced.headAspect(id, t), once.headAspect(id, t));
  }
});

test('the slice length changes only how many pauses there are', async () => {
  const raw = grid(4);
  const reference = canonical(buildNetwork(structuredClone(raw), profile, date, {carBubble: true}));
  const counts = [];
  for (const sliceMs of [0, 1, 1e9]) {
    let pauses = 0;
    const net = await run(structuredClone(raw), {carBubble: true}, {sliceMs, pause: async () => { pauses++; }});
    counts.push(pauses);
    assert.deepEqual(canonical(net), reference, `sliceMs ${sliceMs}`);
  }
  assert.ok(counts[0] > counts[2] && counts[2] === 0, counts.join(' '));
});

test('a pause that lets other work run does not change the network', async () => {
  const raw = grid(4);
  const reference = canonical(buildNetwork(structuredClone(raw), profile, date));
  let ticks = 0;
  const net = await run(structuredClone(raw), {}, {sliceMs: 0, pause: () => new Promise(resolve => { ticks++; setTimeout(resolve, 0); })});
  assert.ok(ticks > 3);
  assert.deepEqual(canonical(net), reference);
});

test('the simulation on a sliced network replays the one-call simulation', async () => {
  const raw = grid(4), limits = {};
  const network = await run(structuredClone(raw), limits, {sliceMs: 0, pause: async () => {}});
  const a = createTrafficState(structuredClone(raw), profile, date, null, null, {limits});
  const b = createTrafficState(structuredClone(raw), profile, date, null, null, {limits, network});
  assert.equal(b.net, network);
  const centre = xy(135, 135);
  let seen = 0;
  for (const t of [0, 20, 60.5, 140, 300, 600]) {
    const left = a.carsForView(centre, 500, t, 200), right = b.carsForView(centre, 500, t, 200);
    seen += left.length;
    assert.deepEqual(right, left, 'time ' + t);
    assert.deepEqual(b.walkers(centre, 500, t), a.walkers(centre, 500, t));
  }
  assert.ok(seen > 0, 'the fictional network carries cars');
});
