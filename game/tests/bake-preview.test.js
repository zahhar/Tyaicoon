import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parentJobs} from '../scripts/bake-parents.mjs';
import {encodeBaked, decodeBaked, firstDifference} from '../src/hlod-bake.js';

test('a local bake selects requested levels without changing the quadtree or reusing production files', () => {
  const tiles = Array.from({length: 24}, (_, column) => ({column, row: 0, file: column + '.json'}));
  const manifest = {tiles, tile_size_m: 500};
  const all = parentJobs(manifest, 'gen', {minLevel: 1});
  const options = {minLevel: 1, maxLevel: 2, fast: true};
  const preview = parentJobs(manifest, 'gen', options);
  assert.deepEqual(preview.map(j => j.key), all.filter(j => j.level <= 2).map(j => j.key));
  assert.ok(preview.length && preview.length < all.length);
  assert.ok(preview.every((j, i) => j.file !== all[i].file));
  assert.deepEqual(parentJobs(manifest, 'gen', options), preview);
  tiles[0].file = 'edited.json';
  assert.equal(parentJobs(manifest, 'gen', options).filter((j,i) => j.file !== preview[i].file).length, 2);
});

test('local binary geometry is lossless and a different parent from the same generator is rejected', async () => {
  const data = {matrix: new Float64Array(1024).fill(Math.PI), pos: new Float32Array([0, -0, 1]),
    ids: new Map([['leaf', new Uint32Array([0, 1, 2])]]), extra: undefined};
  const input = {generator: 'gen', key: 'city-a'};
  const bytes = encodeBaked(data, {...input, geometry: false, codecs: []});
  const {value} = await decodeBaked(bytes, input);
  assert.equal(firstDifference(data, value), null);
  await assert.rejects(decodeBaked(bytes, {...input, key: 'city-b'}), /inputs do not match/);
  await assert.rejects(decodeBaked(bytes, {...input, generator: 'old'}), /does not match/);
  assert.equal(firstDifference(data, (await decodeBaked(bytes, {generator: 'gen'})).value), null);
});

test('a partial preview updates only the HLOD section, reuses verified files and repairs a corrupt copy', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tile-preview-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const tiles = Array.from({length: 6}, (_, column) => ({column, row: 0, file: column + '.json'}));
  const manifest = {version: 3, kind: 'city-tiles', origin: [0,0], bbox: [0,-.001,.006,0], tile_size_m: 100, tiles};
  const scene = join(dir, 'scene.json');
  writeFileSync(scene, JSON.stringify(manifest));
  for (const tile of tiles.slice(0, 2)) {
    writeFileSync(join(dir, tile.file), JSON.stringify({...tile, version: 3, bbox: manifest.bbox, buildings: []}));
  }
  const script = fileURLToPath(new URL('../scripts/bake-parents.mjs', import.meta.url));
  const run = () => JSON.parse(execFileSync(process.execPath, [script, dir, '--fast', '--min-level', '1',
    '--max-level', '1', '--available-only', '--write-manifest'], {encoding: 'utf8'}));
  const {hlod, stats} = run();
  assert.equal(stats.baked, 1);
  assert.equal(stats.skipped, 2);
  assert.deepEqual(JSON.parse(readFileSync(scene)), {...manifest, hlod});
  assert.equal(run().stats.reused, 1);
  const entry = hlod.parents['L1:0,0'];
  writeFileSync(join(dir, entry.file), Buffer.alloc(entry.bytes));
  const repaired = run();
  assert.equal(repaired.stats.baked, 1);
  assert.deepEqual(repaired.hlod, hlod);
});
