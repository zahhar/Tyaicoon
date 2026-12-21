// Times use the GTFS service origin. Older single-day scenes use local midnight.
import {composeRoad} from './transit-lane-path.js';
import {laneSequenceState} from './transit-lane-path-v2.js';
import {followIndex} from './transit-follow.js';
const planRetention=120;
function upper(length, valueAt, value) {
  let lo=0, hi=length;
  while(lo<hi){const mid=(lo+hi)>>>1;if(valueAt(mid)<=value)lo=mid+1;else hi=mid;}
  return lo;
}
// The game loops a single published service day. Reuse its after-midnight continuation at
// the beginning of the clock. This is estimated previous-day service, never a new GTFS row.
// A separate identity prevents an overnight block from linking to itself across an empty day.
export function continuousService(data) {
  // An explicit predecessor can be empty, e.g. after a non-operating day.
  // Never synthesize more trips in that case. Still interpolate missing calls.
  const source = data.previousServiceDate ? [] : data.trips;
  const previous = [], overnight = new Map(), day = 86400;
  for (const trip of source) if (trip.length > 6 && trip[5].at(-1) > day) {
    const key=trip[6];
    overnight.set(key,Math.min(overnight.get(key)??Infinity,trip[5][0]));
  }
  const last = new Map();
  for (const trip of source) if (trip.length>6 && overnight.has(trip[6]) && trip[5].at(-1)<=day) {
    const prior=last.get(trip[6]);
    if(!prior || prior[5].at(-1)<trip[5].at(-1))last.set(trip[6],trip);
  }
  for(const trip of source){
    if(trip[5].at(-1)<=day && (last.get(trip[6])!==trip || overnight.get(trip[6])<=day))continue;
    const copy=trip.slice();
    copy[0]='previous-day:'+trip[0];
    copy[5]=trip[5].map(t=>t-day);
    if(trip.length>6)copy[6]='previous-day:'+trip[6];
    previous.push(copy);
  }
  // An unmatched intermediate platform is not evidence that the vehicle ceased to exist.
  // Interpolate its path metre between the two known calls. Never invent a platform binding.
  const patterns=data.patterns.map(pattern=>{
    const a=pattern.matches;
    if(!a?.some(p=>!p))return pattern;
    const estimates=[];
    const matches=a.map((p,i)=>{
      if(p)return p;
      let left=i-1,right=i+1;
      while(left>=0&&!a[left])left--;
      while(right<a.length&&!a[right])right++;
      if(left<0||right>=a.length)return null;
      const f=(i-left)/(right-left);
      estimates.push(i);
      return [a[left][0]+f*(a[right][0]-a[left][0]),a[left][1]+f*(a[right][1]-a[left][1])];
    });
    return {...pattern,matches,estimatedCalls:estimates};
  });
  return {...data,patterns,trips:data.trips.concat(previous)};
}

export function serviceIndex(data, traffic, models=[]) {
  const byId=new Map(), plans=new Map(), steps=new Map(), stopPositions=new Map(), bodies=new Map(), paths=new Map();
  const curbCalls=curbIndex(data,traffic?.net);
  const align=routeAlignments(data,traffic);
  const maxLegDelay=traffic?.canHoldIndefinitely ? Infinity : traffic?.maxLegDelay ?? Infinity;
  // The device profile's timetable window (`net.limits.timetableWindow`, seconds; REPORT.md section 25): a trip whose
  // scheduled end lies more than this before the clock is taken as ended and never planned. Without it every trip
  // of the day so far is planned to learn whether it still runs late, which was half of the first sample's
  // allocation on both threads.
  const timetableWindow=traffic?.net?.limits?.timetableWindow>0 ? traffic.net.limits.timetableWindow : Infinity;
  // A trip is planned when it starts, and after its scheduled end only while it could still run late: the profile's
  // `lateWindow` (seconds), set well above the latest a plan has ended against its timetable (check-plan-lateness.mjs:
  // 345 s at most on 2026-12-04, REPORT.md section 25).
  const lateWindow=traffic?.net?.limits?.lateWindow>0 ? traffic.net.limits.lateWindow : Infinity;
  const planWindow=Math.min(timetableWindow,lateWindow);
  const beyondWindow=(trip,time)=>trip[5].at(-1)+planWindow<=time;
  const ordered=[...data.trips].sort((a,b)=>a[5][0]-b[5][0]);
  function body(trip){
    const id=trip[0];
    if(!bodies.has(id))bodies.set(id,selectBody(models,trip,data.date));
    return bodies.get(id);
  }
  function roadFor(trip){
    const key=trip[4],pattern=data.patterns[key],shape=data.shapes[pattern.shape];
    const curbs=curbCalls(key),alignment=align(pattern.shape);
    if(shape && !paths.has(key)){
      const base=makeRoadPath(shape,pattern.matches,curbs,alignment);
      const path=traffic?.lanePaths?.pathFor(String(pattern.shape),shape,base.xyAt);
      paths.set(key,path ? composeRoad(base,alignment,path) : {road:base,alignment});
    }
    const path=paths.get(key);
    return {shape,curbs,alignment:path?.alignment??alignment,road:path?.road};
  }
  function planStep(trip){
    const id=trip[0],key=trip[4];
    if(plans.has(id))return true;
    if(!steps.has(id)){
      const pattern=data.patterns[key],{shape,curbs,alignment,road}=roadFor(trip);
      if(traffic && !stopPositions.has(key))stopPositions.set(key,
        pattern.matches.map(match=>shape && match ? pointAlong(shape,match[0],match[1]) : null));
      steps.set(id,operatingPlan(data,trip,traffic,curbs,stopPositions.get(key),body(trip)?.length??12,alignment,road));
    }
    const step=steps.get(id).next();
    if(!step.done)return false;
    steps.delete(id);
    plans.set(id,step.value);
    return true;
  }
  const plan=trip=>{
    while(!planStep(trip)){} // The worker and data tests use the same calculation synchronously.
    return plans.get(trip[0]);
  };
  for(const trip of data.trips)byId.set(trip[0],trip);
  // With an unbounded leg delay every trip of the day so far is planned to learn whether it still runs. A plan is a
  // pure function of the trip, so the plan of a trip that ended more than planRetention seconds ago is dropped and
  // only its end time is kept (ends, by position in `ordered`); it is planned again if the clock goes back to it.
  // Keeping them all held about 18 MB on each thread at 14:00 and grew all day (REPORT.md section 13).
  const ends=new Float64Array(ordered.length).fill(NaN), retired=new Set();
  // Keep the end of the plan at position k of `ordered`; drop the plan if the trip ended long before `time`.
  function retire(k,time){
    const id=ordered[k][0];
    if(Number.isNaN(ends[k]))ends[k]=plan(ordered[k]).times.at(-1);
    if(ends[k]<time-planRetention && plans.delete(id))retired.add(id);
  }
  let prepared=0, target=0, preparing=false, readyTime=-Infinity;
  function prepareSlice(){
    const deadline=performance.now()+8;
    while(prepared<target && performance.now()<deadline){
      if(retired.has(ordered[prepared][0]) || beyondWindow(ordered[prepared],readyTime) || planStep(ordered[prepared])){
        // The main thread prepares every trip of the day so far before the first frame: do not hold them all.
        if(!retired.has(ordered[prepared][0]) && !beyondWindow(ordered[prepared],readyTime))retire(prepared,readyTime);
        prepared++;
      }
    }
    if(prepared<target)setTimeout(prepareSlice,0);
    else preparing=false;
  }
  function ready(time){
    if(!traffic)return true;
    readyTime=time;
    const needed=upper(ordered.length,i=>ordered[i][5][0],time);
    target=upper(ordered.length,i=>ordered[i][5][0],time+180);
    if(prepared<target && !preparing){preparing=true;setTimeout(prepareSlice,0);}
    return prepared>=needed;
  }
  // Both the lane worker and the mobile viewer use the plain timetable
  // index for following. In this mode active() skips completed services
  // before retire() runs. Drop old plans on a clock sweep, including trips
  // in the future after a backwards seek. Layovers can rebuild on demand.
  let lastSweep=-Infinity;
  function sweep(time){
    if(traffic || (time>=lastSweep && time-lastSweep<planRetention))return;
    lastSweep=time;
    for(const [id,p] of plans){
      if(p.times.at(-1)<time-planRetention || p.times[0]>time+planRetention){
        plans.delete(id);
        bodies.delete(id);
      }
    }
  }
  let checked=Infinity, nextChange=-Infinity, trips=[];
  return {data,byId,coupled:Boolean(traffic),plan,ready,body,roadFor,state:(trip,time)=>tripState(data,trip,time,plan(trip)),active(time){
    sweep(time);
    if(checked<=time && time<nextChange)return trips;
    checked=time;nextChange=Infinity;trips=[];
    for(let k=0;k<ordered.length;k++){
      const trip=ordered[k],times=trip[5],start=times[0],scheduledEnd=times.at(-1);
      if(start>time){nextChange=Math.min(nextChange,start);break;}
      const legs=times.length/2-1;
      const latest=Math.min(traffic && legs ? scheduledEnd+legs*maxLegDelay : scheduledEnd,scheduledEnd+planWindow);
      if(latest<=time)continue;
      // The terminal observes its posted departure even if the vehicle arrives early.
      let end=scheduledEnd;
      if(scheduledEnd<=time){
        retire(k,time);
        end=ends[k];
      }
      if(end>time){trips.push(trip);nextChange=Math.min(nextChange,end);}
    }
    return trips;
  }};
}
export function pointAlong(shape,meter,offset=0){
  const i=Math.max(1,Math.min(shape.length-1,upper(shape.length,i=>shape[i][2],meter)));
  const a=shape[i-1],b=shape[i],f=Math.max(0,Math.min(1,(meter-a[2])/(b[2]-a[2]||1)));
  const mx=111320*Math.cos(a[1]*Math.PI/180),dx=(b[0]-a[0])*mx,dz=(a[1]-b[1])*111132,length=Math.hypot(dx,dz)||1;
  const lon=a[0]+f*(b[0]-a[0]),lat=a[1]+f*(b[1]-a[1]),yaw=Math.atan2(-dz,dx);
  if(!offset)return [lon,lat,yaw];
  // The GTFS centreline is continuous across vertices. Offset it using a
  // continuous normal as well, so a turning bus cannot jump sideways.
  const before=pointAlong(shape,meter-3),after=pointAlong(shape,meter+3);
  const ax=(after[0]-before[0])*mx,az=(before[1]-after[1])*111132;
  const span=Math.hypot(ax,az);
  const nx=span ? -az/span : -dz/length, nz=span ? ax/span : dx/length;
  // Inside a sharp vertex (a matched shape turns on the OSM node itself) that offset point would lie closer than the
  // offset to the shape's other leg: the offset line folds back on itself and the bus would reverse and spin. Push it
  // out to the offset distance from every segment within reach along the shape; at a corner this lands on the mitre
  // point, where the two offset lines meet, and the vehicle passes it without moving backwards.
  const [px,pz]=insideMitre(shape,meter,offset,nx*offset,-nz*offset,lon,lat,mx,yaw);
  return [lon+px/mx,lat+pz/111132,yaw];
}
// Only the legs of one corner push: a segment heading more than 150 degrees away from the vehicle's own (the way back
// of a U-turn, a spur turned on the spot, the far side of a loop) is left alone, so a way out is never pushed off by
// its way back.
function insideMitre(shape,meter,offset,px,pz,lon,lat,mx,heading){
  const d=Math.abs(offset),reach=6*d+6,limit=Math.cos(150*Math.PI/180),hx=Math.cos(heading),hz=Math.sin(heading);
  const lo=Math.max(1,upper(shape.length,i=>shape[i][2],meter-reach)),hi=Math.min(shape.length-1,upper(shape.length,i=>shape[i][2],meter+reach));
  for(let pass=0;pass<4;pass++){
    let moved=false;
    for(let i=lo;i<=hi;i++){
      // Segment i-1 -> i in metres east (x) and north (z) of the base point.
      const a=shape[i-1],b=shape[i];
      const ax=(a[0]-lon)*mx,az=(a[1]-lat)*111132,bx=(b[0]-lon)*mx,bz=(b[1]-lat)*111132;
      const ux=bx-ax,uz=bz-az,l2=ux*ux+uz*uz;
      if(!l2 || (ux*hx+uz*hz)/Math.sqrt(l2)<limit)continue;
      const t=Math.max(0,Math.min(1,((px-ax)*ux+(pz-az)*uz)/l2));
      const qx=ax+t*ux,qz=az+t*uz,gap=Math.hypot(px-qx,pz-qz);
      if(gap>=d-1e-3)continue;
      if(gap<1e-9)continue;
      px=qx+(px-qx)*d/gap;pz=qz+(pz-qz)*d/gap;moved=true;
    }
    if(!moved)break;
  }
  return [px,pz];
}
export function projectLanePosition(net,lane,xy,[x,z]=net.project(xy)) {
  const fx=Math.cos(xy[2]), fz=-Math.sin(xy[2]);
  let best;
  for(const p of lane.parts){
    const heading=fx*p.dx+fz*p.dz;
    if(heading<.55)continue;
    const ox=p.x-p.dz*lane.offsetM,oz=p.z+p.dx*lane.offsetM;
    const d=Math.max(0,Math.min(p.length,(x-ox)*p.dx+(z-oz)*p.dz));
    const dx=ox+d*p.dx-x,dz=oz+d*p.dz-z,distance=Math.hypot(dx,dz);
    if(!best || distance<best.distance)best={lane,m:p.at+d,distance,offset:fx*dz-fz*dx,
      heading,yaw:Math.atan2(-p.dz,p.dx)};
  }
  return best;
}

// Smoothed knots of a road path are a pure function of the whole metre. They are cached direct-mapped by metre in
// typed arrays (a sliding window of 1,024 m): a Map of 1,024 [lon, lat] arrays per pattern held about 30 MB on each
// thread and allocated an array per knot (docs/evidence/ux-mobile/REPORT.md section 13).
const knotSlots=1024;
function makeRoadPath(shape,matches,curbs,alignment){
  const stops=matches.flatMap((match,i)=>match?[{meter:match[0],offset:match[1],curb:curbs[i]}]:[]);
  const end=shape.at(-1)[2];
  let knotKeys=null,knotXY=null;
  const scratch=new Float64Array(8);
  const smooth=t=>t*t*(3-2*t);
  function offsetAt(meter){
    const i=upper(stops.length,j=>stops[j].meter,meter);
    const a=stops[i-1],b=stops[i];
    const f=a&&b?(meter-a.meter)/(b.meter-a.meter):0;
    const fallback=(a?.offset??b?.offset??0)+f*((b?.offset??0)-(a?.offset??0));
    const base=alignment?.(meter,fallback)?.offset??fallback;
    let offset=base;
    const span=a&&b?Math.min(22,(b.meter-a.meter)/2):22;
    if(a?.curb)offset+=(a.curb.offset-base)*smooth(Math.max(0,1-(meter-a.meter)/span));
    if(b?.curb)offset+=(b.curb.offset-base)*smooth(Math.max(0,1-(b.meter-meter)/span));
    return offset;
  }
  function raw(meter){
    const at=Math.max(0,Math.min(end,meter)), point=pointAlong(shape,at,offsetAt(at));
    if(meter===at)return point;
    const d=meter-at;
    return [point[0]+d*Math.cos(point[2])/(111320*Math.cos(point[1]*Math.PI/180)),
      point[1]+d*Math.sin(point[2])/111132,point[2]];
  }
  function computeKnot(meter,store,at){
    const a=raw(meter-4),b=raw(meter),c=raw(meter+4);
    store[at]=(a[0]+2*b[0]+c[0])/4;store[at+1]=(a[1]+2*b[1]+c[1])/4;
  }
  function cachedKnot(meter){
    const slot=meter&(knotSlots-1);
    if(knotKeys[slot]!==meter){computeKnot(meter,knotXY,2*slot);knotKeys[slot]=meter;}
    return 2*slot;
  }
  const pair=new Float64Array(4);
  function chordYaw(meter){
    let dx=0,dz=0;
    for(let k=1;k<=12;k++){
      computeKnot(meter-k,pair,0);computeKnot(meter+k,pair,2);
      dx=(pair[2]-pair[0])*111320*Math.cos(pair[1]*Math.PI/180);dz=(pair[3]-pair[1])*111132;
      if(Math.hypot(dx,dz)>=3)break;
    }
    return Math.atan2(dz,dx);
  }
  function xyAt(meter){
    const i=Math.floor(meter),t=meter-i;
    let store,a,b,c,d;
    if((i|0)===i && i>-(2**30) && i<2**30){
      if(!knotKeys){knotKeys=new Float64Array(knotSlots).fill(NaN);knotXY=new Float64Array(2*knotSlots);}
      store=knotXY;a=cachedKnot(i-1);b=cachedKnot(i);c=cachedKnot(i+1);d=cachedKnot(i+2);
    }else{
      store=scratch;a=0;b=2;c=4;d=6;
      computeKnot(i-1,store,a);computeKnot(i,store,b);computeKnot(i+1,store,c);computeKnot(i+2,store,d);
    }
    // Catmull-Rom through the four knots, per axis: value and derivative. Where the knots crowd together, under 0.7 m
    // apart (an offset on the inside of a sharp corner holds at the mitre point), the end tangents are shortened to
    // the segment's own length, so the curve cannot loop out and back between two knots that nearly coincide.
    const cos=Math.cos(store[b+1]*Math.PI/180),ex=111320*cos,ez=111132;
    let u=(store[c]-store[a])/2,v=(store[d]-store[b])/2,u1=(store[c+1]-store[a+1])/2,v1=(store[d+1]-store[b+1])/2;
    const chord=Math.hypot((store[c]-store[b])*ex,(store[c+1]-store[b+1])*ez);
    const tu=Math.hypot(u*ex,u1*ez),tv=Math.hypot(v*ex,v1*ez);
    if(chord<.7 && tu>chord){const k=tu?chord/tu:0;u*=k;u1*=k;}
    if(chord<.7 && tv>chord){const k=tv?chord/tv:0;v*=k;v1*=k;}
    let p=3*(store[c]-store[b])-2*u-v,q=2*(store[b]-store[c])+u+v;
    const lon=store[b]+t*(u+t*(p+t*q));let dx=u+t*(2*p+3*t*q);
    p=3*(store[c+1]-store[b+1])-2*u1-v1;q=2*(store[b+1]-store[c+1])+u1+v1;
    const lat=store[b+1]+t*(u1+t*(p+t*q));let dy=u1+t*(2*p+3*t*q);
    let yaw=Math.atan2(dy*ez,dx*ex);
    // Where the knots crowd together (under 0.7 m apart per metre: the vehicle slows through the mitre point) the
    // heading turns with the chord over the nearest knots at least 3 m apart, interpolated between whole metres, so
    // the body swings through the corner instead of spinning on the spot. Elsewhere it is the curve's own tangent.
    if(chord<.7){
      const w=Math.max(0,(chord-.3)/.4),c0=chordYaw(i),c1=chordYaw(i+1);
      const along=c0+Math.atan2(Math.sin(c1-c0),Math.cos(c1-c0))*t;
      yaw=along+Math.atan2(Math.sin(yaw-along),Math.cos(yaw-along))*w;
    }
    return [lon,lat,yaw];
  }
  return {offsetAt,xyAt};
}

// GTFS shapes often use the same road centreline in both directions. Sample the
// nearby lanes in travel order and blend their lateral offsets along the shape.
function routeAlignments(data,traffic){
  const net=traffic?.net, alignments=new Map(),spacing=12;
  const transitions=new WeakMap();
  function gap(from,to){
    const a=from.parts.at(-1),b=to.parts[0];
    return Math.hypot(a.x+a.dx*a.length-a.dz*from.offsetM-b.x+b.dz*to.offsetM,
      a.z+a.dz*a.length+a.dx*from.offsetM-b.z-b.dx*to.offsetM);
  }
  function throughGap(lane){
    if(transitions.has(lane))return transitions.get(lane);
    const outgoing=lane.next?.filter(m=>m.turn==='through').map(m=>gap(lane,m.lane))??[];
    const incoming=lane.incoming?.filter(l=>l.next?.some(m=>m.lane===lane&&m.turn==='through')).map(l=>gap(l,lane))??[];
    const cost=(outgoing.length?Math.min(...outgoing):0)+(incoming.length?Math.min(...incoming):0)*.8;
    transitions.set(lane,cost);
    return cost;
  }
  return id=>{
    const shape=data.shapes[id];
    if(!net?.near || !shape?.length)return null;
    if(alignments.has(id))return alignments.get(id);
    const anchors=new Map(),end=shape.at(-1)[2];
    function anchor(i){
      if(anchors.has(i))return anchors.get(i);
      const meter=Math.min(end,i*spacing),xy=pointAlong(shape,meter);
      let chosen=null,best=Infinity,chosenSuitable=false;
      if(!traffic.covered || traffic.covered(xy)){
        const centre=net.project(xy);
        const yaw=pointAlong(shape,meter+28)[2]-xy[2];
        const bend=Math.atan2(Math.sin(yaw),Math.cos(yaw));
        const turn=Math.abs(bend)>.47?(bend>0?'left':'right'):'through';
        // Match the carriageway by proximity. Within the same carriageway
        // hold the appropriate through/curb lane as the GTFS line wanders.
        const carriageways=new Map();
        for(const lane of net.near(...centre,9)){
          if(lane.tunnel)continue;
          const fit=projectLanePosition(net,lane,xy,centre);
          if(!fit || fit.heading<.72 || fit.distance>10 || Math.abs(fit.offset)>7)continue;
          const suitable=!lane.turns?.length || lane.turns.includes(turn);
          const score=fit.distance+4*(1-fit.heading)-(lane.transit?1.5:0);
          const key=lane.way==null?lane:lane.way+'/'+lane.from+'/'+lane.to+'/'+lane.direction;
          let group=carriageways.get(key);
          if(!group)carriageways.set(key,group={score:Infinity,suitable:false,choice:null,preference:-Infinity});
          if(!suitable && group.suitable)continue;
          if(suitable && !group.suitable){group.score=Infinity;group.preference=-Infinity;group.suitable=true;}
          group.score=Math.min(group.score,score);
          // Prefer the lane with the least displacement through real graph joins.
          // This keeps a straight trip on one track as the digitised centreline wanders.
          const preference=(lane.transit?40:0)-(turn==='through'?throughGap(lane)*3:0)+(lane.offsetM??0)*.15;
          if(preference>group.preference){
            group.choice=fit;group.preference=preference;
          }
        }
        for(const group of carriageways.values()){
          if(group.suitable&&!chosenSuitable || group.suitable===chosenSuitable&&group.score<best){
            best=group.score;chosen=group.choice;chosenSuitable=group.suitable;
          }
        }
      }
      if(anchors.size>=512)anchors.delete(anchors.keys().next().value);
      anchors.set(i,chosen);
      return chosen;
    }
    const offsetAt=(meter,fallback)=>{
      const u=Math.max(0,Math.min(end,meter))/spacing,i=Math.floor(u),p=u-i;
      const before=anchor(i),after=anchor(i+1),a=before?.offset??fallback,b=after?.offset??fallback;
      const mix=p*p*(3-2*p);
      let yaw;
      if(before&&after){
        const delta=after.yaw-before.yaw;
        yaw=before.yaw+Math.atan2(Math.sin(delta),Math.cos(delta))*mix;
      }
      return {offset:a+(b-a)*mix,lane:(p<.5?before:after)?.lane,yaw};
    };
    alignments.set(id,offsetAt);
    return offsetAt;
  };
}

function curbIndex(data,net) {
  const platforms=new Map(), patterns=new Map();
  for(const p of net?.raw?.platforms??[]){
    if(p.gtfsStopId!=null && p.lanes?.length && !platforms.has(String(p.gtfsStopId)))platforms.set(String(p.gtfsStopId),p);
  }
  return id=>{
    if(!platforms.size)return [];
    if(patterns.has(id))return patterns.get(id);
    const {stops,shape:shapeId,matches}=data.patterns[id],shape=data.shapes[shapeId];
    const calls=stops.map((stop,i)=>{
      const platform=platforms.get(String(stop)),match=matches[i];
      if(!platform || !match)return null;
      const xy=pointAlong(shape,match[0]),[x,z]=net.project(xy),[px,pz]=net.project(platform.xy);
      const dx=px-x,dz=pz-z,fx=Math.cos(xy[2]),fz=-Math.sin(xy[2]),side=fx*dz-fz*dx;
      if(side<.8 || side>26 || Math.abs(fx*dx+fz*dz)>35)return null;
      const lane=net.lanes.get(platform.lanes[0]),pose=lane && projectLanePosition(net,lane,xy);
      if(!pose || pose.distance>12)return null;
      const original=net.snap(xy,xy[2],12)?.lane;
      const adjacent=original && original!==lane &&
        (lane.siblings?.includes(original) || lane.next?.some(m=>m.lane===original));
      const throughPose=adjacent && projectLanePosition(net,original,xy);
      const through=throughPose && pose.offset-throughPose.offset>1.2 ? original : null;
      return {lane,through,offset:Math.max(-4,Math.min(7,pose.offset))};
    });
    patterns.set(id,calls);
    return calls;
  };
}

function motionStart(arrival,departure,nextArrival){
  return Math.max(departure,arrival+Math.min(3,(nextArrival-arrival)*.1));
}

function* operatingPlan(data,trip,traffic,curbs,positions,vehicleLength,alignment,road){
  const scheduled=trip[5], legs=[];
  if(!traffic)return {times:scheduled,legs,curbs,road};
  const times=scheduled.slice();
  const pattern=data.patterns[trip[4]],shape=data.shapes[pattern.shape];
  for(let i=0;i<pattern.stops.length-1;i++){
    const k=2*i, a=pattern.matches[i],b=pattern.matches[i+1];
    const plannedStart=motionStart(scheduled[k],scheduled[k+1],scheduled[k+2]);
    const freeSeconds=scheduled[k+2]-plannedStart;
    const start=times[k+1]+plannedStart-scheduled[k+1];
    const from=positions[i],to=positions[i+1];
    const covered=from && to && (!traffic.covered || traffic.covered(from) || traffic.covered(to));
    const leg=covered && freeSeconds>0
      ? traffic.transitLeg(from,to,start,freeSeconds,{
        tripId:trip[0],route:trip[1],mode:trip[2],stopId:pattern.stops[i],nextStopId:pattern.stops[i+1],
        shape,fromMeter:a[0],toMeter:b[0],vehicleLength})
      : null;
    legs[i]={start,matched:Boolean(leg?.matched),progress:leg?.matched?leg.progress:null,indicator:leg?.matched?leg.indicator:null};
    if(leg?.matched && leg.duration===Infinity){
      times.fill(Infinity,k+2);
      break;
    }
    const duration=leg?.matched && Number.isFinite(leg.duration) && leg.duration>0 ? leg.duration : freeSeconds;
    times[k+2]=start+duration;
    times[k+3]=Math.max(scheduled[k+3],times[k+2]+scheduled[k+3]-scheduled[k+2]);
    yield;
  }
  return {times,legs,curbs,alignment,road};
}

export function tripState(data, trip, time, plan={times:trip[5],legs:[],curbs:[]}){
  const {times,legs,curbs,alignment,road}=plan,pattern=data.patterns[trip[4]],shape=data.shapes[pattern.shape],n=pattern.stops.length;
  if(time<times[0] || time>=times.at(-1))return null;
  const i=Math.max(0,upper(n,j=>times[2*j],time)-1), j=Math.min(n-1,i+1);
  const arrive=times[2*i],next=times[2*j],scheduledEta=trip[5][2*j],leg=legs[i];
  const depart=leg?.start ?? motionStart(arrive,times[2*i+1],next);
  const stopped=time<depart || i===j;
  const dwell=trip[5][2*i+1]-trip[5][2*i];
  const info={trip,stop:pattern.stops[stopped?i:j],nextStop:pattern.stops[j],eta:next,scheduledEta,
    delay:next-scheduledEta,departure:depart,stopped,serviceHeld:next===Infinity,
    holding:stopped && time>=arrive+dwell && time<trip[5][2*i+1],trafficMatched:Boolean(leg?.matched)};
  const a=pattern.matches[i],b=pattern.matches[j];
  if(!shape || !a || (!stopped && !b))return info;
  const duration=Math.max(.01,next-depart), u=Math.max(0,Math.min(1,(time-depart)/duration));
  const ramp=Number.isFinite(duration)?Math.min(.22,5/duration):.22;
  const t=u<ramp?u*u/(2*ramp):u>1-ramp?1-ramp-(1-u)**2/(2*ramp):u-ramp/2;
  const progress=elapsed=>Math.max(0,Math.min(1,leg.progress(elapsed)));
  const f=stopped?0:leg?.progress?progress(time-depart):t/(1-ramp),end=b??a;
  const length=end[0]-a[0],metres=f*length,meter=a[0]+metres;
  const curb=curbs[i],nextCurb=i===j?null:curbs[j];
  const span=Math.min(22,length/2)||22;
  const pullOut=curb && i!==j && time>=depart-2 && time<depart+4 && metres<18;
  const approach=nextCurb && !stopped && time>=next-4 && length-metres<35;
  const fallbackAt=at=>a[1]+(length>0?Math.max(0,Math.min(1,(at-a[0])/length)):0)*(end[1]-a[1]);
  function roadOffset(at,aligned){
    const fallback=fallbackAt(at),laneOffset=(aligned??alignment?.(at,fallback))?.offset??fallback;
    return laneOffset
      +(curb ? Math.max(0,1-Math.abs(at-a[0])/span)*(curb.offset-laneOffset) : 0)
      +(nextCurb ? Math.max(0,1-Math.abs(end[0]-at)/span)*(nextCurb.offset-laneOffset) : 0);
  }
  const aligned=alignment?.(meter,fallbackAt(meter)),offset=road?.offsetAt(meter)??roadOffset(meter,aligned);
  const speed=stopped?0:Math.max(0,(end[0]-a[0])*(leg?.progress
    ? (progress(time-depart+.1)-f)*10
    : Math.min(1,u/ramp,(1-u)/ramp)/((1-ramp)*duration)));
  const xy=road?.xyAt(meter)??pointAlong(shape,meter,offset);
  const lookahead=pointAlong(shape,Math.min(end[0],meter+22));
  const bend=lookahead[2]-xy[2];
  const angle=Math.atan2(Math.sin(bend),Math.cos(bend));
  const turn=stopped ? null : leg?.indicator?.(time-depart) ?? (Math.abs(angle)>.55?(angle>0?'left':'right'):null);
  const indicator=pullOut?'left':approach?'right':turn;
  return {...info,xy,shape,meter,offset,speed,braking:stopped || speed<.5 || (!leg?.progress && u>1-ramp),indicator,
    roadOffset:road?.offsetAt??(alignment||curb||nextCurb?roadOffset:undefined),xyAt:road?.xyAt,
    alignedLane:aligned?.lane,
    boardingLane:stopped?curb?.lane:approach?nextCurb?.lane:null,
    mergeLanes:pullOut && time>=depart && curb.through?[curb.lane,curb.through]:null};
}
export function selectBody(models,trip,date){
  const id=trip[0].replace(/^previous-day:/,"");
  const eligible=models.filter(m=>Boolean(m.trolley)===(trip[2]==='trolleybus') && !m.heritage);
  // A line-specific body is never part of the generic fleet draw.
  const assigned=eligible.find(m=>m.estimatedRoutes?.includes(trip[1]) || m.estimatedTrips?.includes(id));
  if(assigned)return assigned;
  const candidates=eligible.filter(m=>!m.estimatedRoutes && !m.estimatedTrips);
  if(!candidates.length)return undefined;
  let hash=0;for(const c of date+id)hash=(Math.imul(hash,31)+c.charCodeAt(0))>>>0;
  return candidates[hash%candidates.length];
}
// The trip's state on its one timeline: the plan at time minus the delay the lane simulation built up. With the
// worker's snapshots the pose carries only the delay (and hidden / holding), so the position always comes from the
// plan and moves continuously (traffic-frames.js); the synchronous path still returns poses with positions.
// A live trip (transit-live.js) is drawn at `time` = the clock minus its delay; `clock` is then the time the lane
// simulation shows, where its snapshots carry the trip (it runs the trip at the same delay: setLiveDelays).
// The arrival it reports is on the clock: the next stop's time on the plan plus the live delay (liveDelay), with
// scheduledEta still the timetable's.
export function transitStateWithTraffic(index,trip,time,traffic,clock=time){
  const state=plannedWithTraffic(index,trip,time,traffic,clock),live=clock-time;
  if(!live || !state)return state;
  return {...state,eta:state.eta+live,delay:(state.delay??0)+live,liveDelay:live};
}
function plannedWithTraffic(index,trip,time,traffic,clock){
  const pose=traffic?.transitPose?.(trip[0],clock);
  if(traffic?.bubbleLanePaths){
    return laneSequenceState(traffic.bubbleLanePaths,index.data,trip,index.state(trip,time),
      Number.isFinite(pose?.meter) ? pose : null);
  }
  if(pose?.hidden)return null;
  const elapsedDelay=pose?.elapsedDelay??0;
  const poseTime=pose?.xy?(traffic.transitFrame?.time??clock)-(clock-time):time;
  const state=index.state(trip,poseTime-elapsedDelay);
  return state && pose ? {...state,...pose,eta:state.eta+elapsedDelay,delay:state.delay+elapsedDelay,
    holding:state.holding,trafficYielding:pose.holding} : state;
}
export function transitRosterWithTraffic(index,time,traffic){
  const active=index.active(time), poses=traffic?.transitFrame?.poses;
  if(!poses?.size)return active;
  const present=new Set(active.map(trip=>trip[0])), delayed=[];
  for(const id of poses.keys()){
    const trip=index.byId.get(id);
    if(present.has(id) || !trip)continue;
    const pose=traffic.transitPose(id,time);
    if(pose?.elapsedDelay>0 && !pose.hidden)delayed.push(trip);
  }
  return delayed.length?[...active,...delayed]:active;
}
// Download and parse of a timetable, started early by prefetchService (docs/MUNICIPAL.md R5: the viewer
// starts it while the first tiles are built, so it is off the first frame's critical path). Each prefetch is
// taken once by readService; the parsed object is never shared between two indexes.
const prefetched=new Map();
const serviceUrl=(reference,base)=>new URL(reference.file,new URL(base,location.href)).href;
async function fetchService(url){
  const r=await fetch(url);if(!r.ok)throw Error('Could not load the transit timetable ('+r.status+').');
  return r.json();
}
// A timetable already read is not fetched again by a late prefetch (the viewer may defer it, docs/MUNICIPAL.md R8).
const read=new Set();
export function prefetchService(reference,base){
  const url=serviceUrl(reference,base);
  if(!prefetched.has(url)&&!read.has(url)){
    const loading=fetchService(url);
    loading.catch(()=>{});
    prefetched.set(url,loading);
  }
}
// options.follow (transitFollow, traffic/knot-corrections): on the timetable path only (no traffic), vehicles follow one
// another along their paths and keep slots at terminals between the trips of a block (transit-follow.js).
// options.repeatable (screenshot runs): the follower's replay runs in one call, not in slices over several frames.
export async function readService(reference,base,traffic,options={}){
  const url=serviceUrl(reference,base);
  read.add(url);
  const loading=prefetched.get(url) ?? fetchService(url);
  prefetched.delete(url);
  const data=await loading;if(data.version!==1)throw Error('Unsupported transit timetable.');
  if (reference.previousServiceDate && (data.previousServiceDate !== reference.previousServiceDate ||
      data.serviceDayStart !== reference.serviceDayStart || data.serviceDayEnd !== reference.serviceDayEnd ||
      data.date !== reference.date ||
      data.serviceTimeZone !== reference.serviceTimeZone)) throw Error('Timetable service day mismatch');
  const rules=reference.crossings;
  const movement=rules?.version===1 && reference.sha256 && rules.inputs?.liveTransit===reference.sha256 ?
    {crossingYields:rules.crossingYields,terminalBays:rules.terminalBays,terminalSpaces:rules.terminalSpaces,joins:rules.joins,laneOffsets:rules.laneOffsets} : {};
  const localLanes=Boolean(traffic?.bubbleLanePaths);
  const scheduled=localLanes || (!traffic && options.follow);
  const service=scheduled ? continuousService(data) : data;
  const index=serviceIndex(service,localLanes ? null : traffic,reference.models);
  // A bubble must receive initial offsets before its first service seek.
  if (localLanes && options.beforeAttach) await options.beforeAttach(index);
  traffic?.attachService?.(service,reference.models,undefined,movement);
  return scheduled ? followIndex(index,options.repeatable ? {...movement,catchUpMs:0} : movement) : index;
}
