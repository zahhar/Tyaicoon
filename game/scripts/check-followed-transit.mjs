// SPDX-License-Identifier: GPL-3.0-or-later
// A followed trolleybus keeps one continuous position while the camera pans away and back
// simulation runs, then pans 1.5 km away (past the draw distance on phones) and back. Every frame records the
// vehicle's state on its own timeline (debug.traffic.transitState) and, while it is drawn, its drawn position.
// Fails when its metre along the route goes back or advances by more than speed × time + tolerance between two
// frames, or when the drawn position leaves its state's position.
// Usage: node game/scripts/check-followed-transit.mjs --url <preview url with ?scene=...> [--profile low|high]
//   [--out result.json] [--mode trolleybus]
import {mkdirSync, writeFileSync} from 'node:fs';
import {launch, parseArgs, withParams} from './lib/browser.mjs';

const opts = parseArgs(process.argv.slice(2), {profile: 'low', mode: 'trolleybus', tolerance: '0.75', away: '1500',
  seconds: '24', gpu: 'metal', browser: 'chrome'});
if (!opts.url) throw new Error('--url is required');
const phone = opts.profile !== 'high';
const {instance} = await launch(opts);
let result;
try {
  const context = await instance.newContext({viewport: phone ? {width: 393, height: 852} : {width: 1440, height: 900},
    deviceScaleFactor: phone ? 3 : 2, isMobile: phone, hasTouch: phone});
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(String(e).slice(0, 200)));
  await page.goto(withParams(opts.url, {survey: '0', perf: '1', profile: opts.profile}));
  await page.waitForFunction(() => window.__viewer?.debug?.traffic?.transitTrips?.().length > 0 &&
    window.__viewer.debug.traffic.busFootprints().length > 0, null, {timeout: 240000});
  // Wait until the shown time keeps up with the clock (startup catch-up is a separate matter).
  await page.waitForFunction(() => {
    const t = window.__viewer.debug.traffic, clock = t.seconds();
    return Math.abs(t.simulation.displayTime(null, clock) - clock) < .05;
  }, null, {timeout: 120000});
  result = await page.evaluate(async ({mode, away, seconds}) => {
    const {camera: cam, debug, } = window.__viewer, t = debug.traffic;
    const model = debug.streaming.model;
    // Display-only lane sequences do not use the traffic worker's simulated
    // trip flag. Require a moving state and an actual on-screen footprint.
    const footprints = new Map(t.busFootprints().map(f => [f.id, f]));
    const onScreen = f => {
      if (!f || !Number.isFinite(f.y)) return false;
      const p = new debug.THREE.Vector3(f.x, f.y + 1, f.z).project(debug.camera);
      return Math.abs(p.x) <= 1 && Math.abs(p.y) <= 1 && Math.abs(p.z) <= 1;
    };
    const displayOnly = Boolean(t.simulation?.bubbleLanePaths);
    const pick = t.transitTrips().filter(trip => trip.mode === mode &&
      (displayOnly ? onScreen(footprints.get(trip.id)) : trip.simulated))
      .map(trip => ({...trip, state: t.transitState(trip.id)}))
      .filter(trip => trip.state && (!displayOnly || trip.state.drawn) &&
        !trip.state.stopped && trip.state.speed > 3);
    if (!pick.length) return {error: 'no moving ' + mode + ' found'};
    const id = pick[0].id, start = cam.pose();
    const [x0, z0] = model.project(pick[0].state.xy);
    const frames = [];
    const t0 = performance.now(), duration = seconds * 1000;
    await new Promise(resolve => {
      const step = now => {
        const u = Math.min(1, (now - t0) / duration);
        // Follow for the first sixth, pan away, hold, pan back, follow again.
        const s = u < 1 / 6 ? 0 : u < 2 / 6 ? (u - 1 / 6) * 6 : u < 4 / 6 ? 1 : u < 5 / 6 ? 1 - (u - 4 / 6) * 6 : 0;
        const state = t.transitState(id);
        const [bx, bz] = state?.xy ? model.project(state.xy) : [x0, z0];
        // A streaming change can briefly leave the displayed clock undefined.
        // Never pass a non-finite target to the camera. Keep the sample so the
        // continuity check reports the missing state.
        if (Number.isFinite(bx) && Number.isFinite(bz)) {
          cam.flyTo({target: {x: bx + s * away, y: start.target.y, z: bz}, distance: 220}, {instant: true});
        }
        const drawn = t.busFootprints().find(f => f.id === id);
        frames.push({now, away: s, state: state && {time: state.time, meter: state.meter, speed: state.speed,
          x: state.xy ? bx : NaN, z: state.xy ? bz : NaN}, drawn: drawn ? [drawn.x, drawn.z] : null});
        if (u < 1) requestAnimationFrame(step); else resolve();
      };
      requestAnimationFrame(step);
    });
    return {id, frames};
  }, {mode: opts.mode, away: +opts.away, seconds: +opts.seconds});
  result.errors = errors;
  await context.close();
} finally {
  await instance.close();
}
if (result.error) { console.error(result.error); process.exit(1); }
const tol = +opts.tolerance, issues = [];
let drawnFrames = 0, awayHidden = 0, maxOffset = 0;
let previous;
for (let i = 0; i < result.frames.length; i++) {
  const b = result.frames[i].state;
  if (!b || ![b.time, b.meter, b.speed, b.x, b.z].every(Number.isFinite)) {
    issues.push({i, kind: 'invalid state', state: b});
    continue;
  }
  if (previous) {
    const a = previous, dt = b.time - a.time, advance = b.meter - a.meter;
    const allowed = (Math.max(a.speed, b.speed) * 1.1 + 2 * Math.max(0, dt)) * Math.max(0, dt) + tol;
    if (dt < 0) issues.push({i, kind: 'clock went back', dt: +dt.toFixed(3)});
    if (advance < -.05) issues.push({i, kind: 'back', advance: +advance.toFixed(2)});
    else if (advance > allowed) issues.push({i, kind: 'jump', advance: +advance.toFixed(2), allowed: +allowed.toFixed(2)});
  }
  previous = b;
}
for (const f of result.frames) {
  if (f.drawn) {
    drawnFrames++;
    // The first footprint section is the front body: within half a bus length of the planned position.
    if (!f.state || ![...f.drawn, f.state.x, f.state.z].every(Number.isFinite)) {
      issues.push({kind: 'invalid drawn position', drawn: f.drawn, state: f.state});
      continue;
    }
    const offset = Math.hypot(f.drawn[0] - f.state.x, f.drawn[1] - f.state.z);
    maxOffset = Math.max(maxOffset, offset);
    if (offset > 12) issues.push({kind: 'drawn away from its state', offset: +offset.toFixed(1)});
  } else if (f.away === 1) awayHidden++;
}
const summary = {url: opts.url, profile: opts.profile, trip: result.id, frames: result.frames.length, drawnFrames,
  framesAwayNotDrawn: awayHidden, maxDrawnOffsetMetres: +maxOffset.toFixed(2), issues: issues.slice(0, 20),
  issueCount: issues.length, issueKinds: Object.fromEntries([...new Set(issues.map(i => i.kind))]
    .map(kind => [kind, issues.filter(i => i.kind === kind).length])), errors: result.errors};
if (opts.out) { mkdirSync(opts.out.replace(/\/[^/]*$/, ''), {recursive: true}); writeFileSync(opts.out, JSON.stringify(summary, null, 1)); }
console.log(`${opts.profile} ${result.id}: ${summary.frames} frames, drawn in ${drawnFrames}, ${awayHidden} away frames not drawn, ` +
  `${issues.length} continuity issues, max drawn offset ${summary.maxDrawnOffsetMetres} m`);
if (issues.length || result.errors.length) process.exit(1);
