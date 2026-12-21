import {AdditiveBlending, BufferAttribute, BufferGeometry, Color, DynamicDrawUsage, Points, ShaderMaterial} from 'three';
import {uploadInstances} from './traffic-motion.js';

// Smooth vehicle lamps through twilight using the city's solar elevation.
// Values are shared by each instanced vehicle family; no per-car light objects are created.
const clamp01 = value => Math.max(0, Math.min(1, value));
const DAY_TAIL = new Color('#7b261c'), DUSK_TAIL = new Color('#ff3426');

export function duskTrafficLighting(sunElevation) {
  const t = clamp01((sunElevation + 5) / 7);
  const daylight = t * t * (3 - 2 * t);
  const dusk = 1 - daylight;
  return {
    dusk,
    headIntensity: 0.25 + 1.75 * dusk,
    tailIntensity: 0.12 + 0.83 * dusk,
  };
}

export function blendTailColor(target, dusk) {
  return target.lerpColors(DAY_TAIL, DUSK_TAIL, clamp01(dusk));
}

// From above, vertical headlight panels project to much less than a pixel. Give each
// lens a small screen-space core, anchored to the rotated vehicle. The depth test
// keeps the lights behind walls. All cars share one bounded draw, with no scene lights.
export function trafficLampPoints(scene, capacity) {
  const geometry=new BufferGeometry();
  const positions=new BufferAttribute(new Float32Array(capacity*4*3),3).setUsage(DynamicDrawUsage);
  geometry.setAttribute('position',positions);
  const material=new ShaderMaterial({
    transparent:true,depthWrite:false,blending:AdditiveBlending,toneMapped:false,
    uniforms:{amount:{value:0}},
    vertexShader:`
      varying float front;
      void main(){
        front=mod(float(gl_VertexID),4.)<2.?1.:0.;
        vec4 at=modelViewMatrix*vec4(position,1.);
        gl_Position=projectionMatrix*at;
        gl_PointSize=clamp(1750./max(1.,-at.z),4.5,12.);
      }`,
    fragmentShader:`
      uniform float amount;
      varying float front;
      void main(){
        float d=length(gl_PointCoord-.5)*2.;
        float core=1.-smoothstep(.10,.43,d);
        float halo=.35*(1.-smoothstep(.05,1.,d));
        float strength=(core+halo)*amount;
        vec3 light=mix(vec3(1.,.075,.025),vec3(1.,.9,.68),front);
        gl_FragColor=vec4(light,strength);
      }`
  });
  const points=new Points(geometry,material);
  points.name='Traffic lamp cores';
  points.frustumCulled=false;
  points.visible=false;
  points.raycast=()=>{};
  scene.add(points);
  let count=0;
  function write(start,matrix,spec) {
    const m=matrix.elements;
    const height=Math.min(.64,spec.height*.52-.31);
    for(let i=0;i<4;i++){
      const x=(i<2?1:-1)*(spec.length*.55),z=(i%2?1:-1)*spec.width*.32;
      positions.setXYZ(start+i,m[12]+m[0]*x+m[4]*height+m[8]*z,
        m[13]+m[1]*x+m[5]*height+m[9]*z,m[14]+m[2]*x+m[6]*height+m[10]*z);
    }
  }
  return {
    begin(amount){count=0;material.uniforms.amount.value=amount;},
    place(matrix,spec){
      if(material.uniforms.amount.value<.02 || count+4>positions.count)return;
      const start=count;
      write(start,matrix,spec);
      count+=4;
      return start;
    },
    move:write,
    upload(){uploadInstances(positions,count);},
    end(){
      geometry.setDrawRange(0,count);
      points.visible=count>0;
      uploadInstances(positions,count);
    },
    dispose(){points.removeFromParent();geometry.dispose();material.dispose();}
  };
}
