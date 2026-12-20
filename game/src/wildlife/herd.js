// The behaviour of a herd in a fenced area, without any drawing: each animal stands, grazes, walks to a spot nearby or bounds
// there in leaps (a startled deer's gait), and one animal that bounds often sets off the others. The area is a ring of metre
// points; `valid(x, z)` says whether a spot may be stood on (inside the ring, clear of buildings). Random numbers come from a seeded
// generator, so a herd that starts the same way behaves the same way.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function pointInRing(ring, x, z) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

export const WALK = {speed: 0.95, stride: 0.85};
export const BOUND = {speed: 5.2, period: 0.82, height: 0.95};

const STAND_S = [2, 6], GRAZE_S = [5, 13];

export function createHerd({ring, count, stags = 0, seed = 1, valid, elevation = () => 0}) {
  const rng = mulberry32(seed);
  const range = ([a, b]) => a + (b - a) * rng();
  const xs = ring.map(p => p[0]), zs = ring.map(p => p[1]);
  const box = [Math.min(...xs), Math.max(...xs), Math.min(...zs), Math.max(...zs)];
  const free = (x, z) => pointInRing(ring, x, z) && valid(x, z);
  const animals = [];

  function spot(near = null, radius = 0) {
    for (let tries = 0; tries < 600; tries++) {
      const x = near ? near[0] + (rng() * 2 - 1) * radius : box[0] + (box[1] - box[0]) * rng();
      const z = near ? near[1] + (rng() * 2 - 1) * radius : box[2] + (box[3] - box[2]) * rng();
      if (free(x, z)) return [x, z];
    }
    return null;
  }
  function pathClear(x0, z0, x1, z1) {
    const length = Math.hypot(x1 - x0, z1 - z0), steps = Math.max(1, Math.ceil(length / 1.5));
    for (let i = 1; i <= steps; i++) if (!free(x0 + (x1 - x0) * i / steps, z0 + (z1 - z0) * i / steps)) return false;
    return true;
  }

  const first = spot();
  if (first) {
    for (let i = 0; i < count; i++) {
      const at = spot(first, 14) ?? spot() ?? first;
      animals.push({
        x: at[0], z: at[1], y: elevation(at[0], at[1]), yaw: rng() * Math.PI * 2, pitch: 0,
        stag: i < stags, scale: 0.94 + rng() * 0.12, state: 'stand', timer: 0, duration: range(STAND_S), delay: 0,
        tx: at[0], tz: at[1], leg: rng(), hop: 0, lift: 0, head: 0, headGoal: 0, gait: 'idle',
      });
    }
  }

  function aim(a, minDistance, maxDistance) {
    for (let tries = 0; tries < 10; tries++) {
      const angle = rng() * Math.PI * 2, distance = minDistance + (maxDistance - minDistance) * rng();
      const x = a.x + Math.cos(angle) * distance, z = a.z + Math.sin(angle) * distance;
      if (free(x, z) && pathClear(a.x, a.z, x, z)) return [x, z];
    }
    return null;
  }
  function rest(a) {
    a.state = rng() < 0.62 ? 'graze' : 'stand';
    a.timer = 0;
    a.duration = range(a.state === 'graze' ? GRAZE_S : STAND_S);
    a.gait = 'idle';
    a.headGoal = a.state === 'graze' ? 1 : 0;
    a.lift = 0;
  }
  function go(a, kind, target) {
    a.state = kind;
    a.tx = target[0]; a.tz = target[1];
    a.gait = kind === 'bound' ? 'bound' : 'walk';
    a.headGoal = 0;
    a.hop = 0;
  }
  function decide(a) {
    const r = rng();
    if (r < 0.34) return rest(a);
    const bound = r > 0.86;
    const target = aim(a, bound ? 14 : 6, bound ? 34 : 22);
    if (!target) return rest(a);
    go(a, bound ? 'bound' : 'walk', target);
    if (bound) {
      for (const other of animals) {
        if (other === a || !['stand', 'graze'].includes(other.state) || Math.hypot(other.x - a.x, other.z - a.z) > 22 || rng() > 0.6) continue;
        const follow = aim(other, 10, 28);
        if (follow) { go(other, 'bound', follow); other.delay = rng() * 0.9; other.gait = 'idle'; }
      }
    }
  }

  function update(dt) {
    for (const a of animals) {
      a.timer += dt;
      a.head += (a.headGoal - a.head) * Math.min(1, dt * 3);
      if (a.delay > 0) { a.delay -= dt; continue; }
      if (a.state === 'stand' || a.state === 'graze') {
        if (a.timer >= a.duration) decide(a);
      } else {
        if (a.gait === 'idle') a.gait = a.state === 'bound' ? 'bound' : 'walk';
        const dx = a.tx - a.x, dz = a.tz - a.z, distance = Math.hypot(dx, dz);
        const speed = a.state === 'bound' ? BOUND.speed : WALK.speed;
        const step = Math.min(distance, speed * dt);
        const want = Math.atan2(dx, dz);
        let turn = want - a.yaw;
        turn = Math.atan2(Math.sin(turn), Math.cos(turn));
        a.yaw += turn * Math.min(1, dt * (a.state === 'bound' ? 8 : 4));
        if (distance < 0.6 || !free(a.x + dx / distance * step, a.z + dz / distance * step)) { rest(a); continue; }
        a.x += dx / distance * step;
        a.z += dz / distance * step;
        if (a.state === 'bound') {
          a.hop = (a.hop + dt / BOUND.period) % 1;
          a.lift = BOUND.height * a.scale * Math.sin(Math.PI * a.hop);
          a.leg = a.hop;
        } else {
          a.leg = (a.leg + step / WALK.stride) % 1;
          a.lift = 0;
        }
      }
      a.y = elevation(a.x, a.z);
      const ahead = elevation(a.x + Math.sin(a.yaw) * 0.7, a.z + Math.cos(a.yaw) * 0.7), behind = elevation(a.x - Math.sin(a.yaw) * 0.7, a.z - Math.cos(a.yaw) * 0.7);
      a.pitch = Math.atan2(behind - ahead, 1.4) * -1;
    }
  }
  return {animals, update, free, box};
}
