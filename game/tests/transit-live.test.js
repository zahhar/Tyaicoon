import test from 'node:test';
import assert from 'node:assert/strict';
import {liveTransit,project,scheduledAt} from '../src/transit-live.js';

// Fictional line "7": a straight 1000 m street running east at latitude 0, stops at 0, 500 and 1000 m.
// Metres to degrees at the equator: 1 m = 1/111320 degree of longitude.
const lon=m=>m/111320;
const shape=[[0,0,0],[lon(500),0,500],[lon(1000),0,1000]];
const pattern={shape:'s7',stops:['A','B','C'],matches:[[0,1],[500,1],[1000,1]]};
// Times: arrive/depart at each call, seconds from midnight. 8:00 departs A, 8:02 at B, 8:04 at C.
const trip=(id,start,mode='tram')=>[id,'7',mode,'C',0,[start,start,start+120,start+130,start+250,start+250]];
const trips=[trip('2026-12-21:7:1#0',28800),trip('2026-12-21:7:2#0',29400),trip('2026-12-21:9:1',28800,'bus')];
trips[2][1]='9';
const data={shapes:{s7:shape},patterns:[pattern],trips,stops:{}};
const index={data,byId:new Map(trips.map(t=>[t[0],t]))};
const clock={live:true,seconds:()=>28800+180};  // 08:03
const now=()=>Date.UTC(2026,11,21,7,3,0);

test('projects a point onto the shape and reads the schedule at that metre', () => {
  const p=project(shape,lon(250),0.0001);
  assert.ok(Math.abs(p.meter-250)<.5);
  assert.ok(Math.abs(p.distance-11.1)<.2);
  assert.equal(scheduledAt(pattern,trips[0][5],250),28800+60);
  assert.equal(scheduledAt(pattern,trips[0][5],750),28930+60);
});

test('a vehicle reported by trip id, under another service date, gets the delay of its trip', () => {
  const live=liveTransit({url:'x',index,clock,now});
  // At 08:03 the first trip should be at 690 m (8:03 - 8:02:10 = 50 s into the second leg); it is reported at 250 m.
  const m=live.match([{id:'v1',trip:'2026-12-20:7:1',route:'7',lat:0,lon:lon(250),time:now()/1000}],clock.seconds());
  const c=m.get('2026-12-21:7:1#0');
  assert.ok(c,'matched by the undated trip id');
  assert.equal(Math.round(c.delay),180-60);
});

test('without a trip id the route match takes the trip nearest its schedule and leaves other modes alone', () => {
  const live=liveTransit({url:'x',index,clock,now});
  const m=live.match([{id:'v2',route:'7',lat:0,lon:lon(900),time:now()/1000}],clock.seconds());
  assert.deepEqual([...m.keys()],['2026-12-21:7:1#0']);
  assert.ok(Math.abs(m.get('2026-12-21:7:1#0').delay-(180-226))<1);
  // Too far from the shape, or a stale report: no match.
  assert.equal(live.match([{route:'7',lat:.001,lon:lon(900),time:now()/1000}],clock.seconds()).size,0);
  assert.equal(live.match([{route:'7',lat:0,lon:lon(900),time:now()/1000-600}],clock.seconds()).size,0);
});

test('with hideUnreported the roster draws reported trams at their delay, hides unreported trams and keeps buses', async () => {
  const feed={version:1,time:now()/1000,vehicles:[{id:'v1',trip:'2026-12-21:7:1',lat:0,lon:lon(250),time:now()/1000}]};
  const live=liveTransit({url:'x',index,clock,now,hideUnreported:true,fetchImpl:async()=>({ok:true,json:async()=>feed})});
  await live.poll();
  assert.ok(live.active);
  const rows=live.roster(trips,clock.seconds());
  assert.deepEqual(rows.map(r=>r.trip[0]).sort(),['2026-12-21:7:1#0','2026-12-21:9:1']);
  const tram=rows.find(r=>r.live);
  assert.equal(Math.round(clock.seconds()-tram.time),120);
  assert.match(live.describe(tram.trip[0]).text,/2 min late/);
  // A live clock is required: a clock moved to another hour shows the timetable.
  const paused=liveTransit({url:'x',index,clock:{...clock,live:false},now,fetchImpl:async()=>({ok:true,json:async()=>feed})});
  await paused.poll();
  assert.equal(paused.roster(trips,clock.seconds()),null);
});

test('a new report eases the drawn delay instead of moving the vehicle', async () => {
  let feed={version:1,time:now()/1000,vehicles:[{trip:'2026-12-21:7:1',lat:0,lon:lon(250),time:now()/1000}]};
  let t=clock.seconds();
  const c={live:true,seconds:()=>t};
  const live=liveTransit({url:'x',index,clock:c,now,fetchImpl:async()=>({ok:true,json:async()=>feed})});
  await live.poll();
  assert.equal(Math.round(t-live.roster(trips,t).find(r=>r.live).time),120);
  feed={...feed,vehicles:[{trip:'2026-12-21:7:1',lat:0,lon:lon(220),time:now()/1000}]};  // 30 m further back
  await live.poll();
  t+=10;
  const shown=t-live.roster(trips,t).find(r=>r.live).time;
  assert.ok(shown>120 && shown<=125.5,'at most half a second of delay per second: '+shown);
});

test('an unreachable feed leaves the timetable', async () => {
  const live=liveTransit({url:'x',index,clock,now,fetchImpl:async()=>{throw Error('offline');}});
  await live.poll();
  assert.equal(live.active,false);
  assert.equal(live.roster(trips,clock.seconds()),null);
  assert.match(String(live.error),/offline/);
});

test('a reported heading keeps a vehicle off the other direction of the street', () => {
  // Line 7 back west on the same street: shape s7b from 1000 m to 0, one trip at 8:00.
  const back={shape:'s7b',stops:['C','B','A'],matches:[[0,1],[500,1],[1000,1]]};
  const d={...data,shapes:{...data.shapes,s7b:[[lon(1000),0,0],[lon(500),0,500],[0,0,1000]]},patterns:[pattern,back],
    trips:[trip('east',28800),[...trip('west',28800+40)].map((x,i)=>i===4?1:x)]};
  const ix={data:d,byId:new Map(d.trips.map(t=>[t[0],t]))};
  const live=liveTransit({url:'x',index:ix,clock,now});
  // At 08:03 'west' is scheduled at 450 m from its start, that is at 550 m east: a vehicle there heading east is late
  // on 'east' rather than on time on 'west'.
  const at=lon(550),v={id:'v',route:'7',lat:0,lon:at,time:now()/1000};
  assert.deepEqual([...live.match([v],clock.seconds()).keys()],['west']);
  assert.deepEqual([...live.match([{...v,bearing:90,speed:6}],clock.seconds()).keys()],['east']);
});

test('by default an unreported trip stays on the timetable and a reported one is drawn once, at its delay', async () => {
  const feed={version:1,time:now()/1000,vehicles:[{id:'v1',trip:'2026-12-21:7:1',lat:0,lon:lon(250),time:now()/1000}]};
  const live=liveTransit({url:'x',index,clock,now,fetchImpl:async()=>({ok:true,json:async()=>feed})});
  await live.poll();
  const rows=live.roster(trips,clock.seconds());
  assert.deepEqual(rows.map(r=>r.trip[0]).sort(),['2026-12-21:7:1#0','2026-12-21:7:2#0','2026-12-21:9:1']);
  assert.equal(rows.filter(r=>r.live).length,1);
  assert.equal(Math.round(clock.seconds()-rows.find(r=>r.live).time),120);
});

test('route ids find their line through the timetable routes, and a name shared by two modes matches neither', () => {
  // Line "7" is a tram and a bus here: the bus 7 has its own shape running north.
  const north={shape:'n7',stops:['X','Y'],matches:[[0,1],[1000,1]]};
  const t=[trip('tram7',28800),[...trip('bus7',28800,'bus')].map((x,i)=>i===4?1:x)];
  const d={shapes:{s7:shape,n7:[[lon(300),0,0],[lon(300),1000/111132,1000]]},patterns:[pattern,north],trips:t,stops:{},
    routes:{'city_tram_7':['7','tram'],'city_bus_7':['7','bus']}};
  const ix={data:d,byId:new Map(t.map(x=>[x[0],x]))};
  const live=liveTransit({url:'x',index:ix,clock,now});
  const at={lat:0,lon:lon(300),time:now()/1000};  // where both shapes pass
  assert.deepEqual([...live.match([{...at,route:'city_tram_7'}],clock.seconds()).keys()],['tram7']);
  assert.deepEqual([...live.match([{...at,route:'city_bus_7'}],clock.seconds()).keys()],['bus7']);
  assert.equal(live.match([{...at,route:'7'}],clock.seconds()).size,0,'the name 7 is ambiguous');
  // A name with one mode still works without route ids (the fictional line 9 is a bus only).
  assert.deepEqual([...liveTransit({url:'x',index,clock,now}).match([{route:'7',lat:0,lon:lon(900),time:now()/1000}],clock.seconds()).keys()],
    ['2026-12-21:7:1#0']);
});

test('a trip continued from the previous service day matches its report after midnight', () => {
  const late=[...trip('2026-12-20:N7:1',86400-60)];  // 23:59, so 00:01 to 00:03 runs on the next day's clock
  const previous=[...late];previous[0]='previous-day:'+late[0];previous[5]=late[5].map(x=>x-86400);
  const d={...data,trips:[late,previous]};
  const ix={data:d,byId:new Map(d.trips.map(x=>[x[0],x]))};
  const night={live:true,seconds:()=>120};  // 00:02
  const live=liveTransit({url:'x',index:ix,clock:night,now});
  const m=live.match([{trip:'2026-12-20:N7:1',lat:0,lon:lon(708),time:now()/1000}],120);  // on time: 50 s into the B-C leg
  assert.deepEqual([...m.keys()],['previous-day:2026-12-20:N7:1']);
  assert.ok(Math.abs(m.get('previous-day:2026-12-20:N7:1').delay)<30);
});

test('the request asks only for the area the viewer draws, rounded outward to 0.01 degree', () => {
  const live=liveTransit({url:'/api/vehicles',index,clock,now,area:()=>[21.0012,52.2311,21.0287,52.2489]});
  assert.equal(live.request(),'/api/vehicles?bbox=21.00,52.23,21.03,52.25');
  assert.equal(liveTransit({url:'/api/vehicles',index,clock,now}).request(),'/api/vehicles');
});

test('a vehicle waiting before the first stop matches its next trip, on time until the departure', () => {
  const live=liveTransit({url:'x',index,clock,now});
  // Trip 2 departs A (0 m) at 08:10; at 08:03 a vehicle stands 40 m before A, west of it.
  const m=live.match([{trip:'2026-12-21:7:2',lat:0,lon:lon(-40),time:now()/1000}],clock.seconds());
  const c=m.get('2026-12-21:7:2#0');
  assert.ok(c,'matched although before the first call');
  assert.equal(c.delay,0);
  assert.equal(live.match([{trip:'2026-12-21:7:2',lat:0,lon:lon(-400),time:now()/1000}],clock.seconds()).size,0,'not 400 m away');
});

test('a loop passing the same place twice is matched on the pass nearest its schedule', () => {
  // Out east 500 m and back on the same street: the point at 200 m is passed at 200 m and at 800 m along the shape.
  const loop={shape:'loop',stops:['A','T','A'],matches:[[0,1],[500,1],[1000,1]]};
  const t=['loop1','L','bus','A',0,[28800,28800,28920,28980,29100,29100]];
  const d={shapes:{loop:[[0,0,0],[lon(500),0,500],[lon(500),.00001,500.1],[0,.00001,1000]]},patterns:[loop],trips:[t],stops:{}};
  const live=liveTransit({url:'x',index:{data:d,byId:new Map([[t[0],t]])},clock,now});
  // 08:03 = 28980 + 0: just leaving T on the way back, so at 200 m from A it is 300 m into the way back (800 m).
  const c=live.match([{trip:'loop1',lat:0,lon:lon(200),time:now()/1000}],28980+72).get('loop1');
  assert.ok(Math.abs(c.meter-800)<1,'the way back: '+c.meter);
  assert.ok(Math.abs(c.delay)<1);
});

test('a feed naming the next trip of a vehicle still on its current one matches the current trip of the block', () => {
  const a=[...trip('run1',28800)],b=[...trip('run2',29400)];a.push(5);b.push(5);  // one vehicle, block 5
  const d={...data,trips:[a,b]};
  const live=liveTransit({url:'x',index:{data:d,byId:new Map(d.trips.map(x=>[x[0],x]))},clock,now});
  // At 08:03 the vehicle is at 708 m on run1, but the feed already names run2 (08:10).
  const m=live.match([{trip:'run2',lat:0,lon:lon(708),time:now()/1000}],clock.seconds());
  assert.deepEqual([...m.keys()],['run1']);
  assert.ok(Math.abs(m.get('run1').delay)<2);
});

// Offline example (tests/fixtures/live-night-line.json): the fictional night line N9, whose 23:50 trip runs past
// midnight, reported at 00:05 with the operator's delay and the trip's start.
import fs from 'node:fs';
import {continuousService} from '../src/transit-service.js';
import {createTransitLookup} from '../src/hud/transit-lookup.js';
const night=JSON.parse(fs.readFileSync(new URL('./fixtures/live-night-line.json',import.meta.url)));
function nightLine(vehicles,seconds=300,trips=undefined,{timetable=night.timetable,tripsTime,date='2026-12-20'}={}){
  const data=continuousService(timetable);
  const index={data,byId:new Map(data.trips.map(t=>[t[0],t]))};
  const at=Date.UTC(2026,11,20,22,0)+seconds*1000;  // 00:00 in Vilnius (UTC+2) plus `seconds`
  const feed={...night.feed,time:at/1000,vehicles:vehicles.map(v=>({...v,time:at/1000})),...(trips?{trips}:{}),
    ...(tripsTime!=null?{tripsTime}:{})};
  const live=liveTransit({url:'x',index,clock:{live:true,seconds:()=>seconds,date:()=>date},now:()=>at,
    fetchImpl:async()=>({ok:true,json:async()=>feed})});
  return {data,live};
}

test('night line: a trip that crosses midnight takes the delay its operator reports after midnight', async () => {
  const {live}=nightLine(night.feed.vehicles);
  await live.poll();
  const [[id,c]]=[...live.matched];
  assert.equal(id,'previous-day:2026-12-20:N9:2350');
  assert.equal(c.reported,true);
  assert.equal(c.delay,120);
  assert.ok(Math.abs(c.derivedDelay-120)<2,'the position agrees: '+c.derivedDelay);
  assert.match(live.describe(id).text,/2 min late · delay reported by the operator/);
});

test('night line: a reported delay the position contradicts gives way to the position', async () => {
  const {live}=nightLine([{...night.feed.vehicles[0],delay:900}]);
  await live.poll();
  const c=live.matched.get('previous-day:2026-12-20:N9:2350');
  assert.equal(c.reported,undefined);
  assert.ok(Math.abs(c.delay-120)<2);
  assert.equal(c.reportedDelay,900);
});

test('night line: the reported start picks the trip under way when the feed names the next one', async () => {
  const blockData=night.timetable.trips.map(t=>t[0]);
  assert.deepEqual(blockData,['2026-12-20:N9:2350','2026-12-20:N9:0020']);  // one vehicle: block 0
  const {live}=nightLine([{...night.feed.vehicles[0],trip:'N9:0020'}]);
  await live.poll();
  assert.deepEqual([...live.matched.keys()],['previous-day:2026-12-20:N9:2350']);
});

test('night line: the stop board shows the predicted time beside the scheduled one, and keeps a late bus', async () => {
  // At 00:11 the 23:50 trip is due at Market at 00:10:00 scheduled, 00:12:00 predicted: past its scheduled time, still to come.
  const {data,live}=nightLine([{...night.feed.vehicles[0],lat:54.68,lon:25.28+(1000+1000*520/580)/(111320*Math.cos(54.68*Math.PI/180)),delay:120}],660);  // where the schedule puts it at 00:09
  await live.poll();
  const [name,lon,lat]=data.stops['n9-c'];
  const board=createTransitLookup(data).atStop(name,lon,lat,660,4,'n9-c',id=>live.delayOf(id));
  const first=board.next[0];
  assert.equal(first.tripId,'previous-day:2026-12-20:N9:2350');
  assert.equal(first.time,'00:10');
  assert.equal(first.expected,'00:12');
  const {departureTime}=await import('../src/hud/transit-lookup.js');
  assert.equal(departureTime(first),'00:12 (live, sched. 00:10)');
  assert.equal(departureTime(board.next[1]),'00:40','the next trip has no report: scheduled only');
  // Without live delays the late bus has left the board.
  assert.equal(createTransitLookup(data).atStop(name,lon,lat,660,4,'n9-c').next[0].time,'00:40');
});

test('night line: a trip update without a vehicle runs the trip at the predicted delay', async () => {
  const {data,live}=nightLine([],300,[{trip:'N9:2350',start:85800,delay:180}]);
  await live.poll();
  assert.ok(live.active);
  const rows=live.roster(data.trips,300);
  const row=rows.find(r=>r.trip[0]==='previous-day:2026-12-20:N9:2350');
  assert.equal(300-row.time,180);
  assert.equal(row.live.predicted,true);
  assert.match(live.describe(row.trip[0]).text,/Predicted by the operator \(no vehicle position\) · 3 min late/);
});

test('night line: a vehicle report wins over a trip update for the same trip', async () => {
  const {live}=nightLine(night.feed.vehicles,300,[{trip:'N9:2350',start:85800,delay:600}]);
  await live.poll();
  assert.equal(live.matched.get('previous-day:2026-12-20:N9:2350').delay,120);
  assert.equal(live.delayOf('previous-day:2026-12-20:N9:2350').delay,120);
});

test('night line: a cancelled trip is not drawn and the board marks it, as it marks a skipped stop', async () => {
  // 00:25: the 00:20 trip would be between Night Square and Bridge (Bridge at 00:30).
  const {data,live}=nightLine([],1500,[{trip:'N9:0020',delay:0,cancelled:true}]);
  await live.poll();
  const rows=live.roster(data.trips,1500);
  assert.equal(rows.some(r=>r.trip[0].endsWith('N9:0020')),false,'not drawn');
  const lookup=createTransitLookup(data),{departureTime}=await import('../src/hud/transit-lookup.js');
  const [name,lon,lat]=data.stops['n9-b'];
  const first=lookup.atStop(name,lon,lat,1500,4,'n9-b',id=>live.delayOf(id)).next[0];
  assert.equal(departureTime(first),'00:30 cancelled');
  assert.match(live.describe(first.tripId).text,/Cancelled by the operator/);
});

test('night line: a stop the trip skips reads cancelled on that stop\'s board only', async () => {
  const {data,live}=nightLine([],300,[{trip:'N9:2350',start:85800,delay:60,skipped:['n9-c']}]);
  await live.poll();
  const lookup=createTransitLookup(data),{departureTime}=await import('../src/hud/transit-lookup.js');
  const board=stop=>{const [name,lon,lat]=data.stops[stop];return lookup.atStop(name,lon,lat,300,4,stop,id=>live.delayOf(id)).next[0];};
  assert.equal(departureTime(board('n9-c')),'00:10 cancelled');
  assert.equal(board('n9-c').tripId,'previous-day:2026-12-20:N9:2350');
});

test('the live feed contract accepts the night line example and names what is wrong otherwise', async () => {
  const {liveFeedProblems}=await import('../src/transit-live.js');
  assert.deepEqual(liveFeedProblems({...night.feed,version:1,time:1}),[]);
  assert.deepEqual(liveFeedProblems({version:2}),['version must be 1']);
  assert.deepEqual(liveFeedProblems({version:1,vehicles:[{lat:1}],trips:[{trip:5,delay:'late'}]}),
    ['vehicles[0] needs lat and lon','trips[0].trip must be a string','trips[0].delay is not a number']);
  const {live}=nightLine([{lat:'x'}]);
  await live.poll();
  assert.match(String(live.error),/vehicles\[0\] needs lat and lon/);
  assert.equal(live.active,false);
});

// Review of #61: three ways a trip update must not cancel a bus that runs.
test('night line: a cancellation for another service day does not apply today, one for this run does', async () => {
  // 00:19 on 20 December: the 00:20 departure is the overnight run of the 19 December service day (previous-day copy).
  const board=async trips=>{
    const {data,live}=nightLine([],1140,trips);
    await live.poll();
    const [name,lon,lat]=data.stops['n9-a'];
    const first=createTransitLookup(data).atStop(name,lon,lat,1140,4,'n9-a',id=>live.delayOf(id)).next[0];
    return {first,drawn:live.roster(data.trips,1140)?.some(r=>r.trip[0]==='previous-day:2026-12-20:N9:0020') ?? true};
  };
  const {departureTime}=await import('../src/hud/transit-lookup.js');
  const tomorrow=await board([{trip:'N9:0020',date:'2026-12-21',cancelled:true}]);
  assert.equal(departureTime(tomorrow.first),'00:20');
  assert.equal(tomorrow.drawn,true);
  const tonight=await board([{trip:'N9:0020',date:'2026-12-19',cancelled:true}]);
  assert.equal(departureTime(tonight.first),'00:20 cancelled');
  assert.equal(tonight.drawn,false);
});

test('night line: trip updates older than the stale limit are not used beside fresh positions', async () => {
  const at=Date.UTC(2026,11,20,22,0)/1000+1140;
  const {data,live}=nightLine([],1140,[{trip:'N9:0020',cancelled:true}],{tripsTime:at-86400});
  await live.poll();
  assert.equal(live.delayOf('previous-day:2026-12-20:N9:0020'),null);
  const [name,lon,lat]=data.stops['n9-a'];
  const {departureTime}=await import('../src/hud/transit-lookup.js');
  assert.equal(departureTime(createTransitLookup(data).atStop(name,lon,lat,1140,4,'n9-a',id=>live.delayOf(id)).next[0]),'00:20');
});

test('night line: a skip named only by stop sequence cancels no platform', async () => {
  // The first stop's id is "2", the second's "n9-b"; the update skips stop_sequence 2 (the second stop) without an id.
  const timetable=JSON.parse(JSON.stringify(night.timetable));
  timetable.stops={'2':timetable.stops['n9-a'],...Object.fromEntries(Object.entries(timetable.stops).filter(([k])=>k!=='n9-a'))};
  timetable.patterns[0].stops[0]='2';
  const {data,live}=nightLine([],1140,[{trip:'N9:0020',date:'2026-12-19',delay:0,skippedSequences:[2]}],{timetable});
  await live.poll();
  const lookup=createTransitLookup(data),{departureTime}=await import('../src/hud/transit-lookup.js');
  const at=stop=>{const [name,lon,lat]=data.stops[stop];return departureTime(lookup.atStop(name,lon,lat,1140,4,stop,id=>live.delayOf(id)).next[0]);};
  assert.equal(at('2'),'00:20 (live)');
  assert.equal(at('n9-b'),'00:30 (live)');
});
