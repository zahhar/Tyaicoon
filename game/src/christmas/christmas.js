// Christmas mode: one switch in the HUD (key C, ?christmas=1) that brings snow on the roofs and the ground, snowfall, ice on
// the ponds and fountain basins, a cold winter light, strings of lights across the streets, trees, a small market, and
// live Christmas radio from the broadcasters' own streams. Nothing here is a district measurement: the decorations are
// fictional. The streets and walls they hang between come from the loaded tiles, the squares they stand on from the
// city profile (`christmas.places`, harness/christmas.py).
import * as THREE from 'three';
import {t} from '../i18n.js';
import {createDecorations} from './decorations.js';
import {mood} from './mood.js';
import {createRadio} from './radio.js';
import {snowCover} from './snow-cover.js';
import {createSnowfall} from './snowfall.js';
import {findSpans, indexBuildings, insideAny} from './spans.js';
import {remember, wanted} from './state.js';

let current = wanted();
export const christmasOn = () => current;

const RAMP_S = 2.4;
const FRAME_MS = 33;
const LIGHT_HIGHWAYS = new Set(['pedestrian', 'living_street', 'residential', 'tertiary', 'unclassified']);
const MOTOR_HIGHWAYS = new Set(['residential', 'tertiary', 'unclassified', 'secondary', 'primary', 'trunk', 'living_street', 'service']);

function segmentDistance(px, pz, ax, az, bx, bz) {
  const dx = bx - ax, dz = bz - az, length = dx * dx + dz * dz;
  const f = length ? Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / length)) : 0;
  return Math.hypot(px - (ax + dx * f), pz - (az + dz * f));
}

export function createChristmas({scene, camera, controls, renderer, model, streaming, data, clock, render, hooks = {}}) {
  const config = data.christmas ?? {};
  const button = document.getElementById('christmas-button');
  const musicButton = document.getElementById('christmas-music');
  const note = document.getElementById('christmas-note');
  const decorations = createDecorations({scene});
  const snowfall = createSnowfall();
  scene.add(snowfall.points);
  const radio = createRadio({stations: config.stations ?? []});

  let lastSpans = [];
  let on = current, amount = on ? 1 : 0, last = performance.now(), lastFrame = 0, lastRefresh = 0, stats = null, timer = null, waiting = false;
  const size = new THREE.Vector2();

  // --- decorations from the loaded tiles ---
  const project = ring => ring.map(point => model.project(point));
  function geometry() {
    const buildings = [];
    for (const feature of model.features('buildings')) {
      const g = feature.geometry;
      const polygons = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : [];
      for (const polygon of polygons) if (polygon[0]?.length > 2) buildings.push({ring: project(polygon[0]), height: Number(feature.properties?.height_m) || 8});
    }
    const lit = [], motor = [], seen = new Set();
    for (const section of ['geography', 'context']) for (const feature of model.features(section)) {
      const p = feature.properties ?? {};
      if (feature.geometry?.type !== 'LineString' || seen.has(feature.id) || p.bridge || p.tunnel) continue;
      seen.add(feature.id);
      const points = project(feature.geometry.coordinates);
      if (p.kind === 'road' && MOTOR_HIGHWAYS.has(p.highway)) for (let i = 1; i < points.length; i++) motor.push([...points[i - 1], ...points[i]]);
      if ((p.kind === 'road' || p.kind === 'path') && LIGHT_HIGHWAYS.has(p.highway)) lit.push({points});
    }
    const trees = [];
    for (const feature of model.features('vegetation')) {
      if (feature.geometry?.type !== 'Point') continue;
      const [x, z] = model.project(feature.geometry.coordinates);
      trees.push([x, z, (Number(feature.properties?.crown_diameter_m) || 5) * 0.4]);
    }
    return {buildings, lit, motor, trees};
  }

  function rebuild() {
    timer = null;
    if (!on && amount <= 0) return;
    const {buildings, lit, motor, trees} = geometry();
    const index = indexBuildings(buildings);
    const clearAt = (x, z, r) => {
      if (insideAny(index, x, z)) return false;
      for (const edge of index.edgesNear(x, z, r + 1)) if (segmentDistance(x, z, edge.ax, edge.az, edge.bx, edge.bz) < r) return false;
      for (const [ax, az, bx, bz] of motor) if (segmentDistance(x, z, ax, az, bx, bz) < 3 + r * 0.5) return false;
      for (const [tx, tz, crown] of trees) if (Math.hypot(x - tx, z - tz) < r + crown) return false;
      return true;
    };
    const settle = (place, need) => {
      const [x0, z0] = model.project([place.lon, place.lat]);
      for (let ring = 0; ring <= 6; ring++) {
        const steps = ring ? 8 * ring : 1;
        for (let k = 0; k < steps; k++) {
          const angle = k / steps * Math.PI * 2, x = x0 + Math.cos(angle) * ring * 2.5, z = z0 + Math.sin(angle) * ring * 2.5;
          if (clearAt(x, z, need)) return {...place, x, z};
        }
      }
      return null;
    };
    const places = (config.places ?? []).map(place => settle(place,
      place.kind === 'rink' ? Math.min(place.radius_m ?? 11, place.depth_m ?? 6.5) * 0.9 : place.kind === 'market' ? 2.4 : 1.8)).filter(Boolean);
    const spans = findSpans({roads: lit, buildings});
    lastSpans = spans;
    stats = decorations.build({spans, places, elevation: model.elevation, clearAt});
    render();
  }
  const schedule = () => { if (timer === null && (on || amount > 0)) timer = setTimeout(rebuild, 350); };
  streaming.onChange(event => { if (event.type === 'added' || event.type === 'removed') schedule(); });

  // --- music and its readout ---
  // The line under the radio icons: the station's name only while its sound is on (muted or waiting for a click, it names nothing).
  function describe() {
    const {state, station, muted} = radio.status();
    const name = station?.name ?? '';
    if (!on || !radio.available) return '';
    if ((waiting && state === 'off') || state === 'blocked') return t('Tap anywhere to start the music');
    if (state === 'connecting') return muted ? '' : t('Connecting to {station} …', {station: name});
    if (state === 'playing') return muted ? '' : t('♪ {station}', {station: name});
    if (state === 'unavailable') return t('Radio not reachable. The decorations stay.');
    return '';
  }
  function paintControls() {
    if (!button) return;
    button.setAttribute('aria-pressed', String(on));
    button.title = on ? t('Switch off Christmas mode (C)') : t('Switch on Christmas mode (C)');
    const {state, muted} = radio.status();
    if (musicButton) {
      musicButton.hidden = !on || !radio.available;
      const sounding = (state === 'playing' || state === 'connecting') && !muted;
      musicButton.setAttribute('aria-pressed', String(sounding));
      musicButton.title = sounding ? t('Mute the Christmas music') : t('Play the Christmas music');
    }
    if (note) {
      const text = describe();
      note.hidden = !text;
      note.textContent = text;
    }
  }
  radio.onChange(paintControls);

  // Sound may only start in a click or key press: a mode restored on load waits for the first one.
  function awaitGesture() {
    if (!on || !radio.available || waiting) return;
    waiting = true;
    const first = event => {
      document.removeEventListener('pointerdown', first, true);
      document.removeEventListener('keydown', first, true);
      waiting = false;
      if (on && radio.status().state === 'off') radio.start();
      paintControls();
    };
    document.addEventListener('pointerdown', first, true);
    document.addEventListener('keydown', first, true);
  }

  function set(next, {fromUser = false} = {}) {
    if (next === on) return;
    on = current = next;
    remember(on);
    hooks.freeze?.(on);
    decorations.setVisible(true);
    if (on) {
      schedule();
      if (fromUser) radio.start(); else awaitGesture();
    } else {
      radio.stop();
      waiting = false;
    }
    paintControls();
    render();
  }

  button?.addEventListener('click', () => set(!on, {fromUser: true}));
  musicButton?.addEventListener('click', () => {
    const {state, muted} = radio.status();
    if (state === 'off' || state === 'blocked' || state === 'unavailable') radio.start();
    else radio.mute(!muted);
  });
  window.addEventListener('keydown', event => {
    if (event.key?.toLowerCase() !== 'c' || event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
    if (event.target?.closest?.('input,select,textarea,[contenteditable=true]')) return;
    set(!on, {fromUser: true});
  });
  window.addEventListener('pagehide', () => radio.stop());

  // --- per frame ---
  const target = new THREE.Vector3();
  function tick(now) {
    const dt = Math.min(0.2, Math.max(0, (now - last) / 1000));
    last = now;
    let changed = false;
    const goal = on ? 1 : 0;
    if (amount !== goal) {
      amount = goal > amount ? Math.min(goal, amount + dt / RAMP_S) : Math.max(goal, amount - dt / RAMP_S);
      snowCover.value = mood.amount = amount * amount * (3 - 2 * amount);
      if (now - lastRefresh > 150 || amount === goal) { lastRefresh = now; clock?.refresh?.(); }
      changed = true;
      if (amount === 0) decorations.setVisible(false);
    }
    if (amount > 0) {
      renderer.getDrawingBufferSize(size);
      target.copy(controls.target);
      snowfall.update({camera, target, pixelsHigh: size.y, time: now / 1000, night: mood.night, amount});
      const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov ?? 50) / 2) / (camera.zoom || 1);
      decorations.setScale(size.y / (2 * tan));
      decorations.setNight(mood.night);
      if (now - lastFrame >= FRAME_MS) { lastFrame = now; changed = true; }
    } else snowfall.points.visible = false;
    return changed;
  }

  decorations.setVisible(on);
  if (on) { hooks.freeze?.(true); schedule(); awaitGesture(); }
  paintControls();

  return {
    tick, set, radio,
    get on() { return on; },
    stats: () => stats,
    spans: () => lastSpans,
  };
}
