// SPDX-License-Identifier: GPL-3.0-or-later
// Metres in the scene frame. Heading is clockwise from north, tilt above the horizon.
const radians=Math.PI/180;
const mix=(a,b,t)=>a+(b-a)*t;
const ease=n=>{const t=Math.min(1,Math.max(0,n));return t*t*t*(10+t*(-15+6*t));};
const delta=n=>Math.atan2(Math.sin(n),Math.cos(n));
const bearing=(a,b)=>Math.atan2(b.x-a.x,a.z-b.z);
const point=([x,z])=>({x,z});
const behind=(target,heading,range,y)=>({
  x:target.x-range*Math.sin(heading),z:target.z+range*Math.cos(heading),y
});

// A host can place a reviewed shot in citySettings. Otherwise favour a gate
// connected to the terminal. Use the apron itself if no building is known.
export function terminalView(field,end,model,shot) {
  const valid=p=>Array.isArray(p)&&p.length===2&&p.every(Number.isFinite)&&Math.abs(p[0])<=180&&Math.abs(p[1])<=90;
  if(valid(shot?.eye)&&valid(shot?.lookAt)) {
    const eye=point(model.project(shot.eye)),target=point(model.project(shot.lookAt));
    const distance=Math.hypot(target.x-eye.x,target.z-eye.z);
    if(distance>=20 && distance<=1500 && Math.hypot(target.x-end.x,target.z-end.z)<10000) {
      return {target,heading:bearing(eye,target),distance,
        height:Number.isFinite(shot.height)?Math.max(5,Math.min(120,shot.height)):17};
    }
  }
  const stands=field.stands??[];
  const bridges=stands.filter(s=>s.bridge);
  const gates=bridges.length?bridges:stands;
  if(!gates.length) return {target:end,heading:end.heading+.52,distance:225,height:22};
  const gate=gates[Math.floor(gates.length/2)];
  const target=point(gate.stop);
  const nose=Number.isFinite(gate.heading_deg)?gate.heading_deg*radians:bearing(end,target);
  return {target,heading:nose+.35,distance:170,height:20};
}

// The follow camera anticipates a turn. A circular mean prevents a full orbit
// across north. Sample the path at fixed times, independent of display FPS.
export function chase(path,sec,p,outbound,aspect) {
  const lead=path.sample(sec+.42).heading,trail=path.sample(sec-.42).heading;
  const yaw=p.heading+.25*(delta(lead-p.heading)+delta(trail-p.heading))+
    (outbound?1.12-.95*ease(sec/path.timeline.climb):-.32);
  const portrait=Math.min(2,Math.max(1,1/aspect));
  const range=(80+Math.min(80,Math.max(0,p.y-p.ground)*.2))*portrait;
  return {position:behind(p,yaw,range,p.y+range*.31+3),heading:yaw,tilt:-Math.atan(.31)};
}

// Hold the aircraft through touchdown. Ease up above the apron, settle low
// across the terminal, then lift into the exact ordinary orbit pose.
export function arrivalCamera(path,sec,view,model,aspect,reduced=false) {
  const start=path.timeline.rollout+.65;
  const reveal=Math.max(start+3.45,path.duration+.65);
  const pull=reveal+2.35,finish=pull+2.55;
  const {target,heading,height,distance}=view;
  const ground=model.elevation(target.x,target.z);
  const map={target:{...target,y:ground},distance:440,azimuth:-heading,polar:.85};
  const end=path.sample(Math.min(sec,path.duration));
  const follow=chase(path,sec,end,false,aspect);
  const glide=ease((sec-start)/(reveal-start));
  const lift=reduced?1:ease((sec-pull)/(finish-pull));
  const yaw=follow.heading+delta(heading-follow.heading)*glide;
  const near=distance*Math.min(1.45,Math.max(1,1/aspect));
  const range=mix(near,map.distance*Math.sin(map.polar),lift);
  const eye=behind(target,heading,range,0);
  const eyeGround=model.elevation(eye.x,eye.z);
  const low=Math.max(ground,eyeGround)+height;
  const x=mix(follow.position.x,eye.x,glide),z=mix(follow.position.z,eye.z,glide);
  const y=mix(follow.position.y,mix(low,ground+map.distance*Math.cos(map.polar),lift),glide)
    +Math.min(135,Math.hypot(follow.position.x-eye.x,follow.position.z-eye.z)*.11)*4*glide*(1-glide);
  // Keep the low horizon framing when the terminal is already in view.
  // Steep shots tilt down toward the terminal, leaving it below center.
  const levelTilt=-.045;
  const targetTilt=Math.atan2(ground-low,near);
  const excess=Math.max(0,levelTilt-targetTilt-10*radians);
  const terminalTilt=levelTilt-excess*ease(excess/(4*radians));
  const tilt=mix(follow.tilt,mix(terminalTilt,map.polar-Math.PI/2,lift),glide);
  const welcome=reduced?1:ease((sec-reveal+.6)/.7)*(1-ease((sec-pull)/.75));
  return {position:{x,y,z},heading:yaw,tilt,map,welcome,finish,glide};
}
