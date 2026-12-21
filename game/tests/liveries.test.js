import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, writeFileSync, rmSync, mkdirSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { parseLiveries, resolveLivery } from '../src/liveries.js';

const dir = new URL('../liveries/', import.meta.url);
const files = Object.fromEntries(readdirSync(dir).filter(f => f.endsWith('.json'))
  .map(f => [f, readFileSync(new URL(f, dir), 'utf8')]));

function fixture(code = 'QZX') {
  return {
    code, name: 'Fictional ' + code, status: 'Synthetic', date: '2026-01-15',
    base: '#eeeeee', belly: '#cccccc', tail: '#223344', tailShape: 'solid',
    accent: '#aabbcc', engine: '#778899', winglet: '#223344'
  };
}

test('every shipped file validates independently', () => {
  const warnings = [];
  const all = parseLiveries(files, m => warnings.push(m));
  assert.deepEqual(warnings, []);
  assert.equal(Object.keys(all).length, Object.keys(files).length);
});

test('withdrawing a scheme leaves the others and uses the neutral fallback', () => {
  const entries = {
    'QZX.json': JSON.stringify(fixture()),
    'QZY.json': JSON.stringify(fixture('QZY')),
    'DEFAULT.json': JSON.stringify(fixture('DEFAULT'))
  };
  delete entries['QZX.json'];
  const rest = parseLiveries(entries);
  assert.equal(resolveLivery(rest, 'QZX', 'T123').code, 'DEFAULT');
  assert.equal(resolveLivery(rest, 'qzy', 'T123').code, 'QZY');
});

test('bad files are skipped independently and unknown types fall back', () => {
  const warnings = [];
  const data = fixture();
  data.overrides = { T123: { engine: '#abcdef' }, T123X: { engine: '#123456' } };
  const all = parseLiveries({
    'QZX.json': JSON.stringify(data), 'QZY.json': '{',
    'QZZ.json': JSON.stringify(data),
    'QZW.json': JSON.stringify({ ...data, code: 'QZW', tailShape: 'bad' })
  }, m => warnings.push(m));
  assert.equal(warnings.length, 3);
  assert.equal(resolveLivery(all, 'QZX', 'T123').engine, '#abcdef');
  assert.equal(resolveLivery(all, 'QZX', 'T123X').engine, '#123456');
  assert.equal(resolveLivery(all, 'QZX', 'T999').engine, data.engine);
  assert.equal(resolveLivery(all, '__proto__', 'T123').code, 'DEFAULT');
  assert.equal(resolveLivery({}, null, null).code, 'DEFAULT');
});

test('invalid optional paint and dates are rejected', () => {
  const data = fixture();
  for (const change of [{ date: '2026-02-31' }, { base: 'green' }, { base: ['#abcdef'] },
    { nose: { color: '#abcdef', to: 2, slant: 0 } },
    { aft: { color: '#abcdef', from: 0.5, slant: 0, band: -1 } },
    { tailMark: {kind:'letters', ink:'#ffffff'} },
    { tailMark: {kind:'badge', ink:'#ffffff'} }, { tailMark: {kind:'harp', ink:'blue'} },
    { title: { text: 'X' } }, { overrides: { T123: { tail: 'red' } } },
    { status: 'Observed', reference: '' }]) {
    const warnings = [];
    assert.equal(parseLiveries({ 'QZX.json': JSON.stringify({ ...data, ...change }) },
      m => warnings.push(m)).QZX, undefined);
    assert.equal(warnings.length, 1);
  }
});

test('coverage command lists unique missing codes and accepts timetable files', () => {
  const temp = mkdtempSync(join(tmpdir(), 'livery-test-'));
  try {
    for (const folder of ['scripts', 'src', 'liveries']) mkdirSync(join(temp, folder));
    const script = join(temp, 'scripts', 'missing-liveries.mjs');
    copyFileSync(new URL('../scripts/missing-liveries.mjs', import.meta.url), script);
    copyFileSync(new URL('../src/liveries.js', import.meta.url), join(temp, 'src', 'liveries.js'));
    writeFileSync(join(temp, 'liveries', 'QZX.json'), JSON.stringify(fixture()));
    const run = args => execFileSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(run(['QZZ', 'qzy', 'QZX', 'QZZ']), 'QZY\nQZZ\n');
    const path = join(temp, 'timetable.json');
    writeFileSync(path, JSON.stringify({ flights: [{ airline: 'QZX' }, { airline: 'QZY' }] }));
    assert.equal(run(['--file', path]), 'QZY\n');
    assert.notEqual(spawnSync(process.execPath, [script, 'invalid']).status, 0);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('RGBA8 paint plus all mip levels fit the batch and default fleet budgets', async () => {
  const {atlasLayout,atlasBudgetBytes}=await import('../src/aircraft-paint.js');
  assert.equal(atlasBudgetBytes,4*1024*1024);
  for(const level of ['near','mid','far']) for(let n=1;n<=180;n++) {
    const {width,height,bytes}=atlasLayout(n,level);
    assert.ok(width>0 && height<=4096);
    assert.ok(bytes>4*width*height && bytes<=atlasBudgetBytes);
    if(n<=40) assert.ok(bytes/n*40<=32*1024*1024);
  }
});
