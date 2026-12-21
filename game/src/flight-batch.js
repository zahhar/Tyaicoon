// SPDX-License-Identifier: GPL-3.0-or-later
// One mixed draw. Templates and paint are prepared before the visible set changes.
import * as T from 'three';
import {aircraftMaterial} from './aircraft.js';
import {airframeGeometry} from './aircraft-geometry.js';
import {paintAtlas} from './aircraft-paint.js';

const levels=['near','mid','far'];
const columns=['position','normal','uv','gear'];

export function mixedBodies(capacity, atlas=paintAtlas) {
  if(!Number.isInteger(capacity) || capacity<1 || capacity>256) throw Error('Invalid aircraft capacity');
  const values=new Float32Array(capacity*16);
  const texture=new T.DataTexture(values,4,capacity,T.RGBAFormat,T.FloatType);
  texture.needsUpdate=true;
  const {material,depth}=aircraftMaterial(shader=>{
    shader.uniforms.flightPoses={value:texture};
    shader.vertexShader='uniform highp sampler2D flightPoses; attribute float flightIndex;\n'+shader.vertexShader
      .replace('void main() {',`void main() {
        int row=int(flightIndex);
        mat4 pose=mat4(texelFetch(flightPoses,ivec2(0,row),0),texelFetch(flightPoses,ivec2(1,row),0),
          texelFetch(flightPoses,ivec2(2,row),0),texelFetch(flightPoses,ivec2(3,row),0));
        vec3 aircraftState=vec3(pose[0].w,pose[1].w,pose[2].w);`)
      .replace('#include <beginnormal_vertex>', '#include <beginnormal_vertex>\nobjectNormal=mat3(pose)*objectNormal;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed=(pose*vec4(transformed,1.)).xyz;');
  });
  const mesh=new T.Mesh(new T.BufferGeometry(),material);
  mesh.name='Scheduled aircraft';
  mesh.customDepthMaterial=depth;
  mesh.frustumCulled=false;
  mesh.visible=false;
  const templates=new Map(), paints=new Map(), preparedPaints=new WeakMap(), rows=[];
  let dirty=false, maxVertices=0, maxIndices=0, allocatedVertices=0, allocatedIndices=0;
  const indexRange={start:0,count:0};
  const vertexRanges=Array.from({length:capacity},()=>columns.map(()=>({start:0,count:0})));
  let slotTemplates=new Array(capacity), indexCount=0, triangles=0;

  function ensureType(airframe) {
    if(templates.has(airframe.type)) return;
    const set={};
    for(const lod of levels) {
      const geometry=airframeGeometry(airframe,lod);
      set[lod]={lod,geometry};
      maxVertices=Math.max(maxVertices,geometry.attributes.position.count);
      maxIndices=Math.max(maxIndices,geometry.index.count);
    }
    templates.set(airframe.type,set);
  }

  // Fixed vertex space per aircraft. Only changed slots are copied to the GPU.
  // Indices remain compact so a far aircraft does not pay for a near template.
  function allocate() {
    if(maxVertices<=allocatedVertices && maxIndices<=allocatedIndices) return;
    allocatedVertices=maxVertices; allocatedIndices=maxIndices;
    const geometry=new T.BufferGeometry(), vertices=capacity*allocatedVertices;
    for(const [key,n] of [['position',3],['normal',3],['uv',2],['gear',1]])
      geometry.setAttribute(key,new T.BufferAttribute(new Float32Array(vertices*n),n)
        .setUsage(T.DynamicDrawUsage));
    const slots=new Uint8Array(vertices);
    for(let i=0;i<capacity;i++) slots.fill(i,i*allocatedVertices,(i+1)*allocatedVertices);
    geometry.setAttribute('flightIndex',new T.BufferAttribute(slots,1));
    const Index=vertices>65535?Uint32Array:Uint16Array;
    geometry.setIndex(new T.BufferAttribute(new Index(capacity*allocatedIndices),1).setUsage(T.DynamicDrawUsage));
    geometry.setDrawRange(0,0);
    slotTemplates=new Array(capacity);
    mesh.geometry.dispose();
    mesh.geometry=geometry;
    dirty=true;
  }

  function prepare(descriptors) {
    let repaint=false;
    for(const descriptor of descriptors) {
      const {airframe,livery}=descriptor;
      ensureType(airframe);
      const key=airframe.type+'/'+livery.code;
      let row=paints.get(key);
      if(row===undefined) {
        row=rows.length;
        paints.set(key,row);
        rows.push({airframe,livery,batch:templates.get(airframe.type).near});
        repaint=true;
      }
      preparedPaints.set(descriptor,row);
    }
    allocate();
    if(repaint) {
      // One atlas for the entire prepared fleet. A single paint row is shared
      // by every level of detail of the same type.
      const map=atlas(null,null,rows.map(r=>r.livery),'near',null,rows);
      map.repeat.y=1/rows.length;
      material.map.dispose(); material.map=map;
      dirty=true;
    }
  }

  function update(h) {
    // Standalone callers may omit prepare. The scheduled layer prepares the
    // complete fleet before the first frame.
    if(h.paint===undefined) {
      if(!preparedPaints.has(h.descriptor)) prepare([h.descriptor]);
      h.paint=preparedPaints.get(h.descriptor);
    }
    const offset=h.index*16;
    h.matrix.toArray(values,offset);
    values[offset+3]=Number(h.gear);
    values[offset+7]=h.paint;
    values[offset+11]=Number(!!h.lights.logo);
    texture.needsUpdate=true;
  }

  function uploadRange(attribute,range,start,count) {
    if(attribute.updateRanges.includes(range)) {
      range.count=Math.max(range.count,count);
    } else {
      range.start=start;
      range.count=count;
      attribute.updateRanges.push(range);
    }
    attribute.needsUpdate=true;
  }

  function copySlot(slot, template) {
    const source=template.geometry, geometry=mesh.geometry;
    const v=slot*allocatedVertices;
    for(let i=0;i<columns.length;i++) {
      const key=columns[i];
      const from=source.attributes[key], to=geometry.attributes[key];
      to.array.set(from.array,v*from.itemSize);
      uploadRange(to,vertexRanges[slot][i],v*from.itemSize,from.array.length);
    }
    slotTemplates[slot]=template;
  }

  return {
    mesh,update,prepare,
    template(airframe,lod) {
      if(!templates.has(airframe.type)) { ensureType(airframe); allocate(); }
      return templates.get(airframe.type)[lod];
    },
    invalidate() { dirty=true; },
    commit(active) {
      if(!dirty) return;
      dirty=false;
      mesh.visible=active.length>0;
      indexCount=0; triangles=0;
      const target=mesh.geometry.index.array;
      for(let j=0;j<active.length;j++) {
        const h=active[j];
        const slot=h.index, template=h.batch;
        if(slotTemplates[slot]!==template) copySlot(slot,template);
        const source=template.geometry.index.array, count=source.length, base=slot*allocatedVertices;
        for(let i=0;i<count;i++) target[indexCount+i]=base+source[i];
        indexCount+=count;
        triangles+=count/3;
      }
      mesh.geometry.setDrawRange(0,indexCount);
      if(indexCount) uploadRange(mesh.geometry.index,indexRange,0,indexCount);
    },
    stats() {
      return {drawCalls:mesh.visible?1:0,triangles,paintBytes:material.map.userData.bytes??0};
    },
    dispose() {
      mesh.geometry.dispose(); material.map.dispose(); material.dispose(); depth.dispose(); texture.dispose();
      for(const set of templates.values()) for(const lod of levels) set[lod].geometry.dispose();
      templates.clear(); paints.clear(); rows.length=0;
    }
  };
}
