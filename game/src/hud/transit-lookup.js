// What the timetable says about one stop, for the details of a stop and of a bus (game/README.md, section 4, "Details").
// Pure functions over the transit service data (`stops` {id: [name, lon, lat]}, `patterns` [{shape, stops}], `trips`
// [[id, route, mode, destination, patternIndex, times]], `shapes`), so they run in node tests. The indexes are built on first use
// and kept: a pattern list of a few hundred entries, not the thousands of trips.

export const metresBetween = (lon0, lat0, lon1, lat1) => Math.hypot((lon1 - lon0) * 111320 * Math.cos((lat0 + lat1) / 2 * Math.PI / 180), (lat1 - lat0) * 110574);
// A departure as the stop board writes it: the scheduled time, or with a live delay the predicted time and then the
// scheduled one ("14:08 (live, sched. 14:05)"); "(live)" when the prediction is the scheduled time; "14:05 cancelled" for a
// trip the operator cancelled or that skips this stop.
export const departureTime = d => d.cancelled ? `${d.time} cancelled` : d.expected == null ? d.time :
  d.expected === d.time ? `${d.time} (live)` : `${d.expected} (live, sched. ${d.time})`;
export const clockText = seconds => { const s = Math.floor(((seconds % 86400) + 86400) % 86400 / 60); return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`; };
const byRoute = (a, b) => String(a).localeCompare(String(b), 'en', {numeric: true});

// A dated feed can cross a DST boundary. Convert the actual instant of each
// departure, including previous-day negative offsets, into local civil time.
export function serviceTimeText(data, fallback = clockText) {
  if (!Number.isFinite(data.serviceDayStart) || !data.serviceTimeZone) return fallback;
  const fmt = new Intl.DateTimeFormat('en-GB', {timeZone:data.serviceTimeZone,
    hourCycle:'h23', hour:'2-digit', minute:'2-digit'});
  return seconds => fmt.format((data.serviceDayStart + seconds) * 1000);
}

export function createTransitLookup(data) {
  const format = serviceTimeText(data);
  let patternsByStop = null, tripsByPattern = null;
  function build() {
    if (patternsByStop) return;
    patternsByStop = new Map();
    data.patterns.forEach((pattern, key) => pattern.stops.forEach((id, index) => {
      if (!patternsByStop.has(id)) patternsByStop.set(id, []);
      patternsByStop.get(id).push([key, index]);
    }));
    tripsByPattern = new Map();
    for (const trip of data.trips) {
      if (!tripsByPattern.has(trip[4])) tripsByPattern.set(trip[4], []);
      tripsByPattern.get(trip[4]).push(trip);
    }
  }
  // The stops of the timetable that are this stop: the same name within `reach` metres (the two sides of a street have two ids), or,
  // where the timetable names it differently from the map, the stops standing within `near` metres of it.
  function idsAt(name, lon, lat, reach = 120, near = 45) {
    const named = [], close = [];
    for (const [id, [stopName, x, y]] of Object.entries(data.stops)) {
      const d = metresBetween(lon, lat, x, y);
      if (stopName === name && d <= reach) named.push(id);
      else if (d <= near) close.push(id);
    }
    return named.length ? named : close;
  }
  // {routes: [{route, mode, shapes: [shape keys], destinations}], next: [{route, time, destination, seconds}]} at `seconds` of the day.
  // delayOf(tripId) -> {delay, reported, predicted, cancelled, skipped} | null (transit-live.js): a departure with a live
  // delay also carries `expected`
  // (its predicted time, as text) and `expectedSeconds`, `delay` and `reported`; it counts while its predicted time is to
  // come, so a late bus whose scheduled time has passed is still on the board. Departures are in predicted order.
  function atStop(name, lon, lat, seconds, limit = 4, platformId = null, delayOf = null) {
    build();
    // The card's route counts refer to one platform. Keep departures and route highlights on that same platform.
    const ids = platformId != null && Object.hasOwn(data.stops, platformId) ? [String(platformId)]
      : data.platformStops == null ? idsAt(name, lon, lat) : [];
    const routes = new Map(), departures = [];
    for (const id of ids) {
      for (const [key, index] of patternsByStop.get(id) ?? []) {
        const pattern = data.patterns[key];
        for (const trip of tripsByPattern.get(key) ?? []) {
          const line = trip[2] + '/' + trip[1];
          const entry = routes.get(line) ?? routes.set(line, {route: trip[1], mode: trip[2], shapes: new Set(), destinations: new Set()}).get(line);
          entry.shapes.add(pattern.shape);
          entry.destinations.add(trip[3]);
          if (index < pattern.stops.length - 1) {
            const at = trip[5][index * 2 + 1];
            // Only a trip within the hour can still be late enough to matter; most are not asked about at all.
            const live = delayOf && at >= seconds - 3600 && at <= seconds + 7200 ? delayOf(trip[0]) : null;
            // Cancelled by the operator, or not calling at this stop (a skipped stop): kept on the board at its scheduled
            // time and marked, so the passenger sees the bus is not coming.
            const cancelled = Boolean(live?.cancelled || live?.skipped?.includes(String(id)));
            const delay = !cancelled && Number.isFinite(live?.delay) ? live.delay : null;
            const expected = at + (delay ?? 0);
            if (cancelled ? at >= seconds : expected >= seconds) departures.push({
              route: trip[1], mode: trip[2], seconds: at, destination: trip[3],
              platform: id, index, shape: pattern.shape, tripId: trip[0],
              ...(delay != null ? {expectedSeconds: expected, delay, reported: live.reported, predicted: Boolean(live.predicted)} : {}),
              ...(cancelled ? {cancelled: true} : {}),
            });
          }
        }
      }
    }
    departures.sort((a, b) => (a.expectedSeconds ?? a.seconds) - (b.expectedSeconds ?? b.seconds));
    const seen = new Set();
    const next = [];
    for (const d of departures) {
      if (next.length >= limit) break;
      const key = [d.mode, d.route, d.seconds, d.destination].join('/');
      if (seen.has(key)) continue;
      seen.add(key);
      next.push({...d, time: format(d.seconds), ...(d.expectedSeconds != null ? {expected: format(d.expectedSeconds)} : {})});
    }
    return {
      ids,
      routes: [...routes.values()].sort((a, b) => byRoute(a.route, b.route)).map(r => ({...r, shapes: [...r.shapes], destinations: [...r.destinations]})),
      next,
    };
  }
  // The dated service can supply IDs for unmodified geography tiles. An
  // absent binding in such a service is intentional (e.g. ambiguous sides).
  function platformStop(feature) {
    const links = data.platformStops;
    const id = links == null ? feature?.properties?.gtfsId
      : Object.hasOwn(links, feature?.id) ? links[feature.id] : null;
    return id != null && Object.hasOwn(data.stops, id) ? String(id) : null;
  }
  function platformForStop(id, features) {
    if (!Object.hasOwn(data.stops, id)) return null;
    const exact = features.find(f => platformStop(f) === String(id));
    if (exact || data.platformStops != null) return exact ?? null;
    return matchPlatform(data.stops[id], features.filter(f => f.properties?.gtfsId == null));
  }
  return {idsAt, atStop, platformStop, platformForStop, indexed: data.platformStops != null, stop: id => data.stops[id] ?? null, shape: key => data.shapes?.[key] ?? null};
}

// The mapped platform that is a timetable stop: the nearest of `features` (platform features with point coordinates) with the same
// name within `reach` metres, or null.
export function matchPlatform(stop, features, reach = 150, near = 45) {
  if (!stop) return null;
  const [name, lon, lat] = stop;
  let best = null, bestDistance = Infinity;
  for (const feature of features) {
    if (feature.geometry?.type !== 'Point') continue;
    const [x, y] = feature.geometry.coordinates, d = metresBetween(lon, lat, x, y);
    const limit = feature.properties?.name === name ? reach : near;
    if (d <= limit && d < bestDistance) { best = feature; bestDistance = d; }
  }
  return best;
}
