// Teach one gesture at a time. Only the visible instruction can advance the lesson.
import {t} from '../i18n.js';
const STORAGE = 'entry-hint-seen';

function steps(touch) {
  return touch
    ? {move:t('Drag to look around'), zoom:t('Pinch to zoom'), select:t('Tap an object')}
    : {move:t('Drag to look around'), zoom:t('Scroll to zoom'), select:t('Click an object')};
}

export function hintText({touch, kind = 'move'}) {
  return steps(touch)[kind];
}

export function installEntryHint({rig, element, touch = false, storage, fade = 320, schedule = setTimeout}) {
  if (!element) return null;
  let previous;
  if (storage === undefined) {
    try { storage = globalThis.localStorage; } catch {}
    try { previous = globalThis.sessionStorage; } catch {}
  }
  const read = store => { try { return store?.getItem(STORAGE); } catch { return null; } };
  const labels = steps(touch);
  const keys = Object.keys(labels);
  // A previous build kept comma-separated steps, or "1" for completion, in the tab.
  const done = new Set();
  function include(saved) {
    for (const key of saved === '1' ? keys : (saved || '').split(',')) {
      if (keys.includes(key)) done.add(key);
    }
  }
  include(read(storage));
  include(read(previous));
  function save() {
    include(read(storage));
    const value = done.size === keys.length ? '1' : [...done].join(',');
    for (const store of [storage, previous]) {
      try { if (store) { store.setItem(STORAGE, value); return; } } catch {}
    }
  }
  if (done.size) save();
  let active;
  function showNext() {
    active = keys.find(key => !done.has(key));
    element.replaceChildren();
    element.hidden = !active;
    if (!active) {
      rig.removeEventListener('input', onInput);
      return;
    }
    const item = element.ownerDocument.createElement('span');
    item.dataset.step = active;
    item.textContent = labels[active];
    element.append(item);
  }
  function complete(kind) {
    if (!active || kind !== active) return;
    done.add(active);
    active = null;
    save();
    element.firstElementChild.classList.add('leaving');
    schedule(showNext, fade);
  }
  function onInput({kind}) {
    if (kind === 'move' || kind === 'zoom') complete(kind);
  }
  showNext();
  if (active) rig.addEventListener('input', onInput);
  return {shown: () => done.size < keys.length, complete};
}
