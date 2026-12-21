// SPDX-License-Identifier: GPL-3.0-or-later
// Estimated motion model. Speeds are representative still-air values in m/s,
// not aircraft performance data. All positions use scene metres, Y up.
import {flightAirframe, flightSpeeds} from './flight-speeds.js';
import {exitRoute, lineupRoute, mappedGeometry, runwayAxis, taxiMotion} from './flight-taxi-motion.js';
export {flightSpeeds, flightSpeedStatus, arrivalFinalSeconds, flightMinRunway} from './flight-speeds.js';
const rad = Math.PI / 180;
const tau = 2 * Math.PI;
// Derived from the lowest non-gear vertex aft of the main axle, with
// clearance across all three detail levels. Verified against generated meshes.
const groundPitchDegrees = {B738:6.4,B38M:6.4,E190:7,E195:6.6,AT76:6.9,CRJ9:4.5,C25C:6.9,C172:6.5};
const slope = Math.tan(3 * rad);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const smooth = t => t * t * (3 - 2 * t);
const smoother = t => t * t * t * (10 + t * (-15 + t * 6));
const angleDelta = a => Math.atan2(Math.sin(a), Math.cos(a));

// Curves are parameterised by distance using a small table built once. The
// derivatives remain analytic, so heading and bank do not depend on frame rate.
function distanceCurve(evaluate) {
  const count = 256, lengths = new Float64Array(count + 1), p = {};
  evaluate(0, p);
  let x = p.x, z = p.z;
  for (let i = 1; i <= count; i++) {
    evaluate(i / count, p);
    lengths[i] = lengths[i - 1] + Math.hypot(p.x - x, p.z - z);
    x = p.x;
    z = p.z;
  }
  const length = lengths[count];
  return {length, distanceAt(u) {
    const i = Math.min(count - 1, Math.floor(u * count));
    return lengths[i] + (u * count - i) * (lengths[i + 1] - lengths[i]);
  }, at(distance, out) {
    const s = clamp(distance, 0, length);
    let lo = 0, hi = count;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (lengths[mid] <= s) lo = mid;
      else hi = mid;
    }
    const step = lengths[hi] - lengths[lo];
    evaluate((lo + (step ? (s - lengths[lo]) / step : 0)) / count, out);
  }};
}

function radialCurve(cx, cz, r0, r1, a0, a1) {
  const da = angleDelta(a1 - a0), dr = r1 - r0;
  return distanceCurve((u, p) => {
    const a = a0 + da * smoother(u), r = r0 + dr * u;
    const d = da * 30 * u * u * (1 - u) * (1 - u);
    const dd = da * 60 * u * (1 - u) * (1 - 2 * u);
    const sn = Math.sin(a), cs = Math.cos(a);
    p.x = cx + r * sn;
    p.z = cz - r * cs;
    p.dx = dr * sn + r * cs * d;
    p.dz = -dr * cs + r * sn * d;
    p.ddx = 2 * dr * cs * d + r * (-sn * d * d + cs * dd);
    p.ddz = 2 * dr * sn * d + r * (cs * d * d + sn * dd);
  });
}

function cubicCurve(x0, z0, x1, z1, x2, z2, x3, z3) {
  return distanceCurve((u, p) => {
    const v = 1 - u;
    p.x = v*v*v*x0 + 3*v*v*u*x1 + 3*v*u*u*x2 + u*u*u*x3;
    p.z = v*v*v*z0 + 3*v*v*u*z1 + 3*v*u*u*z2 + u*u*u*z3;
    p.dx = 3*v*v*(x1-x0) + 6*v*u*(x2-x1) + 3*u*u*(x3-x2);
    p.dz = 3*v*v*(z1-z0) + 6*v*u*(z2-z1) + 3*u*u*(z3-z2);
    p.ddx = 6*v*(x2-2*x1+x0) + 6*u*(x3-2*x2+x1);
    p.ddz = 6*v*(z2-2*z1+z0) + 6*u*(z3-2*z2+z1);
  });
}

export function createFlightPath(movement, field, network = null) {
  const {direction, time, end, runway, exit, hold} = movement;
  if (!['arrival', 'departure'].includes(direction) || !Number.isFinite(time))
    throw new Error('Invalid flight direction or time');
  const [cx, cz] = end.threshold;
  const mapped = typeof network?.poseAt === 'function';
  const heading = mapped ? runwayAxis(runway, end) : end.heading_deg * rad;
  const dx = Math.sin(heading), dz = -Math.cos(heading);
  const otherEnd = runway.ends?.find(e => e.designator !== end.designator);
  const elevation = end.elevation_m ?? field?.terrainHeight?.(cx, cz) ?? field?.elevation_m ?? 0;
  const runwayLength = runway.length_m;
  const grade = Number.isFinite(otherEnd?.elevation_m) && runwayLength > 0
    ? (otherEnd.elevation_m - elevation) / runwayLength : 0;
  const ground = s => elevation + grade * clamp(s, 0, runwayLength);
  const speeds = flightSpeeds(movement.type);
  if (!speeds) throw new Error('Rotorcraft require a helipad path');
  const {approach: app, touchdown} = speeds;
  const {rotation: rotate, initialClimb, climb} = movement.takeoffSpeeds ?? speeds;
  const frame = flightAirframe(movement.visualType??movement.type);
  const pivot = (frame.mainGear-.5)*frame.length;
  const pitchLimit = (groundPitchDegrees[frame.type]??8)*rad;
  const bearing = Number.isFinite(movement.otherBearing) ? movement.otherBearing * rad
    : heading + (direction === 'arrival' ? Math.PI : 0);
  const scratch = {};
  const segments = [];
  let duration = 0;
  function add(seconds, fn) {
    if (seconds > 0) {
      segments.push({from: duration, to: duration + seconds, fn});
      duration += seconds;
    }
  }
  function line(s) {
    scratch.x = cx + dx*s; scratch.z = cz + dz*s;
    scratch.dx = dx; scratch.dz = dz; scratch.ddx = 0; scratch.ddz = 0;
  }
  function pose(out, y, pitch, speed, phase, gear, landing, strobe) {
    const p = scratch, norm2 = p.dx*p.dx + p.dz*p.dz;
    // Rotate around the main-wheel contact point. The path describes the
    // unpitched model origin, so compensate the origin for the rotation.
    const shift = pivot*(1-Math.cos(pitch));
    const heading = Math.atan2(p.dx, -p.dz);
    out.x = p.x - Math.sin(heading)*shift;
    out.y = y + pivot*Math.sin(pitch);
    out.z = p.z + Math.cos(heading)*shift;
    out.ground=ground((p.x-cx)*dx+(p.z-cz)*dz);
    out.grade=grade;
    out.heading = (Math.atan2(p.dx, -p.dz) + tau) % tau;
    const curvature = norm2 > 1e-12 ? (p.dx*p.ddz - p.dz*p.ddx) / Math.pow(norm2, 1.5) : 0;
    out.bank = phase === 'approach' || phase === 'turn'
      ? clamp(Math.atan(speed*speed*curvature/9.81), -25*rad, 25*rad) : 0;
    out.pitch = pitch;
    out.speed = speed;
    out.phase = phase;
    out.gear = gear;
    out.beacon = true;
    out.landing = landing;
    out.strobe = strobe;
    out.nav = true;
  }
  if (direction === 'arrival') {
    const node = field.nodes[exit.node];
    if (!node) throw new Error('Arrival requires an exit node');
    const exitS = (node[0]-cx)*dx + (node[1]-cz)*dz;
    if (exitS <= 0) throw new Error('Exit must be beyond the arrival threshold');
    const touchS = Math.min(300, exitS * .45);
    const flareS = touchS - 400;
    const finalStart = -10000;
    const arc = radialCurve(cx, cz, 35000, 10000, bearing, heading + Math.PI);
    add(arc.length/app, (t, out) => {
      arc.at(t*app, scratch);
      const s = (scratch.x-cx)*dx+(scratch.z-cz)*dz;
      const agl = (touchS+Math.hypot(scratch.x-cx, scratch.z-cz))*slope;
      pose(out, ground(s)+Math.max(0, agl), rad, app, 'approach', 0, true, true);
    });
    const finalHeight = (touchS-flareS)*slope;
    add((flareS-finalStart)/app, (t, out) => {
      const s = finalStart + t*app;
      line(s);
      const gear = smooth(clamp((10000+s)/1000,0,1));
      pose(out, ground(s)+(touchS-s)*slope, rad, app, 'final', gear, true, true);
    });
    const flarePitch = Math.min(5*rad,pitchLimit);
    const flareTime = 2*(touchS-flareS)/(app+touchdown);
    add(flareTime, (t, out) => {
      const speed = app + (touchdown-app)*t/flareTime;
      const s = flareS + app*t + .5*(touchdown-app)*t*t/flareTime;
      const u = clamp((s-flareS)/(touchS-flareS), 0, 1);
      const h = (2*u*u*u-3*u*u+1)*finalHeight
        + (u*u*u-2*u*u+u)*(-slope)*(touchS-flareS);
      line(s);
      pose(out, ground(s)+Math.max(0,h), rad+(flarePitch-rad)*smooth(u), speed, 'flare', 1, true, true);
    });
    const leadOff = mapped ? exitRoute(network, runway, end, exit) : null;
    if (mapped && !leadOff) throw new Error('Arrival exit has no mapped lead-off route');
    const approachDuration = duration;
    const approachGate = radius => time - approachDuration + arc.distanceAt(clamp((35000 - radius) / 25000, 0, 1)) / app;
    if (leadOff) {
      const geometry = mappedGeometry(network, leadOff.route, 0, leadOff.length, {heading});
      const limit = Math.min(touchdown, movement.exitSpeed ?? (exit.kind === 'rapid' ? 25 : 8));
      const options = {speedLimit: limit, endSpeed: Math.min(8, limit)};
      const envelope = taxiMotion(geometry, 0, leadOff.length, options);
      const exitSpeed = envelope.admissibleStart;
      const lead = taxiMotion(geometry, 0, leadOff.length, {...options, startSpeed: exitSpeed});
      const rollTime = 2 * (exitS - touchS) / (touchdown + exitSpeed);
      add(rollTime, (t, out) => {
        const speed = touchdown + (exitSpeed - touchdown) * t / rollTime;
        const s = touchS + t * (touchdown + speed) / 2;
        line(s);
        const u = smooth(clamp(1 - (exitS - s) / 20, 0, 1));
        scratch.x += u * (node[0] - cx - dx * exitS);
        scratch.z += u * (node[1] - cz - dz * exitS);
        pose(out, ground(s), flarePitch * (1 - smooth(clamp(t / Math.min(3, rollTime), 0, 1))),
          speed, 'rollout', 1, true, true);
      });
      add(lead.duration, (t, out) => {
        lead.sample(t, scratch);
        scratch.dx = Math.sin(scratch.heading); scratch.dz = -Math.cos(scratch.heading);
        scratch.ddx = 0; scratch.ddz = 0;
        const s = (scratch.x - cx) * dx + (scratch.z - cz) * dz;
        pose(out, ground(s), 0, scratch.speed, 'exit', 1, true, false);
      });
      const endTime = time + rollTime + lead.duration;
      return makeSampler(endTime - duration, endTime, segments,
        {runwayStart: time, runwayEnd: endTime, approachGate, exitNode: leadOff.node});
    }
    const endDX = node[0] - (cx+dx*exitS), endDZ = node[1] - (cz+dz*exitS);
    const lateral=endDX* -dz + endDZ*dx;
    // Ignore round-off on nominally collinear exit nodes. Diverge only near the exit.
    const offset = Math.abs(lateral)<.01 ? 0 : lateral;
    const tangent = Number.isFinite(movement.exitTangent) ? movement.exitTangent
      : heading + Math.atan2(offset,Math.max(60,Math.abs(offset)*1.5));
    const ex = Math.sin(tangent), ez = -Math.cos(tangent);
    // Keep the rollout on the centreline until the turnout begins.
    const turnS = Math.max(touchS, exitS-Math.max(100, Math.abs(lateral)*2.5));
    const turnLength = exitS-turnS;
    const control = Math.max(1, Math.min(60, turnLength*.35));
    const roll = cubicCurve(cx+dx*turnS, cz+dz*turnS,
      cx+dx*(turnS+control), cz+dz*(turnS+control),
      node[0]-ex*control, node[1]-ez*control, node[0], node[1]);
    const straight = turnS-touchS, rollLength = straight+roll.length;
    const exitSpeed = Number.isFinite(movement.exitSpeed) ? clamp(movement.exitSpeed, 1, touchdown) : 5;
    const rollTime = 2*rollLength/(touchdown+exitSpeed);
    add(rollTime, (t, out) => {
      const speed = touchdown+(exitSpeed-touchdown)*t/rollTime;
      const distance = touchdown*t+.5*(exitSpeed-touchdown)*t*t/rollTime;
      if (distance < straight) line(touchS+distance);
      else roll.at(distance-straight, scratch);
      const s = (scratch.x-cx)*dx+(scratch.z-cz)*dz;
      pose(out, ground(s), flarePitch*(1-smooth(clamp(t/3,0,1))),
        speed, distance > straight ? 'exit' : 'rollout', 1, true, distance < straight);
    });
    const endTime = time + rollTime;
    const startTime = endTime - duration;
    return makeSampler(startTime, endTime, segments, {runwayStart: time, runwayEnd: endTime, approachGate});
  }
  const node = field.nodes[hold.node];
  if (!node) throw new Error('Departure requires a hold node');
  const holdS = (node[0]-cx)*dx + (node[1]-cz)*dz;
  const entry = mapped ? lineupRoute(network, runway, end, hold) : null;
  if (mapped && !entry) throw new Error('Departure hold has no mapped line-up route');
  const rollS = entry?.s ?? clamp(holdS+40, 0, runwayLength*.2);
  const rx = entry?.x ?? cx+dx*rollS, rz = entry?.z ?? cz+dz*rollS;
  const rollOffsetX = rx - cx - dx*rollS, rollOffsetZ = rz - cz - dz*rollS;
  let lineupTime, rollStartSpeed = 4.5;
  if (entry) {
    const geometry = mappedGeometry(network, entry.route, 0, entry.length, null, {heading});
    const lineup = taxiMotion(geometry, 0, entry.length, {speedLimit: 5, endSpeed: 4.5});
    lineupTime = lineup.duration;
    rollStartSpeed = lineup.endSpeed;
    add(lineupTime, (t, out) => {
      lineup.sample(t, scratch);
      scratch.dx = Math.sin(scratch.heading); scratch.dz = -Math.cos(scratch.heading);
      scratch.ddx = 0; scratch.ddz = 0;
      const s = (scratch.x - cx) * dx + (scratch.z - cz) * dz;
      pose(out, ground(s), 0, scratch.speed, 'lineup', 1, true, false);
    });
  } else {
    const lineDistance = Math.hypot(rx-node[0], rz-node[1]);
    const handle = lineDistance*.3;
    const lx = lineDistance ? (rx-node[0])/lineDistance : dx;
    const lz = lineDistance ? (rz-node[1])/lineDistance : dz;
    const lineup = cubicCurve(node[0], node[1], node[0]+lx*handle, node[1]+lz*handle,
      rx-dx*handle, rz-dz*handle, rx, rz);
    const lineupAccelTime = Math.min(3, 2*lineup.length/4.5);
    lineupTime = lineup.length/4.5 + lineupAccelTime/2;
    add(lineupTime, (t, out) => {
      const u = Math.min(t, lineupAccelTime);
      const speed = lineupAccelTime ? 4.5*u/lineupAccelTime : 4.5;
      const distance = .5*speed*u + 4.5*Math.max(0,t-lineupAccelTime);
      lineup.at(distance, scratch);
      const s = (scratch.x-cx)*dx+(scratch.z-cz)*dz;
      pose(out, ground(s), 0, speed, 'lineup', 1, true, false);
    });
  }
  const a = 2, rollTime = (rotate-rollStartSpeed)/a;
  const rotationTime = 2, rollDistance = (rotate*rotate-rollStartSpeed*rollStartSpeed)/(2*a);
  const liftS = rollS+rollDistance+rotate*rotationTime;
  if (liftS > runwayLength - (end.displaced_m ?? 0)) throw new Error('Runway too short for estimated takeoff');
  add(rollTime, (t, out) => {
    const s = rollS + rollStartSpeed * t + .5 * a * t * t;
    line(s);
    const u = smooth(clamp(1 - (s - rollS) / 25, 0, 1));
    scratch.x += rollOffsetX * u; scratch.z += rollOffsetZ * u;
    pose(out, ground(s), 0, rollStartSpeed + a*t, 'takeoff-roll', 1, true, true);
  });
  add(rotationTime, (t, out) => {
    const s = rollS+rollDistance+rotate*t;
    line(s);
    pose(out, ground(s), pitchLimit*smooth(t/rotationTime), rotate, 'rotation', 1, true, true);
  });
  const straightEnd = Math.max(liftS+1500, 6000);
  const straightDistance = straightEnd-liftS;
  const climbSlope = Math.tan(7*rad);
  const climbHeight = d => climbSlope*(d-250*(1-Math.exp(-d/250)));
  const arc = radialCurve(cx, cz, straightEnd, 35000, heading, bearing);
  // Hold the initial climb speed until 900 m AGL, then accelerate.
  const accel = .6, d1 = (initialClimb*initialClimb-rotate*rotate)/(2*accel);
  let lo=0, hi=10000;
  for(let i=0;i<40;i++) {
    const mid=(lo+hi)/2;
    if(climbHeight(mid)<900) lo=mid; else hi=mid;
  }
  const d2=Math.max(d1,hi), d3=d2+(climb*climb-initialClimb*initialClimb)/(2*accel);
  const dEnd=straightDistance+arc.length;
  const climbTime=(initialClimb-rotate)/accel + (d2-d1)/initialClimb
    + (climb-initialClimb)/accel + Math.max(0,dEnd-d3)/climb;
  add(climbTime, (t, out) => {
    const t1=(initialClimb-rotate)/accel, t2=t1+(d2-d1)/initialClimb, t3=t2+(climb-initialClimb)/accel;
    let d, speed;
    if(t<t1) { speed=rotate+accel*t; d=rotate*t+.5*accel*t*t; }
    else if(t<t2) { speed=initialClimb; d=d1+speed*(t-t1); }
    else if(t<t3) {
      const u=t-t2; speed=initialClimb+accel*u; d=d2+initialClimb*u+.5*accel*u*u;
    } else { speed=climb; d=d3+climb*(t-t3); }
    if(d<straightDistance) line(liftS+d);
    else arc.at(d-straightDistance, scratch);
    const s=(scratch.x-cx)*dx+(scratch.z-cz)*dz;
    const agl=climbHeight(d);
    const gear=1-smooth(clamp((t-3)/3,0,1));
    const pitch=pitchLimit+(11*rad-pitchLimit)*smooth(clamp(t/5,0,1));
    pose(out, ground(s)+agl, pitch, speed, d<straightDistance?'climb':'turn', gear, agl<3048, true);
  });
  const startTime = time-lineupTime;
  return makeSampler(startTime, startTime+duration, segments,
    {runwayStart: startTime, runwayEnd: time + rollTime + rotationTime});
}

function makeSampler(start, end, segments, boundaries) {
  return {start, end, ...boundaries, sample(absoluteSeconds, out) {
    const t = clamp(absoluteSeconds-start, 0, end-start);
    for (let i = 0; i < segments.length; i++) {
      const segment = segments[i];
      if (t <= segment.to || i === segments.length-1) {
        segment.fn(clamp(t-segment.from, 0, segment.to-segment.from), out);
        return out;
      }
    }
    return out;
  }};
}
