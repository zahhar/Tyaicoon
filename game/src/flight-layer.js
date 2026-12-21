// SPDX-License-Identifier: GPL-3.0-or-later
import * as T from 'three';
import {createAircraftLayer} from './aircraft.js';
import {flightLamps} from './flight-lamps.js';
import {mixedBodies} from './flight-batch.js';
import {applyBoard} from './flight-board.js';
import {boardView, boardLines} from './flight-board-view.js';
import {createFlightRefresh} from './flight-refresh.js';
import {bucketSeconds,compileService} from './flight-service.js';

const pad=n=>String(n).padStart(2,'0');
export function flightDetails(m) {
  const arrival=m.direction==='arrival';
  const labels=[m.airline_name,m.airline].filter(Boolean).join(' · ');
  const estimates=['runway '+m.end.designator,'path'];
  if(m.typeFallback) estimates.push(m.typeReason);
  if(m.typeStatus!=='Observed') estimates.unshift(m.type+' model');
  if(m.stand&&!m.standReason) estimates.push('stand '+(m.stand.ref??m.stand.id));
  if(m.status?.airline==='Estimated'||m.status?.airline==='Derived') estimates.push('carrier');
  if(m.visualType && m.visualType!==m.type) estimates.push(m.visualType+' stand-in');
  if(m.standReason) estimates.push(m.standReason);
  if(m.unassigned_service) estimates.push('hourly sample without a service number');
  const title=m.flight_number||m.callsign||(arrival?'Arrival':'Departure');
  return [title,(labels||'Carrier unknown')+' · '+m.type,
    (arrival?'From ':'To ')+(m.other_airport||m.other_iata||'unknown')+' · '+
      (m.boardInfo?'Airport board':pad(Math.floor(m.minute/60))+':'+pad(m.minute%60)+' local'),
    ...boardLines(m),
    'Modelled: '+estimates.join(', ')];
}

function openCard(m) {
  const card=document.createElement('aside');
  card.className='flight-card';
  card.setAttribute('aria-label','Flight details');
  const close=document.createElement('button');
  close.type='button'; close.textContent='×'; close.setAttribute('aria-label','Close flight details');
  close.onclick=()=>card.remove();
  card.append(close);
  for(const [i,line] of flightDetails(m).entries()) {
    const row=document.createElement(i===0?'strong':i>=3?'small':'div');
    row.textContent=line;
    card.append(row);
  }
  document.body.append(card);
  return card;
}

// Flat plane coefficients avoid allocating boxed intermediates in Three's
// sphere/plane helpers on every candidate. The flight pass alone can see
// beyond the city far plane. Its shaders clamp only the distant depth.
function setPlanes(planes,m,extra) {
  for(let i=0;i<6;i++) {
    const j=i>>1, s=i%2?1:-1, k=i*4;
    const x=m[3]+s*m[j],y=m[7]+s*m[4+j],z=m[11]+s*m[8+j];
    const scale=1/Math.sqrt(x*x+y*y+z*z);
    planes[k]=x*scale;
    planes[k+1]=y*scale;
    planes[k+2]=z*scale;
    planes[k+3]=(m[15]+s*m[12+j])*scale+(i===4?extra:0);
  }
}
function intersects(planes,x,y,z,radius) {
  for(let i=0;i<24;i+=4)
    if(planes[i]*x+planes[i+1]*y+planes[i+2]*z+planes[i+3] < -radius) return false;
  return true;
}

export function createFlightLayer({scene,block,airfields,network=null,date,profile={},atlas,elevation=null,
  clock,boardUrl,boardAirport,boardSource='Airport',showBoard=false,redraw}) {
  const capacity=40;
  let service=compileService(block,airfields,network,date,elevation);
  const bodies=mixedBodies(capacity,atlas), fleet=createAircraftLayer({capacity,bodies,lamps:flightLamps,reuseHandles:true});
  function prepare() {
    bodies.prepare(service.descriptors);
  }
  prepare();
  const planes=new Float64Array(24),vp=new T.Matrix4();
  const possible=new Array(capacity),shown=new Array(capacity),distances=new Float64Array(capacity);
  const phone=profile.name==='low'||profile.name==='minimal';
  let count=0,card=null,lastNight=null;
  scene.add(fleet.group);

  const enabled=boardUrl && clock && block.schedule.airport===boardAirport && !block.schedule.date;
  const panel=enabled && showBoard ? boardView(service.field,clock,boardSource,block.schedule.timeZone) : null;
  let board=null;
  const refresh=enabled ? createFlightRefresh({url:boardUrl,clock,onChange(feed,day,now) {
    const next=feed?applyBoard(block,feed,day,now):null;
    if(next) for(const row of next.block.schedule.flights) row.boardInfo.source=boardSource;
    // Keep the current layer if a bad feed cannot produce a complete plan.
    const candidate=compileService(next?.block??block,airfields,network,day,elevation);
    if(next && candidate.plan.dropped.length) throw Error('Incomplete board plan');
    bodies.prepare(candidate.descriptors);
    service=candidate;
    card?.remove(); card=null;
    board=next && {mode:next.mode,updatedAt:next.updatedAt,expiresAt:next.expiresAt,
      cancelled:next.cancelled,shifted:next.shifted};
    panel?.update(next);
    redraw?.();
    return board;
  }}) : null;
  function frame(camera,time,night,localDate) {
    refresh?.sync();
    panel?.frame(camera);
    if(localDate && !block.options?.date && !block.schedule.date && service.plan.date!==localDate) {
      service=compileService(block,airfields,network,localDate,elevation);
      prepare();
    }
    if(lastNight!==night) { fleet.setNight(night); lastNight=night; }
    const seconds=((time%86400)+86400)%86400;
    const candidates=service.buckets[Math.floor(seconds/bucketSeconds)];
    camera.updateMatrixWorld();
    const reach=night?24000:18000;
    vp.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
    setPlanes(planes,vp.elements,Math.max(0,reach-camera.far));
    let visible=0;
    for(let i=0;i<candidates.length;i++) {
      const c=candidates[i];
      if(seconds<c.start||seconds>=c.end) continue;
      if(!intersects(planes,c.x,c.y,c.z,c.radius)) continue;
      const r=c.target,p=r.pose;
      r.m=r.trip.sample(seconds-r.offset,p);
      if(elevation && p.y-p.ground<150) {
        const surface=elevation(p.x,p.z);
        if(Number.isFinite(surface)) {
          const weight=Math.min(1,(150-(p.y-p.ground))/100);
          p.y+=(surface-p.ground)*weight;
          p.ground=surface;
        }
      }
      if(!intersects(planes,p.x,p.y,p.z,46)) continue;
      const dx=camera.position.x-p.x,dy=camera.position.y-p.y,dz=camera.position.z-p.z;
      const d=dx*dx+dy*dy+dz*dz;
      if(d>reach*reach) continue;
      let j=visible;
      while(j>0 && distances[j-1]>d) {
        if(j<capacity) { possible[j]=possible[j-1]; distances[j]=distances[j-1]; }
        j--;
      }
      if(j<capacity) { possible[j]=r; distances[j]=d; visible=Math.min(capacity,visible+1); }
    }
    const changed=count>0||visible>0;
    for(let i=0;i<visible;i++) possible[i].retain=true;
    for(let i=0;i<count;i++) {
      const r=shown[i];
      if(!r.retain) { r.handle.dispose(); r.handle=null; }
      shown[i]=null;
    }
    count=visible;
    for(let i=0;i<count;i++) {
      const r=shown[i]=possible[i],p=r.pose,m=r.m;
      r.retain=false;
      const level=i<(phone?6:12)&&distances[i]<(phone?350:650)**2?'near':
        i<(phone?18:32)&&distances[i]<(phone?1500:2400)**2?'mid':'far';
      if(!r.handle) r.handle=fleet.createPreparedAircraft(m.aircraftDescriptor,level);
      else r.handle.setLevel(level);
      const l=r.lights;
      l.navigation=p.nav; l.beacon=p.beacon; l.strobe=p.strobe; l.landing=p.landing; l.logo=night;
      l.taxi=p.phase==='taxi'||p.phase==='lineup';
      l.ground=p.ground??p.y;
      l.grade=p.grade??0;
      const agl=Math.max(0,p.y-l.ground);
      l.wash=night?(l.taxi?.36:.52)*Math.max(0,1-agl/45)**2:0;
      r.handle.setPose(p,p.heading,p.pitch,p.bank,p.gear,l);
    }
    fleet.setTime(seconds);
    return changed;
  }
  function pick(position,camera,canvas,padding=5,maxDistance=Infinity) {
    card?.remove(); card=null;
    const point=new T.Vector3();
    let hit=null,best=Infinity;
    for(let i=0;i<count;i++) {
      const r=shown[i],p=r.pose;
      const distance=Math.sqrt(distances[i]);
      if(distance>maxDistance+5) continue;
      point.set(p.x,p.y+2,p.z).project(camera);
      if(point.z < -1 || point.z>1 && distance<=camera.far) continue;
      const error=Math.hypot((position.x-point.x)*canvas.clientWidth,(position.y-point.y)*canvas.clientHeight)/2;
      const size=r.handle.airframe.length*.5*camera.projectionMatrix.elements[5]*canvas.clientHeight/(2*distance);
      if(error<=padding+size && error<best) { best=error; hit=r; }
    }
    if(!hit) return false;
    card=openCard(hit.m);
    return true;
  }
  return {frame,pick,setInJourney(active) {
      fleet.group.visible=!active;
      if(active && card) { card.remove(); card=null; }
    },get service(){return service;},
    stats:()=>({visible:count,drawCalls:count?2:0,triangles:bodies.stats().triangles,
      paintBytes:bodies.stats().paintBytes,issues:service.plan.issues,dropped:service.plan.dropped,
      movements:service.plan.movements.length,day:service.plan.date,board,
      aircraft:shown.slice(0,count).map(r=>({number:r.m.flight_number,...r.pose}))}),
    dispose(){refresh?.dispose(); panel?.dispose(); card?.remove(); fleet.dispose();}};
}
