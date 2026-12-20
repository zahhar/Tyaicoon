// The radio of the interface, in every mode: one button switches the sound on and off, one steps through the channels (the Christmas
// radio and the local stations of the city profile, radio/channels.js). The station playing is named beside the buttons while it plays.
// The radio plays the broadcaster's own stream (radio.js): no audio file is served. A click starts it, because browsers allow sound
// only after one; a choice restored on load waits for the first click or key press.
import {t} from '../i18n.js';
import {buildChannels, channelByKey, following, startChannel} from './channels.js';
import {createRadio} from './radio.js';

const KEY = 'tyaicoon.radio';

// The address picks the station: ?radio=schaffhuuse (a name from the profile, its slug or alias, `winter` for the Christmas radio) starts
// that channel at the first click or key press, since a browser allows sound only after one; ?radio=off keeps the page silent.
export function createRadioHud({data, christmasOn = () => false, doc = document, storage = globalThis.sessionStorage, search = globalThis.location?.search ?? ''} = {}) {
  const channels = buildChannels({christmas: data.christmas, radio: data.radio});
  const radio = createRadio({});
  const button = doc.getElementById('radio-button'), nextButton = doc.getElementById('radio-next'), note = doc.getElementById('radio-note');
  const listeners = new Set();
  let remembered = null;
  try { remembered = storage?.getItem(KEY); } catch { /* storage may be off */ }
  const asked = new URLSearchParams(search).get('radio');
  const silent = ['off', '0', 'none', 'false'].includes((asked ?? '').toLowerCase());
  const preset = silent ? null : channelByKey(channels, asked);
  let current = preset ?? startChannel(channels, {remembered, christmasOn: christmasOn()});
  let waiting = false;

  const state = () => radio.status().state;
  const sounding = () => ['playing', 'connecting'].includes(state());
  const notify = () => { paint(); for (const f of listeners) f(api); };

  function remember() { try { storage?.setItem(KEY, current.id); } catch { /* storage may be off */ } }

  function describe() {
    if (!current) return '';
    const {station} = radio.status();
    const s = state();
    if (s === 'blocked' || (waiting && s === 'off')) return t('Tap anywhere to start the radio');
    if (s === 'unavailable') return t('{station} is not reachable', {station: current.name});
    if (s === 'connecting') return t('Connecting to {station} …', {station: current.name});
    if (s === 'playing') return current.christmas && station?.name ? t('♪ {channel} · {station}', {channel: current.name, station: station.name}) : t('♪ {station}', {station: current.name});
    return '';
  }

  function paint() {
    if (button) {
      button.hidden = channels.length === 0;
      button.setAttribute('aria-pressed', String(sounding()));
      button.title = sounding() ? t('Switch off the radio') : t('Switch on the radio');
    }
    if (nextButton) {
      nextButton.hidden = channels.length < 2 || !sounding();
      const next = following(channels, current?.id);
      nextButton.title = next ? t('Next station: {name}', {name: next.name}) : '';
    }
    if (note) {
      const text = describe();
      note.hidden = !text;
      note.textContent = text;
    }
  }

  function play(id) {
    const channel = channels.find(c => c.id === id) ?? current;
    if (!channel) return;
    current = channel;
    remember();
    waiting = false;
    radio.play(channel.stations);
    notify();
  }
  function stop() { waiting = false; radio.stop(); notify(); }

  // A mode restored on load (Christmas mode) wants this channel as soon as the browser lets sound start.
  function armGesture(id) {
    const channel = channels.find(c => c.id === id);
    if (!channel || waiting || sounding()) return;
    current = channel;
    waiting = true;
    const first = () => {
      doc.removeEventListener('pointerdown', first, true);
      doc.removeEventListener('keydown', first, true);
      if (waiting && state() === 'off') play(channel.id); else waiting = false;
      notify();
    };
    doc.addEventListener('pointerdown', first, true);
    doc.addEventListener('keydown', first, true);
    notify();
  }

  button?.addEventListener('click', () => (sounding() || state() === 'blocked' ? stop() : play(current?.id)));
  nextButton?.addEventListener('click', () => { const next = following(channels, current?.id); if (next) play(next.id); });
  radio.onChange(notify);
  globalThis.addEventListener?.('pagehide', () => radio.stop());
  paint();
  if (preset) armGesture(preset.id);

  const api = {
    channels, radio, play, stop, armGesture, preset, silent,
    get current() { return current; },
    get playing() { return sounding(); },
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  return api;
}
