// Live transit: real vehicle positions (a GTFS-Realtime VehiclePositions feed turned into JSON, see docs/LIVE_TRANSIT.md)
// placed on the timetable. Each reported vehicle is matched to one scheduled trip and gives it a delay, in seconds: the
// trip is then drawn from its own plan at the clock minus that delay, so it keeps its lane, its stops and its body,
// and stands where the real vehicle was reported. Nothing is drawn from the raw coordinates.
//
// Matching, in order: the feed's trip id (the timetable's id, or its id after a "YYYY-MM-DD:" service-date prefix, so
// a feed for another date of the same timetable still matches); else the route, choosing the trip whose schedule puts
// it nearest in time at the reported point. The route is the feed's GTFS route_id, looked up in the timetable's
// `routes` (route_id -> [name, mode]) so a bus line and a trolleybus line of the same number stay apart; a feed that
// sends route names is matched by name only where that name belongs to one mode. A point is used only within `reach`
// metres of the trip's shape and inside the part of the shape the trip covers in this scene (a network slice may cut
// one GTFS trip into pieces "id#n"). Trips continued from the previous service day ("previous-day:") match too, so
// night vehicles keep their reports after midnight.
//
// Public transport is never dropped: an unmatched trip stays on the timetable (a vehicle with a gap in its reports keeps
// running). With hideUnreported, for a city whose feed is known to be complete, the trips of a mode the feed reports
// are drawn only when matched. When the feed is stale, unreachable or the clock is not live, everything falls back to
// the timetable.
import {pointAlong} from './transit-service.js';

const DATE=/^\d{4}-\d{2}-\d{2}:/;

// The live feed contract (docs/LIVE_TRANSIT.md, "City adapters"): what a city adapter must write for the viewer. Returns
// a list of problems, empty when the feed is usable; the viewer rejects a feed with problems and keeps the timetable.
// Adapters can run it in their own tests.
export function liveFeedProblems(feed){
  const problems=[];
  const num=(x,where)=>{if(x!=null && !Number.isFinite(x))problems.push(where+' is not a number');};
  const str=(x,where)=>{if(x!=null && typeof x!=='string')problems.push(where+' is not a string');};
  if(feed?.version!==1)return ['version must be 1'];
  if(!Array.isArray(feed.vehicles))problems.push('vehicles must be an array');
  num(feed.time,'time');
  (Array.isArray(feed.vehicles)?feed.vehicles:[]).forEach((v,i)=>{
    const at='vehicles['+i+']';
    if(!Number.isFinite(v?.lat) || !Number.isFinite(v?.lon))problems.push(at+' needs lat and lon');
    for(const k of ['time','start','delay','bearing','speed'])num(v?.[k],at+'.'+k);
    for(const k of ['trip','route','label'])str(v?.[k],at+'.'+k);
  });
  if(feed.trips!=null && !Array.isArray(feed.trips))problems.push('trips must be an array');
  (Array.isArray(feed.trips)?feed.trips:[]).forEach((u,i)=>{
    const at='trips['+i+']';
    if(typeof u?.trip!=='string')problems.push(at+'.trip must be a string');
    for(const k of ['start','delay'])num(u?.[k],at+'.'+k);
    if(u?.date!=null && !/^\d{4}-\d{2}-\d{2}$/.test(u.date))problems.push(at+'.date must be YYYY-MM-DD');
    if(u?.cancelled!=null && typeof u.cancelled!=='boolean')problems.push(at+'.cancelled is not a boolean');
    for(const k of ['skipped','skippedSequences'])if(u?.[k]!=null && !Array.isArray(u[k]))problems.push(at+'.'+k+' must be an array');
  });
  num(feed.tripsTime,'tripsTime');
  return problems;
}
const PREVIOUS='previous-day:';
const base=id=>String(id).replace(/#\d+$/,'').replace(PREVIOUS,'');
const undated=id=>base(id).replace(DATE,'');

// The metre along `shape` ([lon,lat,metre] rows) nearest to (lon,lat), the distance to it in metres and the shape's
// bearing there (degrees clockwise from north, as GTFS-Realtime gives a vehicle's).
export function project(shape,lon,lat){
  const mx=111320*Math.cos(lat*Math.PI/180),my=111132;
  let best=Infinity,meter=0,bearing=0;
  for(let i=1;i<shape.length;i++){
    const a=shape[i-1],b=shape[i];
    const ax=(a[0]-lon)*mx,ay=(a[1]-lat)*my,dx=(b[0]-a[0])*mx,dy=(b[1]-a[1])*my,l2=dx*dx+dy*dy;
    const f=l2?Math.max(0,Math.min(1,-(ax*dx+ay*dy)/l2)):0;
    const ex=ax+f*dx,ey=ay+f*dy,d=ex*ex+ey*ey;
    if(d<best){best=d;meter=a[2]+f*(b[2]-a[2]);bearing=(Math.atan2(dx,dy)*180/Math.PI+360)%360;}
  }
  return {meter,distance:Math.sqrt(best),bearing};
}

// Every pass of `shape` within `reach` metres of (lon,lat): each local minimum of the distance along the shape, so a
// straight pass gives one candidate and a loop or a route coming back along the same street gives one per pass.
export function projections(shape,lon,lat,reach){
  const mx=111320*Math.cos(lat*Math.PI/180),my=111132,near=[];
  for(let i=1;i<shape.length;i++){
    const a=shape[i-1],b=shape[i];
    const ax=(a[0]-lon)*mx,ay=(a[1]-lat)*my,dx=(b[0]-a[0])*mx,dy=(b[1]-a[1])*my,l2=dx*dx+dy*dy;
    const f=l2?Math.max(0,Math.min(1,-(ax*dx+ay*dy)/l2)):0;
    const ex=ax+f*dx,ey=ay+f*dy;
    near.push({meter:a[2]+f*(b[2]-a[2]),distance:Math.sqrt(ex*ex+ey*ey),bearing:(Math.atan2(dx,dy)*180/Math.PI+360)%360});
  }
  const out=[];
  for(let i=0;i<near.length;i++){
    const d=near[i].distance;
    if(d>reach)continue;
    // A minimum: no nearer point on either side until the distance has risen again (a plateau counts once).
    if(i>0 && near[i-1].distance<d)continue;
    if(i>0 && near[i-1].distance===d && out.at(-1)?.index===i-1)continue;
    if(i+1<near.length && near[i+1].distance<d)continue;
    out.push({...near[i],index:i});
  }
  return out;
}

// The scheduled time (seconds from the service day's midnight) at `meter` of a trip, between its matched calls;
// null outside the calls the trip has in this scene. trip[5] holds arrival and departure of each call. A vehicle up to
// `layover` metres before the first call is waiting at the first stop: its time is the first departure (feeds report
// the next trip of a vehicle standing at its terminal).
export function scheduledAt(pattern,times,meter,layover=0){
  let previous=-1;
  for(let i=0;i<pattern.matches.length;i++){
    const m=pattern.matches[i]?.[0];
    if(m==null)continue;
    if(previous<0){
      previous=i;
      if(meter<m-1)return meter>=m-layover ? times[2*i+1] : null;
      continue;
    }
    const a=pattern.matches[previous][0];
    if(meter<=m){
      const depart=times[2*previous+1],arrive=times[2*i];
      return depart+(arrive-depart)*Math.max(0,Math.min(1,(meter-a)/Math.max(1,m-a)));
    }
    previous=i;
  }
  return null;
}

// options: url (the JSON feed), index (serviceIndex), clock (city-clock: live, seconds()), interval (ms between polls),
// stale (s: a feed older than this is ignored), reach (m), window (s: the largest delay accepted for a route match),
// catchUp (s of delay change per second of clock when a new report moves a vehicle), hideUnreported (see above),
// area (a function returning [west,south,east,north]: only that box is asked for, as ?bbox=, rounded outward to
// 0.01 degree so nearby views share the proxy's cache), fetchImpl and now for tests.
export function liveTransit({url,index,clock,interval=15000,stale=120,reach=60,window=1200,catchUp=.5,hideUnreported=false,layover=300,agree=180,
  area=null,fetchImpl=globalThis.fetch?.bind(globalThis),now=()=>Date.now()}){
  const data=index.data,byBase=new Map(),byUndated=new Map(),byRoute=new Map(),nameModes=new Map(),byBlock=new Map();
  const add=(map,key,trip)=>{let list=map.get(key);if(!list)map.set(key,list=[]);list.push(trip);};
  for(const trip of data.trips){
    add(byBase,base(trip[0]),trip);add(byUndated,undated(trip[0]),trip);add(byRoute,trip[2]+' '+trip[1],trip);
    if(trip.length>6)add(byBlock,(String(trip[0]).startsWith(PREVIOUS)?PREVIOUS:'')+trip[6],trip);
    if(!nameModes.has(trip[1]))nameModes.set(trip[1],new Set());
    nameModes.get(trip[1]).add(trip[2]);
  }
  const startOf=trip=>{
    const pieces=byBase.get(base(trip[0])) ?? [trip];
    const day=String(trip[0]).startsWith(PREVIOUS)?-86400:0;
    return Math.min(...pieces.filter(p=>String(p[0]).startsWith(PREVIOUS)===(day<0)).map(p=>p[5][1]));
  };
  // The trips of a reported route: by route_id through the timetable's routes; else by name where it has one mode.
  function routeTrips(route){
    const known=data.routes?.[route];
    if(known)return byRoute.get(known[1]+' '+known[0]) ?? [];
    const modes=nameModes.get(String(route));
    return modes?.size===1 ? byRoute.get([...modes][0]+' '+route) ?? [] : [];
  }
  let feed=null,feedAt=-Infinity,error=null,timer=null,matched=new Map(),modes=new Set(),lastClock=null;
  // Trip updates (feed.trips): trip id -> {delay, cancelled, skipped, update} for the trips of this timetable. A trip
  // with a matched vehicle is drawn from the vehicle; one with only a prediction runs at the predicted delay; a
  // cancelled one is not drawn (the operator says it does not run) and the stop board says so.
  let predicted=new Map();
  const shown=new Map();  // trip id -> delay drawn now (it eases toward the matched delay)
  // Trips drawn on their timetable in the last roster: a first report for one of them eases in from no delay (a
  // handover), so a bus already on screen slows down or hurries instead of jumping, however large the delay.
  let onSchedule=new Set();
  const handover=new Set();
  let previous=new Map();  // vehicle id -> trip id of the last match: kept while it still fits

  // The trip of `list` that the vehicle is on: within reach of its shape, inside its calls, nearest its schedule. Every
  // pass of the shape near the point is tried (a loop passes some places twice), each against the schedule.
  function nearest(list,v,observed,limit){
    let best=null;
    const passes=new Map();
    // A reported heading rules out the other direction of a two-way street (more than 75 degrees off the shape).
    // Without a speed a bearing of exactly 0 is taken as unknown (feeds write 0 for a vehicle that has not moved).
    const heading=Number.isFinite(v.bearing) && (v.speed!=null ? v.speed>.5 : v.bearing!==0);
    for(const trip of list){
      const pattern=data.patterns[trip[4]],shape=data.shapes[pattern?.shape];
      if(!shape?.length)continue;
      let near=passes.get(pattern.shape);
      if(!near)passes.set(pattern.shape,near=projections(shape,v.lon,v.lat,reach));
      const first=pattern.matches.find(Boolean)?.[0] ?? 0;
      for(const p of near){
        if(heading && Math.abs(((v.bearing-p.bearing)%360+540)%360-180)>75)continue;
        const at=scheduledAt(pattern,trip[5],p.meter,layover);
        if(at==null)continue;
        // At or before the first stop, a vehicle waiting for its departure is on time, not early.
        const waiting=p.meter<=first+1;
        const delay=waiting ? Math.max(0,observed-at) : observed-at;
        if(Math.abs(delay)>limit || delay<-limit/4)continue;  // early by more than a quarter of the window: another trip
        // With a delay reported by the operator, the pass and trip that agree with it best; else the one nearest its
        // schedule.
        const score=Number.isFinite(v.delay) ? Math.abs(delay-v.delay) : Math.abs(delay);
        if(!best || score<best.score)best={trip,delay,meter:p.meter,distance:p.distance,waiting,score};
      }
    }
    return best;
  }
  function match(vehicles,clockSeconds){
    const nowMs=now(),claims=[];
    for(const v of vehicles){
      if(!Number.isFinite(v.lat) || !Number.isFinite(v.lon))continue;
      const age=Number.isFinite(v.time)?nowMs/1000-v.time:0;
      if(age>=stale)continue;
      const observed=clockSeconds-Math.max(0,age);
      const named=v.trip!=null && (byBase.get(String(v.trip)) ?? byUndated.get(undated(v.trip)));
      // A feed may already name the vehicle's next trip while it finishes the current one or waits at the terminal
      // (Vilnius: about a fifth of the reports). The other trips of the same GTFS block, run by the same vehicle,
      // are candidates too; the schedule nearest the report decides.
      let byId=named && [...new Set(named.flatMap(trip=>trip.length>6 ?
        byBlock.get((String(trip[0]).startsWith(PREVIOUS)?PREVIOUS:'')+trip[6]) ?? [trip] : [trip]))];
      // A reported trip start (seconds of the service day) picks the trip of the block that is under way. A vehicle that
      // has finished it (standing at the terminal) falls back to the rest of the block: its next trip.
      let hit=null;
      if(byId && Number.isFinite(v.start)){
        // Compared within the day: a trip continued from the previous service day starts 86400 s earlier.
        const started=byId.filter(trip=>{const d=((startOf(trip)-v.start)%86400+86400)%86400;return d<=60 || d>=86340;});
        if(started.length)hit=nearest(started,v,observed,6*3600);
      }
      hit??=byId && nearest(byId,v,observed,6*3600);
      // A vehicle keeps the trip it had at the last report while that trip still fits it.
      const kept=!hit && v.id!=null && index.byId.get(previous.get(v.id));
      if(kept){hit=nearest([kept],v,observed,window);if(hit)hit.byRoute=true,hit.kept=true;}
      if(!hit && v.route!=null){
        hit=nearest(routeTrips(v.route),v,observed,window);
        if(hit)hit.byRoute=true;
      }
      if(hit){
        // The operator's delay is used where the position agrees with it (within `agree` seconds); otherwise the
        // position wins and the reported value is kept for the record.
        if(Number.isFinite(v.delay)){
          hit.reportedDelay=v.delay;
          if(Math.abs(hit.delay-v.delay)<=agree){hit.derivedDelay=hit.delay;hit.delay=v.delay;hit.reported=true;}
        }
        claims.push({...hit,vehicle:v});
      }
    }
    // One vehicle per trip: the closer claims first (id matches before route matches).
    const rank=c=>c.byRoute?c.kept?1:2:0;
    claims.sort((a,b)=>rank(a)-rank(b) || Math.abs(a.delay)-Math.abs(b.delay));
    const result=new Map(),taken=new Set();
    for(const c of claims){
      const id=c.trip[0];
      if(result.has(id) || taken.has(c.vehicle))continue;
      result.set(id,c);taken.add(c.vehicle);
    }
    previous=new Map([...result].filter(([,c])=>c.vehicle.id!=null).map(([id,c])=>[c.vehicle.id,id]));
    return result;
  }
  function request(){
    const box=area?.();
    if(!box?.every(Number.isFinite))return url;
    const out=[Math.floor(box[0]*100)/100,Math.floor(box[1]*100)/100,Math.ceil(box[2]*100)/100,Math.ceil(box[3]*100)/100];
    return url+(url.includes('?')?'&':'?')+'bbox='+out.map(v=>v.toFixed(2)).join(',');
  }
  const currentDay = () => !data.previousServiceDate || clock.date?.() === data.date;
  let polling=false;
  async function poll(signal){
    if (polling || !currentDay()) return;
    polling=true;
    try{
      const r=await fetchImpl(request(),{cache:'no-store',signal:signal ?? AbortSignal.timeout(10000)});
      if(!r.ok)throw Error('Live vehicles: '+r.status);
      const json=await r.json();
      const problems=liveFeedProblems(json);
      if(problems.length)throw Error('Live vehicles: '+problems.slice(0,3).join('; '));
      feed=json;feedAt=now();error=null;
      refresh();
    }catch(e){error=e;}finally{polling=false;}
  }
  // The timetable trips a trip update names: by id (with or without a service-date prefix), all pieces of a sliced trip
  // and its previous-day copy; with a start time, only those that start then; with a service date, only the copy that
  // runs on that day by the clock's local date: today's trips today, the previous-day copies yesterday. The timetable
  // may be a representative day, so its own date is not compared: a cancellation for tomorrow never applies today.
  function updatedTrips(u){
    let trips=u.trip!=null ? byBase.get(String(u.trip)) ?? byUndated.get(undated(u.trip)) ?? [] : [];
    const today=clock.date?.();
    if(u.date && today){
      const yesterday=new Date(Date.parse(today+'T12:00:00Z')-86400000).toISOString().slice(0,10);
      trips=trips.filter(trip=>(String(trip[0]).startsWith(PREVIOUS) ? yesterday : today)===u.date);
    }
    if(Number.isFinite(u.start)){
      const started=trips.filter(trip=>{const d=((startOf(trip)-u.start)%86400+86400)%86400;return d<=60 || d>=86340;});
      if(started.length)trips=started;
    }
    return trips;
  }
  let expires=Infinity;
  function refresh(){
    if(!feed)return;
    matched=match(feed.vehicles,clock.seconds());
    predicted=new Map();
    // Trip updates have their own age: older than `stale`, they are not used beside fresh positions.
    const updatesFresh=!Number.isFinite(feed.tripsTime) || now()/1000-feed.tripsTime<=stale;
    for(const u of updatesFresh && Array.isArray(feed.trips) ? feed.trips : []){
      // Only stop ids are compared with the timetable's stops; skips given as stop sequences (skippedSequences) are not
      // used: a sequence is not a stop id, and the timetable keeps no sequence numbers.
      if(!u.cancelled && !Number.isFinite(u.delay) && !u.skipped?.length)continue;
      for(const trip of updatedTrips(u))predicted.set(trip[0],{delay:Number.isFinite(u.delay)?u.delay:null,
        cancelled:Boolean(u.cancelled),skipped:Array.isArray(u.skipped)?u.skipped.map(String):[],update:u,trip});
    }
    expires=Infinity;
    for(const c of matched.values())if(Number.isFinite(c.vehicle.time))
      expires=Math.min(expires,(c.vehicle.time+stale)*1000);
    if(predicted.size && Number.isFinite(feed.tripsTime))expires=Math.min(expires,(feed.tripsTime+stale)*1000);
    modes=new Set([...matched.values(),...predicted.values()].map(c=>c.trip[2]));
  }
  function fresh(){
    if(!feed || !clock.live || !currentDay())return false;
    const at=now();
    if(at>=expires){
      expires=Infinity;
      for(const [id,c] of matched){
        if(!Number.isFinite(c.vehicle.time))continue;
        const end=(c.vehicle.time+stale)*1000;
        if(end<=at){matched.delete(id);shown.delete(id);handover.delete(id);}
        else expires=Math.min(expires,end);
      }
      if(Number.isFinite(feed.tripsTime) && predicted.size){
        const end=(feed.tripsTime+stale)*1000;
        if(end<=at)predicted.clear();
        else expires=Math.min(expires,end);
      }
      modes=new Set([...matched.values(),...predicted.values()].map(c=>c.trip[2]));
    }
    const feedTime=Number.isFinite(feed.time)?feed.time*1000:feedAt;
    return at-Math.min(feedAt,feedTime+60_000)<stale*1000 && (matched.size>0 || predicted.size>0);
  }
  // The delay drawn for a trip at clock `time`: eases toward the matched delay at `catchUp` seconds per second, so a
  // new report slows or hurries a vehicle rather than moving it; a change of more than two minutes is taken at once.
  function delay(id,time){
    const target=matched.get(id)?.delay ?? predicted.get(id)?.delay;
    if(target==null){shown.delete(id);handover.delete(id);return null;}
    const step=lastClock==null?Infinity:Math.max(0,time-lastClock)*catchUp;
    let was=shown.get(id);
    if(was==null && onSchedule.has(id)){was=0;handover.add(id);}
    const jump=was==null || Math.abs(target-was)>120 && !handover.has(id);
    const value=jump ? target : was+Math.max(-step,Math.min(step,target-was));
    if(value===target)handover.delete(id);
    shown.set(id,value);
    return value;
  }
  return {
    start(immediate=true){if(!timer && url && fetchImpl){if(immediate)poll();timer=setInterval(poll,interval);}return this;},
    stop(){clearInterval(timer);timer=null;fetchImpl?.stop?.();},
    poll,match,request,
    get active(){return fresh();},
    get error(){return error;},
    get feed(){return feed;},
    get matched(){return matched;},
    // The trips to draw at clock `time` and the time each is drawn at: matched trips at time minus their delay; the
    // scheduled `roster` for modes the feed does not report. Call once per frame.
    roster(roster,time){
      if(!fresh()){
        lastClock=time;onSchedule=new Set(roster.map(trip=>trip[0]));
        shown.clear();handover.clear();
        return null;
      }
      const result=[];
      const drawn=new Set();
      const scheduled=new Set();
      for(const trip of roster){
        const id=trip[0],p=predicted.get(id);
        if(matched.has(id) || p)continue;
        if(!(hideUnreported && modes.has(trip[2]))){result.push({trip,time});scheduled.add(id);}
      }
      for(const [id,c] of matched){
        const d=delay(id,time);
        const trip=index.byId.get(id)??c.trip;
        result.push({trip,time:time-d,live:c});drawn.add(id);
      }
      // Predictions without a vehicle, including a late trip whose scheduled end has passed; not a cancelled one.
      for(const [id,p] of predicted){
        if(drawn.has(id) || p.cancelled)continue;
        const trip=index.byId.get(id) ?? p.trip,d=p.delay==null ? 0 : delay(id,time),at=time-d;
        if(at>=trip[5][0] && at<trip[5].at(-1))result.push({trip,time:at,live:{...p,predicted:true}});
      }
      for(const id of shown.keys())if(!matched.has(id) && !predicted.has(id)){shown.delete(id);handover.delete(id);}
      // While an earlier run still occupies its vehicle, omit the scheduled
      // duplicate at the next departure. Keep independently reported trips.
      const occupied=new Set();
      for(const row of result)if(row.live && row.trip[6]!=null && row.time>=row.trip[5][0] &&
          row.time<row.trip[5].at(-1) && Math.round(time-row.time))occupied.add(row.trip[6]);
      onSchedule=scheduled;
      lastClock=time;
      if(!occupied.size)return result;
      return result.filter(row=>{
        if(row.live || !occupied.has(row.trip[6]))return true;
        scheduled.delete(row.trip[0]);
        return false;
      });
    },
    observedAt(id){
      if(!fresh())return null;
      return matched.get(id)?.vehicle.time ?? (predicted.has(id)?feed.tripsTime:null) ?? null;
    },
    describe(id){
      const c=matched.get(id);
      if(!c){
        const p=predicted.get(id);
        if(!p)return null;
        const minutes=Math.round((p.delay??0)/60);
        return {vehicle:null,delay:p.delay,reported:true,predicted:true,cancelled:p.cancelled,
          text:p.cancelled?'Cancelled by the operator':'Predicted by the operator (no vehicle position) · '+
            (minutes>0?minutes+' min late':minutes<0?-minutes+' min early':'on time')};
      }
      const minutes=Math.round(c.delay/60);
      const how=c.reported?'delay reported by the operator':'delay estimated from the position';
      return {vehicle:c.vehicle.label??c.vehicle.id,delay:c.delay,reported:Boolean(c.reported),
        text:'Live position'+(c.byRoute?' (matched by route)':'')+' · '+(minutes>0?minutes+' min late':minutes<0?-minutes+' min early':'on time')+' · '+how};
    },
    // The delay a trip is drawn at (eased, as in roster), or null without a fresh report: for the follow camera.
    shownDelay(id){return fresh() ? shown.get(id) ?? null : null;},
    // The live delay of a trip for predicted times (the stop board), or null: {delay, reported} while the feed is fresh.
    // A trip update adds {cancelled} and {skipped: stop ids or sequences} and marks a delay without a vehicle {predicted}.
    delayOf(id){
      if(!fresh())return null;
      const c=matched.get(id),p=predicted.get(id);
      if(c)return {delay:c.delay,reported:Boolean(c.reported),...(p?.skipped.length ? {skipped:p.skipped} : {})};
      if(!p)return null;
      return {...(p.delay!=null ? {delay:p.delay} : {}),reported:true,predicted:true,
        ...(p.cancelled ? {cancelled:true} : {}),...(p.skipped.length ? {skipped:p.skipped} : {})};
    },
    get predicted(){return predicted;},
    attribution:()=>feed?.attribution,
    // Where the drawn vehicle stands against the report: metres along the shape (for checks).
    offset(id,state){
      const c=matched.get(id);
      return c && state?.meter!=null ? state.meter-c.meter : null;
    },
    point:(shape,meter)=>pointAlong(shape,meter),
  };
}
