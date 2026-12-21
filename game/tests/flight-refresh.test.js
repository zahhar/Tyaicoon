// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createFlightRefresh} from '../src/flight-refresh.js';

const minute = 60_000, start = Date.parse('2026-02-01T10:00:00Z');
const date = '2026-02-01';
const iso = ms => new Date(ms).toISOString();
function board(retrieved = start, statusExpires = retrieved + 25 * minute) {
  return {version:1, retrieved_at:iso(retrieved), scheduleExpires:statusExpires + 5 * minute,
    status:{date, retrieved_at:iso(retrieved), expires_at:iso(statusExpires), flights:[]}};
}

function setup({live = true, hidden = false, reject = () => false} = {}) {
  let time = start, previousTimer = 0;
  const timers = new Map(), calls = [], changes = [], document = new EventTarget();
  document.hidden = hidden;
  const clock = {live, day:date, serviceDate() { return this.day; }};
  const onChange = (feed, day, at) => {
    if (reject(feed)) throw Error('rejected');
    const statusExpiry = Date.parse(feed?.status.expires_at);
    const result = day === feed?.status.date && statusExpiry > at ? {mode:'status', expiresAt:statusExpiry}
      : feed?.scheduleExpires > at ? {mode:'schedule', expiresAt:feed.scheduleExpires} : null;
    changes.push({feed, day, at, mode:result?.mode});
    return result;
  };
  const poller = createFlightRefresh({url:'/board.json', clock, document, onChange, now:() => time,
    fetch:(url, options) => new Promise(resolve => calls.push({url, options, resolve})),
    setTimeout(fn, delay) {
      const id = ++previousTimer;
      timers.set(id, {at:time + delay, fn});
      return id;
    },
    clearTimeout(id) { timers.delete(id); }});
  return {poller, calls, changes, clock, document,
    advance(delta) {
      const end = time + delta;
      for (;;) {
        const [id, timer] = [...timers].reduce((next, entry) => entry[1].at < (next[1]?.at ?? Infinity) ? entry : next, []);
        if (!timer || timer.at > end) break;
        timers.delete(id);
        time = timer.at;
        timer.fn();
      }
      time = end;
    },
    async respond(feed, index = calls.length - 1) {
      calls[index].resolve(feed instanceof Response ? feed : Response.json(feed));
      await new Promise(resolve => setImmediate(resolve));
    },
    event(name) { document.dispatchEvent(new Event(name)); }};
}

test('polls only when live and visible and aligns with the source publication', async () => {
  const s = setup({live:false, hidden:true});
  assert.equal(s.calls.length, 0);
  s.clock.live = true;
  s.event('city-time-change');
  assert.equal(s.calls.length, 0);
  s.document.hidden = false;
  s.event('visibilitychange');
  const {url, options} = s.calls[0];
  assert.equal(url, '/board.json');
  assert.equal(options.credentials, 'omit');
  assert.equal(options.redirect, 'error');
  await s.respond(board(start - 5 * minute));
  for (let frame = 0; frame < 300; frame++) s.poller.sync();
  s.advance(15 * minute - 1);
  assert.equal(s.calls.length, 1);
  s.advance(1);
  assert.equal(s.calls.length, 2);
  await s.respond(board(start - 5 * minute));
  assert.equal(s.changes.length, 1);
  s.advance(minute - 1);
  assert.equal(s.calls.length, 2);
  s.advance(1);
  assert.equal(s.calls.length, 3);
});

test('preserves accepted data through bad revisions, applying status and schedule expiry once', async () => {
  const s = setup({reject: feed => feed?.rejected});
  await s.respond(board());
  s.advance(20 * minute);
  await s.respond(board(start + 21 * minute));
  s.advance(minute);
  await s.respond(board(start - minute));
  s.advance(minute);
  await s.respond({...board(start + 20 * minute), rejected:true});
  s.advance(minute);
  await s.respond(new Response('x'.repeat(600_001)));
  s.advance(minute);
  await s.respond(new Response('{}', {headers:{'Content-Length':'600001'}}));
  assert.equal(s.changes.length, 1);
  s.advance(minute);
  assert.deepEqual(s.changes.map(c => c.mode), ['status', 'schedule']);
  s.advance(5 * minute);
  assert.deepEqual(s.changes.map(c => c.mode), ['status', 'schedule', undefined]);
  assert.equal(s.changes.at(-1).feed, null);
});

test('manual time clears the selected board and Now reapplies cached data without another request', async () => {
  const s = setup();
  await s.respond(board());
  s.clock.live = false;
  s.event('city-time-change');
  assert.equal(s.changes.at(-1).feed, null);
  s.clock.live = true;
  s.poller.sync();
  assert.equal(s.changes.at(-1).mode, 'status');
  assert.equal(s.calls.length, 1);
  s.advance(20 * minute);
  const old = s.calls[1];
  s.clock.day = '2026-02-02';
  s.event('city-time-change');
  assert.equal(old.options.signal.aborted, true);
  assert.equal(s.changes.at(-1).mode, 'schedule');
  await s.respond(board(start + 20 * minute));
  assert.equal(s.changes.at(-1).mode, 'schedule');
});

test('aborts on timeout and visibility loss, and stops after disposal', async () => {
  const s = setup();
  s.advance(8_000);
  assert.equal(s.calls[0].options.signal.aborted, true);
  await s.respond(board());
  assert.equal(s.changes.length, 0);
  s.advance(minute - 8_000);
  assert.equal(s.calls.length, 2);
  s.document.hidden = true;
  s.event('visibilitychange');
  assert.equal(s.calls[1].options.signal.aborted, true);
  s.advance(20 * minute);
  assert.equal(s.calls.length, 2);
  s.document.hidden = false;
  s.event('visibilitychange');
  assert.equal(s.calls.length, 3);
  s.poller.dispose();
  assert.equal(s.calls[2].options.signal.aborted, true);
  await s.respond(board());
  s.advance(20 * minute);
  s.event('visibilitychange');
  s.event('city-time-change');
  s.poller.sync();
  assert.equal(s.calls.length, 3);
  assert.equal(s.changes.length, 0);
});
