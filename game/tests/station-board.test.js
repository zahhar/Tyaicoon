import assert from 'node:assert/strict';
import test from 'node:test';
import {boardLines, createStationBoard} from '../src/station-board.js';
import {useLanguage} from '../src/i18n.js';

// A minimal document: enough of the DOM for the panel to build, fill and toggle.
class Node {
  constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attrs = {}; this.listeners = {}; this.className = ''; this.textContent = ''; this.hidden = false; }
  append(...c) { this.children.push(...c); }
  replaceChildren(...c) { this.children = c; }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(type, f) { this.listeners[type] = f; }
  find(cls) { return this.children.flatMap(c => [c, ...c.find(cls)]).filter(c => c.className.split(' ').includes(cls)); }
}
const doc = () => ({body: new Node('body'), createElement: tag => new Node(tag)});

const call = (line, trip) => ({line, category: '', trip});
const row = (time, line, place, track, delay = 0, canceled = false) => ({call: call(line, line + time), time, place, track, delay, canceled});

test('a row prints the time, line, place, Gleis and the reported change', () => {
  const lines = boardLines([row(36000, 'S9', 'Uster', '2'), row(36060, 'IC', 'Zürich HB', '5', 150), row(36120, 'S62', 'Herblingen', '6', 0, true), row(36180, 'RE3', 'Singen', '1*')]);
  assert.deepEqual(lines.map(l => [l.time, l.line, l.place, l.track, l.note, l.tone, l.estimate]), [
    ['10:00', 'S9', 'Uster', '2', '', '', false],
    ['10:01', 'IC', 'Zürich HB', '5', "+3'", 'late', false],
    ['10:02', 'S62', 'Herblingen', '6', 'Cancelled', 'cancelled', false],
    ['10:03', 'RE3', 'Singen', '1*', '', '', true]]);
  assert.equal(boardLines([row(1, 'S1', 'X', '1', 59)])[0].note, '', 'under a minute is not shown');
});

function setup() {
  const d = doc(), asked = [];
  let version = 'v1';
  const station = {title: 'Bahnhof Fiktiv', buildings: new Set(['building-osm-way-9']), footer: () => 'Fahrplan 2026-12-16 · keine Echtzeitdaten', version: () => version,
    rows: (kind, seconds) => { asked.push([kind, seconds]); return kind === 'departure' ? [row(36000, 'S9', 'Uster', '2')] : [row(36300, 'S1', 'Wil SG', '1D')]; }};
  const clock = {seconds: () => 35990};
  let closed = 0;
  const board = createStationBoard({station, clock, onClose: () => closed++, doc: d});
  return {d, board, asked, station, bump: () => { version = 'v2'; }, closed: () => closed};
}

test('the board opens on the station building and closes on anything else', () => {
  const {board} = setup();
  assert.equal(board.panel.hidden, true);
  board.sync('building-osm-way-1');
  assert.equal(board.open(), false);
  board.sync('building-osm-way-9');
  assert.equal(board.open(), true);
  assert.equal(board.panel.hidden, false);
  assert.equal(board.panel.find('sbb-name')[0].textContent, 'Bahnhof Fiktiv', 'the full station name leads');
  assert.equal(board.panel.find('sbb-place')[0].textContent, 'Uster');
  assert.equal(board.panel.find('sbb-foot')[0].textContent, 'Fahrplan 2026-12-16 · keine Echtzeitdaten');
  board.sync(undefined);
  assert.equal(board.panel.hidden, true);
});

test('the tabs switch between departures and arrivals; the board redraws only when something changed', () => {
  const {board, asked, bump} = setup();
  board.sync('building-osm-way-9');
  const drawn = () => asked.length;
  assert.deepEqual(asked.at(-1), ['departure', 35990]);
  board.update(35995); board.update(35999);
  assert.equal(drawn(), 1, 'same minute, same data: no new rows');
  board.update(36010);
  assert.equal(drawn(), 2, 'the minute changed');
  bump(); board.update(36015);
  assert.equal(drawn(), 3, 'new live data');
  board.panel.find('sbb-tab')[1].listeners.click();
  assert.deepEqual(asked.at(-1), ['arrival', 35990]);
  assert.equal(board.panel.find('sbb-place')[0].textContent, 'Wil SG');
  assert.equal(board.panel.find('sbb-tab')[1].dataset.on, 'true');
});

test('the close button asks the viewer to clear the selection', () => {
  const {board, closed} = setup();
  board.sync('building-osm-way-9');
  board.panel.find('sbb-close')[0].listeners.click();
  assert.equal(closed(), 1);
});

test('the board speaks German when the city is German', () => {
  useLanguage('de');
  try {
    const lines = boardLines([row(36120, 'S62', 'Herblingen', '6', 0, true)]);
    assert.equal(lines[0].note, 'Ausfall');
    const {board} = setup();
    board.sync('building-osm-way-9');
    assert.deepEqual(board.panel.find('sbb-tab').map(b => b.textContent), ['Abfahrt', 'Ankunft']);
    assert.equal(board.panel.attrs['aria-label'], 'Abfahrtstafel Bahnhof Fiktiv');
    assert.equal(board.panel.find('sbb-close')[0].attrs['aria-label'], 'Tafel schliessen');
  } finally { useLanguage('en'); }
});
