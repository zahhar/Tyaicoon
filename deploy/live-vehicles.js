// Live transit for the browser: a GTFS-Realtime VehiclePositions feed (and optionally a TripUpdates feed) read on the
// edge, cut to the city's box and sent as small JSON with CORS. Nothing is stored; one upstream fetch serves everyone
// for CACHE seconds. This is the standard adapter; a city whose operator publishes another format writes the same JSON
// (docs/LIVE_TRANSIT.md, "City adapters").
// Use it as a Worker (wrangler deploy deploy/live-vehicles.js) or as a Pages Function, see docs/LIVE_TRANSIT.md.
// Settings (wrangler vars): FEED (GTFS-RT VehiclePositions URL), BBOX ("west,south,east,north"), CACHE (seconds),
// ORIGINS (comma-separated allowed origins, or *), ATTRIBUTION (the feed's licence line, passed on unchanged),
// ROUTE_PATTERN (optional: a regular expression whose first group takes the route from the trip id, for feeds that
// leave route_id empty), TRIP_UPDATES (optional: a GTFS-RT TripUpdates URL).
// Output: {version:1,time,source,attribution,bbox,vehicles:[{id,label,trip,start,route,lat,lon,bearing,speed,time}]}; time in
// Unix seconds, start in seconds of the service day, speed in m/s, bearing in degrees clockwise from north, as GTFS-RT
// defines them. A city adapter may add `delay` (seconds late, as the operator reports it; negative is early).
// With TRIP_UPDATES the answer also has tripsTime (the updates' own timestamp) and trips:[{trip,date,start,route,delay,
// cancelled,skipped,skippedSequences}] for the trips running within two hours of now: date the service day of the trip
// (YYYY-MM-DD, from start_date), delay at the next stop with a prediction (seconds, late positive), cancelled for a
// CANCELED or DELETED trip, skipped the stop_ids the trip will not call at, skippedSequences the skips that name only a
// stop_sequence (kept apart: a sequence is not a stop id). Trip updates carry no position, so they are not cut to the
// box; the time window keeps them to the trips under way. Updates older than TRIP_UPDATES_MAX_AGE seconds (default
// 300) are dropped with tripsError: the vehicles and the timetable stand.

function reader(bytes){
  let at=0;
  const varint=()=>{let v=0,shift=0,b;do{b=bytes[at++];v+=(b&127)*2**shift;shift+=7;}while(b&128);return v;};
  // int32 and int64 fields: a negative value is ten bytes of two's complement, beyond a double's precision.
  const signed=()=>{let v=0n,shift=0n,b;do{b=bytes[at++];v|=BigInt(b&127)<<shift;shift+=7n;}while(b&128);return Number(BigInt.asIntN(64,v));};
  return {
    get done(){return at>=bytes.length;},
    field(){const key=varint();return [Math.floor(key/8),key&7];},
    varint,signed,
    bytes(){const n=varint(),s=bytes.subarray(at,at+n);at+=n;return s;},
    float(){const v=new DataView(bytes.buffer,bytes.byteOffset+at,4).getFloat32(0,true);at+=4;return v;},
    skip(type){if(type===0)varint();else if(type===1)at+=8;else if(type===2){const n=varint();at+=n;}else if(type===5)at+=4;else throw Error('wire type '+type);},
  };
}
const text=new TextDecoder();
function message(bytes,fields){
  const r=reader(bytes),out={};
  while(!r.done){
    const [n,type]=r.field(),f=fields[n];
    if(!f){r.skip(type);continue;}
    const [name,kind,sub]=f;
    const value=kind==='string'?text.decode(r.bytes()):kind==='float'&&type===5?r.float():kind==='message'?message(r.bytes(),sub):
      kind==='signed'&&type===0?r.signed():type===0?r.varint():(r.skip(type),undefined);
    if(kind==='message'&&f[3])(out[name]??=[]).push(value);else out[name]=value;
  }
  return out;
}
const TRIP={1:['trip','string'],2:['startTime','string'],3:['date','string'],4:['relationship','int'],5:['route','string']};
const POSITION={1:['lat','float'],2:['lon','float'],3:['bearing','float'],5:['speed','float']};
const VEHICLE_ID={1:['id','string'],2:['label','string']};
const VEHICLE={1:['trip','message',TRIP],2:['position','message',POSITION],5:['time','int'],8:['vehicle','message',VEHICLE_ID]};
const EVENT={1:['delay','signed'],2:['time','signed']};
const STOP_TIME={1:['sequence','int'],2:['arrival','message',EVENT],3:['departure','message',EVENT],4:['stop','string'],5:['relationship','int']};
const TRIP_UPDATE={1:['trip','message',TRIP],2:['stops','message',STOP_TIME,true],4:['time','int'],5:['delay','signed']};
const ENTITY={1:['id','string'],3:['tripUpdate','message',TRIP_UPDATE],4:['vehicle','message',VEHICLE]};
const FEED={1:['header','message',{3:['time','int']}],2:['entity','message',ENTITY,true]};

const CANCELED=3,DELETED=7,SKIPPED=1;
const startSeconds=t=>/^\d+:\d\d:\d\d$/.test(t ?? '') ? t.split(':').reduce((s,x)=>s*60+ +x,0) : undefined;

// TripUpdates -> {time, trips:[{trip,date,start,route,delay,cancelled,skipped,skippedSequences}]} for the trips with a
// stop time within [now-1 h, now+2 h] (or with no stop time at all, such as a cancellation). `now` in Unix seconds.
export function decodeTrips(bytes,now,routePattern=null){
  const feed=message(bytes,FEED),trips=[];
  for(const e of feed.entity??[]){
    const u=e.tripUpdate;
    if(!u?.trip?.trip)continue;
    const times=(u.stops??[]).flatMap(s=>[s.arrival?.time,s.departure?.time]).filter(t=>Number.isFinite(t) && t>0);
    if(times.length && (Math.max(...times)<now-3600 || Math.min(...times)>now+7200))continue;
    const cancelled=u.trip.relationship===CANCELED || u.trip.relationship===DELETED;
    // The delay of the first stop still to come, else the trip's own, else the last stop's.
    const next=(u.stops??[]).find(s=>(s.departure?.time ?? s.arrival?.time ?? Infinity)>=now && s.relationship!==SKIPPED);
    const event=next?.departure ?? next?.arrival;
    const last=(u.stops??[]).filter(s=>s.relationship!==SKIPPED).at(-1);
    const delay=event?.delay ?? u.delay ?? (last?.departure ?? last?.arrival)?.delay;
    const skips=(u.stops??[]).filter(s=>s.relationship===SKIPPED);
    const skipped=skips.filter(s=>s.stop).map(s=>s.stop),skippedSequences=skips.filter(s=>!s.stop && Number.isFinite(s.sequence)).map(s=>s.sequence);
    const date=/^\d{8}$/.test(u.trip.date ?? '') ? `${u.trip.date.slice(0,4)}-${u.trip.date.slice(4,6)}-${u.trip.date.slice(6)}` : undefined;
    const route=u.trip.route || (routePattern ? routePattern.exec(u.trip.trip)?.[1] : undefined);
    trips.push({trip:u.trip.trip,...(date ? {date} : {}),start:startSeconds(u.trip.startTime),route,
      ...(Number.isFinite(delay) ? {delay} : {}),...(cancelled ? {cancelled:true} : {}),...(skipped.length ? {skipped} : {}),
      ...(skippedSequences.length ? {skippedSequences} : {})});
  }
  return {time:feed.header?.time,trips};
}

export function decode(bytes,[west,south,east,north],routePattern=null){
  const feed=message(bytes,FEED),vehicles=[];
  for(const e of feed.entity??[]){
    const v=e.vehicle,p=v?.position;
    if(!p || p.lon<west || p.lon>east || p.lat<south || p.lat>north)continue;
    const route=v.trip?.route || (routePattern && v.trip?.trip ? routePattern.exec(v.trip.trip)?.[1] : undefined);
    // TripDescriptor.start_time "HH:MM:SS" (may exceed 24:00) as seconds of the service day: the trip under way.
    const start=startSeconds(v.trip?.startTime);
    vehicles.push({id:v.vehicle?.id ?? e.id,label:v.vehicle?.label,trip:v.trip?.trip,start,route,
      lat:+p.lat.toFixed(6),lon:+p.lon.toFixed(6),bearing:p.bearing==null?undefined:Math.round(p.bearing),
      speed:p.speed==null?undefined:+p.speed.toFixed(1),time:v.time});
  }
  return {time:feed.header?.time,vehicles};
}

// Settings are read once per distinct value. A bad BBOX, CACHE or ROUTE_PATTERN is a configuration error: every
// request then gets a 502 with the CORS headers and the reason, as an unreachable feed does.
const configs=new Map();
function settings(env){
  const key=[env.BBOX,env.CACHE,env.ROUTE_PATTERN].join('\u0000');
  if(!configs.has(key)){
    let config;
    try{
      const bbox=String(env.BBOX??'').split(',').map(Number);
      if(bbox.length!==4 || !bbox.every(Number.isFinite) || bbox[0]>=bbox[2] || bbox[1]>=bbox[3])
        throw Error('BBOX must be "west,south,east,north"');
      const seconds=Number(env.CACHE??15);
      if(!(seconds>0))throw Error('CACHE must be a positive number of seconds');
      const routePattern=env.ROUTE_PATTERN ? new RegExp(env.ROUTE_PATTERN) : null;
      config={bbox,seconds,routePattern};
    }catch(e){config={error:'configuration: '+e.message};}
    configs.set(key,config);
  }
  return configs.get(key);
}
// ?bbox=west,south,east,north asks for part of the box (the viewer sends the area it draws): cut to the configured box,
// rounded outward to 0.01 degree (one cache entry per such box). Without it, or with a malformed one, the whole configured box.
export function requestedBox(url,box){
  const asked=new URL(url).searchParams.get('bbox')?.split(',').map(Number);
  if(asked?.length!==4 || !asked.every(Number.isFinite))return box;
  const out=[Math.floor(asked[0]*100)/100,Math.floor(asked[1]*100)/100,Math.ceil(asked[2]*100)/100,Math.ceil(asked[3]*100)/100];
  const cut=[Math.max(box[0],out[0]),Math.max(box[1],out[1]),Math.min(box[2],out[2]),Math.min(box[3],out[3])];
  return cut[0]<cut[2] && cut[1]<cut[3] ? cut : box;
}
export const inBox=(v,[west,south,east,north])=>v.lon>=west && v.lon<=east && v.lat>=south && v.lat<=north;

// The serving half of every adapter: CORS, the shared cache, the requested box and the errors. `read` is the city's
// half: async ({env, box, config: {bbox, seconds, routePattern}}) -> {time, vehicles, trips?, tripsError?, source?}, in
// the JSON the viewer reads (docs/LIVE_TRANSIT.md, "City adapters"); vehicles already cut to `box`. A thrown error is
// answered with a 502 and its message.
export function serve(read){
  return {
    async fetch(request,env,ctx){
      const origin=request.headers.get('Origin'),allowed=(env.ORIGINS??'*').split(',').map(s=>s.trim());
      const cors={'Access-Control-Allow-Origin':allowed.includes('*')?'*':allowed.includes(origin)?origin:allowed[0],Vary:'Origin'};
      if(request.method==='OPTIONS')return new Response(null,{headers:{...cors,'Access-Control-Allow-Methods':'GET'}});
      if(request.method!=='GET')return new Response('GET only',{status:405,headers:cors});
      const failed=reason=>new Response(JSON.stringify({version:1,error:reason}),
        {status:502,headers:{...cors,'Content-Type':'application/json','Cache-Control':'no-store'}});
      const config=settings(env);
      if(config.error)return failed(config.error);
      const box=requestedBox(request.url,config.bbox);
      const cache=caches.default,key=new Request(new URL('/vehicles?bbox='+box.join(','),request.url).href);
      let hit=await cache.match(key);
      if(!hit){
        let body;
        try{
          const answer=await read({env,box,config});
          body=JSON.stringify({version:1,attribution:env.ATTRIBUTION,bbox:box,...answer});
        }catch(e){return failed(e?.configuration ? 'configuration: '+e.message : 'feed: '+(e?.message??e));}
        hit=new Response(body,{headers:{'Content-Type':'application/json','Cache-Control':`public, max-age=${config.seconds}`}});
        ctx.waitUntil(cache.put(key,hit.clone()));
      }
      const response=new Response(hit.body,hit);
      for(const [k,v] of Object.entries(cors))response.headers.set(k,v);
      return response;
    },
  };
}

// The standard adapter: GTFS-Realtime VehiclePositions (FEED) and, optionally, TripUpdates (TRIP_UPDATES).
export async function readGtfsRealtime({env,box,config}){
  if(!env.FEED)throw Object.assign(Error('FEED is not set'),{configuration:true});
  // The upstream answer is cached by Cloudflare for CACHE seconds, so boxes of different views share one fetch.
  const upstream=await fetch(env.FEED,{cf:{cacheTtl:config.seconds,cacheEverything:true}});
  if(!upstream.ok)throw Error('feed '+upstream.status);
  const {time,vehicles}=decode(new Uint8Array(await upstream.arrayBuffer()),box,config.routePattern);
  const answer={time,source:env.FEED,vehicles};
  // Trip updates are optional: when they fail, the vehicles are still served and the reason is passed on.
  if(env.TRIP_UPDATES){
    try{
      const updates=await fetch(env.TRIP_UPDATES,{cf:{cacheTtl:config.seconds,cacheEverything:true}});
      if(!updates.ok)throw Error('trip updates '+updates.status);
      const now=Date.now()/1000,decoded=decodeTrips(new Uint8Array(await updates.arrayBuffer()),Number.isFinite(time) ? time : now,
        config.routePattern);
      // Their own age, apart from the positions': a stale cancellation must not stand beside fresh positions.
      const maxAge=Number(env.TRIP_UPDATES_MAX_AGE ?? 300);
      if(!Number.isFinite(decoded.time))throw Error('trip updates have no timestamp');
      if(now-decoded.time>maxAge)throw Error(`trip updates are ${Math.round(now-decoded.time)} s old`);
      answer.tripsTime=decoded.time;
      answer.trips=decoded.trips;
    }catch(e){answer.tripsError=String(e?.message??e);}
  }
  return answer;
}

export default serve(readGtfsRealtime);
