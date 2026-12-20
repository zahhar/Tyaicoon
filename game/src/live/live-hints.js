// Buildings that do something when they are clicked, marked quietly so nobody has to guess: the station (its departure board opens) and the
// car parks (their free places, from the operator's live answer, which is asked for only when a car park is clicked). A mark is a small round
// badge above the roof that breathes slowly; a click on the badge does what a click on the building does.
import {t} from '../i18n.js';
import {buildingAt} from '../events/agenda.js';
import {readHouse, tone} from './parking.js';

const LIFT_M = 4, DEFAULT_ROOF_M = 10, RESOLVE_MS = 800;
const TRAIN = 'M12 3c-3.6 0-6 .9-6 3v8.2c0 1.2.8 2.1 1.9 2.4L6.5 19.5h1.4l1-1.4h6.2l1 1.4h1.4l-1.4-1.9c1.1-.3 1.9-1.2 1.9-2.4V6c0-2.1-2.4-3-6-3zm-3.4 3.6h6.8v3.4H8.6V6.6zM9 15.2a1.1 1.1 0 1 1 0-2.2 1.1 1.1 0 0 1 0 2.2zm6 0a1.1 1.1 0 1 1 0-2.2 1.1 1.1 0 0 1 0 2.2z';

export function createLiveHints({camera, canvas, hud, model, streaming, data, render, stationBuildings = () => null, openStation = () => {}, stationOpen = () => false,
  fetcher = (...a) => fetch(...a), doc = document}) {
  const parking = data.parking;
  if (!hud) return null;
  const el = (tag, className, text) => { const n = doc.createElement(tag); if (className) n.className = className; if (text !== undefined) n.textContent = text; return n; };
  const layer = el('div', 'live-layer');
  hud.append(layer);
  const card = el('aside', 'event-card live-card');
  card.hidden = true;
  card.setAttribute('role', 'dialog');
  layer.append(card);
  const items = [];
  let resolveTimer = null, openItem = null, cardSize = {w: 0, h: 0}, stopped = false, request = 0;
  const probe = camera.position.clone();

  function addItem(item) {
    const pin = el('button', 'live-hint');
    pin.type = 'button';
    pin.dataset.on = 'false';
    pin.dataset.kind = item.kind;
    pin.setAttribute('aria-label', item.label);
    pin.title = item.label;
    pin.insertAdjacentHTML('beforeend', item.kind === 'station'
      ? `<svg class="live-hint-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="${TRAIN}"/></svg>` : '<span class="live-hint-letter" aria-hidden="true">P</span>');
    pin.addEventListener('click', event => { event.stopPropagation(); item.activate(); });
    layer.append(pin);
    Object.assign(item, {pin, x: 0, z: 0, ground: 0, roof: DEFAULT_ROOF_M, ready: false});
    items.push(item);
    return item;
  }
  for (const house of parking?.houses ?? []) {
    addItem({kind: 'parking', key: house.key, house, label: house.title, activate: () => openParking(houseItem(house.key))});
  }
  addItem({kind: 'station', key: 'station', label: t('Departures'), activate: () => openStation(items.find(i => i.kind === 'station'))});
  const houseItem = key => items.find(i => i.kind === 'parking' && i.key === key);

  // Where each marked building stands and how high its roof is, from the tiles that are loaded now.
  function resolve() {
    resolveTimer = null;
    if (stopped) return;
    const features = [...model.features('buildings')];
    let changed = false;
    for (const item of items) {
      let lon, lat, roof = DEFAULT_ROOF_M, found = false;
      if (item.kind === 'parking') {
        ({lon, lat} = item.house);
        const hit = buildingAt(features, lon, lat);
        if (hit) { roof = Math.max(4, Number(hit.feature.properties?.height_m) || DEFAULT_ROOF_M); item.featureId = hit.feature.id; found = true; }
      } else {
        const ids = stationBuildings();
        if (!ids) continue;
        const mine = features.filter(f => ids.has(String(f.id)));
        if (!mine.length) continue;
        let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
        for (const f of mine) {
          const g = f.geometry, ring = g?.type === 'Polygon' ? g.coordinates[0] : g?.type === 'MultiPolygon' ? g.coordinates[0]?.[0] : null;
          for (const [x, y] of ring ?? []) { west = Math.min(west, x); east = Math.max(east, x); south = Math.min(south, y); north = Math.max(north, y); }
          roof = Math.max(roof, Number(f.properties?.height_m) || 0);
        }
        if (!Number.isFinite(west)) continue;
        [lon, lat] = [(west + east) / 2, (south + north) / 2];
        found = true;
      }
      const [x, z] = model.project([lon, lat]);
      const ground = model.elevation(x, z) ?? 0;
      if (!item.ready || item.x !== x || item.z !== z || item.ground !== ground || item.roof !== roof) changed = true;
      Object.assign(item, {x, z, ground, roof, ready: item.ready || found || item.kind === 'parking'});
    }
    if (changed) render();
  }
  const scheduleResolve = () => { if (resolveTimer === null && !stopped) resolveTimer = setTimeout(resolve, RESOLVE_MS); };
  streaming?.onChange?.(event => { if (event.type === 'added') scheduleResolve(); });
  scheduleResolve();

  // --- the car park card; the live answer is asked for each time a car park is clicked, never before
  function closeCard() { openItem = null; card.hidden = true; request++; }
  async function openParking(item) {
    if (!item) return false;
    openItem = item;
    const mine = ++request;
    card.replaceChildren();
    const close = el('button', 'event-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', t('Close'));
    close.addEventListener('click', closeCard);
    const title = el('h2', 'det-title event-title'), link = el('a', 'det-title-link', item.house.title);
    link.href = parking.link; link.target = '_blank'; link.rel = 'noopener noreferrer';
    title.append(link);
    const status = el('p', 'det-address live-status', t('Loading free places …'));
    card.append(close, el('p', 'det-kind', t('Car park · live')), title, status);
    if (item.house.address) card.append(el('p', 'det-address live-address', item.house.address));
    card.hidden = false;
    cardSize = {w: card.offsetWidth, h: card.offsetHeight};
    place();
    try {
      const response = await fetcher(parking.endpoint, {cache: 'no-store'});
      if (!response.ok) throw Error('HTTP ' + response.status);
      const numbers = readHouse(await response.json(), item.key);
      if (mine !== request) return true;
      if (!numbers) throw Error('no figures for ' + item.key);
      status.textContent = t('{free} of {capacity} places free', {free: numbers.free, capacity: numbers.capacity});
      status.dataset.tone = tone(numbers);
      const bar = el('div', 'live-bar');
      bar.dataset.tone = tone(numbers);
      const fill = el('i');
      fill.style.width = `${numbers.occupiedPercent}%`;
      bar.append(fill);
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', t('{percent} % occupied', {percent: numbers.occupiedPercent}));
      status.after(bar, el('p', 'det-address live-percent', t('{percent} % occupied', {percent: numbers.occupiedPercent})));
    } catch (error) {
      if (mine !== request) return true;
      status.textContent = t('The free places cannot be read at the moment.');
      status.dataset.tone = 'unknown';
      console.warn('Car park figures are not available:', error.message ?? error);
    }
    cardSize = {w: card.offsetWidth, h: card.offsetHeight};
    place();
    return true;
  }

  function screenOf(item) {
    const v = probe.set(item.x, item.ground + item.roof + LIFT_M, item.z).project(camera);
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const x = (v.x + 1) / 2 * width, y = (1 - v.y) / 2 * height;
    return {x, y, on: v.z < 1 && x > -20 && x < width + 20 && y > -20 && y < height + 20, width, height};
  }
  function place() {
    if (!openItem) return;
    const s = screenOf(openItem);
    card.dataset.on = String(s.on);
    const left = Math.min(Math.max(s.x - cardSize.w / 2, 12), Math.max(12, s.width - cardSize.w - 12));
    const above = s.y - 22 - cardSize.h;
    card.style.transform = `translate3d(${left.toFixed(1)}px, ${Math.max(8, above > 56 ? above : Math.min(s.y + 22, s.height - cardSize.h - 12)).toFixed(1)}px, 0)`;
  }
  doc.addEventListener('pointerdown', event => { if (openItem && !card.contains(event.target) && !event.target.closest?.('.live-hint')) closeCard(); }, true);
  doc.addEventListener('keydown', event => { if (event.key === 'Escape' && openItem) closeCard(); });

  function tick() {
    const board = stationOpen();
    for (const item of items) {
      if (!item.ready) { if (item.pin.dataset.on !== 'false') item.pin.dataset.on = 'false'; continue; }
      const s = screenOf(item);
      const show = s.on && !(item.kind === 'station' && board) && openItem !== item;
      const value = String(show);
      if (item.pin.dataset.on !== value) item.pin.dataset.on = value;
      if (show) item.pin.style.transform = `translate3d(${s.x.toFixed(1)}px, ${s.y.toFixed(1)}px, 0)`;
    }
    place();
    return false;
  }

  // A click on a car park's building (the pick found `feature`): opens the card instead of selecting the building.
  function pickBuilding(feature) {
    if (!feature || !parking) return false;
    const id = String(feature.id ?? '');
    for (const item of items) {
      if (item.kind !== 'parking') continue;
      const hit = item.featureId === feature.id || (id && String(item.featureId) === id) || (feature.geometry && buildingAt([feature], item.house.lon, item.house.lat, 0.00006));
      if (hit) { openParking(item); return true; }
    }
    return false;
  }

  return {
    tick, pickBuilding, close: closeCard, open: key => openParking(houseItem(key)),
    get items() { return items; },
    get openKey() { return openItem?.key ?? null; },
    dispose() { stopped = true; clearTimeout(resolveTimer); layer.remove(); },
  };
}
