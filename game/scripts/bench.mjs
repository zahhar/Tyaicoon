// Run the viewer's scripted benchmark (?bench=1&perf=loop) in Chromium and print the result as JSON.
// Usually called by `./city municipal bench <area>`, which starts the preview server and adds machine and commit data.
// Usage: node game/scripts/bench.mjs --url <preview url> [--out file.json] [--width 1024 --height 800 --dpr 2]
//        [--gpu metal|default|swiftshader] [--browser chrome|headless-shell|<path>] [--headed] [--uncapped]
//        [--query trees=two] [--throttle <Mbit/s> [--latency 40] [--start overview|default] [--runs 3] [--linger 0]
//        [--encoding cf|zstd|br|gzip|none] [--playable-shot <dir>]]
// The JSON result keeps every field of window.__perf.result: per segment frame intervals, render CPU, gpu (or 'unavailable'),
// frame cost (CPU render + GPU), long tasks and long animation frames; `overall` pools the route.
// The route is the page's own (game/src/bench-route.js, the same one `?perf=report` flies): the overview route for a scene
// that is not tiled, the stops of the manifest's `bench.stops` or the stops derived from the home view for a tiled one.
// `--query benchTimeout=20` sets the wait per stop in seconds; a stop that times out is reported as `timeout`.
// The city clock is fixed at 12:00 local time (sun up, shadows measured) unless --query sets time=.
// --throttle measures a cold load instead of the frame loop (docs/MUNICIPAL.md R8): every run uses a fresh
// browser context (empty HTTP cache) behind a proxy that limits all requests, workers included, to one shared
// link (lib/throttle.mjs; 0 = unlimited, requests still logged). It reports the times of the first frame, the
// playable frame and scene-ready (marks defined in game/src/perf.js), the wire bytes delivered before each, the
// main-thread long tasks between playable and scene-ready, and every request. --start default opens
// the game's default start view (no bench parameters) instead of the benchmark overview. --encoding sets the
// wire compression (default cf: as the public Cloudflare site serves it, zstd for Chrome; gzip: the preview
// server's own gzip, as measured before 2026-12-05). --playable-shot saves the canvas as soon as the playable mark
// is set (<dir>/<start>-<rate>-run<n>.png), to check that nothing is missing to the background while loading.
import {mkdirSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {canvasInfo, gpuInfo, launch, parseArgs, watchConsole, withParams} from './lib/browser.mjs';
import {ENCODINGS, requestGroup, startThrottle} from './lib/throttle.mjs';
import {COLD_LOAD_MARKS, coldLoadMoments} from './lib/cold-load.mjs';

const opts = parseArgs(process.argv.slice(2), {width: '1024', height: '768', dpr: '2', gpu: 'metal',
  browser: 'chrome', timeout: '300'});
if (!opts.url) throw new Error('--url is required');

const {instance, launch: launchInfo} = await launch(opts);
try {
  if (opts.throttle !== undefined) {
    await coldLoads();
    process.exit(0);
  }
  const context = await instance.newContext({viewport: {width: +opts.width, height: +opts.height},
    deviceScaleFactor: +opts.dpr});
  const page = await context.newPage();
  const consoleMessages = watchConsole(page);
  const extra = {time: '12:00', ...(opts.query ? Object.fromEntries(new URLSearchParams(String(opts.query))) : {})};
  const url = withParams(opts.url, {bench: '1', perf: 'loop', ...extra});
  const started = Date.now();
  await page.goto(url, {waitUntil: 'load'});
  const timeout = +opts.timeout * 1000;
  try {
    await page.waitForFunction(() => window.__perf && window.__perf.done === true, null, {timeout, polling: 250});
  } catch (error) {
    const state = await page.evaluate(() => ({perf: typeof window.__perf, sceneReady: typeof window.__sceneReady}));
    throw new Error(`Benchmark did not finish within ${opts.timeout}s (window.__perf: ${state.perf}, ` +
      `__sceneReady: ${state.sceneReady}). Console: ${consoleMessages.slice(-5).join(' | ')}`);
  }
  let result = await page.evaluate(() => window.__perf.result);
  if (typeof result === 'string') result = JSON.parse(result);
  // Retained JS heap: usedJSHeapSize also counts garbage not yet collected, so collect first (CDP).
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('HeapProfiler.collectGarbage');
    result.js_heap_after_gc_mb = await page.evaluate(() => Math.round(performance.memory.usedJSHeapSize / 1048576));
  } catch {}
  // The result carries gpu / frame cost per segment and overall (docs: game/README.md, "Measure performance"); one line
  // on stderr so a run shows them without opening the JSON. GPU time needs EXT_disjoint_timer_query_webgl2.
  const all = result.overall;
  if (all) {
    const gpu = all.gpu === 'unavailable' ? 'gpu unavailable' : `gpu main ${all.gpu.main_median_ms} ms, shadow ${all.gpu.shadow_median_ms ?? '-'} ms`;
    console.error(`bench: p95 ${all.p95_ms} ms, ${all.frames_over_50_ms} frames over 50 ms, frame cost ${all.frame_cost_median_ms} / ` +
      `${all.frame_cost_p95_ms} ms (${all.frame_cost_basis}), ${gpu}`);
  }
  const stops = result.route?.stops;
  if (stops) {
    console.error(`bench: stops (${result.route.source}): ${stops.map(stop => `${stop.name} ${stop.status} ${stop.settle_ms} ms`).join(', ')}`);
    const late = stops.filter(stop => stop.status === 'timeout');
    if (late.length) console.error(`bench: WARNING ${late.length} stop(s) timed out waiting for tiles: ${late.map(stop => stop.name).join(', ')}`);
  }
  const output = {
    url,
    browser: launchInfo,
    user_agent: await page.evaluate(() => navigator.userAgent),
    gpu: await gpuInfo(page),
    viewport: {css_width: +opts.width, css_height: +opts.height, device_scale_factor: +opts.dpr,
      ...(await canvasInfo(page))},
    wall_clock_s: (Date.now() - started) / 1000,
    // Requested and displayed local time; null when the scene has no clock.
    clock: {requested: extra.time, local: await page.evaluate(() => document.getElementById('city-time')?.value || null)},
    console: consoleMessages,
    result,
  };
  const text = JSON.stringify(output, null, 2);
  if (opts.out) writeFileSync(opts.out, text + '\n');
  else process.stdout.write(text + '\n');
} finally {
  await instance.close();
}

function median(values) {
  const sorted = values.filter(v => v !== null && v !== undefined).sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null;
}

// Start-up order (docs/MUNICIPAL.md R8): when scene.json was received and when the first tile file (leaf render
// file or baked parent, from the page or a worker) was requested, in ms after the page's time origin.
function startOrder(requests, origin) {
  const manifest = requests.find(r => requestGroup(r.url) === 'manifest' && r.end);
  const starts = requests.filter(r => ['leaf render', 'baked parent'].includes(requestGroup(r.url))).map(r => r.start);
  const scene = manifest ? Math.round(manifest.end - origin) : null;
  const tile = starts.length ? Math.round(Math.min(...starts) - origin) : null;
  return {scene_received_ms: scene, first_tile_request_ms: tile,
    first_tile_request_after_scene_ms: scene === null || tile === null ? null : tile - scene};
}

// One cold load per run; the result keeps every run and the median of each figure.
async function coldLoads() {
  const mbit = Number(opts.throttle === true ? 0 : opts.throttle);
  const latencyMs = Number(opts.latency ?? 40);
  const start = opts.start ?? 'overview';
  if (!['overview', 'default'].includes(start)) throw new Error(`Unknown --start ${start}`);
  const encoding = opts.encoding ?? 'cf';
  if (!ENCODINGS.includes(encoding)) throw new Error(`Unknown --encoding ${encoding} (${ENCODINGS.join('|')})`);
  const extra = opts.query ? Object.fromEntries(new URLSearchParams(String(opts.query))) : {};
  const params = start === 'overview' ? {bench: '1', perf: 'loop', time: '12:00', ...extra} : {time: '12:00', ...extra};
  const runs = [];
  for (let run = 0; run < Number(opts.runs ?? 3); run++) {
    const proxy = await startThrottle(opts.url, {mbit, latencyMs, encoding});
    const context = await instance.newContext({viewport: {width: +opts.width, height: +opts.height},
      deviceScaleFactor: +opts.dpr});
    try {
      const page = await context.newPage();
      const consoleMessages = watchConsole(page);
      // Main-thread long tasks from the start (perf.js observes them only with perf flags).
      await page.addInitScript(() => {
        window.__benchLongTasks = [];
        try {
          new PerformanceObserver(list => {
            for (const entry of list.getEntries()) window.__benchLongTasks.push([entry.startTime, entry.duration]);
          }).observe({type: 'longtask', buffered: true});
        } catch { /* Chromium only */ }
        // The first draw call into a page canvas's own framebuffer (not a render target): when the first frame was
        // drawn, measured the same way for any viewer build (cross-check of the first-frame mark).
        window.__firstCanvasDraw = null;
        const proto = window.WebGL2RenderingContext?.prototype;
        if (!proto) return;
        const bind = proto.bindFramebuffer;
        proto.bindFramebuffer = function (target, framebuffer) {
          if (target !== this.READ_FRAMEBUFFER) this.__benchTarget = framebuffer;
          return bind.call(this, target, framebuffer);
        };
        for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements']) {
          const draw = proto[name];
          proto[name] = function (...args) {
            if (window.__firstCanvasDraw === null && !this.__benchTarget && this.canvas?.isConnected) window.__firstCanvasDraw = performance.now();
            return draw.apply(this, args);
          };
        }
      });
      const url = withParams(proxy.url, params);
      const navigated = Date.now();
      await page.goto(url, {waitUntil: 'commit', timeout: +opts.timeout * 1000});
      let playableShot = null;
      if (opts.playableShot) {
        try {
          await page.waitForFunction(() => performance.getEntriesByName('playable', 'mark').length > 0, null,
            {timeout: +opts.timeout * 1000, polling: 'raf'});
          const dir = String(opts.playableShot);
          mkdirSync(dir, {recursive: true});
          playableShot = join(dir, `${start}-${mbit || 'unthrottled'}-run${run + 1}.png`);
          const taken = await page.evaluate(() => performance.now());
          await page.locator('#viewport canvas').screenshot({path: playableShot, animations: 'disabled', caret: 'hide', scale: 'css'});
          playableShot = {file: playableShot, requested_ms: Math.round(taken)};
        } catch (error) {
          playableShot = {error: String(error.message ?? error)};
        }
      }
      try {
        await page.waitForFunction(() => performance.getEntriesByName('scene-ready', 'mark').length > 0, null,
          {timeout: +opts.timeout * 1000, polling: 50});
      } catch (error) {
        const steps = await page.evaluate(() => document.getElementById('scene-status')?.textContent ?? null).catch(() => null);
        throw new Error(`No scene-ready within ${opts.timeout}s (status: ${steps}; ${proxy.requests.length} requests, ` +
          `${proxy.requests.filter(r => !r.end).length} open). Console: ${consoleMessages.slice(-5).join(' | ')}`);
      }
      const page_ = await page.evaluate(names => ({
        origin: performance.timeOrigin,
        marks: Object.fromEntries(names.map(name => [name, performance.getEntriesByName(name, 'mark')[0]?.startTime ?? null])),
        steps: window.__viewer?.camera?.loadSteps?.() ?? [],
        longTasks: window.__benchLongTasks ?? [],
        firstCanvasDraw: window.__firstCanvasDraw,
        // Tile loads (tiles.js 'tile <key>' measures): request start, when the worker job was posted and when the
        // tile was shown, in ms after the time origin; parents have keys 'L<level>:…'.
        tiles: performance.getEntriesByType('measure').filter(entry => entry.name.startsWith('tile ')).map(entry => ({
          key: entry.name.slice(5), start_ms: Math.round(entry.startTime),
          posted_ms: entry.detail?.done != null && entry.detail?.roundTrip != null ? Math.round(entry.detail.done - entry.detail.roundTrip) : null,
          built_ms: entry.detail?.done != null ? Math.round(entry.detail.done) : null,
          shown_ms: Math.round(entry.startTime + entry.duration)})),
      }), COLD_LOAD_MARKS);
      if (+opts.linger > 0) await page.waitForTimeout(+opts.linger * 1000);
      const moments = coldLoadMoments(page_, proxy.bytesBefore);
      const playable = moments.playable_ms;
      const at = ms => ms === null ? null : page_.origin + ms;
      const round = v => v === null ? null : Math.round(v);
      runs.push({
        ...moments,
        first_canvas_draw_ms: round(page_.firstCanvasDraw ?? null),
        ...(playableShot ? {playable_shot: playableShot} : {}),
        bytes_total: proxy.bytesBefore(Infinity),
        ...startOrder(proxy.requests, page_.origin),
        // When the last response that ended before the playable frame ended: the network part of that wait.
        last_byte_before_playable_ms: playable === null ? null : round(Math.max(0, ...proxy.requests
          .filter(r => r.end && r.end <= at(playable)).map(r => r.end - page_.origin))),
        navigation_to_origin_ms: Math.round(page_.origin - navigated),
        steps: page_.steps,
        tiles: page_.tiles,
        console: consoleMessages,
        requests: proxy.requests.map(r => ({
          file: decodeURIComponent(r.url.split('?')[0]), group: requestGroup(r.url), status: r.status,
          from_worker: Boolean(r.referer && /\.js(\?|$)/.test(r.referer)),
          start_ms: Math.round(r.start - page_.origin), first_byte_ms: r.firstByte && Math.round(r.firstByte - page_.origin),
          end_ms: r.end && Math.round(r.end - page_.origin), wire_bytes: r.wireBytes, decoded_bytes: r.decodedBytes,
          encoding: r.encoding, content_type: r.contentType ?? null, ...(r.error ? {error: r.error} : {})})),
      });
    } finally {
      await context.close();
      await proxy.close();
    }
  }
  const keys = ['first_frame_ms', 'first_canvas_draw_ms', 'playable_ms', 'last_byte_before_playable_ms', 'complete_frame_ms', 'scene_ready_ms',
    'bytes_before_first_frame', 'bytes_before_playable', 'bytes_before_scene_ready', 'long_tasks_after_playable_over_50', 'bytes_total', 'scene_received_ms', 'first_tile_request_ms', 'first_tile_request_after_scene_ms'];
  const output = {
    kind: 'cold-load', url: withParams(opts.url, params), start, browser: launchInfo,
    network: {download_mbit_s: mbit || null, latency_ms: latencyMs, shared_link: true, cache: 'fresh context (empty)',
      encoding, encoding_note: encoding === 'cf' ? 'as the public Cloudflare site: zstd 3 > br 4 > gzip 6 by ' +
        'Accept-Encoding, compressible content types only' : encoding === 'gzip' ? 'preview server gzip level 6' : encoding,
      method: 'throttling proxy in front of the preview server (game/scripts/lib/throttle.mjs)'},
    viewport: {css_width: +opts.width, css_height: +opts.height, device_scale_factor: +opts.dpr},
    median: Object.fromEntries(keys.map(k => [k, median(runs.map(r => r[k]))])),
    runs,
  };
  const text = JSON.stringify(output, null, 2);
  if (opts.out) writeFileSync(opts.out, text + '\n');
  else process.stdout.write(text + '\n');
  await instance.close();
}
