// GPU time per pass with EXT_disjoint_timer_query_webgl2 (?perf=1; docs: game/README.md, "Measure performance").
//
// The GL calls are injected (`gl`, `ext`), so the queue logic runs against a fake context in the unit tests. The
// browser side (perf.js) wraps one rendered frame like this:
//   beginFrame(token) · begin('main') · [end() · begin('shadow') · end() · begin('main')] · endFrame()
// A TIME_ELAPSED query cannot be nested or overlap another one, so the shadow pass (which three.js renders inside
// renderer.render, before the main pass) pauses the main query. One frame may therefore hold several 'main' parts;
// their times are added. Results arrive some frames later: poll() reads a frame once all its queries report
// QUERY_RESULT_AVAILABLE. When GPU_DISJOINT_EXT is set the results in flight are invalid and are discarded.
// Safari and most phones do not offer the extension: createGpuTimer then returns an inert timer whose stats() is
// the string 'unavailable' (never zero).
import {frameStats} from './perf-stats.js';

export const GPU_EXTENSION = 'EXT_disjoint_timer_query_webgl2';
const NS_PER_MS = 1e6;
const round = value => Math.round(value * 1000) / 1000;

const inert = Object.freeze({
  available: false,
  beginFrame: token => token ?? null,
  begin: () => false,
  end: () => false,
  endFrame: () => {},
  poll: () => 0,
  pending: () => 0,
  stats: () => 'unavailable',
  dispose: () => {},
});

// gl: WebGL2RenderingContext; ext: the extension object, or null when missing; maxPending: frames kept waiting for
// their results (the oldest is dropped beyond it); window: samples in each rolling statistic; onFrame(token) is
// called when a frame's result arrives (token.gpu = {main_ms, shadow_ms | null, total_ms}) or is discarded
// (token.gpu stays null).
export function createGpuTimer({gl, ext, maxPending = 24, window = 120, onFrame = null} = {}) {
  if (!gl || !ext || typeof gl.createQuery !== 'function') return inert;
  const limit = Math.max(2, maxPending);
  const frames = [];
  const samples = {main: [], shadow: [], total: []};
  const counts = {frames: 0, dropped: 0, disjoint: 0};
  let current = null;
  let active = null;

  const remember = (list, value) => {
    list.push(value);
    if (list.length > window) list.shift();
  };
  const release = frame => { for (const part of frame.parts) gl.deleteQuery(part.query); };

  function settle(frame) {
    const sums = {main: 0, shadow: 0};
    const seen = {main: false, shadow: false};
    for (const part of frame.parts) {
      if (!frame.tainted) sums[part.label] += gl.getQueryParameter(part.query, gl.QUERY_RESULT) / NS_PER_MS;
      seen[part.label] = true;
    }
    release(frame);
    if (frame.tainted || !seen.main) {
      counts.disjoint += frame.tainted ? 1 : 0;
    } else {
      const gpu = {main_ms: round(sums.main), shadow_ms: seen.shadow ? round(sums.shadow) : null, total_ms: round(sums.main + sums.shadow)};
      frame.token.gpu = gpu;
      counts.frames++;
      remember(samples.main, gpu.main_ms);
      if (seen.shadow) remember(samples.shadow, gpu.shadow_ms);
      remember(samples.total, gpu.total_ms);
    }
    onFrame?.(frame.token);
  }

  const timer = {
    available: true,
    // Opens a frame; `token` (any object) receives `gpu` when its result is read.
    beginFrame(token = {}) {
      if (current) timer.endFrame();
      current = {token, parts: [], closed: false, tainted: false};
      token.gpu = null;
      frames.push(current);
      while (frames.length > limit) {
        const old = frames.shift();
        release(old);
        counts.dropped++;
        onFrame?.(old.token);
      }
      return token;
    },
    // Starts timing `label` ('main' or 'shadow'). Refused (false) outside a frame or while another query runs.
    begin(label) {
      if (!current || active) return false;
      const query = gl.createQuery();
      if (!query) return false;
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      active = {label, query};
      return true;
    },
    // Ends the running query. keep: false throws its result away (a shadow pass that drew nothing).
    end({keep = true} = {}) {
      if (!active) return false;
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      if (keep) current.parts.push(active); else gl.deleteQuery(active.query);
      active = null;
      return true;
    },
    endFrame() {
      if (active) timer.end();
      if (current) current.closed = true;
      current = null;
    },
    // Reads the frames whose queries have finished, oldest first. Returns how many were read.
    poll() {
      if (!frames.length) return 0;
      // Reading the flag clears it: results in flight when it was set cannot be trusted.
      if (gl.getParameter(ext.GPU_DISJOINT_EXT)) for (const frame of frames) frame.tainted = true;
      let read = 0;
      while (frames.length && frames[0].closed) {
        const frame = frames[0];
        if (!frame.parts.every(part => gl.getQueryParameter(part.query, gl.QUERY_RESULT_AVAILABLE))) break;
        frames.shift();
        settle(frame);
        read++;
      }
      return read;
    },
    pending: () => frames.length,
    stats: () => ({
      gpuMainMs: frameStats(samples.main),
      gpuShadowMs: frameStats(samples.shadow),
      gpuFrameMs: frameStats(samples.total),
      pending: frames.length, dropped: counts.dropped, disjoint: counts.disjoint,
    }),
    dispose() {
      if (active) timer.end({keep: false});
      for (const frame of frames) release(frame);
      frames.length = 0;
      current = null;
    },
  };
  return timer;
}

// Per-frame tokens ({cpu_ms, gpu}) summed up for a stretch of frames (a bench segment, the whole route):
// the GPU pass medians and the uncapped frame cost, CPU render ms plus GPU ms where the GPU time arrived.
// available false: gpu is 'unavailable' and the cost is the CPU render time alone.
export function summarizeFrames(tokens, available) {
  const cpu = tokens.map(token => token.cpu_ms).filter(Number.isFinite);
  if (!available) {
    const cost = frameStats(cpu);
    return {gpu: 'unavailable', frame_cost_basis: 'cpu', frame_cost_median_ms: cost.median_ms, frame_cost_p95_ms: cost.p95_ms};
  }
  const timed = tokens.filter(token => token.gpu && Number.isFinite(token.cpu_ms));
  const main = frameStats(timed.map(token => token.gpu.main_ms));
  const shadow = frameStats(timed.filter(token => token.gpu.shadow_ms != null).map(token => token.gpu.shadow_ms));
  const cost = frameStats(timed.map(token => token.cpu_ms + token.gpu.total_ms));
  return {
    gpu: {frames: timed.length, main_median_ms: main.median_ms, main_p95_ms: main.p95_ms,
      shadow_frames: shadow.frames, shadow_median_ms: shadow.median_ms, shadow_p95_ms: shadow.p95_ms},
    frame_cost_basis: 'cpu+gpu', frame_cost_median_ms: cost.median_ms, frame_cost_p95_ms: cost.p95_ms,
  };
}
