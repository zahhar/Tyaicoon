import {pointAlong} from './transit-service.js';
import {runningGear} from './fleet-motion.js';
import {bodyOverlap} from './traffic-collisions.js';

// The previous model is still visible until the tick boundary. In
// particular, a shorter next trip cannot release an articulated tail.
export function arrivalReservation(owner,inbound,index,pose,project) {
  const spec=index.body(inbound.trip)??{length:inbound.length,width:2.55};
  const parts=transitStaticFootprints({...pose,trip:inbound.trip,shape:inbound.shape},spec,project);
  return {id:'arrival/'+owner,owner,length:spec.length,from:0,to:0,footprints:()=>parts};
}

// A deadhead connection can turn into its departure lane in the last
// fraction of a tick. Reserve the nose clearance in the planner only.
// The articulated rear and the geometry used to audit the scene stay exact.
export function reserveTransferFront(parts, gap) {
  const front=parts[0];
  front.physical={...front};
  front.x+=front.dx*gap/2;
  front.z+=front.dz*gap/2;
  front.length+=gap;
  return parts;
}

// Limit simultaneous advances using the same articulated sections as the
// renderer. Records supply a metre-to-footprints function on their own path.
// Unprocessed vehicles remain at their previous position. Accepted movements
// are sampled at the same fractions of the tick, so a following vehicle can
// advance with its leader without reserving the leader's entire swept area.
export function limitTransitAdvances(records) {
  const cells=new Map(), size=64, key=(x,z)=>x+','+z;
  const initialOf=r=>r.sweep??(r.sweep=[r.footprints(r.from)]);
  for(const r of records){
    r.sweep=null;
    r.final=r.from;
    const p=r.position?.(r.from) ?? r.footprints(r.from)[0];
    if(!p)continue;
    // The travelled arc bounds the displacement of the body reference point.
    const radius=r.length+Math.abs(r.to-r.from)+(r.recover==='start'?r.to-r.minimum:0)+4;
    r.origin=p;r.radius=radius;
    for(let x=Math.floor((p.x-radius)/size);x<=Math.floor((p.x+radius)/size);x++)
      for(let z=Math.floor((p.z-radius)/size);z<=Math.floor((p.z+radius)/size);z++){
        const k=key(x,z);(cells.get(k)??cells.set(k,[]).get(k)).push(r);
      }
  }
  const limits=new Map();
  for(const r of [...records].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)){
    if(!r.origin){limits.set(r.id,r.from);continue;}
    const p=r.origin, neighbours=new Set();
    for(let x=Math.floor((p.x-r.radius)/size);x<=Math.floor((p.x+r.radius)/size);x++)
      for(let z=Math.floor((p.z-r.radius)/size);z<=Math.floor((p.z+r.radius)/size);z++)
        for(const n of cells.get(key(x,z))??[])
          if(n.owner!==r.id && Math.hypot(n.origin.x-p.x,n.origin.z-p.z)<=r.radius+n.radius)neighbours.add(n);
    neighbours.delete(r);
    if(!neighbours.size){r.final=r.to;limits.set(r.id,r.to);continue;}
    initialOf(r);
    // At a replay's first tick a moving service may start inside a parked
    // vehicle. Place that initial sample on the nearest clear point behind it.
    // Subsequent ticks never rewind an already shown vehicle.
    if(r.recover){
      const clear=m=>{
        const parts=r.footprints(m);
        for(const n of neighbours)for(const a of parts)for(const b of initialOf(n)[0])
          if(bodyOverlap(a,b,0)>.001)return false;
        return true;
      };
      if(!clear(r.to))for(let m=r.to-1;m>=Math.max(r.minimum,r.recover==='drive'?r.from:0);m-=1){
        if(!clear(m))continue;
        if(r.recover==='start'){r.from=r.to=r.final=m;r.sweep=[r.footprints(m)];}
        else r.to=m;
        break;
      }
    }
    if(r.to<=r.from){limits.set(r.id,r.from);continue;}
    const initial=r.sweep[0];
    const depth=(a,b,physical=false)=>{
      let max=0;
      for(const x of a)for(const y of b)max=Math.max(max,physical ?
        bodyOverlap(x.physical??x,y.physical??y,0) : bodyOverlap(x,y,0));
      return max;
    };
    const baseline=new Map([...neighbours].map(n=>[n,depth(initial,initialOf(n)[0])]));
    // A planning buffer may already overlap the next vehicle at rest.
    // Once that overlap reaches the body width the padded depth saturates.
    // Test the unpadded sections too, so no bus can drive through the queue.
    const contacts=new Map();
    for(const [n,d] of baseline)if(d>0)contacts.set(n,depth(initial,initialOf(n)[0],true));
    // Both vehicles follow their own curved path. Interpolating a sampled
    // rectangle's centre and heading can miss a corner between samples.
    // Evaluate the leader's path at the same tick fraction as the follower.
    const poses=new Map();
    const atTime=(n,f)=>{
      if(n.final===n.from)return initialOf(n)[0];
      let cache=poses.get(n);
      if(!cache){cache=new Map();poses.set(n,cache);}
      if(!cache.has(f))cache.set(f,n.footprints(n.from+(n.final-n.from)*f));
      return cache.get(f);
    };
    const steps=Math.max(4,Math.ceil(2*Math.abs(r.to-r.from)),
      ...[...neighbours].map(n=>Math.ceil(2*Math.abs(n.final-n.from))));
    const safe=to=>{
      for(let i=1;i<=steps;i++){
        const f=i/steps, body=r.footprints(r.from+(to-r.from)*f);
        for(const n of neighbours){
          const prior=baseline.get(n);
          const other=atTime(n,f);
          if(depth(body,other)>Math.max(.001,prior)+.001)return null;
          if(prior>0 && depth(body,other,true)>Math.max(.001,contacts.get(n))+.001)return null;
        }
      }
      return true;
    };
    let to=r.to, sweep=safe(to);
    if(!sweep){
      let lo=r.from,hi=r.to;
      for(let i=0;i<8;i++){const mid=(lo+hi)/2;if(safe(mid))lo=mid;else hi=mid;}
      to=lo;sweep=safe(to);
    }
    r.final=to;limits.set(r.id,to);
  }
  return limits;
}

const rigs=new WeakMap(),blockSize=24,integrationStep=.5,jointLimit=.7,blocksPerPath=8;
const wrap=angle=>Math.atan2(Math.sin(angle),Math.cos(angle));
const eastScale=lat=>111320*Math.cos(lat*Math.PI/180);
const displacement=(a,b)=>[(b[0]-a[0])*eastScale((a[1]+b[1])/2),(b[1]-a[1])*111132];
function move(point,distance,yaw){
  return [point[0]+distance*Math.cos(yaw)/eastScale(point[1]),point[1]+distance*Math.sin(yaw)/111132,yaw];
}

function hitchAt(path,meter,gear){
  const axle=path(meter+gear.rear);
  return {axle,hinge:move(axle,-gear.hitch,axle[2])};
}
function steeringAt(path,meter,base){
  if(!path)return 0;
  const before=path(meter-1),after=path(meter+1);
  const curvature=wrap(after[2]-before[2])/Math.max(.5,Math.hypot(...displacement(before,after)));
  return Math.atan(base*curvature);
}
function trailerStep(tailYaw,prior,next,gear){
  const [dx,dn]=displacement(prior.hinge,next.hinge);
  const first=(dn*Math.cos(tailYaw)-dx*Math.sin(tailYaw))/gear.drawbar;
  const middle=tailYaw+first/2;
  const change=(dn*Math.cos(middle)-dx*Math.sin(middle))/gear.drawbar;
  const proposed=tailYaw+change,bend=wrap(proposed-next.axle[2]);
  // Keep the hinge at the geometry limit even when the map turn is too tight.
  const limited=Math.abs(bend)>jointLimit;
  return {tailYaw:limited?next.axle[2]+Math.sign(bend)*jointLimit:proposed,limited};
}

function trailerBlock(path,spec,gear,base){
  let byModel=rigs.get(path);
  if(!byModel){byModel=new Map();rigs.set(path,byModel);}
  // Catalogue wheel geometry is proportional to the body length.
  const key=spec.length;
  if(!byModel.has(key))byModel.set(key,new Map());
  const blocks=byModel.get(key);
  if(blocks.has(base)){
    const values=blocks.get(base);
    // Keep active vehicles' recent blocks around when revisiting nearby samples.
    blocks.delete(base);blocks.set(base,values);
    return values;
  }
  const warm=base-Math.ceil(gear.drawbar*15), values=[];
  let prior=hitchAt(path,warm,gear),tailYaw=prior.axle[2];
  // The warm-up before `base` only carries tailYaw and the hinge forward: the same arithmetic as hitchAt and
  // trailerStep, on numbers instead of arrays and objects (most of the allocation of a cold start; REPORT.md
  // section 13).
  let hingeLon=prior.hinge[0],hingeLat=prior.hinge[1],m=warm+integrationStep;
  for(;m<base;m+=integrationStep){
    const axle=path(m+gear.rear),axleYaw=axle[2],d=-gear.hitch;
    const lon=axle[0]+d*Math.cos(axleYaw)/eastScale(axle[1]),lat=axle[1]+d*Math.sin(axleYaw)/111132;
    const dx=(lon-hingeLon)*eastScale((hingeLat+lat)/2),dn=(lat-hingeLat)*111132;
    const first=(dn*Math.cos(tailYaw)-dx*Math.sin(tailYaw))/gear.drawbar;
    const middle=tailYaw+first/2;
    const change=(dn*Math.cos(middle)-dx*Math.sin(middle))/gear.drawbar;
    const proposed=tailYaw+change,bend=wrap(proposed-axleYaw);
    tailYaw=Math.abs(bend)>jointLimit?axleYaw+Math.sign(bend)*jointLimit:proposed;
    hingeLon=lon;hingeLat=lat;
  }
  if(m>warm+integrationStep)prior={hinge:[hingeLon,hingeLat]};
  for(;m<=base+blockSize;m+=integrationStep){
    const next=hitchAt(path,m,gear);
    const sample=trailerStep(tailYaw,prior,next,gear);
    tailYaw=sample.tailYaw;
    values.push({...sample,...next});
    prior=next;
  }
  if(blocks.size>=blocksPerPath)blocks.delete(blocks.keys().next().value);
  blocks.set(base,values);
  return values;
}

export function transitRig(state,spec){
  const saved=state.rig;
  if(saved && saved.meter===state.meter)return saved;
  const gear=runningGear(spec),meter=state.meter,path=state.xyAt;
  if(!spec.joint || !path){
    const bend=spec.joint?transitRear(state,spec).bend:0,yaw=state.xy[2];
    const poweredAxle=move(state.xy,gear.rear,yaw);
    const hinge=spec.joint?move(poweredAxle,-gear.hitch,yaw):poweredAxle;
    const tailAxle=spec.joint?move(hinge,-gear.drawbar,yaw+bend):poweredAxle;
    return {meter,xy:state.xy,bend,steer:steeringAt(path,meter+gear.rear,gear.base),wheelbase:gear.base,
      poweredAxle,tailAxle,hinge,gear};
  }
  const {axle:poweredAxle,hinge}=hitchAt(path,meter,gear),yaw=poweredAxle[2];
  const base=Math.floor(meter/blockSize)*blockSize,values=trailerBlock(path,spec,gear,base);
  const i=Math.floor((meter-base)/integrationStep),a=values[i];
  const sample=meter===base+i*integrationStep?a:trailerStep(a.tailYaw,a,{axle:poweredAxle,hinge},gear);
  const bend=wrap(sample.tailYaw-yaw);
  return {meter,xy:move(poweredAxle,-gear.rear,yaw),bend,
    steer:steeringAt(path,meter+gear.rear,gear.base),wheelbase:gear.base,poweredAxle,tailAxle:move(hinge,-gear.drawbar,yaw+bend),
    hinge,gear,limited:sample.limited};
}

export function interpolateTransitRig(a,b,f){
  if(!a || !b)return undefined;
  const mix=(x,y)=>x+(y-x)*f,from=a.xy,to=b.xy;
  const yaw=from[2]+wrap(to[2]-from[2])*f,bend=mix(a.bend,b.bend),gear=a.gear;
  const xy=[mix(from[0],to[0]),mix(from[1],to[1]),yaw];
  const poweredAxle=move(xy,gear.rear,yaw);
  const hinge=gear.hitch==null?poweredAxle:move(poweredAxle,-gear.hitch,yaw);
  const tailAxle=gear.drawbar==null?poweredAxle:move(hinge,-gear.drawbar,yaw+bend);
  return {...a,xy,bend,steer:mix(a.steer,b.steer),meter:mix(a.meter,b.meter),
    poweredAxle,hinge,tailAxle,limited:a.limited||b.limited};
}

// The tangent at one vertex can point the ends of a long vehicle out of
// a narrow turnaround. Fit each section along its own span of the curve.
// Keep the reference point and physical articulation limit used by the rig.
export function terminalBend(xy, path, metre, length, joint) {
  const half = length/2, pivot = joint ? -.045*length : 0;
  const front = path(metre+half*.85), rear = path(metre-half*.85);
  const bearing = (a,b) => {
    const [east,north] = displacement(a,b);
    return Math.atan2(north,east);
  };
  if (!joint) {
    xy[2] = bearing(rear,front);
    return 0;
  }
  const link = path(metre+pivot);
  const yaw = bearing(link,front), delta = wrap(bearing(rear,link)-yaw);
  const bend = Math.max(-jointLimit,Math.min(jointLimit,delta));
  xy[2] = wrap(yaw+(delta-bend)/2);
  return bend;
}

export function transitRear(state,spec) {
  const meter=state.meter-spec.length*.45,yaw=state.xy[2];
  const xy=pointAlong(state.shape,meter,state.roadOffset?.(meter)??state.offset);
  let rearYaw=xy[2];
  if(spec.joint && state.roadOffset){
    const pivot=-spec.length*.045;
    const dx=(state.xy[0]-xy[0])*111320*Math.cos(state.xy[1]*Math.PI/180)+pivot*Math.cos(yaw);
    const dz=(xy[1]-state.xy[1])*111132-pivot*Math.sin(yaw);
    // The rear axle follows its own section of the lane curve, including a pull-out.
    if(dx*Math.cos(yaw)-dz*Math.sin(yaw)>.2)rearYaw=Math.atan2(-dz,dx);
  }
  const delta=rearYaw-yaw;
  const bend=Math.max(-.7,Math.min(.7,Math.atan2(Math.sin(delta),Math.cos(delta))));
  return {xy,bend:state.turnBend ?? bend};
}

// The part of transitRig that the footprints read (xy and bend), without steering, axles and gear: the stop-line
// scan samples hundreds of thousands of static poses (REPORT.md section 13). Same values as transitRig.
function footprintRig(state,spec){
  const saved=state.rig;
  if(saved && saved.meter===state.meter)return saved;
  const path=state.xyAt;
  if(!spec.joint || !path)return {xy:state.xy,bend:spec.joint?transitRear(state,spec).bend:0};
  const gear=runningGear(spec),meter=state.meter;
  const {axle:poweredAxle,hinge}=hitchAt(path,meter,gear),yaw=poweredAxle[2];
  const base=Math.floor(meter/blockSize)*blockSize,values=trailerBlock(path,spec,gear,base);
  const i=Math.floor((meter-base)/integrationStep),a=values[i];
  const sample=meter===base+i*integrationStep?a:trailerStep(a.tailYaw,a,{axle:poweredAxle,hinge},gear);
  return {xy:move(poweredAxle,-gear.rear,yaw),bend:wrap(sample.tailYaw-yaw)};
}

export function transitStaticFootprints(state,spec,project) {
  const rig=footprintRig(state,spec);
  const [x,z]=project(rig.xy), yaw=rig.xy[2], length=spec.length, width=spec.width??2.55;
  return bodyFootprints({x,z,yaw,length,width,id:state.trip[0],speed:state.speed,
    joint:spec.joint,bend:rig.bend});
}

export function transitFootprints(state,spec,project) {
  const rig=transitRig(state,spec);
  const [x,z]=project(rig.xy), yaw=rig.xy[2], length=spec.length, width=spec.width??2.55;
  return bodyFootprints({x,z,yaw,length,width,id:state.trip[0],speed:state.speed,
    joint:spec.joint,bend:rig.bend});
}

export function bodyFootprints({x,z,yaw,length,width,id,speed=0,joint=false,bend=0}){
  const dx=Math.cos(yaw), dz=-Math.sin(yaw);
  if(!joint)return [{x,z,dx,dz,length,width,id,speed}];
  // Match vehicleTemplate's hinge placement. Splitting at the hinge covers the bellows.
  const pivot=-length*.045, front=length/2-pivot, rear=length/2+pivot;
  const rearYaw=yaw+bend;
  const rearDx=Math.cos(rearYaw), rearDz=-Math.sin(rearYaw);
  return [
    {x:x+dx*(pivot+front/2),z:z+dz*(pivot+front/2),dx,dz,length:front,width,id,speed},
    {x:x+dx*pivot-rearDx*rear/2,z:z+dz*pivot-rearDz*rear/2,
      dx:rearDx,dz:rearDz,length:rear,width,id,speed},
  ];
}

function clip(points,axis,bound,side){
  if(!points.length)return points;
  const result=[];
  let previous=points.at(-1), before=(previous[axis]-bound)*side;
  for(const point of points){
    const after=(point[axis]-bound)*side;
    if((after>=0)!==(before>=0)){
      const ratio=before/(before-after);
      result.push(previous.map((v,i)=>v+(point[i]-v)*ratio));
    }
    if(after>=0)result.push(point);
    previous=point;before=after;
  }
  return result;
}

// Return the occupied metres along a lane part, accounting for the approaching car's width.
export function laneFootprintInterval(part,offset,halfWidth,body){
  const length=part.length??part.len, x=part.x-part.dz*offset,z=part.z+part.dx*offset;
  const rx=body.x-x,rz=body.z-z,forward=body.length/2,side=body.width/2;
  const m=rx*part.dx+rz*part.dz,d=rz*part.dx-rx*part.dz;
  const u=body.dx*part.dx+body.dz*part.dz,v=body.dz*part.dx-body.dx*part.dz;
  const extentM=Math.abs(u)*forward+Math.abs(v)*side;
  const extentD=Math.abs(v)*forward+Math.abs(u)*side;
  if(m+extentM<0 || m-extentM>length || Math.abs(d)>extentD+halfWidth)return null;
  let points=[[forward,side],[forward,-side],[-forward,-side],[-forward,side]]
    .map(([a,b])=>[m+a*u-b*v,d+a*v+b*u]);
  for(const [axis,bound,sign] of [[0,0,1],[0,length,-1],[1,-halfWidth,1],[1,halfWidth,-1]])
    points=clip(points,axis,bound,sign);
  if(!points.length)return null;
  return [Math.min(...points.map(([along])=>along)),Math.max(...points.map(([along])=>along))];
}
