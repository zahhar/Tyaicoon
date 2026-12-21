// SPDX-License-Identifier: GPL-3.0-or-later
// A board is a dated snapshot. Wall times are kept as published, without
// converting them through the host's time zone (including at DST changes).
const DAY = 86400000, HOUR = 3600000;
const datePattern = /^\d{4}-\d\d-\d\d$/;
function dateMs(value) {
  if(typeof value !== 'string' || !datePattern.test(value)) throw Error('Invalid board date');
  const n=Date.parse(value+'T00:00:00Z');
  if(!Number.isFinite(n) || new Date(n).toISOString().slice(0,10)!==value) throw Error('Invalid board date');
  return n;
}
const dayString = n => new Date(n).toISOString().slice(0,10);
const weekday = d => (new Date(dateMs(d)).getUTCDay()+6)%7;
function utc(value) {
  if(typeof value!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|\+00:00)$/.test(value)) return NaN;
  try { dateMs(value.slice(0,10)); } catch { return NaN; }
  const n=Date.parse(value);
  return Number.isFinite(n) && Number(value.slice(11,13))<24 && Number(value.slice(14,16))<60
    && Number(value.slice(17,19))<60 ? n : NaN;
}
function wall(value) {
  if(typeof value!=='string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(value)) throw Error('Invalid board event time');
  const d=value.slice(0,10), h=Number(value.slice(11,13)), m=Number(value.slice(14,16));
  if(h>23 || m>59) throw Error('Invalid board event time');
  return dateMs(d)+(h*60+m)*60000;
}
function localDay(now, zone) {
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(now);
  const get=k=>parts.find(p=>p.type===k).value;
  return get('year')+'-'+get('month')+'-'+get('day');
}
function fresh(status,now) {
  if(!status || !Array.isArray(status.flights)) return false;
  const start=utc(status.retrieved_at), end=utc(status.expires_at);
  try { dateMs(status.date); } catch { return false; }
  return Number.isFinite(start) && Number.isFinite(end) && start<=now && now<end
    && now-start<40*60000 && end<=start+40*60000;
}
function validateRow(r) {
  if(!r || !['arrival','departure'].includes(r.direction) || !Number.isInteger(r.minute)
    || r.minute<0 || r.minute>=1440 || typeof r.flight_number!=='string'
    || !/^[A-Z0-9]{2,3}[0-9]{1,4}[A-Z]?$/.test(r.flight_number)
    || (r.other_iata!=null && (typeof r.other_iata!=='string' || !/^[A-Z]{3}$/.test(r.other_iata)))
    || (r.airline_name!=null && (typeof r.airline_name!=='string' || !r.airline_name.length
      || r.airline_name.length>100 || /[\x00-\x1f\x7f]/.test(r.airline_name)))) throw Error('Invalid board flight');
  dateMs(r.date);
}
export function applyBoard(block,feed,date,nowMs) {
  const s=block?.schedule;
  if(!s || s.version!==1 || !Array.isArray(s.flights) || !s.airport || !s.timeZone
    || !block.options || feed?.version!==1 || feed.airport!==s.airport || feed.timeZone!==s.timeZone
    || !Array.isArray(feed.days) || feed.days.length!==7 || !Array.isArray(feed.flights)
    || !Number.isFinite(nowMs)) throw Error('Invalid board');
  const dates=feed.days.map(dateMs);
  if(dates.some((n,i)=>i && n!==dates[i-1]+DAY) || !feed.days.includes(date)) throw Error('Board date not covered');
  const updatedAt=utc(feed.retrieved_at);
  let expiresAt=updatedAt+36*HOUR;
  if(!Number.isFinite(updatedAt) || updatedAt>nowMs || nowMs>=expiresAt) throw Error('Stale board');
  const today=localDay(nowMs,s.timeZone);
  const map=new Map();
  for(const f of s.flights) {
    if(!f || !Number.isInteger(f.weekday) || f.weekday<0 || f.weekday>6
      || !Number.isInteger(f.minute) || f.minute<0 || f.minute>=1440
      || !['arrival','departure'].includes(f.direction)) throw Error('Invalid original schedule');
    const other=f.other_airport ?? (f.direction==='arrival'?f.origin:f.destination);
    if(f.other_iata && other) map.set(f.other_iata,other);
  }
  if(!s.flights.length) throw Error('Empty original schedule');
  const rows=new Map();
  for(const r of feed.flights) {
    validateRow(r);
    if(!feed.days.includes(r.date)) throw Error('Flight outside board dates');
    if(!rows.has(r.date)) rows.set(r.date,[]);
    rows.get(r.date).push(r);
  }
  const complete=list=>['arrival','departure'].every(direction=>list.some(r=>r.direction===direction));
  if(feed.days.some(d=>!complete(rows.get(d)??[]))) throw Error('Incomplete weekly board');
  let mode='schedule', cancelled=0, shifted=0;
  const statuses=new Map();
  for(const status of [feed.previousStatus,feed.status]) {
    if(!fresh(status,nowMs) || ![today,dayString(dateMs(today)-DAY)].includes(status.date)) continue;
    // A malformed status is ignored as a whole, leaving the schedule intact.
    try {
      if(!complete(status.flights)) throw Error('Incomplete status');
      for(const r of status.flights) {
        validateRow(r);
        if(r.date!==status.date || !r.status || typeof r.status.code!=='string'
          || !/^[A-Z0-9]{2,8}$/.test(r.status.code) || typeof r.status.cancelled!=='boolean') throw Error('Invalid status');
        for(const v of [r.status.actual,r.status.estimated]) if(v!=null) wall(v);
        if(r.status.source_sync_utc!=null && (!Number.isFinite(utc(r.status.source_sync_utc))
          || utc(r.status.source_sync_utc)>nowMs)) throw Error('Invalid source sync');
      }
      statuses.set(status.date,status);
    } catch { /* use the weekly board */ }
  }
  const output=[],display=[];
  const daily=statuses.get(date);
  // A previous-day board can contain an arrival that crossed into the
  // first covered day, even when its scheduled date is outside the week.
  const processingDays=[...feed.days];
  for(const d of statuses.keys()) if(!processingDays.includes(d)) processingDays.unshift(d);
  for(const d of processingDays) {
    const status=statuses.get(d);
    if(status) {
      mode='status';
      expiresAt=Math.min(expiresAt,utc(status.expires_at),utc(status.retrieved_at)+40*60000);
    }
    const list=status ? status.flights : rows.get(d)??[];
    for(const r of list) {
      const info=status?r.status:null;

      const scheduled=r.date+'T'+String(Math.floor(r.minute/60)).padStart(2,'0')+':'+String(r.minute%60).padStart(2,'0');
      if(info && (info.cancelled || info.code==='CNL')) {
        if(d===date) {
          cancelled++;
          display.push({minute:r.minute,direction:r.direction,flight_number:r.flight_number,
            other_iata:r.other_iata,boardInfo:{kind:'cancelled',scheduled}});
        }
        continue;
      }
      const actual=info && info.code===(r.direction==='arrival'?'LAN':'DEP') ? info.actual : null;
      const event=actual??info?.estimated??null;
      const target=event ? wall(event) : wall(scheduled);
      const targetDay=dayString(target);
      if(!feed.days.includes(targetDay)) continue;
      const minute=Math.floor((target-dateMs(targetDay))/60000);
      if(target!==wall(scheduled)) shifted++;
      const other=map.get(r.other_iata)??null;
      const movement={weekday:weekday(targetDay),minute,direction:r.direction,flight_number:r.flight_number,
        airline:null,airline_name:(!block.options.brands || Object.hasOwn(block.options.brands,r.airline_name))
          ? r.airline_name??null : null,other_iata:r.other_iata??null,
        other_airport:other,origin:r.direction==='arrival'?other:s.airport,
        destination:r.direction==='departure'?other:s.airport,type:null,
        status:{airline:'missing',type:'missing',traffic_class:'missing'},
        boardInfo:{scheduled,event,kind:actual?'actual':event?'estimated':'scheduled',
          delayMinutes:event?(target-wall(scheduled))/60000:null,code:info?.code??null,
          updatedAt:status?utc(status.retrieved_at):updatedAt,zone:s.timeZone}};
      output.push(movement);
      if(d===date || targetDay===date && status) display.push({...movement,minute:r.minute});
    }
  }
  const seen=new Set();
  output.sort((a,b)=>a.weekday-b.weekday || a.minute-b.minute);
  for(const r of output) {
    const key=[r.weekday,r.direction,r.flight_number].join('/');
    if(seen.has(key)) {
      r.unassigned_service=true; r.flight_number=null; r.airline_name=null;
      r.other_airport=null; r.other_iata=null; r.origin=null; r.destination=null;
    } else seen.add(key);
  }
  display.sort((a,b)=>a.boardInfo.scheduled.localeCompare(b.boardInfo.scheduled));
  return {block:{...block,schedule:{...s,flights:output}},mode,expiresAt,
    updatedAt:daily?utc(daily.retrieved_at):updatedAt,cancelled,shifted,rows:display,date};
}
