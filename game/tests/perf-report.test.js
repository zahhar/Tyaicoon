import test from 'node:test';
import assert from 'node:assert/strict';
import {buildReport, copyText, reportHeadline, reportText, shareText} from '../src/perf-report.js';

// What runBench returns, on a fictional scene (two segments and the shadow refresh).
const result = (gpu = 'unavailable') => ({
  scene: {title: 'Harbor', bbox: [0, 0, 1, 1], buildings: 120},
  segments: [
    {name: 'overview-hold', seconds: 2, frames: 120, median_ms: 8.3, p95_ms: 9.1, worst_ms: 12, frames_over_50_ms: 0, renders: 120,
      render_cpu_median_ms: 2.1, main_calls: 300, main_triangles: 1.2e6, shadow_calls: 0, shadow_triangles: 0,
      gpu, frame_cost_basis: gpu === 'unavailable' ? 'cpu' : 'cpu+gpu', frame_cost_median_ms: 2.1, frame_cost_p95_ms: 3, extra: 'dropped'},
    {name: 'orbit-360', seconds: 8, frames: 480, median_ms: 16.7, p95_ms: 22, worst_ms: 61, frames_over_50_ms: 3, renders: 480,
      render_cpu_median_ms: 4, main_calls: 420, main_triangles: 2e6, shadow_calls: 80, shadow_triangles: 5e5, gpu,
      frame_cost_basis: gpu === 'unavailable' ? 'cpu' : 'cpu+gpu', frame_cost_median_ms: 4, frame_cost_p95_ms: 6},
  ],
  overall: {frames: 600, median_ms: 16.6, p95_ms: 22, worst_ms: 61, frames_over_50_ms: 3, gpu,
    frame_cost_basis: gpu === 'unavailable' ? 'cpu' : 'cpu+gpu', frame_cost_median_ms: 4.2, frame_cost_p95_ms: 7.5},
  gpu,
  long_tasks: {count: 2, max_ms: 90, total_ms: 160, long_animation_frames: 'unsupported',
    last: Array.from({length: 12}, (_, i) => ({type: 'longtask', start_ms: i, duration_ms: 60}))},
  milestones_ms: {'first-frame': 900, playable: 1500, 'scene-ready': 4000},
  js_heap: null,
  canvas: {width: 780, height: 1688, dpr: 3},
  user_agent: 'ua',
});
const context = {build: {commit: 'abc1234', time: '2026-12-18T10:00:00Z'}, label: 'abc1234 12-18 10:00',
  profile: {name: 'low', reasons: ['touch-first device'], signals: {coarsePointer: true}, forced: false},
  scene: {url: '/city/scene.json', version: 3, hash: null}, tiles: {mb: 90, built: 40, pending: 0, held: 1, failed: 0, retried: 0},
  clock: '12:00', date: '2026-12-18T10:05:00.000Z'};

test('the summary names the build, device, per-segment timings, draw counts, long tasks and milestones', () => {
  const summary = buildReport({result: result(), ...context});
  assert.equal(summary.headline, 'p95 22 ms, 3 hitches over 50 ms');
  assert.match(summary.detail, /frame cost 4\.2 ms median, 7\.5 ms p95 \(CPU only\)/);
  assert.match(summary.detail, /GPU timing unavailable/);
  assert.match(summary.detail, /low profile/);
  assert.equal(summary.build.commit, 'abc1234');
  assert.deepEqual(summary.device, {profile: 'low', reasons: ['touch-first device'], forced: false, recovered: false, signals: {coarsePointer: true}});
  assert.deepEqual(summary.canvas, {width: 780, height: 1688, dpr: 3});
  assert.equal(summary.scene.title, 'Harbor');
  assert.equal(summary.scene.url, '/city/scene.json');
  assert.equal(summary.segments.length, 2);
  assert.equal(summary.segments[0].extra, undefined);
  assert.equal(summary.segments[1].gpu, 'unavailable');
  assert.deepEqual(summary.draw, {main_calls_max: 420, main_triangles_max: 2e6, shadow_calls_max: 80, shadow_triangles_max: 5e5});
  assert.equal(summary.long_tasks.count, 2);
  assert.equal(summary.long_tasks.last.length, 8);
  assert.equal(summary.milestones_ms.playable, 1500);
  assert.equal(summary.tiles.held, 1);
  assert.equal(summary.gpu_rolling, 'unavailable');
  // compact: one JSON document that survives a round trip
  assert.deepEqual(JSON.parse(reportText(summary)), JSON.parse(JSON.stringify(summary)));
});

test('with GPU times the headline carries them and the cost is CPU + GPU', () => {
  const gpu = {frames: 500, main_median_ms: 5.5, main_p95_ms: 9, shadow_frames: 40, shadow_median_ms: 1.8, shadow_p95_ms: 2.2};
  const summary = buildReport({result: result(gpu), ...context});
  assert.match(summary.detail, /\(CPU \+ GPU\)/);
  assert.match(summary.detail, /GPU main 5\.5 ms, shadow 1\.8 ms/);
  assert.deepEqual(summary.segments[1].gpu, gpu);
});

test('headline wording: one hitch, none, and a failed run', () => {
  const base = {overall: {p95_ms: 12.5, frames_over_50_ms: 1, frame_cost_median_ms: 3, frame_cost_p95_ms: 4, frame_cost_basis: 'cpu', gpu: 'unavailable'}};
  assert.equal(reportHeadline(base).headline, 'p95 12.5 ms, 1 hitch over 50 ms');
  assert.equal(reportHeadline({overall: {...base.overall, frames_over_50_ms: 0}}).headline, 'p95 12.5 ms, no hitches over 50 ms');
  const failed = buildReport({error: new Error('no road view'), ...context});
  assert.equal(failed.headline, 'Report failed: Error: no road view');
  assert.equal(failed.overall, null);
  assert.deepEqual(failed.segments, []);
});

// A browser stand-in for the clipboard helpers.
function fakeEnv({clipboard, copyCommand = true} = {}) {
  const added = [];
  const env = {
    added,
    navigator: clipboard === undefined ? {} : {clipboard},
    document: {
      body: {append: node => added.push(node)},
      createElement: () => {
        const node = {style: {}, attributes: {}, removed: false, value: '', setAttribute(k, v) { node.attributes[k] = v; },
          focus() {}, select() {}, setSelectionRange() {}, remove() { node.removed = true; }};
        return node;
      },
      execCommand: command => command === 'copy' && copyCommand,
    },
  };
  return env;
}

test('Copy uses the clipboard, then a textarea, and reports a blocked copy as null', async () => {
  const written = [];
  assert.equal(await copyText('{"a":1}', fakeEnv({clipboard: {writeText: async text => { written.push(text); }}})), 'clipboard');
  assert.deepEqual(written, ['{"a":1}']);

  const refused = fakeEnv({clipboard: {writeText: async () => { throw new Error('NotAllowedError'); }}});
  assert.equal(await copyText('x', refused), 'textarea');
  assert.equal(refused.added.length, 1);
  assert.equal(refused.added[0].removed, true);

  assert.equal(await copyText('x', fakeEnv()), 'textarea');
  assert.equal(await copyText('x', fakeEnv({copyCommand: false})), null);
  assert.equal(await copyText('x', {}), null);
});

test('Share needs navigator.share; a dismissed sheet is not an error', async () => {
  assert.equal(await shareText('x', 't', {navigator: {}}), 'unavailable');
  const calls = [];
  assert.equal(await shareText('x', 't', {navigator: {share: async data => { calls.push(data); }}}), 'shared');
  assert.deepEqual(calls, [{title: 't', text: 'x'}]);
  const dismissed = Object.assign(new Error('dismissed'), {name: 'AbortError'});
  assert.equal(await shareText('x', 't', {navigator: {share: async () => { throw dismissed; }}}), 'cancelled');
  assert.equal(await shareText('x', 't', {navigator: {share: async () => { throw new Error('denied'); }}}), 'unavailable');
});
