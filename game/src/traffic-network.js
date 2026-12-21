import {queueService} from './traffic-queues.js';
// Planar distances in metres; z grows south. Source coordinates remain WGS84.
import {trafficClock} from './road-flow.js';
import {makeController, matchHead, signalHeadAspect} from './traffic-signals.js';

function hashText(text, initial = 2166136261) {
  let n = initial;
  // As `for (const c of text) n = Math.imul(n ^ c.charCodeAt(0), ...)`, without an iterator and a string per
  // character (called for every detector and walk call of every signal second): a surrogate pair counts once, by
  // its high half.
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    n = Math.imul(n ^ code, 16777619);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < s.length) {
      const low = s.charCodeAt(i + 1);
      if (low >= 0xDC00 && low <= 0xDFFF) i++;
    }
  }
  return n;
}
export function fraction(key, initial) {
  let n = hashText(key, initial);
  n=Math.imul(n^(n>>>16),0x45d9f3b);
  return ((n^(n>>>16))>>>0)/4294967296;
}
// Return the vehicle centre's offset before the junction or crossing edge.
export function stopInset(lane, length) {
  const nearEdge=Math.max(lane.junctionInset??0,lane.crossings?.length?1.65:0);
  return length/2+.6+nearEdge;
}
export const clamp=(n,lo,hi)=>Math.max(lo,Math.min(n,hi));
const cellSize=80;
const bucket=(x,z)=>Math.floor(x/cellSize)+','+Math.floor(z/cellSize);
function append(map,key,value) {
  let list=map.get(key);
  if (!list) map.set(key,list=[]);
  list.push(value);
}
export function sampleLane(lane,m,offset=lane.offsetM) {
  let lo=0,hi=lane.parts.length;
  while(lo+1<hi){const j=(lo+hi)>>1;if(lane.parts[j].at<=m)lo=j;else hi=j;}
  const p=lane.parts[lo], d=clamp(m-p.at,0,p.length);
  return {x:p.x+d*p.dx-offset*p.dz,z:p.z+d*p.dz+offset*p.dx,dx:p.dx,dz:p.dz};
}
const halfLane=1.6;
const stopControl=lane=>Boolean(lane.signal || lane.crossings.length ||
  lane.controls.some(control=>control.kind==='stop' || control.kind==='yield'));

function roadEdgeInset(approach,branches){
  const a=sampleLane(approach,approach.length);
  let inset=0;
  for(const {lane,entering} of branches){
    if(lane===approach || lane.way===approach.way)continue;
    const sameDeck=approach.deck && approach.deck===lane.deck;
    if(!sameDeck && (lane.layer??0)!==(approach.layer??0) &&
        (entering?lane.to:lane.from)!==approach.to)continue;
    const b=sampleLane(lane,entering?lane.length:0);
    const cross=a.dx*b.dz-a.dz*b.dx;
    if(Math.abs(cross)<.34)continue;
    // The full carriageway is the union of each mapped, offset lane.
    // Intersect its near edge with the incoming lane's approach tangent.
    const deltaX=b.x-a.x,deltaZ=b.z-a.z;
    const along=(deltaX*b.dz-deltaZ*b.dx)/cross;
    const adjacent=lane.siblings.map(other=>Math.abs(other.offsetM-lane.offsetM)).filter(gap=>gap>1);
    const width=Number.isFinite(lane.laneWidthM)?lane.laneWidthM/2:
      adjacent.length?clamp(Math.min(...adjacent)/2,1.2,2.4):halfLane;
    const centerOnBranch=(deltaX*a.dz-deltaZ*a.dx)/cross;
    const extent=(width+1)/Math.abs(cross);
    // Offset lanes end separately at OSM's common node. Include the
    // short paved continuation through the centre of the intersection.
    const shared=(entering?lane.to:lane.from)===approach.to;
    const endTolerance=shared?12:3;
    if(entering ? centerOnBranch < -lane.length-extent || centerOnBranch > endTolerance
      : centerOnBranch < -endTolerance || centerOnBranch > lane.length+extent)continue;
    const edge=-along+width/Math.abs(cross);
    if(edge>0 && edge<=20)inset=Math.max(inset,edge);
  }
  return Math.min(inset,Math.max(0,approach.length-4));
}

const rank={motorway:5,trunk:5,primary:4,secondary:3,tertiary:2,residential:1};
function projection([west,south,east,north]){
  const mx=111320*Math.cos((south+north)*Math.PI/360), mz=111132;
  const project=([lon,lat])=>[(lon-west)*mx,(north-lat)*mz];
  const unproject=(x,z)=>[west+x/mx,north-z/mz];
  return {project,unproject};
}

// Keep doubles and the worker's lane order. Only lanes sampled by a vehicle
// need JS objects for individual segments on the display thread.
export function packDisplayNetwork(net){
  let count=0;
  for(const lane of net.lanes.values())count+=lane.parts.length;
  const segments=new Float64Array(count*6), rows=[];
  let end=0;
  for(const lane of net.lanes.values()){
    const {id,from,to,lengthM,deck,deck_outline_id,layer,bridge,tunnel,offsetM,length}=lane;
    for(const p of lane.parts){
      segments[end++]=p.x;segments[end++]=p.z;
      segments[end++]=p.dx;segments[end++]=p.dz;
      segments[end++]=p.at;segments[end++]=p.length;
    }
    rows.push([id,from,to,lengthM,deck,deck_outline_id,layer,bridge,tunnel,offsetM,length,end]);
  }
  return {bbox:net.raw.bbox,coverage:net.raw.coverage,rows,segments};
}
class DisplayLane {
  constructor(row,segments,start){
    [this.id,this.from,this.to,this.lengthM,this.deck,this.deck_outline_id,this.layer,this.bridge,
      this.tunnel,this.offsetM,this.length,this.end]=row;
    this.start=start;
    this.segments=segments;
  }
  get parts(){
    const a=this.segments, parts=[];
    for(let i=this.start;i<this.end;i+=6)
      parts.push({x:a[i],z:a[i+1],dx:a[i+2],dz:a[i+3],at:a[i+4],length:a[i+5]});
    Object.defineProperty(this,'parts',{value:parts});
    return parts;
  }
}
export function displayNetwork({bbox,coverage,rows,segments},limits){
  const lanes=new Map();
  let start=0;
  for(const row of rows){
    const lane=new DisplayLane(row,segments,start);
    lanes.set(lane.id,lane);
    start=lane.end;
  }
  return {lanes,...projection(bbox),limits,raw:{bbox,coverage}};
}
// The build is a generator, so the viewer can run it in slices on the frames of the start-up (buildNetworkSliced)
// while the worker and every synchronous caller (tests, screenshot runs) run it to the end in one call
// (buildNetwork). It yields between units of a few hundred microseconds and never reads anything outside its
// arguments, so the same input gives the same network, in the same order, however it is sliced.
export function buildNetwork(raw,profile,date,limits={},geometryOnly=false){
  const steps=buildNetworkSteps(raw,profile,date,limits,geometryOnly);
  for(let step=steps.next();;step=steps.next())if(step.done)return step.value;
}
// Runs the build in slices of about `sliceMs`, calling `pause()` between them (a frame, a timer in tests).
export async function buildNetworkSliced(raw,profile,date,limits={},{pause=()=>new Promise(resolve=>setTimeout(resolve,0)),sliceMs=8}={}){
  const steps=buildNetworkSteps(raw,profile,date,limits,false);
  let slice=performance.now();
  for(;;){
    const step=steps.next();
    if(step.done)return step.value;
    if(performance.now()-slice>=sliceMs){await pause();slice=performance.now();}
  }
}
function* buildNetworkSteps(raw,profile,date,limits={},geometryOnly=false){
  const {project,unproject}=projection(raw.bbox);
  const lanes=new Map(), cells=new Map(), signals=new Map(), siblings=new Map(), constraints=new Map(),
    endpoints=new Map();
  const clock=trafficClock(profile,date);
  let work=0;
  for(const src of raw.lanes){
    if((++work&63)===0)yield;
    const points=src.coordinates.map(project),parts=[];
    let length=0;
    for(let i=1;i<points.length;i++){
      const [x,z]=points[i-1],[u,v]=points[i],len=Math.hypot(u-x,v-z);
      if(len<.02)continue;
      parts.push({x,z,dx:(u-x)/len,dz:(v-z)/len,at:length,length:len});length+=len;
    }
    if(!length)continue;
    // Phone rendering needs the same lane order and metre geometry for
    // interpolation, but only the worker needs a routing graph.
    if(geometryOnly){
      const {id,from,to,lengthM,deck,deck_outline_id,layer,bridge,tunnel,offsetM=0}=src;
      lanes.set(id,{id,from,to,lengthM,deck,deck_outline_id,layer,bridge,tunnel,offsetM,length,parts});
      continue;
    }
    const {coordinates,...fields}=src;  // the polyline lives on as `parts`
    // Every field set later (demand, signals, detectors, junction insets) is declared here, unset, in one order: a
    // lane that gained them one by one fell into V8's dictionary mode, about 1.4 KB a lane and a hash lookup for
    // every field read (REPORT.md section 25). Unset reads as before; no code tests for the keys' presence.
    const lane={...fields,offsetM:src.offsetM??0,length,parts,next:[],incoming:[],crossings:[],
      load:rank[src.highway?.replace(/_link$/,'')]??1,controls:[],siblings:undefined,privateTraffic:undefined,
      accessOnly:undefined,demandScale:undefined,soleExit:undefined,destinationSteps:undefined,outboundSteps:undefined,
      exitSteps:undefined,detector:undefined,detectorDistance:undefined,junctionInset:undefined,signalId:undefined,
      approach:undefined,signal:undefined,signalRoots:undefined};
    lanes.set(lane.id,lane);
    append(endpoints,lane.from,{lane,entering:false});
    append(endpoints,lane.to,{lane,entering:true});
    const visited=new Set();
    for(const p of parts)for(let i=0;i<=Math.ceil(p.length/30);i++){
      const d=Math.min(i*30,p.length),key=bucket(p.x+p.dx*d,p.z+p.dz*d);
      if(!visited.has(key)){append(cells,key,lane);visited.add(key);}
    }
    append(siblings,lane.from+'/'+lane.to,lane);
  }
  if(geometryOnly)return {lanes,project,unproject,limits,raw:{bbox:raw.bbox,coverage:raw.coverage}};
  yield;
  for(const lane of lanes.values()){
    if((++work&255)===0)yield;
    lane.siblings=siblings.get(lane.from+'/'+lane.to)
      .filter(l=>l.way===lane.way && l!==lane && !l.transit && Math.abs(l.order-lane.order)===1);
  }
  function near(x,z,radius){
    const found=new Set();
    for(let u=Math.floor((x-radius)/cellSize);u<=Math.floor((x+radius)/cellSize);u++)
      for(let v=Math.floor((z-radius)/cellSize);v<=Math.floor((z+radius)/cellSize);v++)
        for(const lane of cells.get(u+','+v)??[])found.add(lane);
    return found;
  }
  function snap(xy,yaw,range=20){
    const [x,z]=project(xy); let best,score=range;
    for(const lane of near(x,z,range))for(const p of lane.parts){
      const align=Number.isFinite(yaw)?Math.cos(yaw)*p.dx-Math.sin(yaw)*p.dz:1;
      if(align<.45)continue;
      const rx=x-p.x+lane.offsetM*p.dz,rz=z-p.z-lane.offsetM*p.dx;
      const along=clamp(rx*p.dx+rz*p.dz,0,p.length);
      const error=Math.hypot(rx-along*p.dx,rz-along*p.dz)+8*(1-align);
      if(error<score){score=error;best={lane,m:p.at+along,distance:error};}
    }
    return best;
  }
  // Attribute a counter to lanes along its directed measured polyline, leaving other
  // streets on the city reference curve. Nearby parallel carriageways require alignment.
  for(const detector of profile.detectors??[]){
    for(const path of detector.travelPaths??[]){
      for(let i=1;i<path.length;i++){
        const a=project(path[i-1]),b=project(path[i]),dx=b[0]-a[0],dz=b[1]-a[1];
        const length=Math.hypot(dx,dz);if(length<1)continue;
        const yaw=Math.atan2(-dz,dx);
        yield;
        for(let d=0;d<=length;d+=8){
          const hit=snap(unproject(a[0]+dx*d/length,a[1]+dz*d/length),yaw,13);
          if(!hit)continue;
          for(const direction of [hit.lane,...hit.lane.siblings]){
            if(direction.detectorDistance==null || hit.distance<direction.detectorDistance){
              direction.detector=detector;direction.detectorDistance=hit.distance;
            }
          }
        }
      }
    }
  }
  const firstDay=(new Date(date+'T00:00:00Z').getUTCDay()+6)%7;
  function laneDemand(lane,time){
    if(!lane.detector)return clock.level(time);
    const h=Math.floor(time/3600), day=(firstDay+Math.floor(h/24))%7;
    return lane.detector.weekly[(day+7)%7][(h%24+24)%24]??clock.level(time);
  }
  yield;
  for(const m of raw.movements){
    if((++work&1023)===0)yield;
    const a=lanes.get(m.from),b=lanes.get(m.to);
    if(a&&b){a.next.push({lane:b,turn:m.turn});b.incoming.push(a);}
  }
  for(const rule of raw.turnRestrictions??[]){
    if(rule.via==null && rule.ways.length>2)append(constraints,rule.ways.at(-2),rule);
  }
  const crossings=new Map();
  yield;
  for(const c of raw.crossings??[]){
    if((++work&255)===0)yield;
    const paths=c.lanes.map(k=>lanes.get(k)).filter(Boolean);
    if(!paths.length)continue;
    const crossing={...c,paths,offset:fraction(c.id)*67};
    for(const l of paths)l.crossings.push(crossing);
    crossings.set(c.id,crossing);
  }
  const heads = new Map(), controlById = new Map();
  yield;
  for (const control of raw.controls ?? []) {
    if ((++work & 511) === 0) yield;
    controlById.set(control.id, control);
    if (control.kind === 'signalHead') continue;
    const paths = control.lanes.map(id => lanes.get(id)).filter(Boolean);
    for (const lane of paths) {
      lane.controls.push(control);
      if (control.kind !== 'signal') continue;
      const id = control.controller ?? lane.to;
      if (!signals.has(id)) signals.set(id, new Set());
      signals.get(id).add(lane);
      lane.signalId = id;
    }
  }
  yield;
  for (const [id, controlled] of signals) {
    if ((++work & 7) === 0) yield;
    const paths = [...controlled];
    const crosswalks = [...new Set(paths.flatMap(lane => lane.crossings))];
    const controller = makeController({
      id, paths, crosswalks, clock, fraction,
      detectorStream: prefix => { const seed = hashText(prefix); return t => fraction(t, seed); },
      shortCycle: Boolean(limits.carBubble), profile: laneDemand, plan: raw.signalPlans?.[id], maxWindows: limits.signalWindows ?? undefined,
    });
    signals.set(id, controller);
    for (const lane of paths) lane.signal = controller;
  }
  yield;
  for(const lane of lanes.values()){
    if((++work&63)===0)yield;
    // A close upstream movement may have to meter a downstream pocket
    // whose controlled stop line would leave a vehicle in the crossing.
    const shortControls=lane.next.map(move=>move.lane).filter(next=>next.length<20 && stopControl(next));
    if(!lane.next.length || !stopControl(lane) && !shortControls.length)continue;
    const branches=new Set(endpoints.get(lane.to));
    const a=sampleLane(lane,lane.length);
    // A divided intersection can have another leg just beyond the
    // shared node. Include nearby endpoints on the same controller.
    const peers=new Set([...(lane.signal?.paths??[]),
      ...shortControls.flatMap(next=>next.signal?.paths??[])]);
    for(const peer of peers){
      if(peer.to===lane.to)continue;
      const b=sampleLane(peer,peer.length);
      if(Math.hypot(a.x-b.x,a.z-b.z)>12)continue;
      for(const branch of endpoints.get(peer.to)??[])branches.add(branch);
    }
    lane.junctionInset=roadEdgeInset(lane,branches);
  }
  yield;
  for (const head of controlById.values()) {
    if ((++work & 15) === 0) yield;
    if (head.kind !== 'signalHead') continue;
    const regulator = controlById.get(head.control);
    const controller = signals.get(regulator?.controller ?? head.controller) ??
      regulator?.lanes.map(id => lanes.get(id)?.signal).find(Boolean);
    let match = matchHead(head, controller, crossings.values(), project);
    if (!match && !controller && Number.isFinite(head.bearing)) {
      const [x, z] = project(head.xy);
      const candidates = new Set([...near(x, z, 45)].map(lane => lane.signal).filter(Boolean));
      const matches = [...candidates].map(candidate => matchHead(head, candidate, crossings.values(), project))
        .filter(Boolean);
      if (matches.length === 1) match = matches[0];
    }
    heads.set(head.id, match);
  }
  function lamp(lane, time) {
    return lane?.signal?.aspect(lane, time) ?? null;
  }
  function pedestrian(crossing, time) {
    const signal = crossing.paths.find(lane => lane.signal)?.signal;
    if (signal && signal.mode !== 'off' && signal.mode !== 'flashing') return signal.walk(crossing, time);
    const window = Math.floor((time + crossing.offset) / 67);
    const start = window * 67 - crossing.offset;
    const phase = time - start;
    const load = Math.max(...crossing.paths.map(lane => lane.load));
    const rate = Math.min(.95, (.06 + .8 * clock.level(start)) * (.55 + .1 * load));
    const called = fraction(crossing.id + '/uncontrolled/' + window) < rate;
    return called && phase < 7 ? phase / 7 : null;
  }
  function headAspect(id, time) {
    return signalHeadAspect(heads.get(id), time);
  }
  // Only the parts of the input read after the build (coverage, platforms for stop curbs, controls for checks):
  // the rest is copied into the lanes, crossings and controllers above (REPORT.md section 13).
  const kept={version:raw.version,bbox:raw.bbox,coverage:raw.coverage,platforms:raw.platforms,controls:raw.controls};
  const network={lanes,crossings,heads,clock,laneDemand,profile,raw:kept,project,unproject,near,snap,lamp,headAspect,pedestrian,constraints,limits};
  network.historySize=Math.max(2,...(raw.turnRestrictions??[]).map(r=>r.ways.length));
  network.queues=queueService(network);
  return network;
}
