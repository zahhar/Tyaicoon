// SPDX-License-Identifier: GPL-3.0-or-later
// Ground paths use scene metres and clockwise bearings from north (-Z).
import {angleDelta, clamp, flatLength, mappedGeometry, routeLength, taxiMotion} from './flight-taxi-motion.js';
const radians = Math.PI / 180;
const wrap = a => Math.atan2(Math.sin(a), Math.cos(a));
const smooth = x => { x = Math.max(0, Math.min(1, x)); return x*x*(3-2*x); };
const blend = (a,b,t) => a + wrap(b-a)*t;
const distance = (a,b) => Math.hypot(b[0]-a[0], b[1]-a[1]);
const point = p => Array.isArray(p) ? [p[0],p[1]] : [p?.x,p?.z];
const valid = p => p && Number.isFinite(p[0]) && Number.isFinite(p[1]);

// Round corners while keeping the route's endpoints and staying close to its centre line.
function rounded(points, mapped) {
  const clean=[];
  for(const p of points) if(valid(p) && (!clean.length || distance(clean.at(-1),p)>1e-4)) clean.push(p);
  if(clean.length<2) return [];
  const result=[clean[0]];
  function lineTo(p) {
    const a=result.at(-1), n=Math.max(2,Math.ceil(distance(a,p)/5));
    for(let i=1;i<=n;i++) result.push([a[0]+(p[0]-a[0])*i/n,a[1]+(p[1]-a[1])*i/n]);
  }
  for(let i=1;i<clean.length-1;i++) {
    const a=clean[i-1], b=clean[i], c=clean[i+1];
    if(mapped) { lineTo(b); continue; }
    const ab=distance(a,b), bc=distance(b,c), cut=Math.min(15,ab*.25,bc*.25);
    const p=[b[0]+(a[0]-b[0])*cut/ab,b[1]+(a[1]-b[1])*cut/ab];
    const q=[b[0]+(c[0]-b[0])*cut/bc,b[1]+(c[1]-b[1])*cut/bc];
    lineTo(p);
    for(let j=1;j<=8;j++) {
      const t=j/8, u=1-t;
      result.push([u*u*p[0]+2*u*t*b[0]+t*t*q[0],u*u*p[1]+2*u*t*b[1]+t*t*q[1]]);
    }
  }
  lineTo(clean.at(-1));
  return result;
}

// A speed envelope on the sampled centre line. Limit lateral acceleration
// through turns, then propagate braking backwards and acceleration forwards.
function speedProfile(lengths, headings, v0, v1) {
  const count=lengths.length, speeds=new Float64Array(count), times=new Float64Array(count);
  const accel=1, brake=1.6;
  for(let i=1;i<count-1;i++) {
    const turn=Math.abs(wrap(headings[i+1]-headings[i-1]));
    const radius=(lengths[i+1]-lengths[i-1])/Math.max(.0001,turn);
    speeds[i]=Math.min(7,Math.max(1.2,Math.sqrt(1.15*radius)));
  }
  speeds[0]=v0; speeds[count-1]=v1;
  for(let i=count-2;i>0;i--)
    speeds[i]=Math.min(speeds[i],Math.sqrt(speeds[i+1]**2+2*brake*(lengths[i+1]-lengths[i])));
  for(let i=1;i<count-1;i++) {
    const d=lengths[i]-lengths[i-1], last=speeds[i-1];
    // Carry a rapid exit's residual speed until the aircraft can slow to taxi speed.
    speeds[i]=Math.max(Math.sqrt(Math.max(0,last*last-2*brake*d)),
      Math.min(speeds[i],Math.sqrt(last*last+2*accel*d)));
  }
  for(let i=1;i<count;i++)
    times[i]=times[i-1]+2*(lengths[i]-lengths[i-1])/Math.max(.1,speeds[i]+speeds[i-1]);
  return {duration:times[count-1],distanceAt(t,out) {
    let lo=0, hi=count-1;
    while(hi-lo>1) {const mid=(lo+hi)>>1; if(times[mid]<=t) lo=mid; else hi=mid;}
    const dt=t-times[lo], u=dt/(times[hi]-times[lo]);
    out.speed=speeds[lo]+(speeds[hi]-speeds[lo])*u;
    return lengths[lo]+dt*(speeds[lo]+out.speed)*.5;
  }};
}

function routePoints(route) {
  if(!route) return null;
  const line=Array.isArray(route)?route:route.points??route.polyline??route.coordinates;
  if(ArrayBuffer.isView(line) || (Array.isArray(line)&&typeof line[0]==='number')) {
    if(line.length<4||line.length%2) return null;
    const points=[];
    for(let i=0;i<line.length;i+=2) points.push([line[i],line[i+1]]);
    return points;
  }
  return Array.isArray(line)&&line.length>=2?line.map(point):null;
}

// Use the actual first chord of a routed lead-off, including its arc shape.
export function exitTangent(route,origin) {
  const p=routePoints(route);
  if(!p?.every(valid)) return undefined;
  if(distance(p[0],origin)>distance(p.at(-1),origin)) p.reverse();
  const next=p.find(q=>distance(q,p[0])>.1);
  return next?Math.atan2(next[0]-p[0][0],p[0][1]-next[1]):undefined;
}

const standing = (geometry, d, duration, phase, nextHeading) => {
  const pose = geometry(d, {});
  const heading = pose.heading;
  const turn = nextHeading === undefined ? 0 : angleDelta(nextHeading - heading);
  return {duration, phase, sample(t, out) {
    out.x = pose.x; out.z = pose.z;
    out.heading = heading + turn * smooth(duration ? t / duration : 1);
    out.speed = 0;
  }};
};

// A flagged route enters runway pavement at an interior graph node, or
// travels along a runway edge. Prefer a mapped hold on each side. Where
// unavailable, start outside the pavement with clearance for the aircraft.
function crossingSpans(network, route, from, to, clearance) {
  if (!route.crossesRunway && !route.backtrack) return [];
  const nodes = Array.from(route.nodes), edges = Array.from(route.edges, i => network.edges[i]);
  const offsets = [0];
  for (const [a, b, , , , , inner] of edges)
    offsets.push(offsets.at(-1) + flatLength([...network.nodes[a], ...inner, ...network.nodes[b]]));
  const result = [];
  for (const runway of network.runways) {
    const center = new Set(network.edges.filter(e => e[2] === 'runway' && e[3] === runway.ref)
      .flatMap(e => e.slice(0, 2)));
    const holds = new Set(network.holds.filter(h => h.runway === runway.id).map(h => h.node));
    const padding = runway.width_m / 2 + clearance;
    for (let i = 1; i < nodes.length - 1; i++) {
      if (!center.has(nodes[i])) continue;
      const before = nodes.findLastIndex((n, k) => k < i && offsets[i] - offsets[k] < padding + 100 && holds.has(n));
      const after = nodes.findIndex((n, k) => k > i && offsets[k] - offsets[i] < padding + 100 && holds.has(n));
      const start = clamp(before < 0 ? offsets[i] - padding : offsets[before], from, to);
      const end = clamp(after < 0 ? offsets[i] + padding : offsets[after], from, to);
      if (end > start) result.push({start, end, runway: runway.id});
    }
    for (let i = 0; i < edges.length; i++) {
      if (edges[i][2] !== 'runway' || edges[i][3] !== runway.ref) continue;
      const start = clamp(offsets[i] - padding, from, to);
      const end = clamp(offsets[i + 1] + padding, from, to);
      if (end > start) result.push({start, end, runway: runway.id});
    }
  }
  result.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const span of result) {
    const previous = merged.at(-1);
    if (previous?.runway === span.runway && previous.end >= span.start)
      previous.end = Math.max(previous.end, span.end);
    else merged.push(span);
  }
  return merged;
}

function mappedGround(movement, field, network, airPath, pose, noseOffset, options) {
  const arrival = movement.direction === 'arrival', stand = movement.stand;
  const airTime = arrival ? airPath.end : airPath.start;
  const from = arrival ? (Number.isInteger(airPath.exitNode) ? {node: airPath.exitNode} : {exit: movement.exit}) : stand.id;
  const to = arrival ? stand.id : {hold: movement.hold};
  const push = arrival ? null : network.pushback?.(stand.id, to);
  const route = push?.route ?? movement.taxiRoute ?? network.route(from, to);
  if (!route || route.length <= .1) return null;
  const parked = {heading: stand.heading_deg * radians,
    x: stand.stop[0] - noseOffset * Math.sin(stand.heading_deg * radians),
    z: stand.stop[1] + noseOffset * Math.cos(stand.heading_deg * radians)};
  const length = routeLength(route), trim = Math.min(noseOffset, length * .5);
  const taxiFrom = arrival || push ? 0 : trim, taxiTo = arrival ? length - trim : length;
  const geometry = mappedGeometry(network, route, taxiFrom, taxiTo,
    arrival ? pose : push ? null : parked, arrival ? parked : pose);
  const episodes = [];
  function drive(start, end, startSpeed, endSpeed, cross) {
    if (end - start < 1e-5) return;
    const motion = taxiMotion(geometry, start, end, {startSpeed, endSpeed});
    episodes.push({...motion, phase: 'taxi', cross});
  }
  if (push && routeLength(push) > .1) {
    const pushLength = routeLength(push), start = Math.min(noseOffset, pushLength * .5);
    const reverse = mappedGeometry(network, push, start, pushLength, parked);
    const reverseGeometry = (d, out) => {
      reverse(d, out);
      out.heading = push.headingStart * radians;
      return out;
    };
    const motion = taxiMotion(reverseGeometry, start, pushLength, {speedLimit: 1.6, endSpeed: 0});
    episodes.push({...motion, phase: 'pushback'});
    const nextHeading = geometry(taxiFrom, {}).heading;
    const align = Math.abs(angleDelta(nextHeading - push.headingStart * radians));
    episodes.push(standing(reverseGeometry, pushLength, 2 + 1.5 * align / (14 * radians), 'pushback', nextHeading));
  }
  const spans = crossingSpans(network, route, taxiFrom, taxiTo, Math.max(12, 2 * noseOffset));
  let distance = taxiFrom, speed = arrival ? pose.speed : 0;
  for (const crossing of spans) {
    drive(distance, crossing.start, speed, 0);
    episodes.push(standing(geometry, crossing.start, 1, 'hold'));
    drive(crossing.start, crossing.end, 0, 0, crossing);
    distance = crossing.end;
    speed = 0;
  }
  drive(distance, taxiTo, speed, arrival ? 0 : pose.speed);
  const {holdSeconds = 0, reserveCrossing} = options;
  if (!arrival && holdSeconds > 0) episodes.push(standing(geometry, taxiTo, holdSeconds, 'hold'));
  if (!episodes.length) return null;
  let time = airTime;
  const timeline = [];
  // A landing is anchored at the runway exit, a departure at its line-up
  // clearance. Crossings can move away from that anchor to find a free gap.
  if (!arrival) episodes.reverse();
  for (const episode of episodes) {
    const earliest = arrival ? time : time - episode.duration;
    const latest = earliest + episode.duration;
    const booked = episode.cross && reserveCrossing
      ? reserveCrossing(earliest, latest, episode.cross.runway, movement) : earliest;
    if (!Number.isFinite(booked) || (arrival ? booked < earliest : booked > earliest))
      throw new Error('No free runway crossing for taxi route');
    const end = booked + episode.duration;
    if (booked !== earliest) {
      // Wait at the protected side on arrivals and at the cleared side
      // on departures whose crossing must complete before line-up.
      const d = arrival ? episode.cross.start : episode.cross.end;
      const hold = standing(geometry, d, Math.abs(booked - earliest), 'hold');
      timeline.push({...hold, start: arrival ? time : end, end: arrival ? booked : time});
    }
    timeline.push({...episode, start: booked, end});
    time = arrival ? end : booked;
  }
  if (!arrival) timeline.reverse();
  const start = arrival ? airTime : time, end = arrival ? time : airTime;
  const standY = stand.elevation_m ?? field?.terrainHeight?.(parked.x, parked.z) ?? field?.elevation_m ?? pose.y;
  return {start, end, length, sample(seconds, out) {
    const t = clamp(seconds, start, end);
    let i = 0;
    while (i < timeline.length - 1 && timeline[i].end < t) i++;
    const episode = timeline[i];
    episode.sample(clamp(t - episode.start, 0, episode.duration), out);
    if (field?.terrainHeight && t !== airTime)
      out.y = field.terrainHeight(out.x, out.z) ?? pose.y;
    else out.y = pose.y + (standY - pose.y) * smooth(Math.min(1, Math.abs(airTime - t) / 15));
    out.ground = out.y; out.grade = 0; out.pitch = 0; out.bank = 0;
    const parkedNow = arrival ? seconds >= end : seconds <= start;
    out.phase = parkedNow ? 'parked' : episode.phase;
    out.gear = 1; out.beacon = !parkedNow; out.nav = !parkedNow; out.landing = false; out.strobe = false;
    return out;
  }};
}

export function createGroundPath(movement,field,network,airPath,noseOffset=0,options={}) {
  const arrival=movement.direction==='arrival', stand=movement.stand;
  const boundary=arrival?movement.exit:movement.hold;
  if(!['arrival','departure'].includes(movement.direction) || !stand || !boundary ||
    !valid(stand.stop) || !Number.isFinite(stand.heading_deg) || !airPath) return null;
  const airTime=arrival?airPath.end:airPath.start;
  const pose={};
  if(!Number.isFinite(airTime)) return null;
  airPath.sample(airTime,pose);
  const airPoint=[pose.x,pose.z], stop=stand.stop;
  if(!valid(airPoint) || !Number.isFinite(pose.y) || !Number.isFinite(pose.heading) ||
    !Number.isFinite(pose.speed) || pose.speed<0) return null;
  if (typeof network?.poseAt === 'function')
    return mappedGround(movement, field, network, airPath, pose, noseOffset, options);
  let points;
  if(network) {
    if(typeof network.route!=='function') return null;
    const route=movement.taxiRoute??(arrival?network.route(boundary,stand.id):network.route(stand.id,boundary));
    points=routePoints(route);
    if(!points?.every(valid)) return null;
    // The route must run in the requested direction.
    const expected=arrival?airPoint:stop, final=arrival?stop:airPoint;
    if(distance(points[0],expected)+distance(points.at(-1),final) >
      distance(points[0],final)+distance(points.at(-1),expected)) points.reverse();
  } else {
    // A tangent lead-out and a lateral bend avoid an immediate reversal
    // when the synthetic stand lies behind the runway exit.
    const forward=[Math.sin(pose.heading),-Math.cos(pose.heading)];
    const sign=arrival?1:-1;
    const span=Math.min(48,distance(airPoint,stop)*.22);
    const side=Math.sign((stop[1]-pose.z)*forward[0]-(stop[0]-pose.x)*forward[1])||1;
    const bend=(ahead,across)=>[pose.x+span*(sign*ahead*forward[0]-side*across*forward[1]),
      pose.z+span*(sign*ahead*forward[1]+side*across*forward[0])];
    points=[bend(.65,0),bend(1,.35),bend(1,1),bend(.65,1.5)];
    if(!arrival) points.reverse();
  }
  // Only the stop is a nose-wheel target. Trim the stand end of the
  // lead-in, keeping the fuselage centre on every other mapped segment.
  const standHeading=stand.heading_deg*radians;
  const parkedCentre=[stop[0]-noseOffset*Math.sin(standHeading),stop[1]+noseOffset*Math.cos(standHeading)];
  const lead=arrival?points:points.reverse();
  while(lead.length && distance(lead.at(-1),stop)<=noseOffset+.05) lead.pop();
  const path=rounded([airPoint,...lead,parkedCentre],!!network?.poseAt);
  if(!arrival) path.reverse();
  if(path.length<2) return null;
  const lengths=[0], headings=[];
  for(let i=1;i<path.length;i++) lengths.push(lengths[i-1]+distance(path[i-1],path[i]));
  const length=lengths.at(-1);
  if(length<.1) return null;
  const firstHeading=arrival?pose.heading:standHeading, lastHeading=arrival?standHeading:pose.heading;
  const backwards=!arrival && Math.cos(standHeading-Math.atan2(path[1][0]-path[0][0],path[0][1]-path[1][1]))<-.8;
  let push=0;
  if(backwards) {
    for(let i=1;i<path.length;i++) {
      const dx=path[i][0]-path[0][0],dz=path[i][1]-path[0][1];
      if(Math.abs(dx*Math.cos(standHeading)+dz*Math.sin(standHeading))>1.5) break;
      push=lengths[i];
    }
    push=Math.min(push,length*.65);
  }
  for(let i=0;i<path.length;i++) {
    const a=path[Math.max(0,i-1)], b=path[Math.min(path.length-1,i+1)];
    let h=Math.atan2(b[0]-a[0],a[1]-b[1]);
    const d=lengths[i], margin=Math.min(20,length/2);
    h=blend(firstHeading,h,smooth((d-push)/margin));
    h=blend(h,lastHeading,smooth((d-(length-margin))/margin));
    headings.push(h);
  }
  const profile=speedProfile(lengths,headings,arrival?pose.speed:0,arrival?0:pose.speed);
  const dwell=!arrival && pose.speed===0 ? (options.holdSeconds ?? 0) : 0;
  const start=arrival?airTime:airTime-profile.duration-dwell, end=arrival?airTime+profile.duration:airTime;
  const standY=stand.elevation_m??field?.elevation_m??pose.y;
  if(!Number.isFinite(standY)) return null;
  const startY=arrival?pose.y:standY, endY=arrival?standY:pose.y;
  const boundaryPitch=Number.isFinite(pose.pitch)?pose.pitch:0;
  const boundaryBank=Number.isFinite(pose.bank)?pose.bank:0;
  return {start,end,length,sample(absoluteSeconds,out) {
    const finished=absoluteSeconds>=end;
    const t=finished?profile.duration:Math.max(0,Math.min(profile.duration,absoluteSeconds-start));
    const d=t===profile.duration?length:profile.distanceAt(t,out);
    if(t===profile.duration) out.speed=arrival?0:pose.speed;
    let lo=0, hi=lengths.length-1;
    while(hi-lo>1) {const mid=(lo+hi)>>1; if(lengths[mid]<=d) lo=mid; else hi=mid;}
    const f=Math.max(0,Math.min(1,(d-lengths[lo])/(lengths[hi]-lengths[lo])));
    out.x=path[lo][0]+(path[hi][0]-path[lo][0])*f;
    out.z=path[lo][1]+(path[hi][1]-path[lo][1])*f;
    out.y=startY+(endY-startY)*smooth(d/length);
    out.ground=out.y; out.grade=0;
    out.heading=blend(headings[lo],headings[hi],f);
    const edge=arrival?1-smooth(d/Math.min(20,length)):smooth((d-(length-Math.min(20,length)))/Math.min(20,length));
    out.pitch=boundaryPitch*edge; out.bank=boundaryBank*edge;
    const parked=arrival?finished:absoluteSeconds<=start;
    out.phase=parked?'parked':dwell && t===profile.duration?'hold':d<push?'pushback':'taxi';
    out.gear=true; out.beacon=!parked; out.nav=!parked; out.landing=false; out.strobe=false;
    return out;
  }};
}
