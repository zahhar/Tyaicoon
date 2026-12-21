// SPDX-License-Identifier: GPL-3.0-or-later
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {foliage, isBare} from '../src/foliage.js';
import {autumnLeaves, degreesOn, followSeasons, seasonDay, seasonOf, SEASONS, snowCover, springLeaves} from '../src/season.js';
import {startClock, startLight} from '../src/city-clock.js';
import {iceCover, onWeatherChange, setWeather, weather} from '../src/weather.js';
import {startInstant} from '../src/start-time.js';

const south = {summer: '12-01', autumn: '03-01', winter: '06-01', spring: '09-01'};

test('season starts include their first day and work across New Year and leap day', () => {
  for (const [day, expected] of Object.entries({
    '02-29': 'winter', '03-14': 'winter', '03-15': 'spring', '05-31': 'spring', '06-01': 'summer',
    '09-14': 'summer', '09-15': 'autumn', '11-30': 'autumn', '12-01': 'winter', '01-01': 'winter',
  })) assert.equal(seasonOf('2028-' + day), expected, day);
  assert.equal(seasonOf('2028-02-29', south), 'summer');
  assert.equal(seasonOf('2028-03-01', south), 'autumn');
  assert.equal(seasonOf('2028-07-01', south), 'winter');
  const names = Object.keys(south), starts = Object.values(south);
  for (let i = 0; i < 4; i++) {
    const calendar = Object.fromEntries(names.map((name, j) => [name, starts[(j - i + 4) % 4]]));
    for (const day of ['12-31', '01-01']) assert.equal(seasonOf('2026-' + day, calendar), names[i]);
  }
});

test('a calendar needs four distinct annual dates in cyclic order', () => {
  const invalid = [{}, {...south, fall: '03-01'}];
  for (const autumn of ['02-29', '04-31', '6-01', '06-01', '08-01', 3]) invalid.push({...south, autumn});
  for (const starts of invalid) {
    assert.throws(() => seasonOf('2026-03-01', starts), RangeError);
  }
  assert.throws(() => seasonOf('2026-02-29'), RangeError);
});

test('a date alone runs from the current local hour and takes precedence over a saved session', () => {
  const start = startInstant({spec: {timeZone: 'Etc/GMT-2', date: '2026-07-01'}, search: '?date=2026-01-15',
    now: Date.parse('2026-06-30T23:10:00Z'), saved: {instant: 0, speed: 0}});
  assert.equal(new Date(start.instant).toISOString(), '2026-01-14T23:10:00.000Z');
  assert.equal(start.speed, 1);
  assert.equal(start.live, false);
});

test('default snow changes with the season and an override redraws the paused view', () => {
  const show = followSeasons(new URLSearchParams(), south);
  let draws = 0;
  onWeatherChange(() => draws++);
  try {
    show('2026-06-01');
    assert.equal(weather.snow, snowCover(0));
    setWeather({snow: 0.25});
    show('2026-06-02');
    assert.equal(weather.snow, 0.25);
    assert.equal(draws, 2);
    show('2026-09-01');
    assert.equal(weather.snow, 0);
    assert.throws(() => setWeather({snow: NaN}), TypeError);
    setWeather({snow: 2});
    assert.equal(weather.snow, 1);
    setWeather({snow: -1});
    assert.equal(weather.snow, 0);
  } finally { onWeatherChange(null); }
});

test('the opening follows the city day, with summer for fixed times and captures unless requested', () => {
  const scene = {bbox: [0, 0, 1, 1], clock: {date: '2026-01-15', timeZone: 'Etc/GMT-2'}};
  const now = Date.parse('2026-11-30T23:10:00Z');
  function snow(search) {
    const light = startLight(scene, {search, now});
    followSeasons(new URLSearchParams(search))(light.date);
    return weather.snow;
  }
  assert.equal(snow(''), snowCover(0), 'already December in the city');
  for (const query of ['time=12:00', 'time=08:10:11', 'shots=1', 'bench=1', 'perf=report', 'season=summer',
    'time=12:00&date=2026-02-30', 'date=2026-07-01']) assert.equal(snow('?' + query), 0, query);
  assert.equal(snow('?date=2026-01-01&time=13:00'), snowCover(31));
  assert.equal(snow('?bench=1&season=winter'), 1);
  assert.equal(snow('?date=2026-01-01&season=summer'), 0);
});

test('snow builds, stays deep from mid January to mid February and thaws even in a leap year', () => {
  assert.equal(snowCover(-1), 0);
  assert.equal(snowCover(104), 0);
  const snow = day => degreesOn('2028-' + day).snow;
  assert.equal(snow('11-30'), 0);
  assert.ok(0 < snow('12-01') && snow('12-01') < 0.1);
  assert.ok(snow('12-01') < snow('12-15') && snow('12-15') < snow('01-01') && snow('01-01') < 1);
  for (const day of ['01-15', '01-31', '02-15']) assert.equal(snow(day), 1);
  assert.ok(snow('02-28') > snow('02-29') && snow('02-29') > snow('03-01'));
  assert.ok(snow('03-01') > snow('03-14') && snow('03-14') > 0);
  assert.equal(snow('03-15'), 0);
  assert.equal(snow('07-01'), 0);
  assert.equal(iceCover(snow('12-08')), 0);
  const mid = snow('12-23');
  assert.ok(0 < iceCover(mid) && iceCover(mid) < mid);
  assert.equal(iceCover(snow('01-20')), 1);
  assert.equal(iceCover(snow('03-15')), 0);
});

test('early colour reaches a mid-October peak ahead of leaf fall', () => {
  const early = autumnLeaves(6), peak = degreesOn('2026-10-14');
  assert.ok(early.turned > 0 && early.turned < 0.3 && early.tint < 0.4);
  assert.equal(peak.turned, 1);
  assert.equal(peak.tint, 1);
  assert.equal(peak.bare, 0);
  const first = degreesOn('2026-11-02'), last = degreesOn('2026-11-23');
  assert.ok(0.5 < first.bare && first.bare < last.bare && last.bare < 1);
  assert.equal(degreesOn('2026-11-30').bare, 1);
});

test('leaves return through April, with a shorter blossom window and no tint in summer', () => {
  assert.equal(springLeaves(0).bare, 1);
  const april = degreesOn('2026-04-15');
  assert.ok(april.bare > 0 && april.bare < 1 && april.fresh === 1);
  assert.equal(april.blossom, 0);
  const late = degreesOn('2026-04-28'), may = degreesOn('2026-05-05'), end = degreesOn('2026-05-17');
  assert.ok(late.blossom > 0 && late.blossom < may.blossom);
  assert.equal(may.blossom, 1);
  assert.equal(may.bare, 0);
  assert.equal(end.blossom, 0);
  assert.ok(end.fresh < may.fresh && end.fresh > 0);
  assert.deepEqual(degreesOn('2026-06-01'), {season: 'summer', snow: 0, bare: 0});
});

test('a pinned season and the daily progression share the profile calendar', () => {
  for (const starts of [undefined, south, {spring: '12-10', summer: '02-01', autumn: '05-01', winter: '09-01'}]) {
    const preview = name => degreesOn(seasonDay(name, '2028-07-01', starts), starts);
    for (const name of SEASONS) assert.equal(preview(name).season, name);
    assert.equal(preview('winter').snow, 1);
    assert.equal(preview('autumn').tint, 1);
    assert.equal(preview('autumn').bare, 0);
    assert.ok(preview('spring').blossom > 0.5);
  }
  assert.equal(seasonDay('winter', '2026-12-05'), '2026-01-20');
  assert.equal(seasonDay('autumn', '2026-09-20'), '2026-10-14');
  const shifted = {spring: '03-22', summer: '06-08', autumn: '09-22', winter: '12-08'};
  for (const [a, b] of [['12-04','12-11'], ['01-01','01-08'], ['03-02','03-09'],
    ['09-18','09-25'], ['11-09','11-16'], ['04-10','04-17'], ['04-28','05-05']]) {
    assert.deepEqual(degreesOn('2026-' + a), degreesOn('2026-' + b, shifted));
  }
});

test('day changes update cover until a URL pins it, even for a scene without a clock', () => {
  const show = followSeasons(new URLSearchParams('date=2026-12-04'));
  show();
  assert.equal(weather.snow, snowCover(3));
  show('2026-12-05');
  assert.equal(weather.snow, snowCover(4));
  for (const [input, expected] of [['0', 0], ['.37', .37], ['1', 1], ['2', 1], ['-1', 0]]) {
    const pinned = followSeasons(new URLSearchParams('snow=' + input));
    for (const day of ['2026-01-22', '2026-03-16', '2026-07-01']) {
      pinned(day);
      assert.equal(weather.snow, expected);
      assert.equal(weather.ice, iceCover(expected));
      assert.equal(foliage.season, seasonOf(day));
    }
  }
  for (const bad of ['', 'NaN', 'Infinity', 'abc']) {
    followSeasons(new URLSearchParams('snow=' + bad))('2026-12-12');
    assert.equal(weather.snow, snowCover(11));
  }
  followSeasons(new URLSearchParams('season=winter&date=2026-06-02&snow=0'))();
  assert.equal(foliage.season, 'winter');
  assert.equal(weather.snow, 0);
  assert.equal(isBare('conifer'), false);
  assert.equal(isBare('lime'), true);
});

test('clock paints advance the city date at midnight', () => {
  const scene = {bbox: [0, 0, 1, 1], clock: {date: '2026-07-14', timeZone: 'Etc/GMT-2'}};
  const search = '?date=2026-12-01&time=23:59:55&speed=1';
  const days = [], show = followSeasons(new URLSearchParams(search));
  globalThis.document = Object.assign(new EventTarget(), {getElementById: () => ({})});
  globalThis.window = new EventTarget();
  globalThis.location = {search};
  try {
    show(startLight(scene, {search}).date);
    const clock = startClock(scene, null, null, null, null, null, null, () => {}, null, null, date => {
      days.push(date);
      show(date);
    });
    clock.tick(0);
    clock.tick(6000);
    clock.tick(12000);
    assert.deepEqual(days, ['2026-12-01', '2026-12-02']);
    assert.equal(weather.snow, snowCover(1));
  } finally {
    delete globalThis.location;
    delete globalThis.document;
    delete globalThis.window;
  }
});

test('a weather report equal to the calendar outlives midnight and ends with the season', () => {
  const show = followSeasons(new URLSearchParams());
  show('2026-02-15');
  assert.equal(weather.snow, 1);
  setWeather({snow: 1});
  show('2026-02-16');
  assert.equal(weather.snow, 1, 'a report of the amount already shown');
  setWeather({snow: 0});
  setWeather({snow: snowCover(77)});
  show('2026-02-17');
  show('2026-02-18');
  assert.equal(weather.snow, snowCover(77), 'a second report that meets the calendar');
  show('2026-03-15');
  assert.equal(weather.snow, 0, 'the new season starts from the calendar');
  show('2026-12-01');
  show('2026-12-02');
  assert.equal(weather.snow, snowCover(1), 'without a report the calendar runs on');
});
