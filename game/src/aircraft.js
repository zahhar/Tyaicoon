// SPDX-License-Identifier: GPL-3.0-or-later
import * as T from 'three';
import {airframes} from './airframes.js';
import {aircraftAliases as aliases} from './aircraft-types.js';
import {airframeGeometry} from './aircraft-geometry.js';
import {paintAtlas} from './aircraft-paint.js';
import {parseLiveries, resolveLivery} from './liveries.js';

// Vite imports raw text, never parsing untrusted JSON at bundle time. Node tests supply their own files.
export const liveries = parseLiveries(import.meta.env
  ? import.meta.glob('../liveries/*.json', {query:'?raw', import:'default', eager:true}) : {});
const finiteFloat = n => typeof n === 'number' && Number.isFinite(Math.fround(n));
export function lookupAircraft(type, airline, catalogue=liveries) {
  const key=typeof type==='string'?type.trim().toUpperCase():'';
  const id=Object.hasOwn(airframes,key)?key:Object.hasOwn(aliases,key)?aliases[key]:'A320';
  return {airframe:airframes[id],livery:resolveLivery(catalogue,airline,id)};
}

// One point buffer across types and levels. State changes write just that handle's positions and masks.
// A clock seek or a paused frame needs a single uniform update, regardless of fleet size.
const lightKind = {red:1,green:2,white:3,beacon:4,strobe:5,landing:6};
const slots=9;
function lightLayer(capacity) {
  const g=new T.BufferGeometry();
  const positions=new T.BufferAttribute(new Float32Array(capacity*slots*3),3);
  const kinds=new T.BufferAttribute(new Float32Array(capacity*slots),1);
  g.setAttribute('position',positions);
  g.setAttribute('kind',kinds);
  g.setDrawRange(0,0);
  const clock={value:0};
  const material=new T.ShaderMaterial({
    uniforms:{clock}, transparent:true, depthWrite:false, blending:T.AdditiveBlending,
    vertexShader:`
      attribute float kind;
      uniform float clock;
      varying vec3 tint;
      varying float headlamp;
      void main() {
        headlamp = kind == 6. ? 1. : 0.;
        vec4 eye = modelViewMatrix * vec4(position,1.);
        gl_Position = projectionMatrix * eye;
        float phase = fract(clock);
        bool enabled = kind > .5;
        if (kind == 4.) enabled = phase < .12;
        if (kind == 5.) enabled = phase < .055 || (phase >= .16 && phase < .215);
        if (!enabled) gl_Position = vec4(2.,2.,2.,1.);
        // Move the emitter a few centimetres clear of its own mesh.
        gl_Position.z -= .00006 * gl_Position.w;
        tint = kind == 1. || kind == 4. ? vec3(1.,.025,.01)
          : kind == 2. ? vec3(.01,1.,.18) : kind == 6. ? vec3(1.,.9,.65) : vec3(1.);
        gl_PointSize = headlamp>.5 ? clamp(4800./max(1.,-eye.z),7.,42.)
          : clamp(650./max(1.,-eye.z),5.,19.) * (kind >= 5. ? 1.4 : 1.);
      }`,
    fragmentShader:`
      varying vec3 tint;
      varying float headlamp;
      void main() {
        float r = length(gl_PointCoord-.5)*2.;
        float gain = 1.-smoothstep(.05,.35,r) + .58*pow(max(1.-r,0.),2.);
        if (headlamp>.5) {
          float core = 1.-smoothstep(.07,.22,r);
          float glow = .57*pow(max(1.-r,0.),3.);
          gl_FragColor = vec4(mix(vec3(1.,.84,.53),vec3(1.,.99,.91),core),1.55*core+glow);
        } else gl_FragColor = vec4(tint,gain);
      }`
  });
  const points=new T.Points(g,material);
  points.frustumCulled=false;
  points.visible=false;
  const p=new T.Vector3();
  function write(handle) {
    const {index,lights,matrix,batch}=handle;
    const lamps=batch.geometry.userData.lamps;
    for(let i=0;i<slots;i++) {
      const row=index*slots+i;
      if(i>=lamps.length) { kinds.setX(row,0); continue; }
      const [name,x,y,z]=lamps[i];
      p.set(x,y,z).applyMatrix4(matrix);
      positions.setXYZ(row,p.x,p.y,p.z);
      const key=lightKind[name]<=3?'navigation':name;
      kinds.setX(row, lights[key]?lightKind[name]:0);
    }
    positions.needsUpdate=kinds.needsUpdate=true;
  }
  return {points,write,clock,resize(count){g.setDrawRange(0,count*slots);}};
}

// The single-model catalogue and the mixed day use identical gear and paint shaders.
export function aircraftMaterial(combined) {
  const material=new T.MeshStandardMaterial({map:new T.Texture(),side:T.DoubleSide,roughness:.58,metalness:.09});
  // Retract in model space before applying either instance or mixed-fleet poses.
  const depth=new T.MeshDepthMaterial({depthPacking:T.RGBADepthPacking,side:T.DoubleSide});
  for(const m of [material,depth]) m.onBeforeCompile=shader=>{
    if (combined) combined(shader);
    else shader.vertexShader='attribute vec3 aircraftState;\n'+shader.vertexShader;
    shader.vertexShader='attribute float gear;\n'+shader.vertexShader
      .replace('#include <begin_vertex>',`#include <begin_vertex>
        if (gear > 0.) transformed.y = mix(gear, transformed.y, aircraftState.x);`)
      .replace('#include <project_vertex>',`#include <project_vertex>
        ${combined && m===material ? 'gl_Position.z = min(gl_Position.z, gl_Position.w * .9999999);' : ''}
        if (gear > 0. && aircraftState.x <= 0.) gl_Position = vec4(2.,2.,2.,1.);`);
    if(m===material) {
      // Operational aircraft are cleared before use, including wings and engines.
      shader.fragmentShader='#define SNOW_CLEARED\n'+shader.fragmentShader;
      // Only the two fin faces occupy these UV rectangles. Solve the beam in fin-local coordinates
      // before selecting the paint row so both sides and every airline use the same light field.
      shader.vertexShader='varying vec3 finLight;\n'+shader.vertexShader.replace('#include <uv_vertex>',`#include <uv_vertex>
        float localU = fract(uv.x*6.);
        finLight = vec3((localU-.03)/.94, (uv.y-.01)/.79,
          uv.x > .667 && uv.y < .81 ? aircraftState.z : 0.);
        vMapUv.y += aircraftState.y * mapTransform[1][1];`);
      // Bound the filtering footprint in atlas units. This keeps coarse mips from mixing
      // adjacent liveries and the colour chips on the right of the row.
      shader.fragmentShader=shader.fragmentShader.replace('#include <map_fragment>',`
        vec2 du = dFdx(vMapUv), dv = dFdy(vMapUv);
        vec2 limits = vec2(1./144., float(textureSize(map,0).x) / (144.*float(textureSize(map,0).y)));
        vec2 scale = min(vec2(1.), limits / max(max(abs(du),abs(dv)),vec2(1e-8)));
        diffuseColor *= textureGrad(map,vMapUv,du*scale,dv*scale);`);
      shader.fragmentShader='varying vec3 finLight;\n'+shader.fragmentShader.replace('#include <emissivemap_fragment>',`#include <emissivemap_fragment>
        if (finLight.z > 0.) {
          vec2 offset = finLight.xy - vec2(.69, .58);
          offset.x += .27*offset.y;
          float beam = exp(-dot(offset*vec2(8.,4.8),offset));
          totalEmissiveRadiance += finLight.z * beam * (diffuseColor.rgb * vec3(.79,.81,.82) + vec3(.013,.016,.024));
        }`);
    }
  };
  return {material,depth};
}

function batchFor(a,lod,capacity,atlas) {
  const geometry=airframeGeometry(a,lod);
  const handles=[], schemes=[];
  let dirty=false;
  const state=new T.InstancedBufferAttribute(new Float32Array(capacity*3),3);
  geometry.setAttribute('aircraftState',state);
  const {material,depth}=aircraftMaterial();
  const mesh=new T.InstancedMesh(geometry,material,capacity);
  mesh.customDepthMaterial=depth;
  mesh.count=0;
  mesh.frustumCulled=false;
  // Allocate only the liveries actually in view. Coalesce arrivals before the next draw.
  mesh.onBeforeRender=()=>{
    if(!dirty) return;
    material.map.dispose();
    material.map=atlas(a,geometry.userData.nose,schemes.map(row=>row.paint),lod,geometry.userData.fin);
    material.map.repeat.y=1/schemes.length;
    dirty=false;
  };
  return {mesh,geometry,state,handles,lod,
    acquire(paint) {
      let i=schemes.findIndex(row=>row.paint.code===paint.code);
      if(i<0) {
        i=schemes.push({paint,count:0})-1;
        dirty=true;
      }
      schemes[i].count++;
      return i;
    },
    release(i) {
      if(--schemes[i].count) return;
      const last=schemes.pop();
      if(i<schemes.length) {
        schemes[i]=last;
        for(const h of handles) if(h.paint===schemes.length) {
          h.paint=i;
          state.setY(h.slot,i);
          state.needsUpdate=true;
        }
      }
      dirty=true;
    },
    dispose(){
      mesh.removeFromParent();
      mesh.dispose(); geometry.dispose(); material.map.dispose(); material.dispose(); depth.dispose();
    }
  };
}

export function createAircraftLayer({capacity=40,catalogue=liveries,atlas=paintAtlas,bodies=null,lamps=lightLayer,reuseHandles=false}={}) {
  const group=new T.Group(), batches=new Map(), active=[];
  const light=lamps(capacity);
  group.add(light.points);
  if(bodies) group.add(bodies.mesh);
  const pivot=new T.Vector3(), rotation=new T.Euler(), q=new T.Quaternion(), unit=new T.Vector3(1,1,1);
  let night=false;
  function upload(h) {
    if(bodies) { bodies.update(h); light.write(h); return; }
    const {batch,slot,matrix,gear,paint}=h;
    batch.mesh.setMatrixAt(slot,matrix);
    batch.mesh.instanceMatrix.needsUpdate=true;
    batch.state.setXYZ(slot,Number(gear),paint,h.lights.logo ? 1 : 0);
    batch.state.needsUpdate=true;
    light.write(h);
  }
  function detach(h) {
    if(bodies) { bodies.invalidate(); return; }
    const {batch,slot}=h, last=batch.handles.pop();
    if(h!==last) {
      batch.handles[slot]=last;
      last.slot=slot;
      upload(last);
    }
    batch.release(h.paint);
    batch.mesh.count=batch.handles.length;
    if(!batch.mesh.count) {
      batches.delete(batch.mesh.name);
      batch.dispose();
    }
  }
  function attach(h,lod) {
    if(bodies) { h.batch=bodies.template(h.airframe,lod); bodies.invalidate(); upload(h); return; }
    const key=h.airframe.type+'/'+lod;
    if(!batches.has(key)) {
      const batch=batchFor(h.airframe,lod,capacity,atlas);
      batch.mesh.name=key;
      if(lod==='far' && night) batch.mesh.material.color.setScalar(.42);
      batches.set(key,batch);
      group.add(batch.mesh);
    }
    const b=h.batch=batches.get(key);
    h.slot=b.handles.push(h)-1;
    b.mesh.count=b.handles.length;
    h.paint=b.acquire(h.livery);
    upload(h);
  }
  let disposed=false;
  const emptyLights=Object.freeze({});
  const pool=reuseHandles?Array.from({length:capacity},makeHandle):null;
  function createPreparedAircraft(descriptor,lod='near') {
    if(disposed || active.length>=capacity) return null;
    const h=pool?pool.pop():makeHandle();
    h.descriptor=descriptor;
    h.airframe=descriptor.airframe;
    h.livery=descriptor.livery;
    h.index=active.length;
    h.matrix.identity();
    h.gear=true;
    h.lights=emptyLights;
    h.paint=undefined;
    active.push(h);
    light.resize(active.length);
    light.points.visible=true;
    attach(h,lod==='near'||lod==='mid'||lod==='far'?lod:'near');
    return h.handle;
  }
  function createAircraft(type,airline,lod) {
    return createPreparedAircraft(lookupAircraft(type,airline,catalogue),lod);
  }
  // The scheduled layer only keeps an acquired handle while it is visible.
  // Catalogue callers retain the normal permanently disposed handles.
  function makeHandle() {
    const h={index:-1,matrix:new T.Matrix4()};
    h.handle={
      get airframe() { return h.airframe; },
      get livery() { return h.livery; },
      setPose(position,heading=0,pitch=0,roll=0,gear,lights) {
        if(h.index<0) return;
        const array = Array.isArray(position) || (ArrayBuffer.isView(position) && !(position instanceof DataView));
        if (!array && (position === null || typeof position !== 'object')) return;
        const x = array ? position[0] : position.x;
        const y = array ? position[1] : position.y;
        const z = array ? position[2] : position.z;
        if (!finiteFloat(x) || !finiteFloat(y) || !finiteFloat(z) ||
            !finiteFloat(heading) || !finiteFloat(pitch) || !finiteFloat(roll)) return;
        // The schedule supplies all pose channels in one upload.
        if(gear!==undefined) h.gear=Math.min(1,Math.max(0,Number(gear)));
        if(lights!==undefined) h.lights=lights;
        pivot.set(x,y,z);
        // Heading clockwise from north (-Z), pitch nose up, roll right wing down. All radians.
        rotation.set(-roll,-Math.PI/2-heading,-pitch,'YZX');
        h.matrix.compose(pivot,q.setFromEuler(rotation),unit);
        upload(h);
      },
      setGear(down) {
        if(h.index<0) return;
        h.gear=typeof down==='number' && Number.isFinite(down) ? Math.min(1,Math.max(0,down)) : Number(!!down);
        if(bodies) { bodies.update(h); return; }
        h.batch.state.setX(h.slot,Number(h.gear));
        h.batch.state.needsUpdate=true;
      },
      setLights(state) {
        if(h.index<0) return;
        h.lights=state===true?{navigation:true,beacon:true,strobe:true,landing:true,logo:true}:state||{};
        if(bodies) { bodies.update(h); light.write(h); return; }
        h.batch.state.setZ(h.slot,h.lights.logo ? 1 : 0);
        h.batch.state.needsUpdate=true;
        light.write(h);
      },
      setLevel(level) {
        if(h.index<0 || h.batch.lod===level || (level!=='near' && level!=='mid' && level!=='far')) return;
        detach(h); attach(h,level);
      },
      dispose() {
        if(h.index<0) return;
        detach(h);
        const last=active.pop();
        if(last!==h) {
          active[h.index]=last;
          last.index=h.index;
          if(bodies) bodies.update(last);
          light.write(last);
        }
        h.index=-1;
        if(pool) pool.push(h);
        light.points.visible=active.length>0;
        light.resize(active.length);
      }
    };
    return h;
  }
  return {group,createAircraft,createPreparedAircraft,
    setTime(seconds) { light.clock.value=seconds; bodies?.commit(active); },
    setNight(value) {
      night=!!value;
      for(const b of batches.values()) if(b.lod==='far') b.mesh.material.color.setScalar(night ? .42 : 1);
    },
    dispose() {
      if(disposed) return;
      disposed=true;
      for(const h of active) h.index=-1;
      active.length=0;
      for(const b of batches.values()) b.dispose();
      batches.clear();
      bodies?.dispose();
      light.points.geometry.dispose();
      light.points.material.dispose();
      group.clear(); group.removeFromParent();
    }
  };
}
