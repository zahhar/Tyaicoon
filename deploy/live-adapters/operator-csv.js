// Example city adapter (docs/LIVE_TRANSIT.md, "City adapters") for an operator that publishes vehicles as CSV rather
// than GTFS-Realtime. The format is fictional ("Lakeside Transit"), shaped like the files some operators publish:
//
//   vehicle;line;mode;trip;lon_e6;lat_e6;kmh;heading;measured;delay_s;trip_start_min
//   901;N9;bus;N9:2350;25292412;54680000;32;90;300;120;1430
//
// coordinates times 10^6, speed in km/h, measured in seconds since local midnight, the operator's delay in seconds and
// the trip's start in minutes since midnight. The adapter turns each row into a vehicle of the viewer's JSON and keeps
// the serving (CORS, cache, box, errors) to deploy/live-vehicles.js. Settings: FEED (the CSV URL), TIME_ZONE (the
// operator's clock, an IANA name), ROUTE_IDS (JSON: mode -> GTFS route_id prefix, e.g. {"bus":"lake_bus_"}), and the
// shared BBOX, CACHE, ORIGINS and ATTRIBUTION.
import {inBox, serve} from '../live-vehicles.js';

// Unix seconds of local midnight of the day of `nowMs` in `timeZone` (the offset of that moment; good away from a
// daylight-saving change at night).
export function localMidnight(nowMs, timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {timeZone, hourCycle: 'h23', year: 'numeric',
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'}).formatToParts(new Date(nowMs))
    .map(p => [p.type, p.value]));
  const asUtc = Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second);
  const offset = asUtc - Math.floor(nowMs / 1000) * 1000;
  return (Date.UTC(+parts.year, +parts.month - 1, +parts.day) - offset) / 1000;
}

export function parseOperatorCsv(text, {nowMs, timeZone, routeIds = {}}) {
  const [head, ...lines] = text.trim().split(/\r?\n/);
  const columns = head.split(';').map(s => s.trim());
  const midnight = localMidnight(nowMs, timeZone);
  const vehicles = [];
  for (const line of lines) {
    const row = Object.fromEntries(line.split(';').map((v, i) => [columns[i], v.trim()]));
    if (!row.vehicle || !row.lon_e6 || !row.lat_e6) continue;  // an empty field is no data, not zero
    const lon = Number(row.lon_e6) / 1e6, lat = Number(row.lat_e6) / 1e6;
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    // A measurement "later" than now by more than an hour was taken before midnight, on the previous day.
    let time = midnight + Number(row.measured);
    if (time > nowMs / 1000 + 3600) time -= 86400;
    const number = (value, scale = 1) => value === '' || value == null || !Number.isFinite(Number(value)) ? undefined : Number(value) * scale;
    vehicles.push({
      id: row.vehicle, label: row.vehicle, trip: row.trip || undefined,
      route: row.line ? (routeIds[row.mode] ?? '') + row.line : undefined,
      lat, lon, bearing: number(row.heading), speed: number(row.kmh, 1 / 3.6), time,
      delay: number(row.delay_s), start: number(row.trip_start_min, 60),
    });
  }
  return {time: Math.floor(nowMs / 1000), vehicles};
}

export default serve(async ({env, box}) => {
  if (!env.FEED || !env.TIME_ZONE) throw Object.assign(Error('FEED and TIME_ZONE are required'), {configuration: true});
  const upstream = await fetch(env.FEED, {cf: {cacheTtl: Number(env.CACHE ?? 15), cacheEverything: true}});
  if (!upstream.ok) throw Error('feed ' + upstream.status);
  const {time, vehicles} = parseOperatorCsv(await upstream.text(), {nowMs: Date.now(), timeZone: env.TIME_ZONE,
    routeIds: env.ROUTE_IDS ? JSON.parse(env.ROUTE_IDS) : {}});
  return {time, source: env.FEED, vehicles: vehicles.filter(v => inBox(v, box))};
});
