// SPDX-License-Identifier: GPL-3.0-or-later
import {flightAirframe, flightSpeeds} from './flight-speeds.js';
import {angleDelta, clamp, flatLength, lineupRoute, radians, runwayAxis, taxiMotion} from './flight-taxi-motion.js';

const speeds = flightSpeeds('A320');
const frame = flightAirframe('A320');
const pivot = (frame.mainGear - .5) * frame.length;
const tau = 2 * Math.PI;
const slope = Math.tan(3 * radians);
const bankLimit = 19 * radians;
const runwayLead = 32;
const headingOf = a => (a % tau + tau) % tau;
const progress = x => clamp(x, 0, 1);
const vector = heading => [Math.sin(heading), -Math.cos(heading)];
const mix = (a, b, t) => a + (b - a) * t;
const ease = u => u ** 3 * (10 + u * (-15 + 6 * u));
const easeRate = u => 30 * u ** 2 * (1 - u) ** 2;
const easeIntegral = u => u ** 4 * (2.5 + u * (-3 + u));

// Distance, speed and acceleration agree across joins with constant speed.
function speedTransition(from, to, duration) {
  return {
    speed: time => mix(from, to, ease(time / duration)),
    distance(time) {
      const u = time / duration;
      return from * time + (to - from) * duration * easeIntegral(u);
    }
  };
}

function rayEdge(x, z, dx, dz, bounds) {
  if (!bounds) return Infinity;
  const [west, north, east, south] = bounds;
  const xDistance = Math.abs(dx) < 1e-8 ? Infinity : ((dx > 0 ? east : west) - x) / dx;
  const zDistance = Math.abs(dz) < 1e-8 ? Infinity : ((dz > 0 ? south : north) - z) / dz;
  return Math.max(0, Math.min(xDistance, zDistance));
}

// Construct both legs outward, then fly the arrival in reverse. Integrating a
// smooth heading change keeps the turn tangent to both straight segments.
function corridor(origin, heading, bearing, straightLength, bounds) {
  const turn = angleDelta(bearing - heading);
  const [dx, dz] = vector(heading), [bx, bz] = vector(bearing);
  const available = rayEdge(origin.x, origin.z, dx, dz, bounds);
  const straight = Math.min(straightLength, available * .5);
  const x = origin.x + dx * straight, z = origin.z + dz * straight;
  const count = 64;
  const points = [[0, 0]];
  const tangent = u => vector(heading + turn * ease(u));
  function integrate(point, from, to) {
    const a = tangent(from), m = tangent((from + to) / 2), b = tangent(to);
    const step = (to - from) / 6;
    return [
      point[0] + step * (a[0] + 4 * m[0] + b[0]),
      point[1] + step * (a[1] + 4 * m[1] + b[1])
    ];
  }
  for (let i = 0; i < count; i++) points.push(integrate(points[i], i / count, (i + 1) / count));
  let turnLength = Math.abs(turn) < 1e-8 ? 0 : Math.max(1000, Math.abs(turn) * 1700);
  if (bounds) {
    // Limit the curve before it reaches any side of the loaded map.
    for (const [px, pz] of points)
      turnLength = Math.min(turnLength, rayEdge(x, z, px, pz, bounds) * .96);
  }
  // A clipped city may contain the runway but too little space for a
  // turn. Cross its boundary along the runway heading in that case.
  if (turnLength < Math.abs(turn) * 400) {
    return {straight: available, turnEnd: available, turnLength: 0, turn: 0, beyond: 0,
      sample: distance => ({x: origin.x + dx * distance, z: origin.z + dz * distance, heading, curvature: 0})};
  }
  const [lastX, lastZ] = points.at(-1), turnEnd = straight + turnLength;
  const endX = x + lastX * turnLength, endZ = z + lastZ * turnLength;
  const beyond = bounds ? rayEdge(endX, endZ, bx, bz, bounds) : Math.max(700, 6500 - turnEnd);
  return {straight, turnEnd, turnLength, turn, beyond, sample(distance) {
    if (distance <= straight) return {x: origin.x + dx * distance, z: origin.z + dz * distance, heading, curvature: 0};
    if (distance >= turnEnd) {
      return {x: endX + bx * (distance - turnEnd), z: endZ + bz * (distance - turnEnd), heading: bearing, curvature: 0};
    }
    const u = (distance - straight) / turnLength;
    const i = Math.floor(u * count);
    const [px, pz] = integrate(points[i], i / count, u);
    return {
      x: x + px * turnLength,
      z: z + pz * turnLength,
      heading: heading + turn * ease(u),
      curvature: turn * easeRate(u) / turnLength
    };
  }};
}

function runwayCandidates(network, direction, bearing) {
  const outward = direction === 'arrival' ? Math.PI : 0;
  return (network.runways ?? []).flatMap(runway => runway.ends.map(end => {
    const heading = runwayAxis(runway, end);
    return {runway, end, heading, rank: Math.abs(angleDelta(bearing - heading - outward))};
  })).filter(({runway, end, heading}) => runway.width_m >= 30 &&
    runway.length_m - (end.displaced_m ?? 0) >= 1800 &&
    end.threshold?.length === 2 && end.threshold.every(Number.isFinite) && Number.isFinite(heading))
    .sort((a, b) => a.rank - b.rank || b.runway.length_m - a.runway.length_m);
}

// Capture the visible surface once. Streaming terrain can change LOD
// midway through a journey. Interpolation also removes slope changes at
// individual ground triangles while keeping the wheels near the pavement.
function groundProfile(from, to, sample) {
  const count = Math.ceil((to - from) / 8), step = (to - from) / count;
  const heights = Array.from({length: count + 3}, (_, i) => sample(from + (i - 1) * step));
  return distance => {
    const index = clamp((distance - from) / step, 0, count);
    const i = Math.min(count - 1, Math.floor(index)), u = index - i;
    const a = heights[i], b = heights[i + 1], c = heights[i + 2], d = heights[i + 3];
    return b + .5 * u * (c - a + u * (2 * a - 5 * b + 4 * c - d +
      u * (3 * (b - c) + d - a)));
  };
}

function runwayGeometry(network, {runway, end, heading}) {
  const [cx, cz] = end.threshold;
  const [dx, dz] = vector(heading);
  const other = runway.ends.find(row => row !== end);
  const elevation = ({threshold: [x, z], elevation_m}) =>
    Number.isFinite(elevation_m) ? elevation_m : network.terrainHeight?.(x, z) ?? network.elevation_m ?? 0;
  const start = elevation(end), length = runway.length_m - (end.displaced_m ?? 0);
  const grade = other ? (elevation(other) - start) / length : 0;
  // Ease the extrapolated grade away from the runway without a kink at
  // either threshold. The aircraft is still on the same plane on the runway.
  const taper = outside => 350 * (1 - Math.exp(-outside / 350));
  const station = s => s < 0 ? -taper(-s) : s > length ? length + taper(s - length) : s;
  const project = (x, z) => (x - cx) * dx + (z - cz) * dz;
  const line = s => ({x: cx + dx * s, z: cz + dz * s, heading, bank: 0});
  const referenceGround = s => start + grade * station(s);
  function surface(x, z) {
    const h = network.terrainHeight?.(x, z);
    return Number.isFinite(h) ? h : referenceGround(project(x, z));
  }
  const ground = network.terrainHeight ? groundProfile(-850, length + 850, s => {
    const {x, z} = line(s);
    return surface(x, z);
  }) : referenceGround;
  return {length, grade, ground, project, line, surface};
}

// Follow the runway profile through the low climb or final approach, then
// fade to its reference height so the aircraft does not follow the terrain.
function airGround(geometry, p, anchor, distance) {
  return mix(geometry.ground(geometry.project(p.x, p.z)), geometry.ground(anchor),
    ease(progress((distance - 100) / 550)));
}

// Capture obstacle heights along the whole airborne corridor. Each spline
// control point takes the largest requirement over its support, so the
// resulting smooth profile stays above the sampled obstacle envelope.
function terrainClearance(network, air, nominalHeight) {
  const length = air.turnEnd + air.beyond, firstCheck = 32;
  if (!network.terrainHeight || length <= firstCheck) return () => 0;
  const count = Math.ceil(length / 140), span = length / count;
  const controls = new Float64Array(count + 3);
  const ramp = distance => ease(progress(distance / 220));
  for (let i = 0; i < count; i++) {
    const start = Math.max(firstCheck, i * span), end = (i + 1) * span;
    if (start > end) continue;
    const steps = Math.max(1, Math.ceil((end - start) / 8));
    let required = 0;
    for (let j = 0; j <= steps; j++) {
      const distance = mix(start, end, j / steps);
      const p = air.sample(distance);
      const terrain = network.terrainHeight(p.x, p.z);
      if (!Number.isFinite(terrain)) continue;
      const margin = 12 * ease(progress((distance - 140) / 140));
      required = Math.max(required, (terrain + margin - nominalHeight(p, distance)) / ramp(distance));
    }
    for (let k = i; k <= i + 3; k++) controls[k] = Math.max(controls[k], required);
  }
  return distance => {
    const index = clamp(distance / span, 0, count);
    const i = Math.min(count - 1, Math.floor(index)), u = index - i, v = 1 - u;
    return ramp(distance) * (v ** 3 * controls[i] + (4 + u ** 2 * (3 * u - 6)) * controls[i + 1] +
      (4 + v ** 2 * (3 * v - 6)) * controls[i + 2] + u ** 3 * controls[i + 3]) / 6;
  };
}

// Smooth the sampled centerline with a cubic B-spline. Its tangent gives the
// heading, so both the position velocity and the yaw rate stay continuous.
function taxiGeometry(network, entry, geometry) {
  const s = entry.s + runwayLead;
  const end = geometry.line(s), join = geometry.line(entry.s);
  const flat = [...(entry.route.flat ?? entry.route.points).slice(0, -2), join.x, join.z, end.x, end.z];
  const route = {flat};
  const rawLength = flatLength(flat);
  // The graph uses the raw polyline length as its distance parameter, even
  // after rounding corners. Measure the scale on the straight runway lead.
  const a = network.poseAt(route, rawLength - 16, {}), b = network.poseAt(route, rawLength - 4, {});
  const length = rawLength * Math.hypot(b.x - a.x, b.z - a.z) / 12;
  const count = Math.max(4, Math.ceil(length / 3.8));
  const step = length / count;
  const points = Array.from({length: count + 1}, (_, i) =>
    i < count - 1 ? network.poseAt(route, i * rawLength / count, {}) : geometry.line(s + (i - count) * step));
  const [first, second] = points;
  points.unshift({x: 2 * first.x - second.x, z: 2 * first.z - second.z});
  points.push(geometry.line(s + step));
  return {s, length, sample(distance, out) {
    const index = clamp(distance / step, 0, count);
    const i = Math.min(count - 1, Math.floor(index)), u = index - i, v = 1 - u;
    const [a, b, c, d] = [points[i], points[i + 1], points[i + 2], points[i + 3]];
    const aWeight = v ** 3 / 6, bWeight = (4 + u ** 2 * (3 * u - 6)) / 6;
    const cWeight = (4 + v ** 2 * (3 * v - 6)) / 6, dWeight = u ** 3 / 6;
    const derivative = key => (b[key] - a[key]) * v ** 2 / 2 +
      (c[key] - b[key]) * (.5 + u * v) + (d[key] - c[key]) * u ** 2 / 2;
    out.x = aWeight * a.x + bWeight * b.x + cWeight * c.x + dWeight * d.x;
    out.z = aWeight * a.z + bWeight * b.z + cWeight * c.z + dWeight * d.z;
    out.heading = Math.atan2(derivative('x'), -derivative('z'));
    out.distance = distance;
    return out;
  }};
}

function lineup(network, candidate, geometry) {
  const {runway, end} = candidate;
  if (typeof network.poseAt === 'function') {
    const holds = (network.holds ?? []).filter(h => h.runway === runway.id && h.end === end.designator)
      .sort((a, b) => a.distance_m - b.distance_m);
    for (const hold of holds) {
      const entry = lineupRoute(network, runway, end, hold);
      if (!entry || entry.s + runwayLead > geometry.length - 1250) continue;
      const shape = taxiGeometry(network, entry, geometry);
      const motion = taxiMotion(shape.sample, 0, shape.length, {speedLimit: 6, endSpeed: 6});
      const duration = Math.max(3, motion.duration / 6.6);
      const ground = groundProfile(0, shape.length, distance => {
        const {x, z} = shape.sample(distance, {});
        return geometry.surface(x, z);
      });
      return {s: shape.s, endSpeed: motion.endSpeed, duration, scale: motion.duration / duration,
        sample(time) {
          const p = motion.sample(time * motion.duration / duration, {});
          const runwayY = geometry.ground(geometry.project(p.x, p.z));
          p.ground = mix(ground(p.distance), runwayY, ease(progress((p.distance - shape.length + 22) / 20)));
          return p;
        }};
    }
  }
  const s = 48, endSpeed = 4.5, duration = 2.4;
  const scale = 2 * s / (endSpeed * duration);
  const motion = speedTransition(0, endSpeed * scale, duration);
  return {s, endSpeed, duration, scale, sample(time) {
    const d = motion.distance(time);
    return {...geometry.line(d), ground: geometry.ground(d), speed: motion.speed(time) / scale};
  }};
}

function renderPose(p, ground, altitude, pitch, speed, phase, gear, out) {
  // Rotate around the main-wheel contact point, matching the normal flight path.
  const shift = pivot * (1 - Math.cos(pitch));
  const [dx, dz] = vector(p.heading);
  return Object.assign(out, {x: p.x - dx * shift, y: ground + altitude + pivot * Math.sin(pitch),
    z: p.z - dz * shift, heading: headingOf(p.heading), pitch, bank: p.bank ?? 0, speed, phase, gear,
    ground, beacon: true, nav: true, landing: phase !== 'outbound', strobe: phase !== 'lineup'});
}

// Keep the transit fast, while budgeting time for the straight and turning
// portions separately. The clock stays continuous through all three portions.
function airClock(air, speed) {
  const maxYawRate = 50 * radians;
  const angle = Math.abs(air.turn);
  const preferred = speed * (1 + .35 * ease(progress((angle - .45) / 1.3)));
  const turnSpeed = air.turnLength > 0
    ? Math.min(preferred, maxYawRate * air.turnLength / (1.875 * angle)) : speed;
  const turn = 2 * air.straight / (speed + turnSpeed);
  const straight = speedTransition(speed, turnSpeed, turn);
  const transit = turn + air.turnLength / turnSpeed;
  const transitTime = Math.min(2.4, air.beyond / turnSpeed);
  const beyond = transitTime > 0
    ? speedTransition(turnSpeed, 2 * air.beyond / transitTime - turnSpeed, transitTime) : null;
  return {duration: transit + transitTime, turn, transit, distance(time) {
    if (time < turn) return straight.distance(time);
    if (time < transit) return air.straight + (time - turn) * turnSpeed;
    return air.turnEnd + (beyond?.distance(time - transit) ?? 0);
  }};
}

function turnBank(curvature, speed) {
  return bankLimit * Math.tanh(speed ** 2 * curvature / (9.81 * bankLimit));
}

function departure(network, candidate, geometry, bearing, bounds) {
  const taxi = lineup(network, candidate, geometry);
  const rotate = speeds.rotation;
  const rotationTime = 3.8, takeoffScale = 10;
  const acceleration = Math.max(2.35, (rotate ** 2 - taxi.endSpeed ** 2) /
    (2 * (geometry.length - taxi.s - rotationTime * rotate - 50)));
  const rollTime = (rotate - taxi.endSpeed) / acceleration;
  const rolling = speedTransition(taxi.endSpeed, rotate, rollTime);
  const liftS = taxi.s + rolling.distance(rollTime) + rotationTime * rotate;
  const air = corridor(geometry.line(liftS), candidate.heading, bearing, 675, bounds);
  const climbAltitude = d => 650 * (1 - Math.exp(-d / 5800)) * (1 - Math.exp(-((d / 250) ** 2)));
  const clearance = terrainClearance(network, air, (p, d) => airGround(geometry, p, liftS, d) + climbAltitude(d));
  const airTime = airClock(air, rotate * takeoffScale);
  const roll = taxi.duration, rollDuration = 2 * rollTime / (taxi.scale + takeoffScale);
  const rollClock = speedTransition(taxi.scale, takeoffScale, rollDuration);
  const rotation = roll + rollDuration;
  const lift = rotation + rotationTime / takeoffScale;
  const duration = lift + airTime.duration, turn = lift + airTime.turn, outbound = lift + airTime.transit;
  return {duration, timeline: {lineup: 0, 'takeoff-roll': roll, rotation, climb: lift, turn, outbound},
    sample(time, out) {
      if (time < roll) {
        const p = taxi.sample(time);
        return renderPose(p, p.ground, 0, 0, p.speed, 'lineup', 1, out);
      }
      if (time < rotation) {
        const t = rollClock.distance(time - roll);
        const s = taxi.s + rolling.distance(t);
        return renderPose(geometry.line(s), geometry.ground(s), 0, 0, rolling.speed(t), 'takeoff-roll', 1, out);
      }
      if (time < lift) {
        const t = (time - rotation) * takeoffScale;
        const s = liftS - (rotationTime - t) * rotate;
        return renderPose(geometry.line(s), geometry.ground(s), 0, 7 * radians * ease(t / rotationTime),
          rotate, 'rotation', 1, out);
      }
      const d = airTime.distance(time - lift);
      const p = air.sample(d);
      const altitude = climbAltitude(d) + clearance(d);
      const pitch = radians * (7 + 4 * ease(progress(d / 440)) - 8 * ease(progress((d - 700) / 4200)));
      const speed = mix(rotate, speeds.climb, ease(progress(d / 4100)));
      p.bank = turnBank(p.curvature, speed);
      const phase = d <= air.straight ? 'climb' : d < air.turnEnd ? 'turn' : 'outbound';
      return renderPose(p, airGround(geometry, p, liftS, d), altitude, pitch,
        speed, phase, 1 - ease(progress((d - 150) / 400)), out);
    }};
}

function arrival(network, candidate, geometry, bearing, bounds) {
  const flareDistance = 330;
  const threshold = geometry.line(0), outward = candidate.heading + Math.PI;
  const [dx, dz] = vector(outward);
  const beforeThreshold = rayEdge(threshold.x, threshold.z, dx, dz, bounds);
  // When the scene starts at the threshold, move the flare down the
  // runway far enough to retain an in-bounds, straight final approach.
  const touchS = Math.max(Math.min(290, geometry.length * .2), flareDistance + 360 - beforeThreshold);
  const flareS = touchS - flareDistance;
  const rolloutDistance = Math.min(1060, (geometry.length - touchS) * .82);
  const air = corridor(geometry.line(flareS), outward, bearing, 880, bounds);
  const glideAltitude = d => slope * (flareDistance + Math.min(d, air.straight) +
    6500 * (1 - Math.exp(-Math.max(0, d - air.straight) / 6500)));
  const clearance = terrainClearance(network, air, (p, d) => airGround(geometry, p, flareS, d) + glideAltitude(d));
  const rolloutTime = 3.3, exitSpeed = 7;
  const scale = 2 * rolloutDistance / ((speeds.touchdown + exitSpeed) * rolloutTime);
  const rollout = speedTransition(speeds.touchdown, exitSpeed, rolloutTime * scale);
  const flareSeconds = 2 * flareDistance / (speeds.approach + speeds.touchdown);
  const flareMotion = speedTransition(speeds.approach, speeds.touchdown, flareSeconds);
  const airTime = airClock(air, scale * speeds.approach);
  const flare = airTime.duration, touchdown = flare + flareSeconds / scale;
  const duration = touchdown + rolloutTime;
  const turn = flare - airTime.transit, final = flare - airTime.turn;
  return {duration, timeline: {inbound: 0, approach: turn, final, flare, rollout: touchdown},
    sample(time, out) {
      if (time < flare) {
        const d = airTime.distance(flare - time);
        const p = air.sample(d);
        p.heading += Math.PI;
        p.bank = -turnBank(p.curvature, speeds.approach);
        const phase = d <= air.straight ? 'final' : d < air.turnEnd ? 'approach' : 'inbound';
        const altitude = glideAltitude(d) + clearance(d);
        return renderPose(p, airGround(geometry, p, flareS, d), altitude, radians,
          speeds.approach, phase, 1 - ease(progress((d - 1200) / 1200)), out);
      }
      if (time < touchdown) {
        const t = (time - flare) * scale;
        const distance = flareMotion.distance(t);
        const u = distance / flareDistance;
        const s = flareS + distance;
        const altitude = flareDistance * slope * (1 - u) ** 3 * (1 + 2 * u + 3 * u ** 2);
        return renderPose(geometry.line(s), geometry.ground(s), altitude, radians * (1 + 4 * ease(u)),
          flareMotion.speed(t), 'flare', 1, out);
      }
      const t = (time - touchdown) * scale;
      const s = touchS + rollout.distance(t);
      const pitch = 5 * radians * (1 - ease(progress((time - touchdown) / 1.15)));
      return renderPose(geometry.line(s), geometry.ground(s), 0, pitch,
        rollout.speed(t), 'rollout', 1, out);
    }};
}

// Times are cinematic seconds, while the returned pose follows the normal
// aircraft renderer convention (world metres, radians, fractional gear).
export function journeyPath(network, direction, bearing, options = {}) {
  if (!['departure', 'arrival'].includes(direction) || !Number.isFinite(bearing))
    throw new Error('Invalid journey direction or bearing');
  const bounds = options.bounds;
  const course = bearing * radians;
  const candidate = runwayCandidates(network, direction, course)[0];
  if (!candidate) throw new Error('Journey requires a usable runway');
  const geometry = runwayGeometry(network, candidate);
  const path = direction === 'departure'
    ? departure(network, candidate, geometry, course, bounds) : arrival(network, candidate, geometry, course, bounds);
  return {runway: candidate.end.designator, duration: path.duration, timeline: path.timeline,
    sample(elapsed, out = {}) {
      out.grade = geometry.grade;
      return path.sample(clamp(elapsed, 0, path.duration), out);
    }};
}
