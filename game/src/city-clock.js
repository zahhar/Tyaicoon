import {weather} from './weather.js';
import * as THREE from 'three';
import {setBuildingTime} from './building-light.js';
import {skyLook, skyState, sunDirection} from './sun.js';
import {buildingTime, civilInstant, civilParts, clockStorageKey, lightAt, startInstant} from './start-time.js';

export {civilInstant, civilParts};

import {radiationAt, solarEvents} from './daylight.js';

const profiles = import.meta.env ? Object.values(import.meta.glob('../../configs/*-daylight.json', {eager:true, import:'default'})) : [];
const rad = Math.PI / 180;
const dayMs = 86400000;
const smooth = (lo, hi, x) => THREE.MathUtils.smoothstep(x, lo, hi);

// NOAA fractional-year approximation. The UTC instant includes the civil time zone and DST.
export function solarPosition(instant, latitude, longitude) {
  const d = new Date(instant),
    year = d.getUTCFullYear();
  const hour = d.getUTCHours() + d.getUTCMinutes() / 60 + d.getUTCSeconds() / 3600;
  const days = (Date.UTC(year + 1, 0, 1) - Date.UTC(year, 0, 1)) / dayMs;
  const gamma = ((2 * Math.PI) / days) * ((instant - Date.UTC(year, 0, 1)) / dayMs - 0.5);
  const c = Math.cos,
    s = Math.sin;
  const eq =
    229.18 *
    (0.000075 +
      0.001868 * c(gamma) -
      0.032077 * s(gamma) -
      0.014615 * c(2 * gamma) -
      0.040849 * s(2 * gamma));
  const dec =
    0.006918 -
    0.399912 * c(gamma) +
    0.070257 * s(gamma) -
    0.006758 * c(2 * gamma) +
    0.000907 * s(2 * gamma) -
    0.002697 * c(3 * gamma) +
    0.00148 * s(3 * gamma);
  const angle = (hour * 15 + longitude + eq / 4 - 180) * rad,
    lat = latitude * rad;
  const east = -c(dec) * s(angle),
    north = c(lat) * s(dec) - s(lat) * c(dec) * c(angle);
  const up = s(lat) * s(dec) + c(lat) * c(dec) * c(angle);
  return {east, north, up, altitude: Math.asin(up) / rad};
}

// The clock of a scene: its site, the bundled daylight profile covering it and the clock spec ({timeZone, date}).
function clockSite(data, list = profiles) {
  const [w,s,e,n] = data.bbox;
  const latitude = (s+n)/2, longitude = (w+e)/2;
  const bundled = list.find(({bbox}) => longitude >= bbox[0] && latitude >= bbox[1]
    && longitude <= bbox[2] && latitude <= bbox[3]);
  const profile = data.clock?.daylight ?? bundled;
  return {latitude, longitude, bundled, profile, spec: data.clock ?? profile};
}

// The light of the clock's first paint, before the clock exists (main.js startEarly draws the base layer with it):
// the same starting instant and the same light startClock will paint. Null without a clock.
export function startLight(data, {search = globalThis.location?.search ?? '', storage = globalThis.sessionStorage, now = Date.now(), list = profiles} = {}) {
  const {latitude, longitude, bundled, profile, spec} = clockSite(data, list);
  weather.sunward = latitude < 0 ? -1 : 1;   // which side of a roof keeps its snow
  if (!spec) return null;
  let saved = null;
  try { saved = JSON.parse(storage?.getItem(clockStorageKey(spec.timeZone, spec.date))); } catch {}
  const start = startInstant({spec, search, saved, openAt: data.openAt, transit: Boolean(data.liveTransit), now});
  const radiation = radiationAt(bundled?.rows, start.instant) ?? radiationAt(profile?.rows, start.instant);
  return {...lightAt(start.instant, latitude, longitude, radiation), instant: start.instant, source: start.source,
    date: civilParts(start.instant, start.formatter).date, time: buildingTime(start.instant, start.formatter)};
}

// `cascades` is the sun from cascades.js (setSun / setLight); `sky` the hemisphere light.
export function startClock(data, scene, renderer, cascades, sky, lighting, model, render, advertising, airfield, onDate) {
  const {latitude, longitude, bundled, profile, spec} = clockSite(data);
  if (!spec) return null;
  const get = (id) => document.getElementById(id);
  const storage = clockStorageKey(spec.timeZone, spec.date);
  let saved;
  try {
    saved = JSON.parse(sessionStorage.getItem(storage));
  } catch {}
  const params = new URLSearchParams(location.search);
  // The starting instant (start-time.js; the early base frame computed the same one before the first frame):
  // ?time= or the fixed instants of screenshots and benchmarks, the saved session, else the city's own time now with
  // the clock live; the scene's opening hour only for a clock without a time zone (ux-explore b23760f).
  const start = startInstant({spec, search: location.search, saved, openAt: data.openAt, transit: Boolean(data.liveTransit)});
  const {formatter, fixedRun, scenario, forced} = start;
  let instant = start.instant, speed = start.speed;
  let previous = null,
    lastPaint = -Infinity,
    lastStopNight,
    label = '';
  const select = get('clock-speed'),
    input = get('city-time'),
    preset = get('stop-light');
  get('clock-panel').hidden = false;
  select.value = String(speed);
  let midnight, shownDate, eventsLabel, serviceOrigin, localOffset;
  let live = start.live && !saved;
  const illuminate=scene?makeLighting():null;
  function makeLighting(){
    // Sun site: the city origin written by the harness (configs/<city>.json), else the bbox centre.

    const water = scene.children.filter((mesh) => mesh.userData.waterColor);
    // ?night=2: a weak cool moon without shadows (no extra shadow pass), present only in that look.
    const moon = skyLook() === 2 && params.get('moon') !== '0' ? new THREE.DirectionalLight(0xffffff, 0) : null;
    if (moon) {
      moon.name = 'Moon';
      scene.add(moon, moon.target);
    }
    return function(instant,local,radiation){
      const light = lightAt(instant, latitude, longitude, radiation);
      const {sun, state} = light, power = light.night;
      scene.background.setHex(light.background);
      scene.fog?.color.copy(scene.background);
      sky.color.setHex(light.hemisphere.sky);
      sky.groundColor.setHex(light.hemisphere.ground);
      sky.intensity = light.hemisphere.intensity;
      if (moon) {
        moon.color.setHex(state.moon);
        moon.intensity = state.moonIntensity;
        moon.position.set(state.moonVector.x, state.moonVector.y, state.moonVector.z).multiplyScalar(1000);
      }
      renderer.toneMappingExposure = state.exposure;
      for (const mesh of water)
        mesh.material.color.copy(mesh.userData.waterColor).multiplyScalar((state.waterFloor ?? 0.12) + (1 - (state.waterFloor ?? 0.12)) * state.day);
      // Lighting follows every paint; cascades.js steps the shadow maps by 0.25° and turns the sun off
      // below the horizon.
      cascades.setLight(light.sunLight);
      cascades.setSun(sun.vector);

      const hour = Number(local.time.slice(0, 2)) + Number(local.time.slice(3)) / 60;
      setBuildingTime(new Date(local.date + 'T12:00:00Z').getUTCDay(), hour, power);
      const dim = 1 - 0.18 * smooth(0, 1, hour) * (1 - smooth(4, 5, hour));
      lighting.setIntensity(get('street-lights-on').checked ? power * dim : 0);
      advertising?.setNight(power);
      airfield?.setNight(power);
      const stopNight = power > 0.5;
      if (lastStopNight !== stopNight) {
        lastStopNight = stopNight;
        model.streetSpace.userData.setNight(lastStopNight);
        preset.value = lastStopNight ? 'night' : 'day';
      }
    };
  }
  function paint(){
    const local=civilParts(instant,formatter);
    // Wall-clock schedule minutes, including after a daylight-saving transition.
    localOffset=(Number(local.time.slice(0,2))*60+Number(local.time.slice(3)))*60-Math.floor(instant/60000)*60;
    if (shownDate !== local.date) {
      shownDate = local.date;
      onDate?.(shownDate);
      midnight = civilInstant(local.date, '00:00', formatter);
      const table = data.liveTransit;
      serviceOrigin = table?.date === local.date && table.serviceTimeZone === spec.timeZone &&
        Number.isFinite(table.serviceDayStart) ? table.serviceDayStart * 1000 : midnight;
      const tomorrow = new Date(Date.parse(local.date + 'T12:00Z') + dayMs).toISOString().slice(0,10);
      const events = solarEvents(midnight, civilInstant(tomorrow,'00:00',formatter), latitude, longitude);
      const display = t => t === undefined ? '—' : civilParts(t, formatter).time;
      eventsLabel = 'Sunrise ' + display(events.rise) + ' · Sunset ' + display(events.set);
    }
    const radiation = radiationAt(bundled?.rows, instant) ?? radiationAt(profile?.rows, instant);
    get('city-daylight').textContent = eventsLabel + ' · ' + (radiation
      ? Math.round(radiation[0]) + ' W/m² · Satellite estimate (Open-Meteo)'
      : 'Estimated from sun elevation');
    illuminate?.(instant,local,radiation);
    if (label !== local.time) {
      input.value = local.time;
      label = local.time;
    }
    get('clock-date').textContent = local.date + ' · ' + spec.timeZone;
    document.dispatchEvent(new Event('city-time-change'));
    lastPaint = instant;
    render();
  }
  function saveForNavigation() {
    if (fixedRun) return;
    if (live) sessionStorage.removeItem(storage);
    else sessionStorage.setItem(storage, JSON.stringify({instant, speed, savedAt: Date.now()}));
  }
  function save() {
    if (!forced || scenario) saveForNavigation();
  }
  function seek(time) {
    instant = civilInstant(civilParts(instant, formatter).date, time, formatter);
    live = false;
    speed = 0;
    select.value = '0';
    previous = null;
    paint();
    save();
  }
  input.onchange = () => {
    if (input.value) seek(input.value);
  };
  select.onchange = () => {
    speed = Number(select.value);
    live = speed === 1 && !scenario;
    if (live) instant = Date.now();
    paint();
    previous = null;
    save();
  };
  get('street-lights-on').onchange = paint;
  window.addEventListener('pagehide', save);
  paint();
  // "Now": back to the city's live time, the clock running at real speed (seek pauses it at a chosen hour).
  function goLive() {
    instant = Date.now();
    live = true;
    speed = 1;
    select.value = '1';
    previous = null;
    paint();
    save();
  }
  return {
    seek,
    goLive,
    get live() { return live; },
    // For the time control (hud/time-of-day.js): the local time, and the sun of the shown day by local minute.
    time: () => civilParts(instant, formatter).time,
    // The local date shown (YYYY-MM-DD), e.g. the service day of live transit updates (transit-live.js).
    date: () => civilParts(instant, formatter).date,
    day() {
      const date = civilParts(instant, formatter).date;
      const next = new Date(Date.parse(date + 'T12:00Z') + dayMs).toISOString().slice(0, 10);
      const start = civilInstant(date, '00:00', formatter), end = civilInstant(next, '00:00', formatter);
      const events = solarEvents(start, end, latitude, longitude);
      const minutes = t => t === undefined ? null : (t - start) / 60000;
      return {date, timeZone: spec.timeZone, rise: minutes(events.rise), set: minutes(events.set),
        sunAt: minute => {
          const sun = sunDirection(start + minute * 60000, latitude, longitude);
          return {elevation: sun.elevation, sky: skyState(sun.elevation).sky};
        }};
    },
    get paused() { return speed === 0; },
    seconds:()=> (instant-serviceOrigin)/1000,
    serviceDate:()=>shownDate,
    localSeconds:()=>instant/1000+localOffset,
    get speed(){return speed;},
    save, saveForNavigation,
    tick(now) {
      if (live) instant = Date.now();
      else if (previous !== null) instant += (now - previous) * speed;
      previous = now;
      // Keep the on-demand viewer idle when the clock is paused.
      if (speed && Math.abs(instant - lastPaint) >= 5000) paint();
    },
  };
}
