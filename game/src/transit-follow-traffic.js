// The transitFollow vehicle as the bubble's transit (carBubble + transitFollow, traffic/knot-corrections): a
// kinematic stand-in for createTransitMotion. The timetable vehicle can wait for a car on its planned path
// within a bounded delay. The bubble's cars read it through the interface the lane simulation's transit gives them:
// - rows: where a vehicle occupies a network lane it is a leader on that lane;
// - intent: the next `aheadSeconds` (8 s) of each moving vehicle's path, sampled every 4 m along its shape, is a
//   claimed path, closed to junction admission and to seeding (approachConflict reads it as a bus intent);
// - bodies and forecast: footprints now and at a later time, for the hard motion gate and the removal check.
import {terminalWindows} from './traffic-stands.js';
import {pointAlong} from './transit-service.js';
import {privateBody,collisionIndex,bodyOverlap} from './traffic-collisions.js';
import {laneSequenceState} from './transit-lane-path-v2.js';
import {transitFootprints} from './transit-footprints.js';
import {sampleLane} from './traffic-network.js';
import {laneOccupancy} from './traffic-transit-occupancy.js';

// The follow index is made here when `follow` (options for createTransitFollow) is given, so that inside the bubble a
// car stopped ahead on the vehicle's lane is its leader too, under a separate queue budget (buses do not sail through
// queues at red signals; their lateness stays bounded).
export function createFollowTransit(index, net, {aheadSeconds = 8, sampleMetres = 4, carsLead = true, carBudget = 240, laneSequences = null} = {}) {
  let states = new Map(), sampleTime = null, carsOf = () => [], field, fieldTime;
  const stands = laneSequences && index.follow
    ? terminalWindows(index.data, index.follow.layovers, laneSequences) : null;
  if(index.follow)index.follow.options.laneSequences=laneSequences;
  if (carsLead && index.follow) index.follow.options.carBudget = carBudget;
  if (carsLead && index.follow) index.follow.options.externalAhead = (e, t, from = e.metre, approach) => {
    if (fieldTime !== t) {
      field = collisionIndex();
      for (const c of carsOf()) {
        const pose = privateBody(c, c.m, t);
        pose.car = c;
        field.add(pose);
      }
      fieldTime = t;
    }
    const path = laneSequences?.pathFor(String(index.data.patterns[e.trip[4]].shape),e.shape);
    const at = approach ?? path?.xyAt ?? (m => pointAlong(e.shape,m,index.follow.options.side));
    const [x,z] = net.project(at(from));
    const radius = e.metre-from+e.length*.5+4;
    const search = {x,z,length:2*radius,width:2*radius};
    const near = field.nearby(search);
    if (!near.length) return null;
    // Test the front of the vehicle through its planned turn. A car on
    // another outgoing branch must not immobilise the approach.
    const spec=index.body(e.trip);
    for(let m=from;m<=e.metre+1.5;m+=1.5){
      const xy=at(Math.min(e.metre,m)), [u,v]=net.project(xy);
      const dx=Math.cos(xy[2]), dz=-Math.sin(xy[2]);
      const lane=path?.pathAt(Math.min(e.metre,m)).lane;
      // Use the rendered front section, including the powered axle's
      // heading on a bend. Keep the existing estimate on terminal drives.
      const nose=path && !approach && spec
        ? transitFootprints({trip:e.trip,xy,xyAt:at,meter:Math.min(e.metre,m)},spec,net.project)[0]
        : {x:u+dx*e.length*.25,z:v+dz*e.length*.25,dx,dz,length:e.length*.5+1,width:spec?.width??2.55};
      if(lane){
        nose.layer=lane.layer ?? (lane.bridge?1:lane.tunnel?-1:0);
        nose.deck=lane.deck;
      }
      for(const p of near){
        if(!bodyOverlap(nose,p,.45) || (p.x-u)*dx+(p.z-v)*dz<e.length*.12 || dx*p.dx+dz*p.dz<.75 && p.car.wait>=20)continue;
        p.car.holdsBus=t;
        return {ahead:Math.max(from,Math.min(m-1.5,e.metre))-e.metre+(e.length+p.length)/2+index.follow.options.gap,length:p.length,car:p.car};
      }
    }
    return null;
  };
  const project = net.project;
  // Off-camera services keep their clock, trip IDs and positions. Only
  // nearby cars need swept bodies, lane occupancy and forecasts.
  let area=null;
  // Where a vehicle is on a network lane it is drawn on that lane's centre, so buses and cars share the lanes.
  function stateFor(trip, time) {
    let st = index.state(trip, time); const spec = index.body(trip);
    if (!st?.xy || !spec) return null;
    if(area){
      const [x,z]=project(st.xy);
      if((x-area.x)**2+(z-area.z)**2>area.reach2){
        const override={xy:st.xy,speed:st.speed??0,elapsedDelay:0,holding:false,meter:st.meter};
        return {trip,st,spec,footprints:[],rows:[],progress:time,override};
      }
    }
    if (laneSequences) st = laneSequenceState(laneSequences,index.data,trip,st);
    const hit = laneSequences ? null : net.snap(st.xy, st.xy[2], 4);
    // The whole body moves with it: the lane centre's signed offset from the shape becomes the vehicle's offset, so
    // the rear and the articulation follow the lane too.
    if (hit) { const p = sampleLane(hit.lane, Math.max(0, Math.min(hit.lane.length, hit.m)));
      const c = pointAlong(st.shape, st.meter), [cx, cz] = project(c), dx = Math.cos(c[2]), dz = -Math.sin(c[2]);
      const offset = (p.x - cx) * -dz + (p.z - cz) * dx;
      st = {...st, offset, xy: pointAlong(st.shape, st.meter, offset), roadOffset: undefined}; }
    let footprints = transitFootprints(st, spec, project).map((b, part) => ({...b, id: trip[0], part, speed: st.speed ?? 0}));
    const override = {xy: st.xy, speed: st.speed ?? 0, elapsedDelay: 0, holding: false, meter: st.meter};
    if (laneSequences) {
      const occupied = laneOccupancy(net, footprints, {anchor: st.alignedLane, xy: st.xy, braking: st.braking, pose: st});
      footprints = occupied[0]?.footprints ?? footprints;
      return {trip, st, spec, footprints, rows: occupied.filter(row => row.lane), progress: time, override};
    }
    // A row per body part on the lane under that part (centre within 2 m, heading the same way): a stopped bus whose
    // rear still spans a junction mouth is a leader on the approach lane it covers, not only on its own lane.
    const rows = [], seenLanes = new Set();
    for (const part of footprints) {
      const ll = net.unproject(part.x, part.z), on = net.snap(ll, Math.atan2(-part.dz, part.dx), 2.2);
      if (!on || seenLanes.has(on.lane)) continue; seenLanes.add(on.lane);
      rows.push({busId: trip[0], id: trip[0], lane: on.lane, m: on.m, speed: st.speed ?? 0, length: part.length,
        width: part.width ?? 2.55, xy: st.xy, footprints, transit: true, pose: {...st, meter: st.meter}});
    }
    return {trip, st, spec, footprints, rows, progress: time, override};
  }
  function advance(t) {
    sampleTime = t;
    const next = new Map();
    for (const trip of index.active(t)) { const s = stateFor(trip, t); if (s) next.set(trip[0], s); }
    states = next;
  }
  // Bodies along the shape ahead of a moving vehicle, `aheadSeconds` at its present speed (at least 6 m).
  function pathAhead(state, horizonMetres = Infinity) {
    const {st, spec} = state, speed = st.speed ?? 0;
    if (speed < .3 || st.layover) return [];
    const reach = Math.min(horizonMetres, Math.max(6, speed * aheadSeconds)), bodies = [];
    const path = laneSequences?.pathFor(String(index.data.patterns[st.trip[4]].shape), st.shape);
    for (let d = sampleMetres; d <= reach + 1e-6; d += sampleMetres) {
      const meter = st.meter + d, xy = st.xyAt?.(meter) ?? pointAlong(st.shape, meter, st.offset ?? 0);
      const [x, z] = project(xy);
      const lane = path?.pathAt(meter).lane;
      bodies.push({x, z, dx: Math.cos(xy[2]), dz: -Math.sin(xy[2]), length: spec.length ?? 12, width: spec.width ?? 2.55,
        ...(lane && {layer: lane.layer ?? (lane.bridge ? 1 : lane.tunnel ? -1 : 0), deck: lane.deck}),
        id: st.trip[0], part: 0, aheadM: d});
    }
    return bodies;
  }
  return {
    stands,
    setArea(x,z,radius,jump){
      // Keep at least a full approach plus the longest vehicle ahead.
      area={x,z,reach2:(radius+220)**2};
      if(jump && sampleTime!=null)advance(sampleTime);
    },
    attachCars(get) { carsOf = get; fieldTime = null; },
    seed(time) { fieldTime = null; advance(time); },
    advance(t) { advance(t); },
    intent(time, horizonMetres) {
      const paths = [], heads = new Map();
      for (const [id, state] of states) {
        const front = state.footprints[0]; if (!front) continue;
        const ahead = pathAhead(state, horizonMetres);
        heads.set(id, {...front, crossingRoom: horizonMetres, maneuverRoom: horizonMetres, moving: state.st.speed ?? 0});
        paths.push(...ahead);
      }
      return {paths, heads};
    },
    rows: () => [...states.values()].flatMap(s => s.rows),
    bodies: () => [...states.values()].flatMap(s => s.footprints),
    forecast(time) {
      const bodies = [];
      for (const state of states.values()) {
        if (!state.footprints.length || state.st.layover || (state.st.speed ?? 0) < .1) continue;
        const dt=time-sampleTime, {st,spec}=state;
        const meter=st.meter+dt*st.speed;
        const xy=st.xyAt?.(meter) ?? pointAlong(st.shape,meter, st.offset??0);
        bodies.push(...transitFootprints({...st,xy,meter},spec,project).map(b=>({...b,id:state.trip[0]})));
      }
      return bodies;
    },
    pathAhead: (id, _progress, metres) => { const s = states.get(id); return s ? pathAhead(s, metres) : []; },
    snapshot: () => states,
    blockingCars: () => new Map(),
    restore(sample, state) { sampleTime = sample; states = state; },
    frame() {
      const poses = new Map();
      for (const [id, s] of states) poses.set(id, {...s.override});
      return {time: sampleTime, poses};
    },
  };
}
