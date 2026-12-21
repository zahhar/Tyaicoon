// The stops of the bench route on a tiled scene (game/README.md, "Measure performance").
//
// The original route (perf.js runBench) starts with a whole-scene overview, which suits a small single-file scene.
// A tiled city of tens of kilometres cannot be viewed that way: the overview would load far too much. Its route is a
// list of stops instead, the views a visitor really uses, each held after the tiles have streamed in.
//
// The scene manifest may carry its own list:
//   "bench": {"stops": [{"name", "lon", "lat", "distance_m", "heading_deg", "tilt_deg", "hour"}, ...]}
// `lon, lat, distance_m, heading_deg, tilt_deg` are the experience block's home view (and the `cam=` URL parameter,
// hud/share.js); a stop may give `"cam": "lon,lat,distance,heading,tilt"` instead. `hour` ("HH:MM", the city's local
// time) is optional and makes the stop a night or day view. A tiled scene without a list gets the route derived from
// its home view (deriveTiledStops); a scene that is not tiled keeps the original route. Nothing here names a place.
import {decodeCamera, validTime} from './hud/share.js';

export const STREET_DISTANCE_M = 300;
export const DISTRICT_DISTANCE_M = 2500;
export const FAR_DISTANCE_CAP_M = 6000;   // no derived stop is farther than this from the home target
export const NIGHT_HOUR = '22:00';
export const STOP_TIMEOUT_MS = 20000;
export const MAX_STOPS = 12;
const rad = Math.PI / 180;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

// raw: the manifest's `bench.stops`. Returns {stops, problems}: valid stops as {name, lon, lat, distance_m, heading_deg,
// tilt_deg, hour}, and one sentence for each entry that was dropped (a bad entry never stops the others).
export function parseBenchStops(raw) {
  const stops = [], problems = [];
  if (raw === undefined || raw === null) return {stops, problems};
  if (!Array.isArray(raw)) return {stops, problems: ['bench.stops is not a list']};
  const names = new Set();
  raw.forEach((entry, index) => {
    const label = `bench.stops[${index}]`;
    if (!entry || typeof entry !== 'object') return problems.push(`${label} is not an object`);
    const name = typeof entry.name === 'string' ? entry.name.trim() : '';
    if (!name) return problems.push(`${label} has no name`);
    if (names.has(name)) return problems.push(`${label} repeats the name "${name}"`);
    let view;
    if (entry.cam !== undefined) {
      const camera = decodeCamera(entry.cam);
      if (!camera) return problems.push(`${label} ("${name}") has an invalid cam`);
      view = {lon: camera.lon, lat: camera.lat, distance_m: camera.distance, heading_deg: -camera.azimuth / rad, tilt_deg: camera.polar / rad};
      view.heading_deg = ((view.heading_deg % 360) + 360) % 360;
    } else {
      const {lon, lat, distance_m: distance} = entry;
      const heading = entry.heading_deg ?? 0, tilt = entry.tilt_deg ?? 55;
      if (![lon, lat, distance, heading, tilt].every(Number.isFinite) || Math.abs(lon) > 180 || Math.abs(lat) > 90 ||
          distance <= 0 || tilt < 0 || tilt > 89.9) return problems.push(`${label} ("${name}") needs lon, lat, distance_m > 0 and tilt_deg in [0, 89.9]`);
      view = {lon, lat, distance_m: distance, heading_deg: ((heading % 360) + 360) % 360, tilt_deg: tilt};
    }
    if (entry.hour !== undefined && !validTime(entry.hour)) return problems.push(`${label} ("${name}") has an hour that is not HH:MM`);
    names.add(name);
    stops.push({name, ...view, hour: entry.hour ?? null});
  });
  if (stops.length > MAX_STOPS) {
    problems.push(`bench.stops has ${stops.length} stops; only the first ${MAX_STOPS} are used`);
    stops.length = MAX_STOPS;
  }
  return {stops, problems};
}

// The route of a tiled scene without a list, from the resolved experience block (experience.js: scene metres,
// `home: {target: {x, z}, distance, azimuth, polar}`, zoom range): home, a street stop, a district stop, a far stop and
// home at night. Every stop looks at the home target and none is farther than FAR_DISTANCE_CAP_M, so the tile load
// of the whole route stays that of the visitor's own start. Stops the zoom range squeezes onto one distance are dropped.
export function deriveTiledStops(experience) {
  const {home, minDistance = 6, maxDistance = Infinity} = experience;
  const limit = Math.min(FAR_DISTANCE_CAP_M, maxDistance);
  const at = (name, distance, polar = home.polar, hour = null) => ({
    name, target: {x: home.target.x, z: home.target.z}, distance: clamp(distance, minDistance, limit),
    azimuth: home.azimuth, polar, hour,
  });
  const day = [
    at('home', home.distance),
    at('street', STREET_DISTANCE_M, Math.max(home.polar, 65 * rad)),
    at('district', DISTRICT_DISTANCE_M),
    at('far', FAR_DISTANCE_CAP_M),
  ];
  const kept = day.filter((stop, index) => index === 0 || Math.abs(stop.distance - day[index - 1].distance) > 1);
  return [...kept, {...at('home-night', home.distance), hour: NIGHT_HOUR}];
}

// The stops the viewer flies, in scene metres: null for the original route. `data` is the scene manifest, `experience` the
// resolved block (experience.js), `project([lon, lat]) -> [x, z]` the scene projection, `tiled` whether tiles stream.
// A list in the manifest is used whether or not the scene is tiled. Returns {stops, problems, source} or null.
export function resolveBenchStops(data, experience, project, {tiled}) {
  const listed = data?.bench?.stops;
  if (listed !== undefined && listed !== null) {
    const {stops, problems} = parseBenchStops(listed);
    if (stops.length) {
      return {source: 'manifest', problems, stops: stops.map(stop => {
        const [x, z] = project([stop.lon, stop.lat]);
        return {name: stop.name, target: {x, z}, distance: clamp(stop.distance_m, experience.minDistance, experience.maxDistance),
          azimuth: -stop.heading_deg * rad, polar: stop.tilt_deg * rad, hour: stop.hour};
      })};
    }
    if (!tiled) return null;
    return {source: 'derived', problems: [...problems, 'bench.stops has no usable stop; the derived route is used'],
      stops: deriveTiledStops(experience)};
  }
  return tiled ? {source: 'derived', problems: [], stops: deriveTiledStops(experience)} : null;
}

// Wait for the streaming to settle at a stop, at most `timeoutMs`. `settled()` is the tile manager's test, `frame()` a
// promise for the next animation frame, `now()` the clock in ms. The wanted set is only refreshed by a rendered frame,
// so at least `minFrames` frames pass first, and the test must hold on two frames in a row. A hidden tab stops the
// animation frames: the wait is then cut by a timer, so the stop is still reported. Returns
// {status: 'settled' | 'timeout', ms, frames}.
export async function waitForSettled({settled, frame, now = () => performance.now(), timeoutMs = STOP_TIMEOUT_MS, minFrames = 3}) {
  const start = now();
  let frames = 0, quiet = 0;
  for (;;) {
    const left = timeoutMs - (now() - start);
    let timer;
    const drawn = await Promise.race([
      frame().then(() => true),
      new Promise(resolve => { timer = setTimeout(() => resolve(false), Math.max(0, left)); }),
    ]);
    clearTimeout(timer);
    if (drawn) {
      frames++;
      quiet = frames >= minFrames && settled() ? quiet + 1 : 0;
    }
    const ms = now() - start;
    if (quiet >= 2) return {status: 'settled', ms: Math.round(ms), frames};
    if (!drawn || ms >= timeoutMs) return {status: 'timeout', ms: Math.round(ms), frames};
  }
}
