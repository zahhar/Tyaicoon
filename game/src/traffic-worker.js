// Traffic worker (docs/MUNICIPAL.md, "Traffic worker protocol"). It runs the lane simulation of the whole network
// on its own: the main thread only says which simulation time it is showing ('target', every frame while the clock
// runs; `seek` after a jump). The worker keeps two steps ahead of that time and publishes packed snapshots of every
// car and scheduled trip at simulation ticks, transferred without a copy. It never looks at the camera.
import {packDisplayNetwork} from './traffic-network.js';
import {createTrafficState} from './traffic-sim.js';
import {CAR_FIELDS, TRANSIT_FIELDS} from './traffic-drivers.js';

const step = .5, chunkMs = 24, publishMs = 60;
let pendingCenter, currentCenter, refillTick;
let simulation, target = null, seek = false, scheduled = false, lastPublish = -Infinity, published = null, world = 0;
const names = new Map();  // string id -> number, never reused
let fresh = [], counter = 0;
const nameOf = id => {
  let n = names.get(id);
  if (n === undefined) { n = ++counter; names.set(id, n); fresh.push([n, id]); }
  return n;
};

function schedule() {
  if (scheduled) return;
  scheduled = true;
  setTimeout(run, 0);
}
// Snapshot buffers come back from the main thread once it has dropped the snapshot ('recycle') and are filled again,
// instead of a new pair of arrays at every tick (REPORT.md section 18). A buffer is taken if it is large enough;
// new ones get a fifth of slack so a growing network can keep reusing them.
const pool = [];
function take(n) {
  let best = -1;
  for (let i = 0; i < pool.length; i++) if (pool[i].length >= n && (best < 0 || pool[i].length < pool[best].length)) best = i;
  if (best >= 0) return pool.splice(best, 1)[0];
  return new Float64Array(Math.max(64, Math.ceil(n * 1.2 / 64) * 64));
}
function publish(drivers) {
  const packed = drivers.pack(nameOf, take);
  // Forget vehicles that are gone so the table does not grow all day (before the buffers are transferred away).
  const count = packed.carsLength / CAR_FIELDS + packed.transitLength / TRANSIT_FIELDS;
  if (names.size > 2 * count + 512) {
    const present = new Set();
    for (let k = 0; k < packed.carsLength; k += CAR_FIELDS) present.add(packed.cars[k]);
    for (let k = 0; k < packed.transitLength; k += TRANSIT_FIELDS) present.add(packed.transit[k]);
    for (const [id, n] of names) if (!present.has(n)) names.delete(id);
  }
  // A world rebuilt for new display bodies or a new timetable is a new generation as well.
  const generation = world * 1e6 + packed.generation;
  let street;
  if(simulation.net.limits.mobileLanes && currentCenter){
    const people=simulation.walkers(currentCenter,420,packed.time,true),heads={};
    for(const [id,head] of simulation.net.heads){
      if(head)heads[id]=simulation.headAspect(id,packed.time);
    }
    street={heads,people};
  }
  const refill = packed.time === refillTick;
  refillTick = undefined;
  self.postMessage({type: 'snapshot', refill, street, time: packed.time, generation, cars: packed.cars, transit: packed.transit,
    carsLength: packed.carsLength, transitLength: packed.transitLength, names: fresh}, [packed.cars.buffer, packed.transit.buffer]);
  fresh = [];
  published = packed.time + ':' + generation;
  lastPublish = performance.now();
}
// Snapshots bracket the target: one at the last tick not after it and the two ticks after that, so the main thread
// always interpolates to the shown time and the next pair is there before the shown time reaches it (one step ahead
// only, the shown time crossed every tick before its snapshot arrived and was extrapolated for a moment: cars at a
// lane end held there and then caught up). A seek publishes them at once.
function publishNew(drivers) {
  const key = drivers.tick + ':' + (world * 1e6 + drivers.generation);
  if (key !== published) publish(drivers);
}
function run() {
  scheduled = false;
  if (!simulation) return;
  // A fast drag can deliver many targets while the worker is preparing a
  // snapshot. Refill only at the newest camera centre, even when paused.
  if(pendingCenter){
    currentCenter=pendingCenter;
    const drivers=simulation.drivers, before=drivers.generation;
    simulation.setBubble?.(currentCenter);
    if(before!==drivers.generation)refillTick=drivers.tick;
    pendingCenter=null;
  }
  if(target===null)return;
  const drivers = simulation.drivers, below = Math.floor(target / step) * step;
  if (seek) {
    refillTick = undefined;
    seek = false;
    drivers.seekTo(below);  // may re-seed or restore a checkpoint (the only way back in time or far ahead)
    publishNew(drivers);
  }
  const deadline = performance.now() + chunkMs;
  const ahead = goal => goal <= drivers.tick || drivers.stepToward(goal, deadline);
  let reached = ahead(below);
  for (let k = 1; reached && k <= 2; k++) { publishNew(drivers); reached = ahead(below + k * step); }
  if (reached || performance.now() - lastPublish >= publishMs) publishNew(drivers);
  if (!reached) schedule();
}

self.onmessage = ({data}) => {
  if (data.type === 'init') {
    const raw = data.raw ?? JSON.parse(new TextDecoder().decode(data.bytes));
    if(!data.raw && raw.version!==1)throw Error('Unsupported traffic lane network.');
    simulation = createTrafficState(raw, data.profile, data.date, null, null,
      {limits: data.limits ?? {}, junctions: data.junctions ?? null, demand:data.demand, laneSequenceInputs: data.laneSequenceInputs});
    if(data.display){
      const geometry=packDisplayNetwork(simulation.net);
      self.postMessage({type:'geometry',geometry},[geometry.segments.buffer]);
    }
    return;
  }
  if (data.type === 'recycle') {
    for (const buffer of data.buffers) if (buffer.byteLength && pool.length < 8) pool.push(new Float64Array(buffer));
    return;
  }
  if (data.type === 'bubble') { pendingCenter=data.center; schedule(); return; }
  if (data.type === 'live') { simulation?.setLiveDelays(data.delays); return; }
  if (data.type === 'obstacles') { simulation.setDisplayBodies(data.groups); return; }
  if (data.type === 'service') {
    // A new timetable rebuilds the drivers: a new generation.
    simulation.attachService(data.service, data.models, data.setbacks ?? null, data.movement);
    world++; published = null; seek = true;
    schedule();
    return;
  }
  if (data.type === 'target') {
    if (data.seek || target === null) seek = true;
    target = data.seconds;
    schedule();
  }
};
