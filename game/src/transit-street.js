import {Matrix4,Vector3} from 'three';
import {vehicleTemplate} from './vehicle-fleet.js';
import {transitControls} from './transit-controls.js';
import {readService,transitRosterWithTraffic,transitStateWithTraffic} from './transit-service.js';
import {bodyFootprints,transitFootprints,transitRig} from './transit-footprints.js';
import {createTrafficLod,projectedTrafficLength} from './traffic-lod.js';
import {pointInRings} from './hydrography.js';
import {registerWarmup} from './warmup.js';
import {laneSequenceState} from './transit-lane-path-v2.js';
import {t} from './i18n.js';

// roads: a feature list, or a function returning the roads of the loaded tiles (version 3); with `streaming`
// the deck list is rebuilt when tiles arrive or leave, never per frame.
// drawMetres, nearCapacity: device profile (vehicleDrawMetres, transitNearCapacity); repeatable: ?shots=1.
export async function streetTransit({data,baseUrl,scene,model,roads,camera,controls,clock,traffic,streaming,trafficDisplayTime,
  drawMetres=3000,nearCapacity=16,repeatable=false,follow=false}) {
  // Shader warm-up (warmup.js): paint, sign and body programs of every model, compiled at idle.
  for (const spec of data.liveTransit.models ?? []) registerWarmup('transit '+spec.id,()=>vehicleTemplate(spec,{display:'0  Warm-up'}).root);
  const ref=data.liveTransit, index=await readService(ref,baseUrl,traffic,{follow});
  const panel=transitControls(index,ref,clock,null,(trip,time)=>transitStateWithTraffic(index,trip,time,traffic));
  const assets=new Map(), focus=new Vector3();
  const deckList=()=>(typeof roads==='function'?roads():roads).filter(f=>f.properties.deck_axis && f.geometry.type==='Polygon');
  let decks=deckList();
  streaming?.onChange(()=>{decks=deckList();lastTime=undefined;});
  const elevation=(xy,x,z,lane)=>{
    const mapped=lane?.deck && model.roadDecks.get(lane.deck);
    if(mapped)return mapped(x,z);
    const bridge=decks.find(f=>pointInRings(xy[0],xy[1],f.geometry.coordinates));
    return (model.roadDecks.get(bridge?.id) ?? model.elevation)(x,z);
  };
  const [west,south,east,north]=data.bbox;
  let lastTrafficRevision=-1,lastFollow,lastTime,lastVehicleTime,lastTargetX,lastTargetZ,lastNight,lastEyeX,lastEyeY,lastEyeZ,rendered=new Set(),footprints=[];
  // Route shape bounds in scene metres, per shape, computed once (docs/MUNICIPAL.md: no per-frame work
  // for vehicles that cannot be in view). The margin covers the curb offset of a bus from its shape.
  const shapeBounds=new Map();
  function routeNear(trip,tx,tz,reach) {
    const key=index.data.patterns[trip[4]]?.shape, shape=index.data.shapes?.[key];
    if (!shape?.length) return true;
    let b=shapeBounds.get(key);
    if (!b) {
      b=[Infinity,Infinity,-Infinity,-Infinity];
      for (const point of shape) {
        const [x,z]=model.project(point);
        b[0]=Math.min(b[0],x);b[1]=Math.min(b[1],z);b[2]=Math.max(b[2],x);b[3]=Math.max(b[3],z);
      }
      shapeBounds.set(key,b);
    }
    return Math.hypot(Math.max(b[0]-tx,0,tx-b[2]),Math.max(b[1]-tz,0,tz-b[3]))<=reach+60;
  }
  // Far vehicles: bus and trolleybus boxes of the far road-traffic level of detail, in the livery's paint and trim.
  // A full model (about 45 meshes) only where a bus is at least fullModelPixels long; boxes below that.
  // Both representations resolve the same current trip on demand.
  let visibleTrips = [];
  function readTrip(id) {
    const current = visibleTrips.find(c=>c.trip[0]===id);
    if (!current) return null;
    const {trip,spec,state:live} = current;
    return {id:'trip-'+id,properties:{kind:trip[2],name:trip[1]+' · '+trip[3],nextStopId:live.nextStop,inspectionRows:{
      Route:trip[1],Destination:trip[3],'Next stop':index.data.stops[live.nextStop]?.[0],
      Vehicle:spec.name,'Service date':index.data.date,
      'Operating state':live.trafficYielding?t('Waiting for road traffic'):live.stopped?t('At stop'):t('Travelling'),
      Evidence:t('Scheduled GTFS trip · simulated position and vehicle assignment')}}};
  }
  const far=createTrafficLod({scene,capacity:256,inspect:readTrip}), farDetailMetres=500, fullModelPixels=48;
  const farSpec=new Map(), formOf=new Map();  // formOf: trip id -> the form it was drawn in last ('model', 'box', 'speck')
  let drawnStates=[],drawnIds=new Set(),lastStats=null;
  const position=new Vector3(),viewPoint=new Vector3(),boxMatrix=new Matrix4();
  function tick(now) {

    const clockTime=clock.seconds(),vehicleTime=trafficDisplayTime?.()??clockTime;
    const time=traffic?.bubbleLanePaths?vehicleTime:clockTime;
    if(!index.ready(time)){panel.pending();return false;}
    const active=transitRosterWithTraffic(index,time,traffic);
    const current=panel.update(active);
    panel.reportRendered(rendered);
    if (current?.xy && panel.follow.checked) {
      const [lon,lat]=current.xy;
      if ((lon<west || lon>east || lat<south || lat>north) && new URLSearchParams(location.search).has('street')) {
        const url=new URL(location.href);
        for (const key of ['detail','time','study']) url.searchParams.delete(key);
        for (const [k,v] of Object.entries({lon,lat,trip:current.trip[0],follow:1})) url.searchParams.set(k,v);
        clock.saveForNavigation();location.replace(url);return false;
      }
      const [x,z]=model.project(current.xy);
      focus.set(x,elevation(current.xy,x,z,current.boardingLane??current.alignedLane)+2,z);
      if (lastFollow!==current.trip[0]) camera.position.copy(focus).add(new Vector3(22,12,22));
      else camera.position.add(focus).sub(controls.target);
      controls.target.copy(focus);lastFollow=current.trip[0];
    } else lastFollow=null;
    const night=document.getElementById('stop-light').value==='night';
    const eye=camera.position;
    if (lastTrafficRevision===(traffic?.revision??0) && time===lastTime && vehicleTime===lastVehicleTime && controls.target.x===lastTargetX && controls.target.z===lastTargetZ && night===lastNight &&
      eye.x===lastEyeX && eye.y===lastEyeY && eye.z===lastEyeZ) return false;
    lastTrafficRevision=traffic?.revision??0;lastTime=time;lastVehicleTime=vehicleTime;lastNight=night;lastTargetX=controls.target.x;lastTargetZ=controls.target.z;
    lastEyeX=eye.x;lastEyeY=eye.y;lastEyeZ=eye.z;
    camera.updateMatrixWorld();
    // Vehicles follow the camera: within the draw distance of the eye (10 % more for one already drawn).
    // ... and not beyond the far edge of the haze (view depth, as three.js applies the fog; road-traffic.js).
    const haze=scene.fog?.far ?? Infinity;
    const height=Math.max(0,eye.y-model.elevation(eye.x,eye.z));
    const reach=Math.sqrt(Math.max(0,(1.1*Math.min(drawMetres,1.25*haze))**2-height**2));
    const viewportHeight=controls.domElement?.clientHeight ?? innerHeight;
    const candidates=[];
    // One timeline per vehicle: a trip the lane simulation runs is drawn only from its snapshots, at their shown
    // time; any other trip only from its plan, on the clock.
    const shownRoster=vehicleTime===time?active:transitRosterWithTraffic(index,vehicleTime,traffic);
    const simulatedTrip=trip=>Boolean(traffic?.runsTrip?.(trip[0]));
    const roster=[...shownRoster.filter(simulatedTrip),...active.filter(trip=>!simulatedTrip(trip))];
    for (const trip of roster) {
      if (!routeNear(trip,eye.x,eye.z,reach) && !index.follow?.betweenTrips(trip)) continue;
      const simulated=simulatedTrip(trip);
      // Not drawn until the snapshots carry it (startup, or a trip that has just begun).
      if (simulated && !traffic.transitPose(trip[0],vehicleTime)) continue;
      const tripTime=simulated?vehicleTime:time;
      const state=transitStateWithTraffic(index,trip,tripTime,simulated || traffic?.bubbleLanePaths ? traffic : null);
      if (!state?.xy) continue;
      const [lon,lat]=state.xy;
      if (lon<west || lon>east || lat<south || lat>north) continue;
      const [x,z]=model.project(state.xy);
      const spec=assets.get(trip[0])?.spec ?? index.body(trip);
      if (!spec) continue;
      position.set(x,elevation(state.xy,x,z,state.boardingLane??state.alignedLane),z);
      const distance=position.distanceTo(eye);
      // No hysteresis in captures (repeatable): it depends on how many frames ran before (road-traffic.js).
      if (distance>(!repeatable && drawnIds.has(trip[0])?1.1:1)*drawMetres) continue;
      // In the frustum (with the same margin as road traffic); a vehicle behind or beside the camera is not drawn.
      viewPoint.copy(position).applyMatrix4(camera.matrixWorldInverse);
      const depth=-viewPoint.z;
      viewPoint.applyMatrix4(camera.projectionMatrix);
      if (depth<camera.near || depth>Math.min(camera.far,haze) || Math.abs(viewPoint.x)>1.12 || Math.abs(viewPoint.y)>1.12) continue;
      const planTime=tripTime-(simulated?traffic.transitPose(trip[0],tripTime)?.elapsedDelay??0:0);
      candidates.push({trip,state,spec,x,z,distance,tripTime,planTime,pixels:projectedTrafficLength(camera,position,spec.length,viewportHeight)});
    }
    candidates.sort((a,b)=>a.distance-b.distance || (a.trip[0]<b.trip[0]?-1:a.trip[0]>b.trip[0]?1:0));
    const keep=new Set(), drawn=[], states=[];
    far.begin();
    let near=0;
    for (const {trip,state,spec,pixels,tripTime,planTime,distance} of candidates) {
      const id=trip[0];
      drawnIds.add(id);
      // Forecast bodies for the estimated flow only near the camera, where a car could meet the bus visibly.
      if (distance<=farDetailMetres) states.push({state,spec,planTime});
      // Full models for the nearest vehicles that are large enough on screen; boxes for the rest. A 10 % hysteresis
      // on the vehicle's previous form, as for road traffic (none in captures).
      const was=repeatable?null:formOf.get(id);
      const full=near<nearCapacity && pixels>=fullModelPixels*(was==='model'?.9:1);
      const speck=!full && pixels<12*(was==='speck'?1:.9);
      formOf.set(id,full?'model':speck?'speck':'box');
      let asset=assets.get(id);
      if (full) {
        near++;
        if (!asset) {
          asset=vehicleTemplate(spec,{display:trip[1]+'  '+trip[3]});
          asset.spec=spec;
          asset.root.name='Scheduled '+id;
          asset.root.userData.inspectMoving = () => ({read:() => readTrip(id)});
          asset.root.traverse(o=>{if(o.name==='paint' && spec.paint)o.material.color.set(spec.paint);});
          assets.set(id,asset);scene.add(asset.root);
        }
        keep.add(id);
        asset.root.visible=true;
      } else if (asset) asset.root.visible=false;
      // A distant box needs only the planned position and heading: no articulation, slope or footprints.
      if (!full && distance>farDetailMetres) {
        const [bx,bz]=model.project(state.xy);
        boxMatrix.makeRotationY(state.xy[2]).setPosition(bx,elevation(state.xy,bx,bz,state.alignedLane)+.43,bz);
        let box=farSpec.get(spec);
        if (!box) farSpec.set(spec,box={...spec,body:'bus',height:spec.height??3.15});
        far.place({id,spec:box,matrix:boxMatrix,paint:spec.paint,night,braking:state.braking,indicator:state.indicator,seconds:tripTime,speck});
        const by=elevation(state.xy,bx,bz,state.alignedLane);
        // The same sections as transitFootprints (unbent): the reference point does not move at farDetailMetres.
        for (const section of bodyFootprints({x:bx,z:bz,yaw:state.xy[2],length:spec.length,width:spec.width??2.55,id,
          speed:state.speed,joint:spec.joint})) drawn.push({...section,t:tripTime,y:by});
        continue;
      }
      const rig=transitRig(state,spec),yaw=rig.xy[2];
      const [rootX,rootZ]=model.project(rig.xy);
      const rootY=elevation(rig.xy,rootX,rootZ,state.boardingLane??state.alignedLane)+.48;
      const rear=rig.tailAxle;
      const [rx,rz]=model.project(rear);
      const slope=Math.atan2(rootY-.48-elevation(rear,rx,rz),Math.max(1,Math.hypot(rootX-rx,rootZ-rz)));
      if (full) {
        asset.displayState=state;
        asset.root.position.set(rootX,rootY,rootZ);
        asset.root.rotation.set(0,yaw,0);
        asset.root.rotateZ(slope);
        const [ax,az]=model.project(rig.poweredAxle),previous=asset.axles;
        const continuous=previous && tripTime>=previous.time && tripTime-previous.time<5 &&
          state.meter>=previous.meter && state.meter-previous.meter<45;
        const frontTravel=continuous?previous.frontTravel+Math.hypot(ax-previous.ax,az-previous.az):state.meter;
        const rearTravel=continuous?previous.rearTravel+Math.hypot(rx-previous.rx,rz-previous.rz):state.meter;
        asset.axles={time:tripTime,meter:state.meter,ax,az,rx,rz,frontTravel,rearTravel};
        asset.pose(rig.bend,frontTravel,rig.steer,rig.wheelbase,rearTravel);
        asset.lighting(night,state.braking,false,tripTime,state.indicator);
      } else {
        let box=farSpec.get(spec);
        if (!box) farSpec.set(spec,box={...spec,body:'bus',height:spec.height??3.15});
        // far.place puts the box .43 m below the matrix origin (the car lamp height of road traffic). Boxes stand at
        // the planned position near and far alike.
        const [bx,bz]=model.project(state.xy);
        boxMatrix.makeRotationY(state.xy[2]).setPosition(bx,elevation(state.xy,bx,bz,state.alignedLane)+.43,bz);
        far.place({id,spec:box,matrix:boxMatrix,paint:spec.paint,night,braking:state.braking,indicator:state.indicator,seconds:tripTime,speck});
      }
      for(const section of transitFootprints({...state,rig},spec,model.project)){
        drawn.push({...section,t:tripTime,y:rootY-.48+(section.x-rootX)*Math.cos(yaw)*Math.tan(slope)
          -(section.z-rootZ)*Math.sin(yaw)*Math.tan(slope)});
      }
    }
    far.end();
    lastStats={candidates:candidates.length,full:near,pixels:candidates.slice(0,5).map(c=>Math.round(c.pixels)),
      distances:candidates.slice(0,5).map(c=>Math.round(c.distance))};
    drawnIds=new Set(candidates.map(c=>c.trip[0]));
    for (const id of formOf.keys()) if (!drawnIds.has(id)) formOf.delete(id);
    const changed=assets.size>0 || candidates.length>0;
    for (const [id,a] of assets) if (!keep.has(id) && !drawnIds.has(id)) {scene.remove(a.root);a.dispose();assets.delete(id);}
    rendered=drawnIds;
    visibleTrips=candidates;
    footprints=drawn;
    drawnStates=states;
    panel.reportRendered(rendered);
    return changed;
  }
  function trafficObstacles(){
    const result=[...footprints];
    if(!Number.isFinite(lastVehicleTime))return result;
    for(const {state,spec,planTime} of drawnStates){
      const {trip}=state;
      for(const ahead of [1,2.5]){
        const planned=index.state(trip,planTime+ahead);
        const next=traffic?.bubbleLanePaths ? laneSequenceState(traffic.bubbleLanePaths,index.data,trip,planned) : planned;
        if(next?.xy)for(const f of transitFootprints(next,spec,model.project)){
          result.push({...f,y:elevation(next.xy,f.x,f.z,next.alignedLane),ahead});
        }
      }
    }
    return result;
  }
  tick.footprints=()=>footprints;
  tick.stats=()=>lastStats;
  // A trip's state on its own timeline at the time last drawn, whether drawn or not (check-followed-transit.mjs).
  tick.stateOf=id=>{
    const trip=index.byId.get(id);
    if(!trip || !Number.isFinite(lastVehicleTime))return null;
    const simulated=Boolean(traffic?.runsTrip?.(id)), at=simulated?lastVehicleTime:lastTime;
    const state=transitStateWithTraffic(index,trip,at,simulated || traffic?.bubbleLanePaths ? traffic : null);
    return state?.xy ? {time:at,meter:state.meter,speed:state.speed,xy:state.xy,stopped:state.stopped,simulated,
      mode:trip[2],drawn:rendered.has(id)} : null;
  };
  tick.trips=()=>index.active(lastTime??clock.seconds()).map(trip=>({id:trip[0],mode:trip[2],simulated:Boolean(traffic?.runsTrip?.(trip[0]))}));
  // Screenshot runs (perf.js show): the timetable is ready and the last tick ran with the current camera.
  const synced=()=>index.ready(clock.seconds()) && camera.position.x===lastEyeX && camera.position.y===lastEyeY && camera.position.z===lastEyeZ;
  return {index,tick,readTrip,footprints:tick.footprints,stats:tick.stats,stateOf:tick.stateOf,trips:tick.trips,trafficObstacles,synced,get drawn(){return Number.isFinite(lastVehicleTime);}};
}
