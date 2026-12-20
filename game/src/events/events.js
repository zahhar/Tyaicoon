// Events of the day on the map. The city profile's `events` key names an agenda (harness/events.py); the browser asks for today's list
// itself, from the agenda's own address or from a same-origin path that passes the request on (`events.proxy`). Every event that has coordinates inside the plot and is on at the time the timeline shows
// gets a mark on the place: a column of light from the ground to the roof of the building there, and a pulsing pin above it. A click on the
// pin opens a small card in the interface's own type with the event's title, a link to its page, the time and the organizer. Several events at one place share one pin.
import * as THREE from 'three';
import {t} from '../i18n.js';
import {activeAt, agendaUrl, buildingAt, parseAgenda, timeSpan, todayIn} from './agenda.js';

const REFRESH_MS = 10 * 60 * 1000;
const RESOLVE_MS = 700;
const COLUMN_RADIUS = 0.9, OPEN_GROUND_M = 3, PIN_LIFT_M = 4;
const STAR = 'M12 3.2l2.5 5.4 5.9.7-4.4 4 1.2 5.8L12 16.2 6.8 19.1 8 13.3 3.6 9.3l5.9-.7z';

function gradientTexture() {
  const canvas = document.createElement('canvas');
  canvas.width = 2; canvas.height = 64;
  const g = canvas.getContext('2d'), fill = g.createLinearGradient(0, 64, 0, 0);
  fill.addColorStop(0, 'rgba(255,214,130,0)');
  fill.addColorStop(0.35, 'rgba(255,214,130,0.22)');
  fill.addColorStop(1, 'rgba(255,236,190,0.55)');
  g.fillStyle = fill; g.fillRect(0, 0, 2, 64);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export function createEvents({scene, camera, canvas, hud, model, streaming, clock, data, render, fetcher = (...a) => fetch(...a), doc = document}) {
  const config = data.events;
  if (!config || !hud) return null;
  const el = (tag, className, text) => { const n = doc.createElement(tag); if (className) n.className = className; if (text !== undefined) n.textContent = text; return n; };
  const layer = el('div', 'event-layer');
  hud.append(layer);
  const column = new THREE.CylinderGeometry(COLUMN_RADIUS, COLUMN_RADIUS * 0.55, 1, 14, 1, true);
  const columnMaterial = new THREE.MeshBasicMaterial({map: gradientTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide, toneMapped: false});
  const card = el('aside', 'event-card');
  card.hidden = true;
  card.setAttribute('role', 'dialog');
  layer.append(card);

  let places = [], version = 0, lastKey = '', openKey = null, cardSize = {w: 0, h: 0}, resolveTimer = null, refreshTimer = null, stopped = false;
  const point = new THREE.Vector3();

  function mark(place) {
    const group = new THREE.Group(), body = new THREE.Mesh(column, columnMaterial);
    body.renderOrder = 6; body.frustumCulled = false;
    group.add(body);
    group.visible = false;
    scene.add(group);
    const pin = el('button', 'event-pin');
    pin.type = 'button';
    pin.dataset.on = 'false';
    pin.append(el('i', 'event-pin-ring'));
    pin.insertAdjacentHTML('beforeend', `<svg class="event-pin-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${STAR}"/></svg>`);
    pin.append(el('b', 'event-pin-count'));
    pin.addEventListener('click', event => { event.stopPropagation(); toggle(place.key); });
    layer.append(pin);
    const [x, z] = model.project([place.lon, place.lat]);
    Object.assign(place, {x, z, group, body, pin, ground: 0, roof: OPEN_GROUND_M, exact: false, active: []});
    place.pin.style.transform = 'translate3d(-100px,-100px,0)';
  }

  function dispose(place) {
    scene.remove(place.group);
    place.pin.remove();
  }

  // The ground under a place and the building around it come from the tiles that are loaded now; they are asked again while tiles arrive.
  function resolve() {
    resolveTimer = null;
    if (stopped) return;
    const buildings = [...model.features('buildings')];
    let changed = false;
    for (const place of places) {
      const ground = model.elevation(place.x, place.z) ?? 0;
      const found = place.exact ? null : buildingAt(buildings, place.lon, place.lat);
      const roof = found ? Math.max(4, Number(found.feature.properties?.height_m) || 10) : place.roof;
      if (found?.inside) place.exact = true;
      if (ground !== place.ground || roof !== place.roof) { place.ground = ground; place.roof = roof; changed = true; }
      const height = place.roof + PIN_LIFT_M;
      place.group.position.set(place.x, place.ground, place.z);
      place.body.scale.y = height;
      place.body.position.y = height / 2;
    }
    if (changed) render();
  }
  const scheduleResolve = () => { if (resolveTimer === null && !stopped) resolveTimer = setTimeout(resolve, RESOLVE_MS); };
  streaming?.onChange?.(event => { if (event.type === 'added') scheduleResolve(); });

  async function load() {
    try {
      const date = todayIn(config.timezone);
      const response = await fetcher(agendaUrl(config, date, doc.baseURI), {cache: 'no-store'});
      if (!response.ok) throw Error('HTTP ' + response.status);
      const body = await response.json();
      const bbox = data.bbox;
      const next = parseAgenda({date, events: body?.events}, {bbox, timeZone: config.timezone});
      closeCard();
      for (const place of places) dispose(place);
      places = next;
      for (const place of places) mark(place);
      version++;
      resolve();
    } catch (error) {
      console.warn('Events are not available:', error.message ?? error);
    }
    if (!stopped) refreshTimer = setTimeout(load, REFRESH_MS);
  }

  // --- the card
  function closeCard() {
    openKey = null;
    card.hidden = true;
    for (const place of places) place.pin?.setAttribute('aria-expanded', 'false');
  }
  function toggle(key) { if (openKey === key) closeCard(); else open(key); }
  function open(key) {
    const place = places.find(p => p.key === key);
    if (!place) return false;
    const events = activeAt(place, clock.seconds());
    if (!events.length) return false;
    openKey = key;
    card.replaceChildren();
    const close = el('button', 'event-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', t('Close'));
    close.addEventListener('click', closeCard);
    card.append(close, el('p', 'det-kind', events.length > 1 ? t('Events') : t('Event')));
    for (const event of events) {
      const heading = el('h2', 'det-title event-title');
      if (event.url) {
        const link = el('a', 'det-title-link', event.title);
        link.href = event.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
        heading.append(link);
      } else heading.textContent = event.title;
      const span = timeSpan(event);
      const line = [span ?? t('all day'), event.organizer].filter(Boolean).join(' · ');
      card.append(heading, el('p', 'det-address', line));
    }
    if (place.address) card.append(el('p', 'det-address event-place', place.address));
    if (config.source?.name && /^https:\/\//.test(config.source.url ?? '')) {
      const credit = el('p', 'event-source', t('Source: ') );
      const link = el('a', 'event-source-link', config.source.name);
      link.href = config.source.url; link.target = '_blank'; link.rel = 'noopener noreferrer';
      credit.append(link);
      card.append(credit);
    }
    card.hidden = false;
    cardSize = {w: card.offsetWidth, h: card.offsetHeight};
    for (const p of places) p.pin.setAttribute('aria-expanded', String(p === place));
    placeCard(place, true);
    return true;
  }

  function screenOf(place) {
    point.set(place.x, place.ground + place.roof + PIN_LIFT_M, place.z).project(camera);
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const x = (point.x + 1) / 2 * width, y = (1 - point.y) / 2 * height;
    return {x, y, on: point.z < 1 && x > -20 && x < width + 20 && y > -20 && y < height + 20, width, height};
  }
  function placeCard(place, measure) {
    const s = screenOf(place);
    if (measure) cardSize = {w: card.offsetWidth, h: card.offsetHeight};
    card.dataset.on = String(s.on);
    const left = Math.min(Math.max(s.x - cardSize.w / 2, 12), Math.max(12, s.width - cardSize.w - 12));
    const above = s.y - 28 - cardSize.h;
    const top = above > 56 ? above : Math.min(s.y + 28, s.height - cardSize.h - 12);
    card.style.transform = `translate3d(${left.toFixed(1)}px, ${Math.max(8, top).toFixed(1)}px, 0)`;
  }

  doc.addEventListener('pointerdown', event => {
    if (openKey && !card.contains(event.target) && !event.target.closest?.('.event-pin')) closeCard();
  }, true);
  doc.addEventListener('keydown', event => { if (event.key === 'Escape' && openKey) closeCard(); });

  // --- per frame
  function tick() {
    if (!places.length) return false;
    const seconds = clock.seconds();
    const key = `${version}:${Math.floor(seconds / 60)}`;
    let changed = false;
    if (key !== lastKey) {
      lastKey = key;
      for (const place of places) {
        place.active = activeAt(place, seconds);
        const on = place.active.length > 0;
        if (place.group.visible !== on) { place.group.visible = on; changed = true; }
        place.pin.dataset.on = String(on);
        const count = place.pin.querySelector('.event-pin-count');
        count.textContent = place.active.length > 1 ? String(place.active.length) : '';
        place.pin.setAttribute('aria-label', place.active.map(e => e.title).join(', '));
      }
      if (openKey && !places.find(p => p.key === openKey)?.active.length) closeCard();
      else if (openKey) open(openKey);
    }
    for (const place of places) {
      if (!place.active.length) continue;
      const s = screenOf(place);
      const shown = s.on ? 'true' : 'false';
      if (place.pin.dataset.visible !== shown) place.pin.dataset.visible = shown;
      if (s.on) place.pin.style.transform = `translate3d(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px, 0)`;
    }
    if (openKey) { const place = places.find(p => p.key === openKey); if (place) placeCard(place, false); }
    return changed;
  }

  load();
  return {
    tick, open, close: closeCard,
    get places() { return places; },
    get openKey() { return openKey; },
    dispose() { stopped = true; clearTimeout(resolveTimer); clearTimeout(refreshTimer); for (const p of places) dispose(p); layer.remove(); },
  };
}
