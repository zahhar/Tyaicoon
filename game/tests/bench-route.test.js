import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DISTRICT_DISTANCE_M, FAR_DISTANCE_CAP_M, NIGHT_HOUR, STREET_DISTANCE_M, deriveTiledStops, parseBenchStops, resolveBenchStops, waitForSettled,
} from '../src/bench-route.js';
import {buildReport, reportHeadline} from '../src/perf-report.js';

const rad = Math.PI / 180;
// A fictional scene: a flat projection of 100 m per 0.001 degree around lon 10, lat 20.
const project = ([lon, lat]) => [(lon - 10) * 1e5, -(lat - 20) * 1e5];
const experience = (overrides = {}) => ({
  home: {target: {x: 120, z: -40}, distance: 800, azimuth: -30 * rad, polar: 55 * rad}, minDistance: 6, maxDistance: 46000, ...overrides,
});
const tiledManifest = {version: 3, kind: 'city-tiles', title: 'Meadowford'};

test('stops parse in the home-view format and in the cam= format', () => {
  const {stops, problems} = parseBenchStops([
    {name: 'square', lon: 10.01, lat: 20.02, distance_m: 400, heading_deg: 450, tilt_deg: 60},
    {name: 'pier at night', cam: '10.03000,20.04000,900,90,45', hour: '23:30'},
    {name: 'plain', lon: 10, lat: 20, distance_m: 100},
  ]);
  assert.deepEqual(problems, []);
  assert.deepEqual(stops[0], {name: 'square', lon: 10.01, lat: 20.02, distance_m: 400, heading_deg: 90, tilt_deg: 60, hour: null});
  assert.deepEqual(stops[1], {name: 'pier at night', lon: 10.03, lat: 20.04, distance_m: 900, heading_deg: 90, tilt_deg: 45, hour: '23:30'});
  assert.deepEqual([stops[2].heading_deg, stops[2].tilt_deg], [0, 55]);
});

test('a bad entry is dropped with a reason and the others stay', () => {
  const {stops, problems} = parseBenchStops([
    {name: 'ok', lon: 10, lat: 20, distance_m: 300},
    {lon: 10, lat: 20, distance_m: 300},
    {name: 'ok', lon: 11, lat: 20, distance_m: 300},
    {name: 'far away', lon: 400, lat: 20, distance_m: 300},
    {name: 'flat', lon: 10, lat: 20, distance_m: 0},
    {name: 'bad cam', cam: '10,20,300,0'},
    {name: 'bad hour', lon: 10, lat: 20, distance_m: 300, hour: '25:00'},
    'text',
  ]);
  assert.deepEqual(stops.map(stop => stop.name), ['ok']);
  assert.equal(problems.length, 7);
  assert.match(problems[0], /no name/);
  assert.match(problems[1], /repeats the name/);
  assert.deepEqual(parseBenchStops(undefined), {stops: [], problems: []});
  assert.match(parseBenchStops({}).problems[0], /not a list/);
});

test('a list of more than twelve stops is cut', () => {
  const many = Array.from({length: 15}, (_, i) => ({name: `s${i}`, lon: 10, lat: 20, distance_m: 100}));
  const {stops, problems} = parseBenchStops(many);
  assert.equal(stops.length, 12);
  assert.match(problems[0], /only the first 12/);
});

test('a tiled manifest without stops gets home, street, district, far and home at night', () => {
  const route = resolveBenchStops(tiledManifest, experience(), project, {tiled: true});
  assert.equal(route.source, 'derived');
  assert.deepEqual(route.stops.map(stop => stop.name), ['home', 'street', 'district', 'far', 'home-night']);
  assert.deepEqual(route.stops.map(stop => stop.distance), [800, STREET_DISTANCE_M, DISTRICT_DISTANCE_M, FAR_DISTANCE_CAP_M, 800]);
  assert.deepEqual(route.stops.map(stop => stop.hour), [null, null, null, null, NIGHT_HOUR]);
  for (const stop of route.stops) {
    assert.deepEqual(stop.target, {x: 120, z: -40}, 'every stop looks at the home target');
    assert.equal(stop.azimuth, -30 * rad);
  }
  assert.ok(route.stops[1].polar >= 65 * rad - 1e-9, 'the street stop looks low');
});

test('the derived route never goes beyond 6 km, even from a whole-city home view', () => {
  const route = resolveBenchStops(tiledManifest, experience({home: {...experience().home, distance: 30000}}), project, {tiled: true});
  assert.ok(Math.max(...route.stops.map(stop => stop.distance)) <= FAR_DISTANCE_CAP_M);
  assert.equal(route.stops[0].distance, FAR_DISTANCE_CAP_M);
  assert.deepEqual(route.stops.map(stop => stop.name), ['home', 'street', 'district', 'far', 'home-night']);
  assert.equal(route.stops.at(-1).distance, FAR_DISTANCE_CAP_M);
});

test('a small zoom range drops the stops it squeezes together', () => {
  const stops = deriveTiledStops(experience({maxDistance: 1000}));
  assert.deepEqual(stops.map(stop => stop.name), ['home', 'street', 'district', 'home-night']);
  assert.equal(stops[2].distance, 1000);
});

test('stops in the manifest replace the derived route and are placed with the scene projection', () => {
  const data = {...tiledManifest, bench: {stops: [
    {name: 'quay', lon: 10.002, lat: 19.999, distance_m: 250, heading_deg: 90, tilt_deg: 70},
    {name: 'quay-night', lon: 10.002, lat: 19.999, distance_m: 250, heading_deg: 90, tilt_deg: 70, hour: '21:00'},
    {name: 'nothing', distance_m: 1},
  ]}};
  const route = resolveBenchStops(data, experience(), project, {tiled: true});
  assert.equal(route.source, 'manifest');
  assert.equal(route.problems.length, 1);
  assert.deepEqual(route.stops.map(stop => stop.name), ['quay', 'quay-night']);
  assert.ok(Math.abs(route.stops[0].target.x - 200) < 1e-6 && Math.abs(route.stops[0].target.z - 100) < 1e-6);
  assert.equal(route.stops[0].azimuth, -90 * rad);
  assert.equal(route.stops[0].polar, 70 * rad);
  assert.equal(route.stops[1].hour, '21:00');
});

test('a manifest list with no usable stop falls back to the derived route on a tiled scene only', () => {
  const data = {...tiledManifest, bench: {stops: [{name: 'broken'}]}};
  const tiled = resolveBenchStops(data, experience(), project, {tiled: true});
  assert.equal(tiled.source, 'derived');
  assert.match(tiled.problems.at(-1), /derived route is used/);
  assert.equal(resolveBenchStops({...data, version: 1}, experience(), project, {tiled: false}), null);
});

test('a scene that is not tiled keeps the original route', () => {
  assert.equal(resolveBenchStops({version: 1, title: 'Meadowford block', bbox: [10, 20, 10.01, 20.01]}, experience(), project, {tiled: false}), null);
});

// A frame clock: every awaited frame advances time by 16 ms.
function clockWith(settledAt) {
  let time = 0, frames = 0;
  return {
    now: () => time,
    frame: async () => { frames++; time += 16; },
    settled: () => settledAt !== null && time >= settledAt,
    frames: () => frames,
  };
}

test('waiting ends when the tiles have settled for two frames in a row', async () => {
  const clock = clockWith(100);
  const result = await waitForSettled({settled: clock.settled, frame: clock.frame, now: clock.now, timeoutMs: 20000});
  assert.equal(result.status, 'settled');
  assert.ok(result.frames >= 3 && result.frames <= 9, `frames ${result.frames}`);
});

test('a stop that never settles is reported as timeout after the limit, not hung', async () => {
  const clock = clockWith(null);
  const result = await waitForSettled({settled: clock.settled, frame: clock.frame, now: clock.now, timeoutMs: 1000});
  assert.equal(result.status, 'timeout');
  assert.ok(result.ms >= 1000 && result.ms < 1100);
  assert.equal(result.frames, clock.frames());
});

test('a hidden tab (no animation frames) still ends in timeout', async () => {
  const started = Date.now();
  const result = await waitForSettled({settled: () => true, frame: () => new Promise(() => {}), timeoutMs: 40});
  assert.equal(result.status, 'timeout');
  assert.equal(result.frames, 0);
  assert.ok(Date.now() - started < 1000);
});

test('the report lists the stops by name and names a timeout in the headline detail', () => {
  const stops = [{name: 'home', status: 'settled', settle_ms: 900, distance_m: 800, hour: '12:00'},
    {name: 'far', status: 'timeout', settle_ms: 25000, distance_m: 6000, hour: '12:00'}];
  const result = {
    segments: stops.map(stop => ({...stop, seconds: 3, frames: 180, median_ms: 8, p95_ms: 9, worst_ms: 12, frames_over_50_ms: 0, renders: 180})),
    overall: {frames: 360, median_ms: 8, p95_ms: 9, worst_ms: 12, frames_over_50_ms: 0, frame_cost_median_ms: 2, frame_cost_p95_ms: 3, frame_cost_basis: 'cpu', gpu: 'unavailable'},
    route: {kind: 'stops', source: 'derived', stops},
  };
  const summary = buildReport({result, date: '2026-12-19T00:00:00.000Z'});
  assert.deepEqual(summary.stops, stops);
  assert.equal(summary.route_source, 'derived');
  assert.equal(summary.segments[1].status, 'timeout');
  assert.equal(summary.segments[1].settle_ms, 25000);
  assert.match(reportHeadline(summary).detail, /tiles still loading at far \(timeout\)/);
  assert.equal(buildReport({result: {...result, route: {dense_block: {}}}}).stops, undefined);
});
