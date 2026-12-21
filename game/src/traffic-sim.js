import {shippedTransitSetback} from './transit-stop-clearance.js';
import {buildNetwork,buildNetworkSliced,displayNetwork,clamp,stopInset} from './traffic-network.js';
import {createDrivers} from './traffic-drivers.js';
import {laneOccupancy,networkService,scheduledLeaders} from './traffic-transit-occupancy.js';
import {pointAlong,serviceIndex} from './transit-service.js';
import {followIndex,liveShiftedIndex} from './transit-follow.js';
import {createFollowTransit} from './transit-follow-traffic.js';
import {createTrafficFrames} from './traffic-frames.js';
import {SETBACK_VERSION} from './transit-stop-clearance.js';
import {compileLanePaths} from './transit-lane-path.js';
import {compileLaneSequences,laneSequenceMismatch} from './transit-lane-path-v2.js';

import {prefetchTable,trafficTable} from './traffic-table.js';
import {createFarDemand,decodeFarTable} from './traffic-far-demand.js';

const loads=new Map();
// `limits`: the device profile's traffic bounds (trafficLimits in device-profile.js, REPORT.md sections 21 and 25).
// `pause`: what the main-thread network build waits on between its slices of about 8 ms (the viewer passes a frame
// yield); it is not part of the cache key, as the network built is the same however it is paused.
export async function loadTrafficState(scene,base,limits={},{pause}={}){
  limits={...limits,...knotFlags(limits)};
  if(limits.carBubbleRadiusM===0)limits.carBubble=false;
  const ref=scene.trafficNetwork;
  if(!ref || !scene.roadTraffic || !scene.clock)return null;
  if(ref.version!==1)throw Error('Unsupported traffic network.');
  const url=new URL(ref.file,new URL(base,location.href)).href;
  const key=[url,scene.clock.date,scene.transitJunctions?.file,scene.transitJunctions?.sha256,ref.sha256,scene.liveTransit?.file,scene.farTraffic?.table?.sha256,
    limits.carBubbleRadiusM,Boolean(limits.mobileLanes),Boolean(limits.carBubble),Boolean(limits.transitFollow),transitLanesWanted(limits)].join('@');
  if(!loads.has(key)){
    // Start independent downloads together. On touch devices the worker
    // parses the network once and sends back only projected lane geometry.
    const network=fetch(url).then(async response=>{
      if(!response.ok)throw Error('Could not load traffic network ('+response.status+').');
      return response.arrayBuffer();
    });
    // On slow links, fetch the compact demand packet alongside the network.
    // Wait for verified lane paths before inflating and transferring it.
    if (limits.mobileLanes && scene.transitJunctions?.version === 2 && scene.farTraffic?.table?.gzip) {
      prefetchTable(scene.farTraffic.table, new URL(base, location.href));
    }
    const loading=Promise.all([network,shippedSetbacks(scene,base),shippedJunctions(scene,base,limits)])
      .then(async ([bytes,{setbacks,source},shipped])=>{
      let junctions=shipped;
      const laneSequenceInputs={network:ref,timetable:scene.liveTransit?.file};
      if(junctions?.version===2){
        const hash=await networkHash(bytes);
        if(hash!==ref.sha256){
          console.warn('Transit lanes: the downloaded network does not match the lane sequence.');
          junctions=null;
        }
      }
      // A stale or missing v2 sidecar keeps the established traffic and timetable behavior.
      if(limits.carBubbleRadiusM && limits.carBubble && !junctions)return null;
      const currentLimits=scene.transitJunctions?.version===2 && !junctions ? {...limits,carBubble:false} : limits;
      let demand=null;
      if(junctions?.version===2 && scene.farTraffic?.table){
        const table=scene.farTraffic.table;
        try{
          demand=await trafficTable(table,new URL(base,location.href));
        }catch(e){console.warn('Using hourly road estimates',e.message);}
      }
      const shots=new URLSearchParams(location.search).get('shots')==='1';
      const display=!shots && currentLimits.mobileLanes && junctions?.version===2;
      let raw;
      if(!display){
        raw=JSON.parse(new TextDecoder().decode(bytes));
        if(raw.version!==1)throw Error('Unsupported traffic lane network.');
      }
      // Screenshots sample the lane simulation synchronously: a worker reply racing the capture would make
      // vehicle positions differ between two runs of the same build.
      if(shots)return Object.assign(createTrafficState(raw,scene.roadTraffic,scene.clock.date,null,setbacks,{reseedOnBodies:true,limits:currentLimits,junctions,laneSequenceInputs,demand}),{setbacksSource:source});
      const worker=new Worker(new URL('./traffic-worker.js',import.meta.url),{type:'module'});
      try{
        const init={type:'init',display,bytes,profile:scene.roadTraffic,date:scene.clock.date,limits:currentLimits,junctions,laneSequenceInputs,demand};
        worker.postMessage(init,demand?[bytes,demand]:[bytes]);
        if(display){
          raw=await new Promise((resolve,reject)=>{
            const timeout=setTimeout(()=>reject(Error('Traffic network timed out')),20000);
            worker.onerror=e=>{clearTimeout(timeout);reject(Error(e.message));};
            worker.onmessage=({data})=>{
              if(data.type!=='geometry')return;
              clearTimeout(timeout);
              worker.onerror=null;
              resolve(data.geometry);
            };
          });
        }
        // The main thread's own network (the worker builds its copy meanwhile) is built in slices, not in one task of
        // about 100 ms: the same lanes in the same order, and nothing reads it before createTrafficState below.
        const network=display?undefined:await buildNetworkSliced(raw,scene.roadTraffic,scene.clock.date,currentLimits,{pause});
        return Object.assign(createTrafficState(raw,scene.roadTraffic,scene.clock.date,worker,setbacks,{limits:currentLimits,junctions,laneSequenceInputs,network}),{setbacksSource:source});
      }catch(error){worker.terminate();throw error;}
    }).catch(error=>{loads.delete(key);throw error;});
    loads.set(key,loading);
  }
  return loads.get(key);
}

// Transit hold setbacks shipped with the scene as derived data (harness/transit_setbacks.py), used only when they were
// computed for this network and timetable with this calculation. Otherwise (a stale or missing file) the worker
// computes them in its first step, as scenes without the file do, and the page says so in the console; the reason is
// kept as `setbacksSource` for checks. Never fatal.
export function setbackMismatch(scene,ref,file){
  if(ref.version!==1 || ref.algorithm!==SETBACK_VERSION)return 'calculation version '+ref.algorithm+' instead of '+SETBACK_VERSION;
  for(const [key,name] of [['trafficNetwork','lane network'],['liveTransit','timetable']]){
    const expected=scene[key]?.sha256;
    if(ref.inputs?.[key]!==expected)return 'the scene reference was computed for another '+name;
    if(file && file.inputs?.[key]!==expected)return 'the file was computed for another '+name;
  }
  if(file && (file.version!==1 || file.algorithm!==SETBACK_VERSION || !Array.isArray(file.lanes)))return 'the file is of another version';
  return null;
}
// Transit lane paths through junctions (docs/MUNICIPAL.md, stage 1), read at load only and only with
// `?transitLanes=1` or the device profile's `transitLanePath`: no live vehicle ever changes path. Without the flag,
// or without the file, every vehicle drives today's path. Never fatal.
export function transitLanesWanted(limits={}){
  const query=typeof location==='undefined'?'':location.search;
  const flag=new URLSearchParams(query).get('transitLanes');
  return flag!=null ? flag==='1' : Boolean(limits.transitLanePath);
}
// Knot corrections (traffic/knot-corrections): `?busAdmission=1` (a turning bus enters oncoming lanes only with room
// to clear them, transit-admission.js) and `?knotCorrections=1` (both knot corrections; each alone: `?knotSlide=1`,
// a car touching a bus slides along it, and `?knotUnyield=1`, a car in a blocked bus's way stops yielding to it), or
// the device profile's fields of the same names.
// Resolved on the main thread, where the page address is, and passed to the worker in `limits`. Off: today's
// simulation exactly.
export function knotFlags(limits={}){
  const query=typeof location==='undefined'?'':location.search,params=new URLSearchParams(query);
  const flag=(name)=>params.get(name)!=null ? params.get(name)==='1' : Boolean(limits[name]);
  return {busAdmission:flag('busAdmission'),knotCorrections:flag('knotCorrections'),knotSlide:flag('knotSlide'),
    knotUnyield:flag('knotUnyield'),seedOutsideIntent:flag('seedOutsideIntent'),yieldOutsideSweep:flag('yieldOutsideSweep'),
    knotRecovery:flag('knotRecovery'),transitLaneCentre:flag('transitLaneCentre'),carRelease:flag('carRelease'),
    carBubble:flag('carBubble'),transitFollow:flag('transitFollow')};
}
async function networkHash(bytes){
  if(!globalThis.crypto?.subtle)return null;
  try{
    const hash=await crypto.subtle.digest('SHA-256',bytes);
    return Array.from(new Uint8Array(hash),byte=>byte.toString(16).padStart(2,'0')).join('');
  }catch{return null;}
}
async function shippedJunctions(scene,base,limits={}){
  const ref=scene.transitJunctions;
  if(!ref || (ref.version===2 ? !limits.carBubble || !limits.transitFollow : !transitLanesWanted(limits)))return null;
  try{
    const response=await fetch(new URL(ref.file,new URL(base,location.href)).href);
    if(!response.ok){console.warn('Transit junctions: the file could not be loaded ('+response.status+').');return null;}
    const bytes=await response.arrayBuffer();
    if(ref.version===2 && (!ref.sha256 || await networkHash(bytes)!==ref.sha256))return null;
    const file=JSON.parse(new TextDecoder().decode(bytes));
    if(ref.version===2 || file.version===2){
      if(file.version!==2 || ref.version!==2 || !limits.carBubble || !limits.transitFollow)return null;
      const reason=laneSequenceMismatch(file,{network:scene.trafficNetwork,timetable:scene.liveTransit?.file});
      if(reason){console.warn('Transit lanes: '+reason+'.');return null;}
    }
    return file;
  }catch(error){console.warn('Transit junctions: the file could not be read ('+error.message+').');return null;}
}
async function shippedSetbacks(scene,base){
  const ref=scene.transitSetbacks;
  if(!ref)return {setbacks:null,source:'computed: the scene ships no setbacks'};
  const stale=reason=>{
    console.warn('Transit setbacks: '+reason+'; computing them at start instead ('+ref.file+').');
    return {setbacks:null,source:'computed: '+reason};
  };
  const early=setbackMismatch(scene,ref,null);
  if(early)return stale(early);
  try{
    const response=await fetch(new URL(ref.file,new URL(base,location.href)).href);
    if(!response.ok)return stale('the file could not be loaded ('+response.status+')');
    const file=await response.json();
    const reason=setbackMismatch(scene,ref,file);
    return reason ? stale(reason) : {setbacks:{lanes:file.lanes},source:'shipped: '+ref.file};
  }catch(error){return stale('the file could not be read ('+error.message+')');}
}
// reseedOnBodies (screenshot runs): the synchronous world is placed again when the parked display bodies change, so
// with the clock frozen it depends only on the bodies a preset ends with, not on when the fleet-yard tiles arrived.
// `network`: the routing network already built from `raw` with the same profile, date and limits (the sliced build
// above); otherwise it is built here in one call.
export function createTrafficState(raw,profile,date,worker=null,setbacks=null,{reseedOnBodies=false,limits={},junctions=null,laneSequenceInputs,demand=null,network=null}={}){
  const displayOnly=Boolean(worker && limits.mobileLanes && junctions?.version===2);
  const net=network ?? (displayOnly && raw.segments ? displayNetwork(raw,limits) : buildNetwork(raw,profile,date,limits,displayOnly)),models=new WeakMap();
  // Compiled on both threads from the same file, so the drawn and the simulated vehicle drive the same path.
  const lanePaths=junctions?.version===1 ? compileLanePaths(junctions,net) : null;
  const v2=limits.carBubble && limits.transitFollow && junctions?.version===2 ?
    compileLaneSequences(junctions,net,laneSequenceInputs) : null;
  const bubbleLanePaths=v2 && !v2.report.refused ? v2 : null;
  if(bubbleLanePaths && !displayOnly){
    if(demand){
      try{net.farDemand=createFarDemand(decodeFarTable(demand),net);}
      catch(error){console.warn('Using hourly road estimates',error.message);}
    }
    // Mark lane preferences for background traffic only. A short local
    // terminal link with a starting call is reserved for its bus queue.
    const connectors=new Map(junctions.connectors.map(c=>[c.id,c]));
    for(const shape of Object.values(junctions.laneSequences)){
      if(!Array.isArray(shape?.pieces) || !Array.isArray(shape.stops))continue;
      for(const [kind,id,to] of shape.pieces){
        for(const lane of kind==='conn'?[connectors.get(id)?.from,connectors.get(id)?.to]:[id,to]){
          if(net.lanes.has(lane))net.lanes.get(lane).served=true;
        }
      }
      for(const s of shape.stops)if(s.stopSeq===0){
        const p=shape.pieces.find(v=>v[5]<=s.shapeM && v[6]>=s.shapeM);
        if(!p)continue;
        for(const id of p[0]==='conn'?[connectors.get(p[1])?.from,connectors.get(p[1])?.to]:[p[1]]){
          const l=net.lanes.get(id);
          if(!l)continue;
          for(const lane of [l,...l.siblings])if(lane.length<45)lane.terminalApproach=true;
        }
      }
    }
  }
  const bubbleStep=limits.mobileLanes?60:25;
  const radius=limits.carBubble ? limits.carBubbleRadiusM??600 : 0;
  const geometry=raw.coverage?.map(c=>c.bbox)??[raw.bbox];
  const covered=([x,y])=>geometry.some(([w,s,e,n])=>x>=w && x<=e && y>=s && y<=n);
  let leaders=()=>[],displayRows=[];
  function makeDrivers(){
    return createDrivers(net,leaders,()=>displayRows,{transit:followTransit});
  }
  // carBubble + transitFollow: the bubble's transit is the timetable vehicle of transit-follow.js (never lane-simulated).
  let followTransit=undefined;
  // Live delays (seconds, by trip id) of the trips a fresh feed reports: the bubble's transit runs them late, so cars
  // queue behind the vehicle the view draws. Empty when the feed expires: the timetable again, with the same cars.
  const liveDelays=new Map();
  function setLiveDelays(entries){
    if(worker){worker.postMessage({type:'live',delays:entries});return;}
    liveDelays.clear();
    for(const [id,delay] of entries)if(Number.isFinite(delay) && delay)liveDelays.set(id,delay);
  }
  let local=worker?null:makeDrivers();
  let localSample=null,localRevision=0,sent=null,timeLapse=false,requested=null;
  let localCarsTime=NaN,localCarsDrivers=null,localCars=[],bubbleCenter=null,viewCenter=null;
  let boundary=null;
  function setBubble(center){
    if(!radius)return;
    // Keep the worker's coarse updates, but move the visible handover
    // with the camera. A 60 m step can hide a passing car for a few frames.
    const at=viewCenter=net.project(center);
    if(bubbleCenter && Math.hypot(at[0]-bubbleCenter[0],at[1]-bubbleCenter[1])<bubbleStep)return;
    bubbleCenter=at;
    boundary=boundaryLanes(net.lanes,at,radius,bubbleStep);
    if(worker)worker.postMessage({type:'bubble',center});
    else{local.setBubble(center,radius);localCarsTime=NaN;}
  }
  function flowDistance(xy,dx,dz){
    if(!boundary)return bubbleDistance(xy);
    const [x,z]=net.project(xy);
    const owned=boundary(x,z,dx,dz);
    if(owned==null)return bubbleDistance(xy);
    const d=Math.hypot(x-viewCenter[0],z-viewCenter[1])-radius;
    return (owned?-1:1)*Math.max(.001,Math.abs(d));
  }
  function bubbleDistance(xy){
    if(!viewCenter || !covered(xy))return Infinity;
    const [x,z]=net.project(xy);
    return Math.hypot(x-viewCenter[0],z-viewCenter[1])-radius;
  }
  // Worker mode: packed snapshots at simulation ticks, interpolated here on every frame (traffic-frames.js).
  const frames=worker?createTrafficFrames(net,{bubbleTransit:Boolean(bubbleLanePaths),recycle:buffers=>worker.postMessage({type:'recycle',buffers},buffers)}):null;
  // The time the view shows, sent to the worker (it runs two steps ahead). A jump back or of more than 30 s is a
  // seek; at 600x and more the view draws the time-lapse estimate and the worker is left idle.
  let lastSpeed=null;
  function request(seconds,speed=1){
    requested=seconds;
    timeLapse=speed>=600;
    // A speed change (or pause) while the shown time lags far behind, as after fast playback on a slow device:
    // place the world at the clock once instead of catching up for minutes.
    const lagging=worker && speed!==lastSpeed && lastSpeed!==null && frames.time!==undefined && seconds-frames.time>30;
    lastSpeed=speed;
    if(!worker || timeLapse)return;
    if(seconds===sent && !lagging){frames.advance(seconds);return;}
    const seek=sent===null || seconds<sent || seconds-sent>30 || lagging;
    if(seek && sent!==null)frames.seek(seconds);
    sent=seconds;
    worker.postMessage({type:'target',seconds,seek});
    frames.advance(seconds);
  }
  // Trips the lane simulation runs (the timetable part for the lane network): the view draws them only on the
  // simulation's timeline, never on the bare schedule (transit-street.js).
  let networkTrips=new Set();
  function attachService(service,models,shipped=setbacks,movement={}){
    setbacks=shipped;
    const part=networkService(service,net);
    // Keep complete blocks. A trip that leaves the lane network may turn
    // around outside it before returning on the same physical bus.
    if(bubbleLanePaths){
      bubbleLanePaths.setStops(service.patterns);
      const blocks=new Set(part.trips.filter(t=>t.length>6).map(t=>t[6]));
      part.trips=service.trips.filter(t=>blocks.has(t[6]) || Object.hasOwn(part.shapes,service.patterns[t[4]].shape));
      for(const t of part.trips){
        const id=service.patterns[t[4]].shape;
        part.shapes[id]=service.shapes[id];
      }
      part.stops=service.stops;
    }
    networkTrips=new Set(part.trips.map(trip=>trip[0]));
    if(worker){
      worker.postMessage({type:'service',service:net.limits?.carBubble && net.limits?.transitFollow ?
        {...part,stops:service.stops} : part,models,setbacks,movement});
      return;
    }
    // With precomputed setbacks the bubble's own timeline supplies all
    // poses. Avoid building a second route planner just to look up offsets.
    if(bubbleLanePaths && setbacks && !limits.yieldOutsideSweep && !limits.seedOutsideIntent){
      leaders=Object.assign(()=>[],{holdSetback:shippedTransitSetback(setbacks)});
    }else leaders=scheduledLeaders(bubbleLanePaths?part:service,models,{net,covered,transitLeg,maxLegDelay:Infinity,setbacks,lanePaths});
    if(net.limits?.carBubble && net.limits?.transitFollow)
      followTransit=createFollowTransit(followIndex(liveShiftedIndex(serviceIndex(bubbleLanePaths?part:service,null,models),liveDelays),{...movement,warmUp:false,sliceMs:0}),net,
        {carsLead:net.limits?.bubbleBusHeld!==false,aheadSeconds:net.limits?.bubbleSweepS??8,laneSequences:bubbleLanePaths});
    local=makeDrivers();localSample=null;
    if(bubbleCenter)local.setBubble(net.unproject(...bubbleCenter),radius);
  }
  // Parked display vehicles (the fleet yard) appear and go with tile streaming. The drivers read them on every
  // step, so the world keeps running instead of being re-seeded (no camera-dependent restart).
  function setDisplayBodies(groups){
    if(worker){worker.postMessage({type:'obstacles',groups});return;}
    displayRows=groups.flatMap(bodies=>laneOccupancy(net,bodies));
    if(reseedOnBodies && local){
      local=makeDrivers();localSample=null;localCarsTime=NaN;localRevision++;
      if(bubbleCenter)local.setBubble(net.unproject(...bubbleCenter),radius);
    }
  }
  if(worker)worker.onmessage=({data})=>{if(data.type==='snapshot')frames.receive(data,lastSpeed>0);};
  function crossingRoute(shape,lo,hi,vehicleLength){
    let routes=models.get(shape);
    if(!routes)models.set(shape,routes=new Map());
    const key=lo+'/'+hi+'/'+vehicleLength;
    if(routes.has(key))return routes.get(key);
    const length=hi-lo,steps=clamp(Math.ceil(length/20),2,200);
    let matches=0,previous=null;
    const events=[],seen=new Set();
    for(let i=0;i<=steps;i++){
      const m=lo+length*i/steps,xy=pointAlong(shape,m),hit=covered(xy)?net.snap(xy,xy[2],18):null;
      if(hit){
        matches++;
        const lane=hit.lane,remaining=lane.length-hit.m;
        if(lane!==previous && (lane.signal || lane.controls.length || lane.crossings.length)){
          // Project the front bumper's stop line onto the scheduled shape.
          const f=(m-lo+remaining-stopInset(lane,vehicleLength))/length;
          if(f>0 && f<1 && !seen.has(lane.signal?.id??lane.to)){
            events.push({f,lane});seen.add(lane.signal?.id??lane.to);
          }
        }
        previous=lane;
      }
    }
    const route=matches>steps*.60?events.sort((a,b)=>a.f-b.f):null;
    routes.set(key,route);return route;
  }
  const typicalWait=new Map();
  function releaseDelay(lane,t){
    if(net.lamp(lane,t)==null){
      let delay=lane.controls.some(c=>c.kind==='stop')?2:lane.controls.some(c=>c.kind==='yield')?1+3*net.laneDemand(lane,t):0;
      while(lane.crossings.some(c=>net.pedestrian(c,t+delay)!=null))delay+=.5;
      return delay;
    }
    return net.queues.passage(lane,t).delay;
  }
  function expectedWait(lane,t){
    const hour=Math.floor(t/3600),key=lane.id+'/'+hour;
    if(!typicalWait.has(key)){
      const sample=1800+hour*3600;let total=0,n=0;
      // Uniform arrivals in a representative five-minute window. The estimate
      // is shared by trips; red time already allowed by GTFS is paid only once.
      for(let d=0;d<300;d+=23){
        const w=releaseDelay(lane,sample+d);
        if(Number.isFinite(w)){total+=w;n++;}
      }
      typicalWait.set(key,n?total/n:0);
    }
    return typicalWait.get(key);
  }
  function transitLeg(from,to,start,scheduled,ctx){
    if(!ctx?.shape || ctx.toMeter<=ctx.fromMeter || (!covered(from)&&!covered(to)))return {duration:scheduled,matched:false};
    const route=crossingRoute(ctx.shape,ctx.fromMeter,ctx.toMeter,ctx.vehicleLength??12);
    if(!route)return {duration:scheduled,matched:false};
    const expected=route.reduce((sum,e)=>sum+expectedWait(e.lane,start+e.f*scheduled),0);
    const length=ctx.toMeter-ctx.fromMeter;
    // The posted interval already includes normal intersection and boarding
    // time. Respect a physical running-time floor when recovering a late trip.
    const physicalMinimum=length/13.9+Math.min(5,scheduled*.12);
    const moving=Math.max(1,Math.min(scheduled,Math.max(physicalMinimum,scheduled-expected)));
    let wait=0;
    const stops=[];
    for(const {lane,f} of route){
      const arrival=start+moving*f+wait;
      const delay=releaseDelay(lane,arrival);
      if(delay){
        // The bus waits at the back of the approach queue. It covers the remaining
        // distance as that queue discharges, and clears the stop line in its slot.
        const tail=net.lamp(lane,arrival)==null?0:net.queues.passage(lane,arrival).tailMetres;
        const stopF=Math.max(stops.at(-1)?.f??0,f-tail/length);
        const reached=moving*stopF+wait;
        stops.push({f:stopF,arrival:reached,departure:reached+delay});
        wait+=delay;
        if(!Number.isFinite(wait))break;
      }
    }
    function progress(elapsed){
      let previous=0,departure=0;
      const travel=(end,until)=>{
        const duration=until-departure;
        if(duration<=0)return end;
        const u=clamp((elapsed-departure)/duration,0,1);
        const ramp=Math.min(.18,3/duration);
        const distance=u<ramp?u*u/(2*ramp):u>1-ramp?1-ramp-(1-u)**2/(2*ramp):u-ramp/2;
        return previous+(end-previous)*distance/(1-ramp);
      };
      for(const s of stops){
        if(elapsed<s.arrival)return travel(s.f,s.arrival);
        if(elapsed<s.departure)return s.f;
        previous=s.f;departure=s.departure;
      }
      return travel(1,moving+wait);
    }
    const indicator=elapsed=>{
      const f=progress(elapsed),meter=ctx.fromMeter+(ctx.toMeter-ctx.fromMeter)*f;
      const before=pointAlong(ctx.shape,meter-1)[2],after=pointAlong(ctx.shape,Math.min(ctx.toMeter,meter+13))[2];
      const delta=Math.atan2(Math.sin(after-before),Math.cos(after-before));
      if(Math.abs(delta)>.42)return delta>0?'left':'right';
      return null;
    };
    return {duration:moving+wait,matched:true,progress,indicator};
  }
  function displayTime(center,seconds){
    if(!worker || timeLapse)return seconds;
    // Called with the clock time (road-traffic, transit and the Survey atlas, in any order within a frame).
    frames.advance(seconds);
    return frames.displayTime(seconds)??seconds;
  }
  // Every car of the lane network at the shown time: the whole network, independent of the camera (callers
  // choose what to draw). Worker mode: objects reused from frame to frame (x, z in the network metre frame).
  function carsAt(seconds,speed=1){
    request(seconds,speed);
    if(worker)return frames.carsAt(seconds);
    if(seconds===localCarsTime && local===localCarsDrivers)return localCars;
    const cars=local.poses([net.unproject(0,0)[0],net.unproject(0,0)[1]],Infinity,seconds,Infinity,speed===60);
    localSample=local.transitFrame(seconds);
    // A new revision only when the shown state changed (a paused clock leaves the layers idle).
    localRevision++;localCarsTime=seconds;localCarsDrivers=local;localCars=cars;
    return cars;
  }
  // Survey street atlas and Node checks: the cars within `radius` of `center`, nearest first.
  function carsForView(center,radius,seconds,limit,fastPlayback=false){
    if(!worker){
      const cars=local.poses(center,radius,seconds,limit,fastPlayback);
      localSample=local.transitFrame(seconds);
      if(seconds!==localCarsTime){localRevision++;localCarsTime=NaN;}
      return cars;
    }
    const [cx,cz]=net.project(center),result=[];
    for(const car of carsAt(seconds,fastPlayback?60:1)){
      const dist=(car.x-cx)**2+(car.z-cz)**2;
      if(dist<=radius**2)result.push({id:car.id,lane:car.lane,m:car.m,xy:net.unproject(car.x,car.z),dx:car.dx,dz:car.dz,
        speed:car.speed,braking:car.braking,length:car.length,width:car.width,indicator:car.indicator,deck:car.deck,
        changingLane:car.changingLane,dist});
    }
    return result.sort((a,b)=>a.dist-b.dist).slice(0,limit);
  }
  function transitFrameFor(seconds){
    if(worker)return timeLapse?null:frames.transitFrame(seconds??requested);
    if(Number.isFinite(seconds) && localSample?.time!==seconds)
      localSample=local.transitFrame(seconds);
    return localSample;
  }
  function transitPose(id,seconds){
    if(worker)return timeLapse?null:frames.transitPose(id,seconds);
    const observed=transitFrameFor(seconds);
    if(!observed || Math.abs(observed.time-seconds)>.5)return null;
    return observed.poses.get(id)??null;
  }
  function walkers(center,radius,t,identified=false){
    const [x,z]=net.project(center),result=[];
    if(displayOnly){
      for(const person of frames.street(t)?.people??[]){
        const [px,pz]=net.project(person.xy);
        if((px-x)**2+(pz-z)**2<=radius**2)result.push(identified?person:person.xy);
      }
      return result;
    }
    const near=net.near(x,z,radius);
    const visited=new Set();
    for(const l of near)for(const c of l.crossings){
      if(visited.has(c.id))continue;visited.add(c.id);
      const f=net.pedestrian(c,t);if(f==null)continue;
      const p=net.project(c.xy);
      if(Math.hypot(p[0]-x,p[1]-z)>radius)continue;
      const a=c.paths[0].parts.at(-1),d=(f-.5)*clamp(Number(c.widthM)||9,4,22);
      const xy = net.unproject(p[0]-a.dz*d,p[1]+a.dx*d);
      result.push(identified ? {id:c.id,xy} : xy);
    }
    return result;
  }
  return {net,covered,coverage:geometry,transitLeg,lanePaths,attachService,setLiveDelays,setDisplayBodies,carsAt,carsForView,request,displayTime,walkers,transitPose,
    headAspect:displayOnly?(id,t)=>frames.street(t)?.heads[id]??null:net.headAspect,
    dispose:()=>worker?.terminate(),
    get transitFrame(){return transitFrameFor();},
    runsTrip:id=>!bubbleLanePaths && networkTrips.has(id),frames,bubbleLanePaths,
    setBubble:radius ? setBubble : null,inBubble:radius ? xy=>bubbleDistance(xy)<=0 : null,
    bubbleDistance:radius ? bubbleDistance : null,flowDistance,bubbleStep,
    get drivers(){return local;},get leaders(){return leaders;},get coupled(){return worker?frames.ready:true;},
    get revision(){return worker?frames.revision:localRevision;},
    get sampledSeconds(){return worker?frames.time:requested;},
    // Conservative bound for candidate-trip indexing, independent of rendering.
    maxLegDelay:Infinity};
}

// A worker owns each whole link by the midpoint of its middle part
// (traffic-drivers.setBubble). Using a circle for the other simulation
// duplicates half of a long link or leaves the other half without demand.
// Rebuild only the boundary strip when the worker moves its centre.
export function boundaryLanes(lanes,[cx,cz],radius,step){
  const cells=new Map(),cell=32, key=(x,z)=>x*65536+z;
  for(const lane of lanes.values()){
    if(lane.privateTraffic===false || !lane.length)continue;
    let mx,mz;
    // On the phone, read the packed midpoint without materialising all
    // of the network's lazy DisplayLane.parts arrays.
    if(lane.segments){
      const a=lane.segments,i=lane.start+6*Math.floor((lane.end-lane.start)/12);
      mx=a[i]+a[i+2]*a[i+5]/2;
      mz=a[i+1]+a[i+3]*a[i+5]/2;
    }else{
      const mid=lane.parts[lane.parts.length>>1];
      mx=mid.x+mid.dx*mid.length/2;
      mz=mid.z+mid.dz*mid.length/2;
    }
    const dist=Math.hypot(mx-cx,mz-cz);
    if(Math.abs(dist-radius)>lane.length+step+6)continue;
    for(const p of lane.parts){
      const offset=lane.offsetM??0,x=p.x-p.dz*offset,z=p.z+p.dx*offset;
      const ex=x+p.dx*p.length,ez=z+p.dz*p.length;
      const item={x,z,p,owned:dist<=radius};
      for(let i=Math.floor((Math.min(x,ex)-3)/cell);i<=Math.floor((Math.max(x,ex)+3)/cell);i++)
        for(let j=Math.floor((Math.min(z,ez)-3)/cell);j<=Math.floor((Math.max(z,ez)+3)/cell);j++){
          const k=key(i,j);let list=cells.get(k);
          if(!list)cells.set(k,list=[]);
          list.push(item);
        }
    }
  }
  return (x,z,dx,dz)=>{
    const entries=cells.get(key(Math.floor(x/cell),Math.floor(z/cell)));
    if(!entries)return null;
    let closest=2.5,owned=null;
    for(const e of entries){
      const {p}=e;
      if(p.dx*dx+p.dz*dz<.85)continue;
      const a=x-e.x,b=z-e.z,m=a*p.dx+b*p.dz;
      if(m<0 || m>p.length)continue;
      const offset=Math.abs(a*p.dz-b*p.dx);
      if(offset<closest){closest=offset;owned=e.owned;}
    }
    return owned;
  };
}
