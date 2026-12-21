// ?perf=report: an on-device performance report (game/README.md, "Measure performance").
//
// After the scene is ready the page flies the bench route (perf.js runBench) by itself in the chosen device profile,
// then shows a full-screen panel with a compact JSON summary and a one-line headline, with Copy and Share buttons
// for a phone without a debugger. The report stays on the device unless the person copies or shares it: nothing is
// uploaded. The summary builder and the clipboard helpers take plain data and an injected environment, so
// the unit tests run them without a browser.
import {runBench} from './perf.js';

const REPORT_VERSION = 1;
const SEGMENT_KEYS = ['name', 'status', 'settle_ms', 'distance_m', 'hour', 'hour_applied', 'seconds', 'frames', 'median_ms', 'p95_ms', 'worst_ms', 'frames_over_50_ms', 'renders',
  'render_cpu_median_ms', 'frame_cost_basis', 'frame_cost_median_ms', 'frame_cost_p95_ms', 'gpu',
  'main_calls', 'main_triangles', 'shadow_calls', 'shadow_triangles'];
const pick = (source, keys) => Object.fromEntries(keys.filter(key => source?.[key] !== undefined).map(key => [key, source[key]]));
const maxOf = (segments, key) => Math.max(0, ...segments.map(segment => segment[key] ?? 0));

// One line a person can read at a glance, and a second with the cost and the device.
export function reportHeadline(summary) {
  const all = summary.overall;
  if (!all || all.p95_ms == null) return {headline: summary.error ? `Report failed: ${summary.error}` : 'No frames were measured', detail: ''};
  const hitches = all.frames_over_50_ms;
  const headline = `p95 ${all.p95_ms} ms, ${hitches ? `${hitches} hitch${hitches === 1 ? '' : 'es'} over 50 ms` : 'no hitches over 50 ms'}`;
  const cost = all.frame_cost_median_ms == null ? '' : `frame cost ${all.frame_cost_median_ms} ms median, ${all.frame_cost_p95_ms} ms p95 (${all.frame_cost_basis === 'cpu+gpu' ? 'CPU + GPU' : 'CPU only'})`;
  const gpu = all.gpu === 'unavailable' ? 'GPU timing unavailable in this browser'
    : all.gpu ? `GPU main ${all.gpu.main_median_ms} ms, shadow ${all.gpu.shadow_median_ms ?? '–'} ms` : '';
  const timedOut = (summary.stops ?? []).filter(stop => stop.status === 'timeout').map(stop => stop.name);
  const stops = timedOut.length ? `tiles still loading at ${timedOut.join(', ')} (timeout)` : '';
  const detail = [cost, gpu, stops, summary.device?.profile ? `${summary.device.profile} profile` : ''].filter(Boolean).join(' · ');
  return {headline, detail};
}

// input: {result: runBench's result, snapshot: perf.snapshot(), build: {commit, time}, label, profile, scene: {url, version,
// hash}, tiles, clock, userAgent, date}. Returns the compact summary that is shown, copied and shared.
export function buildReport({result, snapshot = null, build = null, label = null, profile = null, scene = {}, tiles = null,
  clock = null, userAgent = null, date = new Date().toISOString(), error = null} = {}) {
  const segments = (result?.segments ?? []).map(segment => pick(segment, SEGMENT_KEYS));
  const summary = {
    report: REPORT_VERSION,
    date,
    build: {commit: build?.commit ?? null, time: build?.time ?? null, label},
    scene: {title: result?.scene?.title ?? null, buildings: result?.scene?.buildings ?? null, ...scene},
    user_agent: userAgent ?? result?.user_agent ?? null,
    device: profile ? {profile: profile.name, reasons: profile.reasons ?? [], forced: Boolean(profile.forced),
      recovered: Boolean(profile.recovered), signals: profile.signals ?? null} : null,
    canvas: result?.canvas ?? snapshot?.canvas ?? null,
    clock,
    overall: result?.overall ? pick(result.overall, ['frames', 'median_ms', 'p95_ms', 'worst_ms', 'frames_over_50_ms',
      'frame_cost_basis', 'frame_cost_median_ms', 'frame_cost_p95_ms', 'gpu']) : null,
    segments,
    // A route of stops (bench-route.js, tiled scenes): each stop by name, `settled` or `timeout` (the tiles of the view were
    // not all in when the wait ran out; the stop was measured anyway) and how long the wait took.
    ...(result?.route?.stops ? {route_source: result.route.source ?? null, stops: result.route.stops} : {}),
    draw: {main_calls_max: maxOf(segments, 'main_calls'), main_triangles_max: maxOf(segments, 'main_triangles'),
      shadow_calls_max: maxOf(segments, 'shadow_calls'), shadow_triangles_max: maxOf(segments, 'shadow_triangles')},
    gpu_rolling: result?.gpu ?? snapshot?.gpu ?? null,
    long_tasks: {count: result?.long_tasks?.count ?? null, max_ms: result?.long_tasks?.max_ms ?? null,
      total_ms: result?.long_tasks?.total_ms ?? null, long_animation_frames: result?.long_tasks?.long_animation_frames ?? snapshot?.long_tasks?.long_animation_frames ?? null,
      last: (result?.long_tasks?.last ?? snapshot?.long_tasks?.last ?? []).slice(-8)},
    tiles,
    js_heap: result?.js_heap ?? null,
    renderer_memory: result?.renderer_memory ?? null,
    milestones_ms: result?.milestones_ms ?? null,
    ...(error ? {error: String(error)} : {}),
  };
  return {...reportHeadline(summary), ...summary};
}

export const reportText = summary => JSON.stringify(summary, null, 1);

// Copy to the clipboard where the page may (secure context), else through a selected textarea. Returns 'clipboard',
// 'textarea', or null when both fail (the panel then selects the text for a manual copy).
export async function copyText(text, env = globalThis) {
  try {
    if (env.navigator?.clipboard?.writeText) {
      await env.navigator.clipboard.writeText(text);
      return 'clipboard';
    }
  } catch { /* not allowed here: fall back */ }
  const doc = env.document;
  if (!doc?.body) return null;
  const area = doc.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  Object.assign(area.style, {position: 'fixed', top: '0', left: '0', opacity: '0'});
  doc.body.append(area);
  let copied = false;
  try {
    area.focus();
    area.select();
    area.setSelectionRange?.(0, text.length);
    copied = Boolean(doc.execCommand?.('copy'));
  } catch { /* blocked */ }
  area.remove();
  return copied ? 'textarea' : null;
}

// The share sheet, where the browser has one. Returns 'shared', 'cancelled' or 'unavailable'.
export async function shareText(text, title, env = globalThis) {
  if (typeof env.navigator?.share !== 'function') return 'unavailable';
  try {
    await env.navigator.share({title, text});
    return 'shared';
  } catch (error) {
    return error?.name === 'AbortError' ? 'cancelled' : 'unavailable';
  }
}

const FONT = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
function element(doc, tag, style = {}, text = '') {
  const node = doc.createElement(tag);
  Object.assign(node.style, style);
  if (text) node.textContent = text;
  return node;
}

// The full-screen result: plain dark panel, system font, no decoration.
export function showReport(summary, env = globalThis) {
  const doc = env.document;
  const text = reportText(summary);
  const root = element(doc, 'div', {position: 'fixed', inset: '0', zIndex: 2000, overflow: 'auto', boxSizing: 'border-box',
    padding: 'max(16px, env(safe-area-inset-top)) 16px 24px', background: '#14181b', color: '#e8eef0', font: `15px/1.45 ${FONT}`});
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Performance report');
  root.append(element(doc, 'h1', {margin: '0 0 4px', font: `600 20px/1.3 ${FONT}`}, summary.headline));
  root.append(element(doc, 'p', {margin: '0 0 14px', color: '#aab6bb'}, summary.detail));
  const row = element(doc, 'div', {display: 'flex', gap: '10px', flexWrap: 'wrap', margin: '0 0 8px'});
  const status = element(doc, 'p', {margin: '0 0 12px', minHeight: '1.4em', color: '#aab6bb'});
  status.setAttribute('aria-live', 'polite');
  const pre = element(doc, 'pre', {margin: 0, padding: '10px', whiteSpace: 'pre-wrap', wordBreak: 'break-word', userSelect: 'text',
    font: '12px/1.4 ui-monospace, Menlo, monospace', background: '#0d1012', borderRadius: '4px'}, text);
  const button = (label, onClick) => {
    const node = element(doc, 'button', {minHeight: '44px', padding: '0 18px', font: `600 15px ${FONT}`, color: '#e8eef0',
      background: '#2a3237', border: '1px solid #4a5860', borderRadius: '6px', cursor: 'pointer'}, label);
    node.type = 'button';
    node.addEventListener('click', onClick);
    row.append(node);
    return node;
  };
  button('Copy', async () => {
    const how = await copyText(text, env);
    status.textContent = how ? 'Copied.' : 'Copying is blocked here: select the text below and copy it.';
    if (!how) { const range = doc.createRange?.(); if (range) { range.selectNodeContents(pre); const sel = env.getSelection?.(); sel?.removeAllRanges(); sel?.addRange(range); } }
  });
  if (typeof env.navigator?.share === 'function') {
    button('Share', async () => {
      const how = await shareText(text, `Performance report ${summary.build?.label ?? ''}`.trim(), env);
      status.textContent = how === 'shared' ? 'Shared.' : how === 'cancelled' ? '' : 'Sharing is not available: use Copy.';
    });
  }
  button('Close', () => root.remove());
  root.append(row, status, pre);
  doc.body.append(root);
  return root;
}

function showProgress(doc, duration = 'about 30 s') {
  const node = element(doc, 'div', {position: 'fixed', left: '50%', top: '12px', transform: 'translateX(-50%)', zIndex: 1500,
    padding: '6px 12px', borderRadius: '4px', pointerEvents: 'none', background: 'rgba(20, 24, 27, 0.85)', color: '#e8eef0',
    font: `13px/1.3 ${FONT}`}, `Measuring performance: ${duration}, keep this tab open.`);
  node.setAttribute('role', 'status');
  doc.body.append(node);
  return node;
}

// Flies the route and shows the report. `viewer` is runBench's viewer; `context()` returns what the report names
// about this page once the route is done: {build, label, profile, scene, tiles, clock}.
export async function runReport(perf, viewer, context, env = globalThis) {
  const progress = showProgress(env.document, viewer?.stops?.length ? 'about a minute or two' : 'about 30 s');
  let wake = null;
  try { wake = await env.navigator?.wakeLock?.request?.('screen'); } catch { /* the screen may dim */ }
  let summary;
  try {
    const result = await runBench(perf, viewer);
    summary = buildReport({result, snapshot: perf.snapshot(), userAgent: env.navigator?.userAgent, ...context()});
  } catch (error) {
    console.error('Performance report failed', error);
    summary = buildReport({snapshot: perf.snapshot(), userAgent: env.navigator?.userAgent, error: error?.message ?? error, ...context()});
  }
  progress.remove();
  try { await wake?.release?.(); } catch { /* already released */ }
  perf.report = summary;
  perf.reportDone = true;
  showReport(summary, env);
  return summary;
}
