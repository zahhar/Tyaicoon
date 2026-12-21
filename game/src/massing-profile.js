// Small lathed landmarks baked into the existing worker mesh. No new
// material or request. All lengths in the profile are metres.
export const PROFILE_BIT = 64;
const tau = Math.PI * 2;

export function towerMesh(profile) {
  const vertices = [], faces = [];
  let colour, glow = false;
  function point(x,y,z) {
    return vertices.push([Math.round(10*x), Math.round(10*y), Math.round(10*z), ...colour, glow]) - 1;
  }
  for (const [i,band] of profile.bands.entries()) {
    const [sides,hex,...rings] = band;
    glow = profile.litBands?.includes(i) ?? false;
    colour = hex.match(/../g).map(s => parseInt(s,16));
    let last;
    for (const [y,r] of rings) {
      const row = Array.from({length:sides}, (_,i) => {
        const a = (i+.5)*tau/sides;
        return point(r*Math.cos(a), y, r*Math.sin(a));
      });
      if (last) for (let i=0;i<sides;i++) {
        const j = (i+1)%sides;
        faces.push(last[i],row[i],last[j],last[j],row[i],row[j]);
      }
      last = row;
    }
  }
  if (!profile.dial) return {vertices,faces};
  glow = false;
  const dark = [43,40,36], gold = [213,170,75];
  for (let i=0;i<8;i++) {
    const a=i*tau/8, x=Math.cos(a), z=Math.sin(a);
    function face(rgb, r, points) {
      colour=rgb;
      const v=points.map(([u,y]) => point(r*x+u*z,y,r*z-u*x));
      for(let j=2;j<v.length;j++) faces.push(v[0],v[j-1],v[j]);
    }
    const bar = (rgb,r,u,v,w,h) => face(rgb,r,[[u,v],[w,v],[w,h],[u,h]]);
    for (const [low,spring,r,w] of profile.arches) {
      face(dark,r,[[-w,low],[w,low],[w,spring],[.7*w,spring+.7*w],[0,spring+w],[-.7*w,spring+.7*w],[-w,spring]]);
    }
    const [y,r,radius]=profile.dial;
    if (i%2) bar(dark,r,-.89,y-3.2,.89,y+1.9);
    else {
      for (const [offset,scale,tint] of [[0,1.12,gold],[.12,1,dark]]) {
        face(tint,r+offset,Array.from({length:16},(_,k)=>[radius*scale*Math.cos(k*tau/16),y+radius*scale*Math.sin(k*tau/16)]));
      }
      bar(gold,r+.25,-.08,y-.08,.08,y+.92);
      bar(gold,r+.25,0,y-.08,.69,y+.08);
    }
    if (i%2===0) {
      const [bottom,middle,top,width]=profile.cross;
      bar(dark,0,-.1,bottom,.1,top);
      bar(dark,0,-width,middle-.1,width,middle+.1);
    }
  }
  return {vertices,faces};
}

// Match only one high-importance object inside a narrow spatial and
// eave-height envelope. Ambiguous or changed inputs retain their own mesh.
export function landmarkProfiles(chunk, catalog, stride) {
  const {header:h, vertices, view, objectsAt}=chunk;
  if (!catalog || (h.layer!==1 && h.layer!==3)) return null;
  const {origin:[lon,lat], chunkSize:size}=catalog;
  const matches = new Map();
  for (const profile of catalog.profiles) {
    const x = Math.round(((profile.centre[0]-lon)*111320*Math.cos(lat*Math.PI/180)-(h.column+.5)*size)*10);
    const z = Math.round(((lat-profile.centre[1])*111132-(h.row+.5)*size)*10);
    if (Math.max(Math.abs(x),Math.abs(z))>5*size) continue;
    const ids=[];
    let at=0;
    for(let i=0;i<h.objects;i++){
      const o=objectsAt+i*stride, count=view.getUint16(o,true), eave=view.getUint16(o+16,true)/10;
      if (view.getUint8(o+6)===255 && eave>=profile.eaves[0] && eave<=profile.eaves[1]) {
        let left=Infinity, right=-Infinity, north=Infinity, south=-Infinity;
        for(let j=at;j<at+count*3;j+=3){
          left=Math.min(left,vertices[j]);right=Math.max(right,vertices[j]);
          north=Math.min(north,vertices[j+1]);south=Math.max(south,vertices[j+1]);
        }
        if(Math.hypot((left+right)/2-x,(north+south)/2-z)<15 && Math.abs(right-left-profile.diameter*10)<25 && Math.abs(south-north-profile.diameter*10)<25) ids.push(i);
      }
      at+=count*3;
    }
    if(ids.length===1) matches.set(ids[0],{...towerMesh(profile),x,z,elevation:profile.baseElevation});
  }
  return matches.size ? matches : null;
}
