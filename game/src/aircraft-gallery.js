import * as T from 'three';
import {OrbitControls} from 'three/addons/controls/OrbitControls.js';
import {airframes} from './airframes.js';
import {createAircraftLayer, liveries, lookupAircraft} from './aircraft.js';
import {chooseProfile, readSignals} from './device-profile.js';
import {createGpuTimer, GPU_EXTENSION, summarizeFrames} from './gpu-timer.js';

const query=new URLSearchParams(location.search);
const shots=query.get('shots')==='1';
document.body.classList.toggle('shots',shots);
const profile=chooseProfile({search:location.search,signals:readSignals()});
const form=document.querySelector('form'), fields=form.elements;
const types=Object.keys(airframes), airlines=[...new Set(['DEFAULT',...Object.keys(liveries)])];
for(const type of types) fields.type.add(new Option(type,type));
for(const code of airlines) fields.airline.add(new Option(liveries[code]?.name ?? 'Neutral',code));

const renderer=new T.WebGLRenderer({canvas:document.querySelector('canvas'),antialias:true});
renderer.setPixelRatio(Math.min(profile.pixelRatioMax,devicePixelRatio));
renderer.shadowMap.type=T.PCFSoftShadowMap;
renderer.shadowMap.autoUpdate=false;
const scene=new T.Scene(), camera=new T.OrthographicCamera(-1,1,1,-1,-1500,6000);
const orbit=new OrbitControls(camera,renderer.domElement);
orbit.enablePan=false;
orbit.maxPolarAngle=Math.PI*.49;
orbit.maxZoom=12;
orbit.minZoom=.42;
const sun=new T.DirectionalLight();
sun.castShadow=true;
sun.shadow.mapSize.setScalar(profile.name==='high'?2048:1024);
sun.shadow.normalBias=.018;
sun.shadow.bias=-.0002;
const sky=new T.HemisphereLight();
scene.add(sky,sun,sun.target);

// Expansion joints and painted stand markings, drawn once. The tiling pattern stays in world metres.
function pavement() {
  const tile=document.createElement('canvas');
  tile.width=tile.height=1024;
  const c=tile.getContext('2d');
  for(let i=0;i<64;i++) {
    const tone=161+(i*31%9);
    c.fillStyle='rgb('+tone+','+(tone+5)+','+(tone+8)+')';
    c.fillRect(i%8*128,Math.floor(i/8)*128,128,128);
    c.strokeStyle='#79879388';
    c.strokeRect(i%8*128,Math.floor(i/8)*128,128,128);
  }
  c.strokeStyle='#514e40';
  c.lineWidth=7;
  c.beginPath(); c.moveTo(0,512); c.lineTo(365,512); c.stroke();
  c.strokeStyle='#f8c451'; c.lineWidth=4; c.stroke();
  c.fillStyle='#ffce62';
  for(let x=307;x<375;x+=27) c.fillRect(x,494,4,36);
  c.fillStyle='#eeeee5';
  c.fillRect(0,41,1024,5); c.fillRect(0,53,1024,5);
  c.fillStyle='#bc674a'; c.fillRect(0,46,1024,7);
  const map=new T.CanvasTexture(tile);
  map.wrapS=map.wrapT=T.RepeatWrapping;
  map.repeat.set(100,100);
  map.offset.set(.5,.5);
  map.colorSpace=T.SRGBColorSpace;
  map.anisotropy=4;
  const ground=new T.Mesh(new T.PlaneGeometry(5200,5200),new T.MeshStandardMaterial({map,roughness:.92}));
  ground.rotation.x=-Math.PI/2;
  ground.receiveShadow=true;
  return ground;
}
const ground=pavement();
scene.add(ground);
let layer, current, selected;
function resize() {
  renderer.setSize(innerWidth,innerHeight,false);
  if(current) show(current);
}
function frame(direction,target,width,height) {
  const aspect=innerWidth/innerHeight;
  const padding=shots?1.16:innerWidth<=540?1.19:1.5;
  const h=Math.max(height,width/aspect)*padding;
  camera.left=-h*aspect/2; camera.right=-camera.left;
  camera.top=h/2; camera.bottom=-camera.top;
  if(!shots && innerWidth<=540) {
    camera.top-=h*.09;
    camera.bottom-=h*.09;
  }
  camera.zoom=1;
  camera.updateProjectionMatrix();
  orbit.target.copy(target);
  camera.position.copy(target).addScaledVector(new T.Vector3(...direction).normalize(),Math.max(30,h*1.35));
  orbit.update();
  const distance=camera.position.distanceTo(target);
  scene.fog=new T.Fog(scene.background,distance+width*.62,distance+width*4);

}
function lighting(time,size,shadow) {
  const hour=Number(time.split(':')[0]);
  const dark=hour<6 || hour>=20, dusk=hour>=17 && hour<20;
  document.body.classList.toggle('night',dark);
  scene.background=new T.Color(dark?0x0d1e37:dusk?0xe4b49a:0xc2d8e6);
  sky.color.set(dark?0x8db5ee:0xe6f3ff);
  sky.groundColor.set(dark?0x354773:0xb0a497);
  sky.intensity=dark?.62:1.57;
  sun.color.set(dark?0xffead1:dusk?0xffbb7b:0xfff5df);
  sun.intensity=dark?.67:dusk?1.6:2.1;
  sun.position.set(-.65,dusk?.55:1,.52).multiplyScalar(size*1.6);
  const s=sun.shadow.camera;
  s.left=s.bottom=-size*.78; s.right=s.top=size*.78; s.far=size*5;
  s.updateProjectionMatrix();
  renderer.shadowMap.enabled=shadow;
  renderer.shadowMap.needsUpdate=shadow;
  layer.setNight(dark);
  return dark;
}
function reset(capacity) {
  selected=null;
  layer?.dispose();
  layer=createAircraftLayer({capacity});
  scene.add(layer.group);
}
function draw(seconds) {
  layer.setTime(seconds);
  renderer.render(scene,camera);
}
function show({type='BCS3',airline='BTI',photo='quarter',time='13:30',lod='near',landing=false,logo=true}={}) {
  const {airframe:a,livery:l}=lookupAircraft(type,airline);
  if(!['side','quarter','front','above','fin','reverse','all'].includes(photo)) photo='quarter';
  if(!['near','mid','far'].includes(lod)) lod='near';
  const all=photo==='all';
  current={type:a.type,airline:l.code,photo,time,lod,landing,logo};
  for(const key of ['type','airline','photo','time','lod']) fields[key].value=current[key];
  fields.landing.checked=landing;
  fields.logo.checked=logo;
  fields.airline.disabled=fields.type.disabled=all;
  fields.lod.disabled=all;
  const n=types.length*airlines.length;
  reset(all?n:1);
  const size=Math.max(a.length,a.span);
  const dark=lighting(time,all?1200:size,!all);
  ground.scale.setScalar(all?1:size/40);
  const evening=dark || Number(time.split(':')[0])>=17;
  fields.logo.disabled=!evening;
  const lights={navigation:true,beacon:true,strobe:true,landing,logo:evening && logo};
  if(all) {
    // The full catalogue is an authoring view. Use mid detail to keep all paints readable at night.
    const spacing=72, width=types.length*spacing,height=airlines.length*spacing;
    for(const [i,t] of types.entries()) for(const [j,code] of airlines.entries()) {
      const h=layer.createAircraft(t,code,'mid');
      h.setPose([(i-(types.length-1)/2)*spacing,0,(j-(airlines.length-1)/2)*spacing],-.55);
      h.setLights(lights);
    }
    frame([0,1,.24],new T.Vector3(),width,height);
  } else {
    const h=selected=layer.createAircraft(a.type,l.code,lod);
    h.setPose([0,0,0],-Math.PI/2);
    h.setLights(lights);
    for(const m of layer.group.children) if(m.isInstancedMesh) m.castShadow=true;
    const target=new T.Vector3(a.mount==='rotor'?-a.length*.042:0,a.height*.435,0);
    const directions={side:[0,.056,1],quarter:[-.8,.36,1],above:[0,1,.001],front:[-1,.08,0]};
    const width=photo==='front'?a.span:photo==='quarter'?size*.99:a.mount==='rotor'?size:a.length;
    const height=photo==='above'?a.span:photo==='quarter'?Math.max(a.height*1.34,size*.44):a.height*1.15;
    if(photo==='fin' || photo==='reverse') {
      const fin=layer.group.children.find(m=>m.isInstancedMesh).geometry.userData.fin;
      target.set(a.length/2-fin.width*.48,fin.base+.47*fin.height,0);
      frame([-.08,.09,photo==='fin'?1:-1],target,fin.width*1.35,fin.height*1.36);
    } else frame(directions[photo],target,width,height);
  }
  document.querySelector('h1').textContent=all?'Full apron':a.name;
  document.querySelector('output').textContent=all?types.length+' airframes × '+airlines.length+' schemes':
    l.name+' · '+a.length+' m long · '+a.span+' m '+(a.mount==='rotor'?'rotor':'span');
  draw(shots ? .08 : performance.now()/1000);
}
const nextFrame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
async function benchmark(lod) {
  reset(40);
  lighting('13:30',500,false);
  ground.scale.setScalar(1);
  const count=lod==='empty'?0:40;
  for(let i=0;i<count;i++) {
    const h=layer.createAircraft('A320S',airlines[i%airlines.length],lod);
    h.setPose([(i%5-2)*46,0,(Math.floor(i/5)-3.5)*46],-.38);
    h.setLights(true);
  }
  frame([0,1,.21],new T.Vector3(),230,368);
  const gl=renderer.getContext();
  const timer=createGpuTimer({gl,ext:gl.getExtension(GPU_EXTENSION)});
  const tokens=[];
  for(let i=0;i<25;i++) draw((await nextFrame())/1000);
  for(let i=0;i<120;i++) {
    const now=await nextFrame();
    timer.poll();
    const token=timer.beginFrame({});
    timer.begin('main');
    const start=performance.now();
    draw(now/1000);
    token.cpu_ms=performance.now()-start;
    timer.endFrame();
    tokens.push(token);
  }
  for(let i=0;i<60 && timer.pending();i++) {
    await nextFrame();
    timer.poll();
  }
  const costs=summarizeFrames(tokens,timer.available);
  timer.dispose();
  const {calls,triangles,points}=renderer.info.render;
  const aircraft=layer.group.children.reduce((sum,m)=>sum+(m.isInstancedMesh && m.visible ? m.count : 0),0);
  const ext=gl.getExtension('WEBGL_debug_renderer_info');
  const paintBytes=layer.group.children.reduce((sum,m)=>sum+(m.material.map?.userData.bytes ?? 0),0);
  return {profile:profile.name,aircraft,calls,triangles,points,frames:tokens.length,paintBytes,
    buffer:[gl.drawingBufferWidth,gl.drawingBufferHeight],
    device:ext?gl.getParameter(ext.UNMASKED_RENDERER_WEBGL):'unavailable',...costs};
}
form.addEventListener('change',()=>{
  const data={...current,...Object.fromEntries(new FormData(form)),landing:fields.landing.checked,logo:fields.logo.checked};
  show(data);
  const params=new URLSearchParams(location.search);
  for(const [key,value] of Object.entries(current)) params.set(key,String(value));
  history.replaceState(null,'','?'+params);
});
resize();
show({...Object.fromEntries(query),landing:query.get('landing')==='true',logo:query.get('logo')!=='false'});
window.addEventListener('resize',resize);
if(shots) window.__aircraft={show,types,airlines,benchmark,draw,
  setGear(down) { selected.setGear(down); renderer.shadowMap.needsUpdate=true; draw(.08); },
  park() { selected.setLights(false); draw(.08); return {...renderer.info.render}; }
};
else renderer.setAnimationLoop(ms=>draw(ms/1000));
