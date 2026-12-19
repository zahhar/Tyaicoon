// Dated trains at one station (harness/rail_service.py): consists on the mapped tracks, braking into and
// accelerating out of the platform track the timetable publishes, standing between, a click record per train and a
// station board (station-board.js) fed by the same calls. Positions come from the published timetable, not from live locations;
// an optional live feed (station-live.js) adds the delays it reports.
import * as THREE from 'three';
import {stationLive} from './station-live.js';
import {t, locale} from './i18n.js';

const BRAKE = 0.55, ACCEL = 0.45, CRUISE = 16;  // m/s², m/s: an estimated station approach, not measured running
const ESTIMATED_END_S = 180, ESTIMATED_START_S = 300;  // standing time of a train the feed does not link
const CAR_GAP_M = 0.8, BODY_LIFT_M = 1.0;
const DEFAULT_CONSIST = {length_m: 75, cars: 4, height_m: 4.0, width_m: 2.9, body: '#d7dadb', accent: '#c60018',
  roof: '#9aa0a3', name: 'Train (body estimated)'};

// A reported delay: a number of seconds for both events, or {arrival, departure, canceled} with either missing.
export function delayOf(entry, kind = 'departure') {
  if (entry == null) return 0;
  if (typeof entry === 'number') return entry;
  return entry[kind] ?? entry.departure ?? entry.arrival ?? 0;
}

// The timeline moved by the reported delays: a call that arrives late stands later, one that leaves late stands longer.
export function shifted(times, entry) {
  const arrive = delayOf(entry, 'arrival'), leave = delayOf(entry, 'departure');
  return {
    arrival: times.arrival != null ? times.arrival + arrive : null,
    departure: times.departure != null ? times.departure + leave : null,
    standFrom: times.standFrom + (times.arrival != null ? arrive : leave),
    standUntil: times.standUntil + (times.departure != null ? leave : arrive),
  };
}

// "RE48 → Zürich HB · Gleis 3 · Abfahrt 13:17": line, destination, track and the time of the call here (the departure,
// or the arrival of a train that ends here). The train number is in the details, not in the title.
export function trackText(call) {
  return call.platform_estimate ? t('Track {track} (estimated: {why})', {track: call.platform, why: call.platform_estimate}) : t('Track {track}', {track: call.platform});
}
export function trainTitle(call) {
  const parts = [t('{line} → {destination}', {line: call.line || call.category || '', destination: call.destination})];
  if (call.platform) parts.push(t('Track {track}', {track: call.platform}) + (call.platform_estimate ? '*' : ''));
  if (call.departure != null) parts.push(t('Departure {time}', {time: formatClock(call.departure)}));
  else if (call.arrival != null) parts.push(t('Arrival {time}', {time: formatClock(call.arrival)}));
  return parts.join(' · ');
}

// Metres covered in `t` seconds from or to a standstill: constant acceleration, then cruising.
export function runout(t, rate) {
  const ramp = CRUISE / rate;
  return t <= ramp ? 0.5 * rate * t * t : 0.5 * CRUISE * ramp + CRUISE * (t - ramp);
}

// The call's timeline on the station clock (seconds of the service day). A call that continues as another train
// hands over at its arrival; the next call stands from then. Missing ends stand for an estimated time.
export function timeline(call, dwell) {
  let arrival = call.arrival, departure = call.departure;
  if (arrival != null && departure != null && departure - arrival < dwell) {
    const middle = (arrival + departure) / 2;
    arrival = middle - dwell / 2;
    departure = middle + dwell / 2;
  }
  const standFrom = arrival ?? call.stands_from ?? departure - ESTIMATED_START_S;
  const standUntil = departure ?? (call.continues != null ? arrival : call.stands_until ?? arrival + ESTIMATED_END_S);
  return {arrival, departure, standFrom, standUntil};
}

// Centre of the consist along its path at `time`, or null when no part of it is inside the district.
export function centreAt(call, planned, time, length, pathLength, delay = 0) {
  const times = shifted(planned, delay), t = time;
  const half = length / 2;
  let m;
  if (times.arrival != null && t < times.arrival) m = call.stop_m - runout(times.arrival - t, BRAKE);
  else if (t <= times.standUntil) m = call.stop_m;
  else if (times.departure != null) m = call.stop_m + runout(t - times.departure, ACCEL);
  else return null;
  if (t < times.standFrom && times.arrival == null) return null;
  return m + half < 0 || m - half > pathLength ? null : m;
}

function sampler(path, project) {
  const points = path.line.map(([lon, lat, m]) => {
    const [x, z] = project([lon, lat]);
    return {x, z, m};
  });
  const length = points.at(-1).m;
  function at(m) {
    let i = 1;
    while (i < points.length - 1 && points[i].m < m) i++;
    const a = points[i - 1], b = points[i], f = Math.max(0, Math.min(1, (m - a.m) / ((b.m - a.m) || 1)));
    return {x: a.x + (b.x - a.x) * f, z: a.z + (b.z - a.z) * f, yaw: Math.atan2(b.x - a.x, b.z - a.z)};
  }
  const hidden = m => m < 0 || m > length || path.tunnels.some(([a, b]) => m >= a && m <= b);
  return {at, length, hidden};
}

export function formatClock(seconds) {
  const s = ((Math.round(seconds) % 86400) + 86400) % 86400;
  return String(Math.floor(s / 3600)).padStart(2, '0') + ':' + String(Math.floor(s / 60) % 60).padStart(2, '0');
}

// Departures (and arrivals of trains that end here) after `time`, in board order.
export function boardRows(calls, time, kind = 'departure', limit = 9, delays = new Map()) {
  return calls
    .filter(c => c[kind] != null && c[kind] + delayOf(delays.get(c.trip), kind) >= time - 30)
    .sort((a, b) => a[kind] - b[kind] || (a.trip < b.trip ? -1 : 1))
    .slice(0, limit)
    .map(c => ({call: c, time: c[kind], delay: delayOf(delays.get(c.trip), kind), canceled: Boolean(delays.get(c.trip)?.canceled),
      place: kind === 'departure' ? c.destination : c.origin, track: c.platform ? c.platform + (c.platform_estimate ? '*' : '') : '–'}));
}

function carMeshes(consist, materials) {
  const group = new THREE.Group();
  const cars = Math.max(1, consist.cars), length = (consist.length_m - CAR_GAP_M * (cars - 1)) / cars;
  const body = new THREE.BoxGeometry(consist.width_m, consist.height_m, length);
  const band = new THREE.BoxGeometry(consist.width_m + 0.04, consist.height_m * 0.22, length - 0.6);
  const roof = new THREE.BoxGeometry(consist.width_m * 0.8, 0.25, length - 0.4);
  const line = new THREE.BoxGeometry(consist.width_m + 0.05, 0.35, length - 0.2);
  for (let i = 0; i < cars; i++) {
    const car = new THREE.Group();
    car.add(new THREE.Mesh(body, materials.body));
    const windows = new THREE.Mesh(band, materials.windows);
    windows.position.y = consist.height_m * 0.14;
    const stripe = new THREE.Mesh(line, materials.accent);
    stripe.position.y = -consist.height_m * 0.3;
    const top = new THREE.Mesh(roof, materials.roof);
    top.position.y = consist.height_m / 2 + 0.12;
    car.add(windows, stripe, top);
    car.userData.length = length;
    group.add(car);
  }
  group.userData.carLength = length;
  group.userData.dispose = () => [body, band, roof, line].forEach(g => g.dispose());
  return group;
}

function materialsFor(consist, cache) {
  const key = [consist.body, consist.accent, consist.roof].join();
  if (!cache.has(key)) cache.set(key, {
    body: new THREE.MeshStandardMaterial({color: consist.body, roughness: .55, metalness: .1}),
    accent: new THREE.MeshStandardMaterial({color: consist.accent, roughness: .5}),
    roof: new THREE.MeshStandardMaterial({color: consist.roof, roughness: .8}),
    windows: new THREE.MeshStandardMaterial({color: '#20262b', roughness: .2, metalness: .3,
      emissive: '#f4dca0', emissiveIntensity: 0}),
  });
  return cache.get(key);
}

export async function stationTrains({data, baseUrl, scene, model, clock, live: given = null}) {
  const reference = data.railService;
  const response = await fetch(new URL(reference.file, new URL(baseUrl, location.href)).href);
  if (!response.ok) throw Error('Could not load the station timetable (' + response.status + ').');
  const service = await response.json();
  if (service.version !== 1) throw Error('Unsupported station timetable.');
  // Delays only where the server offers them (docs/BUILD.md): `live.url` is relative to the page.
  const live = given ?? (service.live?.url ? stationLive({url: new URL(service.live.url, location.href).href, clock}) : null);
  live?.start();
  const paths = service.paths.map(path => sampler(path, model.project));
  const calls = service.calls.map((call, index) => ({...call, index,
    consist: {...DEFAULT_CONSIST, ...(call.consist ?? {})}, times: timeline(call, service.dwell_s ?? 40)}));
  const drawn = calls.filter(c => c.path != null);
  const materials = new Map(), trains = new Map();
  const delays = () => live?.delays() ?? new Map();

  function record(call) {
    const report = delays().get(call.trip);
    const arrive = delayOf(report, 'arrival'), leave = delayOf(report, 'departure');
    const late = seconds => seconds >= 60 ? ' (+' + Math.round(seconds / 60) + "')" : '';
    const worst = Math.max(arrive, leave);
    return {id: 'train-' + call.trip, properties: {kind: 'train',
      name: trainTitle(call),
      inspectionRows: {
        [t('Train')]: [call.category, call.line].filter(Boolean).join(' ') || null,
        [t('Train number')]: call.number || null,
        [t('From')]: call.origin, [t('To')]: call.destination,
        [t('Track')]: call.platform ? trackText(call) : t('Not published'),
        [t('Arrival')]: call.arrival != null ? formatClock(call.arrival) + late(arrive) : null,
        [t('Departure')]: call.departure != null ? formatClock(call.departure) + late(leave) : null,
        [t('Status')]: report?.canceled ? t('Cancelled') : null,
        [t('Delay')]: live?.active() ? (report ? (worst >= 60 ? t('+{n} min', {n: Math.round(worst / 60)}) : t('On time')) : t('No live report for this train')) : null,
        [t('Operator')]: call.operator, [t('Vehicle')]: call.consist.name, [t('Timetable day')]: service.date,
        [t('Evidence')]: t('Published GTFS timetable · position estimated on the mapped tracks') + (live?.active() ? t(' · delay from {source}', {source: live.source}) : ''),
      }}};
  }

  // The group sits at the middle of its visible cars, so its click tag and picking anchor on the train itself.
  const spot = new THREE.Vector3();
  function place(call, group, centre) {
    const sample = paths[call.path];
    const {height_m: height} = call.consist;
    const carLength = group.userData.carLength;
    let front = centre + call.consist.length_m / 2;
    const shown = [];
    for (const car of group.children) {
      const middle = front - carLength / 2;
      front -= carLength + CAR_GAP_M;
      car.visible = !sample.hidden(middle);
      if (!car.visible) continue;
      const {x, z, yaw} = sample.at(middle);
      car.userData.at = {x, y: model.elevation(x, z) + BODY_LIFT_M + height / 2, z};
      car.rotation.set(0, yaw, 0);
      shown.push(car);
    }
    if (!shown.length) return 0;
    spot.set(0, 0, 0);
    for (const car of shown) spot.add(car.position.set(car.userData.at.x, car.userData.at.y, car.userData.at.z));
    spot.divideScalar(shown.length);
    group.position.copy(spot);
    for (const car of shown) car.position.set(car.userData.at.x - spot.x, car.userData.at.y - spot.y, car.userData.at.z - spot.z);
    return shown.length;
  }

  let lastKey = '';
  function tick() {
    const time = clock.seconds(), delayMap = delays();
    const active = new Set();
    for (const call of drawn) {
      const sample = paths[call.path];
      if (delayMap.get(call.trip)?.canceled) continue;
      const centre = centreAt(call, call.times, time, call.consist.length_m, sample.length, delayMap.get(call.trip));
      if (centre == null) continue;
      let train = trains.get(call.trip);
      if (!train) {
        train = carMeshes(call.consist, materialsFor(call.consist, materials));
        train.name = 'Train ' + call.trip;
        train.userData.inspectMoving = () => ({read: () => record(call)});
        scene.add(train);
        trains.set(call.trip, train);
      }
      if (place(call, train, centre)) active.add(call.trip);
    }
    for (const [trip, train] of trains) {
      train.visible = active.has(trip);
      if (!train.visible) {
        scene.remove(train);
        train.userData.dispose();
        trains.delete(trip);
      }
    }
    const key = [...active].join() + Math.round(time);
    const changed = key !== lastKey;
    lastKey = key;
    return changed;
  }

  // What the station board (station-board.js) shows: the next calls of a kind, the reported changes and where they come from.
  const clockText = ms => new Date(ms).toLocaleTimeString(locale(), {hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: service.timeZone ?? 'Europe/Zurich'});
  return {
    tick, calls, service,
    title: service.title ?? service.station,
    buildings: new Set(service.buildings ?? []),
    rows: (kind, time, limit = 9) => boardRows(calls, time, kind, limit, delays()),
    footer: () => live?.active()
      ? t('Live data · {source}', {source: live.source}) + (live.feedTime() ? t(' · as of {time}', {time: clockText(live.feedTime())}) : '')
      : t('Timetable {date} · no live data', {date: service.date}),
    version: () => (live ? live.version() + (live.active() ? 'a' : 'i') : 'x'),
    stats: () => ({calls: calls.length, drawn: drawn.length, active: trains.size}),
  };
}
