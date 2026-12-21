// SPDX-License-Identifier: GPL-3.0-or-later
export const radians = Math.PI / 180;
export const angleDelta = a => Math.atan2(Math.sin(a), Math.cos(a));
export const smooth = t => t * t * (3 - 2 * t);
export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const yawLimit = 12 * radians;
const taxiAcceleration = 1;
const brake = 1.8;
const sampleSpacing = .25;

export function flatLength(flat) {
  let total = 0;
  for (let i = 2; i < flat.length; i += 2)
    total += Math.hypot(flat[i] - flat[i - 2], flat[i + 1] - flat[i - 1]);
  return total;
}

function preceding(values, value) {
  let lo = 0, hi = values.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (values[mid] <= value) lo = mid;
    else hi = mid;
  }
  return lo;
}

// The geometry returns world positions and yaw in radians at a distance in
// metres. Build a braking envelope from the yaw and lateral acceleration
// limits. All arrays and callbacks are shared by samples of this motion.
export function taxiMotion(geometry, from, to, {startSpeed = 0, endSpeed, speedLimit = 12} = {}) {
  const count = Math.max(2, Math.ceil((to - from) / sampleSpacing));
  const step = (to - from) / count;
  const speeds = new Float64Array(count + 1);
  const pose = {};
  geometry(from, pose);
  let heading = pose.heading;
  for (let i = 1; i <= count; i++) {
    geometry(from + i * step, pose);
    const midHeading = pose.heading;
    geometry(from + (i - .5) * step, pose);
    const curvature = Math.max(Math.abs(angleDelta(pose.heading - heading)),
      Math.abs(angleDelta(midHeading - pose.heading))) / (step * .5);
    const limit = Math.min(speedLimit, yawLimit / curvature, Math.sqrt(1.3 / curvature));
    speeds[i - 1] = Math.min(speeds[i - 1] || speedLimit, limit);
    speeds[i] = limit;
    heading = midHeading;
  }
  if (endSpeed !== undefined) speeds[count] = Math.min(speeds[count], endSpeed);
  for (let i = count - 1; i >= 0; i--)
    speeds[i] = Math.min(speeds[i], Math.sqrt(speeds[i + 1] ** 2 + 2 * brake * step));
  const admissibleStart = speeds[0];
  speeds[0] = startSpeed;
  for (let i = 1; i <= count; i++) {
    const prev = speeds[i - 1];
    // Emergency braking is available to an aircraft entering the taxi route
    // with residual lead-off speed. Position stays continuous at the joint.
    speeds[i] = Math.max(Math.sqrt(Math.max(0, prev ** 2 - 2 * brake * step)),
      Math.min(speeds[i], Math.sqrt(prev ** 2 + 2 * taxiAcceleration * step)));
  }
  // Constant-acceleration runs can span a long straight. Keep a single
  // interval for each run instead of retaining the dense build-time grid.
  const distances = [from], times = [0], knots = [speeds[0]];
  for (let i = 1; i <= count; i++) {
    const dv2 = speeds[i] ** 2 - speeds[i - 1] ** 2;
    const next = i < count ? speeds[i + 1] ** 2 - speeds[i] ** 2 : Infinity;
    if (Math.abs(dv2 - next) < 1e-8) continue;
    const d = from + i * step;
    times.push(times.at(-1) + 2 * (d - distances.at(-1)) / (speeds[i] + knots.at(-1)));
    distances.push(d);
    knots.push(speeds[i]);
  }
  return {duration: times.at(-1), admissibleStart, endSpeed: knots.at(-1),
    sample(seconds, out) {
      const t = clamp(seconds, 0, times.at(-1)), i = preceding(times, t);
      out.speed = knots[i] + (knots[i + 1] - knots[i]) * (t - times[i]) / (times[i + 1] - times[i]);
      return geometry(distances[i] + (t - times[i]) * (knots[i] + out.speed) * .5, out);
    }};
}

// Adjust a pose only at the two interfaces. In particular, a stand stop is
// the nose-wheel position and the parked model origin sits further back.
export function mappedGeometry(network, route, from, to, first = null, last = null) {
  const length = to - from;
  const p = {};
  network.poseAt(route, from, p);
  const startX = first?.x === undefined ? 0 : first.x - p.x;
  const startZ = first?.z === undefined ? 0 : first.z - p.z;
  const startHeading = first?.heading === undefined ? 0 : angleDelta(first.heading - p.heading * radians);
  network.poseAt(route, to, p);
  const endX = last?.x === undefined ? 0 : last.x - p.x;
  const endZ = last?.z === undefined ? 0 : last.z - p.z;
  const endHeading = last?.heading === undefined ? 0 : angleDelta(last.heading - p.heading * radians);
  const startSpan = Math.min(length / 2, Math.max(12, Math.abs(startHeading) * 20));
  const endSpan = Math.min(length / 2, Math.max(8, Math.abs(endHeading) * 20));
  return (d, out) => {
    network.poseAt(route, d, out);
    const u = smooth(clamp(1 - (d - from) / startSpan, 0, 1));
    const v = smooth(clamp(1 - (to - d) / endSpan, 0, 1));
    out.x += u * startX + v * endX;
    out.z += u * startZ + v * endZ;
    out.heading = out.heading * radians + u * startHeading + v * endHeading;
    return out;
  };
}

export function routeLength(route) {
  return flatLength(route.flat ?? route.points);
}

export function runwayAxis(runway, end) {
  const other = runway.ends?.find(e => e.designator !== end.designator);
  const start = end.end ?? end.threshold;
  const finish = other && (other.end ?? other.threshold);
  const length = finish && Math.hypot(finish[0] - start[0], finish[1] - start[1]);
  return length > 0 ? Math.atan2(finish[0] - start[0], start[1] - finish[1]) : end.heading_deg * radians;
}

function runwayNodes(network, runway) {
  const nodes = new Set();
  for (const edge of network.edges) {
    if (edge[2] !== 'runway' || edge[3] !== runway.ref) continue;
    nodes.add(edge[0]);
    nodes.add(edge[1]);
  }
  return nodes;
}

const lineupCache = new WeakMap();

// Select the lead-on that meets the runway facing the takeoff direction.
// The nearest point alone can be the unfilleted taxiway intersection.
export function lineupRoute(network, runway, end, hold) {
  let cache = lineupCache.get(network);
  if (!cache) { cache = new Map(); lineupCache.set(network, cache); }
  const key = runway.id + ':' + end.designator + ':' + hold.node;
  if (cache.has(key)) return cache.get(key);
  const heading = runwayAxis(runway, end), [cx, cz] = end.threshold;
  const hx = Math.sin(heading), hz = -Math.cos(heading);
  const pose = {};
  let best = null, score = Infinity;
  for (const node of runwayNodes(network, runway)) {
    const [x, z] = network.nodes[node];
    const s = (x - cx) * hx + (z - cz) * hz;
    const r = network.route({hold}, {node});
    if (!r || r.crossesRunway || r.backtrack || r.length <= .1) continue;
    network.poseAt(r, Infinity, pose);
    const mismatch = Math.abs(angleDelta(pose.heading * radians - heading)) / radians;
    const length = routeLength(r);
    const rank = length + mismatch * 2 + Math.max(0, s - (hold.distance_m ?? 0)) * .4;
    if (rank < score) { best = {route: r, length, s, x, z}; score = rank; }
  }
  cache.set(key, best);
  return best;
}

const exitCache = new WeakMap();

export function exitRoute(network, runway, end, exit) {
  let cache = exitCache.get(network);
  if (!cache) { cache = new Map(); exitCache.set(network, cache); }
  const key = runway.id + ':' + end.designator + ':' + (exit.id ?? exit.node);
  if (cache.has(key)) return cache.get(key);
  const heading = runwayAxis(runway, end);
  const pose = {}, centerline = runwayNodes(network, runway);
  let best = null, score = Infinity;
  for (let i = 0; i < network.edges.length; i++) {
    const [a, b, kind, ref] = network.edges[i];
    if (kind === 'runway' || (a !== exit.node && b !== exit.node)) continue;
    const node = a === exit.node ? b : a;
    if (centerline.has(node)) continue;
    const route = network.route({exit}, {node});
    if (route?.edges[0] !== i || route.edges.length !== 1) continue;
    network.poseAt(route, 0, pose);
    const angle = Math.abs(angleDelta(pose.heading * radians - heading)) / radians;
    const rank = Math.abs(angle - (exit.angle_deg ?? 0)) + (exit.ref && ref !== exit.ref && !ref.endsWith('/' + exit.ref) ? 30 : 0);
    if (rank < score) { best = {route, node, length: routeLength(route)}; score = rank; }
  }
  cache.set(key, best);
  return best;
}
