import assert from 'node:assert/strict';
import test from 'node:test';
import {stationLive} from '../src/station-live.js';

const answer = body => async () => ({ok: true, json: async () => body});
const timers = {set: () => 1, clear: () => {}};
const doc = {version: 1, status: 'ok', message: null, fetched: 1000, feed_timestamp: 1765900000,
  delays: {a: {arrival: null, departure: 120, canceled: false}, b: {arrival: null, departure: null, canceled: true}}};

test('known changes apply at any clock time once the feed answered', async () => {
  const clock = {live: false};
  const live = stationLive({url: 'x', clock, fetcher: answer(doc), timers});
  assert.equal(live.active(), false, 'nothing before the first answer');
  await live.start(); await new Promise(r => setImmediate(r));
  assert.equal(live.active(), true);
  assert.equal(live.delays().get('b').canceled, true);
  assert.equal(live.feedTime(), 1765900000 * 1000);
  assert.equal(live.version(), 1);
});

test('a feed that fails or has no key leaves the timetable alone', async () => {
  const none = stationLive({url: 'x', clock: {live: true}, fetcher: answer({...doc, status: 'no key', delays: {}}), timers});
  await none.start(); await new Promise(r => setImmediate(r));
  assert.equal(none.active(), false);
  assert.equal(none.delays().size, 0);
  const broken = stationLive({url: 'x', clock: {live: true}, fetcher: async () => { throw Error('offline'); }, timers});
  await broken.start(); await new Promise(r => setImmediate(r));
  assert.equal(broken.status().status, 'unavailable');
  assert.equal(broken.active(), false);
});
