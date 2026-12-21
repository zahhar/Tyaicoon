import test from 'node:test';
import assert from 'node:assert/strict';
import {createLongTaskLog} from '../src/long-tasks.js';

// A stand-in PerformanceObserver that delivers buffered entries per type as soon as it observes.
function fakeEnv(entriesByType, supported) {
  class Observer {
    constructor(callback) { this.callback = callback; }
    observe({type}) {
      if (!supported.includes(type)) throw new TypeError('unsupported entry type');
      const entries = entriesByType[type] ?? [];
      this.callback({getEntries: () => entries});
    }
  }
  Observer.supportedEntryTypes = supported;
  return {PerformanceObserver: Observer};
}

test('counts, total and worst per type, the last 20 entries, and script attribution for long animation frames', () => {
  const log = createLongTaskLog({limit: 20});
  const env = fakeEnv({
    longtask: Array.from({length: 25}, (_, i) => ({startTime: 1000 + i * 100, duration: 50 + i})),
    'long-animation-frame': [{startTime: 5000.4, duration: 120.6, blockingDuration: 70, scripts: [
      {invoker: 'a', invokerType: 'event-listener', sourceURL: 'https://x.test/assets/main.js?v=3', sourceFunctionName: 'tick', duration: 30},
      {invoker: 'b', invokerType: 'user-callback', sourceURL: 'https://x.test/assets/tile.js', sourceFunctionName: 'build', duration: 80},
    ]}],
  }, ['longtask', 'long-animation-frame']);
  assert.deepEqual(log.observe(env), ['longtask', 'long-animation-frame']);
  const summary = log.summary();
  assert.equal(summary.longtask.count, 25);
  assert.equal(summary.longtask.worst_ms, 74);
  assert.equal(summary.longtask.total_ms, 25 * 50 + 300);
  assert.equal(summary.long_animation_frames.count, 1);
  assert.equal(summary.long_animation_frames.worst_ms, 121);
  assert.equal(summary.last.length, 20);
  const frame = summary.last.at(-1);
  assert.equal(frame.type, 'long-animation-frame');
  assert.equal(frame.start_ms, 5000);
  assert.equal(frame.blocking_ms, 70);
  assert.deepEqual(frame.scripts.map(script => script.fn), ['build', 'tick']);
  assert.equal(frame.scripts[0].source, 'assets/tile.js');
  assert.equal(frame.scripts[1].source, 'assets/main.js');
});

test('a browser without the entry types (Safari) gets an empty log and no error', () => {
  const none = createLongTaskLog();
  assert.deepEqual(none.observe({}), []);
  const safari = createLongTaskLog();
  assert.deepEqual(safari.observe(fakeEnv({}, ['mark', 'measure'])), []);
  assert.deepEqual(safari.summary(), {observing: [], longtask: 'unsupported', long_animation_frames: 'unsupported', last: []});
  // supportedEntryTypes missing, observe() throwing: still no error
  class Throws { observe() { throw new Error('nope'); } }
  assert.deepEqual(createLongTaskLog().observe({PerformanceObserver: Throws}), []);
});

test('longtask only: the other type reads unsupported; the bench can keep every long task', () => {
  const log = createLongTaskLog({retainAll: true, limit: 2});
  log.observe(fakeEnv({longtask: [{startTime: 1, duration: 60}, {startTime: 2, duration: 70}, {startTime: 3, duration: 80}]}, ['longtask']));
  const summary = log.summary();
  assert.equal(summary.long_animation_frames, 'unsupported');
  assert.equal(summary.longtask.count, 3);
  assert.equal(summary.last.length, 2);
  assert.deepEqual(log.all(), [{start_ms: 1, duration_ms: 60}, {start_ms: 2, duration_ms: 70}, {start_ms: 3, duration_ms: 80}]);
});
