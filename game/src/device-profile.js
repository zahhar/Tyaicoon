// Device profiles of the game view (game/README.md, docs/evidence/ux-mobile/REPORT.md).
//
// Every value that the viewer scales to the device lives in PROFILES. `high` is the desktop profile and keeps
// the values the viewer had before profiles existed; do not change it to suit a phone. `low` is chosen for
// touch-first devices, small screens, devices that report 4 GB of memory or less, and small WebGL limits.
// `minimal` is chosen after the previous load of the page in this tab died without leaving (the browser
// killed the tab, see `crashGuard`), so a reload after a memory kill asks for less than the load that died.
//
// ?profile=high|low|minimal overrides the choice (testing). Survey mode always uses `high`: its captures and
// benchmarks must not change with the machine.

export const PROFILES = Object.freeze({
  high: Object.freeze({
    name: 'high',
    pixelRatioMax: 2,                 // renderer pixel ratio cap
    loadRadius: Object.freeze({min: 2700, perDistance: 32, max: Infinity}),  // metres: clamp(perDistance · d, min, max)
    // Balanced shortens the detailed horizon while keeping desktop traffic, tree detail and resolution.
    massingDetail: Object.freeze({loadRadius: Object.freeze({min: 1200, perDistance: 3, max: 4000}), maxParentLevel: 2}),
    // With the city massing drawn, a camera farther than beyondMetres from its target loads detail by this rule
    // instead: the unbounded radius and parent levels above asked for every leaf of the city when zoomed out
    // (a dead tab from 24 km; docs/PERFORMANCE.md). Closer views are unchanged and still cost up to 4 GB of tiles.
    farDetail: Object.freeze({beyondMetres: 12000, loadRadius: Object.freeze({min: 1200, perDistance: 3, max: 4000}), maxParentLevel: 2}),
    tileBudgetMb: 1024,               // tiles above this are evicted when not wanted
    tileCeilingMb: Infinity,          // no new tile starts above this (Infinity: never stop)
    idleUnloadSeconds: Infinity,      // unload a tile neither wanted nor drawn for this long (Infinity: budget decides)
    tileGraceSeconds: 3,              // a tile wanted this recently is not evicted for the budget
    unloadRadiusFactor: 1.3,          // unwanted tiles beyond this times the load radius go at once
    maxParentLevel: Infinity,         // HLOD parents above this level are never shown (base layer instead)
    maxParentBuilds: Infinity,        // HLOD parents loading at once (each merges several leaves in a worker)
    maxHeavyBuilds: Infinity,         // heavy builds at once: parents and leaves predicted at 16 MB or more (tiles.js)
    maxReachLeaves: Infinity,                // every long street leaf wanted for its reach is kept, as before the limit existed
    recycleParentWorkers: false,      // replace a tile worker after each runtime parent, returning its heap (tile-build.js)
    leafRawCacheMb: 0,                // raw bytes of recently loaded leaf files kept for a revisit (tiles.js; phones only)
    tileStartAllowanceMb: 0,          // a tile may start if it overshoots the ceiling by this much (no ceiling here)
    tileMinShowSeconds: 0,            // a drawn tile nothing replaces stays drawn this long (no flash at view edges)
    tileCeilingMode: 'mean',          // how the ceiling counts tiles in flight: 'mean' or 'own' (tiles.js; no ceiling here)
    baseTextureSize: 4096,            // base layer ground texture, capped by MAX_TEXTURE_SIZE
    tileWorkersMax: 4,                // tile worker pool (min with hardwareConcurrency − 1)
    treeDetailMetres: null,           // null keeps the vegetation default (70 m)
    vehicleMinPixels: 0,              // vehicles projecting shorter than this are not drawn
    thinStreetMinPixels: 0,           // a leaf's kerbs, markings and wires narrower than this many pixels are hidden (0: off, desktop; thin-visibility.js)
    landmarkDetailMinPixels: 0,       // a leaf's landmark elements smaller than this many pixels are not drawn, tiered leaves only (0: off, desktop; landmark-tiers.js)
    vehicleDrawMetres: 3000,          // vehicles farther than this from the camera are not drawn (hysteresis 10 %)
    vehicleNearCapacity: 64,          // cars drawn as full models (nearest first)
    vehicleFarCapacity: 512,          // cars drawn as far boxes, per body family
    transitNearCapacity: 16,          // scheduled vehicles drawn as full models; farther ones as far boxes
    liveTransitMinInterval: 0,        // live vehicle positions polled at most this often (s; 0: the scene's interval)
    // A still camera (unmoved for afterMs) redraws the scenery that animates on its own (water, fountains, fades, far
    // traffic boxes) at most every nearMs within nearMetres of its target, every farMs beyond; vehicles and a moving
    // camera every road tick (40 ms). main.js.
    idleFrames: Object.freeze({afterMs: 1500, nearMetres: 300, nearMs: 50, farMs: 100}),
    leanTiles: false,                 // drop CPU copies only Survey reads (height-mode colours)
    airfieldLights: 12000,            // airfield lights drawn at most, one draw call whatever the airfield (airfield-lights.js)
    airfieldObjects: 3000,            // airfield object instances drawn at most: tower, masts, bridges, fence, then ground vehicles last (airfield-objects.js)
    airfieldMastPools: 24,            // floodlight masts that also light the ground at night (airfield-objects.js)
    traffic: true,                    // road traffic simulation and vehicles
    transit: true,                    // scheduled public transport
    trafficCheckpointMb: 16,          // rewind checkpoints of the lane simulation, by their measured cost (REPORT.md 21, 25)
    trafficSignalWindows: 90,         // 120 s signal plan windows kept per controller
    trafficCars: 6000,                // lane-simulated cars at most; new cars enter only below it
    trafficTimetableWindowMin: 90,    // trips held for planning, in minutes around the clock
    trafficLateWindowMin: 15,         // a trip is planned after its scheduled end only this long (plans end <= 6 min late)
    // City massing (?massing=1, massing.js): pixel target for the m1/m2 choice, chunk radius clamp(perDistance · d)
    // from radiusMin, decode workers; hazeCap is haze 2's horizon cap (?haze=2, haze2.js), the only haze value a
    // profile may change. Off by default; these values are read only when the flags are on.
    massing: Object.freeze({pixelTarget: 8, radiusMin: 6000, radiusPerDistance: 6, workers: 2, inFlight: 4, hazeCap: 0.6}),
  }),
  low: Object.freeze({
    name: 'low',
    liveTransitMinInterval: 30,
    idleFrames: Object.freeze({afterMs: 1000, nearMetres: 300, nearMs: 66, farMs: 125}),
    pixelRatioMax: 1.5,
    loadRadius: Object.freeze({min: 1200, perDistance: 3, max: 4000}),
    // ?detailRadius=short (main.js): with the city massing drawn, the detailed tiles only near the camera and no HLOD
    // parent (memory review 2026-12-12). Off by default until the massing is lit at night.
    massingDetail: Object.freeze({loadRadius: Object.freeze({min: 700, perDistance: 1.2, max: 1500}), maxParentLevel: 0}),
    tileBudgetMb: 136,            // leave room for nearby lane traffic and the timetable
    tileCeilingMb: 192,
    idleUnloadSeconds: 120,
    tileGraceSeconds: 10,
    unloadRadiusFactor: 2,
    maxParentLevel: 2,
    maxParentBuilds: 1,
    // The loading rules of REPORT.md section 13–14 (own cost, one heavy build, allowance, minimum display) made walks
    // heavier on the iPhone; phones load as before and keep the flight recorder until a kill shows what to target.
    maxHeavyBuilds: Infinity,
    maxReachLeaves: 2,                       // reach-only leaves per view (tiles.js maxReachLeaves)
    recycleParentWorkers: true,
    leafRawCacheMb: 10,
    tileStartAllowanceMb: 40,
    tileMinShowSeconds: 0,
    tileCeilingMode: 'mean',
    baseTextureSize: 2048,
    tileWorkersMax: 1,
    treeDetailMetres: 45,
    vehicleMinPixels: 4,
    thinStreetMinPixels: 0.75,
    landmarkDetailMinPixels: 0.75,
    vehicleDrawMetres: 1600,
    vehicleNearCapacity: 48,
    vehicleFarCapacity: 256,
    transitNearCapacity: 10,
    leanTiles: true,
    airfieldLights: 4000,
    airfieldObjects: 1200,
    airfieldMastPools: 8,
    traffic: true,
    transit: true,
    trafficCheckpointMb: 4,
    trafficSignalWindows: 30,
    trafficCars: 1500,
    trafficTimetableWindowMin: 90,
    trafficLateWindowMin: 15,
    massing: Object.freeze({pixelTarget: 16, radiusMin: 4000, radiusPerDistance: 4, workers: 1, inFlight: 4, hazeCap: 0.6}),
  }),
  minimal: Object.freeze({
    name: 'minimal',
    liveTransitMinInterval: 30,
    idleFrames: Object.freeze({afterMs: 1000, nearMetres: 300, nearMs: 66, farMs: 125}),
    pixelRatioMax: 1,
    loadRadius: Object.freeze({min: 800, perDistance: 2, max: 2500}),
    massingDetail: Object.freeze({loadRadius: Object.freeze({min: 600, perDistance: 1, max: 1200}), maxParentLevel: 0}),
    tileBudgetMb: 140,
    tileCeilingMb: 200,
    idleUnloadSeconds: 60,
    tileGraceSeconds: 8,
    unloadRadiusFactor: 1.6,
    maxParentLevel: 2,
    maxParentBuilds: 1,
    // The loading rules of REPORT.md section 13–14 (own cost, one heavy build, allowance, minimum display) made walks
    // heavier on the iPhone; phones load as before and keep the flight recorder until a kill shows what to target.
    maxHeavyBuilds: Infinity,
    maxReachLeaves: 1,
    recycleParentWorkers: true,
    leafRawCacheMb: 16,
    tileStartAllowanceMb: 40,
    tileMinShowSeconds: 0,
    tileCeilingMode: 'mean',
    baseTextureSize: 2048,
    tileWorkersMax: 1,
    treeDetailMetres: 30,
    vehicleMinPixels: 8,
    thinStreetMinPixels: 0.75,
    landmarkDetailMinPixels: 0.75,
    vehicleDrawMetres: 1000,
    vehicleNearCapacity: 24,
    vehicleFarCapacity: 128,
    transitNearCapacity: 6,
    leanTiles: true,
    airfieldLights: 1500,
    airfieldObjects: 400,
    airfieldMastPools: 4,
    traffic: false,
    transit: false,
    massing: Object.freeze({pixelTarget: 24, radiusMin: 3000, radiusPerDistance: 3, workers: 1, inFlight: 2, hazeCap: 0.6}),
  }),
});

// Height in pixels of the drawing buffer the game view renders at: the CSS height times the device pixel ratio,
// capped by the profile (renderer.setPixelRatio in main.js). HLOD selection scales with it, so the opening tiles
// must be chosen at this height too: at innerHeight × devicePixelRatio a 3× phone chose twice the detail of
// the game camera and built the same ground again as parents seconds later (REPORT.md section 26).
export const drawingHeight = (profile, cssHeight, devicePixelRatio = 1) =>
  Math.floor(cssHeight * Math.min(devicePixelRatio || 1, profile.pixelRatioMax));

// The detail rule at a camera distance: the profile's own, or its farDetail beyond that rule's distance.
export const detailFor = (profile, distance) =>
  profile.farDetail && distance > profile.farDetail.beyondMetres ? profile.farDetail : profile;

export function loadRadiusFor(profile, distance) {
  const {loadRadius} = detailFor(profile, distance);
  return Math.min(loadRadius.max, Math.max(loadRadius.min, loadRadius.perDistance * distance));
}

export const parentLevelFor = (profile, distance) => detailFor(profile, distance).maxParentLevel;

// The traffic worker's bounds for a profile (REPORT.md sections 21 and 25), passed to loadTrafficState. A missing
// field keeps the simulation's own default.
export const trafficLimits = profile => ({checkpointMb: profile.trafficCheckpointMb, signalWindows: profile.trafficSignalWindows,
  cars: profile.trafficCars, timetableWindow: profile.trafficTimetableWindowMin ? profile.trafficTimetableWindowMin * 60 : undefined,
  lateWindow: profile.trafficLateWindowMin ? profile.trafficLateWindowMin * 60 : undefined});

// The scene owns coverage. A summer clock with no matching service and
// the post-crash profile must not start a second world without its buses.
export function trafficMode(profile,scene,params,survey=false){
  const legacy=profile.traffic && params.get('laneTraffic')==='1';
  const wanted=params.get('trafficPreview');
  const localLanes=Boolean(!legacy && profile.traffic && profile.transit && (!survey || wanted==='1') &&
    wanted!=='0' && params.get('laneTraffic')!=='0' && params.get('transitFollow')!=='0' &&
    params.get('carBubble')!=='0' && scene.transitJunctions?.version===2 &&
    scene.clock?.date && scene.liveTransit?.date===scene.clock.date);
  const mobile=localLanes && profile.leanTiles;
  const driverLimits={...trafficLimits(profile),carBubble:localLanes,transitFollow:localLanes,
    carBubbleRadiusM:localLanes?(mobile?360:600):0};
  if(mobile)Object.assign(driverLimits,{mobileLanes:true,cars:160,signalWindows:6});
  return {laneTraffic:legacy || localLanes,localLanes,driverLimits};
}

// Only the street view fades into the edge of nearby detail. From 600 m to
// 1500 m, ease into the desktop distance rule as the overview takes over.
// Even on minimal, the old far edge at 600 m already exceeds the vehicle
// range including its 10% hysteresis. Tile selection stays independent.
export function hazeFor(profile, distance) {
  const near = Math.max(350, 6 * distance), far = Math.max(2200, 30 * distance);
  if (profile.loadRadius.max === Infinity && profile.loadRadius.perDistance >= 30) return {near, far};
  const radius = loadRadiusFor(profile, distance);
  const t = Math.min(1, Math.max(0, (distance - 600) / 900));
  const overview = t * t * (3 - 2 * t);
  const blend = (local, full) => local + overview * (full - local);
  return {near: blend(Math.min(near, 0.35 * radius), near),
          far: blend(Math.min(far, 1.05 * radius), far)};
}

// Device signals, read once. `gl` limits come from a throwaway WebGL2 context.
export function readSignals(env = globalThis) {
  const media = query => { try { return Boolean(env.matchMedia?.(query).matches); } catch { return false; } };
  const nav = env.navigator ?? {};
  const screen = env.screen ?? {};
  const signals = {
    coarsePointer: media('(pointer: coarse)'),
    hover: media('(hover: hover)'),
    maxTouchPoints: nav.maxTouchPoints ?? 0,
    screenShortSide: Math.min(screen.width ?? Infinity, screen.height ?? Infinity),
    deviceMemoryGb: typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null,
    hardwareConcurrency: nav.hardwareConcurrency ?? null,
    devicePixelRatio: env.devicePixelRatio ?? 1,
    maxTextureSize: null,
    maxRenderbufferSize: null,
  };
  try {
    const canvas = env.document?.createElement('canvas');
    const gl = canvas?.getContext('webgl2');
    if (gl) {
      signals.maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
      signals.maxRenderbufferSize = gl.getParameter(gl.MAX_RENDERBUFFER_SIZE);
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    // No WebGL2: the viewer reports that itself.
  }
  return signals;
}

// Which profile the signals ask for, and why (reasons are shown in ?perf=1 and kept in window.__viewer.profile).
export function classify(signals) {
  const reasons = [];
  if (signals.coarsePointer && !signals.hover) reasons.push('touch-first device');
  if (signals.screenShortSide < 600) reasons.push(`small screen (${signals.screenShortSide} px)`);
  if (signals.deviceMemoryGb != null && signals.deviceMemoryGb <= 4) reasons.push(`${signals.deviceMemoryGb} GB device memory`);
  if (signals.maxTextureSize != null && signals.maxTextureSize < 8192) reasons.push(`MAX_TEXTURE_SIZE ${signals.maxTextureSize}`);
  return {name: reasons.length ? 'low' : 'high', reasons};
}

// Crash guard: a marker is set while the page is open and visible and removed when it is hidden or left. A
// marker found at start means the previous load in this tab ended without either: the browser killed it.
export const GUARD_KEY = 'vt-load-guard-v1';
const GUARD_MS = 15 * 60 * 1000;
export function crashGuard(storage = globalThis.sessionStorage, env = globalThis, now = () => Date.now()) {
  let previous = null;
  try {
    const raw = storage?.getItem(GUARD_KEY);
    const value = raw ? JSON.parse(raw) : null;
    if (value && now() - value.at < GUARD_MS) previous = value;
  } catch { /* storage unavailable or malformed */ }
  const mark = profile => { try { storage?.setItem(GUARD_KEY, JSON.stringify({at: now(), profile})); } catch { /* full or blocked */ } };
  const clear = () => { try { storage?.removeItem(GUARD_KEY); } catch { /* blocked */ } };
  return {
    previous,
    arm(profile) {
      mark(profile);
      env.addEventListener?.('pagehide', clear);
      env.document?.addEventListener?.('visibilitychange', () => {
        if (env.document.visibilityState === 'hidden') clear(); else mark(profile);
      });
    },
    clear,
  };
}

// The profile for this page. options: search (location.search), survey (boolean), signals, guard.
export function chooseProfile({search = '', survey = false, signals = null, guard = null} = {}) {
  const params = new URLSearchParams(search);
  const forced = params.get('profile');
  if (Object.hasOwn(PROFILES, forced)) return {...PROFILES[forced], reasons: [`?profile=${forced}`], signals, forced: true};
  if (survey) return {...PROFILES.high, reasons: ['Survey mode'], signals, forced: false};
  const {name, reasons} = classify(signals ?? {});
  if (guard?.previous && name !== 'high') {
    return {...PROFILES.minimal, reasons: [...reasons, `previous load in this tab ended unexpectedly (${guard.previous.profile})`],
      signals, forced: false, recovered: true};
  }
  return {...PROFILES[name], reasons, signals, forced: false};
}

// A real reload discards the old document. A page cached for Back/Forward must keep its scene and
// listen for a later permanent departure, even after several trips through the page cache.
export function onPageDiscard(release, env = globalThis) {
  function leave(event) {
    if (event.persisted) return;
    env.removeEventListener('pagehide', leave);
    release();
  }
  env.addEventListener('pagehide', leave);
}
