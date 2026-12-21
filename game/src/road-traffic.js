import {AdditiveBlending,CapsuleGeometry,Color,DynamicDrawUsage,InstancedMesh,Matrix4,MeshBasicMaterial,MeshStandardMaterial,Object3D,Vector3} from 'three';
import {CarMotion, ROAD_TICK_MS, trafficWedge, uploadInstances} from './traffic-motion.js';
import {fleetInstances,variation,vehicleTemplate} from './vehicle-fleet.js';
import {buildTrafficLanes,trafficClock,localTraffic,trafficBody,resolveFlowCrossings} from './road-flow.js';
import {createTrafficLod, projectedTrafficLength} from './traffic-lod.js';
import {selectTrafficIndices, TRAFFIC_HYSTERESIS_METRES} from './traffic-presentation.js';
import {registerWarmup} from './warmup.js';
import {blendTailColor, duskTrafficLighting, trafficLampPoints} from './road-traffic-lighting.js';

export function trafficControls() {
  const panel=document.getElementById('traffic-label'), toggle=document.getElementById('traffic-show');
  panel.hidden=false;
  const label=document.getElementById('traffic-state');
  return {toggle,report(level,count,timeLapse=false) {
    const demand=level>=.72?'heavy':level>=.38?'moderate':'light';
    const value='Road traffic · '+demand+(count==null?'':' · '+count+' nearby')+(timeLapse?' · time-lapse estimate':'');
    if(label.textContent!==value)label.textContent=value;
    label.dataset.count=count??'';
  }};
}

// Readouts on the traffic label, written at most 4 times a second (docs/MUNICIPAL.md); the latest
// values always land, through a trailing timer when the simulation then goes quiet.
function throttledReadout(element,report,interval=250){
  const pending=new Map();
  let last=-Infinity,timer=null,reportArgs=null;
  function flush(){
    timer=null;last=performance.now();
    for(const [key,value] of pending){const text=String(value);if(element.dataset[key]!==text)element.dataset[key]=text;}
    pending.clear();
    if(reportArgs){report(...reportArgs);reportArgs=null;}
  }
  function schedule(){
    if(timer)return;
    const wait=last+interval-performance.now();
    if(wait<=0)flush();else timer=setTimeout(flush,wait);
  }
  return {set(key,value){pending.set(key,value);schedule();},report(...args){reportArgs=args;schedule();}};
}

// minPixels: vehicles whose length projects below this many device pixels are not drawn (device profile; 0 draws all).
// drawMetres, nearCapacity, farCapacity: device profile (vehicleDrawMetres, vehicleNearCapacity, vehicleFarCapacity).
export function streetTraffic({profile,date,model,streaming,controls,clock,scene,sunVector={y:1},simulation:given,vehicleFootprints=()=>[],transitDrawn=()=>true,minPixels=0,
  drawMetres=3000,nearCapacity=64,farCapacity=512,repeatable=false}) {
  // Without the lane simulation (the default since 13 December) any falsy value means none: the estimated flow alone.
  const simulation=given||null;
  const ui=trafficControls(), demand=trafficClock(profile,date);
  const readout=throttledReadout(document.getElementById('traffic-state'),(...args)=>ui.report(...args));
  const flowHistory={}, joins=repeatable ? null : new Map();
  // Avoid repeated tile index lookups. Cache both bridges and ordinary roads
  // until the tile set changes, still sampling the surface at each car's position.
  const surfaces=new Map();
  function roadSurface(deck){
    let surface=surfaces.get(deck);
    if(!surface){
      surface=model.roadDecks.get(deck)??model.elevation;
      surfaces.set(deck,surface);
    }
    return surface;
  }
  const elevation=c=>roadSurface(c.deck)(c.x,c.z);
  let roadsChanged=true, rebuild=true, paths=[], lastTime,lastX,lastZ,lastEnabled,lastNight,density=null;
  const roadTiles=new Map();  // tile key -> {roads, box}: leaf roads of the estimated flow (see the tick)
  // The lane network's coverage boxes in the model frame, so that a point is tested without a projection.
  const laneBoxes=(simulation?.coverage??[]).map(([w,s,e,n])=>{
    const [x0,z0]=model.project([w,n]),[x1,z1]=model.project([e,s]);
    return [Math.min(x0,x1),Math.min(z0,z1),Math.max(x0,x1),Math.max(z0,z1)];
  });
  const insideLanes=(x,z)=>{for(const b of laneBoxes)if(x>=b[0] && x<=b[2] && z>=b[1] && z<=b[3])return true;return false;};
  const skipCovered=path=>path.insideLanes, outsideLanes=(x,z)=>!insideLanes(x,z);
  streaming.onChange(()=>{rebuild=true;surfaces.clear();});
  const groups=new Map(), looks=new Map(), capacity=nearCapacity;
  // Crossing checks and both render levels use the same car model. Keep
  // the palette colour in linear space for repeated instance writes.
  function lookFor(id){
    let look=looks.get(id);
    if(!look){
      look={spec:trafficBody(profile,id),...variation(profile.palette,id)};
      look.color=new Color(look.spec.paint??look.paint);
      looks.set(id,look);
    }
    return look;
  }
  const bodyFor=id=>lookFor(id).spec;
  const moving=[];
  const screenMargin=1.12;
  const transform=new Object3D(),lampColor=new Color();
  let lastTransitDrawn, lastSpeed, lastRevision=-1,signalMeshes=[],latest=[],farCount=0,disposed=false;
  let lampState=duskTrafficLighting(90);
  let selectedTrafficIds=new Set();
  const projectedPoint=new Vector3();
  let lastEyeX,lastEyeY,lastEyeZ,lastZoom,lastViewportHeight;
  const camera = controls.object, viewport = controls.domElement;
  const visibleCars = new Map();
  function inspectCar(id) {
    const car = visibleCars.get(id), spec = looks.get(id)?.spec;
    if (!car || !spec) return null;
    return {id:'traffic-'+id,properties:{kind:'vehicle',name:spec.name,inspectionRows:{
      Type:spec.body,Speed:Number.isFinite(car.speed) ? Math.round(car.speed*3.6)+' km/h' : null,
      Indicator:car.indicator,Braking:car.braking?'Yes':null,Evidence:'Simulated road traffic'}}};
  }
  const lampPoints=trafficLampPoints(scene,nearCapacity+farCapacity);
  const far = createTrafficLod({scene, capacity: farCapacity, inspect: inspectCar});
  const palette=Object.fromEntries(Object.entries({green:'#32fc7a',red:'#ff3125',amber:'#ffb026',off:'#454a43'}).map(([k,v])=>[k,new Color(v)]));
  const walkers=new InstancedMesh(new CapsuleGeometry(.22,1.08,3,7),new MeshStandardMaterial({color:'#3e6481'}),128);
  walkers.count=0;walkers.frustumCulled=false;walkers.name='Pedestrians on crossings';scene.add(walkers);
  const walkerIds = [], visibleWalkers = new Set();
  walkers.userData.inspectMoving = hit => {
    const id = walkerIds[hit.instanceId];
    return {read:() => visibleWalkers.has(id) ? {id:'pedestrian-'+id,properties:{
      kind:'pedestrian',inspectionRows:{Activity:'Using crossing',Crossing:id,Evidence:'Simulated pedestrian'}}} : null};
  };
  function paintSignals(seconds){
    const active=new Set();let changed=false;
    for(const mesh of signalMeshes){
      const lenses=mesh.userData.signalLenses,old=mesh.userData.activeLenses??=[];
      let dirty=false;
      for(let i=0;i<lenses.length;i++){
        const lens=lenses[i],aspect=simulation.headAspect(lens.id,seconds);
        const key=aspect===lens.aspect?aspect:'off';
        if(key!=='off')active.add(key);
        if(old[i]===key)continue;
        mesh.setColorAt(i,palette[key]);old[i]=key;dirty=true;
      }
      if(dirty){mesh.instanceColor.needsUpdate=true;changed=true;}
    }
    readout.set('signalColors',[...active].join(','));
    return changed;
  }
  function instances(spec,older){
    const template=vehicleTemplate(spec,{older});
    template.lighting(true);
    const placements=Array.from({length:capacity},()=>({transform:new Matrix4(),paint:'#ffffff'}));
    const group=fleetInstances(template,placements,{batchTrim:true});
    // Every body part uses the same car order and world transforms.
    const matrices=group.children[0].instanceMatrix.setUsage(DynamicDrawUsage);
    for(const mesh of group.children){
      mesh.instanceMatrix=matrices;
      mesh.frustumCulled=false;mesh.count=0;
      if(['indicatorLeft','indicatorRight','tail'].includes(mesh.name)){
        mesh.material=new MeshBasicMaterial({color:'#ffffff'});
        mesh.userData.lamp=true;
        mesh.setColorAt(0,new Color());
      }
    }
    return {template,group};
  }
  // Shader warm-up (warmup.js): one near body per vehicle spec, compiled at idle before the first car.
  for(const spec of profile.models??[])for(const older of spec.shape?[false]:[false,true])
    registerWarmup('road traffic '+spec.id,()=>instances(spec,older).group);
  function batch(spec,older,night) {
    const key=spec.id+(older?'/older':'');
    if(!groups.has(key)){
      const {template,group}=instances(spec,older);
      group.name='Road traffic '+key;
      const ids = [];
      group.userData.inspectMoving = hit => {
        const id = ids[hit.instanceId];
        return {read: () => inspectCar(id)};
      };
      scene.add(group);groups.set(key,{group,template,ids,count:0,night:null});
    }
    const b=groups.get(key);
    if(b.night!==night){
      b.template.lighting(night);
      for(const mesh of b.group.children)if(mesh.material.blending===AdditiveBlending)mesh.visible=night;
      b.night=night;
    }
    const lampStep=Math.round(lampState.dusk*100);
    if(b.lampDusk!==lampStep){
      for(const mesh of b.group.children)if(mesh.name==='head')mesh.material.emissiveIntensity=lampState.headIntensity;
      b.lampDusk=lampStep;
    }
    return b;
  }
  // Drawn vehicles follow the camera, not the look-at point: every car within the draw distance of the eye
  // (10 % more for a car already drawn), in the frustum and not smaller than minPixels. Lane-simulation cars are the
  // whole network at the shown time (traffic-frames.js); the estimated flow fills only the roads outside the lane
  // network, at the same time, so no street changes population with the camera (REPORT.md section 16).
  const shortestCar=Math.min(4.6,...(profile.models??[]).map(model=>model.length).filter(Number.isFinite));
  let effectiveDraw=drawMetres,lastClock,previousCutoff=Infinity;
  // Per-frame scratch of the draw selection (see the tick).
  const laneDraw=new Map(), candidateIds=[], farItem={};
  let candidateDistance=new Float64Array(0),candidateVisible=new Uint8Array(0),visibleDistance=new Float64Array(0),drawSerial=0;
  class LaneCar{
    constructor(id){this.id=id;}
    get xy(){return simulation.net.unproject(this.netX,this.netZ);}
  }
  // Network frame -> model frame and back, as affine maps (both projections are linear in longitude and latitude).
  let affine=null;
  function networkToModel(){
    if(affine)return affine;
    const f=(x,z)=>model.project(simulation.net.unproject(x,z)),g=(x,z)=>simulation.net.project(model.unproject(x,z));
    const [x0,z0]=f(0,0),[x1,z1]=f(1000,0),[x2,z2]=f(0,1000),[u0,v0]=g(0,0),[u1,v1]=g(1000,0),[u2,v2]=g(0,1000);
    return affine={x0,z0,xx:(x1-x0)/1000,zx:(z1-z0)/1000,xz:(x2-x0)/1000,zz:(z2-z0)/1000,
      ix0:u0,iz0:v0,ixx:(u1-u0)/1000,izx:(v1-v0)/1000,ixz:(u2-u0)/1000,izz:(v2-v0)/1000};
  }
  let building=null, pendingRoads=null;
  // Joining the road network can take longer than a frame in dense districts.
  // Keep the last complete set until lanes and their coverage are both ready.
  function* buildRoads(args){
    const next=yield* buildTrafficLanes(...args);
    if(simulation && !simulation.inBubble)for(let i=0;i<next.length;i++){
      if(i && i%128===0)yield;
      next[i].insideLanes=next[i].parts.every(part=>laneBoxes.some(b=>
        [part.x,part.x+part.dx*part.len].every(x=>x>=b[0] && x<=b[2]) && [part.z,part.z+part.dz*part.len].every(z=>z>=b[1] && z<=b[3])));
    }
    return next;
  }
  function advanceRoads(){
    if(disposed)return;
    if(!building){
      building=buildRoads(pendingRoads);
      pendingRoads=null;
    }
    const end=performance.now()+2;
    do{
      const result=building.next();
      if(result.done){
        paths=result.value;
        lastTime=undefined; // redraw even while paused
        building=null;
        if(!pendingRoads)return;
        building=buildRoads(pendingRoads);
        pendingRoads=null;
        break;
      }
    }while(performance.now()<end);
    setTimeout(advanceRoads,0);
  }
  const speckPixels=12;
  // Checks (check-vehicle-identity.mjs): what each drawn vehicle was drawn as in the last tick that drew, while on.
  let drawnLog=null;
  function tick(now,transitChanged=false){
    if(disposed)return false;
    const time=clock.seconds(), {x,z}=controls.target, enabled=ui.toggle.checked;
    const night=document.getElementById('stop-light').value==='night';
    lampState=duskTrafficLighting(Math.asin(Math.max(-1,Math.min(1,sunVector.y)))*180/Math.PI);
    const eye = camera.position, zoom = camera.zoom;
    const viewportHeight = viewport.clientHeight;
    const timeLapse=clock.speed>=600;
    // Every frame the clock runs: the worker is told the shown time and the cars are interpolated to it.
    simulation?.setBubble?.(model.unproject(x,z));
    const snapshot=simulation && !timeLapse ? simulation.carsAt(time,clock.speed) : null;
    const laneCars=simulation?.inBubble && simulation.frames && !simulation.frames.ready ? null : snapshot;
    const shown=simulation && !timeLapse ? simulation.displayTime(null,time) : time;
    const sameView = eye.x === lastEyeX && eye.y === lastEyeY && eye.z === lastEyeZ &&
      zoom === lastZoom && viewportHeight === lastViewportHeight;
    const hasTransit=transitDrawn();
    if(!transitChanged && !rebuild && sameView && lastTransitDrawn===hasTransit && lastSpeed===clock.speed && (!simulation || lastRevision===simulation.revision) && lastTime===shown && lastClock===time && lastX===x && lastZ===z &&
      enabled===lastEnabled && lastNight===night)return false;
    lastTransitDrawn=hasTransit;lastSpeed=clock.speed;
    lastEyeX=eye.x;lastEyeY=eye.y;lastEyeZ=eye.z;lastZoom=zoom;lastViewportHeight=viewportHeight;
    camera.updateMatrixWorld();
    if(rebuild){
      // Roads of the estimated flow come from leaf tiles only (an HLOD parent carries none). A tile's roads stay
      // while the tile is within the flow's radius, after it is evicted or replaced by its parent: otherwise a road
      // and its cars vanished for seconds at the far end of the draw distance when its leaf gave way to the
      // parent. Tiles in key order, so the merged paths (and car ids) do not depend on the order of arrival.
      // Captures keep only the loaded tiles: a preset then looks the same whichever presets ran before it.
      if(repeatable){roadTiles.clear();roadsChanged=true;}
      for(const r of streaming.manager.loaded()){
        if(!r.result?.trafficRoads?.length)continue;
        // A reloaded leaf has the same roads for this immutable scene.
        if(!roadTiles.has(r.key))roadsChanged=true;
        roadTiles.set(r.key,{roads:r.result.trafficRoads,box:r.box});
      }
      const keepWithin=(simulation?.net?.limits?.mobileLanes?1:2)*1.4*1.1*drawMetres;
      for(const [key,tile] of roadTiles){
        const b=tile.box;
        if(b?.min && Math.hypot(Math.max(b.min.x-eye.x,0,eye.x-b.max.x),Math.max(b.min.z-eye.z,0,eye.z-b.max.z))>keepWithin){
          roadTiles.delete(key);
          roadsChanged=true;
        }
      }
      if(roadsChanged){
        const roads=[...roadTiles].sort((a,b)=>a[0]<b[0]?-1:a[0]>b[0]?1:0).flatMap(([,tile])=>tile.roads);
        const args=[roads,model.project,profile.behaviour?.ambientDemand,density,joins];
        if(!repeatable && (building || paths.length)){
          // Keep the last complete street set while joining the next one.
          // Finish the active job even on long pans, coalescing newer inputs.
          pendingRoads=args;
          if(!building)advanceRoads();
        }else{
          const job=buildRoads(args);
          let result;
          do { result=job.next(); } while(!result.done);
          paths=result.value;
        }
        roadsChanged=false;
      }
      signalMeshes=model.streetSpace.children.filter(m=>m.userData.signalLenses);
      rebuild=false;
    }
    lastTime=shown;lastClock=time;lastX=x;lastZ=z;lastEnabled=enabled;lastNight=night;
    // The estimated flow is independent of the lane simulation and runs on the clock; lane cars, signals and
    // walkers on the shown time of the snapshots (equal to the clock once the worker keeps up).
    const at=demand(time);
    const center=model.unproject(x,z);
    const detailed=simulation?.covered(center);
    lastRevision=simulation?.revision;
    // Nothing is drawn beyond the far edge of the haze: the fog (view depth, as three.js applies it) has turned a
    // vehicle there into the background colour. A car at view depth `haze` can be up to 1/cos of the corner angle
    // farther from the eye than that, about 1.25 times on a phone in portrait; the depth test below is exact.
    const haze=scene.fog?.far ?? Infinity;
    const limit3=Math.min(drawMetres,1.25*haze);
    // Horizontal reach of the draw distance from the eye's ground point.
    const height=Math.max(0,eye.y-model.elevation(eye.x,eye.z));
    const reach=Math.sqrt(Math.max(0,(1.1*limit3)**2-height**2));
    let cars=[], obstacles;
    if(enabled && (hasTransit || timeLapse)){
      if(laneCars){
        // One reused object per car (by worker number, or id in captures) and an affine map from the network frame
        // to the model frame (both are linear in longitude and latitude): no object or array per car and frame.
        const map=networkToModel(), ex=map.ix0+eye.x*map.ixx+eye.z*map.ixz, ez=map.iz0+eye.x*map.izx+eye.z*map.izz;
        drawSerial++;
        for(const c of laneCars){
          let cx=c.x,cz=c.z;
          if(cx===undefined){[cx,cz]=simulation.net.project(c.xy);}
          if((cx-ex)**2+(cz-ez)**2>reach**2)continue;
          const key=c.number??c.id;
          let d=laneDraw.get(key);
          if(!d){d=new LaneCar(c.id);laneDraw.set(key,d);}
          d.netX=cx;d.netZ=cz;d.x=map.x0+cx*map.xx+cz*map.xz;d.z=map.z0+cx*map.zx+cz*map.zz;
          d.lane=c.lane;d.m=c.m;d.dx=c.dx;d.dz=c.dz;d.deck=c.deck;d.speed=c.speed;d.braking=c.braking;
          d.indicator=c.indicator;d.length=c.length;d.width=c.width;d.changingLane=c.changingLane;d.t=shown;d.serial=drawSerial;
          cars.push(d);
        }
        if(laneDraw.size>2*cars.length+256)for(const [key,d] of laneDraw)if(d.serial!==drawSerial)laneDraw.delete(key);
      }
      // The estimated flow on roads outside the lane network (everywhere at 600x and more). It is computed 40 %
      // beyond the drawn reach, so a lane enters the flow's queue history before it can be seen.
      // Captures (repeatable): no queue history, which depends on the order in which tiles arrived. No count limit
      // here: a cut by distance from the eye also counted cars inside the lane network, which are not drawn, and
      // cars at the cut appeared and vanished as the camera moved; the render selection below caps what is drawn.
      // In the moving boundary strip, keep cars already on screen before
      // showing newly seeded lane cars in the same space. Do not displace
      // an established lane car. Only inspect the strip during a handover.
      const arriving=new Set();
      const showFlow=(x,z,id,dx,dz)=>{
        const distance=(simulation.flowDistance??simulation.bubbleDistance)(model.unproject(x,z),dx,dz);
        if(repeatable || Math.abs(distance)>simulation.bubbleStep || !selectedTrafficIds.has(id))return distance>0;
        let nearby;
        for(const other of cars){
          if((x-other.x)**2+(z-other.z)**2>=7**2)continue;
          if(selectedTrafficIds.has(other.id)){
            if(distance<=0)return false;
            continue;
          }
          (nearby??=[]).push(other);
        }
        if(nearby)for(const other of nearby)arriving.add(other);
        return true;
      };
      // The lane handover callback can change the visible set. Only filter
      // pure estimated flow early, keeping its entire simulation history.
      // Pixel-limited profiles use the unfiltered set for their far boundary.
      const filter=laneCars ? (simulation.inBubble ? showFlow : outsideLanes)
        : minPixels>0 ? null : trafficWedge(camera,screenMargin);
      obstacles=vehicleFootprints();
      const flow=localTraffic(paths,at,eye.x,eye.z,1.4*reach,Infinity,{profile,history:repeatable?null:flowHistory,
        outputRadius:laneCars?1.4*reach:reach,unsorted:!laneCars,
        bodies:obstacles,elevation,skip:laneCars && !simulation.inBubble ? skipCovered : null,
        include:filter});
      if(arriving.size)cars=cars.filter(c=>!arriving.has(c));
      for(const c of flow){
        if(c.dist>reach**2)continue;
        c.t=time;cars.push(c);
      }
    }
    if(cars.length){
      const limit=nearCapacity+farCapacity;
      // Captures (repeatable) select without the previous frame's choice: how many frames ran while the camera
      // flew to a preset varies, and a far car kept by the hysteresis made one pixel differ between runs.
      const previous=repeatable?new Set():selectedTrafficIds;
      // Candidates in parallel arrays, grown as needed and reused (no object per car and frame).
      const n=cars.length;
      if(candidateDistance.length<n){candidateDistance=new Float64Array(2*n);candidateVisible=new Uint8Array(2*n);visibleDistance=new Float64Array(2*n);candidateIds.length=2*n;}
      const far3=Math.min(camera.far,haze);
      // Try the previous budget boundary first. A car beyond the horizontal
      // radius cannot beat a full set of nearer cars, even on a bridge and
      // with the entire hysteresis bonus. On a jump or sparse view, finish
      // the deferred candidates in this same tick before selecting anything.
      const trial=previousCutoff+50, radius2=(trial+TRAFFIC_HYSTERESIS_METRES+1e-5)**2;
      const limited=limit>0 && n>limit && radius2<reach**2;
      let visibleCount=0,inside=0;
      for(let pass=0;pass<2;pass++){
        for(let i=0;i<n;i++){
          const car=cars[i];
          if(limited){
            const deferred=(car.dist??((car.x-eye.x)**2+(car.z-eye.z)**2))>radius2;
            if(deferred!==(pass===1)){
              if(pass===0)candidateVisible[i]=0;
              continue;
            }
          }
          const surface=roadSurface(car.deck);
          car.y=surface(car.x,car.z);  // kept for drawing below
          projectedPoint.set(car.x,car.y+.43,car.z);
          const dist3=projectedPoint.distanceTo(eye);
          projectedPoint.applyMatrix4(camera.matrixWorldInverse);
          const depth=-projectedPoint.z;
          projectedPoint.applyMatrix4(camera.projectionMatrix);
          const range=previous.has(car.id)?1.1*drawMetres:drawMetres;
          const visible=dist3<=range && depth>=camera.near && depth<=far3 && Math.abs(projectedPoint.x)<=screenMargin && Math.abs(projectedPoint.y)<=screenMargin;
          candidateVisible[i]=visible?1:0;
          if(!visible)continue;
          candidateIds[i]=car.id;candidateDistance[i]=dist3*dist3;
          visibleDistance[visibleCount++]=dist3;
          if(dist3<=trial)inside++;
        }
        if(!limited || (inside>=limit && visibleCount>limit))break;
      }
      // Most phone views are below capacity. Preserve source order
      // directly instead of sorting by distance and then undoing the sort.
      const keep=new Set(), kept=[];
      if(visibleCount<=limit){
        for(let i=0;i<n;i++)if(candidateVisible[i]){keep.add(cars[i].id);kept.push(cars[i]);}
      }else{
        const chosen=selectTrafficIndices(candidateIds,candidateDistance,candidateVisible,n,previous,limit);
        for(const i of chosen.sort((a,b)=>a-b)){keep.add(cars[i].id);kept.push(cars[i]);}
      }
      cars=kept;
      resolveFlowCrossings(paths,cars,obstacles,profile,elevation,repeatable?null:flowHistory,shown,bodyFor);
      selectedTrafficIds=keep;
      // The distance within which every car is drawn this frame: the profile's, where the shortest car falls
      // below minPixels, and where the render budget ends (check-vehicle-continuity.mjs tests pops inside it).
      const scale=viewportHeight*camera.projectionMatrix.elements[5]/2;
      const sorted=visibleCount>limit ? visibleDistance.subarray(0,visibleCount).sort() : null;
      previousCutoff=visibleCount>limit?sorted[limit-1]:Infinity;
      effectiveDraw=Math.min(drawMetres,haze,minPixels>0?shortestCar*scale/minPixels:Infinity,previousCutoff);
    }else{selectedTrafficIds.clear();effectiveDraw=Math.min(drawMetres,haze);}
    const lampChanged=simulation && paintSignals(shown);
    const people=detailed?simulation.walkers(center,300,shown,true).slice(0,128):[];
    const hadWalkers=walkers.count;walkers.count=people.length;
    visibleWalkers.clear();
    for(const [i,{id,xy}] of people.entries()){
      walkerIds[i]=id; visibleWalkers.add(id);
      const [px,pz]=model.project(xy);
      transform.position.set(px,model.elevation(px,pz)+1.2,pz);
      transform.rotation.set(0,0,0);transform.updateMatrix();walkers.setMatrixAt(i,transform.matrix);
    }
    walkers.boundingSphere=null;
    walkers.instanceMatrix.needsUpdate=true;
    readout.set('sampledSeconds',shown);
    readout.set('network',timeLapse?'time-lapse estimate':detailed?'lane simulation':'estimated flow');
    let indicators=0,braking=0;
    for(const c of cars){if(c.indicator)indicators++;if(c.braking)braking++;}
    readout.set('indicators',indicators);readout.set('braking',braking);readout.set('walkers',people.length);
    latest=cars;
    visibleCars.clear();
    const changed=lampChanged || people.length>0 || hadWalkers>0 || cars.length>0 || farCount>0 ||
      [...groups.values()].some(b=>b.count>0);
    moving.length=0;
    for(const b of groups.values())b.count=0;
    farCount=0;
    lampPoints.begin(lampState.dusk);
    far.begin();
    // Nearest first, so the full models go to the nearest cars and the rest become far boxes.
    cars.sort((a,b)=>(a.x-eye.x)**2+(a.z-eye.z)**2-(b.x-eye.x)**2-(b.z-eye.z)**2 || (a.id<b.id?-1:a.id>b.id?1:0));
    let near=0;
    if(drawnLog)drawnLog.length=0;
    for(const c of cars){
      const look=lookFor(c.id);
      visibleCars.set(c.id,c);
      const surface=roadSurface(c.deck);
      transform.position.set(c.x,(c.y??surface(c.x,c.z))+.43,c.z);
      const pixels=projectedTrafficLength(camera,transform.position,look.spec.length,viewportHeight);
      if(pixels<minPixels*(selectedTrafficIds.has(c.id)?.8:1))continue;
      transform.rotation.set(0,Math.atan2(-c.dz,c.dx),0);
      // The slope only for cars larger than a speck (two more height lookups each).
      if(pixels>=speckPixels)transform.rotateZ(Math.atan((surface(c.x+2*c.dx,c.z+2*c.dz)-surface(c.x-2*c.dx,c.z-2*c.dz))/4));
      transform.updateMatrix();
      // Full models only for cars at least 32 px long (nearest first, up to nearCapacity); every other car is a far
      // box, or not drawn when the far budget of its shape is spent (never promoted to a full model). Both switches
      // have a 10 % hysteresis on the car's previous form (none in captures, as the selection above): a car at a
      // switch distance kept changing form while the camera moved (REPORT.md section 30).
      const was=repeatable?null:look.layer;
      const speck=pixels<speckPixels*(was==='speck'?1:.9), full=near<nearCapacity && pixels>=32*(was==='model'?.9:1);
      look.layer=full?'model':speck?'speck':'box';
      if(!full){
        // One object for every far box of the frame (place() reads it and keeps nothing).
        farItem.id=c.id;farItem.spec=look.spec;farItem.matrix=transform.matrix;farItem.paint=look.color;farItem.night=lampState.dusk;
        farItem.braking=!!c.braking;farItem.indicator=c.indicator;farItem.seconds=shown;farItem.speck=speck;
        if(far.place(farItem)){lampPoints.place(transform.matrix,look.spec);farCount++;drawnLog?.push([c.id,look.layer,look.spec.id,look.spec.paint??look.paint,c instanceof LaneCar?'lane':'flow',c.x,c.z,pixels]);}
        continue;
      }
      const lamps=lampPoints.place(transform.matrix,look.spec);
      near++;
      const b=batch(look.spec,!look.spec.shape && look.older,night);
      if(!repeatable && clock.speed===1){
        const pose=look.motion??=new CarMotion();
        if(pose.push(transform,now,shown,was==='model')){
          pose.batch=b;pose.index=b.count;pose.lamps=lamps;pose.spec=look.spec;
          moving.push(pose);
        }
      }else look.motion=null;
      b.group.children[0].setMatrixAt(b.count,transform.matrix);
      for(const mesh of b.group.children){
        if(mesh.userData.lamp){
          const blink=Math.floor(shown*2.8)%2===0;
          const bright=blink && ((mesh.name==='indicatorLeft' && c.indicator==='left') || (mesh.name==='indicatorRight' && c.indicator==='right'));
          if(mesh.name==='tail'){
            if(c.braking)lampColor.set('#ff3a22');
            else blendTailColor(lampColor,lampState.dusk);
          }else lampColor.set(bright?'#ffae22':'#663e18');
          mesh.setColorAt(b.count,lampColor);
        }else if(mesh.instanceColor)mesh.setColorAt(b.count,look.color);
      }
      b.ids[b.count]=c.id;
      b.count++;
      drawnLog?.push([c.id,'model',look.spec.id+(!look.spec.shape && look.older?'/older':''),look.spec.paint??look.paint,c instanceof LaneCar?'lane':'flow',c.x,c.z,pixels]);
    }
    for(const id of looks.keys())if(!visibleCars.has(id))looks.delete(id);
    for(const b of groups.values()){
      b.group.visible=b.count>0;
      uploadInstances(b.group.children[0].instanceMatrix,b.count);
      for(const mesh of b.group.children){
        mesh.count=b.count;mesh.boundingSphere=null;
        if(mesh.instanceColor)uploadInstances(mesh.instanceColor,b.count);
      }
    }
    lampPoints.end();
    far.end();
    readout.set('far',farCount);
    readout.report(at.level,cars.length,timeLapse);
    return changed;
  }
  tick.displayTime=seconds=>clock.speed<600 && simulation ? simulation.displayTime(null,seconds) : seconds;
  // Only update transforms on frames the city is already drawing.
  // Simulation and selection still run once per road tick.
  tick.present=now=>{
    if(!moving.length)return;
    const finished=clock.speed!==1 || now-moving[0].time>=ROAD_TICK_MS;
    let lights=false;
    for(const pose of moving){
      pose.sample(finished?pose.time+ROAD_TICK_MS:now,transform);
      pose.batch.group.children[0].setMatrixAt(pose.index,transform.matrix);
      pose.batch.moved=true;
      if(pose.lamps!=null){
        lampPoints.move(pose.lamps,transform.matrix,pose.spec);
        lights=true;
      }
    }
    if(lights)lampPoints.upload();
    for(const b of groups.values())if(b.moved){
      uploadInstances(b.group.children[0].instanceMatrix,b.count);
      for(const mesh of b.group.children)mesh.boundingSphere=null;
      b.moved=false;
    }
    if(finished)moving.length=0;
  };
  tick.snapshot=()=>latest;
  tick.recordDrawn=on=>{drawnLog=on?drawnLog??[]:null;};
  tick.drawn=()=>drawnLog?.slice()??[];
  tick.drawDistance=()=>effectiveDraw;
  tick.enabled=()=>ui.toggle.checked;
  tick.setDensity=index=>{density=index;roadsChanged=true;rebuild=true;};
  // Screenshot runs (perf.js show): the last tick ran with the current camera and no road rebuild is pending.
  tick.synced=()=>!building && !rebuild && camera.position.x===lastEyeX && camera.position.y===lastEyeY && camera.position.z===lastEyeZ;
  tick.dispose=()=>{
    if(disposed)return;
    disposed=true;
    surfaces.clear();
    building=pendingRoads=null;
    lampPoints.dispose();
    far.dispose();
    for(const b of groups.values()){
      scene.remove(b.group);
      const templateMaterials=new Set();
      b.template.root.traverse(node=>{if(node.isMesh)templateMaterials.add(node.material);});
      const extraMaterials=new Set();
      for(const mesh of b.group.children){
        mesh.dispose();
        if(!templateMaterials.has(mesh.material))extraMaterials.add(mesh.material);
      }
      for(const material of extraMaterials)material.dispose();
      b.template.dispose();
    }
    groups.clear();
    moving.length=0;
    looks.clear();
    visibleCars.clear();
    visibleWalkers.clear();
    scene.remove(walkers);
    walkers.geometry.dispose();
    walkers.material.dispose();
    walkers.dispose();
  };
  return tick;
}
