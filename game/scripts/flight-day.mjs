// Build an optional scene copy with a validated, offline flight schedule.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, dirname, basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { flightNetwork } from '../src/flight-frame.js';
import { compileDay } from '../src/flight-service.js';

const DAY = 86400000;
const statuses = new Set(['Observed', 'Derived', 'Estimated', 'Synthetic', 'missing']);
const flightKeys = ['date', 'weekday', 'minute', 'direction', 'airline', 'flight_number', 'type',
  'other_airport','airline_name','other_iata', 'other_position', 'origin', 'destination', 'stand', 'gate',
  'standPreference', 'stand_preference'];
const statusKeys = [...flightKeys, 'time', 'traffic_class', 'runway', 'other_iata'];
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj?.[k] !== undefined)
  .map(k => [k, obj[k]]));
const scalar = v => v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

function scalars(obj, keys) {
  const result = pick(obj, keys);
  if (!Object.values(result).every(scalar)) throw Error('Unexpected nested field');
  return result;
}

function position(p) {
  if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite)
      || Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90) throw Error('Invalid geographic position');
  return [...p];
}

function localPoint(p) {
  if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite)) throw Error('Invalid scene position');
  return [...p];
}

function isoDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw Error('Invalid date');
  const t = Date.parse(s + 'T00:00:00Z');
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== s) throw Error('Invalid date');
  return t;
}

function provenance(source, fallback) {
  const record = {
    url: source?.url ?? fallback.source,
    date: source?.date ?? fallback.date ?? fallback.to,
    attribution: source?.attribution ?? fallback.attribution,
    license: source?.license ?? fallback.license
  };
  if (typeof record.url !== 'string' || !/^https:\/\//.test(record.url)
      || !['date', 'attribution', 'license'].every(k => typeof record[k] === 'string' && record[k].trim()))
    throw Error('Real schedules require source URL, date, attribution and license');
  const url = new URL(record.url);
  if (url.username || url.password || [...url.searchParams.keys()].some(k => /token|secret|password|key/i.test(k)))
    throw Error('Private source URL is not allowed');
  isoDate(record.date);
  if (typeof source?.sha256 === 'string' && /^[a-f0-9]{64}$/i.test(source.sha256)) record.sha256 = source.sha256;
  return record;
}

function cleanSchedule(raw) {
  if (!raw || raw.version !== 1 || typeof raw.airport !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(raw.airport)
      || typeof raw.timeZone !== 'string' || !raw.timeZone || !Array.isArray(raw.flights))
    throw Error('Invalid versioned schedule');
  const s = scalars(raw, ['version', 'airport', 'date', 'timeZone', 'from', 'to', 'status','season','mode']);
  if(raw.days) {
    if(!Array.isArray(raw.days)||!raw.days.length) throw Error('Expected service dates');
    for(const d of raw.days) isoDate(d);
    s.days=[...new Set(raw.days)].sort();
  }
  if(raw.fields) {
    s.fields={};
    for(const k of statusKeys) if(statuses.has(raw.fields[k]?.status))
      s.fields[k]={status:raw.fields[k].status};
  }
  if (raw.position != null) s.position = position(raw.position);
  if (raw.runway_shares_monthly) {
    s.runway_shares_monthly = {};
    for (const [month, shares] of Object.entries(raw.runway_shares_monthly)) {
      if (!/^\d{4}-\d{2}$/.test(month) || !shares || typeof shares !== 'object') throw Error('Invalid runway shares');
      const clean = {};
      for (const [end, value] of Object.entries(shares)) {
        if (!/^\d{2}[LRC]?$/.test(end) || !Number.isFinite(value) || value < 0)
          throw Error('Invalid runway shares');
        clean[end] = value;
      }
      s.runway_shares_monthly[month] = clean;
    }
  }
  s.flights = raw.flights.map(row => {
    if (!row || !Number.isInteger(row.minute) || row.minute < 0 || row.minute >= 1440
        || !['arrival', 'departure'].includes(row.direction)
        || (row.weekday != null && (!Number.isInteger(row.weekday) || row.weekday < 0 || row.weekday > 6)))
      throw Error('Invalid flight time or direction');
    if (row.date != null) isoDate(row.date);
    for (const [key, pattern] of [
      ['airline_name',/^[^\x00-\x1f\x7f]{1,100}$/u], ['other_iata',/^[A-Z]{3}$/], ['airline', /^[A-Z]{3}$/], ['type', /^[A-Z][A-Z0-9]{1,4}$/],
      ['flight_number', /^[A-Z0-9]{2,3}[0-9]{1,4}[A-Z]?$/],
      ['other_airport', /^[A-Z]{4}$/], ['origin', /^[A-Z]{4}$/], ['destination', /^[A-Z]{4}$/]
    ]) if (row[key] != null && (typeof row[key] !== 'string' || !pattern.test(row[key])))
      throw Error('Invalid flight field ' + key);
    const f = scalars(pick(row, flightKeys.filter(k => k !== 'other_position')), flightKeys);
    if (row.unassigned_service===true) f.unassigned_service=true;
    if (row.other_position != null) f.other_position = position(row.other_position);
    if (row.status && typeof row.status === 'object') {
      f.status = {};
      for (const [key, value] of Object.entries(row.status)) {
        if (statusKeys.includes(key) && statuses.has(value)) f.status[key] = value;
      }
    }
    return f;
  });
  const synthetic = raw.status === 'Synthetic';
  if (!synthetic) {
    const sources = Array.isArray(raw.sources) && raw.sources.length ? raw.sources : [typeof raw.source==='object'?raw.source:null];
    s.sources = sources.map(source => provenance(source, raw));
  }
  return s;
}

function cleanOptions(raw = {}) {
  const options = scalars(raw, ['date', 'runway', 'intervalSeconds', 'minimumTurnSeconds', 'unpairedSeconds']);
  if (raw.position != null) options.position = position(raw.position);
  if(raw.brands) {
    options.brands=Object.create(null);
    for(const [label,code] of Object.entries(raw.brands)) {
      if(!label.trim()||typeof code!=='string'||!/^[A-Z]{3}$/.test(code)) throw Error('Invalid brand mapping');
      options.brands[label]=code;
    }
  }
  if (raw.remoteAirlines != null) {
    if (!Array.isArray(raw.remoteAirlines) || !raw.remoteAirlines.every(v => typeof v === 'string' && /^[A-Z]{3}$/.test(v)))
      throw Error('Invalid remote airlines');
    options.remoteAirlines = [...raw.remoteAirlines];
  }
  for (const [key, pattern, convert] of [
    ['airports', /^[A-Z]{4}$/, position],
    ['fleets', /^[A-Z]{3}$/, v => {
      if (!Array.isArray(v) || !v.every(t => typeof t === 'string' && /^[A-Z][A-Z0-9]{1,4}$/.test(t)))
        throw Error('Invalid fleet');
      return [...v];
    }]
  ]) {
    if (raw[key] == null) continue;
    options[key] = {};
    for (const [code, value] of Object.entries(raw[key])) {
      if (!pattern.test(code)) throw Error('Invalid ' + key);
      options[key][code] = convert(value);
    }
  }
  return options;
}

function cleanNetwork(raw) {
  if (!raw || raw.version !== 1 || !Array.isArray(raw.airfields)) throw Error('Invalid airfield network');
  if(raw.airfields.some(a=>a.enc)) {
    position(raw.origin);
    for(const a of raw.airfields) flightNetwork(raw,a.id);
    return raw;
  }
  return { version: 1, ...(raw.origin?{origin:position(raw.origin)}:{}), airfields: raw.airfields.map(a => ({
    ...scalars(a, ['id','name','id_source','elevation_m']),
    runways: a.runways.map(r => ({
      ...scalars(r, ['id', 'width_m', 'length_m','ref']),
      ends: r.ends.map(e => ({ ...scalars(e, ['designator', 'heading_deg', 'displaced_m', 'elevation_m','designator_status']),
        ...(e.end?{end:localPoint(e.end)}:{}),
        threshold: localPoint(e.threshold) }))
    })),
    stands: a.stands.map(s => ({ ...scalars(s, ['id', 'ref', 'heading_deg', 'size_class', 'bridge', 'apron', 'status','connected','node','elevation_m','lead_status','heading_status','size_status']),
      stop: localPoint(s.stop) })),
    nodes: a.nodes.map(n => {
      if (!Array.isArray(n) || n.length !== 2 || !n.every(Number.isFinite)) throw Error('Invalid network node');
      return [...n];
    }),
    edges: a.edges.map(e => {
      if(!Array.isArray(e)||![4,8].includes(e.length)||!e.slice(0,4).every(scalar)) throw Error('Invalid network edge');
      if(e.length===8 && (!Number.isFinite(e[4])||![0,1].includes(e[5])||!Array.isArray(e[6])
          ||e[6].length%2||!e[6].every(Number.isFinite)||!scalar(e[7]))) throw Error('Invalid network curve');
      return [...e];
    }),
    holds: a.holds.map(h => scalars(h, ['id','node', 'runway', 'end','distance_m','ref','status'])),
    exits: a.exits.map(e => scalars(e, ['id','node', 'runway', 'end', 'distance_m', 'kind','usable','ref','angle_deg']))
  })) };
}

function serviceDates(s, options) {
  if (s.date) {
    isoDate(s.date);
    if (options.date && options.date !== s.date) throw Error('Schedule date differs from options date');
    return [s.date];
  }
  if(s.days) {
    if(s.flights.some(f=>!s.days.includes(f.date))) throw Error('Flight outside schedule coverage');
    if(options.date&&!s.days.includes(options.date)) throw Error('Missing requested date');
    return s.days;
  }
  if (!s.flights.some(f => f.weekday != null)) throw Error('Schedule needs date or weekday flights');
  if (s.from && s.to) {
    const first = isoDate(s.from), last = isoDate(s.to);
    if (last < first || (last - first) / DAY > 3660) throw Error('Invalid schedule date range');
    return Array.from({ length: (last - first) / DAY + 1 }, (_, i) =>
      new Date(first + i * DAY).toISOString().slice(0, 10));
  }
  const anchor = isoDate(options.date ?? '2024-01-01');
  const monday = anchor - ((new Date(anchor).getUTCDay() + 6) % 7) * DAY;
  return Array.from({ length: 7 }, (_, i) => new Date(monday + i * DAY).toISOString().slice(0, 10));
}

function sameFile(a, b) {
  const canonical = path => {
    try { return realpathSync(path); }
    catch { return join(realpathSync(dirname(resolve(path))), basename(path)); }
  };
  if (canonical(a) === canonical(b)) return true;
  try {
    const x = statSync(a), y = statSync(b);
    return x.dev === y.dev && x.ino === y.ino;
  } catch { return false; }
}

export function main(args) {
  if (args.length < 2) throw Error('Usage: flight-day.mjs SCENE_JSON SCHEDULE_JSON [--options FILE] [--network FILE] [--out FILE] [--report FILE]');
  const [scenePath, schedulePath, ...rest] = args;
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    if (!['--options', '--network', '--out', '--report'].includes(key) || !rest[i + 1] || flags[key])
      throw Error('Invalid or duplicate option ' + key);
    flags[key] = rest[i + 1];
  }
  const inputs = [scenePath, schedulePath, flags['--options'], flags['--network']].filter(Boolean);
  const outputs = [flags['--out'], flags['--report']].filter(Boolean);
  for (let i = 0; i < outputs.length; i++) {
    if ([...inputs, ...outputs.slice(0, i)].some(p => sameFile(p, outputs[i])))
      throw Error('Output must differ from inputs and other outputs');
  }
  const read = path => JSON.parse(readFileSync(path, 'utf8'));
  const source = readFileSync(scenePath,'utf8').trimEnd();
  const scene = JSON.parse(source), schedule = cleanSchedule(read(schedulePath));
  const options = cleanOptions(flags['--options'] ? read(flags['--options']) : {});
  const network = cleanNetwork(flags['--network'] ? read(flags['--network']) : scene.airfield_network);
  if(scene.origin && network.origin && Array.isArray(scene.origin) &&
      network.origin.some((x,i)=>Math.abs(x-scene.origin[i])>1e-7))
    throw Error('Airfield network uses another scene origin');
  const field = flightNetwork(network, schedule.airport);
  const dates = serviceDates(schedule, options);
  const days = dates.map(date => {
    const opts = { ...options, date };
    let plan;
    try { ({plan}=compileDay(schedule,field,opts)); }
    catch(error) {
      if(flags['--report']) writeFileSync(flags['--report'],JSON.stringify({
        version:1,airport:schedule.airport,days:[{date,error:error.message,dropped:error.dropped??[]}]
      },null,2)+'\n');
      throw error;
    }

    return { date, movements: plan.movements.length, dropped:plan.dropped, issues:plan.issues,
      shifts: plan.movements.filter(m => m.shiftSeconds !== 0).length,
      pairs: plan.movements.filter(m => m.direction === 'arrival' && m.pair !== null).length,
      withoutStand: plan.movements.filter(m => !m.stand).length,
      assignments:plan.movements.map(m=>({sourceIndex:m.sourceIndex,scheduled:m.scheduledTime,
        time:m.time,shift:m.shiftSeconds,type:m.type,typeStatus:m.typeStatus,typeReason:m.typeReason,
        stand:m.stand?.id??null,standReason:m.standReason,pair:m.pair,runway:m.end.designator,
        visualType:m.visualType??m.type,overflow:m.overflow??null,
        exit:m.exit?.id??null,exitSpeed:m.exitSpeed??null})),
      assumptions: plan.assumptions };
  });
  const report = { version: 1, airport: schedule.airport, days };
  const write = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n');
  if (flags['--out']) {
    const payload = JSON.stringify({ schedule, options }) + '\n';
    const hash = createHash('sha256').update(payload).digest('hex');
    const file = 'flight-day-' + hash.slice(0,16) + '.json';
    const path = join(dirname(flags['--out']),file);
    if ([...inputs,...outputs].some(p=>sameFile(p,path))) throw Error('Flight file must differ from inputs and outputs');
    const flight_day={version:1,file,sha256:hash,bytes:Buffer.byteLength(payload)};
    // Keep every original JSON number, including trailing .0 in the facts
    // fingerprint. Only append extension keys to the original manifest.
    const addNetwork=!scene.airfield_network;
    if(addNetwork) flight_day.addedNetwork=true;
    const replace=Object.hasOwn(scene,'flight_day') || (!addNetwork && flags['--network']);
    if(replace && scene.facts) throw Error('Use the original district manifest and its own airfield network');
    const extra=JSON.stringify(addNetwork?{airfield_network:network,flight_day}:{flight_day});
    const manifest=replace ? JSON.stringify({...scene, airfield_network:network,flight_day})
      : source.slice(0,-1)+(Object.keys(scene).length?',':'')+extra.slice(1);
    writeFileSync(path,payload);
    writeFileSync(flags['--out'],manifest+'\n');
  }
  if (flags['--report']) write(flags['--report'], report);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try { console.log(JSON.stringify(main(process.argv.slice(2)), null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
