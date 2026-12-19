// Drag the bottom line to preview the sun's path. The hour opens the same
// arc with presets and keyboard controls. The reset beside the line returns
// to the city's live clock in either mode.
// The sun under the finger moves at once (a transform); the city follows through time-driver.js, which applies at
// most one lighting step per frame. The clock (city-clock.js) stays the one owner of lighting; this file only tells
// it the minute.
import {createTimeDriver} from './time-driver.js';
import {DAY_MINUTES, formatMinutes, fractionToMinute, minuteToFraction, parseMinutes, phaseName, quickMoments, skyGradient, dayProfile} from './day-model.js';
import {t, language} from '../i18n.js';

const MOMENT_WINDOW = 8;      // minutes either side of a quick moment that count as being at it
const NARROW = 621;           // widths below this use the phone arc

export function createTimeControl({clock, elements, reducedMotion = false, onUse = () => {}, onToggle = () => {}}) {
  const {panel, arc, track, edge, ticks, hit, sun, read, value, phase, moments, now: nowButton, sunText, line, mark, toggle, hour, light, keepClear = []} = elements;
  let day = clock.day();
  let profile = null, quick = null, open = false, dragging = false, minute = parseMinutes(clock.time()) ?? 0;
  let arcLeft = 0, arcWidth = 0, lineWidth = 0, shownFor = minute;
  // Live until the player chooses an hour (dragging the sun, a key, a mark); Now makes it live again.
  let chosen = !clock.live;
  const isLive = () => !chosen && clock.live;
  const choose = () => { chosen = true; };
  const stats = {steps: 0, lastMs: 0, worstMs: 0, totalMs: 0};

  // Arc geometry: x runs linearly with the minute of the day, y follows the sun's height (highest at solar noon).
  const shape = () => arcWidth < NARROW ? {margin: 22, base: 100, amp: 28} : {margin: 30, base: 100, amp: 34};
  const xAt = m => { const g = shape(); return g.margin + minuteToFraction(m) * (arcWidth - 2 * g.margin); };
  const yAt = m => { const g = shape(); return g.base - g.amp * Math.cos(2 * Math.PI * (m - (profile?.noon ?? 730)) / DAY_MINUTES); };
  const minuteAtX = clientX => {
    const g = shape();
    return fractionToMinute((clientX - arcLeft - g.margin) / Math.max(1, arcWidth - 2 * g.margin));
  };

  function prepare() {
    day = clock.day();
    profile = dayProfile(m => day.sunAt(m).elevation, {rise: day.rise, set: day.set});
    quick = quickMoments(profile);
    line.style.background = skyGradient(m => day.sunAt(m).sky);
    sunText.textContent = day.rise == null ? t('The sun does not rise') : t('Sunrise {rise} · Sunset {set}', {rise: formatMinutes(day.rise), set: formatMinutes(day.set ?? 0)});
  }

  // The closed line: the amber sun and the hour follow the minute along the line, as transforms.
  function placeLine() {
    const x = minuteToFraction(shownFor) * lineWidth;
    mark.style.transform = `translate3d(${x.toFixed(1)}px,0,0)`;
    const half = isLive() ? 106 : 82;
    const label = Math.max(half, Math.min(x, lineWidth - half));
    toggle.style.transform = `translate3d(calc(${label.toFixed(1)}px - 50%),0,0)`;
  }
  // The marks (Dawn, Noon, Dusk, Night) stand above the curve, each clear of the sun wherever the sun is under it, of the
  // line, of the other marks and of the corner icons. Each mark starts above its own minute; where that is taken it moves
  // sideways, then up a row, to the nearest free place. The curve's highest point under the mark's span (and the sun's
  // radius to either side of it) sets how far above the line the mark's foot stands.
  const SUN_RADIUS = 19, MARK_GAP = 8, APART = 8;
  function placeMoments() {
    const g = shape();
    const minuteAtLocal = x => fractionToMinute((x - g.margin) / Math.max(1, arcWidth - 2 * g.margin));
    const highest = (from, to) => {
      let top = Infinity;
      for (let x = from - SUN_RADIUS; x <= to + SUN_RADIUS + 3; x += 3) top = Math.min(top, yAt(minuteAtLocal(Math.min(Math.max(x, g.margin), arcWidth - g.margin))));
      return top;
    };
    const origin = arc.getBoundingClientRect();
    const taken = keepClear.map(node => node?.getBoundingClientRect?.()).filter(rect => rect && rect.width && rect.height)
      .map(rect => ({left: rect.left - origin.left - APART, top: rect.top - origin.top - APART, right: rect.right - origin.left + APART, bottom: rect.bottom - origin.top + APART}));
    const hits = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    const order = [...moments].sort((a, b) => quick[a.dataset.moment] - quick[b.dataset.moment]);
    ticks?.replaceChildren();
    for (const button of order) {
      const m = quick[button.dataset.moment], x0 = xAt(m);
      if (ticks) {
        const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
        dot.setAttribute('cx', x0.toFixed(1)); dot.setAttribute('cy', yAt(m).toFixed(1)); dot.setAttribute('r', '2.6');
        ticks.append(dot);
      }
    }
    // A single row beside search leaves room for four touch targets even
    // when several daylight events are only a few hours apart.
    if (arcWidth < NARROW) {
      for (const button of order) button.style.transform = '';
      return;
    }
    const sizes = order.map(button => [button.offsetWidth, button.offsetHeight]);
    order.forEach((button, i) => {
      const [w, h] = sizes[i], x0 = xAt(quick[button.dataset.moment]);
      let best = null;
      search: for (let row = 0; row < 3; row++) {
        for (let step = 0; step <= 40; step++) {
          for (const sign of step ? [-1, 1] : [1]) {
            const left = Math.min(Math.max(x0 - w / 2 + sign * step * 6, 4), arcWidth - 4 - w);
            const bottom = highest(left, left + w) - SUN_RADIUS - MARK_GAP - row * (h + 6);
            const box = {left, top: bottom - h, right: left + w, bottom};
            if (box.top < 2 || taken.some(other => hits(box, other))) continue;
            best = box;
            break search;
          }
        }
      }
      best ??= {left: Math.min(Math.max(x0 - w / 2, 4), arcWidth - 4 - w), top: highest(x0 - w / 2, x0 + w / 2) - SUN_RADIUS - MARK_GAP - h, right: 0, bottom: 0};
      taken.push({left: best.left - APART, top: best.top - APART, right: best.left + w + APART, bottom: best.top + h + APART});
      button.style.transform = `translate3d(${best.left.toFixed(1)}px,${best.top.toFixed(1)}px,0)`;
    });
  }
  // The open arc: the sun on the curve, the readout under it, the marks along it.
  function layoutArc() {
    if (!arcWidth) return;
    const steps = 48, points = [];
    for (let i = 0; i <= steps; i++) {
      const m = (i / steps) * (DAY_MINUTES - 1);
      points.push(`${i ? 'L' : 'M'}${xAt(m).toFixed(1)},${yAt(m).toFixed(1)}`);
    }
    const d = points.join('');
    track.setAttribute('d', d);
    edge?.setAttribute('d', d);
    hit.setAttribute('d', d);
    placeMoments();
    placeSun();
  }
  function placeSun() {
    if (!open || !arcWidth) return;
    const x = xAt(shownFor), y = yAt(shownFor);
    sun.style.transform = `translate3d(${x.toFixed(1)}px,${y.toFixed(1)}px,0)`;
    // The readout stays under the sun but never leaves the screen: it is as wide as its widest row (the sunrise line).
    const half = Math.min(arcWidth / 2, read.offsetWidth / 2 + 8);
    const centre = Math.min(Math.max(x, half), arcWidth - half);
    read.style.transform = `translate3d(${centre.toFixed(1)}px,${(y + 30).toFixed(1)}px,0) translateX(-50%)`;
  }
  const place = () => { placeLine(); placeSun(); };

  // The readout for a minute: hour, light, ARIA, night flag for the sun, marks pressed, the way back.
  function readout(next, {thumbToo = false} = {}) {
    minute = next;
    if (thumbToo) { shownFor = next; place(); }
    const {elevation} = day.sunAt(next);
    const word = phaseName(elevation, profile, next);
    const text = formatMinutes(next);
    const live = isLive();
    value.textContent = text;
    phase.textContent = live ? t('Now · {phase}', {phase: word}) : word;
    if (live) {
      const word = document.createElement('i');
      word.className = 'live';
      word.textContent = t('Now');
      hour.replaceChildren(word, ` · ${text}`);
    } else hour.textContent = text;
    light.textContent = word;
    sun.dataset.night = elevation > -1 ? '0' : '1';
    document.body.dataset.night = elevation <= -2.5 ? '1' : '0';
    sun.setAttribute('aria-valuenow', String(next));
    const spoken = language() === 'en' ? word.toLowerCase() : word;
    sun.setAttribute('aria-valuetext', live ? t('now, {time}, {phase}', {time: text, phase: spoken}) : t('{time}, {phase}', {time: text, phase: spoken}));
    nowButton.setAttribute('aria-disabled', String(live));
    for (const button of moments) button.setAttribute('aria-pressed', String(Math.abs(quick[button.dataset.moment] - next) <= MOMENT_WINDOW));
  }

  const driver = createTimeDriver({
    apply: m => {
      const started = performance.now();
      clock.seek(formatMinutes(m));
      const cost = performance.now() - started;
      stats.steps++; stats.lastMs = cost; stats.totalMs += cost; stats.worstMs = Math.max(stats.worstMs, cost);
    },
    show: m => readout(m),
  });

  function measure() {
    const rect = arc.getBoundingClientRect();
    arcLeft = rect.left;
    arcWidth = rect.width;
    lineWidth = line.getBoundingClientRect().width;
  }

  // --- open and close
  function setOpen(next, preview = false) {
    if (next) {
      arc.toggleAttribute('data-preview', preview);
      arc.inert = preview;
    }
    if (open === next) return;
    open = next;
    arc.hidden = !next;
    panel.dataset.open = String(next);
    toggle.setAttribute('aria-expanded', String(next));
    if (next) { measure(); layoutArc(); }
    onToggle(next);
  }

  // The bottom strip is drag-only. A stationary press must never leave live time.
  // Capture the pointer immediately, then wait for a deliberate horizontal movement.
  let press = null;
  line.addEventListener('pointerdown', event => {
    if (press || dragging || event.isPrimary === false || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    const rect = line.getBoundingClientRect();
    if (!rect.width) return;
    const x = event.clientX - rect.left;
    const thumb = minuteToFraction(shownFor) * rect.width;
    const finger = event.pointerType !== 'mouse';
    press = {id: event.pointerId, x: event.clientX, y: event.clientY,
      threshold: finger ? 9 : 5, width: rect.width, left: rect.left,
      offset: Math.abs(x - thumb) <= (finger ? 24 : 14) ? x - thumb : 0, active: false};
    line.setPointerCapture(event.pointerId);
  });
  line.addEventListener('pointermove', event => {
    if (!press || event.pointerId !== press.id) return;
    if (!press.active) {
      const dx = Math.abs(event.clientX - press.x), dy = Math.abs(event.clientY - press.y);
      if (dy >= press.threshold && dy >= dx) { finishLine(event); return; }
      if (dx < press.threshold) return;
      press.active = dragging = true;
      line.dataset.dragging = '1';
      setOpen(true, true);
      choose();
      onUse();
    }
    const m = fractionToMinute((event.clientX - press.left - press.offset) / press.width);
    shownFor = m;
    place();
    driver.setTarget(m, {direct: true});
  });
  function finishLine(event) {
    if (!press || event.pointerId !== press.id) return;
    if (press.active) {
      dragging = false;
      delete line.dataset.dragging;
      driver.jump(shownFor);
      setOpen(false);
    }
    press = null;
    if (line.hasPointerCapture(event.pointerId)) line.releasePointerCapture(event.pointerId);
  }
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) line.addEventListener(type, finishLine);

  window.addEventListener('blur', () => {
    if (press) finishLine({pointerId: press.id});
  });

  // --- dragging the sun along the arc
  function move(clientX) {
    const target = minuteAtX(clientX);
    shownFor = target;
    place();
    driver.setTarget(target);
  }
  for (const target of [sun, hit]) {
    target.addEventListener('pointerdown', event => {
      if (press || dragging || event.isPrimary === false || event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      target.setPointerCapture(event.pointerId);
      measure();
      dragging = true;
      sun.dataset.dragging = '1';
      choose();
      onUse();
      move(event.clientX);
      sun.focus({preventScroll: true});
    });
    target.addEventListener('pointermove', event => { if (dragging && !press) move(event.clientX); });
    const release = event => {
      if (!dragging || press) return;
      dragging = false;
      sun.dataset.dragging = '0';
      if (target.hasPointerCapture(event.pointerId)) target.releasePointerCapture(event.pointerId);
    };
    target.addEventListener('pointerup', release);
    target.addEventListener('pointercancel', release);
  }

  sun.addEventListener('keydown', event => {
    const big = event.shiftKey || event.key === 'PageUp' || event.key === 'PageDown';
    const step = big ? 60 : 5;
    // From where the sun is going, so quick key presses add up before the city catches up.
    const from = driver.busy ? driver.target : minute;
    let target = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp' || event.key === 'PageUp') target = from + step;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown' || event.key === 'PageDown') target = from - step;
    else if (event.key === 'Home') target = quick.dawn;
    else if (event.key === 'End') target = quick.dusk;
    if (target == null) return;
    event.preventDefault();
    event.stopPropagation();  // arrows and Home belong to the camera everywhere else
    choose();
    onUse();
    target = Math.min(DAY_MINUTES - 1, Math.max(0, target));
    shownFor = target;
    place();
    driver.setTarget(target);
  });

  function go(target) {
    choose();
    onUse();
    shownFor = target;
    place();
    if (reducedMotion) driver.jump(target); else driver.glideTo(target);
  }
  for (const button of moments) button.addEventListener('click', () => go(quick[button.dataset.moment]));
  nowButton.addEventListener('click', () => {
    if (dragging || nowButton.getAttribute('aria-disabled') === 'true') return;
    onUse();
    chosen = false;
    driver.halt(parseMinutes(clock.time()) ?? minute);
    clock.goLive();   // the clock runs on the city's time again, and tells us the minute
    if (day.date !== clock.day().date) { prepare(); layoutArc(); }
    readout(parseMinutes(clock.time()) ?? minute, {thumbToo: true});
  });

  toggle.addEventListener('click', () => setOpen(!open));
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && open && !event.defaultPrevented) setOpen(false);
  });
  document.addEventListener('pointerdown', event => {
    if (open && !event.target.closest?.('.time-arc, .time-label, .time-line')) setOpen(false);
  });

  // The clock moves on by itself (it runs unless the time was set): follow it while the player is not at the sun.
  document.addEventListener('city-time-change', () => {
    if (dragging || driver.busy) return;
    const now = parseMinutes(clock.time());
    if (now == null) return;
    if (Math.abs(now - minute) > 600) { prepare(); layoutArc(); }
    driver.sync(now);
    readout(now, {thumbToo: true});
  });

  const sizes = new ResizeObserver(() => {
    lineWidth = line.getBoundingClientRect().width;
    if (open) { measure(); layoutArc(); }
    placeLine();
  });
  prepare();
  line.title = t('Drag to change the time');
  toggle.title = t('Open time presets');
  panel.hidden = false;
  arc.hidden = true;
  lineWidth = line.getBoundingClientRect().width;
  readout(minute, {thumbToo: true});
  sizes.observe(line);
  sizes.observe(panel);

  return {
    driver, stats: () => ({...stats, averageMs: stats.steps ? stats.totalMs / stats.steps : 0, driver: driver.stats()}),
    resetStats: () => Object.assign(stats, {steps: 0, lastMs: 0, worstMs: 0, totalMs: 0}),
    minute: () => minute,
    open: () => setOpen(true),
    close: () => setOpen(false),
    get isOpen() { return open; },
    live: isLive,
    timeZone: () => day.timeZone,
  };
}
