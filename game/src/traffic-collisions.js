import {clamp,sampleLane} from './traffic-network.js';

const cell = 18;
const margin = .08;

function grade(lane) {
  if(!lane)return {};
  return {
    layer: lane.layer ?? (lane.bridge ? 1 : lane.tunnel ? -1 : 0),
    deck: lane.deck ?? lane.deck_outline_id,
  };
}

function sameLevel(a, b) {
  if (a.deck && a.deck === b.deck) return true;
  return a.layer == null || b.layer == null || Number(a.layer) === Number(b.layer);
}

function overlapsLevel(a,b){
  if(sameLevel(a,b))return true;
  return Boolean(a.levels?.some(level=>sameLevel(level,b)) ||
    b.levels?.some(level=>sameLevel(a,level) || a.levels?.some(other=>sameLevel(other,level))));
}

function connectedLevel(lane,neighbour,m,distance,levels){
  if(!neighbour || m>distance)return;
  const level=grade(neighbour), primary=grade(lane);
  if(level.layer===primary.layer && level.deck===primary.deck)return;
  levels.push(level);
}

// Return penetration in metres. A separating axis means the two rectangles
// miss, even when their axis-aligned bounds or lane IDs overlap.
export function bodyOverlap(a, b, clearance=margin) {
  if (!overlapsLevel(a,b)) return 0;
  // Each field is read once: bodies come in many shapes, and in V8 a double read through a shared (megamorphic)
  // property access is boxed anew on every read (REPORT.md section 20). Same arithmetic, same order.
  const adx=a.dx, adz=a.dz, bdx=b.dx, bdz=b.dz, aLength=a.length, aWidth=a.width, bLength=b.length, bWidth=b.width;
  const x = b.x - a.x, z = b.z - a.z;
  // All axes are unit tangents. The absolute cosines/sines of the
  // relative angle also project each vehicle onto the other's normal.
  const cos=Math.abs(adx*bdx+adz*bdz), sin=Math.abs(adx*bdz-adz*bdx);
  const aLong=(aLength+bLength*cos+bWidth*sin)*.5+clearance-Math.abs(x*adx+z*adz);
  if(aLong<=0)return 0;
  const aWide=(aWidth+bLength*sin+bWidth*cos)*.5+clearance-Math.abs(z*adx-x*adz);
  if(aWide<=0)return 0;
  const bLong=(bLength+aLength*cos+aWidth*sin)*.5+clearance-Math.abs(x*bdx+z*bdz);
  if(bLong<=0)return 0;
  const bWide=(bWidth+aLength*sin+aWidth*cos)*.5+clearance-Math.abs(z*bdx-x*bdz);
  return Math.max(0,Math.min(aLong,aWide,bLong,bWide));
}

export function longitudinalObstacle(row,lane,width) {
  if(!row.footprints?.length)return true;
  const pose=sampleLane(lane,row.m);
  return row.footprints.some(body=>{
    // Cross traffic belongs in the swept geometry gate. It cannot provide
    // a same-direction following gap or claim an entire downstream lane.
    if(pose.dx*body.dx+pose.dz*body.dz<.80)return false;
    const lateral=Math.abs((body.z-pose.z)*pose.dx-(body.x-pose.x)*pose.dz);
    const across=(Math.abs(pose.dx*body.dx+pose.dz*body.dz)*body.width+
      Math.abs(pose.dx*body.dz-pose.dz*body.dx)*body.length)/2;
    return lateral<across+width/2+margin;
  });
}

export function interpolateBody(a,b,s) {
  const dx = a.dx+(b.dx-a.dx)*s, dz=a.dz+(b.dz-a.dz)*s;
  const n=Math.hypot(dx,dz)||1;
  return {...a,x:a.x+(b.x-a.x)*s,z:a.z+(b.z-a.z)*s,dx:dx/n,dz:dz/n};
}

const connectors=new WeakMap();
const maxEntry=12;

// Single-lane branches at the tip of a fork share the unshifted map
// node. Carry the adjacent right-hand running position through the
// short tip so opposing cars never both steer towards that node.
const forkOffsets=new WeakMap();
function drivingOffset(lane){
  if(lane.offsetM!==0 || lane.length>8 || lane.siblings?.length || lane.shared)return lane.offsetM;
  if(forkOffsets.has(lane))return forkOffsets.get(lane);
  const a=lane.parts[0], b=lane.parts.at(-1);
  let lateral=0;
  for(const other of lane.incoming??[]){
    const end=other.parts.at(-1);
    if(other.offsetM>=1 && end.dx*a.dx+end.dz*a.dz>.8)lateral=Math.max(lateral,other.offsetM);
  }
  for(const {lane:other} of lane.next??[]){
    const start=other.parts[0];
    if(other.offsetM>=1 && start.dx*b.dx+start.dz*b.dz>.8)lateral=Math.max(lateral,other.offsetM);
  }
  const value=Math.min(1.2,lateral);
  forkOffsets.set(lane,value);
  return value;
}

function connector(old,lane){
  let exits=connectors.get(old);
  if(!exits)connectors.set(old,exits=new Map());
  if(exits.has(lane))return exits.get(lane);
  const from=drivingOffset(old),to=drivingOffset(lane);
  const end=sampleLane(old,old.length,from),start=sampleLane(lane,0,to);
  const mismatch=Math.hypot(start.x-end.x,start.z-end.z);
  const alignment=end.dx*start.dx+end.dz*start.dz;
  const turning=alignment<.88;
  // A divided approach can end on the centre or even on the opposite
  // side of a two-way road. Complete its lateral move before the shared
  // node, where oncoming cars already occupy the other half of the road.
  const taper=from<=0 && to>=1 && alignment>.75 && mismatch>=1;
  // On a bend of the same two-way street, round both halves of the
  // curve symmetrically. A late inside turn sweeps into the other lane.
  const bend=turning && alignment>.25 && old.way!=null && old.way===lane.way &&
    from>=1 && Math.abs(from-to)<.1 && old.length>=15 && lane.length>=15;
  // With a parallel approach, an early taper would drive through a
  // second queue before either driver has been admitted to the merge.
  const sharedTaper=taper && old.siblings?.length;
  let entry=sharedTaper ? Math.min(old.length*.35, 3) : bend ? 5 : taper ? Math.min(old.length*.65,maxEntry,4*mismatch+2)
    : turning ? Math.min(old.length*.35,clamp(mismatch*.75,1,2.7)) : 0;
  // A shared OSM node is the unshifted centreline. The marked approach
  // lane may be several metres to one side. Join the legal exit after its
  // curve has cleared the turn instead of cutting back to the shared node.
  let exit=Math.min(lane.length,sharedTaper ? 6 : bend ? 5 : taper ? 1 : turning ? clamp(5+mismatch,5,10) : 5);
  // On a segmented roundabout, adjacent connectors must leave room for
  // each other. Otherwise the pose jumps when the next short link starts.
  if(old.junction==='roundabout' || lane.junction==='roundabout'){
    entry=Math.min(entry,old.length*.45);
    exit=Math.min(exit,lane.length*.45);
  }
  const a=sampleLane(old,old.length-entry,from),b=sampleLane(lane,exit,to);
  const span=Math.max(1,Math.hypot(b.x-a.x,b.z-a.z));
  const ux=span*a.dx,uz=span*a.dz,vx=span*b.dx,vz=span*b.dz;
  const links={entry,exit,x:a.x,z:a.z,ux,uz,
    bx:3*(b.x-a.x)-2*ux-vx,bz:3*(b.z-a.z)-2*uz-vz,
    cx:2*(a.x-b.x)+ux+vx,cz:2*(a.z-b.z)+uz+vz};
  exits.set(lane,links);
  return links;
}

export function connectorExit(old,lane){return connector(old,lane).exit;}

export function connectorPose(old,lane,m,out={x:0,z:0,dx:0,dz:0}) {
  const {entry,exit,x,z,ux,uz,bx,bz,cx,cz}=connector(old,lane);
  const f=clamp((m+entry)/(entry+exit),0,1);
  const dx=ux+f*(2*bx+3*f*cx),dz=uz+f*(2*bz+3*f*cz);
  const n=Math.hypot(dx,dz)||1;
  out.x=x+f*(ux+f*(bx+f*cx));out.z=z+f*(uz+f*(bz+f*cz));out.dx=dx/n;out.dz=dz/n;
  return out;
}
// A lane pose written into `out` (sampleLane's fields and values, without a new object).
function lanePose(lane,m,offset,out) {
  let lo=0,hi=lane.parts.length;
  while(lo+1<hi){const j=(lo+hi)>>1;if(lane.parts[j].at<=m)lo=j;else hi=j;}
  const p=lane.parts[lo], d=clamp(m-p.at,0,p.length);
  out.x=p.x+d*p.dx-offset*p.dz;out.z=p.z+d*p.dz+offset*p.dx;out.dx=p.dx;out.dz=p.dz;
  return out;
}
const bodyPose={x:0,z:0,dx:0,dz:0};  // privateBody's pose before it is copied into the body
// Bodies that only live for one test (a swept sample, a trial position) are written into one of these instead of a
// new object (REPORT.md section 20). Each caller below owns its own; none escapes into an index or a path.
export function scratchBody(){
  return {x:0,z:0,dx:0,dz:0,layer:0,deck:undefined,levels:null,id:null,lane:null,length:0,width:0,occupied:false};
}
// Bodies that live for one tick (stored in the tick's collision indexes, claims and swept paths): taken from a pool
// that is reset at the start of the next tick, instead of new objects every tick. An object that lives a whole tick
// outlives the young generation and was promoted, the main source of the worker's old-generation growth
// (REPORT.md sections 20 and 25). Nothing may keep a body across ticks.
export function bodyArena(){
  const pool=[];let used=0;
  return {take(){if(used===pool.length)pool.push(scratchBody());const body=pool[used++];body.occupied=false;return body;},
    reset(){used=0;}};
}

export function privateBody(car,m,time,out=null) {
  let lane=car.lane, previous=car.connector?.old, offset=drivingOffset(lane);
  if(m>=lane.length && car.next){
    previous=lane;m-=lane.length;lane=car.next.lane;offset=drivingOffset(lane);
  }else if(car.changing){
    const shift=clamp((time-car.changing.start-1-(car.changing.blocked??0))/3,0,1);
    offset=car.changing.from.offsetM+(offset-car.changing.from.offsetM)*shift*shift*(3-2*shift);
  }
  let posed=false;
  if(previous && m<connectorExit(previous,lane)){
    connectorPose(previous,lane,m,bodyPose);posed=true;
  }else if(m<lane.length && car.next && !car.changing && lane===car.lane && lane.length-m<maxEntry){
    const next=car.next.lane, approach=connector(lane,next).entry;
    if(lane.length-m<approach){connectorPose(lane,next,m-lane.length,bodyPose);posed=true;}
  }
  if(!posed)lanePose(lane,m,offset,bodyPose);
  const pose=bodyPose;
  const reach=car.length/2+.5,target=lane===car.lane?car.next?.lane:null;
  let levels=null;
  if(previous && !(m>reach) || target && !(lane.length-m>reach)){  // as connectedLevel decides, NaN included
    levels=[];
    connectedLevel(lane,previous,m,reach,levels);
    connectedLevel(lane,target,lane.length-m,reach,levels);
  }
  // The same fields as {...pose,...grade(lane),...(levels?{levels}:{}),id,lane,length,width}, built without the
  // intermediate objects: every car asks for several bodies per step (REPORT.md section 13).
  const layer=lane.layer ?? (lane.bridge ? 1 : lane.tunnel ? -1 : 0), deck=lane.deck ?? lane.deck_outline_id;
  if(out){
    out.x=pose.x;out.z=pose.z;out.dx=pose.dx;out.dz=pose.dz;out.layer=layer;out.deck=deck;
    out.levels=levels?.length?levels:null;out.id=car.id;out.lane=lane.id;out.length=car.length;out.width=car.width;
    return out;
  }
  return levels?.length
    ? {x:pose.x,z:pose.z,dx:pose.dx,dz:pose.dz,layer,deck,levels,id:car.id,lane:lane.id,length:car.length,width:car.width}
    : {x:pose.x,z:pose.z,dx:pose.dx,dz:pose.dz,layer,deck,id:car.id,lane:lane.id,length:car.length,width:car.width};
}

function complexMovement(lane,target,turn){
  return turn!=='through' || lane.signal || lane.crossings?.length ||
    lane.next?.some(move=>move.lane.way!==target.way);
}

export function junctionMovement(car) {
  const prior=car.connector?.old;
  return Boolean(prior && car.m<connectorExit(prior,car.lane)+car.length/2
    && complexMovement(prior,car.lane,car.connector.turn) ||
    car.next && complexMovement(car.lane,car.next.lane,car.next.turn));
}

export function* junctionBodies(car,time,out=null,arena=null) {
  const lane=car.lane,entry=car.connector?.old;
  const rear=car.length/2+.5;
  let distance;
  if(entry && car.m<connectorExit(entry,lane)+rear &&
      complexMovement(entry,lane,car.connector.turn)){
    distance=Math.min(lane.length,connectorExit(entry,lane)+rear)-car.m;
  }else if(car.next && complexMovement(lane,car.next.lane,car.next.turn)){
    const target=car.next.lane;
    distance=lane.length-car.m+Math.min(target.length,connectorExit(lane,target)+rear);
  }
  if(!(distance>0) || distance>25)return;
  for(let offset=0;offset<distance;offset+=1.3)yield privateBody(car,car.m+offset,time,out??arena?.take()??null);
  yield privateBody(car,car.m+distance,time,out??arena?.take()??null);
}

const blockedStart=scratchBody(), blockedSample=scratchBody();
// `ignore`: ids of buses this car does not yield to (knotUnyield: buses whose last step this car's body blocked).
export function junctionBlocked(car,time,buses,ignore=null) {
  const beginning=privateBody(car,car.m,time,blockedStart), hits=buses.hits;
  for(const body of junctionBodies(car,time,blockedSample)){
    for(let i=0,n=buses.query(body);i<n;i++){
      const bus=hits[i];
      if(ignore?.has(bus.id))continue;
      // A bus already close to the car's rear must not forbid the car
      // from driving away. The whole movement may decrease that contact,
      // but it must never introduce a new or deeper conflict.
      const depth=bodyOverlap(body,bus);
      if(depth>0 && depth>bodyOverlap(beginning,bus)+.001)return true;
    }
  }
  return false;
}

// Reserve a passage in world space. An OSM split does not end a movement
// when the vehicle still occupies the intersection or the short exit link.
export function* movementSweep(car,time,advance,horizon,out=null,arena=null) {
  const sample=out?{distance:0,body:out}:null;
  let segment=car, travelled=0, remaining=car.lane.length-car.m, hops=0;
  let previousDistance=0;
  for(let distance=0;distance<=horizon+.0001;distance=Math.min(horizon,distance+1.25)){
    while(distance-travelled>=remaining && segment.next && hops<6){
      travelled+=remaining;
      segment=advance(segment,travelled-previousDistance);
      previousDistance=travelled;
      remaining=segment.lane.length;
      hops++;
    }
    const m=Math.min(segment.lane.length-.000001,segment.m+distance-travelled);
    if(sample){sample.distance=distance;privateBody(segment,m,time,out);yield sample;}
    else yield {distance,body:privateBody(segment,m,time,arena?.take()??null)};
    if(distance===horizon || distance-travelled>=remaining)break;
  }
}

const conflictStart=scratchBody(), conflictSample=scratchBody();
export function approachConflict(car,time,advance,horizon,intents,heads,escape=true,ignore=null) {
  const beginning=privateBody(car,car.m,time,conflictStart);
  function relevant(bus){
    const head=heads.get(bus.id);
    // Cold admissions and rolling arrivals leave the entire swept box
    // free. A standing queue may discharge on green once it is clear which
    // approaches are actually moving.
    if(!head || !escape || (car.wait??0)<12)return true;
    if(bus.aheadM>head.maneuverRoom)return false;
    const dx=head.x-beginning.x,dz=head.z-beginning.z;
    const parallel=beginning.dx*head.dx+beginning.dz*head.dz;
    const lateral=Math.abs(dz*beginning.dx-dx*beginning.dz);
    const along=dx*beginning.dx+dz*beginning.dz;
    // A bus following this queue must allow the cars ahead to discharge
    // even if their chosen exits diverge inside the same junction.
    if(escape && parallel>.86 && along<0 && lateral<(beginning.width+head.width)/2+.15)return false;
    if(!(bus.aheadM>head.crossingRoom))return true;
    // A long bus may start its movement beside a car, then sweep across
    // that car's lane. Protect its whole turn from a queue on the same
    // carriageway. Crossing approaches only yield for imminent arrivals.
    return parallel>.80 && lateral<14;
  }
  let alreadyInside=null;
  const hits=intents.hits;
  for(let i=0,n=intents.query(beginning);i<n;i++){
    const bus=hits[i];
    if(ignore?.has(bus.id) || !relevant(bus) || bodyOverlap(beginning,bus,0)<=.001)continue;
    if(!escape)return 0;
    (alreadyInside??=new Set()).add(bus.id);
  }
  for(const sample of movementSweep(car,time,advance,horizon,conflictSample)){
    for(let i=0,n=intents.query(sample.body);i<n;i++){
      const bus=hits[i];
      // A late virtual claim must not trap a body already in the corridor.
      // Actual bus footprints still participate in the hard motion gate.
      if(alreadyInside?.has(bus.id) || ignore?.has(bus.id))continue;
      const head=heads.get(bus.id),p=sample.body;
      if(!relevant(bus))continue;
      // A following bus does not own the lane in front of a leading car.
      // Same-direction actual following still uses its occupied lane rows.
      if(head && p.dx*bus.dx+p.dz*bus.dz>.86 &&
          beginning.dx*head.dx+beginning.dz*head.dz>.86){
        const behind=(head.x-beginning.x)*beginning.dx+(head.z-beginning.z)*beginning.dz;
        if(behind<1.5 || Math.abs((bus.z-p.z)*p.dx-(bus.x-p.x)*p.dz)<.85)continue;
      }
      const depth=bodyOverlap(p,bus);
      if(depth>.001 && depth>bodyOverlap(beginning,bus)+.001)return sample.distance;
    }
  }
  return Infinity;
}

export function crossingClaimBlocked(path,claims,occupiedBodies=false) {
  const hits=claims.hits;
  for(const {body} of path){
    for(let i=0,n=claims.query(body);i<n;i++){
      const other=hits[i];
      // Same-flow leaders remain governed by the receiving-space and
      // longitudinal checks. Reserve only crossings and converging exits.
      if(body.lane===other.lane && body.dx*other.dx+body.dz*other.dz>.86)continue;
      const depth=bodyOverlap(body,other,.02);
      const initial=occupiedBodies || other.occupied?bodyOverlap(path[0].body,other,.02):0;
      if(depth>initial+.001)return true;
    }
  }
  return false;
}

// Cells of 18 m, keyed by number (cell indices stay within ±16384, so the key is a small integer in both engines):
// no key string, generator or copied body per query (REPORT.md section 13). Cells are visited in the same order as
// before (x, then z).
//
// A body added to an index gets an ordinal; cells hold ordinals, and a query marks what it has returned with a
// stamp per ordinal instead of a new Set (REPORT.md section 20). `query` fills the index's own `hits` array and
// returns how many it found (the array is never shortened, so V8 does not drop and regrow it: entries past the
// count are stale); read them before the next query on the same index. `nearby` returns a fresh array. Bodies come
// back in the order a Set gave them: cells in x then z order, each cell in the order of `add`, the first sighting
// of a body kept.
const cellKey=(x,z)=>(x+16384)*32768+(z+16384);

export function collisionIndex() {
  const entries=new Map(), ordinal=new Map(), members=[], hits=[];
  let stamps=new Uint32Array(64), stamp=0;
  function add(body){
    if(!body || !Number.isFinite(body.x+body.z+body.dx+body.dz+body.length+body.width))return;
    let k=ordinal.get(body);
    if(k===undefined){
      k=members.length;members.push(body);ordinal.set(body,k);
      if(k>=stamps.length){const grown=new Uint32Array(stamps.length*2);grown.set(stamps);stamps=grown;}
    }
    const r=Math.hypot(body.length,body.width)/2+margin;
    const x1=Math.floor((body.x+r)/cell),z0=Math.floor((body.z-r)/cell),z1=Math.floor((body.z+r)/cell);
    for(let x=Math.floor((body.x-r)/cell);x<=x1;x++)for(let z=z0;z<=z1;z++){
      const key=cellKey(x,z);
      let bucket=entries.get(key);
      if(!bucket)entries.set(key,bucket=[]);
      bucket.push(k);
    }
  }
  function query(body,radius=0){
    let n=0;
    if(++stamp===0xffffffff){stamps.fill(0);stamp=1;}
    const r=Math.hypot(body.length+2*radius,body.width+2*radius)/2+margin;
    const x1=Math.floor((body.x+r)/cell),z0=Math.floor((body.z-r)/cell),z1=Math.floor((body.z+r)/cell);
    for(let x=Math.floor((body.x-r)/cell);x<=x1;x++)for(let z=z0;z<=z1;z++){
      const bucket=entries.get(cellKey(x,z));
      if(!bucket)continue;
      for(let i=0;i<bucket.length;i++){
        const k=bucket[i];
        if(stamps[k]===stamp)continue;
        const other=members[k];
        if(other.id===body.id)continue;
        stamps[k]=stamp;hits[n++]=other;
      }
    }
    return n;
  }
  const nearby=(body,radius=0)=>hits.slice(0,query(body,radius));
  return {add,nearby,query,hits};
}

export function scheduledBodies(rows,net) {
  const seen=new Set(), bodies=[];
  for(const row of rows){
    const id=row.busId??row.id;
    if(seen.has(id))continue;
    seen.add(id);
    const g=grade(row.lane);
    if(row.footprints?.length){
      for(const [part,body] of row.footprints.entries())bodies.push({...g,...body,id,part});
      continue;
    }
    if(!row.lane)continue;
    const [lon,lat,yaw]=row.xy??[];
    const [x,z]=Number.isFinite(lon+lat)?net.project([lon,lat]):[NaN,NaN];
    const pose=sampleLane(row.lane,row.m);
    bodies.push({...pose,...g,...(Number.isFinite(x+z)?{x,z}:{}),
      ...(Number.isFinite(yaw)?{dx:Math.cos(yaw),dz:-Math.sin(yaw)}:{}),
      id,part:0,length:row.length,width:row.width??2.55});
  }
  return bodies;
}

export function sweptBusIndex(before,after,forecast=[]) {
  const grid=collisionIndex(), old=new Map(before.map(b=>[b.id+'/'+b.part,b]));
  for(const body of after){
    const previous=old.get(body.id+'/'+body.part);
    if(previous){
      const samples=Math.ceil(Math.hypot(previous.x-body.x,previous.z-body.z)/1.1);
      for(let i=0;i<samples;i++)grid.add(interpolateBody(previous,body,i/samples));
    }
    grid.add(body);
  }
  for(const body of before)grid.add(body);
  for(const body of forecast)grid.add({...body,forecast:true});
  return grid;
}

// Keep the physical test separate from the braking forecast. A future
// envelope spanning several lanes can prevent both drivers from leaving.
const privateEnd=scratchBody(), privateMiddle=scratchBody(), privateTrial=scratchBody();
export function privateAdvance(car,d,time,bodies){
  const remaining=car.lane.length-car.m;
  // The next turn is only known after admission. Stay on the first
  // half of a short link until its outgoing connector can be evaluated.
  if(car.next && car.next.lane.length<10)d=Math.min(d,remaining+car.next.lane.length/2);
  const end=privateBody(car,car.m+d,time,privateEnd);
  // A nose crossing the node can sweep another bumper and clear it
  // again before the end of the half-second step.
  const half=d>1 && remaining<d+car.length/2 ? privateBody(car,car.m+d/2,time,privateMiddle) : null;
  for(let i=0,n=bodies.query(end,half?d/2:0);i<n;i++){
    const other=bodies.hits[i];
    if(other.lane===car.lane.id)continue;
    const midHit=half && bodyOverlap(half,other,0);
    if(!midHit && !bodyOverlap(end,other,0))continue;
    let lo=0,hi=midHit?d/2:d;
    for(let j=0;j<7;j++){
      const mid=(lo+hi)/2;
      if(bodyOverlap(privateBody(car,car.m+mid,time,privateTrial),other,0))hi=mid;
      else lo=mid;
    }
    d=lo;
    privateBody(car,car.m+d,time,end);
    if(half)privateBody(car,car.m+d/2,time,half);
  }
  return d;
}

const advanceStart=scratchBody(), advanceTrial=scratchBody();
// `slide` (knotSlide): in crawl mode a car exactly touching a body (no real overlap now) may move along it while
// its real overlap stays zero; the 1 mm creep padding may then fill up to today's tolerance.
// `partner` (knotRecovery): the one body this car's test treats by real overlap only (no padding); `fails`: a Set
// that receives the ids of the obstacles that stop the car.
export function clearAdvance(car,distance,time,buses,otherCars,slide=false,partner=null,fails=null) {
  const start=privateBody(car,car.m,time-.5,advanceStart);
  const candidates=buses.nearby(start,distance+7);
  // Check adjacent lanes during a lane change. The shorter actual
  // advance against other private cars is tested by privateAdvance.
  if(car.changing){
    for(const other of otherCars.nearby(start,distance+7))
      if(other.lane===car.lane.id || other.lane===car.changing.from.id)candidates.push(other);
  }
  if(car.changing)car.changing.waiting=false;
  if(!candidates.length){car.crawling=false;return distance;}
  const reserved=car.committed || car.connector && car.m<connectorExit(car.connector.old,car.lane)+car.length/2;
  const obstacles=candidates.filter(p=>!p.forecast || !reserved &&
    car.next && car.m>car.lane.length-car.length-14);
  if(!obstacles.length){car.crawling=false;return distance;}
  const standing=car.next && !car.changing && car.wait>=8 && car.speed<.65;
  const couldCreep=Boolean((standing || car.crawling) &&
    buses.nearby(start,distance+2).some(p=>!p.forecast &&
      (bodyOverlap(start,p)>0 || bodyOverlap(privateBody(car,car.m+Math.min(distance,.25),time,advanceTrial),p)>0)));
  car.crawling=couldCreep;
  const clearance=couldCreep ? .001 : margin;
  const range=couldCreep?Math.min(distance,.25):distance;
  const pad=p=>partner!=null && p.id===partner?0:clearance;
  const penetration=obstacles.map(p=>bodyOverlap(start,p,pad(p)));
  const contact=obstacles.map(p=>p.forecast?0:bodyOverlap(start,p,0));
  const pass=(pose,p,i)=>{
    const overlap=bodyOverlap(pose,p,pad(p));
    // A car already touching another body can back out of the padded
    // contact. Never accumulate real penetration across solver ticks.
    if(!p.forecast && bodyOverlap(pose,p,0)>contact[i]+1e-7)return false;
    return overlap===0 || penetration[i]>0 && overlap<=penetration[i]+.001 ||
      slide && couldCreep && !p.forecast && contact[i]===0 && bodyOverlap(pose,p,0)===0 && overlap<=penetration[i]+.001;
  };
  const safe=(d,t)=>{
    const pose=privateBody(car,car.m+d,t,advanceTrial);
    return obstacles.every((p,i)=>pass(pose,p,i));
  };
  if(car.changing){
    car.changing.waiting=!safe(0,time);
    // A bus pulling out can take the originally available lateral gap.
    // Wait with the same offset rather than sliding into its swept body.
    if(car.changing.waiting)car.changing.blocked=(car.changing.blocked??0)+.5;
  }
  const slices=Math.max(1,Math.ceil(range/.75));
  let clear=0;
  for(let i=1;i<=slices;i++){
    const q=i/slices, next=range*q, at=time-.5+.5*q;
    if(!safe(next,at)){
      let lo=clear,hi=next;
      for(let j=0;j<7;j++){
        const middle=(lo+hi)/2;
        if(safe(middle,at))lo=middle;else hi=middle;
      }
      if(fails){const pose=privateBody(car,car.m+hi,at,advanceTrial);obstacles.forEach((p,i)=>{if(!pass(pose,p,i))fails.add(p.id);});}
      return lo;
    }
    clear=next;
  }
  return clear;
}
