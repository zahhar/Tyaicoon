// The station board: an SBB-style panel (white type on dark blue) that opens when the station building is selected and
// closes when the selection goes. It lists the next departures or arrivals of the station with the Gleis and the delay
// or cancellation the live feed reports (station-trains.js, station-live.js). Same rows and same data as the trains.
import {formatClock} from './station-trains.js';
import {t} from './i18n.js';

// Words of the two tabs are looked up when drawn, so the language is the active one.
const KINDS = {departure: {tab: () => t('Departures'), place: () => t('To')}, arrival: {tab: () => t('Arrivals'), place: () => t('From')}};

// Plain text of one row: what the panel prints, kept apart from the DOM so a check can read it.
export function boardLines(rows) {
  return rows.map(r => ({
    time: formatClock(r.time), line: r.call.line || r.call.category || '', place: r.place, track: r.track,
    note: r.canceled ? t('Cancelled') : r.delay >= 60 ? '+' + Math.round(r.delay / 60) + "'" : '',
    tone: r.canceled ? 'cancelled' : r.delay >= 60 ? 'late' : '',
    estimate: String(r.track).endsWith('*'),
  }));
}

export function createStationBoard({station, clock, onClose = () => {}, doc = document}) {
  const el = (tag, className, text) => { const n = doc.createElement(tag); if (className) n.className = className; if (text !== undefined) n.textContent = text; return n; };
  const panel = el('aside', 'sbb-board');
  panel.hidden = true;
  panel.setAttribute('aria-label', t('Departure board {title}', {title: station.title}));
  const head = el('header', 'sbb-head'), name = el('h2', 'sbb-name', station.title), time = el('span', 'sbb-clock'), close = el('button', 'sbb-close', '×');
  close.type = 'button'; close.setAttribute('aria-label', t('Close the board'));
  head.append(name, time, close);
  const tabs = el('div', 'sbb-tabs'), buttons = {};
  tabs.setAttribute('role', 'tablist');
  for (const [kind, words] of Object.entries(KINDS)) {
    const b = el('button', 'sbb-tab', words.tab()); b.type = 'button'; b.setAttribute('role', 'tab'); b.dataset.kind = kind;
    buttons[kind] = b; tabs.append(b);
  }
  const labels = el('div', 'sbb-cols');
  const table = el('ol', 'sbb-rows'), foot = el('p', 'sbb-foot');
  table.setAttribute('aria-live', 'polite');
  // The column titles and the rows scroll together in one box, so the scroll bar narrows both alike and they stay in line.
  const scroll = el('div', 'sbb-scroll');
  scroll.append(labels, table);
  panel.append(head, tabs, scroll, foot);
  doc.body.append(panel);

  let kind = 'departure', shown = null, key = '';
  const choose = next => { kind = next; key = ''; };
  for (const [k, b] of Object.entries(buttons)) b.addEventListener('click', () => { choose(k); update(clock.seconds()); });
  close.addEventListener('click', () => onClose());

  function render(seconds) {
    const lines = boardLines(station.rows(kind, seconds));
    time.textContent = formatClock(seconds);
    for (const [k, b] of Object.entries(buttons)) { b.setAttribute('aria-selected', String(k === kind)); b.dataset.on = String(k === kind); }
    labels.replaceChildren(el('span', '', t('Time')), el('span', '', t('Line')), el('span', '', KINDS[kind].place()), el('span', '', ''), el('span', '', t('Track')));
    table.replaceChildren(...lines.map(l => {
      const row = el('li', 'sbb-row' + (l.tone ? ' ' + l.tone : ''));
      const track = el('span', 'sbb-track', l.track);
      if (l.estimate) track.title = t('The timetable publishes no track for this train; this one is an estimate.');
      row.append(el('span', 'sbb-time', l.time), el('span', 'sbb-line', l.line), el('span', 'sbb-place', l.place), el('span', 'sbb-note', l.note), track);
      return row;
    }));
    if (!lines.length) table.append(el('li', 'sbb-empty', t('No more services today')));
    foot.textContent = station.footer();
  }
  // Called every frame: draws again only when the minute, the live data or the tab changed.
  function update(seconds) {
    if (!shown) return;
    const next = [Math.floor(seconds / 60), station.version(), kind].join();
    if (next === key) return;
    key = next;
    render(seconds);
  }
  return {
    // The selected feature's id: the board opens on the station's buildings and closes on anything else.
    sync(id) {
      const on = Boolean(id) && station.buildings.has(String(id));
      if (on === Boolean(shown)) return;
      shown = on; panel.hidden = !on; key = '';
      if (on) update(clock.seconds());
    },
    update,
    panel,
    open: () => Boolean(shown),
  };
}
