import assert from 'node:assert/strict';
import test from 'node:test';

class FakeAudio extends EventTarget {
  constructor() { super(); this.src = ''; this.plays = []; }
  getAttribute(name) { return name === 'src' ? this.src || null : null; }
  removeAttribute() { this.src = ''; }
  load() {}
  pause() {}
  play() { this.plays.push(this.src); return Promise.resolve(); }
}
globalThis.Audio = FakeAudio;
const {createRadioHud} = await import('../src/radio/radio-hud.js');

const data = {
  christmas: {stations: [{name: 'Xmas', url: 'https://xmas.example/live'}]},
  radio: {stations: [{name: 'Radio Munot', url: 'https://munot.example/live'}, {name: 'Radio Schaffhuuse', url: 'https://sh.example/live', aliases: ['schafuuse']}]},
};
function setup(search) {
  const listeners = {};
  const doc = {
    getElementById: () => null,
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
    removeEventListener: (type, fn) => { listeners[type] = (listeners[type] ?? []).filter(f => f !== fn); },
  };
  const hud = createRadioHud({data, doc, search, storage: null, christmasOn: () => search.includes('theme=winter')});
  const click = () => { for (const fn of [...(listeners.pointerdown ?? [])]) fn(); };
  return {hud, click};
}
const played = hud => hud.radio.status().station?.url;

test('?radio=schaffhuuse starts that station at the first click, also over the winter theme', () => {
  for (const search of ['?radio=schaffhuuse', '?radio=schafuuse&theme=winter']) {
    const {hud, click} = setup(search);
    assert.equal(hud.preset.name, 'Radio Schaffhuuse');
    assert.equal(hud.playing, false, 'a browser lets sound start only after a click');
    click();
    assert.equal(hud.current.name, 'Radio Schaffhuuse');
    assert.equal(played(hud), 'https://sh.example/live');
    assert.equal(hud.playing, true);
  }
});

test('the winter theme alone leaves the radio to the Christmas channel; ?radio=winter names it', () => {
  assert.equal(setup('?theme=winter').hud.preset, null);
  assert.equal(setup('?theme=winter').hud.current.christmas, true);
  const {hud, click} = setup('?radio=winter');
  click();
  assert.equal(played(hud), 'https://xmas.example/live');
});

test('?radio=off keeps the page silent and an unknown name changes nothing', () => {
  const off = setup('?radio=off');
  assert.equal(off.hud.silent, true);
  off.click();
  assert.equal(off.hud.playing, false);
  const unknown = setup('?radio=nonsense');
  assert.equal(unknown.hud.preset, null);
  assert.equal(unknown.hud.current.name, 'Radio Munot');
});
