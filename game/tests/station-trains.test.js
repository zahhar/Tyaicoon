import assert from 'node:assert/strict';
import test from 'node:test';
import {boardRows, centreAt, formatClock, runout, timeline, trainTitle} from '../src/station-trains.js';
import {useLanguage} from '../src/i18n.js';

// A fictional through train: it arrives at 10:00:00 and leaves at 10:02:00 on a stop 500 m along a 900 m path.
const through = {arrival: 36000, departure: 36120, stop_m: 500};
const LENGTH = 80, PATH = 900;
const at = (call, time, delay = 0) => centreAt(call, timeline(call, 40), time, LENGTH, PATH, delay);

test('a train brakes into its platform track, stands there and accelerates away', () => {
  assert.equal(at(through, 36000), 500);
  assert.equal(at(through, 36060), 500);
  assert.equal(at(through, 36120), 500);
  const before = at(through, 35980), earlier = at(through, 35960);
  assert.ok(before < 500 && earlier < before, 'it moves forward while arriving');
  const after = at(through, 36140), later = at(through, 36160);
  assert.ok(after > 500 && later > after, 'it moves forward while leaving');
  assert.ok(Math.abs(500 - at(through, 35999)) < 1, 'it creeps in at the end of braking');
});

test('a train outside the path is not drawn', () => {
  assert.equal(at(through, 35000), null);
  assert.equal(at(through, 37500), null);
});

test('a short scheduled stop is shown for at least the dwell time', () => {
  const quick = {arrival: 1000, departure: 1010, stop_m: 300};
  assert.deepEqual(timeline(quick, 40), {arrival: 985, departure: 1025, standFrom: 985, standUntil: 1025});
  assert.equal(at(quick, 1000), 300);
  assert.equal(at(quick, 1025), 300);
});

test('a train that starts or ends here stands for a bounded time', () => {
  const ends = {arrival: 2000, departure: null, stop_m: 400};
  assert.equal(at(ends, 2100), 400);
  assert.equal(at(ends, 2000 + 181), null);
  const starts = {arrival: null, departure: 5000, stop_m: 400};
  assert.equal(at(starts, 4600), null, 'not yet in the station');
  assert.equal(at(starts, 4750), 400);
  assert.ok(at(starts, 5020) > 400);
});

test('a train handed over to the next service leaves the track at its arrival', () => {
  const ends = {arrival: 2000, departure: null, stop_m: 400, continues: 7, stands_until: 2600};
  const starts = {arrival: null, departure: 2600, stop_m: 400, stands_from: 2000};
  assert.equal(at(ends, 2000), 400);
  assert.equal(at(ends, 2001), null);
  assert.equal(at(starts, 1999), null);
  assert.equal(at(starts, 2300), 400);
});

test('a reported delay moves the whole timeline', () => {
  assert.ok(at(through, 36060, 120) < 500, 'still arriving when it was due to stand');
  assert.equal(at(through, 36200, 120), 500, 'standing two minutes after the scheduled arrival');
  assert.equal(at(through, 36240, 120), 500, 'leaves at the delayed departure');
  assert.ok(at(through, 36260, 120) > 500);
});

test('running distance grows with the square of time while accelerating, then linearly', () => {
  assert.ok(Math.abs(runout(10, 0.5) - 25) < 1e-9);
  const ramp = 16 / 0.5, cruise = 0.5 * 16 * ramp;
  assert.ok(Math.abs(runout(ramp + 10, 0.5) - (cruise + 160)) < 1e-9);
});

test('the board lists the next departures and arrivals in time order with their delays', () => {
  const calls = [
    {trip: 'c', line: 'S1', departure: 36300, arrival: null, destination: 'Wil SG', origin: 'Schaffhausen', platform: '1D'},
    {trip: 'a', line: 'IC', departure: 36000, arrival: 35900, destination: 'Zürich HB', origin: 'Stuttgart', platform: '4'},
    {trip: 'b', line: 'S9', departure: 36060, arrival: null, destination: 'Uster', origin: 'Schaffhausen', platform: ''},
    {trip: 'old', line: 'S24', departure: 30000, arrival: null, destination: 'Zug', origin: 'Schaffhausen', platform: '1A-C'},
    {trip: 'end', line: 'S12', departure: null, arrival: 36200, destination: 'Schaffhausen', origin: 'Brugg AG', platform: '2'},
  ];
  const rows = boardRows(calls, 35990, 'departure', 9, new Map([['b', 180]]));
  assert.deepEqual(rows.map(r => [r.call.trip, r.place, r.track, r.delay]), [
    ['a', 'Zürich HB', '4', 0], ['b', 'Uster', '–', 180], ['c', 'Wil SG', '1D', 0]]);
  assert.deepEqual(boardRows(calls, 35880, 'arrival').map(r => [r.call.trip, r.place]), [['a', 'Stuttgart'], ['end', 'Brugg AG']]);
  assert.equal(boardRows(calls, 35990, 'departure', 2).length, 2);
  // A delayed train stays on the board after its scheduled minute has passed.
  assert.equal(boardRows(calls, 36100, 'departure', 9, new Map([['b', 180]]))[0].call.trip, 'b');
  assert.equal(boardRows(calls, 36100, 'departure', 9)[0].call.trip, 'c');
});

test('clock times wrap past midnight', () => {
  assert.equal(formatClock(0), '00:00');
  assert.equal(formatClock(36000), '10:00');
  assert.equal(formatClock(86400 + 3660), '01:01');
});

test('a train is titled with its line, destination, track and departure, never its number', () => {
  const call = {line: 'RE48', number: '4923', destination: 'Zürich HB', platform: '3', departure: 47820, arrival: 47700};
  assert.equal(trainTitle(call), 'RE48 → Zürich HB · Track 3 · Departure 13:17');
  assert.ok(!trainTitle(call).includes('4923'));
  useLanguage('de');
  try {
    assert.equal(trainTitle(call), 'RE48 → Zürich HB · Gleis 3 · Abfahrt 13:17');
    // A train that ends here is titled with its arrival; an estimated track is starred.
    assert.equal(trainTitle({line: 'S62', destination: 'Schaffhausen', platform: '6', arrival: 44460}), 'S62 → Schaffhausen · Gleis 6 · Ankunft 12:21');
    assert.equal(trainTitle({line: 'RE3', destination: 'Singen', platform: '1', platform_estimate: 'Angabe', departure: 43200}), 'RE3 → Singen · Gleis 1* · Abfahrt 12:00');
    assert.equal(trainTitle({line: 'S1', destination: 'Wil SG'}), 'S1 → Wil SG');
  } finally { useLanguage('en'); }
});
