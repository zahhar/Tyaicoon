// SPDX-License-Identifier: GPL-3.0-or-later
// Geometry audit (docs/GEOMETRY-AUDIT.md): where the triangles of a built scene go, how big they are on the
// screen at the review views and how much of them is redundant.
//
// Offline mode (no browser): runs the viewer's own computeTile (game/src/geometry.js) in Node for the chosen leaves and
// audits what a worker returns (game/src/geometry-audit.js): triangles, vertices and bytes per category (roofs,
// walls, landmarks, ground, plazas, bridges and tunnels, street surfaces by kind), welding and degenerate figures,
// the projected pixel-area distribution at each view, with --simplify what meshoptimizer's simplifier could remove
// (lossless at 1 mm and at half a pixel at the views, borders locked per entry), and the instanced trees and
// street furniture estimated from the constants in geometry-audit.js. Roofs and walls are also split by the roof form and
// family of each building, with the irregular hips apart (scripts/lib/audit-building-groups.mjs), and landmarks by material.
//   node game/scripts/check-triangles.mjs --scene <bundle dir or scene.json>
//        [--center lon,lat --radius m | --leaves c,r;c,r | all]
//        [--views name:distance_m,tilt_deg,heightPx[,fovDeg];...]    default: home-desktop, home-phone (home view of the
//                                                                      manifest, 1800 px and 1278 px tall) and street (120 m, 62 deg, 1800 px)
//        [--simplify] [--simplify-views a,b] [--simplify-pixels 0.5] [--profile phone|desktop]
//        [--sweep [phone:1278;desktop:1800]] [--sweep-distances 300,600,...] [--sweep-tilt deg]   distance sweep: triangles under
//                                                                      1 px2 and 4 px2 per category at each distance (default 300, 600,
//                                                                      900, 1500, 2500, 4000, 6000 m, both profiles, the manifest's home tilt)
//        [--workers N] [--out report.json] [--markdown report.md] [--budget key=value ...] [--strict]
// Prints the summary as JSON on stdout (--out also keeps every leaf). With --strict, exits 1 when a budget
// (DEFAULT_BUDGETS in geometry-audit.js, overridden with --budget) is exceeded or a leaf cannot be built.
//
// Frame mode (--url, needs a browser, NOT part of the offline run): flies the viewer to each view and attributes the
// triangles of the visible objects of the main pass by category, beside renderer.info.render and the shadow
// casters. Usage: node game/scripts/check-triangles.mjs --url <preview url with ?scene=...> [--views name:distance,tilt;...]
//        [--center lon,lat] [--profile low|high] [--warm 6] [--timeout 300] [--out report.json] [--markdown report.md]
//        [--budget frameTriangles=N frameCalls=N] [--strict]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';
import {fileURLToPath} from 'node:url';
import {computeTile} from '../src/geometry.js';
import {tileInfo} from '../src/tile-build.js';
import {DEFAULT_BUDGETS, DEFAULT_FOV_DEG, DEFAULT_SWEEP_DISTANCES, auditTile, markdownReport, pixelsPerMetre, summarize, sweepViews} from '../src/geometry-audit.js';
import {buildingEntryGroups} from './lib/audit-building-groups.mjs';
import {generatorHash} from './lib/generator-hash.mjs';
import {checkProfile} from './lib/check-profile.mjs';

// What a phone's and a desktop's canvas is tall, in device pixels, at the profile caps (device-profile.js):
// a 852 px high phone at pixel ratio 1.5 (low profile), a 900 px high desktop window at pixel ratio 2 (high).
const DEFAULT_HEIGHT_PX = {desktop: 1800, phone: 1278};
const STREET_VIEW = {distance: 120, tilt: 62};

if (!isMainThread) {
  const {dir, views, simplify, simplifyViews, simplifyPixels, lean} = workerData;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  const info = {...tileInfo(manifest), lean};
  let simplifier = null;
  if (simplify) {
    ({MeshoptSimplifier: simplifier} = await import('meshoptimizer'));
    await simplifier.ready;
  }
  parentPort.on('message', entry => {
    const key = `${entry.column},${entry.row}`;
    try {
      const started = performance.now();
      const tile = JSON.parse(fs.readFileSync(path.join(dir, entry.file), 'utf8'));
      const result = computeTile(tile, info);
      const built = performance.now();
      const entryGroups = buildingEntryGroups(tile, result, info);
      const audit = auditTile(result, {views, simplifier, simplifyViews, simplifyPixels, entryGroups});
      parentPort.postMessage({key, audit, buildMs: Math.round(built - started), auditMs: Math.round(performance.now() - built)});
    } catch (error) {
      parentPort.postMessage({key, error: error?.stack ?? String(error)});
    }
  });
}

// --- Arguments --------------------------------------------------------------------------------------------

const BOOLEAN = new Set(['simplify', 'strict', 'all']);

// `--budget` takes several key=value words; every other option takes one value or none.
function parse(argv) {
  const opts = {budget: [], positional: []};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) { opts.positional.push(arg); continue; }
    const key = arg.slice(2).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    if (key === 'budget') {
      while (argv[i + 1] !== undefined && /^[A-Za-z]\w*=/.test(argv[i + 1])) opts.budget.push(argv[++i]);
    } else if (BOOLEAN.has(key) || argv[i + 1] === undefined || argv[i + 1].startsWith('--')) opts[key] = true;
    else opts[key] = argv[++i];
  }
  return opts;
}

function parseBudgets(list) {
  const budgets = {};
  for (const item of list) {
    const [key, value] = item.split('=');
    if (!(key in DEFAULT_BUDGETS) && !['frameTriangles', 'frameCalls'].includes(key)) throw new Error(`Unknown budget ${key}; known: ${[...Object.keys(DEFAULT_BUDGETS), 'frameTriangles', 'frameCalls'].join(', ')}`);
    if (!Number.isFinite(Number(value))) throw new Error(`Budget ${key} needs a number, got ${value}`);
    budgets[key] = Number(value);
  }
  return budgets;
}

function pair(text) {
  return String(text).split(',').map(Number);
}

// name:distance,tilt,heightPx[,fovDeg];...
function parseViews(text) {
  return String(text).split(';').filter(Boolean).map(part => {
    const [name, numbers] = part.split(':');
    const [distance, tilt, heightPx, fovDeg] = pair(numbers ?? '');
    if (!name || !(distance > 0) || !Number.isFinite(tilt) || !(heightPx > 0)) throw new Error(`View "${part}" is not name:distance_m,tilt_deg,heightPx[,fovDeg]`);
    return {name, distance, tilt, heightPx, fovDeg: fovDeg || DEFAULT_FOV_DEG};
  });
}

// name:distance,tilt;... (the window decides the canvas height in frame mode)
function parseFrameViews(text) {
  return String(text).split(';').filter(Boolean).map(part => {
    const [name, numbers] = part.split(':');
    const [distance, tilt] = pair(numbers ?? '');
    if (!name || !(distance > 0) || !Number.isFinite(tilt)) throw new Error(`View "${part}" is not name:distance_m,tilt_deg`);
    return {name, distance, tilt};
  });
}

// --sweep: true (both profiles) or "phone:1278;desktop:1800" / "phone,desktop" (a name alone takes its default height).
function parseSweep(opts, home) {
  const text = opts.sweep === true ? '' : String(opts.sweep);
  const profiles = (text ? text.split(/[;,]/) : Object.keys(DEFAULT_HEIGHT_PX)).filter(Boolean).map(part => {
    const [name, height] = part.split(':');
    const heightPx = height === undefined ? DEFAULT_HEIGHT_PX[name] : Number(height);
    if (!name || !(heightPx > 0)) throw new Error(`Sweep profile "${part}" is not name:heightPx (names alone known: ${Object.keys(DEFAULT_HEIGHT_PX).join(', ')})`);
    return {name, heightPx};
  });
  const distances = opts.sweepDistances === undefined ? [...DEFAULT_SWEEP_DISTANCES] : String(opts.sweepDistances).split(',').filter(Boolean).map(Number);
  if (!distances.length || distances.some(d => !(d > 0))) throw new Error('--sweep-distances needs positive metres, e.g. 300,600,1500');
  const tilt = opts.sweepTilt === undefined ? home.tilt : Number(opts.sweepTilt);
  if (!Number.isFinite(tilt)) throw new Error('--sweep-tilt needs degrees from vertical');
  return {distances, profiles, tilt, fovDeg: DEFAULT_FOV_DEG};
}

function homeOf(manifest) {
  const home = manifest.experience?.home;
  if (home) return {lon: home.lon, lat: home.lat, distance: home.distance_m, tilt: home.tilt_deg ?? 55};
  const [west, south, east, north] = manifest.bbox ?? [0, 0, 0, 0];
  return {lon: (west + east) / 2, lat: (south + north) / 2, distance: 900, tilt: 55};
}

function defaultViews(home) {
  return [
    {name: 'home-desktop', distance: home.distance, tilt: home.tilt, heightPx: DEFAULT_HEIGHT_PX.desktop, fovDeg: DEFAULT_FOV_DEG},
    {name: 'home-phone', distance: home.distance, tilt: home.tilt, heightPx: DEFAULT_HEIGHT_PX.phone, fovDeg: DEFAULT_FOV_DEG},
    {name: 'street', ...STREET_VIEW, heightPx: DEFAULT_HEIGHT_PX.desktop, fovDeg: DEFAULT_FOV_DEG},
  ];
}

// Leaves whose bounding-box centre lies within radius metres of the centre (the home view's footprint).
function selectLeaves(manifest, opts, host, home) {
  const tiles = (manifest.tiles ?? []).filter(entry => entry.file);
  const key = entry => `${entry.column},${entry.row}`;
  if (opts.leaves) {
    const wanted = new Set(String(opts.leaves).split(';').filter(Boolean).map(text => pair(text).join(',')));
    const found = tiles.filter(entry => wanted.has(key(entry)));
    const missing = [...wanted].filter(want => !found.some(entry => key(entry) === want));
    if (missing.length) throw new Error(`No such leaf in the scene: ${missing.join(' ')}`);
    return {mode: 'leaves', leaves: found};
  }
  if (opts.all || opts.positional.includes('all')) return {mode: 'all', leaves: tiles};
  const [lon, lat] = opts.center || host.center ? pair(opts.center ?? host.center) : [home.lon, home.lat];
  const radius = Number(opts.radius ?? host.radius ?? 1500);
  if (!Number.isFinite(lon) || !Number.isFinite(lat) || !(radius > 0)) throw new Error('--center needs lon,lat and --radius a positive number of metres');
  const metresLat = 111320, metresLon = 111320 * Math.cos(lat * Math.PI / 180);
  const near = tiles.filter(entry => {
    const [west, south, east, north] = entry.bbox;
    return Math.hypot(((west + east) / 2 - lon) * metresLon, ((south + north) / 2 - lat) * metresLat) <= radius;
  });
  return {mode: 'radius', center: [lon, lat], radiusM: radius, leaves: near};
}

// --- Offline mode -------------------------------------------------------------------------------------------

async function audit(opts, host) {
  const scene = String(opts.scene ?? host.scene ?? '');
  if (!scene) throw new Error('Supply --scene for triangles');
  const dir = path.resolve(scene.endsWith('.json') ? path.dirname(scene) : scene);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  const home = homeOf(manifest);
  const viewText = opts.views ?? host.views;
  const views = viewText ? parseViews(viewText) : defaultViews(home);
  const selection = selectLeaves(manifest, opts, host, home);
  const simplify = Boolean(opts.simplify);
  const simplifyViews = simplify ? (opts.simplifyViews ? String(opts.simplifyViews).split(',') : views.slice(0, 2).map(view => view.name)) : [];
  const unknown = simplifyViews.filter(name => !views.some(view => view.name === name));
  if (unknown.length) throw new Error(`--simplify-views names no view: ${unknown.join(', ')}`);
  const simplifyPixels = Number(opts.simplifyPixels ?? 0.5);
  const sweep = opts.sweep ? parseSweep(opts, home) : null;
  // The sweep views ride along with the review views through the same audit; only the review views are reported as views.
  const auditViews = sweep ? [...views, ...sweepViews(sweep)] : views;
  const budgets = parseBudgets(opts.budget);
  const lean = String(opts.profile ?? 'phone') !== 'desktop';
  const tiles = selection.leaves;
  const count = Math.max(1, Math.min(tiles.length, Number(opts.workers ?? Math.min(6, Math.max(1, os.cpus().length - 2)))));
  const started = performance.now();
  const audits = [], failed = {};
  await new Promise((resolve, reject) => {
    const queue = [...tiles];
    let pending = tiles.length;
    if (!pending) { resolve(); return; }
    const data = {dir, views: auditViews, simplify, simplifyViews, simplifyPixels, lean};
    const pool = Array.from({length: count}, () => new Worker(fileURLToPath(import.meta.url), {workerData: data}));
    const next = worker => { const entry = queue.shift(); if (entry) worker.postMessage(entry); };
    for (const worker of pool) {
      worker.on('message', ({key, error, audit: leaf, buildMs, auditMs}) => {
        // A leaf the generator cannot build would fail in the game as well: recorded, not fatal here.
        if (error) failed[key] = error.split('\n').slice(0, 2).join(' ');
        else audits.push({key, audit: leaf, buildMs, auditMs});
        if (--pending === 0) { pool.forEach(w => w.terminate()); resolve(); } else next(worker);
      });
      worker.on('error', reject);
      next(worker);
    }
  });
  audits.sort((a, b) => a.key.localeCompare(b.key, 'en', {numeric: true}));
  const summary = summarize(audits, {budgets, sweep});
  const report = {
    scene: dir, generator: generatorHash(), profile: lean ? 'phone (lean tiles)' : 'desktop', selection: {...selection, leaves: audits.length + Object.keys(failed).length},
    views: views.map(view => ({...view, pxPerM: Number(pixelsPerMetre(view).toFixed(4))})),
    simplify: simplify ? {views: simplifyViews, pixels: simplifyPixels, losslessErrorM: 0.001, flags: ['ErrorAbsolute', 'LockBorder']} : false,
    ...summary, failed, seconds: Math.round((performance.now() - started) / 100) / 10,
  };
  if (opts.out) {
    fs.mkdirSync(path.dirname(path.resolve(String(opts.out))), {recursive: true});
    fs.writeFileSync(String(opts.out), JSON.stringify({...report, leafAudits: Object.fromEntries(audits.map(({key, audit: leaf, buildMs, auditMs}) => [key, {...leaf, buildMs, auditMs}]))}, null, 1));
  }
  if (opts.markdown) {
    fs.mkdirSync(path.dirname(path.resolve(String(opts.markdown))), {recursive: true});
    const context = [`Scene: ${dir}`, `Selection: ${selection.mode}${selection.center ? `, centre ${selection.center.join(',')}, radius ${selection.radiusM} m` : ''}, ${audits.length} leaves${Object.keys(failed).length ? `, ${Object.keys(failed).length} failed` : ''}.`,
      `Profile: ${report.profile}. Simplification: ${simplify ? `on (lossless 1 mm; half a pixel at ${simplifyViews.join(', ')}; locked borders)` : 'off'}. Generator ${report.generator}.`,
      ...(sweep ? [`Sweep: ${sweep.profiles.map(p => `${p.name} ${p.heightPx} px`).join(', ')}; distances ${sweep.distances.join(', ')} m; tilt ${sweep.tilt} deg.`] : [])];
    fs.writeFileSync(String(opts.markdown), markdownReport(summary, {context}));
  }
  console.log(JSON.stringify(report));
  if (opts.strict && (summary.findings.length || Object.keys(failed).length)) process.exitCode = 1;
}

// --- Frame mode (needs a browser) ---------------------------------------------------------------

// Runs in the page: the triangles the main pass draws, by category, and the shadow casters. Categories come from
// what the objects carry: batch `userData.entries` and `role` (building-fabric.js batchMesh: role 1 roof, 0 wall),
// `landmarkBatch`, the names of the groups (Street space, Vegetation, Base layer (L0), tile C,R), the mesh names the
// street space and vegetation set, lightingReceiver (ground) and waterColor. Anything else is `other:<root>:<material>`
// so gaps stay visible.
function measureFrame() {
  const {camera, renderer, scene, THREE} = window.__viewer.debug;
  camera.updateMatrixWorld();
  const frustum = new THREE.Frustum();
  frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
  const sphere = new THREE.Sphere();
  const drawn = {}, casters = {}, uncounted = {};
  const materialName = object => {
    const material = Array.isArray(object.material) ? object.material[0] : object.material;
    return material ? (material.name || material.type) : 'no-material';
  };
  const categoryOf = (object, trail) => {
    const user = object.userData ?? {};
    if (user.landmarkBatch) return 'landmarks';
    if (user.entries && user.ends) return user.role === 1 ? 'roofs' : 'walls';
    const label = object.name || materialName(object);
    if (trail.includes('Street space')) return `${object.isInstancedMesh ? 'street-furniture' : 'street'}:${label}`;
    if (trail.includes('Vegetation')) return `trees:${label}`;
    if (trail.includes('Base layer (L0)')) return `base-layer:${label}`;
    if (user.lightingReceiver === 'ground') return 'ground';
    if (user.waterColor) return 'water';
    if (trail.some(name => /^tile /.test(name))) return `tile-other:${materialName(object)}`;
    return `other:${trail[0] ?? object.type}:${materialName(object)}`;
  };
  const trianglesOf = object => {
    const geometry = object.geometry;
    if (!geometry) return 0;
    const total = geometry.index ? geometry.index.count : geometry.attributes.position?.count ?? 0;
    const range = Math.min(geometry.drawRange.count, total - geometry.drawRange.start);
    return Math.max(0, range) / 3 * (object.isInstancedMesh ? object.count : 1);
  };
  const inView = object => {
    if (object.frustumCulled === false) return true;
    let bound = object.boundingSphere;
    if (bound === null && object.computeBoundingSphere) { object.computeBoundingSphere(); bound = object.boundingSphere; }
    bound ??= object.geometry?.boundingSphere ?? (object.geometry?.computeBoundingSphere(), object.geometry?.boundingSphere);
    return !bound || frustum.intersectsSphere(sphere.copy(bound).applyMatrix4(object.matrixWorld));
  };
  const bump = (table, name, triangles) => {
    const row = table[name] ??= {objects: 0, triangles: 0};
    row.objects++;
    row.triangles += triangles;
  };
  const walk = (object, trail) => {
    if (!object.visible) return;
    const here = object.name ? [...trail, object.name] : trail;
    if (object.isBatchedMesh) { bump(uncounted, `batched-mesh:${object.name || materialName(object)}`, 0); }
    else if (object.isMesh) {
      const category = categoryOf(object, here), triangles = trianglesOf(object);
      if (object.castShadow) bump(casters, category, triangles);
      if (camera.layers.test(object.layers) && object.material?.visible !== false && inView(object)) bump(drawn, category, triangles);
    }
    for (const child of object.children) walk(child, here);
  };
  walk(scene, []);
  const sum = table => Object.values(table).reduce((total, row) => total + row.triangles, 0);
  const info = renderer.info;
  const canvas = renderer.domElement;
  return {
    canvas: {width: canvas.width, height: canvas.height, cssWidth: canvas.clientWidth, cssHeight: canvas.clientHeight, pixelRatio: renderer.getPixelRatio()},
    mainTriangles: Math.round(sum(drawn)), drawn, shadowCasterTriangles: Math.round(sum(casters)), shadowCasters: casters, uncounted,
    // renderer.info is of the last renderer.render call; shadow cascades rendered inside it are included.
    renderInfo: {triangles: info.render.triangles, calls: info.render.calls, lines: info.render.lines, points: info.render.points, geometries: info.memory.geometries, textures: info.memory.textures},
  };
}

function frameMarkdown(report) {
  const lines = ['# Frame triangles by category', '', `URL: ${report.url}. Profile: ${report.profile}.`, ''];
  for (const frame of report.frames) {
    lines.push(`## ${frame.view}`, '', `Pose: distance ${frame.pose.distance.toFixed(0)} m, polar ${(frame.pose.polar * 180 / Math.PI).toFixed(1)} deg, canvas ${frame.canvas.width} x ${frame.canvas.height}. Main pass (counted here) ${Math.round(frame.mainTriangles).toLocaleString('en-US')} triangles; renderer.info.render ${frame.renderInfo.triangles?.toLocaleString('en-US')} triangles in ${frame.renderInfo.calls} calls (includes the shadow cascades and any other pass of that render call).`, '',
      '| Category | Objects | Triangles | Share |', '| --- | --- | --- | --- |');
    for (const [name, row] of Object.entries(frame.drawn).sort(([, a], [, b]) => b.triangles - a.triangles)) {
      lines.push(`| ${name} | ${row.objects} | ${Math.round(row.triangles).toLocaleString('en-US')} | ${frame.mainTriangles ? (100 * row.triangles / frame.mainTriangles).toFixed(1) : 0}% |`);
    }
    lines.push('', `Shadow casters (every visible castShadow mesh, not frustum tested; each cascade draws the ones it sees): ${Math.round(frame.shadowCasterTriangles).toLocaleString('en-US')} triangles.`, '',
      '| Caster category | Objects | Triangles |', '| --- | --- | --- |');
    for (const [name, row] of Object.entries(frame.shadowCasters).sort(([, a], [, b]) => b.triangles - a.triangles).slice(0, 15)) {
      lines.push(`| ${name} | ${row.objects} | ${Math.round(row.triangles).toLocaleString('en-US')} |`);
    }
    if (Object.keys(frame.uncounted).length) lines.push('', `Not counted: ${Object.keys(frame.uncounted).join(', ')}.`);
    lines.push('');
  }
  return lines.join('\n');
}

async function frames(opts, host) {
  const {launch, withParams} = await import('./lib/browser.mjs');
  const budgets = parseBudgets(opts.budget);
  const phone = String(opts.profile ?? 'low') === 'low';
  const viewText = opts.views ?? host.views;
  const views = viewText ? parseFrameViews(viewText) : null;
  const {instance} = await launch({});
  const rows = [];
  try {
    const ctx = await instance.newContext(phone
      ? {viewport: {width: 393, height: 852}, deviceScaleFactor: 2, isMobile: true, hasTouch: true}
      : {viewport: {width: 1440, height: 900}, deviceScaleFactor: 1});
    await ctx.addInitScript(() => localStorage.setItem('control-goals-v1', '["move","zoom","select","select-transit"]'));
    const page = await ctx.newPage();
    await page.goto(withParams(String(opts.url), {survey: '0', perf: '1', profile: opts.profile ?? 'low'}));
    await page.waitForFunction(() => window.__sceneReady && window.__viewer?.debug, null, {timeout: Number(opts.timeout ?? 300) * 1000, polling: 500});
    const plan = views ?? [{name: 'home', home: true}, {name: 'street', ...STREET_VIEW}];
    for (const view of plan) {
      const pose = await page.evaluate(async ([view, center]) => {
        const cam = window.__viewer.camera, home = cam.experience.home;
        let {x, z} = home.target;
        if (center) [x, z] = window.__viewer.debug.streaming.model.project(center);
        const distance = view.home ? home.distance : view.distance;
        const polar = view.home || view.tilt === undefined ? home.polar : view.tilt * Math.PI / 180;
        await cam.flyTo({target: {x, y: cam.elevation(x, z), z}, distance, azimuth: home.azimuth, polar});
        await cam.settle();
        return cam.pose();
      }, [view, opts.center ? pair(opts.center) : null]);
      await page.waitForTimeout(Number(opts.warm ?? 6) * 1000);
      // Two frames so renderer.info is of a full render after the camera stopped.
      const measured = await page.evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))).then(${measureFrame})`);
      rows.push({view: view.name, pose: {distance: pose.distance, azimuth: pose.azimuth, polar: pose.polar, loadRadius: pose.loadRadius}, ...measured});
    }
    await ctx.close();
  } finally {
    await instance.close();
  }
  const report = {url: String(opts.url), profile: opts.profile ?? 'low', frames: rows};
  if (opts.out) { fs.mkdirSync(path.dirname(path.resolve(String(opts.out))), {recursive: true}); fs.writeFileSync(String(opts.out), JSON.stringify(report, null, 1)); }
  if (opts.markdown) { fs.mkdirSync(path.dirname(path.resolve(String(opts.markdown))), {recursive: true}); fs.writeFileSync(String(opts.markdown), frameMarkdown(report)); }
  console.log(JSON.stringify(report));
  const over = rows.filter(row => row.renderInfo.triangles > (budgets.frameTriangles ?? Infinity) || row.renderInfo.calls > (budgets.frameCalls ?? Infinity));
  if (opts.strict && over.length) process.exitCode = 1;
}

async function main() {
  const {host} = checkProfile('triangles');
  const opts = parse(process.argv.slice(2));
  if (opts.url) await frames(opts, host);
  else await audit(opts, host);
}

// Last, so every constant above exists when the main thread starts.
if (isMainThread) await main();
