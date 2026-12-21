import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, linkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { main } from '../scripts/flight-day.mjs';

const cli = fileURLToPath(new URL('../scripts/flight-day.mjs', import.meta.url));

function network() {
  return JSON.parse(readFileSync(new URL('./fixtures/flight-network.json',import.meta.url)));
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'flight-command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = name => join(dir, name + '.json');
  const put = (name, value) => writeFileSync(file(name), JSON.stringify(value));
  const read = name => JSON.parse(readFileSync(file(name), 'utf8'));
  const schedule = {
    version: 1, airport: 'ZZZZ', status: 'Synthetic', timeZone: 'UTC', date: '2026-02-03',
    position: [1, 2], flights: [
      { minute: 480, direction: 'arrival', airline: 'QZX', type: 'A320', flight_number: 'QZ12',
        other_airport: 'YYYY', other_position: [2, 3], registration: 'PRIVATE-REG',
        hex: 'PRIVATE-HEX', status: { type: 'Synthetic', registration: 'PRIVATE-REG' } },
      { minute: 540, direction: 'departure', airline: 'QZX', type: 'A320', flight_number: 'QZ13' }
    ]
  };
  put('scene', { title: 'Unchanged', airfield_network: network() });
  put('schedule', schedule);
  const payload = () => JSON.parse(readFileSync(join(dir,read('out').flight_day.file),'utf8'));
  return { file, put, read, schedule, payload };
}

test('build validates and separates only planner fields and writes a separate report', t => {
  const { file, put, read, schedule, payload } = fixture(t);
  put('options', { runway: '18', registration: 'PRIVATE-REG' });
  const result = main([file('scene'), file('schedule'), '--options', file('options'),
    '--out', file('out'), '--report', file('report')]);
  assert.equal(result.days.length, 1);
  assert.equal(result.days[0].pairs, 1);
  const scene = read('out');
  assert.equal(scene.title, 'Unchanged');
  assert.equal(scene.flight_day.schedule,undefined);
  assert.match(scene.flight_day.file,/^flight-day-[a-f0-9]{16}\.json$/);
  assert.equal(payload().options.runway, '18');
  assert.equal(payload().schedule.flights.length, schedule.flights.length);
  assert.doesNotMatch(JSON.stringify(payload()), /PRIVATE/);
  assert.deepEqual(read('report'), result);
  assert.equal(read('scene').flight_day, undefined);
});

test('weekly schedules validate every weekday and accept an external network', t => {
  const { file, put, schedule } = fixture(t);
  delete schedule.date;
  schedule.flights = Array.from({ length: 7 }, (_, weekday) =>
    ({ ...schedule.flights[0], weekday, minute: 60 + weekday }));
  put('schedule', schedule);
  put('network', network());
  put('scene', { title: 'No network' });
  const result = main([file('scene'), file('schedule'), '--network', file('network')]);
  assert.equal(result.days.length, 7);
  assert.ok(result.days.every(d => d.movements === 1));
  schedule.flights[6].minute = -1;
  put('schedule', schedule);
  assert.throws(() => main([file('scene'), file('schedule'), '--network', file('network')]), /time/);
});

test('real sources require attribution, license, URL and date', t => {
  const { file, put, schedule, payload } = fixture(t);
  schedule.status = 'Derived';
  put('schedule', schedule);
  assert.throws(() => main([file('scene'), file('schedule')]), /source/);
  schedule.sources = [{ url: 'https://example.org/flights', date: '2026-02-03',
    attribution: 'Fictional provider', license: 'CC0', registration: 'PRIVATE-REG' }];
  put('schedule', schedule);
  main([file('scene'), file('schedule'), '--out', file('out')]);
  const source = JSON.stringify(payload().schedule.sources);
  assert.doesNotMatch(source, /PRIVATE/);
  schedule.sources[0].url = 'https://example.org/?token=secret';
  put('schedule', schedule);
  assert.throws(() => main([file('scene'), file('schedule')]), /Private/);
});

test('rejects outputs that alias inputs or one another before writing', t => {
  const { file } = fixture(t);
  linkSync(file('scene'), file('alias'));
  assert.throws(() => main([file('scene'), file('schedule'), '--out', file('alias')]), /differ/);
  assert.throws(() => main([file('scene'), file('schedule'), '--out', file('out'),
    '--report', file('out')]), /differ/);
  assert.equal(existsSync(file('out')), false);
  const result = spawnSync(process.execPath, [cli, file('scene'), file('schedule'), '--unknown', 'x'],
    { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /option/);
});

test('overcapacity names the rejected hour and publishes no incomplete scene',t=>{
  const {file,put,schedule,read}=fixture(t);
  schedule.flights=Array.from({length:61},(_,i)=>({...schedule.flights[0],flight_number:'QZ'+i}));
  put('schedule',schedule);
  assert.throws(()=>main([file('scene'),file('schedule'),'--out',file('out'),'--report',file('report')]),/08:00/);
  assert.match(read('report').days[0].error,/08:00/);
  assert.equal(existsSync(file('out')),false);
});

test('accepts a packed graph with a local airfield id, preserving the original graph',t=>{
  const {file,put,read,schedule}=fixture(t);
  const {block}=JSON.parse(readFileSync(new URL('../../tests/fixtures/airfield-network-vectors.json',import.meta.url)));
  for(const row of schedule.flights) row.type='AT76';
  schedule.airport=block.airfields[0].id='local-way-1';
  put('scene',{airfield_network:block});
  put('schedule',schedule);
  const report=main([file('scene'),file('schedule'),'--out',file('out')]);
  assert.equal(report.days[0].movements,2);
  assert.deepEqual(read('out').airfield_network,block);
});
