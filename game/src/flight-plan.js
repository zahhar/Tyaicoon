// SPDX-License-Identifier: GPL-3.0-or-later
import {flightAirframe, flightSpeeds, flightTypeKnown, flightTakeoffSpeeds, arrivalFinalSeconds} from './flight-speeds.js';
import {createFlightPath} from './flight-path.js';
import {lineupRoute} from './flight-taxi-motion.js';

// All event times are in local seconds. The 60 s lower bound is for this
// simulation; measured model occupancy can impose a longer separation.
const DAY = 86400, HOUR = 3600, minimumInterval = 60, runwayClearance = 1;
const defaults = { intervalSeconds: 90, unpairedSeconds: 900 };
const turnaroundMinutes = {A:[25,40], B:[25,55], C:[30,75], D:[35,80], E:[45,90], F:[55,90]};
const runwayFloor = {A:400, B:750, C:1200, D:1550, E:2100, F:2500};
// Match the path's distance knots so the maximum of the linear timing
// difference between two approach profiles is included.
const approachRadii = Array.from({length:257}, (_, i) => 35000-i*25000/256);
const spans = {
  A319: 35.8, A320: 35.8, A321: 35.8, A319S: 35.8, A320S: 35.8, A321S: 35.8,
  A19N: 35.8, A20N: 35.8, A21N: 35.8, A318: 35.8,
  B736: 35.8, B737: 35.8, B738: 35.8, B739: 35.8, B38M: 35.9, B37M: 35.9, B39M: 35.9,
  BCS1: 35.1, BCS3: 35.1, E170: 26, E175: 26, E190: 28.7, E195: 28.7,
  E290: 35.1, E295: 35.1, CRJ7: 23.2, CRJ9: 24.9, AT72: 27, AT76: 27, DH8D: 28.4, Q400: 28.4,
  A332: 60.3, A333: 60.3, A359: 64.75, A35K: 64.75, A388: 79.8,
  B763: 47.6, B772: 60.9, B77W: 64.8, B788: 60.1, B789: 60.1, B748: 68.4,
  C25C: 15.5, C172: 11, R44: 10.1
};
const classes = 'ABCDEF';
const finite = n => typeof n === 'number' && Number.isFinite(n);
const validPosition = p => Array.isArray(p) && p.length === 2 && p.every(finite)
  && Math.abs(p[0]) <= 180 && Math.abs(p[1]) <= 90;
const compareText = (a,b) => String(a??'').localeCompare(String(b??''), 'en');
const flightKey = f => [f.flight_number,f.callsign,f.airline,f.type,f.direction,f.other_airport,
  f.origin,f.destination,f.stand,f.gate].map(v=>String(v??'')).join('|');
const hourOf = t => Math.floor(t/HOUR);
const clamp = (x,lo,hi) => Math.max(lo,Math.min(x,hi));
const hasValidTime = f => Number.isInteger(f?.minute) && f.minute >= 0 && f.minute < 1440
  && (f.direction === 'arrival' || f.direction === 'departure');
const isServiceDay = (f,date,weekday) => (!f || f.date == null || f.date === date)
  && (!f || f.weekday == null || f.weekday === weekday);
const serviceKey = f => !f.unassigned_service && (f.flight_number || f.callsign)
  ? `${f.direction}/${String(f.flight_number || f.callsign).trim().toUpperCase()}` : null;

function dateValue(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) throw Error('Expected ISO service date');
  const d = new Date(s + 'T00:00:00Z');
  if (!Number.isFinite(d.getTime()) || d.toISOString().slice(0, 10) !== s) throw Error('Invalid service date');
  return d;
}

function settings(schedule, field, options) {
  if (!schedule || schedule.version !== 1 || !Array.isArray(schedule.flights)
      || typeof schedule.airport !== 'string') throw Error('Invalid flight schedule');
  const date = options.date ?? schedule.date;
  const weekday = (dateValue(date).getUTCDay() + 6) % 7;
  if (schedule.date && schedule.date !== date) throw Error('Schedule date differs from service date');
  const airport = field;
  if (!airport || !Array.isArray(airport.runways) || !Array.isArray(airport.stands)
      || !Array.isArray(airport.holds) || !Array.isArray(airport.exits)) throw Error('Incomplete airfield network');
  const cfg = { ...defaults, network: typeof airport.route === 'function' ? airport : null, ...options };
  for (const k of ['intervalSeconds', 'unpairedSeconds', 'minimumTurnSeconds']) {
    if (k === 'minimumTurnSeconds' && cfg[k] == null) continue;
    if (!Number.isInteger(cfg[k]) || cfg[k] < 0 || (k === 'intervalSeconds' && !cfg[k]))
      throw Error('Invalid ' + k);
  }
  return { date, weekday, airport, cfg };
}

function bearing(from, to) {
  if (!validPosition(from) || !validPosition(to)) return null;
  const rad = Math.PI / 180;
  const a = from[1] * rad, b = to[1] * rad, d = (to[0] - from[0]) * rad;
  const y = Math.sin(d) * Math.cos(b);
  const x = Math.cos(a) * Math.sin(b) - Math.sin(a) * Math.cos(b) * Math.cos(d);
  return Math.abs(x) + Math.abs(y) < 1e-12 ? null : (Math.atan2(y, x) / rad + 360) % 360;
}

function sizeClass(type) {
  const span = wingspan(type);
  return span < 15 ? 'A' : span < 24 ? 'B' : span < 36 ? 'C' :
    span < 52 ? 'D' : span < 65 ? 'E' : 'F';
}
const wingspan = type => spans[type] ?? flightAirframe(type).span;

function dateDraw(date) {
  let hash = 2166136261;
  for (const ch of date) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  return hash / 4294967296;
}

function selectEnd(airport, schedule, cfg, date) {
  const choices = airport.runways.flatMap(runway => (runway.ends ?? []).map(end => ({ runway, end })))
    .sort((a, b) => String(a.runway.id).localeCompare(String(b.runway.id), 'en')
      || String(a.end.designator).localeCompare(String(b.end.designator), 'en'));
  if (!choices.length) throw Error('No runway ends');
  let chosen, reason;
  if (cfg.runway != null) {
    chosen = choices.find(c => c.end.designator === cfg.runway);
    if (!chosen) throw Error('Unknown or ambiguous runway override');
    if (choices.filter(c => c.end.designator === cfg.runway).length > 1) throw Error('Ambiguous runway override');
    reason = 'override';
  } else {
    const monthly = schedule.runway_shares_monthly ?? {};
    let shares = monthly[date.slice(0, 7)];
    reason = 'monthly share';
    if (!shares) {
      shares = {};
      for (const [month, values] of Object.entries(monthly).sort()) {
        if (month.slice(5) !== date.slice(5, 7)) continue;
        for (const [key, value] of Object.entries(values ?? {}))
          if (finite(value) && value > 0) shares[key] = (shares[key] ?? 0) + value;
      }
      reason = 'month of year share';
    }
    const weighted = choices.filter(c => finite(shares?.[c.end.designator]) && shares[c.end.designator] > 0);
    const total = weighted.reduce((sum, c) => sum + shares[c.end.designator], 0);
    let draw = dateDraw(date) * total;
    chosen = weighted.find(c => (draw -= shares[c.end.designator]) < 0) ?? weighted.at(-1) ?? choices[0];
    if (!weighted.length) reason = 'first available end';
  }
  const matches = row => row.runway === chosen.runway.id && row.end === chosen.end.designator;
  const hold = cfg.network?.holdFor?.(chosen.runway.id,chosen.end.designator)
    ?? airport.holds.filter(matches).sort((a,b)=>Number(Boolean(b.full_length))-Number(Boolean(a.full_length))
      || (a.distance_m??0)-(b.distance_m??0) || compareText(a.id,b.id))[0];
  const exits = airport.exits.filter(matches)
    .filter(e => (cfg.network?.exitsFor ? e.usable === true : e.usable !== false)
      && finite(e.distance_m) && e.distance_m > 0)
    .sort((a,b)=>a.distance_m-b.distance_m || compareText(a.id,b.id));
  return { ...chosen, hold, exits, reason };
}

function inputRows(schedule, ctx, duplicates) {
  const { date, weekday, cfg } = ctx;
  const anonymous=new Set(duplicates.map(d=>d.sourceIndex));
  const rows=[], dropped=[];
  schedule.flights.forEach((f, index) => {
    // A repeated identity is ambiguous. Retain the hour's demand without
    // presenting a second named flight or guessing its carrier and route.
    if (anonymous.has(index)) f={minute:f.minute,direction:f.direction,unassigned_service:true};
    const reject=reason=>dropped.push({sourceIndex:index,flightNumber:f?.flight_number??null,reason});
    if (!f || typeof f !== 'object') { reject('Invalid flight'); return; }
    if (!isServiceDay(f,date,weekday)) return;
    if (!hasValidTime(f)) { reject('Invalid flight time or direction'); return; }
    const label=f.airline_name;
    const airline = f.airline ?? (label && Object.hasOwn(cfg.brands??{},label)?cfg.brands[label]:null);
    const status={...f.status};
    if(!f.airline && airline) status.airline='Estimated';
    const fleet = cfg.fleets?.[airline];
    const candidates = Array.isArray(fleet) ? fleet : [];
    let hash=0;
    for (const ch of flightKey(f)) hash=(Math.imul(hash,31)+ch.charCodeAt(0))>>>0;
    const assigned = f.type || candidates[hash % candidates.length] || 'A320';
    if (typeof assigned !== 'string' || !/^[A-Z][A-Z0-9]{1,4}$/.test(assigned)) { reject('Invalid aircraft type'); return; }
    const known=flightTypeKnown(assigned);
    const type=known?assigned:'A320';
    const typeReason=!known ? `Aircraft type ${assigned} uses an estimated A320 model`
      : f.type ? null : candidates.length ? 'carrier fleet' : 'default A320';
    const typeStatus=f.type && known ? (status.type ?? schedule.fields?.type?.status ?? 'Estimated') : 'Estimated';
    status.type=typeStatus;
    const other = f.other_airport ?? (f.direction === 'arrival' ? f.origin : f.destination) ?? null;
    const pos = f.other_position ?? cfg.airports?.[other] ?? null;
    const origin = schedule.position ?? cfg.position;
    rows.push({
      ...f, status,airline, type, other_airport: other, other_position: validPosition(pos) ? pos : null,
      otherBearing: bearing(origin, pos), scheduledMinute: f.minute,
      scheduledTime: f.minute * 60, sourceIndex: index,
      sizeClass: sizeClass(type),
      typeStatus, typeReason, typeFallback:!known,
      sourceType: f.type ?? null, requestedStand: f.stand ?? f.gate ?? null,
    });
  });
  rows.sort((a,b)=>a.scheduledTime-b.scheduledTime || compareText(a.flight_number,b.flight_number)
    || compareText(flightKey(a),flightKey(b)) || a.sourceIndex-b.sourceIndex);
  return {rows,dropped};
}

function duplicateServices(schedule, date, weekday) {
  const sources=schedule.flights.map((flight,index)=>({flight,index}))
    .filter(({flight})=>isServiceDay(flight,date,weekday) && hasValidTime(flight) && serviceKey(flight))
    .sort((a,b)=>a.flight.minute-b.flight.minute
      || compareText(flightKey(a.flight),flightKey(b.flight)) || a.index-b.index);
  const kept=new Map(), duplicates=[];
  for (const {flight,index} of sources) {
    const key=serviceKey(flight);
    if (kept.has(key)) duplicates.push({
      sourceIndex:index, keptSourceIndex:kept.get(key), flightNumber:flight.flight_number??null,
      reason:'Same service and direction already scheduled on this date'
    });
    else kept.set(key,index);
  }
  return duplicates;
}

function relativeTiming(row, airport, cfg) {
  const endpoint=row.direction==='arrival'?row.exit:row.hold;
  if (airport.nodes?.[endpoint.node] && finite(row.runway.length_m)) {
    const path=createFlightPath({...row,time:0},airport,cfg.network);
    if (finite(path.runwayStart) && finite(path.runwayEnd)) {
      return {
        start:path.runwayStart, end:path.runwayEnd,
        approach:path.approachGate ? approachRadii.map(r=>path.approachGate(r)) : null,
        exitNode:path.exitNode
      };
    }
  }
  // Planning-only fixtures can omit node geometry. Real flight paths always
  // supply the exact rollout, lineup and approach durations above.
  const speeds=flightSpeeds(row.type);
  if (row.direction==='arrival') {
    const touch=Math.min(300,row.exit.distance_m*.45);
    const final=arrivalFinalSeconds(row.type,touch);
    return {
      start:0,end:2*(row.exit.distance_m-touch)/(speeds.touchdown+row.exitSpeed),
      approach:approachRadii.map(r=>-final-(r-10000)/speeds.approach)
    };
  }
  return {start:-20,end:((row.takeoffSpeeds??speeds).rotation-4.5)/2+2,approach:null};
}

function prepareRows(rows, selected, airport, cfg, dropped) {
  const ready=[];
  const {runway,end,hold}=selected;
  const length=finite(runway.length_m) ? runway.length_m-(end.displaced_m??0) : null;
  const line=cfg.network?.poseAt && hold ? lineupRoute(cfg.network,runway,end,hold) : null;
  for (const r of rows) {
    const reject=(reason, code)=>dropped.push({sourceIndex:r.sourceIndex,flightNumber:r.flight_number??null,reason,code});
    const speeds=flightSpeeds(r.type);
    if (!speeds) { reject('Aircraft requires a separate helipad model','helipad'); continue; }
    if (finite(length) && length<runwayFloor[r.sizeClass]) {
      reject('Runway too short for size class','runway length'); continue;
    }
    r.runway=runway;
    r.end=end;
    r.hold=r.direction==='departure'?hold:null;
    if (r.direction==='arrival') {
      // A nominal 1.5 m/s² deceleration distinguishes aircraft still fast
      // enough for a rapid exit. Up to 2.5 m/s² is available when needed.
      for (const exit of selected.exits) {
        const touch=Math.min(300,exit.distance_m*.45);
        const brakingDistance=exit.distance_m-touch;
        const nominalSpeed=Math.sqrt(Math.max(0,speeds.touchdown**2-3*brakingDistance));
        const exitSpeed=Math.min(speeds.touchdown,exit.kind==='rapid'?clamp(nominalSpeed,8,25):8);
        if (brakingDistance<(speeds.touchdown**2-exitSpeed**2)/5) continue;
        r.exit=exit;
        r.exitSpeed=exitSpeed;
        break;
      }
      if (!r.exit) { reject('No usable exit within braking distance','runway exit'); continue; }
    } else {
      if (!hold) { reject('Missing runway hold','runway hold'); continue; }
      const speedsForLength=flightTakeoffSpeeds(r.type,length,Math.max(length*.2,line?.s??0));
      if (!speedsForLength) { reject('Runway too short for modeled reduced-weight takeoff','runway length'); continue; }
      if (speedsForLength.weightFraction) r.takeoffSpeeds=speedsForLength;
    }
    ready.push({...r,timing:relativeTiming(r,airport,cfg)});
  }
  return ready;
}

function approachGap(previous, row) {
  let gap=0;
  for (let i=0;i<row.timing.approach.length;i++) {
    gap=Math.max(gap,previous.timing.approach[i]-row.timing.approach[i]);
  }
  return Math.ceil(gap-1e-8);
}

function separationEdges(rows) {
  let lastArrival=-1;
  return rows.map((row,i)=>{
    const edges=[];
    if (i>0) edges.push({from:i-1,span:0,
      occupancy:Math.ceil(rows[i-1].timing.end-row.timing.start+runwayClearance)});
    if (row.direction==='arrival') {
      if (lastArrival>=0) edges.push({from:lastArrival,span:approachGap(rows[lastArrival],row),occupancy:0});
      lastArrival=i;
    }
    return edges;
  });
}

// Keep each original hour and the ordering within it. Constraints run only
// forward in movement order, so one pass finds the first feasible time and a
// reverse pass finds the last. The two nearest feasible sweeps spread banks
// on either side of their scheduled minute.
function placeRows(rows, incoming, spacing) {
  const early=[],late=[],before=[],after=[];
  const outgoing=rows.map(()=>[]);
  const constraints=rows.map(()=>[]);
  for (let i=0;i<rows.length;i++) {
    const row=rows[i],hour=hourOf(row.scheduledTime);
    early[i]=Math.max(hour*HOUR,Math.ceil(-row.timing.start));
    late[i]=Math.min((hour+1)*HOUR-1,Math.floor(DAY-runwayClearance-row.timing.end));
    for (const edge of incoming[i]) {
      const interval=Math.min(spacing[hour],spacing[hourOf(rows[edge.from].scheduledTime)]);
      const gap=Math.max(edge.occupancy,interval+edge.span);
      early[i]=Math.max(early[i],early[edge.from]+gap);
      outgoing[edge.from].push({to:i,gap});
      constraints[i].push({from:edge.from,gap});
    }
    if (early[i]>late[i]) return {failedHour:hour};
  }
  for (let i=rows.length-1;i>=0;i--) {
    let desired=rows[i].scheduledTime;
    for (const {to,gap} of outgoing[i]) {
      late[i]=Math.min(late[i],late[to]-gap);
      desired=Math.min(desired,after[to]-gap);
    }
    after[i]=clamp(desired,early[i],late[i]);
  }
  for (let i=0;i<rows.length;i++) {
    let desired=rows[i].scheduledTime;
    for (const {from,gap} of constraints[i]) {
      desired=Math.max(desired,before[from]+gap);
    }
    before[i]=Math.min(late[i],Math.max(early[i],desired));
  }
  return {times:before.map((t,i)=>Math.round((t+after[i])/2))};
}

function separate(rows, cfg, date) {
  const demand=Array(24).fill(0);
  for (const row of rows) demand[hourOf(row.scheduledTime)]++;
  const impossible=hour=>Error(`Runway capacity cannot preserve ${date} ${String(hour).padStart(2,'0')}:00 (${demand[hour]} movements)`);
  const over=demand.findIndex(n=>n>HOUR/minimumInterval);
  if (over>=0) throw impossible(over);
  const preferred=demand.map(n=>Math.max(minimumInterval,Math.min(cfg.intervalSeconds,Math.floor(HOUR/Math.max(1,n)))));
  const incoming=separationEdges(rows);
  let spacing=preferred;
  let result=placeRows(rows,incoming,spacing);
  if (!result.times) {
    let lo=minimumInterval,hi=Math.max(...preferred);
    const floor=placeRows(rows,incoming,preferred.map(()=>lo));
    if (!floor.times) throw impossible(floor.failedHour);
    result=floor;
    spacing=preferred.map(()=>lo);
    while (lo<hi) {
      const cap=Math.ceil((lo+hi)/2);
      const candidate=preferred.map(seconds=>Math.min(cap,seconds));
      const attempt=placeRows(rows,incoming,candidate);
      if (attempt.times) { lo=cap; result=attempt; spacing=candidate; }
      else hi=cap-1;
    }
  }
  for (let i=0;i<rows.length;i++) {
    const row=rows[i];
    row.time=result.times[i];
    row.shiftSeconds=row.time-row.scheduledTime;
    row.timeStatus=row.shiftSeconds?'Estimated':(row.status?.time??row.status?.minute??'Estimated');
    row.runwayOccupancy={start:row.time+row.timing.start,end:row.time+row.timing.end};
    row.approachStart=row.timing.approach ? row.time+row.timing.approach[0] : null;
    row.finalStart=row.timing.approach ? row.time+row.timing.approach.at(-1) : null;
  }
  return demand.flatMap((count,hour)=>count?[{hour,count,seconds:spacing[hour]}]:[]);
}

function turnBounds(row, cfg) {
  const [min,max]=turnaroundMinutes[row.sizeClass];
  return {min:cfg.minimumTurnSeconds??min*60,max:max*60};
}

function pairRows(rows, cfg) {
  for (const r of rows) r.pair = null;
  for (let i=0;i<rows.length;i++) {
    const a=rows[i];
    if (a.direction!=='arrival' || !a.airline || a.unassigned_service) continue;
    const {min,max}=turnBounds(a,cfg);
    let tooShort=null;
    for (let j=i+1;j<rows.length;j++) {
      const d=rows[j],turn=d.time-a.time;
      if (turn>max) break;
      if (d.direction!=='departure' || d.unassigned_service || d.pair!==null || d.airline!==a.airline
          || d.type!==a.type || (a.sourceType&&d.sourceType&&a.sourceType!==d.sourceType)) continue;
      if (turn<min) { tooShort??=d.flight_number??d.sourceIndex; continue; }
      a.pair=j;
      d.pair=i;
      break;
    }
    if (a.pair===null && tooShort!==null) a.turnaroundReason=`Turn to ${tooShort} is shorter than ${min} seconds`;
  }
}

function assignStands(rows, stands, cfg) {
  const unpaired = cfg.unpairedSeconds;
  const used = [];
  const jobs = [];
  function job(i, partner=null) {
    const r=rows[i];
    const start=r.direction==='arrival'?r.time:Math.max(0,r.time-unpaired);
    const end=partner?partner.time:r.direction==='arrival'?Math.min(DAY,r.time+unpaired):r.time;
    return {i,partner,start,end};
  }
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (r.pair !== null && r.pair < i) continue;
    const partner = r.pair === null ? null : rows[r.pair];
    jobs.push(job(i,partner));
  }
  while(jobs.length) {
    jobs.sort((a,b)=>a.start-b.start || a.i-b.i);
    const {i,partner,start,end}=jobs.shift();
    const r = rows[i];
    const requested = r.requestedStand ?? partner?.requestedStand;
    const preference = r.standPreference ?? r.stand_preference
      ?? partner?.standPreference ?? partner?.stand_preference
      ?? (Array.isArray(cfg.remoteAirlines) && cfg.remoteAirlines.includes(r.airline) ? 'remote' : 'contact');
    const bridge = preference !== 'remote';
    const booking={type:r.type,start,end};
    const candidates = stands.filter(s => s.connected!==false && typeof s.size_class === 'string' && /^[A-F]$/.test(s.size_class)
      && classes.indexOf(s.size_class) >= classes.indexOf(r.sizeClass)
      && !used.some(other=>standConflict(booking,s,other))
      && fitsRoute(s,r,partner,cfg))
      .sort((a, b) => Number(b.id === requested || b.ref === requested) - Number(a.id === requested || a.ref === requested)
        || Number(Boolean(b.bridge) === bridge) - Number(Boolean(a.bridge) === bridge)
        || classes.indexOf(a.size_class) - classes.indexOf(b.size_class)
        || String(a.id).localeCompare(String(b.id), 'en'));
    const stand = end>start ? candidates[0]??null : null;
    if(!stand && partner) {
      const j=r.pair;
      r.turnaroundReason='No compatible free stand and taxi routes within the turnaround time';
      r.pair=null; partner.pair=null;
      jobs.push(job(i),job(j));
      continue;
    }
    if (stand) used.push({...booking,stand});
    for (const item of partner ? [r, partner] : [r]) {
      item.stand = stand;
      item.occupancy = stand ? { start, end } : null;
      item.standReason = stand ? null : 'No compatible free stand';
      item.standPreferenceUsed = preference;
    }
  }
}

function standConflict(a,stand,b) {
  if (a.start>=b.end || b.start>=a.end) return false;
  if (stand.id===b.stand.id) return true;
  if (!stand.stop || !b.stand.stop) return false;
  const distance=Math.hypot(stand.stop[0]-b.stand.stop[0],stand.stop[1]-b.stand.stop[1]);
  return distance<(wingspan(a.type)+wingspan(b.type))/2+1;
}

function fitsRoute(stand, movement, partner, cfg) {
  try { return reachable(stand,movement,partner,cfg); }
  catch { return false; } // A malformed route affects this stand only.
}

function reachable(stand, movement, partner, cfg) {
  const network=cfg.network;
  const arrival=movement.direction==='arrival'?movement:partner;
  const departure=movement.direction==='departure'?movement:partner;
  let distance=0;
  if(network?.route) {
    if(arrival) {
      const route=network.route(arrival.timing.exitNode==null?arrival.exit:{node:arrival.timing.exitNode},stand.id);
      if(!route) return false;
      distance+=route.length??0;
    }
    if(departure) {
      const hold=departure.hold;
      const route=hold&&network.route(stand.id,hold);
      if(!route) return false;
      distance+=route.length??0;
    }
  } else {
    const stop=stand.stop, a=arrival?.exit && cfg.fieldNodes?.[arrival.exit.node],
      d=departure?.hold && cfg.fieldNodes?.[departure.hold.node];
    if(stop && a) distance+=Math.hypot(stop[0]-a[0],stop[1]-a[1]);
    if(stop && d) distance+=Math.hypot(stop[0]-d[0],stop[1]-d[1]);
  }
  // Reserve time for runway exit, taxi, parking, pushback and lineup.
  return partner ? partner.time-movement.time >= 180+distance/4.5
    : cfg.unpairedSeconds >= 90+distance/4.5;
}

export function planFlightDay(schedule, field, options = {}) {
  const ctx=settings(schedule,field,options);
  const {airport,cfg,date,weekday}=ctx;
  const duplicates=duplicateServices(schedule,date,weekday);
  const {rows:input,dropped}=inputRows(schedule,ctx,duplicates);
  const selected=selectEnd(airport,schedule,cfg,date);
  const rows=prepareRows(input,selected,airport,cfg,dropped);
  const hourly=separate(rows,cfg,date);
  pairRows(rows,cfg);
  assignStands(rows,airport.stands,{...cfg,fieldNodes:airport.nodes});
  const movements=rows.map(({timing,...row})=>({...row,exit:row.exit??null}));
  const issue=(row,kind,reason)=>({kind,reason,sourceIndex:row.sourceIndex,flightNumber:row.flight_number??null});
  const issues=[
    ...dropped.map(d=>({...d,kind:'dropped'})),
    ...duplicates.map(d=>({...d,kind:'duplicate service'}))
  ];
  for (const r of movements) {
    if (!r.stand) issues.push(issue(r,'stand overflow',r.standReason));
    if (r.turnaroundReason) issues.push(issue(r,'turnaround unpaired',r.turnaroundReason));
    if (r.typeFallback) issues.push(issue(r,'aircraft type fallback',r.typeReason));
    if (r.takeoffSpeeds) issues.push({...issue(r,'reduced-weight takeoff','Estimated short-runway takeoff'),
      weightFraction:r.takeoffSpeeds.weightFraction,rotationSpeed:r.takeoffSpeeds.rotation});
  }
  const assumptions=[
    {kind:'runway',end:selected.end.designator,reason:selected.reason,status:'Estimated'},
    {kind:'spacing',preferredSeconds:cfg.intervalSeconds,minimumSeconds:minimumInterval,
      clearanceSeconds:runwayClearance,approachRadius:approachRadii[0],hourly,status:'Synthetic'},
    {kind:'turnaround',boundsMinutes:turnaroundMinutes,minimumSeconds:cfg.minimumTurnSeconds??null,
      unpairedSeconds:cfg.unpairedSeconds,occupancy:'runway event to runway event',status:'Estimated'},
    {kind:'stands',preference:'contact unless requested remote',remoteAirlines:cfg.remoteAirlines??[],status:'Estimated'}
  ];
  return {date,movements,assumptions,dropped,duplicates,issues};
}

export function checkFlightDay(schedule, plan, options = {}) {
  const date=options.date??schedule.date;
  const weekday=(dateValue(date).getUTCDay()+6)%7;
  if (plan.date!==date || !Array.isArray(plan.movements)) throw Error('Invalid day plan');
  const expected=new Map(),actual=new Map();
  const add=(map,key)=>map.set(key,(map.get(key)??0)+1);
  const dropped=plan.dropped??[];
  if (dropped.length && !options.allowDropped) throw Error('Flight day has dropped movements: '+dropped[0].reason);
  const excluded=new Set(dropped.map(d=>d.sourceIndex));
  if (excluded.size!==dropped.length || [...excluded].some(i=>!Number.isInteger(i)||i<0||i>=schedule.flights.length))
    throw Error('Invalid dropped flight');
  const duplicates=duplicateServices(schedule,date,weekday);
  const reported=plan.duplicates??[];
  if (reported.length!==duplicates.length || duplicates.some((row,i)=>
    reported[i].sourceIndex!==row.sourceIndex || reported[i].keptSourceIndex!==row.keptSourceIndex))
    throw Error('Duplicate service exclusions differ from source');
  const anonymous=new Set(duplicates.map(d=>d.sourceIndex));
  const sources=new Set();
  for (const [i,f] of schedule.flights.entries()) {
    if (!isServiceDay(f,date,weekday) || excluded.has(i)) continue;
    if (!hasValidTime(f)) throw Error('Invalid scheduled flight');
    sources.add(i);
    add(expected,Math.floor(f.minute/60)+'/'+f.direction);
  }
  const rows=plan.movements;
  const reportedSpacing=plan.assumptions?.find(a=>a.kind==='spacing')?.hourly??[];
  const hours=new Map(reportedSpacing.map(h=>[h.hour,h]));
  const preferred=options.intervalSeconds??defaults.intervalSeconds;
  const interval=(a,b)=>Math.min(hours.get(hourOf(a.time))?.seconds??preferred,
    hours.get(hourOf(b.time))?.seconds??preferred);
  const seen=new Set(),occupied=[];
  let lastArrival=null,lastRunway=null,prev=null;
  for (let i=0;i<rows.length;i++) {
    const r=rows[i], h=hourOf(r.time), hour=hours.get(h);
    const count=(expected.get(h+'/arrival')??0)+(expected.get(h+'/departure')??0);
    if (!Number.isInteger(r.time) || r.time<0 || r.time>=DAY) throw Error('Invalid runway event time');
    if (!hour || hour.count!==count || !Number.isInteger(hour.seconds) || hour.seconds<minimumInterval
        || hour.seconds>Math.max(minimumInterval,Math.min(preferred,Math.floor(HOUR/Math.max(1,count)))))
      throw Error('Invalid hourly runway interval');
    const window=r.runwayOccupancy;
    if (!finite(window?.start) || !finite(window?.end) || window.start<0 || window.end>=DAY
        || window.start>r.time || window.end<r.time || (prev && r.time-prev.time<interval(r,prev))
        || (lastRunway && window.start-lastRunway.end<runwayClearance-1e-8))
      throw Error('Runway separation violated');
    lastRunway=window;
    prev=r;
    if (seen.has(r.sourceIndex) || !sources.has(r.sourceIndex)) throw Error('Duplicate or unknown source flight');
    seen.add(r.sourceIndex);
    if (anonymous.has(r.sourceIndex) && (!r.unassigned_service || r.flight_number || r.callsign || r.airline || r.pair!==null))
      throw Error('Duplicate service was assigned an identity');
    const source=schedule.flights[r.sourceIndex];
    if (r.scheduledMinute!==source.minute || r.direction!==source.direction) throw Error('Source flight differs');
    if (r.direction==='arrival') {
      if (!r.exit || !finite(r.approachStart) || !finite(r.finalStart)
          || r.approachStart>=r.finalStart || r.finalStart>=r.time) throw Error('Missing arrival approach or exit');
      if (lastArrival && (r.approachStart-lastArrival.approachStart<interval(r,lastArrival)-1e-8
          || r.finalStart-lastArrival.finalStart<interval(r,lastArrival)-1e-8))
        throw Error('Approach gate separation violated');
      lastArrival=r;
    }
    add(actual,h+'/'+r.direction);
    if (r.pair!==null) {
      const p=rows[r.pair],turn=Math.abs((p?.time??0)-r.time);
      const {min,max}=turnBounds(r,options);
      if (!p || p.pair!==i || p.airline!==r.airline || !r.airline || p.type!==r.type
          || p.direction===r.direction || !r.stand || p.stand?.id!==r.stand.id
          || (r.sourceType&&p.sourceType&&r.sourceType!==p.sourceType) || turn<min || turn>max
          || (p.time<=r.time && r.direction==='arrival')
          || (p.time>=r.time && r.direction==='departure')) throw Error('Invalid turnaround pair');
    }
    if (r.stand) {
      if (!finite(r.occupancy?.start) || !finite(r.occupancy?.end) || r.occupancy.start>=r.occupancy.end)
        throw Error('Invalid stand occupancy');
      if (r.pair!==null && r.pair<i) continue;
      const booking={stand:r.stand,type:r.type,...r.occupancy};
      if (occupied.some(other=>standConflict(booking,r.stand,other))) throw Error('Stand double booked');
      occupied.push(booking);
    }
  }
  if (seen.size!==sources.size) throw Error('Flight counts differ from source');
  if (expected.size!==actual.size || [...expected].some(([k,v])=>actual.get(k)!==v))
    throw Error('Hourly flight counts differ from schedule');
  return true;
}
