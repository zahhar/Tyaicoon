// Christmas mode: one switch in the HUD (key C, ?christmas=1) that brings snow on the roofs and the ground, snowfall, ice on
// the ponds and fountain basins, a cold winter light, strings of lights across the streets, trees, a small market, and
// the Christmas radio (a channel of the radio of the interface, radio/radio-hud.js). Nothing here is a district measurement: the decorations are
// fictional. The streets and walls they hang between come from the loaded tiles, the squares they stand on from the
// city profile (`christmas.places`, harness/christmas.py).
import * as THREE from 'three';
import {t} from '../i18n.js';
import {createDecorations} from './decorations.js';
import {createFolk} from './folk.js';
import {createGreeting} from './greeting.js';
import {mood} from './mood.js';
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

export function createChristmas({scene, camera, controls, renderer, model, streaming, data, clock, render, player = null, hooks = {}}) {
  const config = data.christmas ?? {};
  const button = document.getElementById('christmas-button');
  const decorations = createDecorations({scene});
  const folk = createFolk({scene});
  const greeting = createGreeting({config});
  const snowfall = createSnowfall();
  scene.add(snowfall.points);

  let lastSpans = [];
  let on = current, amount = on ? 1 : 0, last = performance.now(), lastFrame = 0, lastRefresh = 0, stats = null, timer = null;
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
    const exact = place => { const [x, z] = model.project([place.lon, place.lat]); return {...place, x, z}; };   // a tower stands where it stands
    const places = (config.places ?? []).map(place => place.kind === 'tower_lights' || place.exact ? exact(place) : settle(place,
      place.kind === 'rink' ? Math.min(place.radius_m ?? 11, place.depth_m ?? 6.5) * 0.9 : place.kind === 'market' ? 2.4 : place.kind === 'folk' ? 2.6 : 1.8)).filter(Boolean);
    const spans = findSpans({roads: lit, buildings});
    lastSpans = spans;
    stats = decorations.build({spans, places, elevation: model.elevation, clearAt});
    folk.build({rinks: stats.sheets, places: places.filter(p => p.kind === 'folk'), elevation: model.elevation});
    folk.setVisible(on);
    render();
  }
  const schedule = () => { if (timer === null && (on || amount > 0)) timer = setTimeout(rebuild, 350); };
  streaming.onChange(event => { if (event.type === 'added' || event.type === 'removed') schedule(); });

  function paintControls() {
    if (!button) return;
    button.setAttribute('aria-pressed', String(on));
    button.title = on ? t('Switch off Christmas mode (C)') : t('Switch on Christmas mode (C)');
  }

  function set(next, {fromUser = false} = {}) {
    if (next === on) return;
    on = current = next;
    remember(on);
    hooks.freeze?.(on);
    decorations.setVisible(true);
    folk.setVisible(on);
    if (on) {
      schedule();
      greeting.show();
      // the Christmas radio starts with the mode: at once from a click, else at the first click or key press
      if (player?.channels.some(c => c.christmas)) { if (fromUser) player.play('christmas'); else if (!player.silent) player.armGesture(player.preset?.id ?? 'christmas'); }
    } else {
      greeting.hide();
      if (player?.current?.christmas && player.playing) player.stop();
    }
    paintControls();
    render();
  }

  button?.addEventListener('click', () => set(!on, {fromUser: true}));
  window.addEventListener('keydown', event => {
    if (event.key?.toLowerCase() !== 'c' || event.metaKey || event.ctrlKey || event.altKey || event.repeat) return;
    if (event.target?.closest?.('input,select,textarea,[contenteditable=true]')) return;
    set(!on, {fromUser: true});
  });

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
      if (amount === 0) { decorations.setVisible(false); folk.setVisible(false); }
    }
    if (amount > 0) {
      renderer.getDrawingBufferSize(size);
      target.copy(controls.target);
      snowfall.update({camera, target, pixelsHigh: size.y, time: now / 1000, night: mood.night, amount});
      const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov ?? 50) / 2) / (camera.zoom || 1);
      decorations.setScale(size.y / (2 * tan));
      decorations.setNight(mood.night);
      if (now - lastFrame >= FRAME_MS) { lastFrame = now; changed = true; folk.update(now, model.elevation); }
    } else snowfall.points.visible = false;
    return changed;
  }

  decorations.setVisible(on);
  folk.setVisible(on);
  if (on) {
    hooks.freeze?.(true);
    schedule();
    greeting.show();
    // an address that names a station (?radio=…) or the silence (?radio=off) wins over the Christmas radio
    if (player?.channels.some(c => c.christmas) && !player.silent) player.armGesture(player.preset?.id ?? 'christmas');
  }
  paintControls();

  return {
    tick, set, greeting, folk,
    get on() { return on; },
    stats: () => stats,
    spans: () => lastSpans,
  };
}
