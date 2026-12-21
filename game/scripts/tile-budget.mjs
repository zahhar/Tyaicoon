// Leaf geometry budget of a version 3 bundle on the phone profile (docs/FIELDWORK.md, roof geometry budget;
// docs/MUNICIPAL.md). Runs the viewer's own computeTile (game/src/geometry.js) in Node for every leaf,
// with the lean info phones use (no height-mode colours), and measures what a phone's worker returns: vertices
// (position attributes) and the bytes of every typed array in the result, which the main thread receives.
//
//   node game/scripts/tile-budget.mjs <bundle dir> [--workers N] [--vertices 600000] [--mb 30]
//
// Prints JSON on stdout: {budget, generator, leaves: {"c,r": {vertices, mb, ms}}, over: ["c,r", ...],
// failed: {"c,r": error}, seconds};
// harness/scene_tiles.py writes it into scene.json as metrics.tile_geometry and flags the leaves over budget.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Worker, isMainThread, parentPort, workerData} from 'node:worker_threads';
import {fileURLToPath} from 'node:url';
import {computeTile, transferables} from '../src/geometry.js';
import {tileInfo} from '../src/tile-build.js';
import {geometryReady} from '../src/geometry-optimize.js';
import {generatorHash} from './lib/generator-hash.mjs';

export const BUDGET = Object.freeze({vertices: 600000, mb: 30});

// What a leaf's worker result holds: vertices of its position attributes, and the MB of all its typed arrays.
export function leafGeometry(result) {
  let vertices = 0;
  const walk = (value, trail) => {
    if (ArrayBuffer.isView(value)) {
      if (trail.endsWith('.attributes.position.array')) vertices += value.length / 3;
      return;
    }
    if (Array.isArray(value)) for (const item of value) walk(item, trail);
    else if (value && typeof value === 'object') for (const [key, item] of Object.entries(value)) walk(item, `${trail}.${key}`);
  };
  walk(result, '');
  let bytes = 0;
  for (const buffer of transferables(result)) bytes += buffer.byteLength;
  return {vertices, mb: Math.round(bytes / 1048576 * 10) / 10};
}

function measure(dir, info, entry) {
  const started = performance.now();
  const result = computeTile(JSON.parse(fs.readFileSync(path.join(dir, entry.file), 'utf8')), info);
  return {...leafGeometry(result), ms: Math.round(performance.now() - started)};
}

if (!isMainThread) {
  const {dir} = workerData;
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  const info = {...tileInfo(manifest), lean: true};
  if (info.roofTolerance > 0) await geometryReady();
  parentPort.on('message', entry => {
    try {
      parentPort.postMessage({key: `${entry.column},${entry.row}`, ...measure(dir, info, entry)});
    } catch (error) {
      parentPort.postMessage({key: `${entry.column},${entry.row}`, error: error?.stack ?? String(error)});
    }
  });
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const positional = args.filter((arg, i) => !arg.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
  const dir = path.resolve(positional[0] ?? '.');
  const budget = {vertices: Number(option('--vertices') ?? BUDGET.vertices), mb: Number(option('--mb') ?? BUDGET.mb)};
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'scene.json'), 'utf8'));
  const tiles = (manifest.tiles ?? []).filter(entry => entry.file);
  const count = Math.max(1, Math.min(tiles.length, Number(option('--workers') ?? Math.min(6, Math.max(1, os.cpus().length - 2)))));
  const started = performance.now();
  const leaves = {}, failed = {};
  await new Promise((resolve, reject) => {
    const queue = [...tiles];
    let pending = tiles.length;
    if (!pending) { resolve(); return; }
    const pool = Array.from({length: count}, () => new Worker(fileURLToPath(import.meta.url), {workerData: {dir}}));
    const next = worker => { const entry = queue.shift(); if (entry) worker.postMessage(entry); };
    for (const worker of pool) {
      worker.on('message', ({key, error, ...figures}) => {
        // A leaf the generator cannot build would fail in the game as well: recorded, not fatal here.
        if (error) failed[key] = error.split('\n').slice(0, 2).join(' ');
        else leaves[key] = figures;
        if (--pending === 0) { pool.forEach(w => w.terminate()); resolve(); } else next(worker);
      });
      worker.on('error', reject);
      next(worker);
    }
  });
  const over = Object.entries(leaves).filter(([, leaf]) => leaf.vertices > budget.vertices || leaf.mb > budget.mb)
    .sort((a, b) => b[1].vertices - a[1].vertices).map(([key]) => key);
  const sorted = Object.fromEntries(Object.entries(leaves).sort((a, b) => b[1].vertices - a[1].vertices));
  console.log(JSON.stringify({budget, generator: generatorHash(), leaves: sorted, over, failed,
    seconds: Math.round((performance.now() - started) / 100) / 10}));
}
