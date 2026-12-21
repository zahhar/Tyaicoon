// SPDX-License-Identifier: GPL-3.0-or-later
import * as T from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {createFlightLayer} from './flight-entry.js';
import {createPracticeField} from './flight-apron.js';
import {chooseProfile,readSignals} from './device-profile.js';
import schedule from '../tests/fixtures/flights.json';
import airfields from '../tests/fixtures/flight-network.json';

const params=new URLSearchParams(location.search);
const shots=params.has('shots');
document.body.classList.toggle('shots',shots);
const profile=chooseProfile({search:location.search,signals:readSignals()});
const get=id=>document.getElementById(id);
const canvas=document.querySelector('canvas'), slider=document.querySelector('input');
const renderer=new T.WebGLRenderer({canvas,antialias:true,preserveDrawingBuffer:shots});
renderer.setPixelRatio(Math.min(profile.pixelRatioMax,devicePixelRatio));
const scene=new T.Scene(),camera=new T.PerspectiveCamera(42,1,.5,25000);
const controls=new OrbitControls(camera,canvas);
const sun=new T.DirectionalLight(0xffefd7,2.1),sky=new T.HemisphereLight(0xf0faff,0xb5aba2,1.8);
sun.position.set(-450,560,-250);
scene.add(sun,sky);
const field=createPracticeField(scene);
// The shadow pass is only for the close-up review camera.
renderer.shadowMap.enabled=true;
renderer.shadowMap.type=T.PCFSoftShadowMap;
sun.castShadow=true;
sun.shadow.mapSize.set(1024,1024);
Object.assign(sun.shadow.camera,{left:-105,right:105,top:105,bottom:-105,near:1,far:1800});
sun.shadow.camera.updateProjectionMatrix();
sun.shadow.normalBias=.04;
sun.shadow.bias=-.00015;
scene.traverse(o=>{ if(o.isInstancedMesh) o.receiveShadow=true; });
const dome=new T.Mesh(new T.SphereGeometry(19500,32,16),new T.ShaderMaterial({
  uniforms:{horizon:{value:new T.Color()},zenith:{value:new T.Color()}},
  side:T.BackSide,depthWrite:false,
  vertexShader:`varying float h;
    void main(){h=normalize(position).y;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
  fragmentShader:`uniform vec3 horizon,zenith;varying float h;
    void main(){
      gl_FragColor=vec4(mix(horizon,zenith,smoothstep(-.1,.65,h)),1.);
      #include <colorspace_fragment>
    }`
}));
dome.renderOrder=-10;
scene.add(dome);
const airport=airfields.airfields[0];
// A tiny synthetic router for this apron. The unconnected fallback is tested separately.
const network={route(from,to) {
  const arrival=typeof from!=='string';
  const [x,z]=airport.stands.find(s=>s.id===(arrival?to:from)).stop;
  const [hx,hz]=airport.nodes[(arrival?from:to).node];
  const points=[[hx,hz],[90,hz],[90,z],[x,z]];
  return {points:arrival?points:points.reverse(),length:Math.abs(hx-90)+Math.abs(hz-z)+Math.abs(x-90)};
}};
const layer=createFlightLayer({scene,block:{schedule,options:{runway:'18'}},airfields,profile,network});
scene.getObjectByName('Scheduled aircraft').castShadow=true;
const shotsAt={lamps:43198.04,final:43193.08,touchdown:43200.08,takeoff:44139.08,above:43500.08,cockpit:43164.08};
let seconds,night=false,playing=false,previous=0;
function lighting(value) {
  night=value;
  get('night').setAttribute('aria-pressed',String(night));
  field.lights.setNight(night?1:0);
  dome.material.uniforms.horizon.value.setHex(night?0x374865:0xf6e8cd);
  dome.material.uniforms.zenith.value.setHex(night?0x070f24:0x669ece);
  sky.intensity=night?.48:1.75;
  sun.intensity=night?.36:2.05;
  sun.color.setHex(night?0xa9d2ff:0xfff1de);
  scene.background=new T.Color(night?0x101e35:0xb8d8eb);
  scene.fog=new T.FogExp2(night?0x152338:0xc2d7df,night?.00022:.00024);
}
const focus={}, delta=new T.Vector3(), previousFocus=new T.Vector3();
function subject() {
  const view=get('view').value;
  return view==='above'?null:layer.service.trips[view==='takeoff'?0:8];
}
function shot(key) {
  get('view').value=key;
  seconds=shotsAt[key];
  if(subject()){
    subject().sample(seconds,focus);
    previousFocus.set(focus.x,focus.y,focus.z);
  }
  const portrait=innerWidth<innerHeight;
  const pos={
    lamps:[-6,5,-1044,0,5,-1187,22],
    final:[-88,9,-1455,0,28,-1523,31],
    touchdown:[-76,4,-991,0,3,-1050,25],
    takeoff:[-100,7,533,0,14,372,20],
    above:[-530,820,320,210,0,0,47],
    cockpit:[0,0,0,0,0,0,10]
  }[key];
  camera.position.fromArray(pos);
  controls.target.fromArray(pos,3);
  camera.near=key==='cockpit'?50:key==='above'?35:2;
  camera.fov=pos[6]*(portrait?1.52:1);
  camera.updateProjectionMatrix();
  controls.enabled=key!=='cockpit';
  if(key==='lamps') lighting(true);
  if(controls.enabled) controls.update();
  else lighting(true);
}
function resize() {
  renderer.setSize(innerWidth,innerHeight,false);
  camera.aspect=innerWidth/innerHeight;
  camera.updateProjectionMatrix();
}
function draw() {
  const trip=subject();
  if(trip) {
    const p=focus;
    trip.sample(seconds,p);
    if(!controls.enabled) {
      camera.position.set(p.x+14*Math.sin(p.heading),p.y+4.4,p.z-14*Math.cos(p.heading));
      camera.lookAt(camera.position.x+1000*Math.sin(p.heading),camera.position.y-52.41,camera.position.z-1000*Math.cos(p.heading));
    } else {
      delta.set(p.x,p.y,p.z).sub(previousFocus);
      camera.position.add(delta);
      controls.target.add(delta);
      if(camera.position.y<3) camera.position.y=3;
      camera.lookAt(controls.target);
    }
    previousFocus.set(p.x,p.y,p.z);
  }
  sun.castShadow=!night&&!!trip;
  if(trip){
    sun.target.position.copy(previousFocus);
    sun.position.set(-450,560,-250).add(previousFocus);
  }
  dome.position.copy(camera.position);
  layer.frame(camera,seconds,night,schedule.date);
  renderer.render(scene,camera);
  slider.value=seconds;
  document.querySelector('output').value=new Date(seconds*1000).toISOString().slice(11,19);
}
function inspect() {
  const stats=layer.stats();
  const calls=renderer.info.render.calls;
  const fleet=scene.getObjectByName('Scheduled aircraft').parent;
  fleet.visible=false; renderer.render(scene,camera);
  const added=calls-renderer.info.render.calls;
  fleet.visible=true; draw();
  const projected=stats.aircraft.map(p=>{
    const v=new T.Vector3(p.x,p.y+2,p.z).project(camera);
    return [(v.x+1)*innerWidth/2,(1-v.y)*innerHeight/2];
  });
  const papi=[45,54,63,72].map(x=>{
    const v=new T.Vector3(x,1,-1050).project(camera);
    return [(v.x+1)*canvas.width/2,(1-v.y)*canvas.height/2];
  });
  return {profile:profile.name,added,stats,projected,papi,eye:camera.position.toArray(),lights:field.lights.stats()};
}
function show(key,dark=false) { lighting(dark); shot(key); draw(); }
resize();
show(Object.hasOwn(shotsAt,params.get('view'))?params.get('view'):'final',params.has('night'));
addEventListener('resize',()=>{resize();draw();});
get('view').onchange=e=>show(e.target.value,night);
get('night').onclick=()=>{lighting(!night);draw();};
get('play').onclick=()=>{playing=!playing;get('play').textContent=playing?'Pause':'Play';};
slider.oninput=()=>{seconds=Number(slider.value);draw();};
controls.addEventListener('change',()=>{if(!playing) draw();});
canvas.addEventListener('click',e=>layer.pick({x:2*e.clientX/innerWidth-1,y:1-2*e.clientY/innerHeight},camera,canvas));
renderer.setAnimationLoop(time=>{
  if(playing) {
    seconds+=Math.min(.1,(time-previous)/1000)*Number(get('speed').value);
    if(seconds>Number(slider.max)) seconds=Number(slider.min);
    if(get('view').value==='cockpit' && seconds>43196) shot('cockpit');
    draw();
  }
  previous=time;
});
window.__flightDemo={inspect,show,
  lamps(visible) {
    scene.getObjectByName('Flight lamps and pavement wash').visible=visible;
    renderer.render(scene,camera);
  },
  seek(t){seconds=t;draw();}};

if (params.has('loadCheck')) {
  renderer.setAnimationLoop(null);
  layer.dispose();
  sun.castShadow=false;
  const stands=[], flights=[];
  const types=['A320','E190','B738','A321'];
  for (let i=0;i<40;i++) {
    const id='S'+i;
    stands.push({id,stop:[145+(i%8)*58,500+Math.floor(i/8)*64],heading_deg:270,size_class:'C'});
    const minute=540+Math.floor(i*80/60);
    const movement={type:types[i%types.length],airline:'QJA',stand:id};
    flights.push({...movement,direction:'arrival',minute,flight_number:'QJ'+(100+i)});
    flights.push({...movement,direction:'departure',minute:minute+70,flight_number:'QJ'+(200+i)});
  }
  const runway={id:'18/36',length_m:2700,ends:[
    {designator:'18',threshold:[-250,0],heading_deg:180,elevation_m:0},
    {designator:'36',threshold:[-250,2700],heading_deg:0,elevation_m:0}
  ]};
  const fixture={id:'LOAD',runways:[runway],stands,nodes:[[-180,40],[-250,1800]],
    holds:[{runway:runway.id,end:'18',node:0}],
    exits:[{runway:runway.id,end:'18',node:1,distance_m:1800,kind:'ordinary'}]};
  const fixtureDay={version:1,airport:fixture.id,date:schedule.date,flights};
  const fleetLayer=createFlightLayer({scene,profile,airfields:{version:1,airfields:[fixture]},
    block:{schedule:fixtureDay,options:{runway:'18',intervalSeconds:80}}});
  const body=scene.getObjectByName('Scheduled aircraft');
  const fleet=body.parent;
  camera.position.set(348,1160,628);
  camera.up.set(0,0,-1);
  camera.lookAt(348,0,628);
  camera.fov=65;
  camera.updateProjectionMatrix();
  dome.position.copy(camera.position);
  const moment=36180;
  const frame=(t=moment)=>fleetLayer.frame(camera,t,false,fixtureDay.date);
  frame();
  renderer.render(scene,camera);
  window.__flightLoadCheck={
    inspect() {
      const {visible,triangles,paintBytes,movements,issues,dropped,aircraft}=fleetLayer.stats();
      const {calls}=renderer.info.render;
      const {textures,geometries}=renderer.info.memory;
      fleet.visible=false;
      renderer.render(scene,camera);
      const aircraftCalls=calls-renderer.info.render.calls;
      fleet.visible=true;
      renderer.render(scene,camera);
      const geometryBytes=fleet.children.reduce((sum,mesh)=>sum
        +Object.values(mesh.geometry.attributes).reduce((n,a)=>n+a.array.byteLength,0)
        +(mesh.geometry.index?.array.byteLength??0),0);
      return {profile:profile.name,standCount:stands.length,movements,issues,dropped,visible,
        parked:aircraft.filter(a=>a.phase==='parked').length,triangles,paintBytes,geometryBytes,
        poseBytes:40*16*Float32Array.BYTES_PER_ELEMENT,drawCalls:{total:calls,aircraft:aircraftCalls},
        memoryObjects:{textures,geometries},drawingBuffer:[canvas.width,canvas.height]};
    },
    async measure(sampleCount) {
      const raf=new Float64Array(sampleCount),flight=new Float64Array(sampleCount),submit=new Float64Array(sampleCount);
      let previous=0;
      for (let i=-30;i<sampleCount;i++) {
        const now=await new Promise(requestAnimationFrame);
        const start=performance.now();
        frame(moment+Math.sin(i/20)*3);
        const rendered=performance.now();
        renderer.render(scene,camera);
        const finish=performance.now();
        if (i>=0) { raf[i]=now-previous; flight[i]=rendered-start; submit[i]=finish-rendered; }
        previous=now;
      }
      const summarize=series=>{
        series.sort();
        return {p50:series[Math.floor(series.length*.5)],p95:series[Math.ceil(series.length*.95)-1],
          max:series.at(-1)};
      };
      return {samples:sampleCount,rafMs:summarize(raf),flightCpuMs:summarize(flight),renderSubmitMs:summarize(submit)};
    },
    spin(frames) {
      for (let i=0;i<frames;i++) frame(moment+Math.sin(i/20)*3);
    }
  };
}
