import {collisionIndex,bodyOverlap} from './traffic-collisions.js';
import {hourlyDensity} from './street-density.js';
import {trafficRole,demandScale} from './traffic-demand.js';
import {laneFootprintInterval} from './transit-footprints.js';

// Planar street coordinates in metres, with positive z pointing south.
const roads = {
  motorway:[85,1], trunk:[65,1], primary:[48,.95], secondary:[42,.85],
  tertiary:[38,.65], unclassified:[30,.42], residential:[26,.33], living_street:[12,.14], service:[12,.14]
};
function hash(value) {
  return hashEnd(hashFrom(2166136261,String(value)));
}
// The same hash in two parts, so that the state after a fixed prefix (a lane's key) is computed once and each slot
// adds only its digits: building and hashing `key:slot` for every slot of every lane near the camera was most of the
// estimated flow's cost (REPORT.md section 30). hash(a+b) === hashEnd(hashFrom(hashFrom(2166136261,a),b)).
function hashFrom(n,text) {
  for(const c of text) n=Math.imul(n^c.charCodeAt(0),16777619);
  return n;
}
function hashEnd(n) {
  n=Math.imul(n^(n>>>16),0x45d9f3b);
  return ((n^(n>>>16))>>>0)/4294967296;
}
const seed=2166136261;
// Per path: the hash states of the prefixes of its slot ids (id, pace, arrival and body draws).
function slotHashes(lane) {
  return lane.slotHashes??={id:hashFrom(seed,lane.key+':'),pace:hashFrom(seed,'pace/'+lane.key+':'),
    arrival:hashFrom(seed,'arrival/'+lane.key+':'),body:hashFrom(seed,'body/'+lane.key+':')};
}

export function trafficClock(profile,date) {
  const start=(new Date(date+'T00:00:00Z').getUTCDay()+6)%7;
  const levels=Array.from({length:168},(_,i)=>profile.weekly[(start+Math.floor(i/24))%7][i%24]);
  const ref=profile.speedReference??{};
  const free=ref.freeKmh>0?ref.freeKmh:35;
  const morning=ref.morningKmh>0?ref.morningKmh:free*5/7;
  const evening=ref.eveningKmh>0?ref.eveningKmh:free*5/7;
  const delays=levels.map((level,i)=>{
    const weekday=(start+Math.floor(i/24))%7, hour=i%24;
    const minutes=ref.travelMinutes10KmWeekly?.[weekday]?.[hour];
    if(minutes>0)return Math.max(.12*level,Math.min(.8,1-600/minutes/free));
    const peak=(center,width)=>Math.max(0,1-Math.abs(hour-center)/width);
    const commute=weekday<5?Math.max((1-morning/free)*peak(8,3),
      (1-evening/free)*peak(17,4)):0;
    return Math.max(.22*level,commute);
  });
  const integral=[0];
  for(let i=0;i<168;i++) integral.push(integral[i]+(delays[i]+delays[(i+1)%168])*1800);
  const clock=seconds=>{
    const weeks=Math.floor(seconds/604800), local=seconds-weeks*604800;
    const h=Math.floor(local/3600), t=local%3600;
    const level=levels[h]+(levels[(h+1)%168]-levels[h])*t/3600;
    const delay=delays[h]+(delays[(h+1)%168]-delays[h])*t/3600;
    return {level,delay,area:weeks*integral[168]+integral[h]+t*(delays[h]+delay)/2,seconds};
  };
  // The same level without an object: lane demand, signals and queues ask for it millions of times while transit
  // trips are planned (REPORT.md section 13).
  clock.level=seconds=>{
    const weeks=Math.floor(seconds/604800), local=seconds-weeks*604800;
    const h=Math.floor(local/3600), t=local%3600;
    return levels[h]+(levels[(h+1)%168]-levels[h])*t/3600;
  };
  return clock;
}

// Captures and initial placement need a synchronous answer. During flight
// let the viewer interleave small batches with input and GPU work.
export function trafficLanes(...args) {
  const job=buildTrafficLanes(...args);
  let result;
  do {result=job.next();} while(!result.done);
  return result.value;
}
export function* buildTrafficLanes(features,project,settings,bindDensity,joins) {
  let batch=0;
  const sections=[], seen=new Set(), starts=new Map(), startsAt=new Map(), endsAt=new Map(), signals=new Map();
  const cell=(x,z)=>Math.floor(x/25)+','+Math.floor(z/25);
  for(const f of features){
    if(f.properties.kind!=='signal' || f.geometry.type!=='Point')continue;
    const pos=project(f.geometry.coordinates), key=cell(...pos);
    const bucket=signals.get(key)??[];bucket.push(pos);signals.set(key,bucket);
  }
  function signalAt([x,z]){
    for(const dx of [-25,0,25])for(const dz of [-25,0,25]){
      if(signals.get(cell(x+dx,z+dz))?.some(([sx,sz])=>Math.hypot(sx-x,sz-z)<22))return true;
    }
    return false;
  }
  for(const f of features) {
    if(++batch%64===0)yield;
    const p=f.properties, kind=p.highway?.replace(/_link$/,'');
    if(!roads[kind] || !['road','bridge'].includes(p.kind) || f.geometry.type!=='LineString' || p.tunnel || p.indoor || seen.has(f.id)) continue;
    seen.add(f.id);
    const role=trafficRole(p);
    const demand=demandScale(role,kind,settings);
    if(!demand)continue;
    // Only simulate links with the car access masks exported by the harness.
    const dirs=p.motorDirections;
    if(!dirs?.some(Boolean)) continue;
    const raw=f.geometry.coordinates, points=raw.map(xy=>project(xy));
    const count=Math.max(1,p.lanes || (dirs.every(Boolean)?2:1));
    for(let i=0;i<count;i++) {
      if(p.transitLanes?.includes(i)) continue;
      const both=dirs.every(Boolean);
      // A one-lane two-way road takes both directions with a narrow passing offset.
      const directions=both && count===1 ? [0,1] : [both ? Number(i<count/2) : Number(!dirs[0])];
      for(const reverse of directions) {
        const path=reverse?[...points].reverse():points;
        const key=f.id+'/'+i+'/'+reverse;
        const offset=both && count===1 ? .85 : ((i+.5)/count-.5)*Math.max(3, (p.width||count*3.1)
          -1.45*Object.values(p.cycleway??{}).filter(v=>v==='lane').length)*(reverse?-1:1);
        const speed=parseFloat(p[reverse?'maxspeed:backward':'maxspeed:forward']??p.maxspeed);
        const edge={key,kind,speed:Math.min(roads[kind][0],speed>0?speed:Infinity)/3.6,
          load:roads[kind][1],demand,parts:[],start:path[0],end:path.at(-1)};
        for(let j=1;j<path.length;j++){
          const [x,z]=path[j-1], dx=path[j][0]-x,dz=path[j][1]-z,len=Math.hypot(dx,dz);
          if(len>.1)edge.parts.push({x,z,dx:dx/len,dz:dz/len,len,offset,way:f.id,deck:p.deck_outline_id??f.id});
        }
        if(!edge.parts.length)continue;
        const joint=xy=>[kind,role,p.layer||0,i,count,...xy].join('/'), point=xy=>[kind,role,p.layer||0,...xy].join('/');
        edge.from=joint(raw[reverse?raw.length-1:0]);edge.to=joint(raw[reverse?0:raw.length-1]);
        edge.toPoint=point(raw[reverse?0:raw.length-1]);
        const list=starts.get(edge.from)??[];list.push(edge);starts.set(edge.from,list);
        const at=point(raw[reverse?raw.length-1:0]),here=startsAt.get(at)??[];here.push(edge);startsAt.set(at,here);
        const there=endsAt.get(edge.toPoint)??[];there.push(edge);endsAt.set(edge.toPoint,there);
        sections.push(edge);
      }
    }
  }
  // A street continues through a mapped signal when it has one straight continuation: the car crosses the junction on
  // the same path (one identity, no end in the box and start beyond it). The signal is kept as a point along the path
  // where the approach is compressed (signalShift below); a branch, merge or speed change still ends the path.
  // Where the lane count changes between two sections of one street (a lane added before a junction, one dropped
  // after it), lane i of one is not lane i of the other: the lanes of one direction continue in order from the kerb
  // (outermost first), so the street's cars do not all end at the join and others start there. A lane left over on
  // the wider side starts there; a lane dropped from the wider side merges into its neighbour (merges below).
  const merges=new Map(), nextJoins=joins && new Map();
  const kerbFirst=(x,y)=>Math.abs(y.parts[0].offset)-Math.abs(x.parts[0].offset);
  function next(edge){
    const a=edge.parts.at(-1);
    const onward=s=>{const b=s.parts[0];return a.dx*b.dx+a.dz*b.dz>.5 && s.speed===edge.speed;};
    const options=(starts.get(edge.to)??[]).filter(onward);
    if(options.length)return options.length===1 ? options[0] : null;
    const out=(startsAt.get(edge.toPoint)??[]).filter(onward).sort(kerbFirst);
    if(!out.length)return null;
    const into=(endsAt.get(edge.toPoint)??[]).filter(e=>{const b=e.parts.at(-1);return a.dx*b.dx+a.dz*b.dz>.5 && e.speed===edge.speed;})
      .sort((x,y)=>Math.abs(y.parts.at(-1).offset)-Math.abs(x.parts.at(-1).offset));
    // A neighbouring tile may add a wider approach. Keep the existing
    // kerb assignments where both ends still exist, then let new lanes
    // take the remaining exits. Captures start with no streaming history.
    const prior=joins?.get(edge.key);
    let lane=prior ? out.findIndex(exit=>exit.key===prior) : -1;
    if(lane<0){
      lane=into.indexOf(edge);
      if(joins?.size && into.length>1){
        const reserved=new Set();
        let rank=0;
        for(let i=0;i<into.length;i++){
          const key=joins.get(into[i].key);
          if(key && out.some(exit=>exit.key===key))reserved.add(key);
          else if(i<lane)rank++;
        }
        lane=0;
        for(;lane<out.length;lane++){
          if(reserved.has(out[lane].key))continue;
          if(rank===0)break;
          rank--;
        }
      }
    }
    if(lane<out.length)nextJoins?.set(edge.key,out[lane].key);
    if(lane>=out.length)merges.set(edge,out.at(-1));
    return out[lane]??null;
  }
  const successors=new Map(), predecessors=new Map();
  for(const s of sections){if(++batch%128===0)yield;const n=next(s);if(n){successors.set(s,n);predecessors.set(n,(predecessors.get(n)??0)+1);}}
  const processed=new Set(), paths=[], owner=new Map(), tails=[];
  for(const s of [...sections.filter(s=>!predecessors.has(s)),...sections]){
    if(++batch%64===0)yield;
    if(processed.has(s))continue;
    let edge=s,tail=s,length=0,x0=Infinity,z0=Infinity,x1=-Infinity,z1=-Infinity;
    const parts=[],stopLines=[];
    while(edge && !processed.has(edge)){
      processed.add(edge);tail=edge;owner.set(edge,paths.length);
      for(const segment of edge.parts){
        segment.start=length;length+=segment.len;parts.push(segment);
        const x=segment.x+segment.dx*segment.len,z=segment.z+segment.dz*segment.len;
        x0=Math.min(x0,segment.x,x);x1=Math.max(x1,segment.x,x);z0=Math.min(z0,segment.z,z);z1=Math.max(z1,segment.z,z);
      }
      // Stop lines along the path, in metres from its start (the end of a section at a mapped signal).
      if(length>=signalApproach+15 && signalAt(edge.end))stopLines.push(length);
      edge=successors.get(edge);if(predecessors.get(edge)>1)break;
    }
    tails.push(tail);
    paths.push({parts,maxOffset:Math.max(...parts.map(p=>Math.abs(p.offset))),length,signal:signalAt(tail.end),stopLines,merge:null,hosts:false,speed:s.speed,load:s.load,demand:s.demand,key:s.key,phase:hash(s.key)*23,x0,z0,x1,z1});
  }
  // A dropped lane's path ends at the join; its cars go on in the neighbour lane's path from where that section
  // starts (`at`, metres along the host path), in that path's queue (mergeCar).
  for(let i=0;i<paths.length;i++){
    const target=merges.get(tails[i]), host=target && paths[owner.get(target)];
    if(!host || host===paths[i])continue;
    // A lane dropped at a junction is mostly a turn pocket, and its cars join a lane that already carries a lane's
    // flow where it is slowest (the approach to the junction): it carries a share of a lane's demand.
    paths[i].merge={host:host.key,at:target.parts[0].start};paths[i].demand*=droppedShare;host.hosts=true;
  }
  if(bindDensity)for(const path of paths){
    if(++batch%64===0)yield;
    path.density=bindDensity(path.parts,path.speed);
  }
  if(joins){
    joins.clear();
    for(const [from,to] of nextJoins)joins.set(from,to);
  }
  return paths;
}

// The share of a full lane's demand on a lane that is dropped at a join and merges into its neighbour.
const droppedShare=.35;

// Estimated compression on the approach to a coarse mapped signal: over the last signalApproach metres before a stop
// line a car is held back by up to pressure*signalApproach, and over twice that distance past it catches up (at most
// 1 + pressure/2 of its speed, not a surge out of the box). The shift is continuous and the order of cars is kept;
// of two close stop lines the larger hold-back applies, so cars between them slow but never stand.
const signalApproach=65, signalCatchUp=2*signalApproach;
export function signalShift(stopLines,m,pressure){
  let shift=0,factor=1;
  for(const s of stopLines){
    if(m<=s-signalApproach || m>=s+signalCatchUp)continue;
    const before=m<=s, here=before ? pressure*(m-(s-signalApproach)) : pressure*signalApproach*(1-(m-s)/signalCatchUp);
    if(here>shift){shift=here;factor=before ? 1-pressure : 1+pressure*signalApproach/signalCatchUp;}
  }
  return {shift,factor};
}

const offsetBlend=6;
const scratch={x:0,z:0,dx:0,dz:0,deck:null};
function pathPose(lane,m,out=null) {
  let lo=0,hi=lane.parts.length;
  while(lo+1<hi){
    const mid=(lo+hi)>>1;
    if(lane.parts[mid].start<=m)lo=mid;else hi=mid;
  }
  const p=lane.parts[lo],d=m-p.start;
  // The centreline is continuous at a bend but its offset normals are
  // not. Average the offset over a fixed window along the street, including
  // short parts. Extend the first and last normals beyond the path ends.
  let ox=-p.dz*p.offset,oz=p.dx*p.offset;
  if((lo && d<offsetBlend) || (lo+1<lane.parts.length && p.len-d<offsetBlend)){
    let i=lo,from=m-offsetBlend;
    const end=m+offsetBlend;
    while(i>0 && lane.parts[i].start>from)i--;
    ox=oz=0;
    while(from<end){
      const part=lane.parts[i++];
      const to=Math.min(end,lane.parts[i]?.start??end);
      const weight=(to-from)*part.offset/(2*offsetBlend);
      ox-=part.dz*weight;oz+=part.dx*weight;
      from=to;
    }
  }
  const x=p.x+p.dx*d+ox,z=p.z+p.dz*d+oz;
  if(!out)return {x,z,dx:p.dx,dz:p.dz,deck:p.deck};
  out.x=x;out.z=z;out.dx=p.dx;out.dz=p.dz;out.deck=p.deck;
  return out;
}

const noBlockers=[];
function occupiedPath(lane,bodies,elevation) {
  let ranges;
  const endClearance=8; // Cover large vehicle noses/tails past a street-segment endpoint.
  for(const bus of bodies){
    const margin=bus.length/2+bus.width+endClearance+lane.maxOffset;
    if(bus.x+margin<lane.x0 || bus.x-margin>lane.x1 || bus.z+margin<lane.z0 || bus.z-margin>lane.z1)continue;
    for(const part of lane.parts){
      const extended={x:part.x-part.dx*endClearance,z:part.z-part.dz*endClearance,
        dx:part.dx,dz:part.dz,len:part.len+2*endClearance};
      const interval=laneFootprintInterval(extended,part.offset,1.45,bus);
      if(!interval)continue;
      if(elevation && bus.y!=null){
        const pose=pathPose(lane,part.start-endClearance+(interval[0]+interval[1])/2);
        if(Math.abs(elevation(pose)-bus.y)>2.8)continue;
      }
      (ranges??=[]).push({id:bus.id,lo:part.start-endClearance+interval[0],hi:part.start-endClearance+interval[1],speed:bus.speed,
        ahead:bus.ahead??0,along:part.dx*bus.dx+part.dz*bus.dz});
    }
  }
  return ranges?.sort((a,b)=>b.lo-a.lo)??noBlockers;
}

// The stop clearance alone made pairs travel bumper to bumper. Add up
// to eight metres at cruising speed. A stopped queue still fits as before.
function movingGap(speed) {
  return 1.6 + Math.min(8, Math.max(0, speed) * .8);
}

// The aggregate layer uses individually timed arrivals and desired speeds. Keep a
// previously blocked car in its ordered lane queue until it can physically leave.
// skip(path): a path to leave out entirely (its whole length is inside the lane network, which draws those roads);
// include(x, z, id, dx, dz): whether a car at that point is wanted in the result (its queue is computed either way).
// outputRadius can restrict the returned cars while the full radius keeps the approach queues alive.
// With an unlimited result, unsorted lets the caller sort only the cars it will draw.
export function localTraffic(paths,time,x,z,radius,limit,options={}) {
  const {profile,history,bodies=[],elevation,skip,include,outputRadius=radius,unsorted=false}=options;
  const day=Math.floor(time.seconds/86400), local=time.seconds-day*86400;
  const hour=Math.floor(local/3600), elapsed=local-hour*3600;
  const dt=time.seconds-(history?.time??-Infinity);
  const previous=dt>=0 && dt<=90 ? history?.lanes : null;
  // Cars that merged from a dropped lane, by host path key, nearest the path end first (see `merge` below).
  const guestsBefore=previous ? history.guests : null, guests=new Map();
  // Cars a path owes for those merged into it: it seeds that many fewer at its start, so a merge moves cars from one
  // lane to the other and the flow keeps its count. A merged car owes the share of the path it still drives (one
  // seeded at the start drives all of it).
  const credits=history ? (previous ? history.credits??=new Map() : history.credits=new Map()) : null;
  const radiusSquared=Math.min(radius,Math.max(0,outputRadius))**2;
  const current=new Map(),result=[],view={x,z,radiusSquared,include,result};
  const merging={previous,guestsBefore,guests,credits,skip,view};
  for(const lane of paths){
    if(x+radius<lane.x0 || x-radius>lane.x1 || z+radius<lane.z0 || z-radius>lane.z1)continue;
    if(skip?.(lane))continue;
    const prior=previous?.get(lane.key);
    // A redraw can change which buses and streets are in range without advancing
    // the clock. Reproject the existing queue, including lane changes, without
    // releasing it or admitting new arrivals. New streets still seed normally.
    if(dt===0 && prior){
      current.set(lane.key,prior);
      previous.delete(lane.key); // keep this queue out of the recycle pool
      for(const c of prior.values())if(!c.gone && c.m<=lane.length)
        emit(lane,c.id,c.m,c.speed,c.body?.length??4.6,c.braking,null,view);
      const waiting=guestsBefore?.get(lane.key);
      if(waiting){
        guests.set(lane.key,waiting);
        for(const c of waiting)if(c.m<=lane.length)emit(lane,c.id,c.m,c.speed,c.length,c.braking,c,view);
      }
      continue;
    }
    const pressure=Math.min(.48,lane.load*time.delay);
    let speedLimit,travelled;
    if(lane.density?.speeds){
      const {speeds,metres}=lane.density;
      const start=speeds[hour];
      speedLimit=start+(speeds[(hour+1)%24]-start)*elapsed/3600;
      travelled=day*metres[24]+metres[hour]+elapsed*(start+speedLimit)/2+lane.phase;
    }else{
      speedLimit=lane.speed*(1-lane.load*time.delay);
      travelled=lane.speed*(time.seconds-lane.load*time.area)+lane.phase;
    }
    const spacing=lane.density?.spacing??23,minimumFactor=.67,jitter=.44;
    // The earliest departure of slot s is spacing * (s - jitter/2).
    const newest=Math.floor(travelled/spacing+jitter/2);
    let oldest=Math.floor((travelled-lane.length/minimumFactor-25)/spacing);
    // A known lane admits new slots only when free <= speedLimit * factor * dt + 1.
    // Allow the slowest pace and latest departure. The entire previous queue,
    // including cars still held at a signal, is merged in separately below.
    if(prior)oldest=Math.max(oldest,Math.floor((travelled-speedLimit*dt-1/minimumFactor)/spacing-jitter/2));
    const crowd=lane.density
      ? Math.min(1,hourlyDensity(lane.density.hourly,time.seconds)*spacing/1000)*(lane.merge?droppedShare:1)
      : Math.min(1,(lane.demand??1)*lane.load*(.035+.75*time.level)/(1-lane.load*time.delay));
    // Test transit footprints only once a car or a merging guest needs this lane.
    let blockers=bodies.length===0?noBlockers:null;
    const queue=history?.pool?.pop()??new Map();
    const h=slotHashes(lane);
    const arrived=lane.hosts ? guestsBefore?.get(lane.key) : null;
    let g=0, staying=null;
    let leaderM=NaN,leaderLength=0,leaderSpeed=0;  // the car ahead in this lane (none while NaN)
    // Merged cars move between the path's own (in moveGuest, which reads and sets the car ahead in `leader`). No
    // closure here: one capturing the car ahead put it in a heap context for every lane, 15 % of the call.
    // Slots in ascending order: the previous queue's (kept while a car is held back) and oldest..newest, each once.
    // The previous queue was filled in ascending order, so its keys need no sort.
    const priorSlots=prior?.size?[...prior.keys()]:null;
    let p=0,next=oldest;
    for(;;){
      const fromPrior=priorSlots && p<priorSlots.length?priorSlots[p]:Infinity, fromRange=next<=newest?next:Infinity;
      if(fromPrior===Infinity && fromRange===Infinity)break;
      const slot=Math.min(fromPrior,fromRange);
      if(fromPrior===slot)p++;
      if(fromRange===slot)next++;
      const last=prior?.get(slot);
      // A slot given up for a merged car (credits), or whose car merged into another path, stays in the queue, empty,
      // until it is past seeding.
      if(last?.gone){if(travelled<last.until)queue.set(slot,last);continue;}
      // The slot and its model stay fixed for the life of a car. Avoid rebuilding
      // the same string (and its hash for the selection maps) every road tick.
      const digits=last?.body ? null : String(slot);
      if(!last && hashEnd(hashFrom(h.id,digits))>crowd)continue;
      const body=last?.body??(profile?.models?.length?trafficBodyFromDraw(profile,hashEnd(hashFrom(h.body,digits))):null);
      const length=body?.length??4.6;
      // Pace and arrival are fixed by the slot id. Spacing can change as roads stream in.
      const factor=last?.factor??minimumFactor+.59*hashEnd(hashFrom(h.pace,digits));
      const arrival=last?.arrival??slot+jitter*(hashEnd(hashFrom(h.arrival,digits))-.5);
      const departure=spacing*arrival;
      const free=(travelled-departure)*factor;
      // Only a lane with a previous in-scope queue constrains seeding. A newly
      // streamed lane has no history yet, so it must populate normally.
      if(free<0 || prior && !last && free>speedLimit*factor*dt+1)continue;
      if(prior && !last && credits?.get(lane.key)>=1){
        credits.set(lane.key,credits.get(lane.key)-1);
        queue.set(slot,{gone:true,m:-Infinity,speed:0,body:null,until:departure+30/factor});
        continue;
      }
      blockers??=occupiedPath(lane,bodies,elevation);
      // Merged cars ahead of this one (by last position) take their place in the queue first.
      if(arrived && g<arrived.length && arrived[g].m>=(last?.m??free)){
        leader.m=leaderM;leader.length=leaderLength;leader.speed=leaderSpeed;
        for(;g<arrived.length && arrived[g].m>=(last?.m??free);g++)
          if(moveGuest(lane,arrived[g],speedLimit,pressure,dt,blockers,paths,merging))(staying??=[]).push(arrived[g]);
        leaderM=leader.m;leaderLength=leader.length;leaderSpeed=leader.speed;
      }
      let m=free,speed=speedLimit*factor;
      if(lane.stopLines?.length){
        const {shift,factor}=signalShift(lane.stopLines,m,pressure);
        m-=shift;speed*=factor;
      }
      if(last && dt>0){
        const step=Math.min(speed*dt,last.speed*dt+.85*dt*dt);
        if(last.m+step<m){m=last.m+step;speed=Math.min(speed,last.speed+1.7*dt);}
      }
      if(leaderM===leaderM){
        const ceiling=leaderM-(leaderLength+length)/2-movingGap(leaderSpeed);
        if(ceiling<m){m=ceiling;speed=Math.min(speed,leaderSpeed);}
      }
      if(blockers.length){constrainByBodies(m,speed,length,last?.m,blockers);m=constrained.m;speed=constrained.speed;}
      if(last && dt>=0){
        if(dt>0 && m<=last.m)speed=0;
        m=Math.max(last.m,m);
      }
      if(m<0)continue;
      // A dropped lane: its first car may merge into the neighbour lane (mergeCar).
      if(lane.merge && last && history && leaderM!==leaderM && m>lane.length-mergeLead &&
        mergeCar(lane,paths,m,speed,length,factor,last.id,merging)){
        // Its slot stays in the queue, empty, until it is past seeding: on a dropped lane shorter than mergeLead a car
        // merges at the lane's start, and the slot was seeded again under the same id.
        queue.set(slot,{gone:true,m:-Infinity,speed:0,body:null,until:departure+30/factor});
        leaderM=m;leaderLength=length;leaderSpeed=speed;continue;
      }
      leaderM=m;leaderLength=length;leaderSpeed=speed;
      if(m>lane.length)continue;
      const braking=speed<.25 || Boolean(last && dt>0 && speed<last.speed-.8*dt);
      // The previous frame's entry is reused: its map is dropped after this call.
      const entry=last??{body,factor,arrival,id:lane.key+':'+digits};entry.m=m;entry.speed=speed;entry.braking=braking;
      queue.set(slot,entry);
      const pose=pathPose(lane,m,scratch),dist=(pose.x-x)**2+(pose.z-z)**2;
      if(dist>radiusSquared)continue;
      const id=entry.id;
      if(!include || include(pose.x,pose.z,id,pose.dx,pose.dz))
        result.push({id,x:pose.x,z:pose.z,dx:pose.dx,dz:pose.dz,deck:pose.deck,m,lane:lane.key,dist,speed,length,braking});
    }
    if(arrived && g<arrived.length){
      blockers??=occupiedPath(lane,bodies,elevation);
      leader.m=leaderM;leader.length=leaderLength;leader.speed=leaderSpeed;
      for(;g<arrived.length;g++)if(moveGuest(lane,arrived[g],speedLimit,pressure,dt,blockers,paths,merging))(staying??=[]).push(arrived[g]);
    }
    if(staying){const into=guests.get(lane.key);guests.set(lane.key,into?staying.concat(into):staying);}
    // Keep an explicit empty queue for every in-scope lane; otherwise a later
    // demand increase treats it as newly streamed and seeds cars mid-route.
    current.set(lane.key,queue);
  }
  if(history){
    // The previous frame's queue maps are emptied and kept for the next frame (their entries live on in `current`).
    const old=history.lanes;
    history.pool??=[];
    if(old)for(const queue of old.values()){
      queue.clear();
      if(history.pool.length<4096)history.pool.push(queue);
    }
    for(const list of guests.values())list.sort((a,b)=>b.m-a.m);
    history.time=time.seconds;history.lanes=current;history.guests=guests;
  }
  if(unsorted && limit===Infinity)return result;
  result.sort((a,b)=>a.dist-b.dist);
  return limit>=result.length ? result : result.slice(0,limit);
}

// A dropped lane's cars change lanes over its last mergeLead metres, at the latest mergeWait metres before the end of
// the lane (the junction), and once merged close the lateral step over mergeBlend metres.
const mergeLead=45, mergeWait=8, mergeBlend=30;
// The car ahead of a merged car, and the result of constrainByBodies (module state: no object per car).
const leader={m:NaN,length:0,speed:0}, constrained={m:0,speed:0};
// Bodies on the path (a bus): a car never runs into one.
function constrainByBodies(m,speed,length,lastM,blockers){
  for(const stop of blockers){
    // A forecast across this lane reserves the conflict before a vehicle
    // enters. A parallel bus behind the car may never drag it backwards.
    if(stop.ahead && stop.along>.6)continue;
    if(stop.ahead && (lastM??m)+length/2>stop.lo)continue;
    // A vehicle already clear of this body can continue on its own route.
    if((lastM??m)-length/2>stop.hi+.1)continue;
    // A crossing or forecast reserves space, but it does not tow a
    // stopped queue along this lane at the other vehicle's speed.
    const forward=!stop.ahead && stop.along>.9 ? Math.max(0,(stop.speed??0)*stop.along) : 0;
    const line=stop.lo-length/2-movingGap(forward);
    if(m>line){m=line;speed=Math.min(speed,forward);}
  }
  constrained.m=m;constrained.speed=speed;
}
// A merged car is not on a slot of its host path: it moves on from its last position at its own pace, behind the
// car ahead in the queue. On a path that is itself a dropped lane it merges on at its end. Whether it is still on the
// path.
function moveGuest(lane,c,speedLimit,pressure,dt,blockers,paths,merging){
  let speed=speedLimit*c.factor;
  if(lane.stopLines?.length)speed*=signalShift(lane.stopLines,c.m,pressure).factor;
  let m=c.m+Math.min(speed*dt,c.speed*dt+.85*dt*dt);speed=Math.min(speed,c.speed+1.7*dt);
  if(leader.m===leader.m){
    const ceiling=leader.m-(leader.length+c.length)/2-movingGap(leader.speed);
    if(ceiling<m){m=ceiling;speed=Math.min(speed,leader.speed);}
  }
  if(blockers.length){constrainByBodies(m,speed,c.length,c.m,blockers);m=constrained.m;speed=constrained.speed;}
  if(dt>0 && m<=c.m)speed=0;
  m=Math.max(c.m,m);
  leader.m=m;leader.length=c.length;leader.speed=speed;
  if(lane.merge && m>lane.length-Math.min(mergeWait,lane.merge.at)){
    const host=pathIndex(paths).get(lane.merge.host), at=lane.merge.at+m-lane.length;
    if(host && at>=0 && !merging.skip?.(host)){
      const own=guestPose(lane,m,c);
      c.m=c.m0=at;c.speed=speed;
      handOver(host,c,own,merging);
      return false;
    }
  }
  if(m>lane.length)return false;
  const braking=speed<.25 || speed<c.speed-.8*dt;
  c.m=m;c.speed=speed;c.braking=braking;
  emit(lane,c.id,m,speed,c.length,braking,c,merging.view);
  return true;
}
// Where a merged car is drawn: on its path, with the rest of the lateral step from the lane it left and the heading
// of the lane change.
function guestPose(lane,m,guest){
  const pose=pathPose(lane,m,scratch);
  if(guest && m<guest.m0+mergeBlend && guest.lateral){
    const lateral=guest.lateral*(1-(m-guest.m0)/mergeBlend), turn=guest.lateral/mergeBlend;
    pose.x-=pose.dz*lateral;pose.z+=pose.dx*lateral;
    const nx=pose.dx+pose.dz*turn,nz=pose.dz-pose.dx*turn,n=Math.hypot(nx,nz);
    pose.dx=nx/n;pose.dz=nz/n;
  }
  return pose;
}
function emit(lane,id,m,speed,length,braking,guest,view){
  const pose=guestPose(lane,m,guest);
  const dist=(pose.x-view.x)**2+(pose.z-view.z)**2;
  if(dist<=view.radiusSquared && (!view.include || view.include(pose.x,pose.z,id,pose.dx,pose.dz)))
    view.result.push({id,x:pose.x,z:pose.z,dx:pose.dx,dz:pose.dz,deck:pose.deck,m,lane:lane.key,dist,speed,length,braking});
}
// Over its last mergeLead metres the first car of a dropped lane changes into the neighbour lane's path where there is
// room for it (by that path's previous frame and the cars merged into it), and mergeWait metres before the junction
// in any case. It then keeps its place in that path's queue: a car of the path alongside or just behind it waits until
// it has pulled ahead, and it waits for one just ahead of it, still beside the lane (the lateral step closes as it
// moves on). It never stands in its own lane for a gap: a dense queue at the junction does not leave one, and at a
// peak that queued the dropped lanes without end. Whether the car merged (its own lane then drops it).
function mergeCar(lane,paths,m,speed,length,factor,id,{previous,guestsBefore,guests,credits,skip,view}){
  const host=pathIndex(paths).get(lane.merge.host), at=lane.merge.at+m-lane.length;
  if(!host || at<0 || skip?.(host))return false;
  if(m<=lane.length-Math.min(mergeWait,lane.merge.at) && !roomAt(previous?.get(host.key),guestsBefore?.get(host.key),guests.get(host.key),at,length))return false;
  handOver(host,{id,length,factor,m:at,m0:at,speed,lateral:0},pathPose(lane,m),
    {guests,credits,view});
  return true;
}
// A car enters a host path at c.m from where it was drawn (own): it keeps the lateral step between the two.
function handOver(host,c,own,{guests,credits,view}){
  const x=own.x,z=own.z, there=pathPose(host,c.m,scratch);
  c.braking=false;
  c.lateral=(x-there.x)*-there.dz+(z-there.z)*there.dx;
  const into=guests.get(host.key)??[];into.push(c);guests.set(host.key,into);
  credits.set(host.key,Math.min(32,(credits.get(host.key)??0)+Math.max(0,1-c.m/host.length)));
  emit(host,c.id,c.m,c.speed,c.length,false,c,view);
}
const pathIndexes=new WeakMap();
function pathIndex(paths){
  let index=pathIndexes.get(paths);
  if(!index){index=new Map(paths.map(p=>[p.key,p]));pathIndexes.set(paths,index);}
  return index;
}
// Room for a car of this length entering a path at `at`: a bumper gap to every car of the path's previous frame and
// to the cars merged into it. From the next frame the cars behind keep their gap to it in the queue.
function roomAt(queue,before,now,at,length){
  const clear=(m,other)=>{const gap=(other+length)/2+1.6;return m>=at+gap || m<=at-gap;};
  if(queue)for(const e of queue.values())if(!clear(e.m,e.body?.length??4.6))return false;
  for(const list of [before,now])if(list)for(const c of list)if(!clear(c.m,c.length))return false;
  return true;
}

// The sum of a profile's mix, computed once per profile (trafficBody runs for every car of the estimated flow and
// every car the lane simulation spawns).
const mixTotals=new WeakMap();
function trafficBodyFromDraw(profile,draw) {
  let total=mixTotals.get(profile.mix);
  if(total===undefined){total=Object.values(profile.mix).reduce((a,b)=>a+b,0);mixTotals.set(profile.mix,total);}
  let ticket=draw*total;
  for(const m of profile.models)if((ticket-=profile.mix[m.id])<0)return m;
  return profile.models.at(-1);
}
export function trafficBody(profile,id) {
  return trafficBodyFromDraw(profile,hash('body/'+id));
}

// Independent estimated paths can cross, or overlap the edge of the lane
// simulation. Reserve the actual footprints in the local view, including the
// last accepted positions of moving cars until their next step is clear.
// Write the stop back to the queue so normal acceleration resumes from it.
export function resolveFlowCrossings(paths,cars,obstacles,profile,elevation,history,time,bodyFor=id=>trafficBody(profile,id)){
  const lanes=pathIndex(paths), grid=collisionIndex(), flow=[];
  const dt=time-(history?.crossingTime??-Infinity);
  const previous=dt>=0 && dt<=1 ? history.crossings : null;
  const accepted=history && new Map();
  for(const body of obstacles)grid.add(body);
  for(const car of cars){
    if(!lanes.has(car.lane)){
      grid.add(car);
      // A lane car approaching the simulation boundary will still travel
      // before it hands over. Do not seed an estimated car into its exit.
      const lead=Math.min(18,car.speed*2);
      if(lead>0)grid.add({id:car.id,x:car.x+car.dx*lead/2,z:car.z+car.dz*lead/2,
        y:car.y,dx:car.dx,dz:car.dz,width:car.width,length:car.length+lead,ahead:2});
      continue;
    }
    const spec=bodyFor(car.id);
    car.width=spec.width;
    car.length=spec.length;
    flow.push(car);
  }
  // The worker can supply several seconds of missing movement at once
  // during startup. A newly arrived real body may occupy an estimated
  // slot before the queue has ever seen it. Only invalidate such slots.
  if(previous)for(const car of flow){
    const old=previous.get(car.id);
    if(!old || old.lane!==car.lane)continue;
    for(let i=0,n=grid.query(old);i<n;i++){
      const other=grid.hits[i];
      if(other.ahead || Math.abs(old.y-other.y)>2.8 || bodyOverlap(old,other,0)<=0)continue;
      previous.delete(car.id);
      break;
    }
    if(previous.has(car.id))grid.add(old);
  }
  function blocked(body,seed,actualOnly=false){
    for(let i=0,n=grid.query(body);i<n;i++){
      const other=grid.hits[i];
      if(Math.abs(body.y-other.y)>2.8)continue;
      if(other.ahead && (actualOnly || !seed && body.dx*other.dx+body.dz*other.dz>.6))continue;
      if(bodyOverlap(body,other)>0)return true;
    }
    return false;
  }
  // A stopped car at the start of a short continuation owns its space
  // before an approaching car reaches the shared end. Metres along two
  // different paths are not comparable at their join.
  const ends=collisionIndex(), priority=new Set();
  for(const car of flow){
    const lane=lanes.get(car.lane);
    if(lane.length-car.m<10)ends.add(car);
  }
  for(const car of flow){
    if(car.m>=10)continue;
    const lane=lanes.get(car.lane), start=pathPose(lane,0);
    for(let i=0,n=ends.query(car,12);i<n;i++){
      const other=ends.hits[i], approach=lanes.get(other.lane);
      if(other.lane===car.lane || car.dx*other.dx+car.dz*other.dz<.7)continue;
      const end=pathPose(approach,approach.length);
      if(Math.hypot(start.x-end.x,start.z-end.z)<=5){
        priority.add(car.lane);break;
      }
    }
  }
  // Prioritise whole paths to keep leaders ahead of their followers.
  flow.sort((a,b)=>Number(priority.has(b.lane))-Number(priority.has(a.lane)) || b.m-a.m || (a.id<b.id?-1:1));
  for(const car of flow){
    const old=previous?.get(car.id), lane=lanes.get(car.lane);
    const seed=old?.lane!==car.lane;
    if(blocked(car,seed) || !seed && old.m>car.m){
      const guest=history?.guests.get(car.lane)?.find(g=>g.id===car.id);
      const entry=guest??history?.lanes.get(car.lane)?.get(Number(car.id.slice(car.id.lastIndexOf(':')+1)));
      const original=car.m;
      const place=m=>{
        car.m=m;
        Object.assign(car,guestPose(lane,m,guest));
        car.y=elevation(car);
      };
      // A new queue may start inside an occupied junction. If there is
      // no approach on this path, use its first unoccupied downstream slot.
      const floor=seed ? Math.max(guest?.m0??0,original-40) : old.m;
      let clear=false;
      while(car.m>floor){
        place(Math.max(floor,car.m-.5));
        if(!blocked(car,seed)){clear=true;break;}
      }
      // A stateless seed may have advanced this car beyond its nominal slot.
      // Keep that accepted position until the nominal trajectory catches up.
      if(!seed && old.m>original && old.m<=lane.length)place(old.m);
      if(!clear && seed){
        for(let m=original+.5;m<=Math.min(original+40,lane.length);m+=.5){
          place(m);
          if(!blocked(car,true)){clear=true;break;}
        }
        // Forecast reservations can cover a short approach completely.
        // Never prefer a predicted gap to clearance of an actual body.
        if(!clear){
          place(original);
          if(blocked(car,false,true)){
            for(let d=.5;d<=40 && !clear;d+=.5){
              for(const m of [Math.max(floor,original-d),Math.min(lane.length,original+d)]){
                place(m);
                if(!blocked(car,false,true)){clear=true;break;}
              }
            }
            // A late bus can displace an entire packed queue. Its tail
            // can be more than 40 m from the displaced seed. Exhaust the
            // available approach before accepting an occupied slot.
            if(!clear){
              const start=guest?.m0??0;
              for(let m=floor;m>start;){
                m=Math.max(start,m-.5);
                place(m);
                if(!blocked(car,false,true)){clear=true;break;}
              }
            }
            if(!clear)place(original);
          }
        }
      }
      if(car.m!==original){
        if(car.m<original || !seed && car.m===old.m){car.speed=0;car.braking=true;}
        if(entry){entry.m=car.m;entry.speed=car.speed;entry.braking=car.braking;}
      }
    }
    grid.add(car);
    accepted?.set(car.id,car);
  }
  if(history){history.crossingTime=time;history.crossings=accepted;}
}
