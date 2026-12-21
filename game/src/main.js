import {buildingTitle, buildingSummary, lightDescription, movingFeature, outdoorAdNames, readable, visibleObject} from './object-inspection.js';
import {loadTrafficState} from './traffic-sim.js';
import {streetTraffic} from './road-traffic.js';
import {streetTransit} from './transit-street.js';
import {prefetchService} from './transit-service.js';
import {installFleet} from './fleet-demo.js';
import {buildStreetLighting} from './street-lighting.js';
import {setupWater} from './water-setup.js';
import {remeasureOnBase} from './fountains.js';
import {EDGE_SKIRT_COLOR, edgeSkirtMesh, tileEdgeSkirt, wetNear} from './edge-skirt.js';
import {startClock, startLight} from './city-clock.js';
import {hexColor} from './start-time.js';
import {surveyRequested} from './start-page.js';
import {applyNightLook, nightStructures} from './night-look.js';
import {skyLook} from './sun.js';
import {setBuildingTime} from './building-light.js';
import {createNightStructures} from './night-structures.js';
import {createHemisphere, setupSkyLight} from './sky-light.js';
import {platformPicker} from './transport-stops.js';
import {facadeName, factRows} from './fabric-materials.js';
import {entryColors} from './building-fabric.js';
import * as THREE from 'three';
import { createCameraRig } from './camera-rig.js';
import { resolveExperience } from './experience.js';
import { resolveBenchStops, STOP_TIMEOUT_MS } from './bench-route.js';
import {createRide, nearbyTransit} from './hud/ride.js';
import { installEntryHint } from './hud/entry-hint.js';
import { createSelectionName } from './hud/selection-name.js';
import { selectableType, describe as describeSelection, nearestOnLine, isClick } from './hud/selectable.js';
import { footprintsOf, roofCentre, tallestPart } from './hud/landmark-anchor.js';
import { createHud } from './hud/hud.js';
import { decodeCamera, decodePhoto, photoOf } from './hud/share.js';
import { createBaseLayer, releaseBaseWorker, warmBaseWorker } from './base-layer.js';
import { setGroundPatch, setNearGround } from './land-cover.js';
import { createNearGround } from './near-ground.js';
import { loadMassing } from './massing.js';
import {consumeTicket} from './journey-ticket.js';
import { prepareIntro, shotCamera, startIntro } from './intro.js';
import './intro.css';
import { HAZE2, haze2Length, patchFogChunk } from './haze2.js';
import { createHaze } from './haze.js';
import { createSkyDome } from './sky-dome.js';
import { nearPlane } from './tiles.js';
import { statuses } from './geometry.js';
import { highlightLandmarks, clearLandmarkHighlight } from './architecture.js';
import { buildGlow, createGlowMaterial, warmGlow } from './hud/selection-glow.js';
import { createDetails } from './hud/details.js';
import { createWalk } from './hud/walk.js';
import { createTransitLookup, serviceTimeText } from './hud/transit-lookup.js';
import { createFacts, fetchJson as fetchFactsJson } from './hud/facts.js';
import { streetFactsFor } from './hud/details-kinds.js';
import { flags as perfFlags, measureStream, createPerf, runBench, readScene, sceneReady, sceneFailed, exposeViewer, random as perfRandom, firstFrame, playable } from './perf.js';
import {ROAD_TICK_MS} from './traffic-motion.js';
import { createStreaming, openingTiles, warmTileDownloads, wrapScene } from './tiles.js';
import { BEAT_COLUMNS, FLIGHT_KEY, createFlightRecorder, describeBeat, describeFlight, flightReport } from './flight-recorder.js';
import { startWalk } from './walk-autopilot.js';
import { installWarmup, registerWarmup, warmObjects } from './warmup.js';
import { installShaderCompile } from './shader-compile.js';
import { ensurePickBVH as queuePickBVH, releasePickBVH } from './pick-bvh.js';
import { GUARD_KEY, PROFILES, crashGuard, onPageDiscard, drawingHeight, hazeFor, loadRadiusFor, parentLevelFor, readSignals, trafficMode } from './device-profile.js';
import { graphicsSettings, motionMeter, readGraphics, withoutMassing } from './graphics.js';
import { BUILD, buildLabel } from './build-id.js';
import { carryOver, decide, fetchLatest, reloadUrl, restoreHop } from './version-check.js';
import { pauseFrame, setLeanTiles, workerCount } from './tile-build.js';
import { fadePartner } from './hlod-fade.js';
import { deferCreatives } from './outdoor-advertising.js';
import './style.css';
import {citySettings} from './city-settings.js';
import {dressTheSeason} from './foliage.js';
import {followSeasons} from './season.js';
import {onWeatherChange} from './weather.js';
import {installSnow} from './snow.js';

const element = id => document.getElementById(id);
// 'Color by facade evidence': the evidence status colours of the height mode; a rule that was a fallback stands out.
const evidenceColors = Object.fromEntries(Object.entries(statuses).map(([status, {color}]) => [status, new THREE.Color(color)]));
const reviewColor = new THREE.Color('#d6336c');
const facadeEvidenceColor = fabric => fabric?.review ? reviewColor : evidenceColors[fabric?.evidence] ?? evidenceColors.Estimated;
const travelEnabled = import.meta.env.VITE_CITY_TRAVEL === '1';
const ticket = travelEnabled ? consumeTicket(new URL(location.href), history) : null;
const revealCity = () => element('flight-transfer')?.dispatchEvent(new Event('ready'));
const params = new URLSearchParams(location.search);
const sceneUrl = params.get('scene') || import.meta.env.VITE_DEFAULT_SCENE || citySettings.scene;
const mapStatus = element('scene-status');
const statusStep = element('scene-status-step');
// Loading steps (M2a review): the status names what the viewer is waiting for, and the steps with their times
// are kept for window.__viewer.camera.loadSteps().
const loadSteps = [];
const mapMessages = {
  'Opening the scene':'Opening the map',
  'Loading the tiles of the opening view':'Drawing the streets',
  'Loading road traffic':'Adding traffic',
  'Loading the transit timetable':'Starting public transport',
  'Loading the tiles in view':'Drawing the neighbourhood',
  'Loading advertising':'Adding signs',
  'Compiling shaders':'Setting the light',
  'Baking tree impostors':'Adding trees',
  'Warming up materials':'Finishing the map'
};
const loadStep = name => {
  loadSteps.push({step: name, ms: Math.round(performance.now())});
  if (!mapStatus.hidden) statusStep.textContent = `${surveyMode ? name : mapMessages[name] ?? name}…`;
};
const clearSelection = element('clear-selection');
const hideAssumptions = element('hide-assumptions');
const presetButtons = document.querySelector('.presets');
const formatNumber = new Intl.NumberFormat('en', { maximumFractionDigits: 1 });
let selectMesh = () => {};
// Game and Survey modes (game/README.md, game/README.md). The game opens full-screen in 3D at the
// scene's home view. Survey mode keeps the research viewer exactly as before: the sidebar, the preset strip,
// instant preset cameras, the fixed fog band of road, water and stop views and the old camera limits. Every
// flag that drives a capture, study or benchmark implies Survey mode, so their output is unchanged;
// ?survey=1 asks for it explicitly and ?survey=0 forces the game view. The ` key switches modes.
// The page's inline start script (start-page.js) lays the page out with the same rule before this module runs.
let surveyMode = surveyRequested(params);
citySettings.start?.({surveyMode, sceneUrl});
document.body.classList.toggle('game-view', !surveyMode);
// The tab names what the game view is: a city to look around. Survey mode keeps its research title.
const pageTitle = () => citySettings.title + (surveyMode ? ' · City survey' : ' · Explore the city');
document.title = pageTitle();
// A shared link carries the camera (cam=lon,lat,distance,heading,tilt; hud/share.js). The game opens there instead of
// at the home view; Home still goes home.
// `photo=lon,lat,height,heading,tilt,fov,roll` stands at a point instead, with any lens (camera-rig.js hold).
const sharedPhoto = surveyMode ? null : decodePhoto(params.get('photo'));
let sharedCamera = surveyMode ? null : sharedPhoto
  ? {lon: sharedPhoto.lon, lat: sharedPhoto.lat, distance: 200, azimuth: -sharedPhoto.heading, polar: 1.4}
  : decodeCamera(params.get('cam'));
if (params.get('hud') === '0') document.body.classList.add('no-hud');
function openingHome(resolved, project) {
  if (!sharedCamera) return resolved.home;
  const [x, z] = project([sharedCamera.lon, sharedCamera.lat]);
  return {...resolved.home, target: {x, z}, distance: Math.min(resolved.maxDistance, Math.max(resolved.minDistance, sharedCamera.distance)),
    azimuth: sharedCamera.azimuth, polar: sharedCamera.polar, source: 'shared link'};
}
// The game view owns every touch on the page: Safari's own pinch (gesture events) and double-tap zoom would
// scale the page instead of the camera (style.css sets touch-action and overscroll for .game-view).
if (!surveyMode) for (const type of ['gesturestart', 'gesturechange']) document.addEventListener(type, event => event.preventDefault(), {passive: false});
const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
function switchMode() {
  const url = new URL(location.href);
  url.searchParams.set('survey', surveyMode ? '0' : '1');
  location.assign(url);
}
window.addEventListener('keydown', event => {
  if (event.code !== 'Backquote' || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.target?.closest?.('input,select,textarea,[contenteditable=true]')) return;
  switchMode();
});
const modeToggle = element('mode-toggle');
if (surveyMode) modeToggle.addEventListener('click', switchMode);
else modeToggle.remove();

// Camera-relative view depth (game/README.md). Haze and tile loading both scale with the camera
// distance d to the ground under the screen centre; the load radius always reaches past the haze.
// Device profile (device-profile.js, game/README.md): the desktop profile keeps the multiples
// below (haze 6 d and 30 d, load radius 32 d, at least 350 m, 2.2 km and 2.7 km); phones get shorter ones.
// A reload made by the stale-page check (version-check.js) puts back the crash marker and flight log it carried,
// before the crash guard and the flight recorder read them.
restoreHop();
if (new URLSearchParams(location.search).has('v')) {
  const clean = new URL(location.href);
  clean.searchParams.delete('v');
  clean.searchParams.delete('t');
  history.replaceState(history.state, '', clean);
}
const loadGuard = surveyMode ? null : crashGuard();
// Short-range presets rely on city massing beyond the detailed tiles.
// The full High preset keeps distant lit windows and street lights at night.
const massingOn = !surveyMode && params.get('massing') !== '0';
const graphics = graphicsSettings({params, survey: surveyMode, signals: readSignals(), guard: loadGuard,
  saved: surveyMode ? null : readGraphics(), massing: massingOn});
const {profile} = graphics;
loadGuard?.arm(profile.name);
window.__deviceProfile = profile;
// ?bisect=a,b,…: switch features off one at a time to find what grows WebKit's heap over a walk (REPORT.md section 33):
// noDraw (no draws, no uploads), noScene (tile results never added to the scene), noLabels, noVegetation, noFade,
// noBvh. Measurement only; nothing reads it unless the parameter is given.
// Near-ground class detail on the tile ground (docs/FIELDWORK.md), on by default; ?ground=1 draws the previous
// production ground for comparison. A scene without near-ground/index.json draws the previous ground as well.
const nearGround = (params.get('ground') ?? (citySettings.nearGround ? '2' : '1')) === '2'
  ? createNearGround({sceneUrl, profile}) : null;
setNearGround(nearGround);
globalThis.__bisect = new Set((params.get('bisect') ?? '').split(',').filter(Boolean));
// Debug, for profiling the opening sequence only (intro.js, massing.js): ?introProf=overlay,ground,gate switches parts off.
globalThis.__introProf = new Set((params.get('introProf') ?? '').split(',').filter(Boolean));
// ?traffic=0: no road traffic and no scheduled transit, to measure the page without the traffic worker (REPORT.md 32).
if (params.get('traffic') === '0') Object.assign(profile, {traffic: false, transit: false});
// With a matching lane bundle, simulate the neighbourhood and use estimates
// farther out. Keep the two older modes as explicit comparisons.
// ?cars=0 (phones) still turns road traffic off altogether.
if (params.get('cars') === '0' && profile.leanTiles) Object.assign(profile, {traffic: false});
// Kerbs, markings and wires narrower than this many pixels are hidden per leaf (thin-visibility.js); the profile decides,
// ?thinStreet=<pixels> overrides it for review (0: off).
const thinStreetPixels = params.has('thinStreet') ? Math.max(0, Number(params.get('thinStreet')) || 0) : profile.thinStreetMinPixels ?? 0;
// The small elements of landmarks in tiered leaves (scene setting geometry.landmark_tiers) are not drawn while they project to
// fewer than this many pixels (landmark-tiers.js); the profile decides, ?landmarkDetail=<pixels> overrides it for review (0: off).
const landmarkDetailPixels = params.has('landmarkDetail') ? Math.max(0, Number(params.get('landmarkDetail')) || 0) : profile.landmarkDetailMinPixels ?? 0;

// Flight recorder (flight-recorder.js): phones keep their last tile events in sessionStorage; after a kill the
// next load shows them in ?perf=1. The desktop profile records nothing.
const flightRecorder = !surveyMode && profile.name !== 'high' ? createFlightRecorder({build: BUILD}) : null;
window.__flight = flightRecorder;
// Copy a report as text (Copy report buttons): the clipboard API needs the tap; older Safari gets a selected field.
function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).catch(() => fallbackCopy(text));
  return Promise.resolve(fallbackCopy(text));
}
function fallbackCopy(text) {
  const field = document.createElement('textarea');
  field.value = text;
  document.body.append(field);
  field.select();
  try { document.execCommand('copy'); } finally { field.remove(); }
}
if (perfFlags.enabled && loadGuard?.previous && flightRecorder?.previous) {
  const panel = document.createElement('pre');
  panel.id = 'flight-panel';
  // The trend of the killed load: every third heartbeat (30 s apart), then its last events.
  const beats = flightRecorder.previous.beats ?? [];
  const trend = beats.length ? ['trend:', BEAT_COLUMNS, ...beats.filter((_, i) => i % 3 === 0 || i === beats.length - 1).map(describeBeat)] : [];
  panel.textContent = [...trend, ...describeFlight(flightRecorder.previous)].join('\n') + '\n(tap to close)';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.textContent = 'Copy report';
  copy.style.cssText = 'display:block;margin:6px 0 0;font:12px system-ui;padding:4px 10px';
  copy.addEventListener('click', event => {
    event.stopPropagation();
    copyText(flightReport(flightRecorder.previous)).then(() => { copy.textContent = 'Copied'; });
  });
  panel.append(copy);
  Object.assign(panel.style, {position: 'fixed', left: '8px', top: '8px', right: '8px', zIndex: 1001, margin: 0,
    padding: '6px 8px', font: '10px/1.35 ui-monospace, Menlo, monospace', color: '#f4efe6',
    background: 'rgba(60, 24, 20, 0.86)', borderRadius: '4px', whiteSpace: 'pre-wrap', maxHeight: '60vh', overflow: 'auto'});
  panel.addEventListener('click', () => panel.remove());
  document.body.append(panel);
}
setLeanTiles(profile.leanTiles);
// The haze follows the profile's own view radius: with the massing standing beyond the detail radius
// (massingDetail), a haze fitted to the shorter detail radius would hide the city the massing draws.
const hazeRange = d => hazeFor(PROFILES[profile.name], d);
// Haze 2 (haze2.js, docs/MUNICIPAL.md): ?haze=2 with ?massing=1 in the game view. Without both flags the fog
// chunk is not patched and today's haze runs unchanged.
const haze2 = !surveyMode && params.get('haze') === '2' && massingOn;
// The opening sequence (intro.js): ?intro=1 with ?massing=1 in the game view; off by default.
let introFlag = !surveyMode && ['1', '2'].includes(params.get('intro')) && params.get('massing') === '1';  // 2: the ripple
let introState = null, introRun = null;
const haze2Cap = profile.massing?.hazeCap ?? HAZE2.cap;
if (haze2) patchFogChunk(THREE.ShaderChunk, haze2Cap);
installSnow();
dressTheSeason();
const viewRadius = d => loadRadiusFor(profile, d);
const DEFAULT_SUN = new THREE.Vector3(-0.65, 0.9, -0.38);

// Routine memory limits and automatic recovery stay silent in the game.
const deviceNotices = {
  stale: 'A newer version of the game is available.',
  lost: 'The city view was interrupted.',
};
const shownNotices = new Set();
let staleUrl = null;  // where the stale-page notice's Reload goes (version-check.js)
function showDeviceNotice(kind) {
  if (surveyMode || shownNotices.has(kind)) return;
  shownNotices.add(kind);
  const box = element('device-notice');
  box.replaceChildren(deviceNotices[kind]);
  const reload = document.createElement('button');
  reload.type = 'button';
  reload.textContent = 'Reload';
  // A stale page reloads at an address the cache does not hold (version-check.js), not from the cache again.
  reload.addEventListener('click', () => (kind === 'stale' && staleUrl ? location.replace(staleUrl) : location.reload()));
  box.append(' ', reload);
  box.dataset.kind = kind;
  box.hidden = false;
  console.warn(`Device notice (${profile.name} profile): ${deviceNotices[kind]}`);
}
function watchContext(renderer) {
  const canvas = renderer.domElement;
  canvas.addEventListener('webglcontextlost', event => { event.preventDefault(); showDeviceNotice('lost'); });
  canvas.addEventListener('webglcontextrestored', () => {
    if (element('device-notice').dataset.kind === 'lost') element('device-notice').hidden = true;
    shownNotices.delete('lost');
  });
}

// Stale page check (version-check.js): version.json, fetched uncached, names the build the server has now. A page
// from an older build reloads itself once, carrying the crash marker and flight log of a killed load across.
fetchLatest().then(latest => {
  const verdict = decide({build: BUILD, latest});
  if (verdict === 'notice') {
    const fresh = new URL(reloadUrl(location.href, latest));
    fresh.searchParams.set('t', String(Date.now()));
    staleUrl = fresh.toString();
    showDeviceNotice('stale');
  }
  if (verdict !== 'reload') return;
  console.warn(`Build ${buildLabel()} is older than the served ${buildLabel(latest)}; reloading once.`);
  carryOver({latest, carried: {
    [GUARD_KEY]: loadGuard?.previous ? JSON.stringify(loadGuard.previous) : null,
    [FLIGHT_KEY]: flightRecorder?.previous ? JSON.stringify(flightRecorder.previous) : null,
  }});
  location.replace(reloadUrl(location.href, latest));
});

// Bounded shader waits in the game view. Safari on a phone has been seen never to report programs as linked
// (KHR_parallel_shader_compile completion status) after its GPU process restarted, which left the page on
// "Compiling shaders" for ever and kept arriving tiles hidden. Every compileAsync (first frame, tiles, trees,
// impostors) therefore resolves after COMPILE_WAIT_MS at the latest; a program not linked by then is linked by
// its first draw (a stall, not a hang). Desktop compiles finish in under 2 s; Survey mode keeps the plain wait.
const COMPILE_WAIT_MS = 10000;
let compileTimeouts = 0;
function onCompileTimeout() {
  if (compileTimeouts++) return;
  console.warn(`Shader compile not finished after ${COMPILE_WAIT_MS / 1000} s; drawing anyway.`);
  loadSteps.push({step: 'Shader compile timed out', ms: Math.round(performance.now())});
}

function createRenderer() {
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  installShaderCompile(renderer, {waitMs: surveyMode ? Infinity : COMPILE_WAIT_MS, onTimeout: onCompileTimeout});
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, profile.pixelRatioMax));
  watchContext(renderer);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = false;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  element('viewport').append(renderer.domElement);
  return renderer;
}

clearSelection.addEventListener('click', () => selectMesh(null));
window.addEventListener('keydown', event => { if (event.key === 'Escape') selectMesh(null); });

function sourceNode(value) {
  const name = typeof value === 'string' ? value : value?.name ?? value?.id ?? value?.url;
  const link = typeof value === 'object' && value?.url ? value.url : name;
  if (typeof link === 'string' && /^https?:\/\//i.test(link)) {
    const anchor = document.createElement('a');
    anchor.href = link;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.textContent = name;
    return anchor;
  }
  return document.createTextNode(name ?? 'Unavailable');
}
function creditsFor(data) {
  const credits = element('credits');
  const mapCredits = element('map-credits');
  if (!citySettings.staticAttribution) mapCredits.replaceChildren();
  const sources = [...(data.sources ?? [])];
  const imagery = data.base?.ground_imagery?.source;
  if (imagery) {
    const url = imagery.license_evidence ?? imagery.url;
    const existing = sources.find(entry => entry.url === url);
    if (existing) sources[sources.indexOf(existing)] = {...existing, name: imagery.name};
    else sources.push({...imagery, url});
  }
  for (const source of sources) {
    if (/openstreetmap/i.test(`${source.name} ${source.url}`)) {
      for (const target of [credits, mapCredits]) {
        if (target.querySelector('a[href="https://www.openstreetmap.org/copyright"]')) continue;
        target.append(sourceNode({name:'© OpenStreetMap contributors',url:'https://www.openstreetmap.org/copyright'}));
      }
      continue;
    }
    if (source.status === 'Synthetic' && !element('map-credits').textContent)
      mapCredits.textContent = 'Fictional district · ' + citySettings.title;
    const line = document.createElement('p');
    line.append(sourceNode(source));
    if (source.attribution) line.append(` · ${source.attribution}`);
    if (source.license) line.append(' · ', sourceNode({name: source.license, url: source.license_url}));
    credits.append(line);
    if (source.map_credit) {
      const mapCredits = element('map-credits');
      mapCredits.append(' · ', sourceNode({name: source.map_credit, url: source.url}));
      if (source.license_url) mapCredits.append(' (', sourceNode({name: source.license, url: source.license_url}), ')');
    }
  }
}
function updateInspection(feature, sources, modeledRoof, architecture, partial = false) {
  const inspection = element('inspection');
  clearSelection.hidden = !feature;
  inspection.replaceChildren();
  if (!feature) {
    const prompt = document.createElement('p');
    prompt.textContent = 'Select an object to see its details and sources.';
    inspection.append(prompt);
    return;
  }
  const properties = feature.properties;
  const heading = document.createElement('h3');
  const streetKinds = {rail:'Railway', memorial:'Memorial', bridge:'Bridge', court:'Sports court', plaza:'Public square', water: properties.waterType || 'Water', street_lighting:'Street light', road: 'Road', path: 'Path', platform: 'Boarding platform', crossing: 'Crossing', tree: 'Tree', signal: 'Traffic signal', sign: 'Road sign', regulated: 'Signal-controlled location'};
  const building = Boolean(properties.activity || String(feature.id).startsWith('building-'));
  heading.textContent = building ? buildingTitle(properties,architecture) : architecture?.name || properties.name ||
    outdoorAdNames[properties.kind] || streetKinds[properties.kind] || readable(properties.kind || properties.cover || properties.role) || 'City object';
  if (partial) {
    inspection.append(heading);
    const id = document.createElement('small');
    id.textContent = feature.id;
    inspection.append(id);
    return;
  }
  const fields = document.createElement('dl');
  function row(label, value) {
    if (value == null || value === '') return;
    const term = document.createElement('dt');
    term.textContent = label;
    const detail = document.createElement('dd');
    detail.append(value);
    fields.append(term, detail);
  }
  function knownSource(value) {
    const source = sources.find(candidate => value && [candidate.id, candidate.name, candidate.url].includes(value));
    return sourceNode(source ?? value);
  }
  let summary = null;
  let evidence;
  if (building) {
    evidence = buildingSummary(properties,row,sourceNode,architecture);
    summary = document.createElement('dl');
    summary.append(...fields.children);
  }
  if (architecture?.fuel_station) {
    row('Fuel network', architecture.fuel_station.network);
    row('Station address', architecture.fuel_station.address);
  }
  if (properties.inspectionRows) {
    for (const [label,value] of Object.entries(properties.inspectionRows)) row(label,value);
  } else if (properties.cover) {
    row('Ground cover',readable(properties.cover));
    row('Material evidence',properties.materialStatus);
    row('Boundary evidence',properties.geometryStatus);
    row('Mapped surface',properties.sourceTag);
    row('Source date',properties.sourceTimestamp);
    if (properties.sourceUrl) row('Source',sourceNode(properties.sourceUrl));
  } else if (properties.kind === 'fountain') {
    row('Fountain type', readable(properties.family));
    row('Footprint', feature.geometry.type === 'Point' ? 'Mapped position · estimated outline' : 'Mapped outline');
    row('Seasonal display', params.get('season') === 'summer' ? 'Summer simulation' : 'Dry survey view');
    row('Operating status', 'Unverified');
    if (properties.basin_material && properties.basin_material !== 'unknown') row('Material', readable(properties.basin_material));
    row('Map snapshot', properties.source_date);
    row('Site evidence', properties.evidence);
    row('Map evidence', properties.attributes?.geometry_observed);
    row('Model assumptions', properties.attributes?.geometry_detail);
    row('Water display', 'Illustrative movement and timing');
    for (const reference of properties.sources ?? []) row('Reference', sourceNode(reference));
  } else if (properties.kind === 'water') {
    row('Type', properties.waterType);
    row('Current', {mapped:'Follows mapped channel direction', downstream:'Downstream along mapped channel', reverse:'Against mapped line direction',
      unknown:'Direction unconfirmed', still:'Standing water'}[properties.flow]);
    row('Navigation', properties.navigation ?? 'Unconfirmed');
    row('Cadastre', properties.registryId);
    row('Evidence', properties.evidence ?? properties.level?.evidence);
    row('Date', properties.date ?? properties.sourceTimestamp);
    row('Source', knownSource(properties.sourceUrl));
    if (properties.navigationSource) row('Navigation reference', knownSource(properties.navigationSource));
  } else if (Object.hasOwn(outdoorAdNames, properties.kind)) {
    row('Location', properties.street);
    row('Placement', properties.position_evidence);
    row('Mount', [readable(properties.mount), properties.mount_evidence].filter(Boolean).join(' · '));
    const format = (value, evidence) => Number.isFinite(value) ? `${formatNumber.format(value)} m · ${evidence ?? 'Unknown'}` : null;
    row('Face width', format(properties.width_m, properties.width_evidence));
    row('Face height', format(properties.height_m, properties.height_evidence));
    row('Bottom of face', format(properties.base_height_m, properties.base_height_evidence));
    row('Lighting', [readable(properties.lighting), properties.lighting_evidence].filter(Boolean).join(' · '));
    if (properties.creativeId) row('Artwork', 'Original game creative · Synthetic');
    row('Source record', properties.source_id);
    if (properties.source) row('Inventory source', knownSource(properties.source));
    if (properties.source_record) row('Placement evidence', sourceNode(properties.source_record));
  } else if (properties.kind === 'street_lighting') {
    row('Position', properties.positionEvidence);
    row('Support', [properties.style,properties.material,properties.designation].filter(Boolean).join(' · '));
    row('Height', properties.height+' m · '+properties.heightEvidence);
    row('Head geometry', properties.appearanceEvidence);
    if (properties.appearanceSource) row('Fixture reference', sourceNode(properties.appearanceSource));
    if (properties.mountEvidence) row('Mounting height', properties.heads[0].mountHeight+' m · '+properties.mountEvidence);
    row('Aiming', properties.bearingEvidence);
    row('Light colour',properties.heads.map(h=>h.kelvin+' K').join(' / ')+' · '+properties.colorEvidence);
    row('Crossing',properties.crossingEvidence);
    row('Survey ID',feature.id);
    row('Construction record',properties.constructionId);
    if (properties.crossingSource) row('Installation',sourceNode(properties.crossingSource));
    if (properties.analogueWay) row('Spacing reference',sourceNode('https://www.openstreetmap.org/way/'+properties.analogueWay));
  } else if (properties.kind === 'tree') {
    const evidence = properties.evidence ?? {};
    row('Species', properties.species || 'Unrecorded');
    if (!properties.species) row('Genus', properties.genus);
    row('Species evidence', evidence.species);
    row('Position', evidence.position || 'Mapped');
    row('Canopy form', properties.form);
    for (const [label, field, basis] of [
      ['Height', 'height_m', 'height'], ['Crown diameter', 'crown_diameter_m', 'crown'],
      ['Trunk diameter', 'trunk_diameter_m', 'trunk']
    ]) {
      if (!Number.isFinite(properties[field])) continue;
      const trunk = basis === 'trunk';
      const value = formatNumber.format(properties[field] * (trunk ? 100 : 1));
      const source = {municipal: 'city survey', osm: 'OpenStreetMap'}[properties.dimensionSources?.[basis]];
      row(label, [value + (trunk ? ' cm' : ' m'), evidence[basis], source].filter(Boolean).join(' · '));
    }
    row('Survey date', properties.surveyDate);
    if (properties.flaggedInventoryHeightM) row('Survey height under review', `${properties.flaggedInventoryHeightM} m`);
    row('Inventory ID', properties.inventoryId?.toString());
    if (properties.sourceUrl) row('Source', knownSource(properties.sourceUrl));
    if (properties.osmId) row('Map record', sourceNode({name: 'OpenStreetMap tree', url: `https://www.openstreetmap.org/node/${properties.osmId}`}));
  } else if (properties.platformVersion) {
    const p = properties;
    row('Platform code', p.platformCode);
    row('Direction', p.direction);
    row('Scheduled routes', p.routes?.join(' · '));
    row('Service date', p.serviceDate);
    row('GTFS stop ID', p.gtfsId);
    row('Boarding point', p.osmId ? 'Mapped OSM platform' : p.registerId ? 'Municipal inventory' : 'GTFS position');
    for (const [k,label] of Object.entries({shelter:'Shelter', lighting:'Area lighting',display:'Passenger display',
        bench:'Bench',bin:'Bin',pad:'Boarding area',bay:'Pull-in bay'})) {
      const field = p.equipment[k];
      const conflict = p.equipmentConflict?.[k];
      row(label, [field, p.equipmentSource[k], conflict && ('OSM records ' + conflict)].filter(Boolean).join(' · '));
    }
    if (p.equipment.shelter === 'yes')
      row('Shelter model', p.reviewPhoto ? p.shelterFamily + ' · photo reference' :
        (p.shelterFamily && p.shelterFamily !== 'generic' ? p.shelterFamily + ' · inventory type' : 'Standard form · estimated'));
    for (const ad of p.adPanels ?? []) {
      row('Poster panel', ad.code + (ad.lit ? ' · illuminated' : ' · unlit') + ' · JCDecaux GEO');
      if (ad.photo) row('Reference', sourceNode({name:'Operator photograph',url:ad.photo}));
    }
    if (p.shelterOutlines?.length) row('Shelter footprint',sourceNode({name:'Mapped outline',url:'https://www.openstreetmap.org/way/'+p.shelterOutlines[0].way}));
    row('Model details', 'Estimated dimensions and kerb alignment. Signs and poster artwork are illustrative.');
    if (p.registerId) row('Inventory record', String(p.registerId));
    if (p.osmId) row('Map record',sourceNode({name:'OpenStreetMap platform',url:'https://www.openstreetmap.org/node/'+p.osmId}));
    if (p.osmReview || p.matchReview) row('Match status', 'Source match needs review');
  } else if (streetKinds[properties.kind]) {
    row('Mapped feature', properties.highway || streetKinds[properties.kind]);
    row('Sport', readable(properties.sport));
    row('Structure', readable(properties.structure));
    row('Source date', properties.sourceTimestamp);
    row('Surface', properties.surface?.replaceAll('_', ' '));
    if (Number.isFinite(properties.width)) {
      const basis = {observed: 'map width tag', derived: 'from lane count', estimated: 'road or path class'};
      row('Width', `${formatNumber.format(properties.width)} m · ${basis[properties.widthStatus] ?? 'modeled'}`);
    }
    row('Mapped lanes', properties.lanes?.toString());
    if (properties.transitLanes?.length) row('Bus / PSV lanes', String(properties.transitLanes.length));
    if (properties.trolleyWire) row('Trolleybus wires', 'Mapped');
    row('Crossing markings', properties.markings);
    row('Shelter tag', properties.shelter);
    row('Sign code', properties.code);
    row('Public art', readable(properties.public_art));
    row('Pedestrian access', properties.foot);
    row('Bicycle access', properties.bicycle);
    row('One-way traffic', properties.oneway);
    for (const [label, sides] of [['Sidewalk',properties.sidewalk],['Cycleway',properties.cycleway]]) {
      for (const side of ['left','right']) if (sides?.[side]) row(label+' · '+side,readable(sides[side]));
    }
    if (properties.pavingFinish) {
      const finish = properties.pavingFinish;
      if (finish.slab_m) row('Paving slabs',finish.slab_m.join(' × ')+' m');
      row('Paving alignment',finish.alignmentStatus);
      row('Paving colour',finish.colourStatus);
      if (finish.sourceUrl) row('Paving reference',sourceNode(finish.sourceUrl));
    }
    row('Purpose', properties.purpose);
    row('Direction', properties.direction ?? (Number.isFinite(properties.bearing) ? properties.bearing + '°' : null));
    if (Number.isFinite(properties.bearing) && properties.direction) row('Face bearing', properties.bearing + '°');
    row('Orientation evidence', properties.directionBasis);
    if (typeof properties.evidence === 'string') row('Evidence', properties.evidence);
    row('Placement', properties.position);
    row('Model', properties.appearance);
    row('Inventory', properties.inventory?.toString());
    row('Access', properties.access);
    row('Speed limit', properties.maxspeed);
    if (properties.source) row('Record source', sourceNode({name:'Source record',url:properties.source}));
    const source = /^osm-(way|node|relation)-(\d+)-/.exec(feature.id);
    if (source && !properties.source) row('Map record', sourceNode({name: `OpenStreetMap ${source[1]} ${source[2]}`, url: `https://www.openstreetmap.org/${source[1]}/${source[2]}`}));
  }
  if (properties.kind !== 'tree' && Number.isFinite(properties.height_m)) row('Height', `${formatNumber.format(properties.height_m)} m`);
  row('Height evidence', properties.height_status);
  row('Method', properties.height_method);
  row('Floors', properties.floors?.toString());
  if (properties.floors_source) row('Floor source', knownSource(properties.floors_source));
  if (properties.education) {
    row('Education use', properties.education.kind);
    row('Education site', properties.education.name);
    row('Footprint match', properties.education.match);
    row('Education footprint', knownSource(properties.education.footprint));
  }
  if (properties.fabric) {
    row('Facade model', facadeName(properties.fabric));
    const {rule, evidence: ruleEvidence, review} = properties.fabric;
    if (rule) row('Facade rule', `${rule}${ruleEvidence ? ` (${ruleEvidence})` : ''}${review ? ', needs review' : ''}`);
    for (const [label, value] of factRows(properties)) row(label, value);
    row('Appearance', 'Openings and unrecorded finishes are illustrative.');
    if (properties.finish) {
      row('Mapped wall color', properties.finish.wall_color);
      row('Mapped roof color', properties.finish.roof_color);
      row('Mapped wall material', properties.finish.wall_material);
      row('Mapped roof material', properties.finish.roof_material);
      row('Finish source', knownSource(properties.finish.source));
    }
    if (!properties.roof_shape) row('Roof model', properties.fabric.roof + ' (estimated from building family)');
  }
  if (properties.roof_plan) {
    row('Roof layout', properties.roof_plan.evidence);
    row('Aerial reference', sourceNode(properties.roof_plan.source));
  }
  row('Roof record', properties.roof_shape);
  if (properties.roof_shape) {
    const roofLabel = properties.fabric && properties.roof_shape === 'flat' ? 'Flat roof' : 'Flat massing';
    row('Roof model', architecture && !architecture.overlay ? 'Architectural model' : modeledRoof ? 'Modeled profile' : roofLabel);
  }
  if (properties.roof_source) row('Roof source', knownSource(properties.roof_source));
  if (properties.footprint_source) row('Footprint source', knownSource(properties.footprint_source));
  if (properties.height_source) row('Height source', knownSource(properties.height_source));
  if (architecture) {
    if (architecture.monument) {
      row('Documented features', architecture.monument.observed);
      row('Reference review', architecture.monument.reviewed);
      row('Map record date', properties.sourceTimestamp);
    }
    if (architecture.family) row('Street family', architecture.family);
    row('Reconstruction', architecture.evidence);
    for (const reference of architecture.sources ?? []) row('Reference', sourceNode(reference));
  }
  row('Feature ID', feature.id?.toString());
  if (summary) {
    evidence?.();
    const details = document.createElement('details'), label = document.createElement('summary');
    label.textContent = 'Building details and sources';
    details.append(label,fields);
    inspection.append(heading,summary,details);
  } else inspection.append(heading,fields);
}

async function loadViewer(data, baseUrl) {
  if (!data.base?.file || data.base.version !== 1 || params.get('base') === '0') withoutMassing(graphics);
  const incomingTicket=sharedCamera ? null : ticket;
  const travel = travelEnabled && !surveyMode && params.get('hud')!=='0' && data.airfield_network
    ? import('./journey-view.js').then(({prepareJourney})=>prepareJourney(incomingTicket,data))
      .catch(error=>{console.warn('Intercity travel unavailable',error);return null;}) : null;
  const [,incoming]=await Promise.all([applyNightLook(data, params),incomingTicket && travel]);
  if (incoming?.arrival) {
    introFlag=false;
    sharedCamera={...incoming.arrival.here,distance:700,azimuth:0,polar:.85};
  }
  const scene = new THREE.Scene();
  // The world origin never moves. Re-composing this identity every frame would force
  // a world-matrix multiply on every static building, even in hidden cached tiles.
  scene.matrixAutoUpdate = false;
  scene.background = new THREE.Color('#dce5e9');
  // Fog and haze (haze.js): one fog object for the session, the survey views' fixed band and the game's haze.
  const {setFog, fogOn, updateHaze} = createHaze({scene, params, surveyMode, hazeRange, haze2, haze2Cap,
    view: () => ({camera, controls, experience, introRun})});
  const hydro = data.hydrography;
  const summerDate = hydro?.scenarioDate ?? data.fountains?.scenarioDate;
  const summer = Boolean(summerDate) && params.get('season') === 'summer';
  const clockBase = summer && data.clock ? {...data,clock:{...data.clock,date:summerDate}} : data;
  const {laneTraffic,localLanes,driverLimits}=trafficMode(profile,clockBase,params,surveyMode);
  // The game starts at the city's own time now, live (start-time.js startInstant); the experience block's default hour
  // is only the fallback for a clock without a time zone. Survey mode keeps the present clock.
  const clockData = !surveyMode && data.experience?.default_hour ? {...clockBase, openAt: data.experience.default_hour} : clockBase;
  // Start in time (game/README.md): the light of the clock's first paint, known as soon as the scene file is
  // read: the early base frame, the page behind it and the viewer before the clock starts are lit with it, not
  // with a fixed noon. Survey mode keeps its flat research background until the clock paints.
  const firstLight = startLight(clockData);
  const showDate = followSeasons(params, data.experience?.seasons ?? citySettings.seasons);
  showDate(firstLight?.date);
  const opening = surveyMode ? null : firstLight;
  if (opening) {
    scene.background.setHex(opening.background);
    scene.fog.color.copy(scene.background);
    setBuildingTime(opening.time.day, opening.time.hour, opening.night);
    document.documentElement.style.setProperty('--start-sky', hexColor(opening.background));
  }
  const openingSun = opening ? new THREE.Vector3(opening.sun.vector.x, opening.sun.vector.y, opening.sun.vector.z) : DEFAULT_SUN;
  // The interactive map never waits on the fleet on a phone. Keep eager, deterministic
  // loading for survey, screenshots and scenes without the streaming base layer.
  const deferFleet = profile.leanTiles && !surveyMode && !perfFlags.shots && !introFlag &&
    !params.has('trip') && !params.has('stop') && data.version === 3 &&
    data.base?.version === 1 && params.get('base') !== '0';
  const hasService = profile.transit && clockData.liveTransit && clockData.liveTransit.date === clockData.clock?.date;
  const startNetworkLoads = (later = null) => {
    if (!clockData.clock) return;
    if (laneTraffic) loadTrafficState(clockData,baseUrl,driverLimits,{pause:pauseFrame})?.catch(() => {});
    if (hasService) {
      if (later) later.then(() => prefetchService(clockData.liveTransit,baseUrl));
      else prefetchService(clockData.liveTransit,baseUrl);
    }
  };
  // Game view with a base layer (L0, base-layer.js): the base and the sky are drawn on their own as soon as the
  // base file is decoded, while the detailed tiles are still loading (game/README.md, first recognizable
  // frame); the viewer then takes over the same renderer, camera, base and sky.
  let early = null, downloadGate = null;
  // City massing (massing.js): ?massing=1. Without the intro it starts with the early base frame, so the index and the
  // nearest chunks load beside the opening tiles and the massing houses stand where the base's pale boxes would; the
  // viewer then moves its group into the scene. The intro keeps its own start in the viewer (introGate).
  const massingWanted = streaming => massingOn && !streaming.v1Scene;
  let massingRender = () => { if (early) early.dirty = true; };
  // Longest wait of the opening leaves for the opening view's massing (?massingFirst=<ms>; 0 turns the wait off).
  const MASSING_FIRST_MS = params.has('massingFirst') ? Number(params.get('massingFirst')) || 0 : 6000;
  const startMassing = ({streaming, scene, renderer, base}) => loadMassing({manifest: data, baseUrl, override: params.get('massingUrl'),
    frame: streaming.sceneFrame, manager: streaming.manager, scene, renderer, profile, base, render: () => massingRender(), onEvent: flightRecorder?.record,
    // Comparison switches: ?massingLook=raw draws the data colours (no canopy tint, no m2 softening);
    // ?canopyFar=<m> overrides the profile's canopy distance.
    // ?arrive=a|b|c: how a building arrives (massing-arrive.js); off by default.
    // Normal flights share one scan between preview and detail. ?directScan=0 restores the previous overlay.
    options: {look: params.get('massingLook') ?? undefined, arrive: params.get('arrive') ?? '1', arriveSlow: params.get('arriveSlow') ?? undefined,
      focusOpening: deferFleet, intro: introFlag, direct: params.get('directScan') !== '0',
      ...(params.has('canopyFar') ? {canopyFar: Number(params.get('canopyFar'))} : {})}});
  function startPostcard(streaming) {
    const card=window.__postcard;
    if (card && opening && !streaming.v1Scene) {
      // Only a camera choice and two lines of type. Wait for the real landmark in the game tiles.
      card.release=()=>{
        card.player?.dispose();
        card.player=null;
        if(early?.running) early.dirty=true;
        else massingRender();
      };
      Promise.all([import('./postcard.js'),card.fontReady])
        .then(([{postcard}])=>{
          if (!card.stop.signal.aborted) card.player=postcard(card,scene,streaming,data.terrain?.datum_m??0,opening.time.hour);
        }).catch(error=>{console.warn('Opening skipped',error);card.end(false);});
    } else card?.end(false);
  }
  const startEarly = streaming => {
    if (surveyMode || !data.base || params.get('base') === '0') { releaseBaseWorker(); return; }
    const viewport = element('viewport');
    const renderer = createRenderer();
    const frameSize = Math.max(streaming.model.width, streaming.model.depth);
    const camera = new THREE.PerspectiveCamera(42, 1, 1, Math.max(1000, frameSize * 12));
    const provisional = new THREE.Scene();
    provisional.background = scene.background;
    provisional.fog = scene.fog;
    const hemisphereLight = createHemisphere(opening);
    const sun = new THREE.DirectionalLight('#fff6ea', 2.13);
    sun.position.copy(openingSun);
    if (opening) {
      sun.color.setHex(opening.sunLight.color);
      // Off below the horizon, as cascades.js turns the clock's sun off.
      sun.intensity = opening.state.sunVisible ? opening.sunLight.intensity : 0;
      renderer.toneMappingExposure = opening.exposure;
      if (skyLook() === 2 && params.get('moon') !== '0') {
        const moon = new THREE.DirectionalLight(opening.state.moon, opening.state.moonIntensity);
        moon.position.set(opening.state.moonVector.x, opening.state.moonVector.y, opening.state.moonVector.z).multiplyScalar(1000);
        provisional.add(moon);
      }
    }
    provisional.add(hemisphereLight, sun);
    const sky = createSkyDome();
    provisional.add(sky.mesh);
    const base = createBaseLayer({manifest: data, baseUrl, frame: streaming.sceneFrame, manager: streaming.manager, renderer,
      scene: provisional, labels: globalThis.__bisect.has('noLabels') ? null : element('district-labels'), render: () => { if (early) early.dirty = true; }, textureSize: profile.baseTextureSize,
      releaseTextureData: profile.leanTiles && params.get('releaseTextures') !== '0', pause: perfFlags.shots ? null : pauseFrame});
    if (!base) { releaseBaseWorker(); return; }
    // Far HLOD parents download after the base file (R8): the playable frame needs it.
    streaming.builder.holdPrefetch?.(base.downloaded);
    streaming.model.setBaseElevation(base.elevation, base.blendElevation);
    // Tile ground only inside the detailed districts; the base layer shows in the rest of each tile square.
    setGroundPatch(material => base.clipGround(material));
    early = {renderer, camera, provisional, sky, base, running: true, dirty: true, massing: null, massingStart: null};
    if (base && massingWanted(streaming) && !introFlag) {
      early.massingStart = startMassing({streaming, scene: provisional, renderer, base});
      // Simple houses first (her choice, 2026-12-12): the opening view's massing chunks are requested from the home
      // pose as soon as the index arrives, and the opening leaves and parent inputs wait for them, so the first
      // frame stands in coloured houses rather than pale boxes. MASSING_FIRST_MS caps the wait: a slow or missing
      // massing never holds the city back longer than that.
      let release;
      const opened = new Promise(resolve => { release = resolve; });
      setTimeout(release, MASSING_FIRST_MS);
      early.massingStart.then(loaded => {
        early.massing = loaded;
        early.dirty = true;
        if (!loaded) return release();
        const home = openingHome(resolveExperience(data, streaming.model.project, {aspect: viewport.clientWidth / Math.max(1, viewport.clientHeight)}), streaming.model.project);
        const target = new THREE.Vector3(home.target.x, data.terrain?.datum_m ?? 0, home.target.z);
        const pose = new THREE.PerspectiveCamera(42, viewport.clientWidth / Math.max(1, viewport.clientHeight), 1, 1e6);
        // The height the game camera will draw at, so the primed levels are the ones the first frame keeps.
        pose.userData.viewportHeight = drawingHeight(profile, innerHeight, devicePixelRatio);
        pose.position.copy(target).add(new THREE.Vector3().setFromSphericalCoords(home.distance, home.polar, home.azimuth));
        pose.lookAt(target);
        pose.updateMatrixWorld();
        loaded.prime(pose, target).then(release);
      }, () => release());
      // Give the preview a head start, then build nearby facades in parallel
      // with the remaining overview. Preserve explicit desktop timing tests.
      const leaves = !perfFlags.shots && (profile.leanTiles || !params.has('massingFirst'))
        ? Promise.race([opened, early.massingStart.then(() => new Promise(resolve => setTimeout(resolve, 120)), release)])
        : opened;
      streaming.manager.holdLeaves?.(leaves);
      streaming.builder.holdPrefetch?.(opened);
      early.massingOpened = opened;
    }
    if (introFlag) {
      introState ??= prepareIntro({data, baseUrl, params, project: streaming.model.project, builder: streaming.builder});
      // The landmark stands on the provisional frame as soon as its package arrives, before any tile.
      if (introState) introState.onLandmark = landmark => { if (early.running && !landmark.parent) { provisional.add(landmark); landmark.updateMatrixWorld(true); early.dirty = true; } };
      introState?.pkg.then(() => { if (early.running && introState.landmark && !introState.landmark.parent) { provisional.add(introState.landmark); early.dirty = true; } });
    }
    base.ready.then(() => {
      if (!early.running) return;
      const home = openingHome(resolveExperience(data, streaming.model.project, {aspect: viewport.clientWidth / Math.max(1, viewport.clientHeight)}), streaming.model.project);
      const ground = base.elevation(home.target.x, home.target.z) ?? 0;
      const offset = new THREE.Vector3().setFromSphericalCoords(home.distance, home.polar, home.azimuth);
      const target = new THREE.Vector3(home.target.x, ground, home.target.z);
      camera.position.copy(target).add(offset);
      camera.lookAt(target);
      if (introState?.form === 'full') {
        // Only the landmark stands: the base's flat backdrop buildings are not drawn under the intro.
        const backdrop = base.group?.getObjectByName('Base building backdrop');
        if (backdrop) backdrop.visible = false;
        const shot = shotCamera(introState.shot, streaming.model.project, data.terrain?.datum_m ?? 0, viewport.clientWidth / Math.max(1, viewport.clientHeight), introState.mode === 'ripple');
        camera.position.copy(shot.position);
        camera.lookAt(shot.target);
      }
      const {near, far} = hazeRange(home.distance);
      mapStatus.classList.add('status-corner');
      // Drawn again only when the base asks for it or the viewport size changes: the camera does not move. A
      // frame on every animation frame kept the GPU process busy, and canvas reads elsewhere (fabric layers on
      // the main thread, parcel rasters in the tile workers) waited behind it, up to 2 s each while the
      // opening view loaded (docs/MUNICIPAL.md R8).
      let drawnSize = '';
      const draw = () => {
        if (!early.running) return;
        const size = `${viewport.clientWidth}x${viewport.clientHeight}`;
        if (!early.dirty && size === drawnSize) {
          requestAnimationFrame(draw);
          return;
        }
        early.dirty = false;
        drawnSize = size;
        if (viewport.clientWidth && viewport.clientHeight) {
          camera.aspect = viewport.clientWidth / viewport.clientHeight;
          renderer.setSize(viewport.clientWidth, viewport.clientHeight, false);
        }
        camera.near = nearPlane(camera.position.y - ground);
        camera.far = Math.max(1000, base.farthest(camera.position) * 1.02);
        camera.updateProjectionMatrix();
        scene.fog.near = haze2 ? -haze2Length(home.distance, HAZE2.target, haze2Cap) : near * 1.5; scene.fog.far = far * 1.5;
        sky.update(scene.background, openingSun);
        base.frame(camera, home.distance, {mask: false});
        early.massing?.frame(camera, target);
        if (early.massing?.animating()) early.dirty = true;
        renderer.render(provisional, camera);
        firstFrame();
        if (introState?.landmark && introState.landmark.parent === provisional && !introState.firstFrameMarked) {
          introState.firstFrameMarked = true;
          performance.mark('intro-first-frame');
        }
        requestAnimationFrame(draw);
      };
      draw();
    }, error => console.warn('Base layer unavailable:', error));
  };
  const streaming = await openTiles(data, baseUrl, scene, model => {
    if (surveyMode) return null;
    // The game opens at the home view: load its tiles first instead of the whole-scene overview.
    const home = openingHome(resolveExperience(data, model.project, {aspect: innerWidth / Math.max(1, innerHeight)}), model.project);
    const offset = new THREE.Vector3().setFromSphericalCoords(home.distance, home.polar, home.azimuth);
    const target = [home.target.x, 0, home.target.z];
    // Selected at the height the game camera will draw at, not innerHeight × devicePixelRatio (drawingHeight).
    return {target, position: [target[0] + offset.x, offset.y, target[2] + offset.z], radius: viewRadius(home.distance),
      viewportHeight: drawingHeight(profile, innerHeight, devicePixelRatio)};
  }, streaming => {
    // ?night=2: lit bridges and monuments join each tile as it arrives (night-structures.js).
    if (nightStructures.ready) globalThis.__nightStructures = createNightStructures(nightStructures, streaming);
    startEarly(streaming);
    startPostcard(streaming);
    const gate = early ? streaming.builder.prefetchGate?.() : null;
    downloadGate = gate;
    if (!deferFleet) startNetworkLoads(gate);
    // Advertising images are not needed for the playable frame either.
    if (gate) deferCreatives(gate);
    // With the base layer drawn under the tiles not loaded yet, the viewer opens once the near tiles are built
    // and the HLOD parents beyond them fade in as they arrive (docs/MUNICIPAL.md R8).
    return early;
  }, deferFleet);
  // Review aid (docs/evidence/night-look/REPORT.md, start in time): ?holdViewer=<ms> keeps the early base frames
  // on screen that long before the viewer takes over, as on a phone whose tile workers are slower than the base
  // file. No effect without the parameter.
  if (early && params.has('holdViewer')) await new Promise(resolve => setTimeout(resolve, Number(params.get('holdViewer')) || 0));
  const model = streaming.model;
  const experience = resolveExperience(data, model.project, {aspect: innerWidth / Math.max(1, innerHeight)});
  const sceneData = streaming.v1Scene ?? data;
  const showBuildings = element('show-buildings');
  const showVegetation = element('show-vegetation');
  element('layers-panel').hidden = false;
  showBuildings.disabled = !model.buildings.length;
  showVegetation.disabled = !model.vegetation.children.length;
  const size = Math.max(model.width, model.depth);
  const viewport = element('viewport');
  const renderer = early?.renderer ?? createRenderer();

  // Hemisphere light, tree quality, cascaded sun shadows and the sky (sky-light.js).
  const skyLight = setupSkyLight({scene, renderer, params, profile, opening, openingSun, shared: streaming.builder.shared,
    render: () => render()});
  const {hemisphere, cascades, sunVector, vegetation: vegetationResources} = skyLight;
  const perf = perfFlags.enabled ? createPerf(renderer) : null;
  // This load's tile troubles in the ?perf=1 panel (the flight panel shows the previous load's): ceiling holds,
  // failed and retried tiles, and whether shader waits were given up.
  // Heartbeat every 10 s into the flight recorder (phones): the trend of a long walk (REPORT.md section 31).
  if (flightRecorder) {
    let lastBeat = 0;
    setInterval(() => {
      const s = streaming.manager.stats();
      const info = renderer.info;
      const leafMs = flightRecorder.events().filter(e => e.type === 'built' && !/^L/.test(e.key) && e.t >= lastBeat).map(e => e.ms).sort((a, b) => a - b);
      const frame = perf?.snapshot().frame;
      const [lon, lat] = model.unproject(controls.target.x, controls.target.z);
      lastBeat = Date.now() - (flightRecorder.started ?? Date.now());
      flightRecorder.beat({
        tiles: Math.round(streaming.manager.totalBytes() / 1048576), built: s.loaded, pending: s.inFlight,
        geo: info.memory.geometries, tex: info.memory.textures, programs: info.programs?.length ?? 0,
        p90: frame?.p95_ms ?? null, leafMs: leafMs.length ? leafMs[leafMs.length >> 1] : null,
        rebuilt: s.rebuilt, rebuiltMb: Math.round(s.rebuiltBytes / 1048576), cancels: s.cancelled,
        respawns: streaming.builder.stats?.recycled ?? 0, holds: s.limited,
        heap: performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null,
        lat: +lat.toFixed(5), lon: +lon.toFixed(5), d: Math.round(camera.position.distanceTo(controls.target)),
        step: window.__walk?.step ?? null,
        parents: s.parentScale || null,
      });
    }, 10000);
  }
  perf?.setStatus(() => {
    const s = streaming.manager.stats();
    // Where the camera is, so a phone screenshot names its place (REPORT.md section 29), and the tiles it holds.
    const [lon, lat] = model.unproject(controls.target.x, controls.target.z);
    const where = `at ${lat.toFixed(4)}, ${lon.toFixed(4)} · ${Math.round(camera.position.distanceTo(controls.target))} m · tiles ${Math.round(streaming.manager.totalBytes() / 1048576)} MB`;
    return `build ${buildLabel()}\n${where}\nheld ${s.limited} · failed ${s.failed} · retried ${s.retried}${compileTimeouts ? ' · shader wait off' : ''}${s.parentScale ? `\nparents ${s.parentScale}` : ''}`;
  });
  const continuous = Boolean(perf?.continuous);

  const camera = early?.camera ?? new THREE.PerspectiveCamera(42, 1, 1, Math.max(1000, size * 12));
  // Base layer and sky (game view only; Survey keeps the flat background and no base).
  // ?base=0 leaves the base layer out (for comparisons and budgets).
  const base = early?.base ?? (surveyMode || params.get('base') === '0' ? null : createBaseLayer({manifest: data, baseUrl, frame: streaming.sceneFrame,
    manager: streaming.manager, renderer, scene, labels: globalThis.__bisect.has('noLabels') ? null : element('district-labels'), render: () => render(),
    textureSize: profile.baseTextureSize, releaseTextureData: profile.leanTiles && params.get('releaseTextures') !== '0',
    pause: perfFlags.shots ? null : pauseFrame}));
  const sky = skyLight.sky({surveyMode, early});
  if (base && !early) model.setBaseElevation(base.elevation, base.blendElevation);
  // The far plane reaches the base ground still visible through the haze.
  // If the optional massing index fails, restore the normal detailed horizon.
  let massing = null;
  if (base && massingWanted(streaming)) {
    // Started with the early frame (startEarly) or here; either way the group ends in the viewer's scene.
    (early?.massingStart ?? startMassing({streaming, scene, renderer, base}))
      .catch(error => { console.warn('City massing is not drawn.', error); return null; })
      .then(loaded => {
        massingRender = () => render();
        if (loaded) scene.add(loaded.group);
        else {
          withoutMassing(graphics);
          streaming.manager.setMaxParentLevel(profile.maxParentLevel);
        }
        massing = loaded;
        render();
      });
  }
  if (base) streaming.setExtraFar(cam => {
    const reach = base.farthest(cam.position);
    // Haze 2 never reaches the background colour: the far plane reaches the farthest base ground.
    return !haze2 && scene.fog.far < 1e8 ? Math.min(reach, scene.fog.far * 1.05) : reach;
  });
  streaming.setRenderer?.(renderer, camera);  // HLOD: pre-upload and pre-compile arriving tiles (3.1)
  skyLight.enableLayers(camera);
  // Camera rig (camera-rig.js, game/README.md). It keeps the OrbitControls interface that streaming,
  // traffic, transit follow, the fleet yard and the benchmark read: `target`, update() and the change event.
  const controls = createCameraRig(camera, renderer.domElement, {
    groundHeight: (x, z) => model.elevation(x, z),
    surfaceHeight: (x, z, minimum) => surfaceHeight(x, z, minimum),
    reducedMotion: reducedMotion || perfFlags.shots || perfFlags.bench,
    scroll: ['zoom', 'move'].includes(params.get('scroll')) ? params.get('scroll') : 'auto',
    ...(surveyMode ? {} : {
      bounds: experience.bounds, boundsMargin: experience.boundsMargin, autoTilt: true, collide: true,
      reground: true, strategicDistance: experience.strategicDistance,
    }),
  });
  if (surveyMode) {
    controls.minPolarAngle = 0.1;
    controls.maxPolarAngle = Math.PI * 0.455;
    controls.minDistance = 35;
    controls.maxDistance = Math.max(350, size * 4);
  } else {
    controls.minPolarAngle = 0;
    controls.maxPolarAngle = Math.PI * 0.49;
    controls.minDistance = experience.minDistance;
    controls.maxDistance = experience.maxDistance;
  }
  let dirty = true, framesDrawn = 0;   // framesDrawn: renders so far (checks count draw calls per frame, not per time window)
  const render = () => { dirty = true; };
  onWeatherChange(render);
  base?.setRenderCallback(render);
  nearGround?.setRender(render);
  let nameLabel = null;  // game view only: the selected thing's name on the map, created with the picking code below
  let detailsView = null;   // game view only: the details block at the selected thing (hud/details.js), placed per frame after the name
  let secrets = null, visitEffect = null;
  let hud = null;  // game view only, created once the views exist (below)
  const goalsApi = !surveyMode && params.get('hud') !== '0' ? installEntryHint({
    rig: controls, element: element('control-goals'), fade: reducedMotion ? 0 : 320,
    touch: Boolean(profile.signals?.coarsePointer && !profile.signals?.hover)
  }) : null;
  const compassTurn = surveyMode ? element('compass') : element('compass-needle');
  const motion = motionMeter();
  let cameraMoved = false, measureMotion = false;
  controls.addEventListener('change', () => {
    cameraMoved = true;
    compassTurn.style.transform = `rotate(${-controls.getAzimuthalAngle()}rad)`;
    render();
  });
  // Highest solid surface under a point: terrain, or a roof when the camera is low enough to touch one.
  const downRay = new THREE.Raycaster(), downward = new THREE.Vector3(0, -1, 0), probe = new THREE.Vector3();
  downRay.firstHitOnly = true;  // Only the highest hit per mesh is needed when its BVH is ready.
  let surfaceCache = {key: '', height: 0};
  function surfaceHeight(x, z, minimum = -Infinity) {
    const ground = model.elevation(x, z);
    if (minimum !== -Infinity && camera.position.y - ground > 400) return ground;
    const key = `${Math.round(x * 2)},${Math.round(z * 2)}`;
    if (surfaceCache.key === key && minimum >= surfaceCache.minimum) return Math.max(ground, surfaceCache.height);
    downRay.set(probe.set(x, ground + 600, z), downward);
    // A collision ray stops at the clearance plane. A miss above that plane
    // says nothing about a later, lower camera or an exact inspection probe.
    downRay.far = Math.min(600, downRay.ray.origin.y - minimum);
    const hit = model.pickRoof(downRay);
    surfaceCache = {key, height: hit ? hit.point.y : -Infinity, minimum: hit ? -Infinity : minimum};
    return Math.max(ground, surfaceCache.height);
  }
  // Buildings arrive and leave with their tiles: forget the cached roof height.
  streaming.onChange(() => { surfaceCache = {key: '', height: 0}; });
  // Tiles to load: a radius from the camera distance (never from the fog). Survey views without haze keep
  // every tile in the frustum, as before.
  // The bench route's stops on a tiled scene (bench-route.js) load by radius in survey mode too: no stop looks at the whole city.
  let benchRadius = false;
  const loadRadius = () => {
    if (surveyMode && !fogOn() && !benchRadius) return null;
    const distance = camera.position.distanceTo(controls.target);
    streaming.manager.setMaxParentLevel(parentLevelFor(profile, distance));
    return viewRadius(distance);
  };
  function resizeCanvas() {
    if (!viewport.clientWidth || !viewport.clientHeight) return;
    camera.aspect = viewport.clientWidth / viewport.clientHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(viewport.clientWidth, viewport.clientHeight, false);
    camera.userData.viewportHeight = renderer.domElement.height;  // HLOD selection (docs/MUNICIPAL.md)
    render();
  }
  const resize = new ResizeObserver(resizeCanvas);
  resize.observe(viewport);
  const lighting = streaming.v1Scene ? buildStreetLighting(streaming.v1Scene,model,scene) : streaming.lighting;
  // Water, wet-bank walls and fountains (water-setup.js): `aquatic.water` and `aquatic.fountains` once built.
  const aquatic = setupWater({data, model, scene, streaming, base, params, render, summer, summerDate, seasonButton});
  // The first frame waits for the provisional water (the next lines run after it).
  if (aquatic.provisional) await aquatic.provisional;
  const waterInstalled = aquatic.installFinal();
  if (!waterInstalled) {
    // The opening set can already be complete while the base worker is still loading.
    const baseReady = hydro && base ? await base.ready.catch(() => false) : undefined;
    aquatic.installNow(baseReady);
  }
  aquatic.bankSkirts();
  // Tile edge skirts where a tile's ground and the base beside it differ in height (edge-skirt.js, REPORT.md
  // section 36): without them the sky shows through the step until the neighbour is drawn. ?edgeSkirt=0 leaves
  // them out, to compare. Made when a tile is added; water is skipped once it is installed.
  if (!streaming.v1Scene && base?.clipBeyondDrawn && params.get('edgeSkirt') !== '0') {
    const edgeMaterial = base.clipBeyondDrawn(new THREE.MeshStandardMaterial({color: EDGE_SKIRT_COLOR, roughness: 1, side: THREE.DoubleSide}));
    const edges = new Map();
    const edgeFor = record => {
      const group = record.result?.group;
      if (!group || edges.has(record) || !record.square || !record.result.elevation) return;
      const started = performance.now();
      // The tile's ground as drawn: at the edge of detailed coverage its vertices are pulled onto the base.
      const tileHeight = (x, z) => { const h = record.result.elevation(x, z); return Number.isFinite(h) ? base.blendElevation(x, z, h) : h; };
      const arrays = tileEdgeSkirt(record.square, tileHeight, base.elevation,
        // Parents are seen from farther: the step doubles per level (5 m on a leaf, 10 m on L1, 20 m on L2).
        {wetAt: wetNear(aquatic.water?.surfaces, record.square), origin: [group.position.x, group.position.z], step: 5 * 2 ** (record.entry?.level ?? 0),
          grounds: record.entry?.parent ? (record.entry.leaves ?? []).map(leaf => streaming.manager.records.get(`${leaf.column ?? 0},${leaf.row ?? 0}`)?.square).filter(Boolean) : null});
      const mesh = arrays ? edgeSkirtMesh(arrays, edgeMaterial) : null;
      measureStream(`edge ${record.key}`, {start: started, end: performance.now(),
        detail: {triangles: arrays ? arrays.positions.length / 9 : 0, bytes: arrays ? arrays.positions.byteLength * 2 + arrays.beyond.byteLength + arrays.within.byteLength : 0}});
      edges.set(record, mesh);
      if (mesh) group.add(mesh);
    };
    streaming.onChange(event => {
      if (event.type === 'added') edgeFor(event.record);
      if (event.type === 'removed' && edges.has(event.record)) {
        const mesh = edges.get(event.record);
        edges.delete(event.record);
        if (mesh) { mesh.removeFromParent(); mesh.geometry.dispose(); }
      }
    });
    // Tiles in before the base heights or the final water: made again once each is there.
    const redo = () => {
      for (const [record, mesh] of edges) if (mesh) { mesh.removeFromParent(); mesh.geometry.dispose(); }
      edges.clear();
      for (const record of streaming.manager.loaded()) edgeFor(record);
      render();
    };
    for (const record of streaming.manager.loaded()) edgeFor(record);
    base.ready.then(redo, () => {});
    waterInstalled?.then(redo);
  }
  function seasonButton(id, label, defaultView) {
    const button = element(id);
    button.hidden = false;
    button.textContent = summer ? 'Return to survey date' : label;
    button.onclick = () => {
      const url = new URL(location.href);
      if (summer) url.searchParams.delete('season');
      else url.searchParams.set('season', 'summer');
      url.searchParams.set('view', ['home', 'overview'].includes(activeKey) ? defaultView ?? activeKey : activeKey);
      location.assign(url);
    };
  }
  if (hydro?.features.some(f => f.properties.role === 'route')) {
    element('water-panel').hidden = false;
    seasonButton('water-season', 'Open summer ferry scene', hydro.view);
  }
  streaming.onVisualChange(render);
  const clock = startClock(clockData,scene,renderer,cascades,hemisphere,lighting,model,render,streaming.advertising,streaming.airfield,showDate);
  if (clock) citySettings.clockReady?.({clock, sceneUrl, surveyMode});
  let fleetPreview, scheduled, displayBodies=[];
  // Aircraft and paint are optional. A scene without a timetable requests no flight modules.
  let flights=null,flightError=null,journey=null;
  function disableFlights(error) {
    flightError=String(error?.message??error);
    console.warn('Flight layer unavailable:',flightError);
    flights?.dispose();
    flights=null;
  }
  if (clock && data.flight_day && data.airfield_network) {
    import('./flight-entry.js').then(async ({loadFlightLayer})=>{
      const layer=await loadFlightLayer({scene,block:data.flight_day,baseUrl,airfields:data.airfield_network,
        clock,redraw:render,showBoard:!surveyMode && params.get('hud')!=='0',
        boardUrl:import.meta.env?.VITE_FLIGHT_BOARD_URL,boardAirport:import.meta.env?.VITE_FLIGHT_BOARD_AIRPORT,
        boardSource:import.meta.env?.VITE_FLIGHT_BOARD_SOURCE,
        frame:streaming.sceneFrame,datum:data.terrain?.datum_m,elevation:model.elevation,profile,date:clock.serviceDate()});
      if(discarded) { layer.dispose(); return; }
      flights=layer;
      render();
    }).catch(disableFlights);
  }
  const ride = !surveyMode && params.get('hud') !== '0' ? createRide({
    controls, camera, reducedMotion, button:element('ride-button'),
    getTransit:()=>scheduled, onStart:()=>detailsView?.close()
  }) : null;
  let traffic = null, operatingTraffic = null, farTraffic = null, lastFarFrame = 0;
  let discarded = false, fleetPending = Boolean(deferFleet), awaitingBus = Boolean(clock && hasService);
  // Safari can reuse WebContent on reload. Retire this view's workers and GPU resources before
  // the next view starts. Neither a background tab nor a cached page is leaving permanently.
  if (!surveyMode && profile.leanTiles) onPageDiscard(() => {
    discarded = true;
    visitEffect?.(controls.target, true, performance.now());
    visitEffect = null;
    journey?.dispose();
    flights?.dispose();
    operatingTraffic?.dispose?.();
    base?.stopWorker();
    nearGround?.stopWorkers();
    releasePickBVH();
    streaming.builder.dispose();
    streaming.manager.dispose();
    renderer.dispose();
  });
  async function installTraffic() {
    loadStep('Loading road traffic');
    // null, not false, without the lane simulation: the estimated flow and transit test it with ?. (road-traffic.js).
    const loadedTraffic=(clock && laneTraffic && await loadTrafficState(clockData,baseUrl,driverLimits,{pause:pauseFrame}).catch(error=>{
      if(!localLanes && !deferFleet)throw error;
      console.warn('Using estimated traffic after a lane load failure',error.message);
      return null;
    })) || null;
    if (discarded) { loadedTraffic?.dispose?.(); return; }
    operatingTraffic=localLanes && !loadedTraffic?.bubbleLanePaths ? null : loadedTraffic;
    if (loadedTraffic && !operatingTraffic) loadedTraffic.dispose?.();
    traffic=clock && profile.traffic && [1,2].includes(data.roadTraffic?.version) ? streetTraffic({
      sunVector,simulation:operatingTraffic,vehicleFootprints:()=>[...(scheduled?.trafficObstacles()??[]),...displayBodies.flat()],
      transitDrawn:()=>!awaitingBus || Boolean(scheduled?.drawn),
      profile:data.roadTraffic,date:clockData.clock.date,model,streaming,controls,clock,scene,minPixels:profile.vehicleMinPixels,
      drawMetres:profile.vehicleDrawMetres,nearCapacity:profile.vehicleNearCapacity,farCapacity:profile.vehicleFarCapacity,
      repeatable:perfFlags.shots}) : null;
    // One table for local estimates and distant traffic. Keep the legacy lane comparison
    // isolated, and retain the profile estimate on scenes without the optional files.
    if (traffic && !surveyMode && data.farTraffic && (params.get('farTraffic') === '1' ||
        ((!laneTraffic || localLanes) && params.get('farTraffic') !== '0'))) {
      Promise.all([import('./far-traffic.js'), base?.ready]).then(([{createFarTraffic}]) => createFarTraffic({
        manifest: data.farTraffic, baseUrl, scene, project: lonLat => model.project(lonLat), origin: data.origin,
        elevation: (x, z) => base?.elevation(x, z) ?? model.elevation(x, z),
        target: () => controls.target, capacity: Math.min(4096,profile.vehicleFarCapacity*8),
        nearMetres: () => traffic?.drawDistance?.() ?? profile.vehicleDrawMetres,
        depthTest: params.get('farTrafficDepth') !== '0',  // ?farTrafficDepth=0: drawn over everything (a check)
      })).then(async created => {
        if (discarded) return;
        farTraffic = created;
        if ((!laneTraffic || localLanes) && params.get('streetDensity') !== '0') {
          const {streetDensity} = await import('./street-density.js');
          traffic.setDensity(streetDensity(created.table, model.project));
        }
        render();
      }).catch(error => console.warn('Far traffic unavailable:', error));
    }
  }
  if (!deferFleet) await installTraffic();
  // Shader warm-up (docs/MUNICIPAL.md): the first visible frame waits until the programs of the scene
  // built so far are linked off the main thread; tiles added later are compiled when they arrive, and
  // templates registered by feature modules (warmup.js) at idle.
  // Alternates: height colours, and with HLOD the material a tile wears on the other side of a fade (hlod-fade.js).
  const inTiles = object => { for (let o = object; o; o = o.parent) if (o === streaming.root) return true; return false; };
  const fadePartners = object => streaming.manager.hlod && inTiles(object)
    ? (Array.isArray(object.material) ? object.material : [object.material]).map(fadePartner) : [];
  installWarmup({renderer, scene, camera, alternates: object =>
    object.userData.massing?.layer === 'm1' ? [massing?.scanMaterial] : [object.userData.heightMaterial, ...fadePartners(object)]});
  let shadersReady = false;
  // Vegetation makes its per-cascade shadow copies when updateVegetation first sees a group in the scene
  // (vegetation.js attach); run it first so their depth programs are compiled too. It runs before every
  // render anyway.
  const warmScene = () => { model.updateVegetation(camera); return warmObjects(scene); };
  // With a base layer the viewer draws its first frame once the base is ready too, so no frame shows the sky where
  // tiles are not loaded yet (docs/MUNICIPAL.md R8); the early base frame covers the wait.
  const firstCompile = Promise.all([warmScene(), base?.ready.catch(() => {})]).then(() => { shadersReady = true; render(); });
  // Playable (perf.js): the first compiled frame with the near tiles and the base layer is drawn and the camera
  // responds. The game view's status goes then, while the far HLOD parents, the timetable, advertising, tree
  // impostors and the remaining warm-up finish in the background (window.__sceneReady still waits for all of
  // them, for captures). Survey mode has no base layer, so its opening tiles were all loaded before (prime); its
  // status stays until scene-ready, as before.
  let viewPlaced;
  const placed = new Promise(resolve => { viewPlaced = resolve; });
  const firstPlayable = Promise.all([firstCompile, placed]).then(() => new Promise(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  })).then(() => {
    playable();
    loadSteps.push({step: 'Playable', ms: Math.round(performance.now())});
    if (surveyMode) return;
    mapStatus.hidden = true;
    if (!travel || !ticket) revealCity();
    mapStatus.classList.remove('status-corner');
  });
  // After the other listeners of the same event have added their objects (stops, fleet, lighting).
  if (!streaming.v1Scene) streaming.onChange(event => {
    if (event.type !== 'added') return;
    if (surveyMode || perfFlags.shots) return queueMicrotask(warmScene);
    const result = event.record.result;
    queueMicrotask(() => {
      if (!result?.group || event.record.result !== result) return;
      result.updateVegetation?.(camera);
      warmObjects(result.group);
    });
  });
  // Picking BVHs (pick-bvh.js), built in a worker for everything pickAt() intersects.
  const ensurePickBVH = roots => queuePickBVH(roots, profile.leanTiles);
  const pickRoots = () => [...model.selectables, ...(aquatic.water?.pickable ?? []), ...(aquatic.fountains?.pickable ?? []), ...(surveyMode ? lighting.meshes : []), model.streetSpace];  // the game view does not pick lamps
  // What picking keeps in memory: the serialised bounding-volume hierarchies on the pickable geometries (pick-bvh.js).
  // Selecting adds nothing to them; the classification reads the feature records the tiles hold anyway.
  function pickMemory() {
    let bytes = 0, trees = 0;
    const seen = new Set();
    for (const root of [...pickRoots()]) root?.traverse?.(object => {
      const tree = object.geometry?.boundsTree;
      if (!tree || seen.has(tree)) return;
      seen.add(tree); trees++;
      for (const buffer of tree._roots ?? []) bytes += buffer.byteLength;
    });
    return {trees, bytes, tiles: streaming.manager.loaded?.().length ?? null};
  }
  // HLOD parents are picked through streaming.manager.distantHit (their selectables and street meshes).
  if (!streaming.v1Scene) streaming.onChange(event => {
    if (event.type !== 'added') return;
    const result = event.record.result;
    const roots = surveyMode ? pickRoots() : [];
    ensurePickBVH([...roots, ...(result?.selectables ?? []), ...(result?.streetMeshes ?? [])]);
  });
  let lastRoadFrame=-Infinity, lastTransitBodies=null;
  // ?perf=1: main-thread milliseconds spent in scheduled transit and road traffic (checks read them over a walk).
  const roadCost=perfFlags.enabled?{transitMs:0,trafficMs:0,ticks:0}:null;
  // The viewer takes over from the early base frames: base and sky move into the scene.
  if (early) early.running = false;
  massingRender = () => render();
  if (early?.massing) scene.add(early.massing.group);
  if (base) { scene.add(base.group); base.ready.then(() => render(), () => {}); }
  if (sky) scene.add(sky.mesh);
  function drawGame(yard) {
    const openingShot=window.__postcard?.player;
    try {
      openingShot?.before(camera,massing);
      if (perf && !yard) perf.render(scene,camera);
      else renderer.render(yard ?? scene,camera);
    } finally { openingShot?.after(camera); }
  }
  // Idle frame rate (device profile idleFrames): with the camera still, the scenery that animates on its own (water,
  // fountains, HLOD and lamp-field fades, the far traffic boxes) redraws every nearMs or farMs instead of every road
  // tick. Vehicles and transit keep the full beat: a still camera is usually someone watching the traffic (#45). Any
  // change of the camera's pose (orbit, flight, following a bus, a ride) restores the full rate at once. Off in
  // captures, benchmarks and continuous runs, and with ?idle=0.
  const idleFrames = !continuous && !perfFlags.shots && params.get('idle') !== '0' ? profile.idleFrames : null;
  const stillPosition = new THREE.Vector3(), stillQuaternion = new THREE.Quaternion();
  let stillSince = -Infinity;
  function frameInterval(time) {
    if (!idleFrames) return ROAD_TICK_MS;
    if (!camera.position.equals(stillPosition) || !camera.quaternion.equals(stillQuaternion)) {
      stillPosition.copy(camera.position); stillQuaternion.copy(camera.quaternion); stillSince = time;
      return ROAD_TICK_MS;
    }
    if (time - stillSince < idleFrames.afterMs || introRun?.active()) return ROAD_TICK_MS;
    const near = camera.position.distanceTo(controls.target) <= idleFrames.nearMetres;
    return Math.max(ROAD_TICK_MS, near ? idleFrames.nearMs : idleFrames.farMs);
  }
  // One beat for everything that animates on its own: each used its own 40 ms timer, out of phase with the others, so a
  // still view drew 40 to 50 frames a second instead of 25. Vehicles move on every beat (ROAD_TICK_MS); the scenery
  // beat is a beat at the idle interval, so both always fall on the same frames.
  let lastBeat = -Infinity, lastScenery = -Infinity;
  renderer.setAnimationLoop(time => {
    clock?.tick(time);
    const beat = time - lastBeat >= ROAD_TICK_MS - 4;  // a few ms of slack: frames arrive at the display's own rate
    if (beat) lastBeat = time;
    const scenery = beat && time - lastScenery >= frameInterval(time) - 4;
    if (scenery) lastScenery = time;
    if (scenery && aquatic.water?.tick(time, camera, 0)) render();
    if (scenery && aquatic.fountains?.tick(time, camera, 0)) render();
    const yard=fleetPreview?.tick(time);
    let moved=false, trafficChanged=false;
    // Commit both fleets together; a newly available bus pose also invalidates
    // the car layout when the clock is paused.
    if(!yard && beat){
      lastRoadFrame=time;
      const t0=roadCost?performance.now():0;
      moved=Boolean(scheduled?.tick(time));
      const t1=roadCost?performance.now():0;
      trafficChanged=traffic?.(time,moved);
      if(roadCost){roadCost.transitMs+=t1-t0;roadCost.trafficMs+=performance.now()-t1;roadCost.ticks++;}
      if(trafficChanged || moved)render();
    }
    ride?.frame(time);
    refreshMoving(time);
    perf?.tick(time);
    journey?.paint(time,sunVector.y<0);
    controls.update();
    const movingView = cameraMoved && !perfFlags.shots && !yard;
    if (measureMotion) motion.frame(time, cameraMoved && !document.hidden && !introRun?.active());
    cameraMoved = false;
    updateHaze();
    // Shadow-casting vehicles: the staged fleet display keeps cascade 0 live; scheduled transit re-renders
    // it on the frames a bus moved, appeared or left, and cascade 1 on a later frame while a moved bus is
    // in cascade 1's share (cascades.js setTransit). Buses dwelling at stops cost nothing.
    if (!yard) cascades.setMoving(Boolean(fleetPreview?.present()));
    const transitBodies = scheduled?.footprints();
    if (!yard && transitBodies && transitBodies !== lastTransitBodies) {
      lastTransitBodies = transitBodies;
      if (cascades.setTransit(transitBodies)) cascades.markMoved();
    }
    // A shadow cascade left for a later frame (cascades.js) is drawn on the next beat, not on a frame of its own.
    // Captures (no idleFrames) keep one cascade per frame, which settleShadows waits for.
    if (cascades.pending() && (beat || !idleFrames)) dirty = true;  // vehicle shadows: the vehicles' beat
    const postcard=window.__postcard?.player;
    if (!shadersReady) return;
    if (postcard) dirty=true;
    if (scenery && streaming.animating?.()) dirty = true;  // HLOD cross-fade or a lamp field blending in
    if (massing?.animating()) dirty = true;  // a building arriving (?arrive, massing-arrive.js)
    if (introRun?.active()) dirty = true;  // the opening sequence (intro.js)
    for (const box of streaming.fadingBoxes?.() ?? []) { cascades.invalidateBox(box); dirty = true; }  // fading shadows (3.1)
    if (farTraffic) farTraffic.group.visible=traffic.enabled();
    if (farTraffic?.group.visible && farTraffic.frame(camera, clock?.seconds() ?? 43200, sunVector, renderer.domElement.height, time,
      clock?.speed ?? 0) && scenery) { lastFarFrame = time; dirty = true; }
    if (flights && !yard && (dirty || beat && !clock.paused)) {
      flights.setInJourney(Boolean(journey?.active()));
      try { if(!journey?.active() && flights.frame(camera,clock.localSeconds(),sunVector.y<0,clock.serviceDate())) dirty=true; }
      catch(error) { disableFlights(error); }
    }
    // Let a stationary view shed hidden tiles after their grace period, even with the clock stopped.
    if (secrets?.animate(time)) dirty=true;
    if (visitEffect && visitEffect(controls.target, yard || introRun?.active() || !showBuildings.checked, time) === false) visitEffect = null;
    if (!dirty && !continuous && (yard || !streaming.manager.releaseDue())) return;
    if (!yard) {
      traffic?.present(time);
      // The opening sequence serves the tile loader its home view (intro.js streamView); the shot camera reaches
      // the base ground with its own depth range.
      const introView = introRun?.streamView?.();
      if (introView) {
        streaming.frame(introView.camera, introView.target, viewRadius(introView.distance));
        const far = Math.max(introView.camera.far, base ? base.farthest(camera.position) * 1.02 : 0);
        if (camera.far !== far || camera.near !== 2) { camera.near = 2; camera.far = far; camera.updateProjectionMatrix(); }
      } else streaming.frame(camera, controls.target, loadRadius(), surveyMode ? null : controls.flightGoal());
      base?.frame(camera, camera.position.distanceTo(controls.target), {target: controls.target});
      nearGround?.update(camera.position);
      massing?.frame(camera, controls.target);
      introRun?.frame();
      sky?.update(scene.background, sunVector);
      model.updateVegetation(camera);
      model.updateThinStreet(camera, thinStreetPixels, renderer.domElement.height);
      model.updateLandmarkDetail(camera, landmarkDetailPixels, renderer.domElement.height);
      cascades.update(camera, movingView && Boolean(trafficChanged || moved));
    }
    secrets?.update(controls.target, yard || introRun?.active() || !showBuildings.checked);
    if (!globalThis.__bisect.has('noDraw')) drawGame(yard);
    framesDrawn++;
    firstFrame();
    nameLabel?.update();
    detailsView?.update();
    hud?.frame(camera.position.distanceTo(controls.target));
    dirty = false;
  });

  const [west, south, east, north] = data.bbox;
  const inside = ({ lon, lat }) => lon >= west && lon <= east && lat >= south && lat <= north;
  const landmarks = (data.landmarks ?? []).filter(inside);
  const streets = (data.street_views ?? []).filter(inside);
  const roads = (data.road_views ?? []).filter(inside);
  const waterways = (data.water_views ?? []).filter(inside);
  if (waterways.length) element('water-panel').hidden = false;
  const baseEducation = base ? data.base?.education_views ?? [] : [];
  const education = [...data.education_views ?? [], ...baseEducation].filter(inside);
  element('education-panel').hidden = !education.length;
  const stations = (data.fuel_views ?? []).filter(inside);
  element('fuel-panel').hidden = !stations.length;
  const fountainViews = (data.fountain_views ?? []).filter(inside);
  element('fountain-panel').hidden = !fountainViews.length && !(aquatic.fountains && summerDate);
  const monuments = (data.monument_views ?? []).filter(inside);
  const pools = {'1': landmarks, monuments, streets, roads: roads.filter(view => !view.comparison), corridors: roads.filter(view => view.comparison)};
  const roadStudy = mode => mode === 'roads' || mode === 'corridors';
  const groups = [
    [landmarks, presetButtons, 'landmark'], [streets, element('street-views'), 'street'],
    [roads, element('road-views'), 'road'], [monuments, element('monument-views'), 'monument'],
    [waterways, element('water-views'), 'water'], [stations, element('fuel-views'), 'fuel station'],
    [education, element('education-views'), 'education'], [fountainViews, element('fountain-views'), 'fountain'],
  ];
  const views = new Map(groups.flatMap(([items]) => items.map(view => [view.id, view])));
  const groupOf = view => groups.find(([items]) => items.includes(view));
  element('monument-panel').hidden = !monuments.length;
  element('street-panel').hidden = !streets.length;
  element('road-panel').hidden = !roads.length;
  element('road-test').hidden = !pools.roads.length;
  element('road-compare').hidden = !pools.corridors.length;
  for (const view of views.values()) {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.view = view.id;
    button.textContent = view.name;
    groupOf(view)[1].append(button);
  }
  const viewButtons = [...document.querySelectorAll('button[data-view]')];
  const approach = document.createElement('button');
  approach.type = 'button';
  approach.hidden = true;
  presetButtons.append(approach);
  let activeKey = surveyMode ? 'overview' : 'home';
  let fromStreet = false;
  let blindMode = '';
  // A shared link starts the camera elsewhere; the first Home returns to the scene's own home view.
  let startHome = sharedCamera ? openingHome(experience, model.project) : null;
  const homePose = () => {
    const {target, distance, azimuth, polar} = startHome ?? experience.home;
    return {target: {x: target.x, y: model.elevation(target.x, target.z), z: target.z}, distance, azimuth, polar};
  };
  // Survey presets jump, as before (captures, blind studies, benchmark); game moves are eased flights.
  const endTarget = new THREE.Vector3(), endPosition = new THREE.Vector3();
  let viewFlight = Promise.resolve(true);
  let surveyFountainBase = null;
  let showSurveyFountainBase = false;
  function showFountainTerrain(view) {
    if (!surveyMode || !data.base || params.get('base') === '0') return;
    showSurveyFountainBase = fountainViews.includes(view) && !data.details?.some(({bbox}) =>
      view.lon >= bbox[0] && view.lat >= bbox[1] && view.lon <= bbox[2] && view.lat <= bbox[3]);
    if (showSurveyFountainBase && !surveyFountainBase) {
      surveyFountainBase = createBaseLayer({manifest: data, baseUrl, frame: streaming.sceneFrame, manager: streaming.manager,
        renderer, scene, labels: globalThis.__bisect.has('noLabels') ? null : element('district-labels'), render});
      if (surveyFountainBase) {
        model.setBaseElevation(surveyFountainBase.elevation);
        // Survey's own base: fountains measure again now and when its heights arrive (a tick may come in between).
        remeasureOnBase(() => aquatic.fountains, surveyFountainBase.ready);
        surveyFountainBase.ready.then(() => {
          surveyFountainBase.group.visible = showSurveyFountainBase;
          if (showSurveyFountainBase) setView(activeKey, false, true);
          render();
        });
      }
    }
    if (surveyFountainBase) surveyFountainBase.group.visible = showSurveyFountainBase;
  }
  function setView(key, useApproach = false, instant = surveyMode) {
    document.body.classList.remove('platform-view');
    showFountainTerrain(views.get(key));
    if (key === 'home') {
      activeKey = 'home';
      fromStreet = false;
      approach.hidden = true;
      setFog(false);
      viewFlight = controls.flyTo(homePose(), {instant});
      for (const button of viewButtons) button.setAttribute('aria-pressed', 'false');
      render();
      return viewFlight;
    }
    const landmark = views.get(key);
    activeKey = landmark ? key : 'overview';
    streaming.require(data.requires_tiles?.[activeKey]);
    fromStreet = Boolean(useApproach && landmark?.approach);
    approach.hidden = !landmark?.approach || Boolean(blindMode && !roadStudy(blindMode));
    approach.textContent = fromStreet ? 'Elevated view' : roads.includes(landmark) ? 'Eye level' : 'Street approach';
    if (surveyMode) {
      controls.maxPolarAngle = Math.PI * (fromStreet || monuments.includes(landmark) ? 0.76 : 0.455);
      controls.minDistance = fromStreet || roads.includes(landmark) || waterways.includes(landmark) ? 3 : (landmark?.camera?.min_distance_m ?? 35);
    }
    const eyeHeight = (fromStreet ? landmark?.approach : landmark?.camera)?.eye_height_m ?? 0;
    setFog(roads.includes(landmark) || waterways.includes(landmark) || fountainViews.includes(landmark), 200 + eyeHeight, 820 + eyeHeight);
    if (landmark) {
      const preset = (fromStreet ? landmark.approach : landmark.camera) ?? {};
      const [x, z] = model.project(preset.look_at ?? [landmark.lon, landmark.lat]);
      const viewElevation = model.monumentDecks.get(landmark.monument_deck) ?? model.roadDecks.get(landmark.deck) ?? model.elevation;
      endTarget.set(x, viewElevation(x, z) + (preset.target_height_m ?? 12), z);
      const aspect = viewport.clientWidth / Math.max(1, viewport.clientHeight);
      if (preset.eye) {
        const [eyeX, eyeZ] = model.project(preset.eye);
        endPosition.set(eyeX, viewElevation(eyeX, eyeZ) + preset.eye_height_m, eyeZ);
      } else {
        const offset = new THREE.Vector3(...(preset.offset ?? [220, 180, 280]));
        endPosition.copy(endTarget).addScaledVector(offset, Math.max(1, 1.05 / aspect));
      }
    } else {
      endTarget.set(0, model.elevation(0, 0), 0);
      const aspect = viewport.clientWidth / viewport.clientHeight || 1;
      const distance = size * (aspect < 1 ? 1.55 : 1.1);
      endPosition.copy(endTarget).add(new THREE.Vector3(distance * 0.55, distance * 0.87, distance * 0.96));
    }
    if (instant) {
      controls.target.copy(endTarget);
      camera.position.copy(endPosition);
      controls.update();
      viewFlight = Promise.resolve(true);
    } else viewFlight = controls.moveTo(endPosition, endTarget);
    for (const button of viewButtons) {
      button.setAttribute('aria-pressed', String(button.dataset.view === activeKey));
      if (button.dataset.view === activeKey && button.parentElement === presetButtons &&
          presetButtons.scrollWidth > presetButtons.clientWidth) {
        const offset = button.getBoundingClientRect().left - presetButtons.getBoundingClientRect().left;
        presetButtons.scrollLeft += offset - (presetButtons.clientWidth - button.offsetWidth) / 2;
      }
    }
    render();
    return viewFlight;
  }
  for (const button of viewButtons) button.addEventListener('click', () => setView(button.dataset.view));
  approach.addEventListener('click', () => setView(activeKey, !fromStreet));
  // Presets wait until the wanted tiles of the new view are built (docs/MUNICIPAL.md).
  // `keepMoved`: the opening view, playable before its far tiles arrive (R8): a camera the player has moved since
  // is not put back.
  let playerMoved = false;
  controls.addEventListener('input', () => { playerMoved = true; });
  async function settleView({keepMoved = false} = {}) {
    await viewFlight;
    if (showSurveyFountainBase) await surveyFountainBase?.ready;
    for (let pass = 0; pass < 4; pass++) {
      // While the opening sequence runs, the loader is served its home view (intro.js streamView), here too.
      const introView = introRun?.streamView?.();
      if (introView) streaming.update(introView.camera, introView.target, viewRadius(introView.distance));
      else streaming.update(camera, controls.target, loadRadius());
      if (streaming.settled()) return;
      await streaming.ready();
      // Re-place the camera on deck and terrain heights that arrived with the tiles.
      // Not while the opening sequence holds the camera (intro.js): it lands on the home view itself.
      if (!(keepMoved && playerMoved) && !introRun?.active()) await setView(activeKey, fromStreet, true);
    }
  }
  // Shadow cascades refresh one per frame (cascades.js): presets for screenshots also wait for the queue.
  async function settleShadows() {
    for (let i = 0; i < 12 && cascades.pending(); i++) await new Promise(resolve => requestAnimationFrame(resolve));
  }
  exposeViewer({views: [...views.values()], ready: async () => { await settleView(); await settleShadows(); },
    setView: async (key, useApproach) => { setView(key, useApproach); await settleView(); await settleShadows(); },
    kindOf: view => groupOf(view)[2],
    vehiclesSettled: () => !fleetPending && (!traffic || traffic.synced?.() !== false) && (!scheduled || scheduled.synced?.() !== false)});
  element('zoom-in').addEventListener('click', () => controls.zoomBy(0.7));
  element('zoom-out').addEventListener('click', () => controls.zoomBy(1 / 0.7));
  // Compass: click turns north up, double-click returns home; the Home key also returns home.
  element('compass').addEventListener('click', () => controls.flyTo({azimuth: 0}));
  const goHome = () => { startHome = null; return setView(surveyMode ? 'overview' : 'home', false, false); };
  element('compass').addEventListener('dblclick', () => { startHome = null; setView(surveyMode ? 'overview' : 'home'); });
  controls.addEventListener('home', goHome);
  element('home-view').addEventListener('click', goHome);
  // Places (hud/places.js): the point a place looks at, in scene metres, with the pose its entry carries.
  const placePose = place => {
    const [x, z] = model.project([place.lon, place.lat]);
    return {target: {x, y: model.elevation(x, z), z}, distance: place.distance ?? 600,
      azimuth: -(place.heading ?? 0) * Math.PI / 180, polar: (place.tilt ?? 55) * Math.PI / 180};
  };
  // Every place is reached by the same eased flight to a three-quarter view of it: from the pose its entry carries
  // (the harness writes it for the experience block's places, places.js derives it from a curated camera).
  const addressPin = element('address-pin');
  const clearPin = () => { addressPin.hidden = true; };
  controls.addEventListener('change', clearPin);
  renderer.domElement.addEventListener('pointerdown', clearPin);
  const goToPlace = async place => {
    clearPin();
    if (place.kind === 'address') selectMesh(null);
    streaming.require(data.requires_tiles?.[place.view]);
    const landed = await controls.flyTo(placePose(place));
    if (landed && place.kind === 'address') {
      addressPin.textContent = place.name;
      addressPin.hidden = false;
    }
    return landed;
  };
  // ?hud=0 leaves the interface out (comparisons and budgets): the city alone, as the HUD finds it.
  if (!surveyMode && params.get('hud') !== '0') {
    hud = createHud({data, params, element, controls, camera, canvas: renderer.domElement, model, streaming, clock, graphics, motion,
      goTo: goToPlace, sceneUrl, requestRender: () => render(), reducedMotion: reducedMotion || perfFlags.shots || perfFlags.bench});
  }
  if (hud && streaming.sceneFrame?.tileSize && citySettings.visitEffect) {
    firstPlayable.then(() => {
      if (discarded) return;
      visitEffect = citySettings.visitEffect({path:new URL(sceneUrl,location.href).pathname,
        model, camera, scene, canvas:renderer.domElement, reducedMotion, requestRender:render});
      if (visitEffect) render();
    });
  }
  if (hud && streaming.sceneFrame?.tileSize && citySettings.discoveries) {
    const load=citySettings.discoveries(new URL(sceneUrl,location.href).pathname);
    if (load) Promise.all([load,import('./hud/secrets.js')]).then(([{profile},{installSecrets}])=>{
      secrets=installSecrets({profile, model, scene, camera, canvas:renderer.domElement, streaming,
        hud:element('hud'), reducedMotion, render});
      render();
    }).catch(error=>console.warn('Collection unavailable',error));
  }
  const ray = new THREE.Raycaster();
  ray.layers.enable(cascades.layer);
  const pointer = new THREE.Vector2();
  // Survey mode keeps its teal outline; the game view's highlight is the interface's own lamp amber (--ui-accent).
  const accent = getComputedStyle(document.documentElement).getPropertyValue('--ui-accent').trim() || '#e9c88a';
  const outlineMaterial = new THREE.LineBasicMaterial({ color: surveyMode ? '#124c48' : accent, toneMapped: false });
  const streetLineMaterial = new THREE.MeshBasicMaterial({ color: accent, toneMapped: false, transparent: true, opacity: .9, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2 });
  registerWarmup('selection outline', () => new THREE.LineSegments(new THREE.BufferGeometry(), outlineMaterial));
  const glowMaterial = surveyMode ? null : createGlowMaterial();
  if (glowMaterial) registerWarmup('selection glow', () => warmGlow(glowMaterial));
  let outlines = [];
  let tinted = [];
  // Game view: the selected thing's name drawn on the map (hud/selection-name.js), until the details card of a later step.
  nameLabel = surveyMode ? null : createSelectionName({element: element('selection-name'), camera, canvas: renderer.domElement});
  let selectedFeature = null, selectedTile = null, selectedKey = null;
  // `pendingName` is what a click found; `nameRequest` waits for the properties file to merge in (a building's name and
  // address live there), then the name is shown by `onDetails`.
  let pendingName = null, nameRequest = null;
  const onDetails = (feature, architecture) => {
    if (!nameRequest || nameRequest.feature !== selectedFeature) return;
    const request = nameRequest;
    nameRequest = null;
    presentName({...request, feature: feature ?? request.feature, architecture: architecture ?? request.architecture});
  };
  let readMoving = null, liveSignature = '', lastInspection = -Infinity;
  function refreshMoving(now) {
    if (!readMoving || now-lastInspection < 250) return;
    lastInspection = now;
    const current = readMoving();
    if (!current) {
      readMoving = null;
      const note = document.createElement('p');
      note.textContent = 'This object has left the view or finished its trip.';
      element('inspection').append(note);
      return;
    }
    const signature = JSON.stringify(current.properties);
    if (signature !== liveSignature) {
      liveSignature = signature;
      updateInspection(current,data.sources ?? []);
      if (!surveyMode) document.dispatchEvent(new CustomEvent('selection-refresh', {detail: {record: current}}));
    }
  }
  document.addEventListener('city-time-change', () => {
    const field = element('inspection').querySelector('[data-building-lighting]');
    if (field && selectedFeature) field.textContent = lightDescription(selectedFeature.properties.buildingLight,field.dataset.buildingLighting === 'windows',selectedFeature.id);
  });
  // Inspector over tiles: the render record is deep-merged with the tile properties file (fetched once).
  function inspectTileFeature(feature, modeledRoof, architecture) {
    const sources = data.sources ?? [];
    if (feature?.properties.hydroId || feature?.properties.kind === 'fountain') return updateInspection(feature,sources);
    const ready = feature || architecture ? streaming.detailsNow(feature, architecture) : {feature, architecture};
    if (ready) {
      updateInspection(ready.feature, sources, modeledRoof, ready.architecture);
      onDetails(ready.feature, ready.architecture);
      return;
    }
    // The render record alone lacks fields the inspector reads (names, sources): wait for the props file.
    const waiting = document.createElement('p');
    waiting.textContent = 'Loading sources…';
    updateInspection(feature,sources,modeledRoof,architecture,true);
    element('inspection').append(waiting);
    clearSelection.hidden = false;
    streaming.details(feature, architecture).then(full => {
      if (selectedFeature === feature) {
        updateInspection(full.feature, sources, modeledRoof, full.architecture);
        onDetails(full.feature, full.architecture);
      }
    }, () => {
      if (selectedFeature !== feature || !waiting.isConnected) return;
      onDetails(feature, architecture);   // the name from the render record alone: its kind, never a placeholder
      waiting.textContent = 'Details could not be loaded. ';
      const retry = document.createElement('button');
      retry.textContent = 'Retry';
      retry.onclick = () => inspectTileFeature(feature,modeledRoof,architecture);
      waiting.append(retry);
    });
  }
  // Merged building batches resolve a hit to its footprint entry; other meshes carry their feature.
  const hasFeature = (mesh, feature) => mesh.userData.feature === feature ||
    Boolean(mesh.userData.entries?.some(entry => entry.feature === feature));
  let pickRevision = 0, selectedOrigin = null;
  const selectionListeners = [];
  selectMesh = (mesh, streetFeature = null, entry = null) => {
    pickRevision++;
    ride?.select(null);
    nameRequest = pendingName;
    pendingName = null;
    selectedKey = null;
    selectedOrigin = null;
    // The previous thing's name and details go at once, also while a building's own name is still being read from its properties
    // file: until then nothing is labelled, never the old thing under the new outline (a later details view read the old one's city line).
    const wasShown = Boolean(nameLabel?.visible);
    nameLabel?.hide();
    if (nameRequest && wasShown && !surveyMode) document.dispatchEvent(new CustomEvent('selection-change', {detail: null}));
    for (const outline of outlines) {
      outline.removeFromParent();
      outline.geometry.dispose();
    }
    outlines = [];
    clearLandmarkHighlight(tinted);
    tinted = [];
    readMoving = null;
    selectedFeature = streetFeature ?? entry?.feature ?? mesh?.userData.feature ?? null;
    selectedTile = streaming.manager.ownerOf(selectedFeature);
    streaming.manager.releaseInspectionLeaf(selectedTile?.key);
    // Landmarks are batched (architecture.js): the selected one (all its material batches), or every shell
    // and facade of a selected overlay building, gets a temporary highlight mesh over its own triangles.
    const architecture = entry?.architecture ?? mesh?.userData.architecture;
    if (architecture) {
      tinted = architecture.overlay
        ? highlightLandmarks(model.buildings, part => part.feature === selectedFeature)
        : entry ? highlightLandmarks(model.selectables, part => part === entry) : highlightLandmarks([mesh], () => true);
    } else if (mesh && selectedFeature && (entry || String(selectedFeature.id).startsWith('building-'))) {
      if (glowMaterial) {
        // Game view: the building itself glows (warm, strongest on the roof) with a thin rim: one mesh and one line set.
        const triangles = [];
        for (const candidate of model.buildings) {
          if (candidate.userData.feature !== selectedFeature) continue;
          candidate.updateWorldMatrix(true, false);
          triangles.push(candidate.geometry.clone().applyMatrix4(candidate.matrixWorld));
        }
        triangles.push(...model.buildingOutlines(selectedFeature));
        if (triangles.length) {
          for (const part of buildGlow(triangles, {accent, material: glowMaterial, rim: outlineMaterial})) {
            scene.add(part);
            outlines.push(part);
          }
        }
        for (const geometry of triangles) geometry.dispose();
      } else {
        for (const candidate of model.buildings) {
          if (candidate.userData.feature !== selectedFeature) continue;
          const outline = new THREE.LineSegments(new THREE.EdgesGeometry(candidate.geometry, 30), outlineMaterial);
          candidate.add(outline);
          outlines.push(outline);
        }
        for (const geometry of model.buildingOutlines(selectedFeature)) {
          const outline = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 30), outlineMaterial);
          geometry.dispose();
          scene.add(outline);
          outlines.push(outline);
        }
      }
    }
    inspectTileFeature(selectedFeature, entry ? entry.modeledRoof : mesh?.userData.modeledRoof, architecture);
    if (!selectedFeature) {
      selectedBox = null;
      nameLabel?.hide();
      if (!surveyMode) document.dispatchEvent(new CustomEvent('selection-change', {detail: null}));
    }
    for (const listener of selectionListeners) listener(selectedFeature);
    render();
  };
  // --- Clicking and hovering. A click is told from a drag by how far the pointer moved and for how long it was down,
  // for mouse, pen and touch alike; a second finger makes the gesture a pinch, never a click.
  let down = null;
  renderer.domElement.addEventListener('pointerdown', event => {
    if (event.button !== 0 && event.pointerType === 'mouse') return;
    if (!event.isPrimary) { if (down) down.multi = true; return; }
    // Capture before the rig cancels the flight. Its promise can settle between event listeners.
    if (cardWalk?.flying) { down = null; return; }
    down = {x: event.clientX, y: event.clientY, at: performance.now(), multi: false};
  }, {capture:true});
  renderer.domElement.addEventListener('pointercancel', () => { down = null; });
  renderer.domElement.addEventListener('pointerup', event => {
    if (!event.isPrimary || (event.button !== 0 && event.pointerType === 'mouse') || !down) return;
    const start = down;
    down = null;
    if (document.body.classList.contains('blind-view') || start.multi) return;
    if (!isClick({dx: event.clientX - start.x, dy: event.clientY - start.y, ms: performance.now() - start.at, pointerType: event.pointerType})) return;
    const bounds = renderer.domElement.getBoundingClientRect();
    pointer.set((event.clientX - bounds.left) / bounds.width * 2 - 1, 1 - (event.clientY - bounds.top) / bounds.height * 2);
    pickAt(pointer.clone(),false,event.pointerType==='touch' ? 11 : 5);
  });
  // Hover (mouse only): it changes only the cursor; nothing is rendered and nothing is selected. A pick costs several
  // milliseconds (the street surfaces are tested triangle by triangle), so it waits for the pointer to pause, runs at most
  // once per frame, and never while a button is down, the camera is moving, or on touch.
  const pickStats = {clicks: 0, hovers: 0, hoverMs: 0, hoverWorst: 0, refines: 0, refineWaits: 0, refineFallbacks: 0};   // refines: clicks on a far tile; waits: its leaf was not drawn when the tiles settled; fallbacks: the refined pick went behind the far surface
  const HOVER_PAUSE_MS = 90;
  let hoverEvent = null, hoverFrame = 0, hoverTimer = 0, hoverCursor = false;
  const setCursor = on => { if (on !== hoverCursor) { hoverCursor = on; renderer.domElement.style.cursor = on ? 'pointer' : ''; } };
  const hoverPick = () => {
    hoverFrame = 0;
    const at = hoverEvent;
    if (!at || at.buttons || controls.busy()) { setCursor(false); return; }
    const started = performance.now();
    const bounds = renderer.domElement.getBoundingClientRect();
    const candidate = gameCandidate(new THREE.Vector2((at.clientX - bounds.left) / bounds.width * 2 - 1, 1 - (at.clientY - bounds.top) / bounds.height * 2), false, true);
    const cost = performance.now() - started;
    pickStats.hovers++; pickStats.hoverMs += cost; pickStats.hoverWorst = Math.max(pickStats.hoverWorst, cost);
    setCursor(Boolean(candidate && !candidate.ground && candidate.type));
  };
  if (!surveyMode) {
    renderer.domElement.addEventListener('pointermove', event => {
      if (event.pointerType !== 'mouse') return;
      if (event.buttons) { setCursor(false); clearTimeout(hoverTimer); return; }
      hoverEvent = event;
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => { if (!hoverFrame) hoverFrame = requestAnimationFrame(hoverPick); }, HOVER_PAUSE_MS);
    });
    renderer.domElement.addEventListener('pointerleave', () => { hoverEvent = null; clearTimeout(hoverTimer); setCursor(false); });
  }

  // What a click or a hover reaches in the game view: only the things `selectableType` names. Ground, grass, unnamed water,
  // street surface without a street name, lamps, trees and other small unnamed things are skipped, as if the ray went
  // through them; the ground itself ends the search (a click on it is a click on empty space). Lamps and trees are not even
  // tested. The records are the ones the tiles already hold: no geometry is copied or kept for picking beyond the BVHs.
  function gameCandidate(position, click, hover = false, refined = false) {
    if (click) ensurePickBVH(pickRoots());  // geometry that appeared since (street space rebuilt, new tiles)
    ray.setFromCamera(position, camera);
    const pickScene = fleetPreview?.yardScene?.() ?? scene;
    const hits = [];
    const dynamicRoots = pickScene.children.filter(node => node.userData.inspectMoving && visibleObject(node));
    for (const hit of ray.intersectObjects(dynamicRoots, true)) {
      if (!visibleObject(hit.object)) continue;
      const moving = movingFeature(hit), record = moving?.read();
      if (record && selectableType(null, null, record)) {
        let root = hit.object;
        while (root && !root.userData.inspectMoving) root = root.parent;
        hits.push({hit, moving, record, type: 'vehicle', root});
        break;
      }
    }
    if (pickScene === scene) {
      const meshes = [...model.selectables, ...(aquatic.water?.pickable ?? []), ...(aquatic.fountains?.pickable ?? [])].filter(visibleObject);
      for (const hit of ray.intersectObjects(meshes, false)) {
        const owner = hit.object.userData;
        const entry = owner.entryAt?.(hit), feature = entry?.feature || owner.feature || owner.featureAt?.(hit);
        if (feature) {
          const architecture = entry?.architecture ?? owner.architecture, type = selectableType(feature, architecture);
          if (type) { hits.push({hit, feature, entry, mesh: hit.object, type, architecture}); break; }
          continue;
        }
        if (owner.lightingReceiver === 'ground') { hits.push({hit, ground: true}); break; }
      }
      const street = ray.intersectObjects(model.streetSpace.children.filter(mesh => mesh.name !== 'stopGlow' && visibleObject(mesh)), true)
        .find(hit => {
          const feature = model.streetFeatureForHit(hit);
          return visibleObject(hit.object) && feature && selectableType(feature) && !(refined && feature.inspectionLeaf);
        });
      if (street) { const feature = model.streetFeatureForHit(street); hits.push({hit: street, feature, type: selectableType(feature)}); }
    }
    if (!hover && !refined && pickScene === scene && streaming.manager.hlod) {
      const distant = streaming.manager.distantHit(ray);
      if (distant) hits.push(distant);
    }
    return hits.sort((a, b) => a.hit.distance - b.hit.distance)[0] ?? null;
  }

  const here = new THREE.Vector3();
  const STOP_ROOF_M = 3.2;   // the shelter's roof and the stop sign stand about this high over the kerb
  // The roof of a building: the centre of its footprint at the height of its tallest part, a metre above.
  function roofAnchor(feature, architecture, fallback) {
    const footprint = footprintsOf([feature], point => model.project(point)).sort((a, b) => b.area - a.area)[0];
    if (!footprint) return fallback.clone();
    const [x, z] = roofCentre(footprint.ring);
    const top = Math.max(footprint.height, tallestPart(architecture ? [architecture] : [], footprint.id));
    return new THREE.Vector3(x, model.elevation(x, z) + top + 1, z);
  }
  // The tallest part of the modelled geometry of a building (a dome, a tower, a portico), metres above the ground; 0 where it is a plain
  // extrusion of its mapped height. The details leave out an estimated height that this contradicts.
  function modelledTop(feature, architecture) {
    if (!architecture) return 0;
    const footprint = footprintsOf([feature], point => model.project(point)).sort((a, b) => b.area - a.area)[0];
    return footprint ? Math.max(footprint.height, tallestPart([architecture], footprint.id)) : 0;
  }
  // A street's line, in scene metres, from its feature.
  const streetLine = feature => feature?.geometry?.type === 'LineString' ? feature.geometry.coordinates.map(point => model.project(point)) : null;
  // The whole street the click is on: every piece of the same name within `reach` metres of the click, as one thin ribbon
  // along its centreline, a single mesh (a street is many mapped ways). Bridges keep their label only: the terrain's height
  // is not their deck.
  function highlightStreet(feature, point, level, reach = 450, half = .42) {
    const name = feature.properties.name, positions = [];
    const keep = (x, z) => Math.hypot(x - point.x, z - point.z) <= reach;
    for (const record of streaming.manager.records.values()) {
      if (record.state !== 'built') continue;
      for (const f of record.render?.geography ?? []) {
        const p = f.properties;
        if (f.geometry?.type !== 'LineString' || p.name !== name || (p.kind !== 'road' && p.kind !== 'path') || p.bridge) continue;
        const line = f.geometry.coordinates.map(c => model.project(c));
        if (!line.some(([x, z]) => keep(x, z))) continue;
        for (let i = 0; i < line.length - 1; i++) {
          const [x0, z0] = line[i], [x1, z1] = line[i + 1], length = Math.hypot(x1 - x0, z1 - z0);
          if (length < .01) continue;
          const nx = -(z1 - z0) / length * half, nz = (x1 - x0) / length * half;
          const y0 = model.elevation(x0, z0) + level, y1 = model.elevation(x1, z1) + level;
          positions.push(x0 - nx, y0, z0 - nz, x0 + nx, y0, z0 + nz, x1 + nx, y1, z1 + nz, x0 - nx, y0, z0 - nz, x1 + nx, y1, z1 + nz, x1 - nx, y1, z1 - nz);
        }
      }
    }
    if (!positions.length) return;
    const geometry = new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const highlight = new THREE.Mesh(geometry, streetLineMaterial);
    highlight.frustumCulled = false;
    highlight.renderOrder = 2;
    highlight.raycast = () => {};
    scene.add(highlight);
    outlines.push(highlight);
  }
  function presentName({type, feature, architecture, hit, record, root, returnCard}) {
    const description = describeSelection(type, feature, architecture, record);
    if (!description || !nameLabel) return;
    const modelTop = type === 'building' ? modelledTop(feature, architecture) : 0;
    const show = {title: description.title, subtitle: description.subtitle, detail: description.detail, type: description.family, mode: 'leader', anchor: hit.point};
    if (type === 'building') {
      // The name stands on the roof; where the roof's centre is off the screen (a big building seen close up) it stands on the
      // point that was clicked, which is always on the screen.
      const roof = roofAnchor(feature, architecture, hit.point), clicked = hit.point.clone(), probe = new THREE.Vector3();
      show.anchor = () => { probe.copy(roof).project(camera); return probe.z < 1 && Math.abs(probe.x) < .94 && Math.abs(probe.y) < .94 ? roof : clicked; };
    }
    else if (type === 'street') {
      const line = streetLine(feature), near = line && nearestOnLine(line, [hit.point.x, hit.point.z]);
      if (near && near.distance < 40) {
        show.mode = 'along';
        show.anchor = new THREE.Vector3(near.x, hit.point.y + .5, near.z);
        show.along = [new THREE.Vector3(near.x - near.dx * 6, hit.point.y + .5, near.z - near.dz * 6), new THREE.Vector3(near.x + near.dx * 6, hit.point.y + .5, near.z + near.dz * 6)];
        if (!feature.properties.bridge) highlightStreet(feature, hit.point, .6);
      }
    } else if (type === 'stop') {
      // The marker stands on the shelter or the sign of the stop itself (its own frame), not on whatever part was under the click:
      // a shelter seen through the trees would otherwise be marked on the tree beside it.
      const frame = model.streetSpace.userData.stopFrames?.get(feature.id);
      if (frame) show.anchor = new THREE.Vector3(frame.x, model.elevation(frame.x, frame.z) + STOP_ROOF_M, frame.z);
    } else if (type === 'vehicle' && ride && record?.id?.startsWith('trip-')) {
      show.anchor = ride.anchor;
      show.onGone = () => selectMesh(null);
    } else if (type === 'vehicle' && root) {
      // The name follows the vehicle: its position each frame, and the height of its roof from when it was clicked.
      const top = new THREE.Box3().setFromObject(root), rise = Math.max(2.5, top.max.y - root.getWorldPosition(here).y) + .6;
      show.anchor = () => (root.parent && visibleObject(root) ? root.getWorldPosition(here).setY(here.y + rise) : null);
      show.onGone = () => selectMesh(null);
    }
    selectedOrigin = {id:feature.id, type, tile:selectedTile?.key ?? feature.inspectionLeaf, point:hit.point.toArray()};
    selectedBox = thingWorldBox(type, feature, architecture, show.anchor, root);
    nameLabel.show(show);
    document.dispatchEvent(new CustomEvent('selection-change', {detail: {id: feature?.id ?? record?.id ?? null, type: description.family, title: description.title, subtitle: description.subtitle, detail: description.detail, official: description.official, feature, record, architecture, modelTop, returnCard}}));
    render();
  }
  // Names the properties file completes: a building's name and address, a monument's name.
  const needsDetails = new Set(['building', 'monument']);
  // The selected thing in the world, so that the details block can stand clear of it on the screen: a building's footprint from the ground
  // to its tallest part, a vehicle's body around its moving position, a small box around anything else.
  let selectedBox = null;
  function thingWorldBox(type, feature, architecture, anchor, root) {
    if (type === 'building') {
      const prints = footprintsOf([feature], point => model.project(point));
      if (prints.length) {
        // The footprint's own corners at the ground and at the top (not a world-axis box: a long block standing diagonally would swell
        // to a square on the screen). At most 48 corners per footprint.
        const ring = prints.flatMap(fp => { const step = Math.max(1, Math.ceil(fp.ring.length / 48)); return fp.ring.filter((_, i) => i % step === 0); });
        let cx = 0, cz = 0;
        for (const [x, z] of ring) { cx += x; cz += z; }
        const ground = model.elevation(cx / ring.length, cz / ring.length);
        const top = ground + Math.max(3, Math.max(...prints.map(fp => fp.height), tallestPart(architecture ? [architecture] : [], prints[0].id)));
        const points = new Float32Array(ring.length * 6);
        ring.forEach(([x, z], i) => points.set([x, ground, z, x, top, z], i * 6));
        return {points};
      }
    }
    if (type === 'vehicle' && anchor === ride?.anchor) {
      const box = new THREE.Box3();
      return () => { const p=anchor(); if (!p) return null; box.min.set(p.x-6,p.y-4,p.z-6); box.max.set(p.x+6,p.y,p.z+6); return box; };
    }
    if (type === 'vehicle' && root) {
      const box = new THREE.Box3(), at = new THREE.Vector3();
      return () => { if (!root.parent) return null; root.getWorldPosition(at); box.min.set(at.x - 6, at.y, at.z - 6); box.max.set(at.x + 6, at.y + 4, at.z + 6); return box; };
    }
    const point = typeof anchor === 'function' ? null : anchor;
    if (!point) return null;
    return new THREE.Box3(new THREE.Vector3(point.x - 3, point.y - 4, point.z - 3), new THREE.Vector3(point.x + 3, point.y + 1, point.z + 3));
  }
  // Its screen box (CSS px of the canvas), from the footprint corners (or the eight box corners); null when a corner is behind the camera. Projections only, no layout.
  const corner = new THREE.Vector3(), canvasSize = new THREE.Vector2();
  function thingScreenBox() {
    const box = typeof selectedBox === 'function' ? selectedBox() : selectedBox;
    if (!box) return null;
    renderer.getSize(canvasSize);
    let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
    const points = box.points, count = points ? points.length / 3 : 8;
    for (let i = 0; i < count; i++) {
      if (points) corner.fromArray(points, i * 3).project(camera);
      else corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z).project(camera);
      if (corner.z >= 1) return null;
      const x = (corner.x + 1) / 2 * canvasSize.x, y = (1 - corner.y) / 2 * canvasSize.y;
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
    }
    return {left, right, top, bottom};
  }
  function anchorScreen() { renderer.getSize(canvasSize); return nameLabel?.screen(canvasSize.x, canvasSize.y) ?? null; }

  async function pickAt(position,refined,padding) {
    if (!surveyMode) return pickInGame(position, refined, null, padding);
    if (!refined && flights?.pick(position,camera,renderer.domElement,padding)) { selectMesh(null); return; }
    const revision = ++pickRevision;
    ensurePickBVH(pickRoots());  // geometry that appeared since (street space rebuilt, new tiles)
    ray.setFromCamera(position, camera);
    const pickScene = fleetPreview?.yardScene?.() ?? scene;
    const dynamicRoots = pickScene.children.filter(node => node.userData.inspectMoving && visibleObject(node));
    const dynamicHit = ray.intersectObjects(dynamicRoots,true).find(hit => visibleObject(hit.object) && movingFeature(hit));
    const hits = [];
    if (dynamicHit) hits.push({hit:dynamicHit,moving:movingFeature(dynamicHit)});
    if (pickScene === scene) {
      const meshes = [...model.selectables,...(aquatic.water?.pickable ?? []), ...(aquatic.fountains?.pickable ?? [])].filter(visibleObject);
      for (const hit of ray.intersectObjects(meshes,false)) {
        const owner = hit.object.userData;
        const entry = owner.entryAt?.(hit), feature = entry?.feature || owner.feature || owner.featureAt?.(hit);
        if (feature) { hits.push({hit,feature,entry,mesh:hit.object}); break; }
        if (owner.lightingReceiver === 'ground') {hits.push({hit});break;}
      }
      const street = ray.intersectObjects([...lighting.meshes,...model.streetSpace.children].filter(mesh=>mesh.name !== 'stopGlow' && visibleObject(mesh)),true)
        .find(hit => {
          const feature = model.streetFeatureForHit(hit);
          return visibleObject(hit.object) && feature && !(refined && feature.inspectionLeaf);
        });
      const tree = model.pickVegetation(ray);
      for (const hit of [street,tree]) if (hit) hits.push({hit,feature:model.streetFeatureForHit(hit)});
    }
    if (!refined && pickScene === scene && streaming.manager.hlod) {
      const distant = streaming.manager.distantHit(ray);
      if (distant) hits.push(distant);
    }
    const chosen = hits.sort((a,b) => a.hit.distance-b.hit.distance)[0];
    const leaf = chosen?.refine || chosen?.feature?.inspectionLeaf;
    if (leaf && !refined) {
      const view = camera.matrixWorld.clone();
      streaming.manager.inspectLeaf(leaf);
      streaming.update(camera,controls.target,loadRadius());
      await streaming.ready();
      if (revision === pickRevision && camera.matrixWorld.equals(view)) await pickAt(position,true);
      return;
    }
    selectMesh(chosen?.mesh ?? null, chosen?.moving?.read() ?? chosen?.feature ?? null, chosen?.entry);
    if (chosen?.moving) {
      readMoving = chosen.moving.read;
      liveSignature = '';
    }
  }
  // The game view's click: the same refinement of far tiles, then only what is selectable. One pick per click.
  // A click on a far (HLOD parent) surface asks for the leaf tile under it and picks again there. `streaming.ready()` can settle without that
  // leaf drawn (a tile held back at the memory ceiling counts as settled; a leaf outside the load radius is not wanted at all), and the
  // refined pick leaves out far surfaces, so it used to pass through the building the parent showed and select what lies behind it (a street
  // beyond the cathedral) while the first tiles and the facts were loading. Now the leaf itself is awaited (bounded), and a refined pick that
  // lands clearly behind the far surface resolves to what that surface is: the click selects what is drawn at the pixel, loaded or not.
  const REFINE_WAIT_MS = 4000, BEHIND_M = 12;
  const withinMs = (promise, ms) => Promise.race([promise, new Promise(resolve => setTimeout(resolve, ms))]);
  function distantCandidate(far) {
    const owner = far?.hit?.object?.userData;
    if (!owner) return null;
    const entry = owner.entryAt?.(far.hit), feature = entry?.feature || owner.feature || owner.featureAt?.(far.hit);
    const architecture = entry?.architecture ?? owner.architecture, type = feature ? selectableType(feature, architecture) : null;
    return type ? {hit: far.hit, feature, entry, mesh: far.hit.object, type, architecture, distant: true} : null;
  }
  function assistedPick(position, padding, chosen) {
    // Do not steal a direct hit on a building, stop or another vehicle.
    if (!padding || !scheduled || chosen && !chosen.ground && chosen.type !== 'street' && chosen.type !== 'bridge') return null;
    const canvas=renderer.domElement;
    const near=nearbyTransit(scheduled.footprints(), camera, position, canvas.clientWidth, canvas.clientHeight, padding);
    if (!near) return null;
    const distance=camera.position.distanceTo(near.point);
    const sight=new THREE.Raycaster(camera.position,near.point.clone().sub(camera.position).normalize(),0,distance-.5);
    if (sight.intersectObjects(model.selectables.filter(visibleObject),false).length) return null;
    const moving={read:()=>scheduled.readTrip(near.id)};
    return moving.read() ? {type:'vehicle', moving, hit:{point:near.point,distance}} : null;
  }

  async function pickInGame(position, refined, far = null, padding = 0) {
    const revision = ++pickRevision;
    if (!refined) pickStats.clicks++;
    let chosen = gameCandidate(position, true, false, refined);
    if (!refined && flights?.pick(position,camera,renderer.domElement,padding,chosen?.hit?.distance)) {
      if (selectedFeature) selectMesh(null);
      return;
    }
    if (!refined && secrets?.pick(position,padding,chosen)) {
      if (selectedFeature) selectMesh(null);
      goalsApi?.complete('select');
      return;
    }
    chosen = assistedPick(position, padding, chosen) ?? chosen;
    const leaf = chosen?.refine || chosen?.feature?.inspectionLeaf;
    if (leaf && !refined) {
      const view = camera.matrixWorld.clone();
      pickStats.refines++;
      streaming.manager.inspectLeaf(leaf);
      streaming.update(camera,controls.target,loadRadius());
      await streaming.ready();
      const record = streaming.manager.records.get(leaf);
      if (record && !(record.state === 'built' && record.displayed)) {
        pickStats.refineWaits++;
        const built = streaming.manager.whenBuilt?.([leaf]);
        if (built) await withinMs(built, REFINE_WAIT_MS);
      }
      if (revision === pickRevision && camera.matrixWorld.equals(view)) await pickInGame(position, true, chosen.refine ? chosen : null, padding);
      return;
    }
    // The refined pick went through the far surface (nothing there yet, or only what lies behind it): the far surface's own thing is chosen.
    if (refined && far && (!chosen || chosen.ground || !chosen.type || chosen.hit.distance > far.hit.distance + BEHIND_M)) {
      pickStats.refineFallbacks++;
      chosen = distantCandidate(far) ?? (chosen && chosen.hit.distance > far.hit.distance + BEHIND_M ? null : chosen);
    }
    // Empty space: the ground, something unnamed, nothing at all.
    if (!chosen || chosen.ground || !chosen.type) {
      if (journey?.pick(position,renderer.domElement)) return;
      if (selectedFeature) selectMesh(null);
      return;
    }
    // A garage, a shed, a footprint under 60 m²: the facts flag it as an outbuilding and it is empty space too. The tile's facts are
    // loaded first (once per tile; the camera has already asked for the tiles around it).
    if (chosen.type === 'building' && !chosen.moving && facts.available) {
      await facts.manifest();
      const cell = tileCellOf(chosen.feature);
      if (cell) {
        if (!facts.settled(cell)) await Promise.all(facts.around.map(([dc, dr]) => facts.tile(cell[0] + dc, cell[1] + dr)));
        if (revision !== pickRevision) return;
        if (outbuildingIn(cell, chosen.feature)) { if (selectedFeature) selectMesh(null); return; }
      }
    }
    selectCandidate(chosen);
    goalsApi?.complete('select');
  }
  function selectCandidate(chosen, returnCard) {
    const record = chosen.moving?.read() ?? null, feature = record ?? chosen.feature;
    const key = record ? `vehicle:${record.id}` : String(chosen.feature.id);
    if (key === selectedKey && selectedFeature) { selectMesh(null); return; }   // a second click on the same thing
    const info = {type: chosen.type, feature, architecture: chosen.architecture, hit: chosen.hit, record, root: chosen.root, returnCard};
    if (needsDetails.has(chosen.type) && !record) pendingName = info;
    selectMesh(chosen.mesh ?? null, feature, chosen.entry);
    selectedKey = key;
    if (record?.id?.startsWith('trip-')) ride?.select(record.id.slice(5));
    if (record) { readMoving = chosen.moving.read; liveSignature = ''; }
    if (!needsDetails.has(chosen.type) || record) presentName(info);
  }

  // --- Details: the column that opens from the name (hud/details.js, hud/details-kinds.js; game/README.md, section 4).
  let transitLookup = null;
  const lookupOf = () => transitLookup ??= scheduled?.index?.data ? createTransitLookup(scheduled.index.data) : null;
  // The facts bundle (hud/facts.js, docs/MUNICIPAL.md): found from the scene manifest (`facts.file`) or `?facts=<manifest url>`; the
  // scene stays the source only for what is live (next departures, a bus's next stop and state).
  const facts = createFacts({fetchJson: fetchFactsJson, keep: 16});
  const factsUrl = params.get('facts') || (data.facts?.file ? new URL(data.facts.file, new URL(baseUrl, location.href)).href : null);
  const fc = {city: null, sources: null, routes: null, serviceDate: null};
  const once = name => (fc[name] ? Promise.resolve(fc[name]) : (facts[name]?.() ?? Promise.resolve(null)).then(v => { fc[name] = v; return v; }));
  const onceManifest = () => (fc.serviceDate ? Promise.resolve() : facts.manifest().then(m => { fc.serviceDate = m?.service_date ?? null; }));
  if (!surveyMode && facts.open(factsUrl)) { once('city'); once('sources'); onceManifest(); }
  // The facts tile (column, row) of a feature: the middle of its bounding box on the bundle's own grid.
  function tileCellOf(feature) {
    const bounds = [Infinity, Infinity, -Infinity, -Infinity];
    const walk = c => { if (typeof c[0] === 'number') { bounds[0] = Math.min(bounds[0], c[0]); bounds[1] = Math.min(bounds[1], c[1]); bounds[2] = Math.max(bounds[2], c[0]); bounds[3] = Math.max(bounds[3], c[1]); } else for (const x of c) walk(x); };
    if (feature?.geometry?.coordinates) walk(feature.geometry.coordinates);
    return Number.isFinite(bounds[0]) ? facts.cellOf((bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2) : null;
  }
  const outbuildingIn = (cell, feature) => Boolean(cell && facts.thing(cell, feature.id)?.outbuilding);
  // What the description of a kind needs beyond the feature's own attributes: the facts of its tile, the timetable, the clock.
  function enrichDetails(sel) {
    const env = {id: sel.id, seconds: clock.seconds(), serviceDate: fc.serviceDate, city: fc.city, sources: fc.sources, cityName: facts.cityName() ?? String(data.title ?? '').replace(/\s+street atlas$/i, '')};
    // A timetable can change independently of the optional facts archive.
    if (!facts.available && sel.type !== 'stop' && sel.type !== 'vehicle') return env;
    env.serviceDate = scheduled?.index?.data.date ?? fc.serviceDate;
    const point = selectedOrigin?.point;
    if (point) env.origin = model.unproject?.(point[0], point[2]);
    const pending = [];
    if (facts.available) {
      if (!fc.city) pending.push(once('city'));
      if (!fc.sources) pending.push(once('sources'));
      if (!fc.serviceDate) { pending.push(onceManifest()); env.ready = Promise.all(pending); return env; }
    }
    const feature = sel.record ?? sel.feature, props = feature?.properties ?? {};
    // The routes file serves the busiest-route line of the transit pools and a bus's own route.
    if (facts.available && (sel.type === 'vehicle' || sel.type === 'stop') && !fc.routes) pending.push(once('routes'));
    env.routes = fc.routes;
    if (sel.type === 'vehicle') {
      const rows = props.inspectionRows ?? {}, ref = rows.Route, mode = props.kind;
      env.route = Object.values(fc.routes ?? {}).find(r => r?.ref?.value === ref && r?.mode?.value === mode) ?? null;
      const lookup = lookupOf(), trip = scheduled?.index?.byId?.get(String(feature?.id ?? '').replace(/^trip-/, ''));
      let nextTime = null;
      if (trip && props.nextStopId) {
        const stops = scheduled.index.data.patterns[trip[4]]?.stops ?? [], now = env.seconds;
        const at = stops.map((id, i) => [id, trip[5][i * 2]]).filter(([id]) => id === props.nextStopId).map(([, t]) => t);
        const delay = scheduled.live?.delayOf(trip[0])?.delay;
        const format = serviceTimeText(scheduled.index.data);
        const arrival = at.find(t => t + (delay ?? 0) >= now - 60) ?? at[0];
        if (at.length) nextTime = format(arrival + (delay ?? 0));
        env.predicted = Number.isFinite(delay);
        const observed=scheduled.live?.observedAt?.(trip[0]);
        const zone=scheduled.index.data.serviceTimeZone;
        if (zone && Number.isFinite(observed)) env.observedTime=new Intl.DateTimeFormat('en-GB',
          {timeZone:zone, hourCycle:'h23', hour:'2-digit', minute:'2-digit', second:'2-digit'}).format(observed*1000);
      }
      env.live = {nextStop: rows['Next stop'], nextStopId: props.nextStopId, nextTime, mode, ref};
      env.nextStopSelectable = Boolean(props.nextStopId && lookup && platformOf(props.nextStopId));
    } else {
      const cell = facts.available && tileCellOf(sel.feature);
      if (cell) {
        if (!facts.settled(cell)) for (const [dc, dr] of facts.around) pending.push(facts.tile(cell[0] + dc, cell[1] + dr));
        env.thing = facts.thing(cell, sel.feature.id);
        env.card = facts.card(cell, sel.feature.id);
        if (env.card?.ride) env.cardStop = lookupOf()?.stop(env.card.ride[2]);
        const start = env.thing?.nearest_stop?.value?.stop;
        const stop = start && lookupOf()?.stop(start);
        if (stop) env.fromAction = {do:'visit', lon:stop[1], lat:stop[2], distance:85};
        env.street = sel.type === 'street' ? facts.street(cell, null, props.name) : (env.thing?.street?.value ? facts.street(cell, env.thing.street.value.key, env.thing.street.value.name) : null);
      }
      if (sel.type === 'stop') {
        const lookup = lookupOf(), at = sel.feature?.geometry?.coordinates, name = props.name;
        const platformId = lookup?.indexed ? lookup.platformStop(sel.feature)
          : props.gtfsId ?? env.thing?.stop?.value?.stop;
        // Live delays (transit-live.js) give predicted times on the board while the feed is fresh and the clock live.
        const delayOf = scheduled?.live ? id => scheduled.live.delayOf(id) : null;
        if (lookup && (platformId != null || (!lookup.indexed && name)) && Array.isArray(at)) env.transit = lookup.atStop(name, at[0], at[1], env.seconds, 4, platformId, delayOf);
      }
    }
    if (fc.city?.cards && (sel.type === 'vehicle' || sel.type === 'stop')) {
      const ride = sel.type === 'vehicle' ? String(feature?.id ?? '').replace(/^trip-/, '') : env.transit?.next?.[0]?.tripId;
      const index = scheduled?.index, trip = ride && index?.byId?.get(ride);
      if (trip) env.journey = index.data.patterns[trip[4]].stops.map((id, i) => {
        const [name, lon, lat] = index.data.stops[id] ?? [];
        return {id, name, at:trip[5][i * 2], departure:trip[5][i * 2 + 1],
          action: name ? {do:'visit', lon, lat, distance:85} : null};
      });
    }
    if (pending.length) env.ready = Promise.all(pending);
    return env;
  }
  // A route on the map: its shape as one thin ribbon in the selection's amber, replaced by the next one, gone with the selection.
  function highlightRoute(shapes) {
    const lookup = lookupOf();
    if (!lookup) return;
    for (const old of outlines.filter(o => o.userData.route)) { old.removeFromParent(); old.geometry.dispose(); outlines.splice(outlines.indexOf(old), 1); }
    const positions = [], half = .6;
    for (const key of shapes ?? []) {
      const line = (lookup.shape(key) ?? []).map(([lon, lat]) => model.project([lon, lat]));
      for (let i = 0; i < line.length - 1; i++) {
        const [x0, z0] = line[i], [x1, z1] = line[i + 1], length = Math.hypot(x1 - x0, z1 - z0);
        if (length < .01) continue;
        const nx = -(z1 - z0) / length * half, nz = (x1 - x0) / length * half;
        const y0 = model.elevation(x0, z0) + .7, y1 = model.elevation(x1, z1) + .7;
        positions.push(x0 - nx, y0, z0 - nz, x0 + nx, y0, z0 + nz, x1 + nx, y1, z1 + nz, x0 - nx, y0, z0 - nz, x1 + nx, y1, z1 + nz, x1 - nx, y1, z1 - nz);
      }
    }
    if (!positions.length) return;
    const mesh = new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(positions, 3)), streetLineMaterial);
    mesh.frustumCulled = false; mesh.renderOrder = 2; mesh.raycast = () => {}; mesh.userData.route = true;
    scene.add(mesh);
    outlines.push(mesh);
    render();
  }
  // The mapped platform that is a stop of the timetable, with its frame, if its tile is loaded; null otherwise.
  function platformOf(id) {
    const feature = lookupOf()?.platformForStop(id, sceneFeatures('geography').filter(f => f.properties.platformVersion));
    const frame = feature && model.streetSpace.userData.stopFrames?.get(feature.id);
    return frame ? {feature, frame} : null;
  }
  // A stop of the timetable selected on the map.
  function selectTimetableStop(id) {
    const found = platformOf(id);
    if (!found) return false;
    const {feature, frame} = found;
    selectMesh(null, feature, null);
    selectedKey = String(feature.id);
    presentName({type: 'stop', feature, architecture: null, hit: {point: new THREE.Vector3(frame.x, model.elevation(frame.x, frame.z) + STOP_ROOF_M, frame.z)}, record: null, root: null});
    return true;
  }
  // The details block must not cover what is selected: when it cannot stand clear (details-place.js), the camera eases the thing's anchor to
  // the screen point the block asks for (once per opening, never per frame).
  const groundPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0), groundA = new THREE.Vector3(), groundB = new THREE.Vector3();
  function easeAnchorTo(want) {
    // A zoom-out first (the phone's sheet, a thing taller than the room above it): the same target, a longer distance.
    if (want?.zoom) return controls.flyTo({distance: controls.pose().distance * want.zoom}, {instant: reducedMotion || perfFlags.shots || perfFlags.bench});
    const spot = anchorScreen();
    if (!spot || !want) return;
    renderer.getSize(canvasSize);
    const W = canvasSize.x, H = canvasSize.y;
    groundPlane.constant = -spot.world.y;
    const at = (x, y, out) => { ray.setFromCamera(new THREE.Vector2(x / W * 2 - 1, 1 - y / H * 2), camera); return ray.ray.intersectPlane(groundPlane, out); };
    const from = at(spot.x, spot.y, groundA), to = at(want.x, want.y, groundB);
    if (!from || !to) return;
    const t = controls.target;
    return controls.flyTo({target: {x: t.x + from.x - to.x, y: t.y, z: t.z + from.z - to.z}}, {instant: reducedMotion || perfFlags.shots || perfFlags.bench});
  }
  // The facts of the tile under the camera and its neighbours, a moment after the camera rests: so the picker knows the outbuildings and a
  // view opens without waiting for a file. One request per tile; the adapter keeps the last sixteen.
  let factsTimer = 0;
  const prefetchFacts = () => {
    clearTimeout(factsTimer);
    factsTimer = setTimeout(async () => {
      if (!facts.available) return;
      await facts.manifest();
      const lonlat = (model.unproject ?? streaming.sceneFrame?.unproject)?.(controls.target.x, controls.target.z);
      const cell = lonlat && facts.cellOf(lonlat[0], lonlat[1]);
      if (cell) for (const [dc, dr] of facts.around) facts.tile(cell[0] + dc, cell[1] + dr);
    }, 350);
  };
  if (!surveyMode) { controls.addEventListener('change', prefetchFacts); prefetchFacts(); }
  // Look up the original object by ID after streaming, even when the outward trip evicted its tile.
  // Never pick the old screen pixel. Traffic or a different roof might now be in front of it.
  function findOrigin({id, type, point}) {
    const hit = {point:new THREE.Vector3(...point)};
    if (type === 'stop') {
      const feature = sceneFeatures('geography').find(f => f.id === id);
      return feature && {type, feature, hit};
    }
    if (type === 'vehicle') {
      if (id.startsWith('trip-') && scheduled?.readTrip(id.slice(5))) {
        return {type,hit,moving:{read:()=>scheduled.readTrip(id.slice(5))}};
      }
      for (const root of scene.children) {
        if (!root.userData.inspectMoving || root.isInstancedMesh || !visibleObject(root)) continue;
        const moving = root.userData.inspectMoving({object:root});
        if (moving?.read()?.id === id) return {type, moving, root, hit};
      }
      return null; // A finished trip must not bring back obsolete departure times.
    }
    for (const mesh of model.selectables) {
      const owner = mesh.userData;
      const entry = owner.entries?.find(e => e.feature?.id === id);
      const feature = entry?.feature ?? owner.feature;
      if (feature?.id === id) return {type, mesh, entry, feature, hit, architecture:entry?.architecture ?? owner.architecture};
    }
    return null;
  }
  async function restoreOrigin(origin) {
    const revision = pickRevision;
    const key = origin.tile;
    if (key && streaming.manager.records.has(key)) streaming.manager.inspectLeaf(key);
    streaming.update(camera, controls.target, loadRadius());
    let candidate = findOrigin(origin);
    if (!candidate) {
      await streaming.ready();
      if (revision !== pickRevision) return;
      const built = key && streaming.manager.records.has(key) && streaming.manager.whenBuilt?.([key]);
      if (built) await withinMs(built, REFINE_WAIT_MS);
      if (revision !== pickRevision) return;
      candidate = findOrigin(origin);
    }
    if (candidate) selectCandidate(candidate, origin.card);
    else streaming.manager.releaseInspectionLeaf();
  }
  const cardWalk = surveyMode ? null : createWalk(element('walk-back'), pose => {
    selectMesh(null);
    return controls.flyTo(pose);
  }, restoreOrigin);
  const details = surveyMode ? null : createDetails({element: element('details'), nameRoot: element('selection-name'), enrich: enrichDetails,
    anchorAt: anchorScreen, boxAt: thingScreenBox, ease: easeAnchorTo,
    onAction: action => {
      if (action.do === 'route') highlightRoute(action.shapes);
      else if (action.do === 'stop') selectTimetableStop(action.id);
      else if (action.do === 'visit' && Number.isFinite(action.lon) && Number.isFinite(action.lat)) {
        if (!selectedOrigin) return;
        const {address, title} = details.model;
        cardWalk.visit({...selectedOrigin, label:address || title, pose:controls.pose(), card:details.snapshot()}, placePose(action));
      }
    }});
  detailsView = details;

  const fabricMeshes = model.buildings.filter(mesh => mesh.userData.fabricMaterials);
  // Height colours apply to the fabric batches of every loaded tile, including tiles that arrive later.
  // 'Color by facade evidence' wins over height evidence; both swap in the vertex colour material.
  function applyHeightColors(buildings = model.buildings) {
    const facade = element('facade-colors')?.checked, checked = facade || element('height-colors').checked;
    for (const mesh of buildings) {
      if (!mesh.userData.fabricMaterials) continue;
      mesh.material = checked ? mesh.userData.heightMaterial : mesh.userData.fabricMaterials;
      const colors = mesh.userData.colorAttributes;
      if (facade) mesh.geometry.setAttribute('color', mesh.userData.facadeColors ??= entryColors(mesh, feature => facadeEvidenceColor(feature.properties.fabric)));
      else if (colors) mesh.geometry.setAttribute('color', checked ? colors.height : colors.fabric);
    }
  }
  // A host page may leave out the facade evidence control; the mode then stays off.
  for (const id of ['height-colors', 'facade-colors']) element(id)?.addEventListener('change', () => {
    applyHeightColors();
    render();
  });
  const showEvidenceLabels = () => {
    element('height-colors-label').hidden = false;
    const facadeLabel = element('facade-colors-label');
    if (facadeLabel) facadeLabel.hidden = false;
  };
  if (fabricMeshes.length) showEvidenceLabels();
  const legend = element('legend');
  // Legend counts: manifest metrics for tiled scenes, the loaded features for a wrapped version 1 scene.
  const counts = Object.fromEntries(Object.keys(statuses).map(status => [status, 0]));
  const manifestCounts = streaming.legendCounts();
  if (manifestCounts) {
    for (const [status, count] of Object.entries(manifestCounts)) counts[Object.hasOwn(statuses, status) ? status : 'Estimated'] += count;
  } else {
    for (const feature of new Set(model.buildings.flatMap(mesh => mesh.userData.entries?.map(entry => entry.feature) ?? [mesh.userData.feature]))) {
      const status = feature.properties.height_status;
      counts[Object.hasOwn(statuses, status) ? status : 'Estimated']++;
    }
  }
  const totalBuildings = Object.values(counts).reduce((sum, count) => sum + count, 0);
  for (const [status, { color, label }] of Object.entries(statuses)) {
    if (!counts[status]) continue;
    const entry = document.createElement('li');
    const swatch = document.createElement('span');
    swatch.className = 'swatch';
    swatch.style.backgroundColor = color;
    const text = document.createElement('span');
    text.textContent = label;
    const count = document.createElement('span');
    count.textContent = formatNumber.format(counts[status]);
    entry.append(swatch, text, count);
    legend.append(entry);
  }
  // shadowBox: the world box of a tile that arrived or left; anything else re-renders every cascade.
  function applyVisibility(shadowBox) {
    const hideBuildings = roadStudy(blindMode) || !showBuildings.checked;
    let visibleCount = hideBuildings ? 0 : totalBuildings;
    for (const building of model.buildings) building.visible = !hideBuildings && (!building.userData.assumed || !hideAssumptions.checked);
    base?.setBuildingsVisible(!hideBuildings && !hideAssumptions.checked);
    model.setStreetBlind(roadStudy(blindMode));
    model.vegetation.visible = showVegetation.checked;
    if (hideAssumptions.checked && !hideBuildings) visibleCount -= counts.Estimated + counts.Synthetic;
    if ((!model.vegetation.visible && selectedFeature?.properties.kind === 'tree') ||
        model.buildings.some(mesh => !mesh.visible && hasFeature(mesh, selectedFeature))) selectMesh(null);
    element('building-count').textContent = formatNumber.format(visibleCount);
    element('building-count').setAttribute('aria-label', `${visibleCount} visible buildings`);
    if (shadowBox?.isBox3) cascades.invalidateBox(shadowBox); else cascades.invalidate('all');
    render();
  }
  applyVisibility();
  hideAssumptions.addEventListener('change', applyVisibility);
  showBuildings.addEventListener('change', applyVisibility);
  showVegetation.addEventListener('change', applyVisibility);
  const tileShadowBoxes = new Map();
  streaming.onChange(event => {
    if (event.type === 'removed' && selectedTile === event.record) {
      selectMesh(null);
      element('inspection').textContent = 'The selected object’s tile has unloaded.';
    }
    if (event.type === 'added' && event.record.result.buildingBatches?.some(mesh => mesh.userData.fabricMaterials)) showEvidenceLabels();
    // A removed record has its box reset to the nominal tile box; use the built bounds kept on arrival.
    const box = event.type === 'added' ? event.record.box?.clone() : tileShadowBoxes.get(event.record) ?? event.record.box;
    if (event.type === 'added') tileShadowBoxes.set(event.record, box); else tileShadowBoxes.delete(event.record);
    // Reassigning all fabric materials on each neighbouring arrival
    // would remove the active scan shader on an unrelated tile.
    if (event.type === 'added') applyHeightColors(event.record.result.buildingBatches ?? []);
    applyVisibility(box);
  });
  const namesToggle = element('names-toggle');
  namesToggle.hidden = !views.size;
  let previousHeightFilter = false;
  function changeMode(mode, initialKey) {
    const enabled = Boolean(mode);
    const wasBlind = Boolean(blindMode);
    blindMode = mode;
    document.body.classList.toggle('blind-view', enabled);
    document.title = enabled ? 'City study' : pageTitle();
    if (enabled || wasBlind) {
      if (enabled && !wasBlind) previousHeightFilter = hideAssumptions.checked;
      hideAssumptions.checked = enabled ? false : previousHeightFilter;
      applyVisibility();
    }
    namesToggle.setAttribute('aria-pressed', String(enabled));
    namesToggle.textContent = enabled ? 'Show names' : 'Hide names';
    selectMesh(null);
    for (const button of viewButtons) {
      const view = views.get(button.dataset.view);
      if (!view) {
        button.hidden = roadStudy(mode);
        continue;
      }
      button.textContent = view.name;
      button.hidden = enabled;
      groupOf(view)[1].append(button);
    }
    let start = initialKey ?? activeKey;
    if (enabled) {
      const pool = pools[mode];
      const buttons = viewButtons.filter(button => pool.includes(views.get(button.dataset.view)));
      for (let i = buttons.length - 1; i > 0; i--) {
        const j = Math.floor(perfRandom() * (i + 1));
        [buttons[i], buttons[j]] = [buttons[j], buttons[i]];
      }
      buttons.forEach((button, index) => {
        button.textContent = `View ${index + 1}`;
        button.hidden = false;
        presetButtons.append(button);
      });
      presetButtons.append(approach);
      start = pool.some(view => view.id === initialKey) ? initialKey : buttons[0]?.dataset.view;
    }
    if (wasBlind && !enabled) {
      approach.hidden = !views.get(activeKey)?.approach;
    } else {
      setView(start, false, true);
    }
  }
  const requested = params.get('blind');
  const mode = Object.hasOwn(pools, requested) && pools[requested].length ? requested : '';
  changeMode(mode, params.get('view'));
  viewPlaced();
  if (travel) Promise.all([travel,firstPlayable]).then(([setup])=>{
    if (!setup || discarded) return;
    journey=setup.install({scene,camera,controls,frame:streaming.sceneFrame,model,
      select:()=>selectMesh(null),reducedMotion,redraw:render});
    journey.arrive();
    render();
  }).catch(error=>console.warn('Airport unavailable',error)).finally(revealCity);
  if (introFlag) {
    introState ??= prepareIntro({data, baseUrl, params, project: model.project, builder: streaming.builder});
    if (introState) introRun = startIntro(introState, {scene, camera, controls, streaming, getMassing: () => massing, homePose, render,
      project: model.project, elevation: (x, z) => model.elevation(x, z), datum: data.terrain?.datum_m ?? 0, hour: () => ((clock?.seconds?.() ?? 12 * 3600) / 3600) % 24,
      night: () => THREE.MathUtils.clamp(1 - hemisphere.intensity / 2.12, 0, 1)});
  }
  // Features of a section: the version 1 scene, or the own features of the loaded tiles (version 3).
  const sceneFeatures = section => streaming.v1Scene ? (sceneData[section]?.features ?? []) : model.features(section);
  const platforms = new Map(sceneFeatures('geography').filter(f => f.properties.platformVersion).map(f => [f.id,f]));
  async function visitPlatform(id, retry = true) {
    const f = platforms.get(id), frame = model.streetSpace.userData.stopFrames.get(id);
    if (f && !frame && retry) {
      // Its tile was evicted: look at the stop from above, wait for the tiles, then go to the platform.
      const [x, z] = model.project(f.geometry.coordinates);
      controls.target.set(x, model.elevation(x, z), z);
      camera.position.set(x + 40, model.elevation(x, z) + 60, z + 40);
      controls.update();
      await settleView();
      return visitPlatform(id, false);
    }
    if (!f || !frame) return;
    const {x,z,theta,signX,signZ,span} = frame;
    setView('overview');
    document.body.classList.add('platform-view');
    controls.minDistance = 1.4;
    controls.maxPolarAngle = Math.PI*.83;
    const delta = Math.hypot(signX-x,signZ-z);
    const along = (signX-x)*Math.sin(theta)-(signZ-z)*Math.cos(theta);
    const direction = along >= 0 ? -1 : 1;
    const distance = Math.max(8,span+3,Math.min(16,delta*.72));
    const lookX = x+.22*(signX-x), lookZ = z+.22*(signZ-z);
    const eyeX = lookX-distance*.66*Math.cos(theta)+direction*distance*.83*Math.sin(theta);
    const eyeZ = lookZ-distance*.66*Math.sin(theta)-direction*distance*.83*Math.cos(theta);
    camera.position.set(eyeX,model.elevation(x,z)+2.65,eyeZ);
    controls.target.set(lookX,model.elevation(x,z)+2.2,lookZ);
    setFog(true,180,820);
    controls.update();
    for (const button of viewButtons) button.setAttribute('aria-pressed','false');
    selectMesh(null,f);
    element('platform-choice').value = id;
    render();
  }
  let pickerReady = false;
  function enablePlatforms() {
    const first = !pickerReady;
    pickerReady = true;
    platformPicker([...platforms.values()].map(f => [f.id,f.properties.name,f.properties.platformCode]),visitPlatform);
    element('stop-light-label').hidden = element('stop-names-label').hidden = false;
    element('stop-light').onchange = event => {
      const night = event.target.value === 'night';
      if (clock) { clock.seek(night ? '22:00' : '12:00'); return; }
      scene.background.set(night ? '#233348' : '#dce5e9');
      scene.fog?.color.copy(scene.background);
      hemisphere.intensity = night ? .28 : 2.12;
      cascades.setLight({intensity: night ? .09 : 2.13});
      model.streetSpace.userData.setNight(night);
      render();
    };
    element('stop-names').onchange = () => { model.setStreetBlind(roadStudy(blindMode)); render(); };
    if (first && !mode && params.get('stop')) visitPlatform(params.get('stop'));
  }
  if (platforms.size) enablePlatforms();
  // Fleet display: installed while its demo platform's tile is loaded (version 3: installed when that tile
  // arrives, disposed when it is evicted, installed again when it comes back).
  const fleetStopLoaded = () => {
    const stop = [...platforms.values()].find(f => f.properties.platformCode === data.vehicleFleet.demo.platform);
    return Boolean(stop && model.streetSpace.userData.stopFrames.has(stop.id));
  };
  function syncDisplayBodies(groups) {
    displayBodies = groups;
    if (!operatingTraffic) return;
    operatingTraffic.setDisplayBodies(groups.map(parts => parts.map(rect => {
      const [x,z] = operatingTraffic.net.project(model.unproject(rect.x,rect.z));
      return {...rect,x,z};
    })));
  }
  const installFleetWhenLoaded = () => {
    if (fleetPreview || data.vehicleFleet?.version !== 1 || !fleetStopLoaded()) return;
    fleetPreview = installFleet({fleet:data.vehicleFleet,scene,model,platforms,roads:sceneFeatures('geography'),camera,controls,render,
      onDisplayChange:syncDisplayBodies});
  };
  installFleetWhenLoaded();
  // Version 3: stops of tiles loaded later join the picker; the fleet display follows its stop's tile.
  if (!streaming.v1Scene) streaming.onChange(event => {
    if (event.type === 'removed') {
      if (fleetPreview && !fleetStopLoaded()) { fleetPreview.dispose(); fleetPreview = null; render(); }
      return;
    }
    const fresh = (event.record.render?.geography ?? []).filter(f => f.properties.platformVersion && !platforms.has(f.id));
    if (fresh.length) {
      for (const f of fresh) platforms.set(f.id, f);
      if (pickerReady) for (const option of [...element('platform-choice').options]) if (option.value) option.remove();
      enablePlatforms();
    }
    installFleetWhenLoaded();
  });
  function toggleMode(mode) {
    changeMode(mode);
    const url = new URL(location.href);
    url.searchParams.delete('view');
    if (mode) url.searchParams.set('blind', mode);
    else url.searchParams.delete('blind');
    history.replaceState(null, '', url);
  }
  namesToggle.addEventListener('click', () => toggleMode(blindMode ? '' : Object.keys(pools).find(key => pools[key].length)));
  element('monument-test').addEventListener('click', () => toggleMode('monuments'));
  element('street-test').addEventListener('click', () => toggleMode('streets'));
  element('road-test').addEventListener('click', () => toggleMode('roads'));
  element('road-compare').addEventListener('click', () => toggleMode('corridors'));
  element('scene-title').textContent = data.title || citySettings.title;
  const terrain = data.terrain;
  if (data.has_architecture) element('scene-subtitle').textContent = 'Architectural colors mark reconstructed buildings. Other colors show height evidence.';
  if (fabricMeshes.length) element('scene-subtitle').textContent = 'Select a building to inspect its facade, roof and height evidence.';
  if (!model.hasTerrain) element('scene-subtitle').textContent = 'Public data reconstruction · flat terrain';
  if (model.hasTerrain && terrain.datum) {
    const note = document.createElement('p');
    note.textContent = /vertical datum/i.test(terrain.datum) ? terrain.datum : `Terrain vertical datum: ${terrain.datum}`;
    element('credits').append(note);
  }
  if (data.has_water_or_bridge) {
    const note = document.createElement('p');
    note.textContent = 'River and bridge elevations are modeled.';
    element('credits').append(note);
  }
  creditsFor(data);
  resizeCanvas();
  if (deferFleet) {
    await firstPlayable;
    if (discarded) return;
    // The opening shot can be skipped from this frame. Keep loading in the
    // background during the optional camera pull-out, with one state for both fleets.
    if (clock && hasService) prefetchService(clockData.liveTransit,baseUrl);
    await installTraffic();
    if (discarded) return;
    if (displayBodies.length) syncDisplayBodies(displayBodies);
    render();
  }
  if (awaitingBus) {
    loadStep('Loading the transit timetable');
    // Not before the near tiles and the base layer have downloaded (R8): the playable frame does not need it.
    if (!deferFleet && downloadGate) await downloadGate;
    scheduled=await streetTransit({data,baseUrl,scene,model,traffic:operatingTraffic,streaming,
      drawMetres:profile.vehicleDrawMetres,nearCapacity:profile.transitNearCapacity,repeatable:perfFlags.shots,
      // transitFollow (on by default; ?transitFollow=0 for the bare timetable): timetable transit follows along its
      // paths when the lane simulation is off.
      follow:profile.transitFollow!==false && new URLSearchParams(location.search).get('transitFollow')!=='0',
      trafficDisplayTime:()=>traffic?.displayTime(clock.seconds()),
      // Live vehicle positions where the scene has a feed (scene.liveTransit.realtime): with ?live=1, or by default where
      // the area sets realtime.onByDefault; ?live=0 keeps the timetable (docs/LIVE_TRANSIT.md, limits).
      realtime:(()=>{const ask=new URLSearchParams(location.search).get('live'),feed=data.liveTransit?.realtime;
        return feed && (ask==='1' || (ask!=='0' && feed.onByDefault===true)) ? feed : null;})(),
      transitFetch:citySettings.transitFetch,
      liveMinInterval:profile.liveTransitMinInterval ?? 0,

      roads:streaming.v1Scene ? sceneFeatures('geography') : () => sceneFeatures('geography'),camera,controls,clock}).catch(error => {
        if (!deferFleet) throw error;
        console.warn('Transit timetable unavailable:', error);
        return null;
      });
    if (discarded) return;
    awaitingBus = Boolean(scheduled);
    if (deferFleet && scheduled) document.dispatchEvent(new Event('city-time-change'));
    render();
  }
  fleetPending = false;
  loadStep('Loading the tiles in view');
  await settleView({keepMoved: true});
  await waterInstalled;
  loadStep('Loading advertising');
  await streaming.advertising.ready();
  loadStep('Compiling shaders');
  await firstCompile;
  // Tree impostors (docs/MUNICIPAL.md): their GPU bake finishes before ready; screenshots
  // (?shots=1) also wait for the switch to finish.
  loadStep('Baking tree impostors');
  await vegetationResources.impostorsBaked();
  if (perfFlags.shots) await vegetationResources.impostorsSettled();
  loadStep('Warming up materials');
  await warmScene();
  loadStep('Ready');
  updateHaze();
  streaming.frame(camera, controls.target, loadRadius());
  base?.frame(camera, camera.position.distanceTo(controls.target), {target: controls.target});
  nearGround?.update(camera.position);
  sky?.update(scene.background, sunVector);
  model.updateVegetation(camera);
  cascades.update(camera);
  drawGame();
  mapStatus.hidden = true;
  mapStatus.classList.remove('status-corner');
  sceneReady();
  measureMotion = Boolean(hud);
  ensurePickBVH(pickRoots());
  // Soak autopilot (?walk=soak, walk-autopilot.js).
  if (params.get('walk') === 'soak') {
    startWalk({bounds:data.bbox, controls, project: point => model.project(point), minutes: Number(params.get('walkMinutes')) || 12,
      home: () => setView('home'), onStep: step => console.info(`walk: ${step}`)});
  }
  const standAt = ({lon, lat, height, ...look}) => {
    const [x, z] = model.project([lon, lat]);
    controls.hold({position: {x, y: model.elevation(x, z) + height, z}, ...look});
  };
  if (sharedPhoto) standAt(sharedPhoto);
  // Camera hooks for scripted input tests and camera-path captures (game/scripts/check-camera.mjs,
  // camera-path.mjs). Coordinates are CSS pixels of the page and scene metres.
  window.__viewer.camera = {
    stand: photo => standAt(photo),
    standing: () => photoOf(controls.held(), model),
    mode: surveyMode ? 'survey' : 'game',
    hud,
    experience: {...experience, manifest: data.experience ?? null},
    pose: () => ({...controls.pose(), position: camera.position.toArray(), fogNear: scene.fog.near, fogFar: scene.fog.far,
      loadRadius: loadRadius(), busy: controls.busy()}),
    projectLonLat: (lon, lat) => model.project([lon, lat]),
    groundAt: (x, y) => controls.groundAt(x, y),
    elevation: (x, z) => model.elevation(x, z),
    surface: (x, z) => surfaceHeight(x, z),
    project: point => controls.projectToClient(point),
    flyTo: (pose, options) => controls.flyTo(pose, options),
    home: () => goHome(),
    idle: () => controls.idle(),
    // Wait for the camera to stop and the tiles it wants to arrive, without re-placing the view.
    settle: async () => {
      await controls.idle();
      for (let pass = 0; pass < 6; pass++) {
        streaming.update(camera, controls.target, loadRadius());
        if (streaming.settled()) break;
        await streaming.ready();
      }
      await settleShadows();
    },
    rect: () => renderer.domElement.getBoundingClientRect().toJSON(),
    // Base layer (L0) state and the haze colour (sRGB hex), for check-base.mjs.
    base: () => base ? {...base.stats(), rect: base.rect()} : null,
    hazeColor: () => '#' + scene.fog.color.getHexString(),
    flights: () => flights?.stats() ?? (flightError ? {error:flightError} : null),
    // Near-ground state (default; null with ?ground=1): tiles attached, class maps loaded, bytes, GPU bytes, atlas size and build time.
    nearGround: () => nearGround?.stats() ?? null,
    // Airfield lights: tiles with lights, lights loaded and drawn, the device cap, draw calls (airfield-lights.js).
    airfieldLights: () => streaming.airfield.stats(),
    // Airfield objects: rows, instances drawn, the device cap, draw calls, triangles, mast pools (airfield-objects.js).
    airfieldObjects: () => streaming.airfieldObjects.stats(),
    loadSteps: () => loadSteps.map(entry => ({...entry})),
    // Where a stop's marker belongs on the screen (CSS px, page coordinates): over its own shelter or sign, whatever stands in front of it.
    stopAnchor: id => {
      const frame = model.streetSpace.userData.stopFrames?.get(id);
      if (!frame) return null;
      const p = new THREE.Vector3(frame.x, model.elevation(frame.x, frame.z) + STOP_ROOF_M, frame.z).project(camera), r = renderer.domElement.getBoundingClientRect();
      return {x: r.left + (p.x + 1) / 2 * r.width, y: r.top + (1 - p.y) / 2 * r.height};
    },
    frames: () => framesDrawn,
    factsStats: () => facts.stats(),
    factsFor: sel => enrichDetails(sel),
    transitFor: sel => enrichDetails(sel).transit ?? null,
    details: () => details && {open: details.isOpen, shown: details.shown, state: details.state, placement: details.placement, clear: details.placedClear, model: details.model, openMs: details.lastOpenMs, open_: () => details.open(), close_: () => details.close(), off_: () => details.off()},
    // The selected thing's screen box and anchor, as the details block sees them (check-hud.mjs: the block never covers the thing).
    thingScreen: () => ({box: thingScreenBox(), anchor: (({x, y} = {}) => (x === undefined ? null : {x, y}))(anchorScreen() ?? {})}),
    selected: () => selectedFeature ? {id: selectedFeature.id, properties: selectedFeature.properties, key: selectedKey, name: nameLabel?.visible ? {title: document.querySelector('#selection-name .sel-title')?.textContent, subtitle: document.querySelector('#selection-name .sel-sub')?.textContent, detail: document.querySelector('#selection-name .sel-detail')?.textContent, type: element('selection-name').dataset.selectionType, mode: element('selection-name').dataset.mode, on: element('selection-name').dataset.on} : null} : null,
    // Picking in the game view: clicks and hovers counted, the hover cost, and what the pick BVHs keep per tile.
    pickStats: () => ({...pickStats, highlights: outlines.length, bvh: pickMemory()}),
    // Transit vehicles that exist now, anywhere in the loaded city, as scene positions: to frame one (check-hud.mjs, select-shots.mjs).
    vehicleWorld: () => scene.children.filter(node => node.userData.inspectMoving && !node.isInstancedMesh && visibleObject(node))
      .map(node => ({record: node.userData.inspectMoving({object: node})?.read?.(), at: node.getWorldPosition(new THREE.Vector3())}))
      .filter(v => v.record && selectableType(null, null, v.record)).map(v => ({id: v.record.id, kind: v.record.properties.kind, x: v.at.x, y: v.at.y, z: v.at.z})),
    // Transit vehicles on screen now (CSS px, page coordinates), for check-hud.mjs: {id, kind, x, y}.
    vehicleTargets: () => {
      const bounds = renderer.domElement.getBoundingClientRect(), found = [], at = new THREE.Vector3();
      for (const node of scene.children) {
        if (!node.userData.inspectMoving || node.isInstancedMesh || !visibleObject(node)) continue;
        const record = node.userData.inspectMoving({object: node})?.read?.();
        if (!record || !selectableType(null, null, record)) continue;
        node.getWorldPosition(at).y += 1.6;
        at.project(camera);
        if (at.z > 1 || Math.abs(at.x) > .96 || Math.abs(at.y) > .96) continue;
        found.push({id: record.id, kind: record.properties.kind, x: bounds.left + (at.x + 1) / 2 * bounds.width, y: bounds.top + (1 - at.y) / 2 * bounds.height});
      }
      return found;
    },
    // What the game view does not select, for check-hud.mjs: whether a tree or a lamp is under a screen point, and where lamps
    // are on screen (the heads of the instanced lamp meshes).
    rawProbe: (x, y) => {
      const bounds = renderer.domElement.getBoundingClientRect();
      ray.setFromCamera(new THREE.Vector2(x / bounds.width * 2 - 1, 1 - y / bounds.height * 2), camera);
      return {tree: Boolean(model.pickVegetation(ray)), lamp: ray.intersectObjects(lighting.meshes.filter(visibleObject), false).length > 0};
    },
    lampTargets: () => {
      const bounds = renderer.domElement.getBoundingClientRect(), found = [], at = new THREE.Vector3(), matrix = new THREE.Matrix4();
      for (const mesh of lighting.meshes) {
        if (!mesh.isInstancedMesh || !visibleObject(mesh)) continue;
        for (let i = 0; i < Math.min(mesh.count, 600); i++) {
          mesh.getMatrixAt(i, matrix);
          at.setFromMatrixPosition(matrix).applyMatrix4(mesh.matrixWorld).y += 1.5;
          at.project(camera);
          if (at.z < 1 && Math.abs(at.x) < .9 && Math.abs(at.y) < .9) found.push({x: bounds.left + (at.x + 1) / 2 * bounds.width, y: bounds.top + (1 - at.y) / 2 * bounds.height, z: at.z});
        }
      }
      return found.sort((a, b) => a.z - b.z).slice(0, 60);
    },
    // Where on screen (CSS px) a ray from the camera first meets something the game view can select, for check-hud.mjs.
    pickProbe: (x, y) => {
      const bounds = renderer.domElement.getBoundingClientRect();
      const found = gameCandidate(new THREE.Vector2(x / bounds.width * 2 - 1, 1 - y / bounds.height * 2), false, true);
      const cell = found?.type === 'building' && facts.available ? tileCellOf(found.feature) : null;
      return found ? {type: found.type ?? null, ground: Boolean(found.ground), id: found.feature?.id ?? found.record?.id ?? null,
        outbuilding: outbuildingIn(cell, found.feature ?? {})} : null;
    },
    inputStats: () => controls.stats(),
    resetInputStats: () => controls.resetStats(),
    // Fabric texture arrays: layers known and painted, capacity, and CPU and GPU texture versions.
    fabricState() {
      const state = streaming.builder.shared.fabric?.state?.();
      if (!state) return null;
      const describe = ({layers, painted, texture}) => ({layers, painted, capacity: texture?.image?.depth ?? null,
        version: texture?.version ?? null, gpuVersion: texture ? renderer.properties.get(texture).__version ?? null : null,
        pendingLayers: texture?.layerUpdates?.size ?? null, disposed: texture ? !renderer.properties.get(texture).__webglTexture : null});
      return {facades: describe(state.facades), roofs: describe(state.roofs)};
    },
    // Screen points (CSS px) where a ray from the camera first hits a building face that looks up (a roof), for
    // check-roofs.mjs. `step` is the grid spacing in CSS pixels.
    // ?night=2 review (scripts/night-look.mjs): lit inventory records whose point is in the view frustum within
    // `range` metres, by status. A point is the record's mapped representative point at its ground height.
    // With `list`, also each record's screen position (CSS px in the canvas), name, kind, status and rule.
    litInFrame(range = 2500, list = false) {
      const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      const counts = {total: 0, documented: 0, observed: 0, derived: 0, estimated: 0}, point = new THREE.Vector3();
      const items = [], rect = renderer.domElement.getBoundingClientRect();
      for (const record of nightStructures.records) {
        if (!record.point) continue;
        const [x, z] = model.project(record.point);
        point.set(x, model.elevation(x, z) + 4, z);
        if (point.distanceTo(camera.position) > range || !frustum.containsPoint(point)) continue;
        counts.total++; counts[record.status]++;
        if (list) {
          point.project(camera);
          items.push({x: Math.round((point.x + 1) / 2 * rect.width), y: Math.round((1 - point.y) / 2 * rect.height),
            name: record.name, kind: record.kind, status: record.status, rule: record.rule, lit: record.lit});
        }
      }
      return list ? {...counts, items} : counts;
    },
    roofPoints(step = 24) {
      const rect = renderer.domElement.getBoundingClientRect();
      const meshes = model.buildings.filter(mesh => mesh.visible && mesh.parent?.visible !== false);
      const probe = new THREE.Raycaster(), ndc = new THREE.Vector2(), normal = new THREE.Vector3();
      const points = [];
      for (let y = step / 2; y < rect.height; y += step) for (let x = step / 2; x < rect.width; x += step) {
        ndc.set(x / rect.width * 2 - 1, 1 - y / rect.height * 2);
        probe.setFromCamera(ndc, camera);
        const hit = probe.intersectObjects(meshes, false)[0];
        if (!hit?.face) continue;
        normal.copy(hit.face.normal).transformDirection(hit.object.matrixWorld);
        const layers = hit.object.geometry.getAttribute('fabricLayer');
        if (normal.y > 0.6) points.push({x: rect.left + x, y: rect.top + y, layer: layers ? layers.getX(hit.face.a) : null,
          material: Array.isArray(hit.object.material) ? 'multi' : hit.object.material.name || hit.object.material.type});
      }
      return points;
    },
  };

  if (perfFlags.enabled) window.__viewer.debug = {camera, controls, streaming, render, renderer, THREE, scene, cascades,
    farTraffic: () => farTraffic?.stats() ?? null, massing:()=>massing,intro:()=>introRun?.stats()??null, traffic:{simulation:operatingTraffic,snapshot:()=>traffic?.snapshot()??[],cost:()=>({...roadCost}),recordDrawn:on=>traffic?.recordDrawn?.(on),drawn:()=>traffic?.drawn?.()??[],busFootprints:()=>scheduled?.footprints()??[],transitStats:()=>scheduled?.stats?.(),transitState:id=>scheduled?.stateOf?.(id),transitTrips:()=>scheduled?.trips?.()??[],transitLive:()=>{const l=scheduled?.live;return l?{active:l.active,matched:l.matched.size,error:l.error?String(l.error):null,drawn:scheduled.stats?.()}:null},seconds:()=>clock?.seconds(),
    // Draw distance from the camera per kind (check-vehicle-continuity.mjs measures pops inside it).
    drawDistance:kind=>kind==='car' ? traffic?.drawDistance?.() ?? profile.vehicleDrawMetres : Math.min(profile.vehicleDrawMetres,scene.fog?.far ?? Infinity)}};

  const benchData = streaming.v1Scene ?? {...data, buildings: {features: model.buildingFeatures()}};
  // The bench route's own stops (bench-route.js): a list in the manifest, or the route derived from the home view of a tiled scene.
  const benchRoute = perfFlags.bench || perfFlags.report ? resolveBenchStops(data, experience, model.project, {tiled: !streaming.v1Scene}) : null;
  for (const problem of benchRoute?.problems ?? []) console.warn(`bench route: ${problem}`);
  const benchStops = benchRoute ? {
    stops: benchRoute.stops, stopsSource: benchRoute.source, stopTimeoutMs: Number(params.get('benchTimeout')) > 0 ? Number(params.get('benchTimeout')) * 1000 : STOP_TIMEOUT_MS,
    // The camera on the stop, on the ground the tiles loaded so far give; the load radius follows its distance.
    placeStop(stop) {
      benchRadius = true;
      setFog(false);
      controls.flyTo({target: {x: stop.target.x, y: model.elevation(stop.target.x, stop.target.z), z: stop.target.z},
        distance: stop.distance, azimuth: stop.azimuth, polar: stop.polar}, {instant: true});
      controls.update();
      render();
    },
    settled: () => streaming.settled(),
    hour: () => document.getElementById('city-time')?.value || null,
    // The city clock (city-clock.js seeks on the field's change event); false where the scene has no clock.
    setHour(time) {
      const field = document.getElementById('city-time');
      if (!field || !clock) return false;
      field.value = time;
      field.dispatchEvent(new Event('change'));
      return true;
    },
  } : {};
  // ?airfieldNetwork=1: the taxi graph, stands, holds and exits drawn over the airfield (airfield-network-debug.js). Loaded on
  // demand behind the flag, so nothing of it is in an ordinary visit.
  if (params.get('airfieldNetwork') === '1' && data.airfield_network) import('./airfield-network-debug.js').then(({installAirfieldNetworkDebug}) =>
    installAirfieldNetworkDebug({block: data.airfield_network, model, scene, camera, controls, canvas: renderer.domElement, render, params}));
  if (perfFlags.bench) runBench(perf, {renderer, camera, controls, model, data: benchData, roads, setView, cascades, ...benchStops});
  // ?perf=report: the same route in the game view, then the on-device report (perf-report.js). The view presets
  // jump instead of flying, as they do in the benchmark; the device profile stays the one chosen for this device.
  // Loaded on demand so that ordinary visits do not download the report panel.
  if (perfFlags.report) import('./perf-report.js').then(({runReport}) => runReport(perf, {renderer, camera, controls, model, data: benchData, roads, cascades, ...benchStops,
    setView: (key, useApproach) => setView(key, useApproach, true)}, () => {
    const tileStats = streaming.manager.stats();
    return {
      build: BUILD, label: buildLabel(), profile,
      scene: {url: new URL(sceneUrl, location.href).pathname, version: data.version ?? null, hash: data.sha256 ?? data.hash ?? null},
      tiles: {mb: Math.round(streaming.manager.totalBytes() / 1048576), built: tileStats.loaded, pending: tileStats.inFlight,
        held: tileStats.limited, failed: tileStats.failed, retried: tileStats.retried},
      clock: document.getElementById('city-time')?.value || null,
    };
  }));
}

// Scene format v3 streaming (game/src/tiles.js); tiles are built by tile-build.js in workers.
// ?workers=0 builds inline, ?tileBudgetMb= overrides the profile's tile memory budget (1 GB on desktop); ?ceilingMode=,
// ?heavyBuilds=, ?heavyMb=, ?startAllowanceMb= and ?minShow= override the phone's tile loading rules (tuning);
// ?tileCeilingMb= its ceiling (memory measurements: a high ceiling loads every wanted tile, so the tile set does not
// depend on arrival order).
async function openTiles(data, baseUrl, scene, primeView = () => null, onStreaming = null, deferOpening = false) {
  const poolCap = profile.tileWorkersMax < workerCount() ? profile.tileWorkersMax : undefined;
  const workers = params.has('workers') ? Number(params.get('workers')) : poolCap;
  const budgetMb = Number(params.get('tileBudgetMb')) > 0 ? Number(params.get('tileBudgetMb')) : profile.tileBudgetMb;
  const streaming = createStreaming({manifest: data, baseUrl, scene, workers, ordered: perfFlags.shots,
    budgetBytes: budgetMb * 1048576, ceilingBytes: (Number(params.get('tileCeilingMb')) > 0 ? Number(params.get('tileCeilingMb')) : profile.tileCeilingMb) * 1048576,
    idleUnloadMs: profile.idleUnloadSeconds * 1000, graceMs: profile.tileGraceSeconds * 1000,
    unloadFactor: profile.unloadRadiusFactor, maxParentLevel: profile.maxParentLevel, maxParentBuilds: profile.maxParentBuilds,
    maxHeavyBuilds: params.has('heavyBuilds') ? Number(params.get('heavyBuilds')) : profile.maxHeavyBuilds,
    // ?reachLeaves=N overrides the profile's limit on leaves wanted only for the reach of a long street (comparisons);
    // ?reachLeaves=off keeps every one and switches the budget and ceiling rules for them off.
    maxReachLeaves: params.has('reachLeaves') && params.get('reachLeaves') !== 'off' ? Number(params.get('reachLeaves')) : params.get('reachLeaves') === 'off' ? Infinity : profile.maxReachLeaves,
    reachManaged: params.get('reachLeaves') === 'off' ? false : undefined,
    heavyBuildBytes: params.has('heavyMb') ? Number(params.get('heavyMb')) * 1048576 : undefined, onEvent: flightRecorder?.record,
    startAllowanceBytes: (params.has('startAllowanceMb') ? Number(params.get('startAllowanceMb')) : profile.tileStartAllowanceMb) * 1048576,
    minShowMs: (params.has('minShow') ? Number(params.get('minShow')) : profile.tileMinShowSeconds) * 1000,
    ceilingMode: params.get('ceilingMode') ?? profile.tileCeilingMode,
    // ?standInRelease=0 turns off the release of drawn stand-ins past the ceiling (tiles.js releaseStandIns), to compare.
    releaseStandIns: params.get('standInRelease') !== '0',
    // ?firstWave=0 and ?recycle=0 turn off the first-wave count and the parent worker recycle, to compare.
    countFirstWave: params.get('firstWave') !== '0',
    ownCostParents: params.get('ownCostParents') !== '0',
    parentCost: params.get('parentCost') === 'flat' ? 'flat' : 'level',
    prefetchHeldParents: params.get('prefetchHeld') === '1',
    keepPostedMerges: params.get('keepMerges') !== '0',
    panRelease: profile.leanTiles && params.get('panRelease') !== '0',
    // Keep a longer reversal buffer for prepared nearby tiles on desktops
    // with memory to spare. The cache still yields under pressure.
    keepRecentSelections: params.get('keepRecent') !== '0' && (profile.leanTiles ||
      (!surveyMode && (profile.signals.deviceMemoryGb >= 8 || params.get('keepRecent') === '1'))),
    // ?rawCache=0 turns the leaf raw-bytes cache off, to compare.
    rawCacheBytes: params.get('rawCache') === '0' ? 0 : (profile.leafRawCacheMb ?? 0) * 1048576,
    recycleParentWorkers: profile.recycleParentWorkers && params.get('recycle') !== '0',
    // ?recycleEvery=N: replace a tile worker after N jobs of any kind, to measure what the workers keep (REPORT.md 32).
    recycleEvery: params.has('recycleEvery') ? Number(params.get('recycleEvery')) || 0 : (profile.name==='low'?5:0)});
  const viewport = element('viewport');
  const aspect = () => viewport.clientWidth / Math.max(1, viewport.clientHeight);
  const view = primeView(streaming.model);
  // The opening view's tile files are requested first, before the traffic network, the timetable and the base
  // layer (onStreaming), with the selection prime makes below (docs/MUNICIPAL.md R8).
  const card = window.__postcard;
  const keys = card && view ? openingTiles(streaming.sceneFrame, card.settings.shots[card.index], aspect() < 1) : [];
  if (keys.length) {
    streaming.manager.prioritizeOpening(keys);
    card.stop.signal.addEventListener('abort', () => streaming.manager.prioritizeOpening([]), {once:true});
  }
  const focusOpening = keys.length > 0 && deferOpening;
  const requested = streaming.startDownloads(aspect(), view, focusOpening);
  const firstTiles = keys.filter(key => requested.includes(key));
  const standIn = onStreaming?.(streaming);
  // Only the landmark and camera tiles are needed for the opening shot. Reserve the
  // other connections for terrain and nearby houses, then finish the same pinned set.
  if (focusOpening && firstTiles.length && standIn?.base) {
    streaming.manager.holdLeaves(standIn.base.downloaded);
  }
  loadStep('Loading the tiles of the opening view');
  await streaming.prime(aspect(), view, {near: Boolean(standIn), firstTiles});
  if (card) streaming.manager.prioritizeOpening([]);
  return streaming;
}

try {
  loadStep('Opening the scene');
  // Tile scenes download their files in a worker; it starts while the manifest downloads (docs/MUNICIPAL.md R8),
  // as does the game view's base layer worker.
  if (params.get('workers') !== '0') warmTileDownloads();
  if (!surveyMode && params.get('base') !== '0') warmBaseWorker();
  // The manifest selects content-hashed tile files and the current set of
  // baked parents. Revalidate it even when an older release is still cached.
  const readManifest = async url => {
    const response = await fetch(url, {cache: 'no-cache'});
    if (!response.ok) throw new Error(`Scene request failed (${response.status}).`);
    return readScene(response);
  };
  const data = await (citySettings.openScene?.(sceneUrl, readManifest) ?? readManifest(sceneUrl));
  if (data.version === 2 && data.kind === 'street-atlas') {
    const {showAtlas, streetScene} = await import('./street-atlas.js');
    if (params.get('street') === '1') {
      const focus = [Number(params.get('lon')),Number(params.get('lat'))];
      await loadViewer(wrapScene(await streetScene(data,sceneUrl,focus,params.get('detail'),params.get('study'))), sceneUrl);
    } else {
      // The 2D atlas is a Survey tool (game/README.md).
      surveyMode = true;
      releaseBaseWorker();
      document.body.classList.remove('game-view');
      modeToggle.hidden = true;
      await showAtlas(data,sceneUrl,updateInspection,creditsFor);
      sceneReady();
    }
  } else if (data.version === 3 && data.kind === 'city-tiles') {
    if (data.bbox?.length !== 4 || !Array.isArray(data.tiles)) throw new Error('Unsupported scene bundle.');
    await loadViewer(data, sceneUrl);
  } else {
    if (data.version !== 1 || data.bbox?.length !== 4 || !data.buildings?.features) throw new Error('Unsupported scene bundle.');
    await loadViewer(wrapScene(data), sceneUrl);
  }
} catch (error) {
  console.error(error);
  revealCity();
  window.__postcard?.end(false);
  sceneFailed(error);
  statusStep.textContent = `${surveyMode ? 'Could not open the city survey.' : 'Could not open the city.'} ${error.message}`;
  mapStatus.querySelector('.street-pair').hidden = true;
  mapStatus.hidden = false;
}
