// The search: an icon that opens into one line, and results as lines of type on the map (places.js is the index). A
// combobox over a listbox: arrows move, Enter flies, Escape closes, `/` or Ctrl/Cmd+K open it. Enter works as a key
// press and as the form's own submit (a phone's "Go" key sends no usable key event), and both do the same thing.
// A numbered query can lazily load the city's own address asset.
import {looksLikeAddress} from './address-search.js';
import {kindLabel, searchPlaces, shortList} from './places.js';
import {keepAddress} from './fact-text.js';
import {t} from '../i18n.js';

function highlighted(text, ranges) {
  const fragment = document.createDocumentFragment();
  let at = 0;
  for (const [from, to] of ranges ?? []) {
    if (from > at) fragment.append(text.slice(at, from));
    const mark = document.createElement('mark');
    mark.textContent = text.slice(from, to);
    fragment.append(mark);
    at = to;
  }
  if (at < text.length) fragment.append(text.slice(at));
  return fragment;
}

export function createPlaceSearch({root, form, input, openButton, panel, list, clear, places, addresses, onChoose, onLayout, onOpen}) {
  let opened = false, listed = false, rows = [], active = -1;
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

  let lookup, loading, failed = false, submitted = null;
  function build() {
    list.replaceChildren();
    rows = [];
    active = -1;
    input.removeAttribute('aria-activedescendant');
    const query = input.value.trim();
    const numbered = addresses && looksLikeAddress(query);
    if (numbered && !lookup && !failed) {
      const note = document.createElement('div');
      note.className = 'place-empty';
      note.textContent = t('Looking up addresses…');
      list.append(note);
      loading ??= addresses().then(result => { lookup = result; }, () => { failed = true; }).then(() => {
        loading = null;
        if (!listed) return;
        build();
        if (submitted === input.value.trim() && rows.length && lookup) submit();
        submitted = null;
      });
      return;
    }
    const matches = numbered && lookup ? lookup(query) : [];
    const entries = query
      ? [{title: null, items: [...matches,...searchPlaces(places, query, 8)].slice(0,8)}]
      : shortList(places).map(group => ({title: group.title, items: group.items.map(place => ({place, ranges: []}))}));
    if (!entries.some(group => group.items.length)) {
      const empty = document.createElement('div');
      empty.className = 'place-empty';
      const title = document.createElement('strong');
      title.textContent = numbered && failed ? t('Address search unavailable') : numbered ? t('No matching address') : query ? t('No such place') : t('No places listed');
      empty.append(title, numbered && failed ? t('Reopen search to retry.') : query ? t('Nothing here is called “{name}”.', {name: keepAddress(query)}) : t('This area lists no places yet.'));
      list.append(empty);
      active = -1;
      return;
    }
    for (const group of entries) {
      if (!group.items.length) continue;
      if (group.title) {
        const heading = document.createElement('div');
        heading.className = 'place-group';
        heading.setAttribute('role', 'presentation');
        heading.textContent = group.title;
        list.append(heading);
      }
      for (const {place, ranges} of group.items) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'place-row';
        row.id = `place-option-${rows.length}`;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        row.tabIndex = -1;
        const name = document.createElement('span');
        name.className = 'place-name';
        name.append(highlighted(keepAddress(place.name), ranges));   // a house number stays with its street
        row.append(name);
        // A heading already says Landmarks or Districts; the kind is told only where there is no heading.
        if (!group.title) {
          const kind = document.createElement('span');
          kind.className = 'place-kind';
          kind.textContent = kindLabel(place.kind);
          row.append(kind);
        }
        row.addEventListener('click', () => choose(place));
        row.addEventListener('pointermove', () => { if (active !== rows.indexOf(row)) setActive(rows.indexOf(row), false); });
        rows.push(row);
        list.append(row);
      }
    }
    setActive(query ? 0 : -1, false);
  }

  function setActive(index, scroll = true) {
    if (active >= 0 && rows[active]) rows[active].setAttribute('aria-selected', 'false');
    active = rows.length ? (index + rows.length) % rows.length : -1;
    if (index < 0 && !input.value.trim()) active = -1;
    const row = rows[active];
    if (row) {
      row.setAttribute('aria-selected', 'true');
      input.setAttribute('aria-activedescendant', row.id);
      if (scroll) row.scrollIntoView({block: 'nearest'});
    } else input.removeAttribute('aria-activedescendant');
  }

  function showList() {
    if (listed) return;
    listed = true;
    panel.hidden = false;
    input.setAttribute('aria-expanded', 'true');
    build();
  }
  function hideList() {
    if (!listed) return;
    listed = false;
    panel.hidden = true;
    input.setAttribute('aria-expanded', 'false');
    input.removeAttribute('aria-activedescendant');
  }
  function openField({focus = true} = {}) {
    if (!opened) {
      opened = true;
      root.dataset.open = 'true';
      input.tabIndex = 0;
      onOpen?.();
    }
    showList();
    if (focus) input.focus();
    onLayout?.();
  }
  function closeField() {
    if (!opened) return;
    opened = false;
    submitted = null;
    failed = false;
    root.dataset.open = 'false';
    input.value = '';
    clear.hidden = true;
    input.tabIndex = -1;
    hideList();
    input.blur();
    onLayout?.();
  }
  function choose(place) {
    closeField();
    onChoose(place);
  }
  // What Enter (or the form's submit) means: the highlighted result, else the first one for a query.
  function submit() {
    if (loading && !rows.length) { submitted = input.value.trim(); return false; }
    const index = active >= 0 ? active : input.value.trim() ? 0 : -1;
    const row = rows[index];
    if (row) row.click();
    return Boolean(row);
  }

  openButton.addEventListener('click', () => {
    if (!opened) openField();
    else if (input.value) input.focus();
    else closeField();
  });
  input.addEventListener('input', () => { submitted = null; clear.hidden = !input.value; if (!listed) showList(); else build(); });
  input.addEventListener('keydown', event => {
    event.stopPropagation();  // the camera keys (WASD, Q, E) must not move the city while typing
    if (event.isComposing) return;
    if (event.key === 'ArrowDown') { event.preventDefault(); if (!listed) showList(); setActive(active + 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); if (!listed) showList(); setActive(active < 0 ? rows.length - 1 : active - 1); }
    else if (event.key === 'Enter' || event.keyCode === 13) { event.preventDefault(); submit(); }
    else if (event.key === 'Escape') {
      event.preventDefault();
      if (input.value) { submitted = null; input.value = ''; clear.hidden = true; build(); } else closeField();
    } else if (event.key === 'Tab') closeField();
  });
  // A phone's "Go" key and the browser's implicit submission arrive here, not as a key press.
  form.addEventListener('submit', event => { event.preventDefault(); submit(); });
  clear.addEventListener('click', () => { submitted = null; input.value = ''; clear.hidden = true; input.focus(); build(); });
  document.addEventListener('pointerdown', event => { if (opened && !root.contains(event.target)) closeField(); });
  window.addEventListener('keydown', event => {
    const typing = event.target?.closest?.('input,select,textarea,[contenteditable=true]');
    const shortcut = (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey)
      || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k');
    if (!shortcut || root.hidden) return;
    event.preventDefault();
    openField();
    input.select();
  });

  return {
    open: openField,
    close: closeField,
    get isOpen() { return opened; },
    touch,
    query: text => { openField({focus: false}); input.value = text; clear.hidden = !text; build(); },
  };
}
