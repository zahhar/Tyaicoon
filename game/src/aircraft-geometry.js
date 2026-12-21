// Local metres: X from nose to tail, Y up, Z port. The origin is on the apron below mid-length.
// UVs address a single paint strip (aircraft-paint.js). Only gear vertices move independently.
import * as T from 'three';
import {finProfile} from './aircraft-fin.js';

export const triangleBudget = {near: 3400, mid: 480, far: 56};
export const swatches = ['base', 'engine', 'winglet', 'wing', 'trim', 'intake', 'rubber', 'metal', 'glass', 'tip'];
const rad = Math.PI / 180;
const sides = [-1, 1];

// Estimated nose sections [fraction of nose run, radius / body radius, axis height / diameter].
// The cockpit break, radome and underside change independently of the length of the cabin.
const noseSections = {
  blunt: [[0,0,-.109],[.04,.32,-.11],[.12,.53,-.09],[.24,.686,-.069],[.43,.794,-.045],[.65,.97,0],[.8,1,0]],
  dash: [[0,0,-.135],[.04,.205,-.13],[.16,.386,-.112],[.34,.565,-.085],[.52,.708,-.042],[.74,.954,0],[.88,.995,0]],
  boeing: [[0,0,-.175],[.045,.16,-.145],[.16,.33,-.105],[.32,.52,-.082],[.49,.665,-.055],[.66,.936,-.01],[.81,.995,0]],
  airbus: [[0,0,-.115],[.035,.285,-.12],[.12,.5,-.105],[.27,.655,-.084],[.44,.74,-.055],[.655,.95,0],[.82,.995,0]],
  cSeries: [[0,0,-.155],[.04,.166,-.14],[.145,.355,-.106],[.265,.5,-.077],[.43,.695,-.04],[.7,.961,0],[.86,.995,0]],
  regional: [[0,0,-.12],[.035,.21,-.121],[.12,.405,-.093],[.27,.58,-.064],[.42,.73,-.032],[.64,.954,0],[.8,.99,0]]
};

export function airframeGeometry(a, level) {
  const {length:L, diameter:D, span:S, height:H, mount, type} = a;
  const near = level === 'near', far = level === 'far';
  const prop = mount === 'prop', rear = mount === 'rear', light = mount === 'nose', rotor = mount === 'rotor';
  const boeing = type.startsWith('B7') || type === 'B38M';
  const embraer = type.startsWith('E');
  const wide = type === 'A333', cSeries = type === 'BCS3';
  const dash = type === 'DH8D', atr = type === 'AT76', max = type === 'B38M';
  const radius = D/2, half = S/2;
  const y = D * (rotor ? .83 : light ? .98 : dash ? 1.01 : atr ? .87 : boeing ? .93 : rear ? .91 : 1.05);
  const x = t => (t - .5) * L;
  const pos = [], uv = [], gear = [], indices = [], lamps = [];
  let moving = 0;
  function vertex(p, paint) {
    pos.push(...p);
    uv.push(...(typeof paint === 'string' ? [(4.1 + swatches.indexOf(paint)*.2)/6, .92] : paint));
    gear.push(moving);
    return gear.length - 1;
  }
  function quad(p, q, r, s, paint) {
    const i = vertex(p,paint);
    for (const point of [q,r,s]) vertex(point,paint);
    indices.push(i,i+1,i+2,i,i+2,i+3);
  }
  // Loft circular sections around X. Share normals around the shell, split the two sides for readable titles.
  function loft(rows, n, paint, cy, cz, flatten = false) {
    for (const side of sides) {
      let prev;
      for (const [cx,r,dy=0] of rows) {
        const first = gear.length;
        for (let j=0; j<=n/2; j++) {
          const theta = 2*Math.PI*j/n, h = Math.cos(theta);
          const p = [cx, cy+dy+r*(flatten ? Math.max(-.79,h) : h), cz+side*r*Math.sin(theta)];
          const u = cx/L+.5;
          vertex(p, paint || [4*u/6, (side===1 ? .25 : .75)-.49*(p[1]-cy)/D]);
          if (prev != null && j) {
            const b=first+j, c=prev+j;
            indices.push(b-1,b,c, b-1,c,c-1);
          }
        }
        prev = first;
      }
    }
  }
  function rod(p,q,r,paint,n=near?8:4) {
    const axis = new T.Vector3().subVectors(new T.Vector3(...q),new T.Vector3(...p)).normalize();
    const u = new T.Vector3(Math.abs(axis.x)<.9?1:0,0,Math.abs(axis.x)<.9?0:1).cross(axis).normalize();
    const v = new T.Vector3().crossVectors(axis,u);
    const point = (o,i) => new T.Vector3(...o).addScaledVector(u,r*Math.cos(i*2*Math.PI/n))
      .addScaledVector(v,r*Math.sin(i*2*Math.PI/n)).toArray();
    for(let i=0;i<n;i++) {
      quad(point(p,i),point(p,i+1),point(q,i+1),point(q,i),paint);
      for(const end of [p,q]) indices.push(vertex(end,paint),vertex(point(end,i),paint),vertex(point(end,i+1),paint));
    }
  }
  const family = atr ? 'blunt' : dash ? 'dash' : boeing ? 'boeing' : cSeries ? 'cSeries'
    : embraer || rear ? 'regional' : 'airbus';
  const nose = rotor ? .16 : light ? .09 : D/L*(atr ? 1.13 : dash ? 1.87 : boeing ? 1.58
    : cSeries ? 1.78 : embraer ? 1.52 : rear ? 1.65 : 1.28);
  const profile = rotor ? [[0,0,-.12],[.03,.6,-.05],[.095,.99,0],[.18,1,0],[.28,.8,.04],[.36,.34,.17],[.94,.09,.38],[1,0,.4]]
    : light ? [[0,0,0],[.006,.4,0],[.036,.76,0],[.15,.82,0],[.23,.96,.04],[.36,1,.04],[.55,.65,.04],[.98,.14,.08],[1,0,.09]]
    : [...noseSections[family].map(([t,r,h])=>[nose*t,r,h]),[nose,1,0],
      [dash ? .775 : atr ? .71 : .74,1,0],[.825,.94,.025],[.91,.65,.105],[.985,.17,.22],[1,0,.23]];
  const rows = far ? [[0,0,-.08],[nose,1,0],[rotor?.28:.78,1,0],[1,0,.27]]
    : near ? profile : profile.filter((_,i)=>i!==1 && i!==3 && i!==profile.length-2);
  loft(rows.map(([t,r,h])=>[x(t),radius*r,D*h]),far?4:near?24:10,null,y,0);
  // A tapered plane with a rolled leading edge. Sections are [leading X, trailing X, height, Z, thickness].
  function plane(sections, paint='wing', panelLines=false) {
    // X runs aft and Z runs to port. Reverse the mirrored face order too,
    // so the normals on both upper skins point up even with one-sided light.
    const flip=sections.at(-1)[3]>sections[0][3];
    function face(a,b,c,d,colour=paint) {
      if(flip) quad(a,d,c,b,colour);
      else quad(a,b,c,d,colour);
    }
    const section = ([l,r,h,z,t]) => [[l,h,z],[l+(r-l)*.19,h+t,z],[r,h,z],[l+(r-l)*.19,h-t*.63,z]];
    const surface=([l,r,h,z,t],k)=>[l+k*(r-l),h+t*(k<.19?k/.19:(1-k)/.81),z];
    for (let i=1;i<sections.length;i++) {
      const a=sections[i-1], b=sections[i];
      const p=section(a), q=section(b);
      if (!near) face(p[0],p[2],q[2],q[0]);
      else {
        // Put panel lines in the skin. A second, offset quad can cut through
        // a tapered panel and leave a broken line in overhead views.
        if(panelLines) {
          const cuts=[0,.095,.104,.19,.76,.769,1];
          for(let j=1;j<cuts.length;j++) {
            const l=cuts[j-1],r=cuts[j];
            face(surface(a,l),surface(a,r),surface(b,r),surface(b,l),j===2||j===5?'trim':paint);
          }
        }
        for(let j=panelLines?2:0;j<4;j++) face(p[j],p[(j+1)%4],q[(j+1)%4],q[j]);
        if (i===sections.length-1) face(...q);
      }
    }
  }
  const fin=finProfile(a,y);
  for (const side of sides) {
    const start=gear.length;
    const points=fin.outline.map(([aft,t])=>{
      const point=[L/2-aft,fin.base+t*fin.height,side*(.041-.032*t)*D];
      // The two halves are separate so typed titles are readable from either side.
      vertex(point,[((side===1 ? 4 : 5)+.03+.94*(1-aft/fin.width))/6,.01+.79*(1-t)]);
      return point;
    });
    for(let i=2;i<points.length;i++) indices.push(start,start+i-1,start+i);
    if(near && side===1) points.forEach((p,i)=>{
      const q=points[(i+1)%points.length];
      quad(p,q,[q[0],q[1],-q[2]],[p[0],p[1],-p[2]],'trim');
    });
  }
  const wingY = y + D*(light ? .44 : dash ? .44 : atr ? .38 : rear ? -.23 : -.26);
  const root = light ? .21 : dash ? .388 : atr ? .36 : rear ? .395 : embraer ? .365 : cSeries ? .326
    : /^A3(?:19|20|21)/.test(type) ? a.mainGear-5.6/L : .322;
  const wingHalf = half - (far ? 0 : S*({fence:.0034, split:.0238, sharklet:.014, blended:.014}[a.winglet] || 0));
  // Estimated chord lengths in metres at the centre, break and tip.
  // Stretched variants keep the wing of their family. Keep the existing
  // leading edge through the pylon, then sweep the outer panel aft.
  const swept=!rotor && !light && !prop;
  const [centre,elbow,chord]=boeing?[6.35,3.98,1.35]
    : wide?[11.6,7.15,2.4] : cSeries?[6.0,3.67,1.22]
    : embraer?[5.42,3.42,1.14] : type==='CRJ9'?[4.72,2.91,1.02]
    : type==='C25C'?[2.52,1.68,.78] : swept?[6.65,4.12,1.48]
    : [L*(light?.24:dash?.126:.17),0,L*(light?.19:dash?.056:.079)];
  const joint=wingHalf*(wide?.39:.36);
  const leadingAt=z=>x(root)+Math.tan(a.sweep*rad)*z+
    (swept?Math.max(0,z-joint)*(Math.tan((a.sweep+5)*rad)-Math.tan(a.sweep*rad)):0);
  const heightAt=z=>wingY+Math.tan(a.dihedral*rad)*z;
  const tip=leadingAt(wingHalf),tipY=heightAt(wingHalf);
  for(const s of sides) {
    if (!rotor) {
      const sections=[[x(root),x(root)+centre,wingY,0,D*.10]];
      if(swept) sections.push([leadingAt(joint),leadingAt(joint)+elbow,heightAt(joint),s*joint,D*.058]);
      sections.push([tip,tip+chord,tipY,s*wingHalf,.014*D]);
      plane(sections,'wing',true);
      if(near && light) rod([x(.33),y-.26*D,s*.28*D],[x(.31),wingY,s*half*.53],.028,'metal',5);
      if(a.winglet!=='none' && !far) {
        const fence = a.winglet==='fence', split = a.winglet==='split';
        const rise = S*(fence?.021:split?.071:embraer?.058:.065), out = s*S*(fence?.002:.014);
        const winglet=[[tip,tip+chord,tipY,s*wingHalf,D*.01]];
        if(a.winglet==='blended' && near) winglet.push([tip+.19*chord,tip+chord,tipY+.14*rise,s*wingHalf+.72*out,.01*D]);
        winglet.push([tip+chord*(embraer?.45:.65),tip+chord*(embraer?.78:1.03),tipY+rise,s*wingHalf+out,D*.006]);
        plane(winglet,'winglet');
        if(fence||split) plane([[tip,tip+chord,tipY,s*wingHalf,.01*D],
          [tip+chord*.7,tip+chord*1.13,tipY-rise*(split?.45:.76),s*wingHalf+out*1.7,.005*D]],'winglet');
      }
      const ty=a.tail==='t'?H-.04*D:y+.21*D;
      plane([[x(dash ? .826 : .825),x(.985),ty,0,.042*D],
        [x(dash ? .892 : .932),x(.989),ty+(a.tail==='t'?0:.12*D),s*S*(dash ? .224 : .195),.009*D]]);
    }
    const nav = rotor ? [x(.24),y,s*radius] : [tip+.08*chord,tipY,s*wingHalf];
    lamps.push([s===1?'red':'green',...nav],['strobe',nav[0]+chord*.4,nav[1],nav[2]]);
    if(!rotor) {
      // Estimated leading-edge units. Follow the actual sweep and dihedral
      // at the lamp station instead of burying an emitter inside the airfoil.
      const station=Math.min(wingHalf*.4,D*.72);
      const front=leadingAt(station), height=heightAt(station);
      const r=Math.min(.18,D*.045);
      if(near) {
        loft([[front-.75*r,r],[front+2*r,r*.88]],8,'metal',height,s*station);
        loft([[front-.83*r,0],[front-.76*r,r*.84]],8,'glass',height,s*station);
      }
      lamps.push(['landing',front-r,height,s*station]);
    }
  }
  lamps.push(['white',x(1),y+D*(rotor?.4:.23),0],['beacon',x(rotor?.21:.44),y+.51*D,0],
    ['beacon',x(rotor?.16:.48),y-.51*D,0]);
  if(rotor) lamps.push(['landing',x(.01),y-.25*D,0]);

  // ATR main legs fold into low side fairings. The fixed fairings stay when the wheels retract.
  if(atr && !far) for(const side of sides) {
    const belly=y-.37*D, centre=x(a.mainGear);
    const fairing=near ? [[-1.10,0],[-.75,.145],[-.36,.205],[.22,.21],[.64,.17],[1.08,0]]
      : [[-1.1,0],[-.35,.2],[.4,.2],[1.08,0]];
    loft(fairing.map(([dx,r])=>[centre+dx*D,r*D]),near ? 12 : 6,'base',belly,side*.457*D);
  }
  const nacelles=[];
  if(rotor) {
    const hub = x(.19);
    if(!far) rod([hub,y,0],[hub,H,0],D*.045,'metal');
    for(const s of sides) {
      // Parked rotor with the blades at an angle to the boom, visible from the side.
      const end=hub+s*half*.52;
      plane([[hub-.1,hub+.1,H-.025,0,.025],[end-.1,end+.1,H-.025,s*half*Math.sqrt(1-.52**2),.02]],'intake');
      const cx=x(.945), cy=y+D*.4;
      quad([cx-.05,cy,.16],[cx+.05,cy,.16],[cx+s*.42+.05,cy+s*.48,.16],[cx+s*.42-.05,cy+s*.48,.16],'intake');
    }
  } else if(!far) {
    for(let i=0;i<a.engines;i++) {
      const z = a.engines===1 ? 0 : sides[i]*a.engineOffset;
      const underWing=mount==='wing';
      const r=a.engineDiameter/2;
      const len=dash ? L*.295 : atr ? L*.218 : r*(rear ? 3.9 : boeing ? 3.35 : 3.12);
      const leading=leadingAt(Math.abs(z));
      const localWing=heightAt(Math.abs(z));
      // Locate the fan at its own span station, including the rise and sweep of the wing.
      const cy=light ? y : rear ? y+.23*D : prop ? localWing-.135*D
        : localWing-r*(boeing ? .93 : 1.22);
      const front=light ? x(0)+.07 : x(a.engineStation)-(rear ? len*.41 : 0);
      const cx=front+len*.41;
      nacelles.push({front,length:len,cy,z,r,leading,localWing});
      const shell = prop
        ? (near ? [[0,.61],[.06,.89],[.17,1],[.51,.97],[.75,.86],[.92,.58],[1,.25]] : [[0,.7],[.22,1],[.77,.84],[1,.25]])
        : near ? [[0,.89],[.04,.977],[.19,1],[.59,.967],[.8,.8],[1,.59]] : [[0,1],[.69,.95],[1,.55]];
      const ring = (t,k)=>[front+t*len,k*r];
      const tube=(path,paint,segments=near?16:6)=>loft(path.map(([t,k])=>ring(t,k)),segments,paint,cy,z,type==='B738');
      if(light) {
        tube([[0,.12],[.045,.22],[.1,0]],'metal');
      } else {
        if(max && near) {
          // Exposed sawtooth fan-cowl lip around the narrower core, with open valleys.
          tube(shell.slice(0,4),'engine',24);
          tube([[.59,.69],[1,.54]],'metal');
          const rim=(j,t,k)=>[front+t*len,cy+r*k*Math.cos(j*Math.PI/12),z+r*k*Math.sin(j*Math.PI/12)];
          for(let j=0;j<24;j++) {
            const edge=i=>rim(i,i%2 ? .835 : .68,i%2 ? .79 : .91);
            quad(rim(j,.59,.967),rim(j+1,.59,.967),edge(j+1),edge(j),'engine');
          }
        } else tube(shell,'engine');
        const inlet=prop ? .48 : .76;
        tube([[0,shell[0][1]],[.018,inlet]],'metal',max && near ? 24 : undefined);
        tube([[.018,inlet],[.08,0]],'intake');
        tube([[1,prop ? .25 : max && near ? .54 : .59],[1,0]],'intake');
      }
      if(near && !light) {
        tube([[.075,prop ? .37 : .23],[prop ? -.064 : -.016,0]],'trim');
        if(prop) {
          // A chin intake below the spinner and an exhaust collar distinguish a turboprop pod.
          loft([[front+.24,r*.23],[front+.82,r*.32],[front+1.6,0]],10,'trim',cy-.73*r,z);
          loft([[front+.23,0],[front+.23,r*.195]],10,'intake',cy-.73*r,z);
          tube([[.945,.514],[1,.294]],'metal');
        } else {
          const blade = (i,k)=>[front+.014*len,cy+r*k*Math.cos(i*Math.PI/9),z+r*k*Math.sin(i*Math.PI/9)];
          for(let j=0;j<18;j++) quad(blade(j,.19),blade(j+.45,.19),blade(j+.86,.69),blade(j+.65,.69),'glass');

          if(!max) tube([[.77,.83],[.84,.755]],'metal');
          tube([[1,.31],[1.09,0]],'metal');
        }
      }
      if(rear) plane([[cx-.35*len,cx+.35*len,cy,0,D*.032],[cx-.25*len,cx+.35*len,cy,z,D*.024]]);
      else if(underWing) {
        const lower=[front+.28*len,front+.88*len,cy+.55*r];
        const upper=[leading-.105*len,leading+.43*len,localWing];
        const edge=([l,b,y],s)=>[[l,y,z+s*r*.105],[b,y,z+s*r*.105]];
        for(const s of sides) {
          const [p,q]=edge(lower,s),[u,v]=edge(upper,s);
          quad(p,q,v,u,'trim');
        }
        for(const i of [0,1]) quad(edge(lower,-1)[i],edge(lower,1)[i],edge(upper,1)[i],edge(upper,-1)[i],'metal');
      }
      if(prop || light) {
        const n=light?2:6, pr=a.propDiameter/2;
        if(near) rod([front-.07,cy,z],[front+.12,cy,z],pr*.083,'metal',8);
        for(let j=0;j<n;j++) {
          const blade = (d,w)=>[front-.06+w*pr*1.12, cy+pr*(d*Math.cos((j+.125)*2*Math.PI/n)-w*Math.sin((j+.125)*2*Math.PI/n)),
            z+pr*(d*Math.sin((j+.125)*2*Math.PI/n)+w*Math.cos((j+.125)*2*Math.PI/n))];
          quad(blade(0,-.04),blade(.94,-.039),blade(.94,.046),blade(.12,.07),'rubber');
          if(near) quad(blade(.94,-.039),blade(1,-.03),blade(1,.03),blade(.94,.046),'tip');
        }
      }
    }
  }
  if(near) {
    // The gear attribute carries the local retraction height for each leg.
    moving = y;
    if(rotor) {
      for(const s of sides) {
        const z=s*.52*D;
        rod([x(.035),.044,z],[x(.36),.044,z],.044,'metal');
        for(const t of [.11,.24]) rod([x(t),y,0],[x(t),.05,z],.04,'metal');
      }
    } else {
      for(const s of [0,...sides]) {
        const cx=x(s?a.mainGear:a.noseGear), z=s*a.track/2, r=D*(s?.132:.094);
        moving = s && dash ? nacelles[s<0 ? 0 : 1].cy : s && !light && !atr ? wingY : y-.25*D;
        if(s && atr) {
          const pivot=[cx-.12*D,y-.39*D,s*.52*D];
          rod([cx,r,z],pivot,D*.049,'metal');
          rod([cx,r*1.35,z],[cx+.27*D,y-.405*D,s*.46*D],D*.027,'trim',6);
        } else if(s && dash) {
          const pod=nacelles[s<0 ? 0 : 1];
          const attach=pod.cy-.49*pod.r;
          rod([cx,r,z],[cx-.18,attach,pod.z],D*.043,'metal');
          rod([cx,r*2.35,z],[cx+1.12,attach,pod.z],D*.027,'trim',6);
          rod([cx,r,z],[cx-.055,r*2.4,z],D*.062,'trim',8);
        } else {
          const attach = s && !light ? wingY+Math.tan(a.dihedral*rad)*Math.abs(z) : y-.25*D;
          rod([cx,r,z],[cx,attach,light?0:z],.032*D,'metal');
          rod([cx,r*1.5,z],[cx+.24*D,attach,0],.017*D,'trim',5);
        }
        for(const ax of wide && s ? [-1,1] : [0]) for(const side of light ? [0] : sides) {
          const wx=cx+ax*r*1.17,wz=z+side*r*.4;
          rod([wx,r,wz-r*.33],[wx,r,wz+r*.33],r,'rubber',12);
          rod([wx,r,wz-r*.345],[wx,r,wz+r*.345],r*.5,'metal',8);
        }
      }
    }
  }
  const g = new T.BufferGeometry();
  g.setAttribute('position',new T.Float32BufferAttribute(pos,3));
  g.setAttribute('uv',new T.Float32BufferAttribute(uv,2));
  g.setAttribute('gear',new T.Float32BufferAttribute(gear,1));
  g.setIndex(indices);
  g.computeVertexNormals();
  g.userData = {lamps,nose,y,fin,nacelles};
  return g;
}
