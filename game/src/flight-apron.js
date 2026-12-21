// SPDX-License-Identifier: GPL-3.0-or-later
// A fictional, flat practice aerodrome in scene metres. North is -Z.
import * as T from 'three';
import {createAirfieldLights, KIND_ORDER} from './airfield-lights.js';

export function createPracticeField(scene) {
  const group=new T.Group();
  group.name='Practice aerodrome';
  scene.add(group);
  const resources=[];
  const batches=new Map();
  const materials={
    matte:new T.MeshStandardMaterial({roughness:.92}),
    glass:new T.MeshStandardMaterial({roughness:.29,metalness:.27,emissive:0x10202b,emissiveIntensity:.3}),
    metal:new T.MeshStandardMaterial({roughness:.65,metalness:.22})
  };
  resources.push(...Object.values(materials));
  const shapes={
    box:new T.BoxGeometry(1,1,1),
    crown:new T.IcosahedronGeometry(1,1),
    pine:new T.ConeGeometry(1,1,7),
    trunk:new T.CylinderGeometry(1,1,1,6)
  };
  resources.push(...Object.values(shapes));
  const dummy=new T.Object3D();
  function piece(shape,material,color,x,y,z,sx,sy,sz,rx=0,ry=0,rz=0) {
    const key=shape+'/'+material;
    if(!batches.has(key)) batches.set(key,[]);
    dummy.position.set(x,y,z); dummy.rotation.set(rx,ry,rz); dummy.scale.set(sx,sy,sz);
    dummy.updateMatrix();
    batches.get(key).push([dummy.matrix.clone(),new T.Color(color)]);
  }
  const box=(color,x,y,z,sx,sy,sz,ry=0,rz=0,material='matte')=>
    piece('box',material,color,x,y,z,sx,sy,sz,0,ry,rz);
  const grass=0x6d8050, asphalt=0x41494b, taxi=0x505859, apron=0x606666;
  const white=0xe1dfca, yellow=0xd4a948, concrete=0xa7a89c, roof=0x657277;
  box(grass,0,-1.1,0,24000,2,24000);
  // Mown strips and the runway shoulders.
  for(let z=-1450;z<1450;z+=100) {
    box((Math.round(z/100)&1)?0x748655:0x70834f,-45,-.099,z,40,.006,100);
    box((Math.round(z/100)&1)?0x738450:0x71814f,55,-.099,z,48,.006,100);
  }
  box(0x69716a,0,-.055,0,54,.09,2720);
  box(asphalt,0,-.021,0,45,.042,2700);
  // Taxiway and apron surfaces are just below the runway paint.
  box(0x666b63,90,-.068,0,29,.065,2700);
  box(taxi,90,-.038,0,23,.06,2700);
  for(const z of [-1350,-450,450,1350]) {
    const far=Math.abs(z)>1000?90:170;
    box(taxi,far/2,-.036,z,far,.06,23);
    box(yellow,far/2,.001,z,far,.008,.23);
  }
  box(yellow,90,.001,0,.23,.008,2700);
  box(apron,245,-.044,0,210,.08,880);
  for(const z of [-450,450]) {
    box(taxi,150,-.038,z*.98,50,.06,35);
  }
  for(const z of [-315,-245,-175,-105,-35,35,105,175,245,315]) {
    // Stand lead-ins and safety envelopes, facing east.
    box(yellow,207,.004,z,86,.008,.24);
    box(yellow,250,.006,z,1,.008,12);
    for(const side of [-1,1]) {
      box(white,255,.005,z+side*24,75,.008,.19);
      box(white,292,.005,z+side*18,.19,.008,12);
    }
  }
  for(const z of [-1350,1350]) {
    for(const dz of [-.6,.6]) box(yellow,65,.007,z+dz,20,.008,.22);
    for(const dz of [-1.4,1.4]) for(let x=56;x<=74;x+=2.2)
      box(yellow,x,.007,z+dz,1.1,.008,.22);
  }
  // Low fittings sit beside the pavement. The light layer supplies their night beams.
  for(let z=-1350;z<=1350;z+=60) for(const x of [-23.3,23.3]) {
    box(0x646c62,x,.06,z,.38,.28,.38);
    box(0xd3cda9,x,.23,z,.24,.13,.24);
  }
  for(const dir of [1,-1]) for(let i=0;i<4;i++) {
    const x=dir*(45+i*9), z=-dir*1050;
    box(0x777e70,x,.05,z,1.8,.3,1.4);
    box(0x485152,x,.47,z,1.4,.6,.85,0,0,'metal');
  }
  for(let z=-1340;z<=1340;z+=40) for(const x of [78.5,101.5]) {
    box(0x71756b,x,.045,z,.28,.23,.28);
    box(0x4777b4,x,.19,z,.19,.12,.19,0,0,'glass');
  }
  // Runway edge and centreline markings.
  for(const x of [-21.2,21.2]) box(white,x,.008,0,.9,.012,2690);
  for(let z=-1210;z<1220;z+=60) box(white,0,.01,z,.9,.012,30);
  function stripe(x,z,w,l) {box(white,x,.012,z,w,.012,l);}
  // Seven-segment stencil numerals, oriented to the approaching pilot.
  const digits={1:[1,2],3:[0,1,2,3,6],6:[0,2,3,4,5,6],8:[0,1,2,3,4,5,6]};
  function digit(n,cx,cz,dir) {
    const seg=[[0,5,3.3,1],[2,2.5,1,4],[2,-2.5,1,4],[0,-5,3.3,1],
      [-2,-2.5,1,4],[-2,2.5,1,4],[0,0,3.3,1]];
    for(const s of digits[n]) {
      const [u,v,w,l]=seg[s];
      stripe(cx-dir*u,cz+dir*v,w,l);
    }
  }
  for(const dir of [1,-1]) {
    const threshold=-dir*1350;
    for(const side of [-1,1]) for(let i=0;i<6;i++)
      stripe(side*(3.3+i*3.1),threshold+dir*24,1.9,30);
    const number=dir===1?'18':'36';
    digit(number[0],dir*3.6,threshold+dir*63,dir);
    digit(number[1],-dir*3.6,threshold+dir*63,dir);
    for(const side of [-1,1]) {
      stripe(side*11,threshold+dir*300,4,45);
      for(const d of [150,450,600,750]) {
        const n=d===150?3:d===450?2:1;
        for(let i=0;i<n;i++) stripe(side*(5+i*2.7),threshold+dir*d,1.4,22);
      }
    }
  }
  // Terminal concourse and glazed bays, with layered roof and service wings.
  box(concrete,328,.06,0,48,.2,740);
  box(0xb7b9ac,328,6,0,34,12,710);
  box(0x507480,310.7,6,0,1.1,7.2,702,0,0,'glass');
  box(0x507480,345.3,6,0,1.1,7.2,702,0,0,'glass');
  for(let z=-345;z<=345;z+=8) {
    box(0xc0c1b6,309.9,6,z,.6,8,.35,0,0,'metal');
    box(0xb3b6ad,346,6,z,.6,8,.35,0,0,'metal');
  }
  box(roof,328,12.4,0,39,.8,720,0,0,'metal');
  box(0x899394,328,13.2,0,27,1,690,0,0,'metal');
  for(const z of [-315,-175,-35,105,245]) {
    box(0xb5b7aa,305,3.4,z,18,3.2,4.2);
    box(0x52747c,298,3.4,z,4,2.2,4.5,0,0,'glass');
    box(roof,305,5.1,z,19,.45,4.8,0,0,'metal');
    for(let i=0;i<4;i++) box(roof,299+i*3,1.55,z,.22,3,.22);
  }
  // Maintenance hangars at either end of the apron.
  for(const z of [-650,650]) {
    box(concrete,235,-.035,z,150,.08,110);
    box(0xa6ada8,245,9,z,92,18,85);
    box(0x536367,198.8,7.7,z,.8,14.5,72,0,0,'metal');
    for(let dz=-33;dz<=33;dz+=6) box(0x869292,198.2,7.5,z+dz,.4,14,.32);
    // Two shallow roof pitches, a ridge cap and rooftop vents.
    piece('box','metal',roof,245,19.3,z-21.5,98,1.1,44,-.055,0,0);
    piece('box','metal',roof,245,19.3,z+21.5,98,1.1,44,.055,0,0);
    box(0x768387,245,20.2,z,98,.7,3,0,0,'metal');
    for(const x of [215,245,275]) box(0x8e9997,x,20.8,z,4,1.1,4,0,0,'metal');
  }
  // Parked apron equipment sits at the terminal side of the stands.
  for(const z of [-280,-140,0,140,280]) {
    box(0xddd9c5,292,.7,z,2.1,1.25,4.2);
    box(0x668694,292,1.34,z-1.1,1.85,.56,1.7,0,0,'glass');
    box(0x77796c,287,.39,z+3.5,2,.55,2.5);
    box(0xa6a692,287,.75,z+3.5,1.8,.35,2.2);
  }
  // Airfield perimeter vegetation. A fixed seed keeps the scene repeatable.
  let seed=2179;
  const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;};
  for(let i=0;i<1500;i++) {
    const side=random()<.5?-1:1;
    const x=side<0?-420-random()*1300:470+random()*1400;
    const z=(random()-.5)*4300;
    if(Math.sin(z*.012)+Math.cos(x*.014)<-.8) continue;
    const h=7+random()*12, r=2.3+random()*3.5;
    piece('trunk','matte',0x66573c,x,h*.23-.1,z,.35,h*.46,.35);
    if(random()<.62) {
      piece('pine','matte',random()<.5?0x455f36:0x506741,x,h*.67-.1,z,r,h*.76,r);
    } else {
      piece('crown','matte',random()<.5?0x607a42:0x6f8249,x,h*.7-.1,z,r,h*.4,r);
    }
  }
  // A low, distant city edge, leaving both runway approaches open.
  for(let i=0;i<115;i++) {
    const side=random()<.5?-1:1, x=side*(1900+random()*2300), z=(random()-.5)*7600;
    const h=12+random()*52, sx=20+random()*50, sz=24+random()*58;
    box(random()<.5?0x929e9b:0xa7a9a0,x,h/2-.1,z,sx,h,sz);
    box(roof,x,h,z,sx+1,1,sz+1);
  }
  for(const [key,items] of batches) {
    const [shape,material]=key.split('/');
    const mesh=new T.InstancedMesh(shapes[shape],materials[material],items.length);
    items.forEach(([matrix,color],i)=>{mesh.setMatrixAt(i,matrix);mesh.setColorAt(i,color);});
    mesh.instanceMatrix.needsUpdate=true;
    mesh.instanceColor.needsUpdate=true;
    mesh.computeBoundingSphere();
    group.add(mesh);
  }
  const columns=['id','lon','lat','kind','bearing','fwd','back','angle'];
  const far=[];
  function lamp(kind,x,z,bearing,fwd,back,angle=0) {
    far.push(['practice-'+far.length,x,z,KIND_ORDER.indexOf(kind),bearing,fwd,back,angle]);
  }
  for(let z=-1350;z<=1350;z+=60) for(const x of [-22.5,22.5]) lamp('rwe',x,z,0,1,1);
  for(let z=-1320;z<=1320;z+=60) lamp('rwc',0,z,0,Math.abs(z)>900?3:1,Math.abs(z)>900?3:1);
  for(const dir of [1,-1]) {
    for(let x=-20;x<=20;x+=4) lamp('rwt',x,-dir*1350,dir===1?180:0,3,4);
    // The PAPI faces the approach. At 3 degrees two units read white and two red.
    for(let i=0;i<4;i++) lamp('papi',dir*(45+i*9),-dir*1050,dir===1?180:0,0,1,[3.5,3.167,2.833,2.5][i]);
  }
  for(let z=-1340;z<=1340;z+=40) for(const x of [78.5,101.5]) lamp('txe',x,z,0,5,5);
  const lights=createAirfieldLights({scene,manifest:{airfield_lights:{columns,far}},project:p=>p,search:''});
  return {lights,dispose() {
    lights.dispose();
    scene.remove(group);
    for(const child of group.children) if(child.isInstancedMesh) child.dispose();
    for(const resource of resources) resource.dispose();
  }};
}
