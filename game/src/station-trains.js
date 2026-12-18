// Dated trains at one station (harness/rail_service.py): consists on the mapped tracks, braking into and
// accelerating out of the platform track the timetable publishes, standing between, a click record per train and a
// departure board drawn from the same calls. Positions come from the published timetable, not from live locations;
// an optional live feed (station-live.js) adds the delays it reports.
import * as THREE from 'three';
import {stationLive} from './station-live.js';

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
    return {id: 'train-' + call.trip, properties: {kind: 'train',
      name: [call.line || call.category, call.number].filter(Boolean).join(' ') + ' → ' + call.destination
        + (call.platform ? ' · Gleis ' + call.platform : ''),
      inspectionRows: {
        Train: [call.category, call.number].filter(Boolean).join(' '), Line: call.line, From: call.origin,
        To: call.destination, Gleis: call.platform ? call.platform + (call.platform_estimate ? ' (estimated: ' + call.platform_estimate + ')' : '') : 'Not published',
        Arrival: call.arrival != null ? formatClock(call.arrival) + late(arrive) : null,
        Departure: call.departure != null ? formatClock(call.departure) + late(leave) : null,
        Status: report?.canceled ? 'Cancelled' : null,
        Delay: live?.active() ? (report ? (Math.max(arrive, leave) >= 60 ? '+' + Math.round(Math.max(arrive, leave) / 60) + ' min' : 'On time')
          : 'No live report for this train') : null,
        Operator: call.operator, Vehicle: call.consist.name, 'Service date': service.date,
        Evidence: 'Published GTFS timetable · position estimated on mapped tracks' + (live?.active() ? ' · delay from ' + live.source : ''),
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
    for (const b of boards) b.update(time, delayMap);
    const key = [...active].join() + Math.round(time);
    const changed = key !== lastKey;
    lastKey = key;
    return changed;
  }

  const boards = (service.boards ?? []).map(spec => stationBoard(service, spec, calls, model, scene, live));
  const board = boards[0] ?? null;
  return {tick, calls, service, board, boards, stats: () => ({calls: calls.length, drawn: drawn.length, active: trains.size})};
}

// An SBB-style board: white type on dark blue, time, line, destination, Gleis and the reported delay.
const BOARD_BLUE = '#2d327d', BOARD_TEXT = '#ffffff', BOARD_LATE = '#ffde15';

// Draws one board face (an SBB-style table) on a canvas: the same code for every board and for checks.
export function drawBoardFace(canvas, {title, kind, rows, time, footer}) {
  const g = canvas.getContext('2d');
  g.fillStyle = BOARD_BLUE; g.fillRect(0, 0, canvas.width, canvas.height);
  g.fillStyle = BOARD_TEXT; g.textBaseline = 'middle';
  g.font = 'bold 44px system-ui, sans-serif';
  g.fillText(title, 28, 40);
  g.textAlign = 'right'; g.fillText(formatClock(time), canvas.width - 28, 40); g.textAlign = 'left';
  g.fillStyle = 'rgba(255,255,255,.35)'; g.fillRect(28, 72, canvas.width - 56, 2);
  g.font = '24px system-ui, sans-serif'; g.fillStyle = 'rgba(255,255,255,.75)';
  g.fillText('Zeit', 28, 96); g.fillText('Linie', 140, 96); g.fillText(kind === 'arrival' ? 'Von' : 'Nach', 300, 96);
  g.textAlign = 'right'; g.fillText('Gleis', canvas.width - 28, 96); g.textAlign = 'left';
  rows.forEach((r, i) => {
    const y = 140 + i * 48;
    g.font = 'bold 34px system-ui, sans-serif'; g.fillStyle = BOARD_TEXT;
    g.fillText(formatClock(r.time), 28, y);
    const label = r.call.line || r.call.category;
    g.font = 'bold 26px system-ui, sans-serif';
    const w = g.measureText(label).width + 20;
    g.fillStyle = BOARD_TEXT; g.fillRect(140, y - 18, w, 36);
    g.fillStyle = BOARD_BLUE; g.fillText(label, 150, y + 1);
    g.font = '32px system-ui, sans-serif'; g.fillStyle = BOARD_TEXT;
    let place = r.place;
    while (g.measureText(place).width > 520 && place.length > 4) place = place.slice(0, -2) + '…';
    g.fillText(place, 300, y);
    if (r.canceled) {
      g.fillStyle = BOARD_LATE; g.font = 'bold 26px system-ui, sans-serif';
      g.fillText('Ausfall', 800, y);
    } else if (r.delay >= 60) {
      g.fillStyle = BOARD_LATE; g.font = 'bold 28px system-ui, sans-serif';
      g.fillText('+' + Math.round(r.delay / 60) + "'", 840, y);
    }
    g.fillStyle = BOARD_TEXT; g.font = 'bold 34px system-ui, sans-serif'; g.textAlign = 'right';
    g.fillText(r.track, canvas.width - 28, y); g.textAlign = 'left';
  });
  g.font = '20px system-ui, sans-serif'; g.fillStyle = 'rgba(255,255,255,.6)'; g.textBaseline = 'alphabetic';
  g.fillText(footer, 28, canvas.height - 18);
  g.textBaseline = 'middle';
}

export function stationBoard(service, spec, calls, model, scene, live) {
  const kind = spec.kind === 'arrival' ? 'arrival' : 'departure';
  const title = kind === 'arrival' ? 'Ankunft' : 'Abfahrt';
  const canvas = document.createElement('canvas');
  canvas.width = 1024; canvas.height = 576;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  const width = spec.width_m ?? 4.8, height = width * canvas.height / canvas.width;
  const face = new THREE.MeshBasicMaterial({map: texture, toneMapped: false});
  const back = new THREE.MeshStandardMaterial({color: '#3c4044', roughness: .6});
  const root = new THREE.Group();
  root.name = (kind === 'arrival' ? 'Arrival' : 'Departure') + ' board ' + service.station;
  const panel = new THREE.Mesh(new THREE.BoxGeometry(width + .16, height + .16, .18), [back, back, back, back, face, back]);
  panel.position.y = (spec.height_m ?? 2.6) + height / 2;
  const post = new THREE.Mesh(new THREE.BoxGeometry(.22, spec.height_m ?? 2.6, .22), back);
  post.position.y = (spec.height_m ?? 2.6) / 2;
  root.add(panel, post);
  const [x, z] = model.project(spec.at);
  root.position.set(x, model.elevation(x, z), z);
  // Facing is a compass bearing: the board's front looks along it (+Z is south at no rotation).
  root.rotation.y = Math.PI - (spec.facing_deg ?? 180) * Math.PI / 180;
  let rows = [], drawnMinute = null, drawnLive = null;
  root.userData.inspectMoving = () => ({read: () => ({id: 'board-' + service.station, properties: {
    kind: kind + ' board', name: title + ' · ' + service.station,
    inspectionRows: Object.fromEntries(rows.map(r => [formatClock(r.time) + ' ' + (r.call.line || r.call.category),
      r.place + ' · Gleis ' + r.track + (r.canceled ? ' · Ausfall' : r.delay >= 60 ? ' · +' + Math.round(r.delay / 60) + "'" : '')]).concat([
      ['Evidence', 'Published GTFS timetable for ' + service.date + (live?.active() ? ' · delays from ' + live.source : ' · no live delays')]]))}})});
  scene.add(root);

  function draw(time) {
    drawBoardFace(canvas, {title, kind, rows, time,
      footer: live?.active() ? 'Echtzeit · ' + live.source + (live.feedTime() ? ' · Stand ' + new Date(live.feedTime()).toLocaleTimeString('de-CH', {hour: '2-digit', minute: '2-digit', timeZone: service.timeZone ?? 'Europe/Zurich'}) : '')
        : 'Fahrplan ' + service.date + ' · keine Echtzeitdaten'});
    texture.needsUpdate = true;
  }

  return {root, rows: () => rows, update(time, delays) {
    const minute = Math.floor(time / 60), version = live ? live.version() + (live.active() ? 'a' : 'i') : null;
    if (minute === drawnMinute && version === drawnLive) return false;
    drawnMinute = minute; drawnLive = version;
    rows = boardRows(calls, time, kind, spec.rows ?? 9, delays);
    draw(time);
    return true;
  }};
}
