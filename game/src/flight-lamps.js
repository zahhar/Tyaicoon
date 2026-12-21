// SPDX-License-Identifier: GPL-3.0-or-later
import * as T from 'three';

// One instanced draw for aircraft lights and their pools. This uses the catalogue
// emitters in model metres. The two runway footprints follow the local runway
// grade, never an actual spot light or an extra pass over the city.
const slots=12;
const codes={red:1,green:2,white:3,beacon:4,strobe:5,landing:6};
export function flightLamps(capacity) {
  const g=new T.InstancedBufferGeometry();
  g.setAttribute('position',new T.Float32BufferAttribute([-1,-1,0,1,-1,0,1,1,0,-1,1,0],3));
  g.setIndex([0,1,2,0,2,3]);
  const attr=()=>new T.InstancedBufferAttribute(new Float32Array(capacity*slots*4),4).setUsage(T.DynamicDrawUsage);
  const anchor=attr(),axis=attr();
  g.setAttribute('lamp',anchor); g.setAttribute('beam',axis);
  const clock={value:0},resolution={value:new T.Vector2()};
  const material=new T.ShaderMaterial({
    transparent:true,blending:T.AdditiveBlending,depthWrite:false,side:T.DoubleSide,
    uniforms:{clock,resolution},
    vertexShader:`
      attribute vec4 lamp,beam;
      uniform vec2 resolution;
      uniform float clock;
      varying vec2 v;
      varying float kind, intensity;
      void main() {
        kind=lamp.w; v=position.xy; intensity=1.;
        float t=fract(clock);
        if (kind<.5 || (kind==4. && t>=.12) ||
            (kind==5. && !(t<.055 || (t>=.16 && t<.215)))) {
          gl_Position=vec4(2.,2.,2.,1.); return;
        }
        if(kind>=8.) {
          // A fan of light on the pavement, wider and weaker with distance.
          float f=.5+.5*v.y;
          float d=f*(kind==8.?145.:48.);
          vec2 offset=beam.xy*d+vec2(-beam.y,beam.x)*v.x*(2.8+d*.22);
          v.x*=2.8+d*.22;
          vec3 p=lamp.xyz+vec3(offset.x,beam.z*d,offset.y);
          gl_Position=projectionMatrix*modelViewMatrix*vec4(p,1.);
          intensity=beam.w;
          gl_Position.z-=.00001*gl_Position.w;
        } else {
          vec4 eye=modelViewMatrix*vec4(lamp.xyz,1.);
          gl_Position=projectionMatrix*eye;
          float size=clamp(1340./max(1.,-eye.z),6.,20.);
          if(kind==5.) size*=1.6;
          if(kind==6.||kind==7.) {
            float facing=dot(normalize(cameraPosition.xz-lamp.xz),beam.xy);
            float focus=smoothstep(-.1,.94,facing);
            size=clamp(5600./max(1.,-eye.z),8.,52.)*(.65+.65*focus);
            if(kind==7.) size*=.66;
            intensity=.35+.95*focus;
          }
          gl_Position.xy+=v*size/resolution*gl_Position.w;
          gl_Position.z-=.000022*gl_Position.w;
        }
        gl_Position.z=min(gl_Position.z,gl_Position.w*.9999999);
      }`,
    fragmentShader:`
      varying vec2 v;
      varying float kind,intensity;
      void main() {
        if(kind>=8.) {
          float f=.5+.5*v.y;
          float falloff=smoothstep(.02,.2,f)*(1.-smoothstep(.2,1.,f));
          float edge=1.-smoothstep(.0,1.,abs(v.x)/(2.8+f*(kind==8.?31.9:10.56)));
          gl_FragColor=vec4(1.,.92,.76,falloff*edge*edge*intensity);
        } else {
          float r=length(v);
          float core=1.-smoothstep(.08,.27,r);
          float halo=pow(max(1.-r,0.),3.);
          vec3 tint=kind==1.||kind==4.?vec3(1.,.025,.01):
            kind==2.?vec3(.01,1.,.18):kind>=6.?mix(vec3(1.,.81,.51),vec3(1.),core):vec3(1.);
          gl_FragColor=vec4(tint,intensity*(1.45*core+.62*halo));
        }
      }`
  });
  material.forceSinglePass=true;
  const points=new T.Mesh(g,material);
  points.name='Flight lamps and pavement wash';
  points.frustumCulled=false;
  points.visible=false;
  points.renderOrder=21;
  points.onBeforeRender=r=>r.getDrawingBufferSize(resolution.value);
  const p=new T.Vector3();
  function write(h) {
    const {index,lights:l,matrix,batch,airframe:a}=h;
    const lamps=batch.geometry.userData.lamps;
    const first=index*slots;
    const m=matrix.elements,scale=Math.sqrt(m[0]*m[0]+m[2]*m[2])||1;
    const dx=-m[0]/scale,dz=-m[2]/scale;
    let pool=first+10;
    for(let i=0;i<slots;i++) anchor.setW(first+i,0);
    for(let i=0;i<lamps.length;i++) {
      const row=lamps[i],kind=codes[row[0]];
      if(!(kind<=3?l.navigation:l[row[0]])) continue;
      const wing=kind===1||kind===2||kind===5;
      p.set(row[1],row[2],row[3]+(wing?.14*Math.sign(row[3]):0)).applyMatrix4(matrix);
      anchor.setXYZW(first+i,p.x,p.y,p.z,kind);
      if(kind!==6) continue;
      axis.setXYZW(first+i,dx,dz,0,0);
      if(l.wash>0 && pool<first+12) {
        anchor.setXYZW(pool,p.x,l.ground+.08,p.z,8);
        axis.setXYZW(pool++,dx,dz,l.grade,l.wash);
      }
    }
    if(h.gear>.95 && (l.taxi||l.landing) && a.mount!=='rotor') {
      p.set((a.noseGear-.5)*a.length-.065*a.diameter,a.diameter*.29,0).applyMatrix4(matrix);
      anchor.setXYZW(first+9,p.x,p.y,p.z,7);
      axis.setXYZW(first+9,dx,dz,0,0);
      if(l.taxi && l.wash>0) {
        anchor.setXYZW(first+10,p.x,l.ground+.08,p.z,9);
        axis.setXYZW(first+10,dx,dz,0,l.wash);
      }
    }
    anchor.needsUpdate=axis.needsUpdate=true;
  }
  return {points,write,clock,resize(count){g.instanceCount=count*slots;}};
}
