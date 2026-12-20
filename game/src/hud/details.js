// The details of a selected thing, in the interface's own language (game/README.md, section 4, "Details"): a short block AT the thing,
// no panel, no box, no backing patch; only the glyphs' own shadow. On selection the block shows the name, the address and the two or three
// most telling lines of the kind (`model.short`, details-kinds.js) and "More"; "More" unfolds the rest in the same block (the other lines,
// the one city line, the timetable note, the story slot, the sources folded under "Sources N"); "Less" folds it back. On a phone "More"
// opens the bottom sheet instead. The block never covers the thing: above it when there is room, else beside it on the freer side on a
// leader, below as the last choice (details-place.js); it keeps its side until that side stops working, and eases the camera when nothing
// stands clear.
//
// One reused block of DOM. Per frame (`update()`, from the frames the viewer renders anyway) it only writes transforms: the anchor and
// the thing's box come from the caller as screen points (projections, no layout), and the block's size is measured on render only.
import {buildDetails, SIGN, hasContent} from './details-kinds.js';
import {STATUS_WORDS, markGap, keepAddress, metres} from './fact-text.js';
import {newRotation} from './city-pool.js';
import {t} from '../i18n.js';

import {placeDetails, easeTarget, wholeCut, sheetClear, thingBox, edgeFade} from './details-place.js';

// anchorAt(): the selected thing's anchor on the screen {x, y} or null; boxAt(): its screen box or null; ease(point): bring the anchor to that
// screen point (one camera ease).
export function createDetails({element, nameRoot, enrich = () => ({}), onAction = () => {}, anchorAt = () => null, boxAt = () => null, ease = () => {}}) {
  const q = selector => element.querySelector(selector);
  const body = q('.det-body'), kind = q('.det-kind'), close = q('.det-close'), title = q('.det-title'), official = q('.det-official'), address = q('.det-address'),
    rows = q('.det-rows'), cityBox = q('.det-city'), stories = q('.det-stories'), note = q('.det-note'), links = q('.det-links'), why = q('.det-why'),
    sourcesBox = q('.det-sources'), sourcesList = q('.det-source-list'), sourcesToggle = q('.det-sources-toggle');
  // state: 'off' (nothing shown), 'short', 'full' (unfolded in place), 'sheet' (the phone's bottom sheet). `open` means unfolded.
  let model = null, selection = null, state = 'off', whyOf = null, token = 0, rowsOf = [];
  const phone = () => innerWidth <= 620;
  // More, after the short lines; the foot: the sources fold and Less.
  const more = document.createElement('button'), less = document.createElement('button'), foot = document.createElement('div'), leader = document.createElement('i');
  more.type = less.type = 'button'; more.className = 'det-more'; less.className = 'det-less'; more.textContent = t('More'); less.textContent = t('Less');
  more.setAttribute('aria-expanded', 'false'); foot.className = 'det-foot'; leader.className = 'det-leader'; leader.setAttribute('aria-hidden', 'true'); leader.hidden = true;
  rows.after(more);
  if (sourcesToggle) foot.append(sourcesToggle);
  foot.append(less);
  element.append(foot);
  element.after(leader);
  const rotation = newRotation();

  // Every text of the column keeps a house number with its street (keepAddress).
  const make = (tag, className, content) => { const node = document.createElement(tag); if (className) node.className = className; if (content !== undefined) node.textContent = keepAddress(content); return node; };

  // Puts a footnote mark at the end of `node`; after a digit it gets a thin space first, so "pr. 7" and its mark never read as "7⁵".
  function appendMark(node, m) {
    if (!m) return;
    const gap = markGap(node.textContent);
    if (gap) node.append(gap);
    node.append(m);
  }
  // A footnote mark after a fact: a small superscript numeral; a tap shows how the value is known.
  function mark(n, index) {
    if (!n) return null;
    const m = make('sup', 'det-mark', String(n));
    m.dataset.line = String(index);
    m.tabIndex = 0;
    m.setAttribute('role', 'button');
    m.setAttribute('aria-label', t('Source {n}', {n}));
    return m;
  }
  // The sign beside a value: derived and estimated values carry one; recorded values carry none.
  function signFor(item, index) {
    const sign = SIGN[item.status];
    if (!sign) return null;
    const button = make('button', 'det-sign', sign);
    button.type = 'button';
    button.dataset.line = String(index);
    button.setAttribute('aria-label', t('How this is known: {status}', {status: t(item.status)}));
    return button;
  }
  function value(item) {
    const span = make('span', 'det-val');
    const link = (label, action) => { const b = make('button', 'det-link', label); b.type = 'button'; b._action = action; return b; };
    if (item.items) {
      span.append(keepAddress(item.itemsPrefix ?? ''));
      item.items.forEach((entry, i) => { if (i) span.append(' · '); span.append(entry.action ? link(entry.text, entry.action) : keepAddress(entry.text)); });
      span.append(keepAddress(item.itemsMore ?? ''));
    } else if (item.action && item.action.do !== 'visit') span.append(link(item.text, item.action));
    else span.textContent = keepAddress(item.text);
    return span;
  }
  function row(item, index, className = '') {
    const r = make('div', `det-row${className ? ` ${className}` : ''}`);
    r.dataset.id = item.id; r.dataset.status = item.status;
    const cell = make('span', 'det-cell');
    cell.append(value(item));
    const sign = signFor(item, index), m = mark(item.mark, index);
    if (sign) cell.append(sign);
    appendMark(cell, m);
    r.append(make('span', 'det-lab', item.label), cell);
    return r;
  }
  function storyNode(item) {
    const node = make('div', 'det-story');
    if (item.title) node.append(make('p', 'det-story-title', item.title));
    const p = make('p', 'det-story-text', item.text);
    appendMark(p, mark(item.mark, -1));
    node.append(p);
    return node;
  }

  function flight(item, preview) {
    const button = make('button', 'det-flight');
    button.type = 'button';
    button._action = item.action;
    button.dataset.id = item.id;
    if (preview) button.dataset.short = 'true';
    const caption = make('span', 'det-destination', item.destination ? t('Fly to {destination}', {destination: item.destination}) : t('Fly there'));
    if (item.gloss) caption.append(make('span', 'det-gloss', ' (' + item.gloss + ')'));
    button.append(caption);
    if (item.range >= 10) button.append(make('span', 'det-range', metres(item.range)));
    return button;
  }
  function render() {
    kind.textContent = model.kind;
    title.textContent = keepAddress(model.title);
    if (model.titleGloss) title.append(make('span', 'det-gloss', ' (' + model.titleGloss + ')'));
    official.textContent = keepAddress(model.official); official.hidden = !model.official;
    address.replaceChildren(keepAddress(model.address));
    if (model.addressGloss) address.append(make('span', 'det-gloss', ' (' + model.addressGloss + ')'));
    if (model.address && model.addressMark) appendMark(address, mark(model.addressMark, -2));
    address.hidden = !model.address;
    const own = [...model.lines, ...model.place];
    rowsOf = [...own, ...(model.city ? [model.city] : [])];
    const short = new Set(model.short ?? []);
    const content = own.map((item, i) => {
      const r = row(item, i, i >= model.lines.length ? 'det-place' : '');
      if (short.has(item.id)) r.dataset.short = 'true';
      return r;
    });
    // Keep the text readable as a group. More can add destinations, never expose them in the preview.
    const visits = own.filter(item => item.action?.do === 'visit');
    const end = own.findLastIndex(item => short.has(item.id)) + 1;
    content.splice(end, 0, ...visits.filter(item => short.has(item.id)).map(item => flight(item, true)));
    rows.replaceChildren(...content, ...visits.filter(item => !short.has(item.id)).map(item => flight(item, false)));
    more.hidden = own.length <= short.size && !model.city && !model.stories.length && !model.sources.length;
    cityBox.replaceChildren(...(model.city ? [row(model.city, own.length, 'det-cityrow')] : []));
    cityBox.hidden = !model.city;
    stories.replaceChildren(...model.stories.map(storyNode));
    stories.hidden = !model.stories.length;
    note.textContent = keepAddress(model.note ?? ''); note.hidden = !model.note;
    const wikiFirst = model.links.length && /^Wikipedia · /.test(model.links[0].label);
    links.replaceChildren(...(model.links.length ? [make('span', 'det-lab', wikiFirst ? 'Wikipedia' : t('More')), make('span', 'det-cell')] : []));
    if (model.links.length) model.links.forEach((l, i) => {
      const a = make('a', 'det-link', wikiFirst && i === 0 ? l.label.replace(/^Wikipedia · /, '') : l.label); a.href = l.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      if (i) links.lastChild.append(' · ');
      links.lastChild.append(a);
    });
    links.hidden = !model.links.length;
    // A link to the thing's Wikipedia page stays in the short block; the other references wait under More.
    if (model.links.some(l => /^Wikipedia/.test(l.label))) links.dataset.primary = 'true'; else delete links.dataset.primary;
    sourcesList.replaceChildren(...model.sources.map(s => { const p = make('p', 'det-source'); p.append(make('sup', 'det-mark', String(s.n)), ` ${keepAddress(s.text)}`); return p; }));
    sourcesBox.hidden = !model.sources.length;
    if (sourcesToggle) { sourcesToggle.hidden = !model.sources.length; sourcesToggle.textContent = t('Sources {n}', {n: model.sources.length}); }
    showWhy();
  }
  // How a value is known, on demand: its status in words, its source, and its method (only here).
  function showWhy() {
    const item = whyOf !== null && whyOf >= 0 ? rowsOf[whyOf] : null;
    why.hidden = !item;
    if (item) why.textContent = [`${STATUS_WORDS[{observed: 'Observed', derived: 'Derived', estimated: 'Estimated'}[item.status]] ?? t('Recorded')}.`, item.source ? t('Source: {source}.', {source: item.source}) : '', item.method ? t('Method: {method}.', {method: item.method}) : '', item.why ?? ''].filter(Boolean).join(' ');
    for (const el of element.querySelectorAll('.det-sign, .det-mark[data-line]')) el.classList.toggle('on', Number(el.dataset.line) === whyOf);
  }

  // The long form scrolls inside past its height limit, with a soft fade at a cut edge. Cut after a whole row (cutWhole) and read from
  // the top, the edge is 'cut': the last row stays whole and sharp, and nothing of the next row shows under the controls.
  let cutAt = null;
  const UNITS = '.det-flight, .det-row, .det-note, .det-story-title, .det-story-text, .det-why, .det-source';
  function fade() {
    let cut = '';
    if (body.scrollHeight - body.clientHeight > 2) {
      const room = parseFloat(getComputedStyle(body).paddingTop) || 0, br = body.getBoundingClientRect(), top = br.top + room;
      const rows = [...body.querySelectorAll(UNITS)].filter(n => n.getClientRects().length).map(n => { const r = n.getBoundingClientRect(); return {top: r.top - top, bottom: r.bottom - top}; });
      cut = edgeFade(rows, br.height - 2 * room, cutAt !== null);
    }
    if (body.dataset.fade !== cut) body.dataset.fade = cut;
  }
  body.addEventListener('scroll', fade, {passive: true});

  // An unfolded block taller than the room it has cuts after a whole row (details-place.js wholeCut): never inside a row, never with the
  // start of the next row showing. Layout reads, on show, new text and resize only.
  function cutWhole() {
    body.style.maxHeight = ''; cutAt = null;
    if (state !== 'full' && state !== 'sheet') return;
    const room = parseFloat(getComputedStyle(body).paddingTop) || 0, allowed = body.clientHeight - 2 * room;
    if (body.scrollHeight - 2 * room <= allowed + 1) return;
    const top = body.getBoundingClientRect().top + room - body.scrollTop;
    const units = [...body.querySelectorAll(UNITS)]
      .filter(n => n.getClientRects().length).map(n => n.getBoundingClientRect().bottom - top);
    const keep = wholeCut(units, allowed);
    if (keep !== null) { body.style.maxHeight = `${keep + 2 * room}px`; cutAt = keep; }
  }
  // Measured on show, on new text and on resize (layout reads), never per frame: the view, the reserved edges, the block's size.
  const frame = {view: {width: 0, height: 0}, reserve: {top: 58, right: 64, bottom: 96, left: 12}, size: {w: 0, h: 0}};
  function measure() {
    const host = element.offsetParent?.getBoundingClientRect() ?? {left: 0, top: 0, right: innerWidth, bottom: innerHeight, width: innerWidth, height: innerHeight};
    frame.view = {width: host.width, height: host.height};
    const rectOf = id => { const n = document.getElementById(id); return n && !n.hidden ? n.getBoundingClientRect() : null; };
    const search = rectOf('place-search'), tools = document.querySelector('.map-tools')?.getBoundingClientRect();
    const lows = ['time-line', 'time-toggle', 'colophon'].map(rectOf).filter(r => r && r.top > host.top + host.height * .4).map(r => r.top);
    frame.reserve = {
      top: Math.max(12, (search ? Math.min(search.bottom, search.top + 56) : host.top + 56) - host.top + 4),
      right: tools && tools.width ? Math.max(12, host.right - tools.left + 8) : 64,
      bottom: Math.max(12, host.bottom - Math.min(host.bottom, ...lows) + 22),
      left: 12,
    };
    // Unfolded, the block may take the whole free band between the search and the time line: every row and the city line show whole
    // when there is room; past the band the body scrolls, cut after a whole row.
    element.style.maxHeight = state === 'full' ? `${Math.max(120, frame.view.height - frame.reserve.top - frame.reserve.bottom)}px` : '';
    cutWhole();
    frame.size = {w: element.offsetWidth, h: element.offsetHeight};
    fade();
  }
  // The phone's bottom sheet: above the time line, up to the lower 58 % of the screen.
  function sheetLayout() {
    const host = element.offsetParent?.getBoundingClientRect() ?? {top: 0, bottom: innerHeight, height: innerHeight};
    const tops = ['time-line', 'time-toggle', 'colophon'].map(id => document.getElementById(id)).filter(node => node && !node.hidden)
      .map(node => node.getBoundingClientRect().top).filter(top => top > host.top + host.height * .4);
    const room = parseFloat(getComputedStyle(body).paddingBottom) || 0;
    const limit = Math.min(host.bottom, ...tops) - Math.max(14, room + 4);
    element.style.bottom = `${Math.max(0, host.bottom - limit)}px`;
    element.style.maxHeight = `${Math.max(140, limit - host.top - host.height * .42)}px`;
    cutWhole();
    fade();
  }

  // The sheet covers the lower part of a phone's screen: the camera lifts the thing clear of it, by its screen box and not only its anchor
  // (a tower's foot lies far below the name on its roof), zooming out first when the thing is taller than the room above the sheet.
  // Each step waits for the camera to land, then looks again (at most three steps; details-place.js sheetClear).
  async function clearOfSheet(step = 0) {
    if (state !== 'sheet' || step > 2) return;
    const at = anchorAt(), host = element.offsetParent?.getBoundingClientRect();
    if (!at || !host) return;
    const plan = sheetClear({anchor: at, box: thingBox(at, boxAt()), sheetTop: element.getBoundingClientRect().top - host.top, top: frame.reserve.top});
    if (!plan) return;
    await ease(plan);
    clearOfSheet(step + 1);
  }
  // Per frame: transforms only. The placement keeps its side while it works (no jumps); a change of side moves with a short ease.
  let placed = null, placedClear = true, lastKey = '', eased = false, moveTimer = 0;
  function update() {
    if (state !== 'short' && state !== 'full') return;
    const at = anchorAt();
    const on = Boolean(at) && nameRoot?.dataset.on !== 'false';
    if (element.dataset.on !== String(on)) { element.dataset.on = String(on); leader.dataset.on = String(on); }
    if (!on) return;
    const box = boxAt();
    const p = placeDetails({anchor: at, box, size: frame.size, view: frame.view, reserve: frame.reserve, previous: placed, state});
    const key = `${p.mode}|${p.x.toFixed(1)},${p.y.toFixed(1)}`;
    if (key === lastKey) return;
    lastKey = key;
    if (placed && p.mode !== placed) {
      element.classList.add('det-moving'); leader.classList.add('det-moving');
      clearTimeout(moveTimer);
      moveTimer = setTimeout(() => { element.classList.remove('det-moving'); leader.classList.remove('det-moving'); }, 260);
    }
    if (p.mode !== placed && nameRoot) nameRoot.dataset.place = p.mode;
    placed = p.mode; placedClear = p.clear;
    element.style.transform = `translate3d(${p.x}px, ${p.y}px, 0)`;
    if (p.leader) {
      const {x1, y1, x2, y2} = p.leader;
      leader.style.transform = `translate3d(${x1}px, ${y1}px, 0) rotate(${Math.atan2(y2 - y1, x2 - x1)}rad) scaleX(${Math.hypot(x2 - x1, y2 - y1)})`;
      if (leader.hidden) leader.hidden = false;
    } else if (!leader.hidden) leader.hidden = true;
    // Nothing stands clear: the unfolded form may ease the camera once per unfolding (placeDetails nudge); a plain selection (the short
    // form) and folding back with Less never move the view (project, 2026-12-11).
    if (p.nudge && !eased) { eased = true; ease(easeTarget({anchor: at, box, size: frame.size, view: frame.view, reserve: frame.reserve})); }
  }
  window.addEventListener('resize', () => {
    if (state === 'sheet' && !phone()) setState('full');
    if (state === 'short' || state === 'full') { measure(); lastKey = ''; update(); }
    else if (state === 'sheet') sheetLayout();
  });

  // The name on the map rests while the block carries it (the ring stays on the thing, the leader joins them).
  function markName() {
    if (!nameRoot) return;
    const shown = state !== 'off';
    nameRoot.dataset.more = 'false';
    nameRoot.dataset.story = String(Boolean(model?.stories.length));
    nameRoot.dataset.details = shown ? 'open' : 'closed';
    if (!shown) delete nameRoot.dataset.place;
  }
  function announce() {
    document.dispatchEvent(new CustomEvent('details-change', {detail: state !== 'off' ? {type: model?.type, title: model?.title, lines: model?.lines.length, state} : null}));
  }

  function setState(next, restoring = false) {
    if (next !== 'off' && !model) next = 'off';
    if (next === 'sheet' && !phone()) next = 'full';
    if (next === 'full' && phone()) next = 'sheet';
    if (next === state) return state;
    const started = performance.now(), was = state;
    state = next;
    clearTimeout(setState.timer);
    element.dataset.state = state;
    more.setAttribute('aria-expanded', String(state === 'full' || state === 'sheet'));
    if (state === 'off') {
      whyOf = null;
      element.dataset.open = 'false'; element.dataset.on = 'false'; leader.hidden = true;
      setState.timer = setTimeout(() => { if (state === 'off') element.hidden = true; }, 260);
    } else {
      element.hidden = false;
      element.dataset.open = 'true';
      if (was === 'off') { render(); placed = null; eased = false; }
      if (state === 'sheet') {
        element.dataset.on = 'true';
        element.style.transform = '';
        leader.hidden = true;
        sheetLayout();
        if (!restoring) clearOfSheet();
      }
      else { element.style.bottom = ''; element.style.maxHeight = ''; if (state === 'short') { body.scrollTop = 0; } eased = restoring; measure(); lastKey = ''; update(); }
    }
    markName();
    announce();
    setState.lastMs = performance.now() - started;
    return state;
  }
  const isOpen = () => state === 'full' || state === 'sheet';

  function build(detail) {
    const env = enrich(detail);
    const next = buildDetails({...detail, address: detail.detail, ...env, rotation});
    return {model: hasContent(next) ? next : null, ready: env.ready ?? null};
  }
  // New text for the shown block: render, measure again (the size changes), place again.
  function redraw() {
    if (state === 'off') return;
    render();
    if (state === 'sheet') sheetLayout(); else { measure(); lastKey = ''; update(); }
    announce();
  }
  // A details link that selects another thing (a bus's next stop) keeps the long form open on it.
  let keepFull = false;
  function select(detail) {
    const saved = detail?.returnCard;
    const stayFull = saved ? saved.open : keepFull;
    selection = detail;
    const mine = ++token;
    whyOf = null;
    // A new selection starts folded and reads from its top, with the source lines folded again.
    body.scrollTop = 0;
    if (sourcesBox.dataset.open === 'true') { sourcesBox.dataset.open = 'false'; sourcesToggle?.setAttribute('aria-expanded', 'false'); }
    if (!detail) { model = null; setState('off'); return; }
    if (saved) {
      whyOf = saved.why;
      sourcesBox.dataset.open = String(saved.sources);
      sourcesToggle?.setAttribute('aria-expanded', String(saved.sources));
      for (const [key, topic] of saved.topics) {
        const recent = rotation[key] ??= new Map();
        recent.set(detail.id, topic);
        if (recent.size > 10) recent.delete(recent.keys().next().value);
      }
    }
    const display = () => {
      if (!model) return setState('off');
      if (state === 'off') setState(stayFull ? 'full' : 'short', Boolean(saved));
      else redraw();
      if (saved && isOpen()) { body.scrollTop = saved.scroll; fade(); }
    };
    const built = build(detail);
    model = built.model;
    if (state !== 'off') setState('off');
    display();
    // The tile's facts were not loaded yet: build again when they arrive (once; the same selection keeps its city line).
    built.ready?.then(() => {
      if (mine !== token || !selection) return;
      const again = build(selection);
      model = again.model;
      display();
    }).catch(() => {});
  }

  document.addEventListener('selection-change', event => select(event.detail));
  // A moving thing (a bus) changes under the selection: the text follows it, drawn only when it differs.
  document.addEventListener('selection-refresh', event => {
    if (!selection || !event.detail?.record) return;
    const next = build({...selection, record: event.detail.record}).model;
    if (!next || !model || JSON.stringify([next.lines, next.city]) === JSON.stringify([model.lines, model.city])) return;
    model = next;
    redraw();
  });

  // The departure board follows the simulation even while the player stays at one stop.
  document.addEventListener('city-time-change', () => {
    if (selection?.type !== 'stop' || !model || state === 'off') return;
    const next = build(selection).model;
    if (!next || JSON.stringify(next.lines) === JSON.stringify(model.lines)) return;
    model = next;
    whyOf = null;
    redraw();
  });

  // More unfolds (on a phone: the sheet), Less and the sheet's close mark fold back to the short block.
  more.addEventListener('click', event => { event.stopPropagation(); setState('full'); });
  less.addEventListener('click', event => { event.stopPropagation(); body.scrollTop = 0; setState('short'); });
  close.addEventListener('click', () => { body.scrollTop = 0; setState('short'); });
  // The source lines fold under "Sources N"; opening scrolls them into view.
  sourcesToggle?.addEventListener('click', () => {
    const next = sourcesBox.dataset.open !== 'true';
    sourcesBox.dataset.open = String(next);
    sourcesToggle.setAttribute('aria-expanded', String(next));
    if (state === 'full') { measure(); lastKey = ''; update(); }
    if (next) body.scrollTop = body.scrollHeight;
    fade();
  });
  // Enter unfolds and folds; Escape folds an unfolded block (a second Escape dismisses the selection, as before).
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && isOpen() && !event.defaultPrevented) { event.stopPropagation(); event.preventDefault(); body.scrollTop = 0; setState('short'); return; }
    if (event.key === 'Enter' && model && state !== 'off' && !event.defaultPrevented && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (event.target?.closest?.('input,select,textarea,button,a,[contenteditable=true],.det')) return;
      event.preventDefault();
      setState(isOpen() ? 'short' : 'full');
    }
  }, true);
  element.addEventListener('click', event => {
    const sign = event.target.closest('.det-sign, .det-mark[data-line]'), link = event.target.closest('button.det-link, button.det-flight');
    if (sign && Number(sign.dataset.line) >= 0) { const i = Number(sign.dataset.line); whyOf = whyOf === i ? null : i; showWhy(); if (state === 'full') { measure(); lastKey = ''; update(); } }
    else if (link?._action) { keepFull = isOpen(); onAction(link._action); keepFull = false; }
  });
  // The search takes the screen's top left: an unfolded block folds while it is open.
  const search = document.getElementById('place-search');
  if (search) new MutationObserver(() => { if (search.dataset.open === 'true' && isOpen()) setState('short'); }).observe(search, {attributes: true, attributeFilter: ['data-open']});

  return {
    open: () => (setState('full'), isOpen()), close: () => (setState(model ? 'short' : 'off'), isOpen()), off: () => setState('off'), toggle: () => setState(isOpen() ? 'short' : 'full'),
    snapshot() {
      const topics = ['discoveries', 'localClues', 'levelReferences'].filter(k => rotation[k]?.has(selection.id))
        .map(k => [k, rotation[k].get(selection.id)]);
      return {open:isOpen(), scroll:body.scrollTop, sources:sourcesBox.dataset.open === 'true', why:whyOf, topics};
    },
    update,
    get isOpen() { return isOpen(); }, get shown() { return state !== 'off'; }, get state() { return state; }, get placement() { return placed; }, get placedClear() { return placedClear; },
    get model() { return model; }, get lastOpenMs() { return setState.lastMs ?? 0; }, rotation,
  };
}
