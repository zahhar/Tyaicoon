// SPDX-License-Identifier: GPL-3.0-or-later
// Baked HLOD parents against the runtime build in Chrome: for every parent of a bundle
// (or --only keys) the page builds the parent from its leaves with hlod-bake.js parentOutput, as the tile worker
// does without a baked file, decodes the file bake-parents.mjs wrote in Node, and compares the two array by
// array (bytes) and value by value. Prints one line per parent and the paths that differ.
//   node game/scripts/check-baked.mjs --bundle generated/harbor-tiles [--only L5:0,0,L1:2,0] [--out report.json]
import {readFile, writeFile} from 'node:fs/promises';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'vite';
import {launch, parseArgs} from './lib/browser.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = parseArgs(process.argv.slice(2), {gpu: 'default'});
if (!args.bundle) throw new Error('--bundle <dir with scene.json> is required');
const bundle = resolve(args.bundle);
const manifest = JSON.parse(await readFile(join(bundle, 'scene.json'), 'utf8'));
if (!manifest.hlod) throw new Error(`${bundle} has no baked parents (scene.json hlod)`);
const keys = args.only ? String(args.only).split(/,(?=L\d+:)/) : Object.keys(manifest.hlod.parents);
for (const key of keys) if (!Object.hasOwn(manifest.hlod.parents, key)) throw new Error(`No baked parent for ${key}`);
const server = await createServer({root, logLevel: 'error', server: {host: '127.0.0.1', port: 0}});
await server.listen();
const base = server.resolvedUrls.local[0];
const {instance, launch: browser} = await launch({gpu: args.gpu});
const errors = [];
const report = {bundle, generator: manifest.hlod.generator, browser: browser.version, parents: []};
try {
  const page = await instance.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => m.type() === 'error' && errors.push(m.text()));
  await page.route('**/bundle/**', async route => {
    const name = new URL(route.request().url()).pathname.split('/bundle/')[1];
    route.fulfill({body: await readFile(join(bundle, name)), contentType: 'application/octet-stream'});
  });
  await page.route('**/check-baked.html', route => route.fulfill({contentType: 'text/html', body: '<!doctype html><meta charset="utf-8">'}));
  await page.goto(new URL('check-baked.html', base).href);
  await page.evaluate(async () => {
    const [{buildQuadtree, parentInfo}, {tileInfo}, {parentOutput, decodeBaked}] = await Promise.all(
      ['/src/hlod.js', '/src/tile-build.js', '/src/hlod-bake.js'].map(url => import(url)));
    // Walks both outputs together; collects every path where they differ, with the number of differing elements
    // and the largest absolute difference for numbers and typed arrays.
    function compare(a, b) {
      const out = {values: 0, differ: []};
      const note = (path, detail) => out.differ.push({path, ...detail});
      const visit = (x, y, path) => {
        if (ArrayBuffer.isView(x) || ArrayBuffer.isView(y)) {
          out.values++;
          if (!ArrayBuffer.isView(x) || !ArrayBuffer.isView(y) || x.constructor !== y.constructor || x.length !== y.length) {
            return note(path, {kind: 'shape', runtime: x?.constructor?.name, baked: y?.constructor?.name});
          }
          const bx = new Uint8Array(x.buffer, x.byteOffset, x.byteLength), by = new Uint8Array(y.buffer, y.byteOffset, y.byteLength);
          let same = bx.length === by.length;
          for (let i = 0; same && i < bx.length; i++) if (bx[i] !== by[i]) same = false;
          if (same) return;
          let count = 0, max = 0, sameFloat32 = x instanceof Float64Array;
          for (let i = 0; i < x.length; i++) {
            if (Object.is(x[i], y[i])) continue;
            count++;
            max = Math.max(max, Math.abs(x[i] - y[i]));
            if (!Object.is(Math.fround(x[i]), Math.fround(y[i]))) sameFloat32 = false;
          }
          return note(path, {kind: x.constructor.name, elements: x.length, count, maxAbs: max, sameFloat32});
        }
        if (x instanceof Map || x instanceof Set) return visit([...x], y instanceof Map || y instanceof Set ? [...y] : y, `${path}<${x.constructor.name}>`);
        if (Array.isArray(x) || Array.isArray(y)) {
          if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return note(path, {kind: 'length'});
          x.forEach((item, i) => visit(item, y[i], `${path}[${i}]`));
          return;
        }
        if (x && typeof x === 'object') {
          if (!y || typeof y !== 'object') return note(path, {kind: 'type'});
          const kx = Object.keys(x), ky = Object.keys(y);
          if (kx.join() !== ky.join()) note(path, {kind: 'keys'});
          for (const key of kx) visit(x[key], y[key], `${path}.${key}`);
          return;
        }
        out.values++;
        if (Object.is(x, y)) return;
        note(path, {kind: typeof x, runtime: x, baked: y, maxAbs: typeof x === 'number' ? Math.abs(x - y) : null,
          sameFloat32: typeof x === 'number' && typeof y === 'number' && Object.is(Math.fround(x), Math.fround(y))});
      };
      visit(a, b, '');
      return out;
    }
    window.__check = async (manifest, only) => {
      const info = tileInfo(manifest);
      const results = [];
      for (const node of buildQuadtree(manifest.tiles).values()) {
        if (!node.level || (only && !only.includes(node.key))) continue;
        const entry = manifest.hlod.parents[node.key];
        const children = await Promise.all(node.leaves.map(leaf => fetch('/bundle/' + leaf.file).then(r => r.json())));
        const t0 = performance.now();
        const runtime = parentOutput(children, node, parentInfo(info, node));
        const t1 = performance.now();
        const response = await fetch('/bundle/' + entry.file);
        const body = manifest.hlod.encoding === 'gzip' ? new Response(response.body.pipeThrough(new DecompressionStream('gzip'))) : response;
        const decoded = (await decodeBaked(await body.arrayBuffer(), {generator: manifest.hlod.generator, key: entry.inputs})).value;
        const t2 = performance.now();
        const {values, differ} = compare({result: runtime.result, slim: runtime.slim, parcels: runtime.parcels}, decoded);
        results.push({key: node.key, values, identical: !differ.length, differ,
          runtimeMs: Math.round(t1 - t0), decodeMs: Math.round(t2 - t1)});
      }
      return results;
    };
  });
  report.parents = await page.evaluate(([m, only]) => window.__check(m, only), [manifest, keys]);
} finally {
  await instance.close();
  await server.close();
}
report.errors = errors;
report.identical = report.parents.length > 0 && report.parents.every(p => p.identical) && !errors.length;
if (args.out) await writeFile(resolve(args.out), JSON.stringify(report, null, 2));
for (const p of report.parents) {
  console.log(`${p.key.padEnd(10)} ${p.identical ? 'identical' : 'DIFFERENT'}  ${p.values} values  runtime ${p.runtimeMs} ms  decode ${p.decodeMs} ms`);
  for (const d of p.differ.slice(0, 12)) console.log('   ', JSON.stringify(d));
}
console.log(`${report.parents.filter(p => p.identical).length}/${report.parents.length} parents identical in Chrome ${report.browser}` +
  `${errors.length ? `; errors: ${errors.join(' | ')}` : ''}`);
process.exit(report.identical ? 0 : 1);
