// The agenda of the day as the game uses it (harness/events.py; the browser asks for it itself): events with coordinates inside the
// plot, grouped by place, each with its start and end as seconds of the city's local day so that the timeline can say which ones are on.
// Everything here is plain data in and out; the page text of an event is never treated as markup.

const WHOLE_DAY = 86400;

// Today's date (YYYY-MM-DD) in the city's time zone.
export const todayIn = (timeZone, now = new Date()) => new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit'}).format(now);

// The request the browser makes: the profile's `proxy` (a path on the page's own host) or else its `url`, with the profile's parameters and
// today's date for both ends of the range. Nothing here passes through an application server of ours.
export function agendaUrl(config, date, base) {
  const url = new URL(config.proxy ?? config.url, base);
  for (const [key, value] of Object.entries(config.query ?? {})) url.searchParams.set(key, value);
  url.searchParams.set('from_date', date);
  url.searchParams.set('to_date', date);
  return url.href;
}

// Seconds of the local day `date` ("YYYY-MM-DD") at which the UTC instant `iso` falls in `timeZone`: 0 for an earlier day, 86400 for a later one.
export function localSeconds(iso, timeZone, date) {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return null;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit'}).formatToParts(when).map(p => [p.type, p.value]));
  const day = `${parts.year}-${parts.month}-${parts.day}`;
  if (day < date) return 0;
  if (day > date) return WHOLE_DAY;
  return Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second);
}

const web = url => typeof url === 'string' && /^https?:\/\//.test(url) ? url : null;
const inside = (lon, lat, [west, south, east, north]) => lon >= west && lon <= east && lat >= south && lat <= north;

// {date, events} -> places: [{key, lon, lat, address, events: [{id, title, url, organizer, start, end}]}]. An event without coordinates, outside
// the bbox, without a title or with times that do not read is left out.
export function parseAgenda(body, {bbox, timeZone}) {
  const date = typeof body?.date === 'string' ? body.date : null;
  if (!date || !Array.isArray(body.events)) return [];
  const places = new Map(), seen = new Set();
  for (const raw of body.events) {
    const lat = raw?.lat, lon = raw?.lng;
    if (typeof lat !== 'number' || typeof lon !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (!inside(lon, lat, bbox) || typeof raw.title !== 'string' || !raw.title.trim()) continue;
    const start = localSeconds(raw.start_time, timeZone, date), end = localSeconds(raw.end_time, timeZone, date);
    if (start === null || end === null || end < start) continue;
    const id = String(raw.id ?? `${raw.title}|${raw.start_time}|${lat}|${lon}`);
    if (seen.has(id)) continue;
    seen.add(id);
    const key = `${lon.toFixed(5)},${lat.toFixed(5)}`;
    if (!places.has(key)) places.set(key, {key, lon, lat, address: typeof raw.address === 'string' ? raw.address : '', events: []});
    places.get(key).events.push({id, title: raw.title.trim(), url: web(raw.details_url), organizer: typeof raw.organizer === 'string' ? raw.organizer : '', start, end});
  }
  for (const place of places.values()) place.events.sort((a, b) => a.start - b.start || a.title.localeCompare(b.title, 'de'));
  return [...places.values()];
}

// The events of a place that are on at `seconds` of the day.
export const activeAt = (place, seconds) => place.events.filter(e => seconds >= e.start && seconds <= e.end);

const clock = s => `${String(Math.floor(s / 3600) % 24).padStart(2, '0')}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}`;
// "11:00–21:00", or null for an event that runs the whole day.
export function timeSpan(event) {
  if (event.start <= 60 && event.end >= WHOLE_DAY - 120) return null;
  return `${clock(event.start)}–${clock(Math.min(event.end + (event.end % 60 ? 1 : 0), WHOLE_DAY - 1))}`;
}

// A building of the loaded tiles that holds the point (lon, lat rings, even-odd), or the nearest outline within `reach` degrees.
export function buildingAt(features, lon, lat, reach = 0.00012) {
  let best = null, bestDistance = reach;   // `within` below sets the distance to 0
  const ringContains = (ring) => {
    let on = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i], [xj, yj] = ring[j];
      if (yi > lat !== yj > lat && lon < (xj - xi) * (lat - yi) / (yj - yi) + xi) on = !on;
    }
    return on;
  };
  const edgeDistance = (ring) => {
    let min = Infinity;
    for (let i = 1; i < ring.length; i++) {
      const [ax, ay] = ring[i - 1], [bx, by] = ring[i], dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
      const f = l ? Math.max(0, Math.min(1, ((lon - ax) * dx + (lat - ay) * dy) / l)) : 0;
      min = Math.min(min, Math.hypot(lon - (ax + dx * f), lat - (ay + dy * f)));
    }
    return min;
  };
  for (const feature of features) {
    const g = feature.geometry;
    const polygons = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : [];
    for (const polygon of polygons) {
      const outer = polygon[0];
      if (!outer?.length) continue;
      const within = ringContains(outer);
      if (within && !polygon.slice(1).some(ringContains)) return {feature, inside: true};
      // A point in the courtyard belongs to the building around it, ahead of any outline that is merely near.
      const d = within ? 0 : Math.min(...polygon.map(edgeDistance));
      if (d < bestDistance || (within && bestDistance > 0)) { bestDistance = d; best = feature; }
    }
  }
  return best ? {feature: best, inside: false} : null;
}
