// SPDX-License-Identifier: GPL-3.0-or-later
import {fileURLToPath} from 'node:url';
// Conflicting movements at junctions in the lane simulation.
// Over a window, every car that changes to a movement lane is an entry at the
// lane's end node. Reports:
//  - keep the lane transition count. Also sample the front of the car crossing the modelled approach edge.
//    A slow car can enter on green and finish its connector on red. Count crossings even if it stays on that
//    lane through the end of the window. Where no edge crossing was seen, keep the lane-transition check.
//  - conflicting pairs: two entries at one node within 1.5 s whose paths cross (entry point to 12 m into the exit
//    lane), from different approaches, classified by the signal relation of the two lanes at that time: both
//    green in one shared stage (permitted left against oncoming), both green but in different stages, one of them
//    an internal link, or no signal (priority rules).
// GAME_SRC=<another game/src> compares a tree. usage: node game/scripts/check-junction-conflicts.mjs <scene dir> <from> <to>
import {readFileSync} from 'node:fs';
const src = process.env.GAME_SRC ?? fileURLToPath(new URL('../src', import.meta.url));
const [dir, fromArg, toArg] = process.argv.slice(2);
const {createTrafficState} = await import(src + '/traffic-sim.js');
const {CAR_FIELDS} = await import(src + '/traffic-drivers.js');
const {sampleLane, stopInset} = await import(src + '/traffic-network.js');
const scene = JSON.parse(readFileSync(dir + '/scene.json', 'utf8'));
const sim = createTrafficState(JSON.parse(readFileSync(dir + '/' + scene.trafficNetwork.file, 'utf8')), scene.roadTraffic, scene.clock.date);
const setbacks = scene.transitSetbacks ? {lanes: JSON.parse(readFileSync(dir + '/' + scene.transitSetbacks.file, 'utf8')).lanes} : null;
if (scene.liveTransit) sim.attachService(JSON.parse(readFileSync(dir + '/' + scene.liveTransit.file, 'utf8')), scene.liveTransit.models, setbacks);
const net = sim.net, lanes = [...net.lanes.values()], d = sim.drivers, from = +fromArg, to = +toArg;
const names = new Map(), nm = id => { let n = names.get(id); if (n === undefined) names.set(id, n = names.size + 1); return n; };
const last = new Map(), entries = [], red = {approach: 0, internal: 0, other: 0}, redSamples = [];
const lanesOnRed = {...red}, fronts = new Map(), crossings = new Map(), clearanceSamples = [];
const isRed = (lane,t) => net.lamp(lane,t-.5)==='red' && net.lamp(lane,t)==='red';
d.seekTo(from);
for (let t = from + .5; t <= to; t += .5) {
  d.stepToward(t, Infinity);
  const p = d.pack(nm);
  for (let k = 0; k < p.carsLength; k += CAR_FIELDS) {
    const n = p.cars[k], lane = lanes[p.cars[k + 7]], speed = p.cars[k + 5], old = last.get(n);
    last.set(n, lane);
    const previous = fronts.get(n);
    const crossed = crossings.get(n);
    if (lane !== old) crossings.delete(n);
    if (lane.signal && lane.approach) {
      // stopInset includes a 0.6 m standstill gap before the near edge.
      const distance = lane.length - p.cars[k+8] - stopInset(lane,p.cars[k+9]) + .6;
      if (lane===old && previous>0 && distance<=0) {
        const onRed=isRed(lane,t);
        crossings.set(n,{time:t,onRed});
        if(onRed){
          red.approach++;
          if(redSamples.length<8)redSamples.push({t,from:lane.id,kind:'approach',speed:+speed.toFixed(1),edge:true});
        }
      }
      fronts.set(n,distance);
    } else fronts.delete(n);
    if (!old || old === lane || !old.next.some(move => move.lane === lane)) continue;
    const move = old.next.find(m => m.lane === lane);
    const entry = {t, n, from: old, to: lane, turn: move.turn, node: old.to, speed};
    entries.push(entry);
    if (old.signal && isRed(old,t)) {
      const kind = old.approach ? 'approach' : old.signalRoots ? 'internal' : 'other';
      lanesOnRed[kind]++;
      if (kind==='approach' && crossed) {
        if (!crossed.onRed && clearanceSamples.length<8)
          clearanceSamples.push({from:old.id, to:lane.id, edge:crossed.time, lamp:net.lamp(old,crossed.time), exit:t});
        continue;
      }
      red[kind]++;
      if (redSamples.length < 8) redSamples.push({t, from: old.id, to: lane.id, kind, speed: +speed.toFixed(1)});
    }
  }
}
const seg = e => { const a = sampleLane(e.from, e.from.length), b = sampleLane(e.to, Math.min(12, e.to.length)); return [[a.x, a.z], [b.x, b.z]]; };
const cross = ([p, q], [r, s]) => { const o = (a, b, c) => Math.sign((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]));
  return o(p, q, r) * o(p, q, s) < 0 && o(r, s, p) * o(r, s, q) < 0; };
const byNode = new Map();
for (const e of entries) { if (!byNode.has(e.node)) byNode.set(e.node, []); byNode.get(e.node).push(e); }
const pairs = {}, examples = {};
for (const list of byNode.values()) for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length && list[j].t - list[i].t <= 1.5; j++) {
  const a = list[i], b = list[j];
  if (a.from === b.from || a.from.way === b.from.way && a.from.direction === b.from.direction) continue;
  if (a.to === b.to || !cross(seg(a), seg(b))) continue;
  let kind;
  if (!a.from.signal || !b.from.signal) kind = 'no signal (priority rules)';
  else if (!a.from.approach || !b.from.approach) kind = 'internal link involved';
  else {
    const la = net.lamp(a.from, a.t), lb = net.lamp(b.from, b.t);
    const shared = a.from.signal === b.from.signal && (a.from.signal.groups ?? []).some(g => g.includes(a.from.approach) && g.includes(b.from.approach));
    kind = la !== 'green' || lb !== 'green' ? 'one on amber or red' : shared ? 'shared stage' : 'different stages, both green';
    if (shared) kind += ' (' + [a.turn, b.turn].sort().join(' vs ') + ')';
  }
  pairs[kind] = (pairs[kind] ?? 0) + 1;
  (examples[kind] ??= []).length < 3 && examples[kind].push({t: a.t, node: a.node, a: [a.from.id, a.turn], b: [b.from.id, b.turn], dt: b.t - a.t});
}
console.log(JSON.stringify({window: [from, to], entries: entries.length, enteredOnRed: red, laneChangesOnRed: lanesOnRed, clearanceSamples, redSamples, conflictingPairsWithin1_5s: pairs, examples}, null, 1));
