import test from 'node:test';
import assert from 'node:assert/strict';
import {createGpuTimer, summarizeFrames} from '../src/gpu-timer.js';
import {parseFlags} from '../src/perf.js';

// A fake WebGL2 context: queries become available after `latency` polls of the timer (each poll reads the disjoint
// flag once), and report the ns they were given.
function fakeGl({latency = 1} = {}) {
  let next = 1;
  const gl = {
    QUERY_RESULT: 'result', QUERY_RESULT_AVAILABLE: 'available',
    queries: new Map(), ticks: 0, running: null, deleted: new Set(), disjoint: false, errors: [], nsFor: [],
    createQuery() { const q = {id: next++}; gl.queries.set(q, {born: gl.ticks, ns: gl.nsFor.shift() ?? 1e6}); return q; },
    beginQuery(target, q) { if (target !== EXT.TIME_ELAPSED_EXT) gl.errors.push('target'); if (gl.running) gl.errors.push('nested'); gl.running = q; },
    endQuery(target) { if (!gl.running) gl.errors.push('no query'); gl.running = null; },
    deleteQuery(q) { gl.deleted.add(q); },
    getParameter(name) { if (name !== EXT.GPU_DISJOINT_EXT) return null; gl.ticks++; const value = gl.disjoint; gl.disjoint = false; return value; },
    getQueryParameter(q, name) {
      const state = gl.queries.get(q);
      if (gl.deleted.has(q)) gl.errors.push('read deleted');
      if (name === gl.QUERY_RESULT_AVAILABLE) return gl.ticks - state.born >= latency;
      return state.ns;
    },
  };
  return gl;
}
const EXT = {TIME_ELAPSED_EXT: 0x88bf, GPU_DISJOINT_EXT: 0x8fbb};

function frame(timer, {shadow = null, token = {}} = {}) {
  timer.beginFrame(token);
  timer.begin('main');
  if (shadow !== null) { timer.end(); timer.begin('shadow'); timer.end({keep: shadow}); timer.begin('main'); }
  timer.endFrame();
  return token;
}

test('without the extension the timer is inert and says unavailable, never zero', () => {
  for (const timer of [createGpuTimer({gl: fakeGl(), ext: null}), createGpuTimer({gl: null, ext: EXT}), createGpuTimer()]) {
    assert.equal(timer.available, false);
    assert.equal(timer.begin('main'), false);
    assert.equal(timer.poll(), 0);
    assert.equal(timer.stats(), 'unavailable');
    const token = {cpu_ms: 1};
    assert.equal(timer.beginFrame(token), token);
  }
});

test('main and shadow are timed apart, never nested, and results arrive a poll later', () => {
  const gl = fakeGl({latency: 2});
  const timer = createGpuTimer({gl, ext: EXT});
  gl.nsFor.push(0.5e6, 2e6, 1.5e6);   // main before the shadow pass, the shadow pass, main after it
  const token = frame(timer, {shadow: true});
  assert.deepEqual(gl.errors, []);
  assert.equal(timer.pending(), 1);
  assert.equal(timer.poll(), 0);          // not available yet
  assert.equal(token.gpu, null);
  assert.equal(timer.poll(), 1);
  assert.deepEqual(token.gpu, {main_ms: 2, shadow_ms: 2, total_ms: 4});
  assert.equal(gl.deleted.size, 3);       // every query deleted
  assert.equal(timer.pending(), 0);
  const stats = timer.stats();
  assert.equal(stats.gpuMainMs.median_ms, 2);
  assert.equal(stats.gpuShadowMs.median_ms, 2);
  assert.deepEqual(gl.errors, []);
});

test('a shadow pass that drew nothing is dropped, and a frame without one has no shadow time', () => {
  const gl = fakeGl({latency: 0});
  const timer = createGpuTimer({gl, ext: EXT});
  gl.nsFor.push(1e6, 9e6, 1e6);
  const idle = frame(timer, {shadow: false});
  assert.equal(gl.deleted.size, 1);       // the idle shadow query went at once
  gl.nsFor.push(3e6);
  const plain = frame(timer);
  assert.equal(timer.poll(), 2);
  assert.equal(idle.gpu.shadow_ms, null);
  assert.equal(idle.gpu.main_ms, 2);
  assert.equal(plain.gpu.shadow_ms, null);
  assert.equal(timer.stats().gpuShadowMs.frames, 0);
  assert.equal(gl.deleted.size, 4);
});

test('overlapping queries and queries outside a frame are refused', () => {
  const gl = fakeGl();
  const timer = createGpuTimer({gl, ext: EXT});
  assert.equal(timer.begin('main'), false);
  timer.beginFrame({});
  assert.equal(timer.begin('main'), true);
  assert.equal(timer.begin('shadow'), false);
  assert.equal(timer.end(), true);
  assert.equal(timer.end(), false);
  timer.begin('main');
  timer.endFrame();                        // closes a running query too
  assert.equal(gl.running, null);
  assert.deepEqual(gl.errors, []);
});

test('a disjoint event discards the results in flight', () => {
  const gl = fakeGl({latency: 0});
  const timer = createGpuTimer({gl, ext: EXT});
  const bad = frame(timer);
  gl.disjoint = true;
  assert.equal(timer.poll(), 1);
  assert.equal(bad.gpu, null);
  assert.equal(timer.stats().disjoint, 1);
  assert.equal(timer.stats().gpuMainMs.frames, 0);
  const good = frame(timer);
  timer.poll();
  assert.ok(good.gpu);
  assert.equal(gl.deleted.size, 2);
});

test('the pending queue is capped and dropped frames free their queries', () => {
  const gl = fakeGl({latency: 100});
  const dropped = [];
  const timer = createGpuTimer({gl, ext: EXT, maxPending: 4, onFrame: token => { if (!token.gpu) dropped.push(token); }});
  const tokens = Array.from({length: 7}, () => frame(timer));
  assert.equal(timer.pending(), 4);
  assert.equal(timer.stats().dropped, 3);
  assert.equal(gl.deleted.size, 3);
  assert.deepEqual(dropped, tokens.slice(0, 3));
  timer.dispose();
  assert.equal(gl.deleted.size, 7);
  assert.equal(timer.pending(), 0);
});

test('results are read in order and the rolling window is bounded', () => {
  const gl = fakeGl({latency: 0});
  const timer = createGpuTimer({gl, ext: EXT, window: 5});
  for (let i = 1; i <= 8; i++) { gl.nsFor.push(i * 1e6); frame(timer); }
  assert.equal(timer.poll(), 8);
  const main = timer.stats().gpuMainMs;
  assert.equal(main.frames, 5);
  assert.equal(main.median_ms, 6);
  assert.equal(main.worst_ms, 8);
});

test('segment summaries: cpu+gpu frame cost with the extension, cpu alone without', () => {
  const tokens = [
    {cpu_ms: 2, gpu: {main_ms: 4, shadow_ms: 1, total_ms: 5}},
    {cpu_ms: 3, gpu: {main_ms: 6, shadow_ms: null, total_ms: 6}},
    {cpu_ms: 4, gpu: null},   // result discarded or still in flight
  ];
  const on = summarizeFrames(tokens, true);
  assert.equal(on.frame_cost_basis, 'cpu+gpu');
  assert.equal(on.gpu.frames, 2);
  assert.equal(on.gpu.shadow_frames, 1);
  assert.equal(on.gpu.shadow_median_ms, 1);
  assert.equal(on.frame_cost_median_ms, 7);
  const off = summarizeFrames(tokens, false);
  assert.equal(off.gpu, 'unavailable');
  assert.equal(off.frame_cost_basis, 'cpu');
  assert.equal(off.frame_cost_median_ms, 3);
});

test('?perf=report turns the instruments on in continuous mode; no parameter leaves them off', () => {
  assert.deepEqual(parseFlags(''), {enabled: false, loop: false, bench: false, report: false, shots: false});
  assert.deepEqual(parseFlags('?perf=report'), {enabled: true, loop: true, bench: false, report: true, shots: false});
  assert.equal(parseFlags('?perf=1').loop, false);
  assert.equal(parseFlags('?perf=1').report, false);
});
