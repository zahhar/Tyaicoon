// The game view's interface for looking around (game/README.md, section 4): places, time of day, a link to
// the present view, and names on the map. main.js builds it once the viewer exists and calls `frame()` from the
// frames it renders anyway; the interface itself never asks for one. No game controls here: money, goals, speed
// and building belong to the game that comes later.
import './hud.css';
import {buildPlaces} from './places.js';
import {addressLoader} from './address-search.js';
import {createPlaceSearch} from './place-search.js';
import {createTimeControl} from './time-control.js';
import {installGraphics} from './graphics.js';
import {createLabelLayer, streetAnchors} from './labels.js';
import {photoOf, shareUrl, shareView} from './share.js';
import {citySettings} from '../city-settings.js';
import {anchorFor, footprintsOf} from './landmark-anchor.js';

const SHARE_DEBOUNCE_MS = 450;
const SHARE_MAX_WAIT_MS = 2000;

export function createHud({data, params, element, controls, camera, canvas, model, streaming, clock, goTo, sceneUrl,
  graphics, motion, requestRender = () => {}, reducedMotion = false}) {
  let namesOn = false;
  const places = buildPlaces(data);
  const byId = new Map(places.map(place => [place.id, place]));

  const scene = new URL(sceneUrl,location.href);
  const profiles = import.meta.glob('../../../configs/*-credits.json',{import:'default',eager:true});
  const profile = Object.values(profiles).find(p=>p.scene===scene.pathname) ?? data.presentation?.credits;
  const credits = element('credits-open');
  if (!profile) credits.textContent = 'Map credits';
  credits.addEventListener('click',async ()=>{
    if (credits.disabled) return;
    credits.disabled = true;
    try {
      const {openCredits} = await import('./credits.js');
      credits.disabled = false;
      credits.focus({preventScroll:true});
      openCredits({profile,data,scene,reducedMotion});
    } catch (error) {
      console.error(error);
      say('Could not open credits. Please try again.');
    } finally { credits.disabled = false; }
  });
  const addresses = addressLoader(sceneUrl, data.origin,
    import.meta.glob('../addresses/*.json',{query:'?url',import:'default',eager:true}));

  // --- Places, and the time arc: only one of them is open at a time.
  let time = null;
  if (graphics) installGraphics(element('hud'), graphics, motion, currentUrl);
  const search = createPlaceSearch({
    addresses, root: element('place-search'), form: element('place-form'), input: element('place-input'), openButton: element('place-open'),
    panel: element('place-panel'), list: element('place-list'), clear: element('place-clear'), places, onChoose: place => { time?.close(); goTo(place); },
    onLayout: () => queueMicrotask(refreshReserved), onOpen: () => time?.close(),
  });

  // --- Time of day: a line along the bottom edge; the arc on demand.
  if (clock) {
    const panel = element('time-panel');
    time = createTimeControl({
      clock, reducedMotion,
      onToggle: open => { if (open) search.close(); queueMicrotask(refreshReserved); },
      elements: {
        panel, arc: element('time-arc'), track: element('arc-track'), edge: element('arc-edge'), ticks: element('arc-ticks'), hit: element('arc-hit'), sun: element('time-slider'), read: element('arc-read'),
        value: element('time-value'), phase: element('time-phase'), moments: [...panel.querySelectorAll('[data-moment]')], now: element('time-now'),
        sunText: element('time-sun'), line: element('time-line'), mark: element('time-mark'),
        toggle: element('time-toggle'), hour: element('time-hour'), light: element('time-light'),
        keepClear: [element('place-open'), element('share-button'), element('names-button'), element('graphics-button')].filter(Boolean),
      },
    });
    // The arc leaves with the next camera move, whoever makes it.
    controls.addEventListener('input', () => time.close());
  }

  // --- Share: the address bar always holds the present view and hour; the button copies it.
  const toast = element('hud-toast');
  let toastTimer = 0;
  function say(message, detail) {
    toast.replaceChildren(message);
    if (detail) {
      const small = document.createElement('small');
      small.textContent = detail;
      toast.append(small);
    }
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 2600);
  }
  function currentCamera() {
    const pose = controls.pose();
    const [lon, lat] = model.unproject(pose.target.x, pose.target.z);
    return {lon, lat, distance: pose.distance, azimuth: pose.azimuth, polar: pose.polar};
  }
  // A camera on a tripod (camera-rig.js hold) travels as `photo`; null in the ordinary map view.
  const currentPhoto = () => photoOf(controls.held?.(), model);
  // The hour travels only when it is a chosen hour; a link made while the city is live opens live.
  function currentUrl() {
    const url = shareUrl(location.href, {camera: currentCamera(), photo: currentPhoto(), time: !clock ? undefined : time?.live() ? null : clock.time(), names: namesOn});
    citySettings.refreshShare?.(url, document.body.dataset.night === '1');
    return url;
  }
  let urlTimer = 0, urlFirst = 0;
  function writeUrl(url = currentUrl()) {
    clearTimeout(urlTimer);
    urlTimer = 0;
    urlFirst = 0;
    if (document.body.classList.contains('in-journey') || document.getElementById('flight-transfer')) return;
    try { history.replaceState(history.state, '', url); } catch { /* a sandboxed frame may refuse */ }
  }
  function scheduleUrl() {
    if (document.body.classList.contains('in-journey') || document.getElementById('flight-transfer')) return;
    const now = performance.now();
    if (!urlFirst) urlFirst = now;
    clearTimeout(urlTimer);
    urlTimer = setTimeout(writeUrl, Math.min(SHARE_DEBOUNCE_MS, Math.max(0, SHARE_MAX_WAIT_MS - (now - urlFirst))));
  }
  controls.addEventListener('change', scheduleUrl);
  document.addEventListener('city-time-change', scheduleUrl);
  window.addEventListener('pagehide', () => writeUrl());
  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const field = document.createElement('textarea');
      field.value = text;
      field.setAttribute('readonly', '');
      field.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.append(field);
      field.select();
      let done = false;
      try { done = document.execCommand('copy'); } catch { /* no clipboard at all */ }
      field.remove();
      return done;
    }
  }
  const share = element('share-button');
  const touchFirst = () => matchMedia('(pointer: coarse)').matches && !matchMedia('(hover: hover)').matches;
  share.title = touchFirst() && navigator.share ? 'Share this view' : 'Copy a link to this view';
  share.setAttribute('aria-label', share.title);
  share.addEventListener('click', async () => {
    const url = currentUrl();
    citySettings.prepareShare?.(url, document.body.dataset.night === '1');
    writeUrl(url);
    const result = await shareView({device: navigator, touch: touchFirst(), title: document.title, url: url.href, copy});
    if (result === 'copied') say('Link copied', 'Paste it anywhere to share this view.');
    if (result === 'manual') say('Copy the link from the address bar');
  });

  // --- Names on the map. A fixed pool; the cost follows the labels near the camera. Off by default: the map names only what
  // is clicked (main.js) and the district names of the far view. One bare icon turns the street and landmark names on;
  // the choice is kept for the visit and travels in the share link as `names=1`.
  const NAMES_KEY = 'hud-names';
  const rememberedNames = (() => { try { return sessionStorage.getItem(NAMES_KEY) === '1'; } catch { return false; } })();
  namesOn = params.has('names') ? params.get('names') === '1' : rememberedNames;
  const labelsOn = namesOn && params.get('labels') !== '0';
  const style = getComputedStyle(document.documentElement);
  const sans = style.getPropertyValue('--ui-font-sans').trim() || 'sans-serif';
  const display = style.getPropertyValue('--ui-font-display').trim() || 'serif';
  const layer = createLabelLayer({
    root: element('map-labels'), camera, canvas, heightAt: (x, z) => model.elevation(x, z),
    font: `650 11px ${sans}`, fontLandmark: `600 13.5px ${display}`,
  });
  const featured = new Set(places.filter(place => place.featured).map(place => place.id));
  const landmarkLabels = [];
  for (const landmark of data.landmarks ?? []) {
    if (!landmark.name || !Number.isFinite(landmark.lon)) continue;
    const [x, z] = model.project([landmark.lon, landmark.lat]);
    landmarkLabels.push({id: `landmark:${landmark.id}`, text: landmark.name, x, z, y: 0, featured: featured.has(landmark.id),
      lift: Math.min(70, (landmark.camera?.target_height_m ?? 10) * 1.2 + 6)});
  }
  layer.setLandmarks(landmarkLabels);
  const tileStreets = record => streetAnchors(record.render?.geography ?? [], point => model.project(point), (x, z) => model.elevation(x, z), `${record.key}:`);
  const addTile = record => { if (record.render?.geography?.length) layer.setStreets(record.key, tileStreets(record)); };
  // Each landmark's name goes on its own building once that building's tile is built (landmark-anchor.js).
  const searchPoints = new Map((data.landmarks ?? []).map(l => [`landmark:${l.id}`, model.project(l.camera?.look_at ?? [l.lon, l.lat])]));
  function anchorLandmarks(record) {
    const features = record.render?.buildings;
    if (!features?.length) return;
    const footprints = footprintsOf(features, point => model.project(point));
    for (const [id, point] of searchPoints) {
      const item = layer.landmark(id);
      if (!item || item.source === 'building' && item.anchorDistance === 0) continue;
      const found = anchorFor(point, footprints, record.render.architecture);
      if (!found || (item.source === 'building' && found.distance >= item.anchorDistance)) continue;
      layer.anchorLandmark(id, {x: found.x, z: found.z, y: model.elevation(found.x, found.z) + found.top + 2, distance: found.distance, footprint: found.footprint.ring});
    }
  }
  // The anchors of streets and landmarks are made only for names that are on: with the names off (the default) a tile
  // arriving costs the interface nothing.
  let anchored = false;
  function anchorAll() {
    if (anchored) return;
    anchored = true;
    for (const record of streaming.manager.records.values()) if (record.state === 'built') { addTile(record); anchorLandmarks(record); }
    layer.heightsChanged();
  }
  streaming.onChange(event => {
    if (event.type === 'added' && anchored) { addTile(event.record); anchorLandmarks(event.record); layer.heightsChanged(); }
    else if (event.type === 'removed' && anchored) layer.removeStreets(event.record.key);
  });
  if (labelsOn) anchorAll();
  layer.setEnabled(labelsOn);
  const namesButton = element('names-button');
  function setNames(on, {remember = true} = {}) {
    namesOn = on;
    namesButton.setAttribute('aria-pressed', String(on));
    namesButton.title = on ? 'Hide street and landmark names (N)' : 'Show street and landmark names (N)';
    if (on) anchorAll();
    layer.setEnabled(on && params.get('labels') !== '0');
    if (remember) { try { sessionStorage.setItem(NAMES_KEY, on ? '1' : '0'); } catch { /* storage may be off */ } }
    scheduleUrl();
    refreshReserved();
    requestRender();   // the names are placed from the frames the viewer renders
  }
  namesButton.addEventListener('click', () => setNames(!namesOn));
  window.addEventListener('keydown', event => {
    if (event.key?.toLowerCase() !== 'n' || event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
    if (event.target?.closest?.('input,select,textarea,[contenteditable=true]')) return;
    setNames(!namesOn);
  });
  document.fonts?.addEventListener?.('loadingdone', () => layer.invalidate());

  // Rectangles of the interface the labels keep clear of: measured when the layout changes, never per frame.
  function refreshReserved() {
    const origin = canvas.getBoundingClientRect();
    const rects = ['place-search', 'share-button', 'names-button', 'graphics-button', 'time-now', 'time-toggle', 'time-line', 'colophon', 'ride-button', 'control-goals', 'time-arc', 'details']
      .map(id => element(id)).filter(node => node && !node.hidden && node.dataset.open !== 'false')
      .map(node => node.getBoundingClientRect())
      .concat([...document.querySelectorAll('.map-tools')].map(node => node.getBoundingClientRect()))
      .filter(rect => rect.width && rect.height)
      .map(rect => ({left: rect.left - origin.left - 4, top: rect.top - origin.top - 4, right: rect.right - origin.left + 4, bottom: rect.bottom - origin.top + 4}));
    layer.reserve(rects);
  }
  const layoutObserver = new ResizeObserver(refreshReserved);
  layoutObserver.observe(canvas);
  layoutObserver.observe(element('ride-button'));
  document.addEventListener('details-change', () => queueMicrotask(refreshReserved));
  new MutationObserver(refreshReserved).observe(element('control-goals'), {childList: true, attributes: true, attributeFilter: ['hidden']});
  refreshReserved();

  namesButton.setAttribute('aria-pressed', String(namesOn));
  namesButton.title = namesOn ? 'Hide street and landmark names (N)' : 'Show street and landmark names (N)';
  element('hud').classList.add('ready');

  return {
    places,
    search,
    labels: layer,
    names: () => namesOn,
    setNames,
    time,
    // Once per rendered frame, from the viewer's own frame (no frame of its own).
    frame(distance) { layer.frame(distance, controls.target); },
    refresh: refreshReserved,
    writeUrl,
    say,
    placeById: id => byId.get(id),
  };
}
