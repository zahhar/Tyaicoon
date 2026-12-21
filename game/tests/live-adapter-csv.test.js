import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import adapter, {localMidnight, parseOperatorCsv} from '../../deploy/live-adapters/operator-csv.js';
import {liveFeedProblems, liveTransit} from '../src/transit-live.js';
import {continuousService} from '../src/transit-service.js';

// The fictional operator CSV of deploy/live-adapters/operator-csv.js, read into the viewer's JSON and matched against
// the fictional night line (tests/fixtures/live-night-line.json): the same report as the fixture's GTFS-shaped one.
const night = JSON.parse(fs.readFileSync(new URL('./fixtures/live-night-line.json', import.meta.url)));
const nowMs = Date.UTC(2026, 11, 20, 22, 5);  // 00:05 in Vilnius (UTC+2)
const v = night.feed.vehicles[0];
const csv = 'vehicle;line;mode;trip;lon_e6;lat_e6;kmh;heading;measured;delay_s;trip_start_min\n' +
  `901;N9;bus;N9:2350;${Math.round(v.lon * 1e6)};${Math.round(v.lat * 1e6)};32;90;300;120;1430\n` +
  '902;N9;bus;;;;0;0;300;;\n';  // no position: left out

test('local midnight follows the operator time zone', () => {
  assert.equal(localMidnight(nowMs, 'Europe/Vilnius'), Date.UTC(2026, 11, 20, 22, 0) / 1000);
  assert.equal(localMidnight(Date.UTC(2026, 6, 1, 12), 'Europe/Vilnius'), Date.UTC(2026, 5, 30, 21, 0) / 1000, 'summer time');
});

test('the CSV adapter writes the viewer JSON, and the viewer matches it like the GTFS-RT one', async () => {
  const feed = {version: 1, ...parseOperatorCsv(csv, {nowMs, timeZone: 'Europe/Vilnius', routeIds: {bus: 'night_'}})};
  assert.deepEqual(liveFeedProblems(feed), []);
  assert.equal(feed.vehicles.length, 1);
  const [vehicle] = feed.vehicles;
  assert.equal(vehicle.route, 'night_N9');
  assert.equal(vehicle.start, 85800);
  assert.equal(vehicle.time, nowMs / 1000);
  const data = continuousService(night.timetable);
  const live = liveTransit({url: 'x', index: {data, byId: new Map(data.trips.map(t => [t[0], t]))}, clock: {live: true, seconds: () => 300},
    now: () => nowMs, fetchImpl: async () => ({ok: true, json: async () => feed})});
  await live.poll();
  const c = live.matched.get('previous-day:2026-12-20:N9:2350');
  assert.ok(c);
  assert.equal(c.delay, 120);
  assert.equal(c.reported, true);
});

test('the CSV adapter is served by the shared half: box, CORS and its own configuration error', async () => {
  const store = new Map();
  globalThis.caches = {default: {match: async k => store.get(k.url)?.clone(), put: async (k, r) => { store.set(k.url, r); }}};
  const original = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(csv);
    const ctx = {waitUntil() {}}, ask = env => adapter.fetch(new Request('https://w.example/api/vehicles'), env, ctx);
    const missing = await ask({FEED: 'https://example.test/vehicles.csv', BBOX: '25,54,26,55'});
    assert.equal(missing.status, 502);
    assert.match((await missing.json()).error, /configuration: FEED and TIME_ZONE are required/);
    const body = await (await ask({FEED: 'https://example.test/vehicles.csv', TIME_ZONE: 'Europe/Vilnius', BBOX: '25,54,26,55',
      ROUTE_IDS: '{"bus":"night_"}', ATTRIBUTION: 'Fictional'})).json();
    assert.deepEqual(liveFeedProblems(body), []);
    assert.equal(body.vehicles[0].route, 'night_N9');
    assert.equal(body.attribution, 'Fictional');
  } finally { globalThis.fetch = original; delete globalThis.caches; }
});
