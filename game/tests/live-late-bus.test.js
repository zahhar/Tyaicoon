import test from 'node:test';
import assert from 'node:assert/strict';
import {createTrafficState} from '../src/traffic-sim.js';
import {createTrafficFrames} from '../src/traffic-frames.js';
import {TRANSIT_FIELDS} from '../src/traffic-drivers.js';
import {serviceIndex,transitStateWithTraffic,pointAlong} from '../src/transit-service.js';
import {liveShiftedIndex} from '../src/transit-follow.js';
import {liveTransit} from '../src/transit-live.js';

// A fictional street (#17, the late bus and the cars around it): four 400 m lanes east, and bus 9 along them at 10 m/s.
// It leaves A at 10:00:10, stands at B (the end of the second lane) from 10:01:30 to 10:02:00 and ends at C. The feed
// reports it a minute late.
const T = 36000, DELAY = 60;
const xy = (x, z) => [x / 111320, -z / 111132];
const profile = {weekly: Array.from({length: 7}, () => Array(24).fill(.9))}, date = '2026-12-04';
const lane = (id, way, from, to, s, e) => ({id, way, from, to, coordinates: [xy(...s), xy(...e)], speedKph: 50, order: 0,
  direction: 'forward', highway: 'primary', offsetM: 0});
const raw = {version: 1, bbox: [-.03, -.002, .03, .002], lanes: [0, 1, 2, 3].map(i => lane('l' + i, i + 1, i + 1, i + 2, [-800 + 400 * i, 0], [-400 + 400 * i, 0])),
  crossings: [], turnRestrictions: [], platforms: [], controls: [], signalPlans: {}, movements: [0, 1, 2].map(i => ({from: 'l' + i, to: 'l' + (i + 1), turn: 'through'}))};
const service = () => ({version: 1, date, trips: [['late', '9', 'bus', 'East', 0, [T, T + 10, T + 90, T + 120, T + 200, T + 210]]],
  stops: {A: ['A', ...xy(-800, 0)], B: ['B', ...xy(0, 0)], C: ['C', ...xy(800, 0)]},
  shapes: {east: Array.from({length: 17}, (_, i) => [...xy(-800 + 100 * i, 0), 100 * i])},
  patterns: [{shape: 'east', stops: ['A', 'B', 'C'], matches: [[0, 0], [800, 0], [1600, 0]]}]});
const models = [{id: 'bus', length: 12, width: 2.55, height: 3, sections: [{length: 12, width: 2.55}]}];
function street(delays) {
  const traffic = createTrafficState(raw, profile, date, null, null, {limits: {carBubble: true, transitFollow: true}});
  traffic.attachService(service(), models);
  traffic.setLiveDelays(delays);
  traffic.setBubble(xy(0, 0));
  return traffic;
}
// The cars of the approach to B (the second lane), and where the bus is on its shape.
const approach = (traffic, t) => traffic.carsForView(xy(0, 0), 900, T + t, 80).filter(c => c.lane === 'l1');
const busAt = (traffic, t) => traffic.transitPose('late', T + t)?.meter;
function run(traffic, from, to, each) { for (let t = from; t <= to; t += 5) each(t, approach(traffic, t), busAt(traffic, t)); }

test('a late bus: cars queue behind it at its stop at its live time, and move off when it leaves', () => {
  const traffic = street([['late', DELAY]]);
  let queued = 0;
  run(traffic, 0, 200, (t, cars, meter) => {
    if (t >= 90 + DELAY && t <= 120 + DELAY) {
      assert.equal(meter, 800, `the bus stands at B at ${t}`);
      // No car of the approach is on or past the bus (its rear is 6 m before the stop).
      for (const car of cars) assert.ok(car.m + car.length / 2 <= 400 - 6 + .5, `car at ${car.m.toFixed(1)} m overlaps the bus at ${t}`);
      queued = Math.max(queued, cars.filter(c => c.speed < .5).length);
    }
    // At the scheduled stand the bus is still a minute behind: the approach flows.
    if (t >= 100 && t <= 120) {
      assert.ok(meter < 600, `the bus is still on its way to B at ${t} (${meter})`);
      assert.equal(cars.filter(c => c.speed < .5).length, 0, `nothing waits at B at ${t}`);
    }
    // A few seconds after the live departure the queue is moving again.
    if (t === 130 + DELAY) assert.ok(cars.slice(0, 3).every(c => c.speed > 1), 'the queue moves off');
  });
  assert.ok(queued >= 3, `a queue formed behind the bus (${queued} cars)`);
});

test('the timetable bus: the same queue a minute earlier (the fixture without a feed)', () => {
  const traffic = street([]);
  run(traffic, 90, 120, (t, cars, meter) => {
    assert.equal(meter, 800);
    for (const car of cars) assert.ok(car.m + car.length / 2 <= 400 - 6 + .5);
  });
  assert.ok(approach(traffic, 120).filter(c => c.speed < .5).length >= 3);
});

test('an expired feed returns the bus to its timetable without resetting the street', () => {
  const traffic = street([['late', DELAY]]);
  run(traffic, 0, 100, () => {});
  const before = new Set(approach(traffic, 100).map(c => c.id)), was = busAt(traffic, 100);
  traffic.setLiveDelays([]);
  let last = was, gap = Infinity;
  const timetable = serviceIndex(service(), null, models);
  run(traffic, 101, 200, (t, cars, meter) => {
    if (meter == null) return;
    assert.ok(meter >= last - 1e-6, `the bus never goes back (${last} to ${meter} at ${t})`);
    assert.ok(meter - last <= 5 * 16 + 1e-6, `it catches up at the follower's step, not at once (${last} to ${meter})`);
    last = meter;
    // Closing on the timetable once it is past the stand it was late for.
    const behind = timetable.state(timetable.byId.get('late'), T + t).meter - meter;
    if (t > 130) { assert.ok(behind < gap, `the bus closes on its timetable at ${t}`); gap = behind; }
  });
  assert.ok(gap < 100, `nearly back on its timetable (${gap.toFixed(0)} m behind at 10:03:16)`);
  // The cars of the street are the same cars: no re-seed.
  const after = approach(traffic, 101).map(c => c.id);
  assert.ok(after.length && after.filter(id => before.has(id)).length >= after.length - 1, 'the same cars after the feed expired');
});

test('the drawn vehicle reads its pose at the simulation time, not at the late plan time (reproduction on 7f7c882)', () => {
  // The owner's case: 10 m/s, at t = 300 s with a 120 s delay the plan puts the bus at 1,800 m. The worker runs the
  // trip late too (setLiveDelays), so its snapshots at 299 and 300 s carry 1,790 and 1,800 m.
  const shape = Array.from({length: 41}, (_, i) => [...xy(100 * i, 0), 100 * i]);
  const data = {version: 1, date, trips: [['late', '9', 'bus', 'East', 0, [0, 0, 400, 400]]], stops: {A: ['A', ...xy(0, 0)], B: ['B', ...xy(4000, 0)]},
    shapes: {east: shape}, patterns: [{shape: 'east', stops: ['A', 'B'], matches: [[0, 0], [4000, 0]]}]};
  const index = serviceIndex(data, null, models), live = liveShiftedIndex(index, new Map([['late', 120]]));
  const net = {lanes: new Map()};
  const frames = createTrafficFrames(net, {bubbleTransit: true});
  for (const t of [299, 300]) {
    const st = live.state(data.trips[0], t), transit = new Float64Array(TRANSIT_FIELDS);
    transit.set([1, ...st.xy, st.meter, 0, 10, 0, 0]);
    frames.receive({time: t, generation: 1, cars: new Float64Array(0), carsLength: 0, transit, transitLength: TRANSIT_FIELDS, names: [[1, 'late']]});
  }
  frames.advance(300);
  const paths = {pathFor: () => ({xyAt: m => pointAlong(shape, m, 1.75), pathAt: () => ({})})};
  const traffic = {bubbleLanePaths: paths, transitPose: (id, t) => frames.transitPose(id, t)};
  const plan = index.state(data.trips[0], 180).meter, at = transitStateWithTraffic(index, data.trips[0], 180, traffic, 300);
  assert.ok(plan > 1700 && plan <= 1800);
  assert.ok(Math.abs(at.meter - plan) < 1e-6, `drawn at ${at.meter} m, planned at ${plan} m`);
  // Read at the late plan time instead, the history clamps to its oldest snapshot (299 s).
  assert.ok(Math.abs(transitStateWithTraffic(index, data.trips[0], 180, traffic).meter - index.state(data.trips[0], 179).meter) < 1e-6);
});

test('liveShiftedIndex: a late trip is active and placed at its live time, others keep the timetable', () => {
  const index = serviceIndex(service(), null, models), delays = new Map(), shifted = liveShiftedIndex(index, delays);
  const trip = index.byId.get('late');
  assert.deepEqual(shifted.active(T + 205).map(t => t[0]), ['late']);
  delays.set('late', DELAY);
  assert.deepEqual(shifted.active(T + 215).map(t => t[0]), ['late'], 'still running after its scheduled end');
  assert.equal(shifted.state(trip, T + 90 + DELAY).meter, index.state(trip, T + 90).meter);
  assert.equal(shifted.shift('late'), DELAY);
  delays.clear();
  assert.deepEqual(shifted.active(T + 215).map(t => t[0]), []);
});

// The street's part (transit-street.js): the roster through the live module once per second, and the delays of the
// reported trips to the lane simulation. Returns where the plan draws the bus and where the simulation has it.
function liveStreet(feedAt, report = 'trip') {
  const traffic = street([]), index = serviceIndex(service(), null, models);
  let t = 0, feed = null;
  const clock = {live: true, seconds: () => T + t, date: () => date};
  const live = liveTransit({url: 'x', index, clock, now: () => (T + t) * 1000,
    fetchImpl: async () => ({ok: true, json: async () => feed})});
  return {traffic, index, live, async step(to) {
    t = to;
    if (to === feedAt) {
      // A trip prediction, or a vehicle where the trip is a minute late (the plan's place at T + t - 60 s).
      const [lon, lat] = index.state(index.byId.get('late'), T + t - DELAY)?.xy ?? [0, 0];
      feed = report === 'trip' ? {version: 1, time: T + t, vehicles: [], trips: [{trip: 'late', delay: DELAY}]}
        : {version: 1, time: T + t, vehicles: [{id: 'v9', trip: 'late', lat, lon, bearing: 90, speed: 10, time: T + t, delay: DELAY}]};
      await live.poll();
    }
    const roster = index.active(T + t), rows = live.roster(roster, T + t) ?? roster.map(trip => ({trip, time: T + t}));
    traffic.setLiveDelays(rows.filter(r => r.live).map(r => [r.trip[0], Math.round(T + t - r.time)]));
    const row = rows.find(r => r.trip[0] === 'late');
    return {drawn: row && index.state(row.trip, row.time)?.meter, simulated: busAt(traffic, t), delay: row ? T + t - row.time : null,
      cars: approach(traffic, t)};
  }};
}

for (const report of ['trip', 'vehicle']) test(`a first ${report} report for a bus already on screen eases in: neither the drawn bus nor its lane place goes back`, async () => {
  const s = liveStreet(100, report);
  let last = null, firstDelay = null;
  for (let t = 0; t <= 200; t++) {
    const {drawn, simulated, delay, cars} = await s.step(t);
    if (t === 100) firstDelay = delay;
    if (last && drawn != null) assert.ok(drawn >= last.drawn - 1e-6, `the drawn bus goes back at ${t}: ${last.drawn} to ${drawn}`);
    if (last && simulated != null) assert.ok(simulated >= last.simulated - 1e-6, `the simulated bus goes back at ${t}: ${last.simulated} to ${simulated}`);
    // The simulation follows the drawn bus within a second of travel.
    if (drawn != null && simulated != null) assert.ok(Math.abs(drawn - simulated) <= 12, `${drawn} drawn, ${simulated} simulated at ${t}`);
    if (simulated === 800) for (const car of cars) assert.ok(car.m + car.length / 2 <= 400 - 6 + .5, `a car overlaps the bus at ${t}`);
    last = {drawn: drawn ?? last?.drawn, simulated: simulated ?? last?.simulated};
  }
  assert.ok(firstDelay < 2, `the first report does not jump (${firstDelay} s)`);
  assert.ok(s.live.shownDelay('late') > 40, 'and the delay builds up toward the report');
});

test('a bus that starts out late takes the reported delay at once', async () => {
  const s = liveStreet(-20);
  // Not drawn on its timetable before the report: it first appears at its live start, a minute late.
  let first = null;
  for (let t = -20; t <= 90 && first == null; t++) first = (await s.step(t)).delay != null ? t : null;
  assert.equal(first, DELAY);
  assert.equal((await s.step(first + 1)).delay, DELAY);
});

test('the reported arrival is on the clock, with the scheduled arrival kept', () => {
  const index = serviceIndex(service(), null, models), trip = index.byId.get('late');
  // 10:02:20, 60 s late: on the plan it is 10:01:20, approaching B (due 10:01:30).
  const at = transitStateWithTraffic(index, trip, T + 80, null, T + 140);
  assert.equal(at.eta, T + 150);
  assert.equal(at.scheduledEta, T + 90);
  assert.equal(at.delay, DELAY);
  assert.equal(at.liveDelay, DELAY);
  // Without a live offset nothing changes.
  assert.deepEqual(transitStateWithTraffic(index, trip, T + 80, null), index.state(trip, T + 80));
});
