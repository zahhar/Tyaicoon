import test from 'node:test';
import assert from 'node:assert/strict';
import {serviceIndex} from '../src/transit-service.js';
import {createTransitFollow, followIndex} from '../src/transit-follow.js';

// A fictional line: a straight street east for 3 km with three stops, and the way back. Buses run every 40 s, some
// of them slower to start, so that later ones catch up and follow; one block runs out and back with a layover.
const LAT = 54.7, LON0 = 25.2, M_LON = 111320 * Math.cos(LAT * Math.PI / 180);
const line = (from, to) => Array.from({length: 31}, (_, i) => [LON0 + (from + (to - from) * i / 30) / M_LON, LAT, Math.abs(to - from) * i / 30]);
const stop = metre => ['stop', LON0 + metre / M_LON, LAT];
function timetable() {
  const trips = [];
  for (let i = 0; i < 24; i++) {
    const start = 36000 + i * 40, hold = i % 3 === 0 ? 25 : 8;
    trips.push([`out-${i}`, '1', 'bus', 'East', 0, [start, start + hold, start + 150, start + 150 + hold, start + 300, start + 300 + hold]]);
  }
  for (let i = 0; i < 12; i++) {
    const start = 36000 + 600 + i * 70;
    trips.push([`back-${i}`, '1', 'bus', 'West', 1, [start, start + 10, start + 150, start + 160, start + 300, start + 310], `block-${i}`]);
  }
  // The outward trips of the first twelve buses continue as the way back of the same vehicle.
  for (let i = 0; i < 12; i++) trips[i].push(`block-${i}`);
  return {version: 1, date: '2026-01-01', trips,
    stops: {A: stop(0), B: stop(1500), C: stop(3000), D: stop(3000), E: stop(1500), F: stop(0)},
    shapes: {east: line(0, 3000), west: line(3000, 0)},
    patterns: [{shape: 'east', stops: ['A', 'B', 'C'], matches: [[0, 0], [1500, 0], [3000, 0]]},
      {shape: 'west', stops: ['D', 'E', 'F'], matches: [[0, 0], [1500, 0], [3000, 0]]}]};
}
const create = options => createTransitFollow(serviceIndex(timetable(), null, []), {warmUp: false, ...options});
// Everything the game reads of the follower at `time`: the roster and each trip's shown state.
function snapshot(follow, time) {
  return follow.active(time).map(trip => {
    const {xy, meter, offset, speed, stopped, layover} = follow.state(trip, time) ?? {};
    return [trip[0], xy, meter, offset, speed, stopped, layover];
  });
}
// Slices of a thousandth of a millisecond: every unit of work ends a slice.
const sliced = () => create({catchUpMs: .001});
function catchUp(follow, time) { let calls = 0; while (!follow.ready(time)) calls++; return calls; }

test('catching up in slices gives the state of the one-shot replay, and so do the seconds after it', () => {
  const time = 36000 + 700.4;
  const once = create({catchUpMs: 0}), slices = sliced();
  const calls = catchUp(slices, time);
  assert.ok(calls > 20, `the replay should take many slices, took ${calls + 1}`);
  assert.ok(slices.stats.catchUpSlices > 20);
  const reference = snapshot(once, time);
  assert.ok(reference.length >= 8, 'the fixture should have vehicles on the street');
  assert.ok(reference.some(row => row[6]), 'and one in a layover');
  assert.deepEqual(snapshot(slices, time), reference);
  for (let t = time + .25; t < time + 12; t += .25) assert.deepEqual(snapshot(slices, t), snapshot(once, t));
  assert.equal(slices.stats.resets, 1);
  assert.equal(once.stats.resets, 1);
});

test('a seek after a jump of the clock is caught up the same way, with the shorter replay after a first one', () => {
  const once = create({catchUpMs: 0}), slices = sliced();
  for (const time of [36000 + 300.2, 36000 + 1500.7, 36000 + 200.9]) {
    assert.ok(catchUp(slices, time) > 0);
    assert.deepEqual(snapshot(slices, time), snapshot(once, time), `at ${time}`);
  }
  assert.equal(slices.stats.resets, 3);
});

test('asking for the roster in the middle of a catch-up finishes it at once, with the same result', () => {
  const time = 36000 + 700.4, once = create({catchUpMs: 0}), slices = sliced();
  for (let i = 0; i < 5; i++) assert.equal(slices.ready(time), false);
  assert.deepEqual(snapshot(slices, time), snapshot(once, time));
  assert.equal(slices.ready(time + 1), true);
});

test('with the follower in an index, ready holds the vehicles back until it has caught up', () => {
  const index = followIndex(serviceIndex(timetable(), null, []), {warmUp: false, catchUpMs: .001});
  assert.equal(index.ready(36000 + 700), false);
  let calls = 1; while (!index.ready(36000 + 700)) calls++;
  assert.ok(calls > 20);
  assert.ok(index.active(36000 + 700).length >= 8);
  assert.equal(index.ready(36000 + 701), true);
});

test('catchUpMs 0 never holds the caller', () => {
  assert.equal(create({catchUpMs: 0}).ready(36000 + 700), true);
});

test('a layover leaves the first boarding position free for another departure', () => {
  const data=timetable();
  data.shapes.onward=line(3000,6000);
  data.patterns.push({shape:'onward',stops:['C','G'],matches:[[0,0],[3000,0]]});
  data.stops.G=stop(6000);
  data.trips=[data.trips[0],['local','2','bus','Port',2,[36420,36440,36800,36800]],data.trips[24]];
  const follow=createTransitFollow(serviceIndex(data,null,[]),{
    warmUp:false,catchUpMs:0,laneSequences:{pathFor:()=>null},
  });
  const rows=snapshot(follow,36430);
  const bay=rows.find(([id])=>id==='out-0');
  const leaving=rows.find(([id])=>id==='local');
  assert.equal(bay?.[6],'slot');
  assert.ok(leaving);
  assert.ok((leaving[1][0]-bay[1][0])*M_LON>=12);
});

test('a direct change waits on its arrival lane until the first merge clears',()=>{
  const data=timetable();
  for(const [id,x] of [['exit',3040],['through',3058]]){
    data.shapes[id]=line(x,x+3000);
    data.stops[id]=stop(x);
    data.stops[id+'End']=stop(x+3000);
    data.patterns.push({shape:id,stops:[id,id+'End'],matches:[[0,0],[3000,0]]});
  }
  const incoming=data.trips[0];
  incoming[5][5]=36300;
  const outgoing=['next','1','bus','East',2,[36300,36300,36600,36600],incoming[6]];
  data.trips=[incoming,['local','2','bus','Port',3,[36290,36310,36610,36610]],outgoing];
  const follow=createTransitFollow(serviceIndex(data,null,[]),{
    warmUp:false,catchUpMs:0,laneSequences:{pathFor:id=>({
      xyAt:m=>[data.shapes[id][0][0]+m/M_LON,LAT,0],
    })},
  });
  let released=false;
  for(let t=36299;t<=36330;t+=.5){
    follow.active(t);
    const a=follow.state(incoming,t),b=follow.state(outgoing,t);
    assert.equal(Number(!!a)+Number(!!b),1,'one vehicle at '+t);
    if(t===36305){
      assert.ok(a?.stopped);
      assert.equal(a.nextTrip,outgoing[0]);
      assert.ok(follow.betweenTrips(incoming));
    }
    if(b?.meter>10)released=true;
  }
  assert.ok(released);
});

test('a late block finishes its connection on one visible body before joining the new lane',()=>{
  const data=timetable();
  data.shapes.west=line(3100,100);
  data.stops.D=stop(3100);
  data.trips=[
    ['in','1','bus','East',0,[0,0,150,150,300,300],'service'],
    ['out','1','bus','West',1,[300,300,450,450,600,600],'service'],
  ];
  const index=serviceIndex(data,null,[{length:12,width:2.55}]);
  const follow=createTransitFollow(index,{warmUp:false,catchUpMs:0,laneSequences:{pathFor:()=>null}});
  let last,switched=false,connection=false;
  for(let t=298;t<=330;t+=.25){
    const visible=follow.active(t).map(trip=>follow.state(trip,t)).filter(Boolean);
    assert.equal(visible.length,1,'one vehicle at '+t);
    const [state]=visible;
    if(last)assert.ok(Math.abs(last.xy[0]-state.xy[0])*M_LON<5,'bounded advance at '+t);
    if(state.transfer)connection=true;
    if(state.trip[0]==='out')switched=true;
    last=state;
  }
  assert.ok(connection && switched && last.meter>10);
});
