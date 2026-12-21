// SPDX-License-Identifier: GPL-3.0-or-later
// Sample all scheduled vehicles, including those outside the camera. This
// planar diagnostic cannot distinguish a bridge from an at-grade crossing.
import {readFileSync} from 'node:fs';
import {basename,join} from 'node:path';
import {createTrafficState} from '../src/traffic-sim.js';
import {continuousService,serviceIndex} from '../src/transit-service.js';
import {followIndex} from '../src/transit-follow.js';
import {laneSequenceState} from '../src/transit-lane-path-v2.js';
import {transitFootprints} from '../src/transit-footprints.js';
import {bodyOverlap,collisionIndex} from '../src/traffic-collisions.js';
import {handoverCheck} from './lib/transit-handovers.mjs';

const [dir,startArg,durationArg,throughArg]=process.argv.slice(2);
const start=Number(startArg),duration=Number(durationArg);
const through=Number(throughArg);
if(throughArg!=null && (!Number.isSafeInteger(through) || through<start || through>=start+duration))
  throw Error('Last handover must be within the sample, before its end');
if(!dir || !Number.isSafeInteger(start) || !Number.isSafeInteger(duration) || duration<=0)
  throw Error('Usage: node check-transit-clearance.mjs SCENE_DIRECTORY START_SECONDS DURATION_SECONDS [LAST_HANDOVER_SECOND]');
function read(file){
  if(basename(file)!==file)throw Error('Expected a local scene asset');
  return JSON.parse(readFileSync(join(dir,file)));
}
const scene=read('scene.json'),ref=scene.liveTransit;
const sim=createTrafficState(read(scene.trafficNetwork.file),scene.roadTraffic,scene.clock.date,null,null,{
  limits:{carBubble:true,transitFollow:true},junctions:read(scene.transitJunctions.file),
  laneSequenceInputs:{network:scene.trafficNetwork,timetable:ref.file}});
if(!sim.bubbleLanePaths)throw Error('Expected compatible lane sequences');
const index=followIndex(serviceIndex(continuousService(read(ref.file)),null,ref.models),
  {...ref.crossings,laneSequences:sim.bubbleLanePaths,catchUpMs:0});
const handovers=throughArg==null ? null : handoverCheck(index,start,through);
const result={date:ref.date,timetable:ref.sha256,start,duration,step:.25,samples:0,vehicles:0,sections:0,
  pairSamples:0,affectedFrames:0,duplicateBlocks:0,events:[]};
const lastByBlock=new Map();
result.jumps=[];
for(let time=start;time<=start+duration;time+=result.step){
  const visible=handovers && new Map();
  const grid=collisionIndex(),pairs=new Map(),blocks=new Set(),duplicates=[];
  for(const trip of index.active(time)){
    const state=laneSequenceState(sim.bubbleLanePaths,index.data,trip,index.state(trip,time));
    if(!state?.xy)continue;
    const spec=index.body(trip);
    if(!spec)throw Error('Missing vehicle model for '+trip[0]);
    const [x,z]=sim.net.project(state.xy);
    visible?.set(trip[0],{meter:state.meter,x,z});
    result.vehicles++;
    if(trip[6]!=null){
      if(blocks.has(trip[6]))duplicates.push(trip[0]);
      blocks.add(trip[6]);
      const last=lastByBlock.get(trip[6]);
      if(last && last.id!==trip[0] && time-last.time===result.step){
        const distance=Math.hypot(x-last.x,z-last.z);
        if(distance>index.follow.options.maxStep)
          result.jumps.push({time,from:last.id,to:trip[0],distance});
      }
      lastByBlock.set(trip[6],{time,id:trip[0],x,z});
    }
    for(const body of transitFootprints(state,spec,sim.net.project)){
      result.sections++;
      for(const other of grid.nearby(body)){
        const depth=bodyOverlap(body,other,0);
        if(depth<=.1)continue;
        const key=[body.id,other.id].sort().join(' / ');
        pairs.set(key,Math.max(depth,pairs.get(key)??0));
      }
      grid.add(body);
    }
  }
  handovers?.sample(time,visible);
  result.samples++;
  result.pairSamples+=pairs.size;
  result.duplicateBlocks+=duplicates.length;
  if(pairs.size || duplicates.length){
    result.affectedFrames++;
    result.events.push({time,pairs:Object.fromEntries(pairs),duplicates});
  }
}
if(handovers)result.handovers=handovers.report();
console.log(JSON.stringify(result,null,2));
if(result.jumps.length || !result.vehicles || result.affectedFrames || (handovers && (!result.handovers.total || result.handovers.failed.length)))process.exitCode=1;
