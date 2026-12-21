import test from 'node:test';
import assert from 'node:assert/strict';
import { planFlightDay, checkFlightDay } from '../src/flight-plan.js';
import { createFlightPath } from '../src/flight-path.js';
import { flightSpeeds } from '../src/flight-speeds.js';

const end = designator => ({ designator, threshold: [0, 0], heading_deg: 180 });
function field(stands = 2) {
  return {
    id: 'ZZZZ',
    runways: [{ id: '18/36', ends: [end('18'), end('36')] }],
    holds: ['18', '36'].map(end => ({ runway: '18/36', end, node: 1 })),
    exits: ['18', '36'].map(end => ({ runway: '18/36', end, node: 2, kind: 'rapid', distance_m: 1800 })),
    stands: Array.from({ length: stands }, (_, i) =>
      ({ id: 'S' + i, size_class: 'C', bridge: i === 0, stop: [i * 50, 0] }))
  };
}
const flight = (minute, direction, changes = {}) => ({
  minute, direction, airline: 'QZX', flight_number: 'QZ' + minute, type: 'A320',
  other_airport: 'YYYY', other_position: [1, 0], status: { type: 'Observed' }, ...changes
});
const schedule = flights => ({
  version: 1, airport: 'ZZZZ', date: '2026-02-03', timeZone: 'UTC',
  position: [0, 0], runway_shares_monthly: { '2026-02': { '36': 0.8, '18': 0.2 } }, flights
});

test('pairs matching flights and reserves entire runway interval on a compatible stand', () => {
  const s = schedule([
    flight(480, 'arrival'), flight(500, 'arrival', { flight_number: 'QZ13' }),
    flight(540, 'departure'), flight(560, 'departure', { flight_number: 'QZ14' })
  ]);
  const p = planFlightDay(s, field(1));
  assert.deepEqual(p, planFlightDay(s, field(1)));
  assert.equal(checkFlightDay(s, p), true);
  assert.equal(p.movements[0].end.designator, '36');
  assert.equal(p.movements[0].pair, 2);
  assert.equal(p.movements[2].pair, 0);
  assert.deepEqual(p.movements[0].occupancy, { start: 480 * 60, end: 540 * 60 });
  assert.equal(p.movements[1].stand, null);
  assert.match(p.movements[1].standReason, /free stand/);
  assert.equal(p.movements[0].otherBearing, 90);
});

test('spacing stays inside each original hour across consecutive banks', () => {
  const s = schedule([flight(539, 'arrival'), flight(540, 'departure'), flight(540, 'arrival')]);
  const p = planFlightDay(s, field(), { intervalSeconds: 120 });
  assert.equal(checkFlightDay(s, p, { intervalSeconds: 120 }), true);
  for (const r of p.movements) {
    assert.equal(Math.floor(r.time / 3600), Math.floor(r.scheduledTime / 3600));
    assert.equal(r.time - r.scheduledTime, r.shiftSeconds);
  }
  const tampered = structuredClone(p);
  tampered.movements.pop();
  assert.throws(() => checkFlightDay(s, tampered, { intervalSeconds: 120 }), /counts/);
});

test('weekly schedules use selected weekday and estimate missing aircraft', () => {
  const s = schedule([
    flight(10, 'arrival', { weekday: 0 }),
    flight(20, 'departure', { weekday: 1, type: null, other_position: null }),
  ]);
  delete s.date;
  const options = { date: '2026-02-03', runway: '18', fleets: { QZX: ['E190'] },
    airports: { YYYY: [0, 1] } };
  const p = planFlightDay(s, field(), options);
  assert.equal(p.movements.length, 1);
  assert.equal(p.movements[0].type, 'E190');
  assert.equal(p.movements[0].typeStatus, 'Estimated');
  assert.equal(p.movements[0].end.designator, '18');
  assert.deepEqual(p.movements[0].occupancy, { start: 300, end: 1200 });
  assert.equal(checkFlightDay(s, p, options), true);
});

test('unknown airline and mismatched aircraft cannot share a turn', () => {
  const s = schedule([
    flight(0, 'arrival', { airline: null, other_position: null }),
    flight(60, 'departure', { airline: null }),
    flight(120, 'arrival'), flight(180, 'departure', { type: 'E190' })
  ]);
  const p = planFlightDay(s, field());
  assert.equal(p.movements[0].pair,null);
  assert.equal(p.movements[1].pair,null);
  assert.equal(p.movements[2].pair,null);
  assert.equal(p.movements[3].type,'E190');
  assert.equal(p.movements[3].visualType,undefined);
  assert.equal(p.movements[0].otherBearing, null);
  assert.equal(p.movements[0].occupancy.end, 900);
  assert.equal(checkFlightDay(s, p), true);
});

test('reports missing network endpoints and validates date and overrides', () => {
  const s = schedule([flight(60, 'arrival'), flight(120, 'departure')]);
  const noExit = field(); noExit.exits = [];
  const noHold = field(); noHold.holds = [];
  assert.match(planFlightDay(s,noExit).dropped[0].reason,/exit/);
  assert.match(planFlightDay(s,noHold).dropped[0].reason,/hold/);
  assert.throws(() => planFlightDay(s, field(), { runway: '99' }), /runway/);
  assert.throws(() => planFlightDay(s, field(), { date: '2026-02-30' }), /date/);
  assert.throws(() => planFlightDay(s, field(), { intervalSeconds: 0 }), /interval/);
});

test('weighted runway selection is stable and falls back to the same month of another year', () => {
  const s = schedule([flight(60, 'arrival')]);
  delete s.date;
  s.runway_shares_monthly = { '2025-02': { '18': 1, '36': 1 } };
  const choices = new Set();
  for (let day = 1; day <= 28; day++) {
    const options = { date: '2026-02-' + String(day).padStart(2, '0') };
    const plan = planFlightDay(s, field(), options);
    assert.deepEqual(plan, planFlightDay(s, field(), options));
    assert.equal(plan.assumptions[0].reason, 'month of year share');
    choices.add(plan.movements[0].end.designator);
  }
  assert.equal(choices.size, 2);
});

test('remote preference and runway exit distance are respected', () => {
  const s = schedule([flight(60, 'arrival', { gate: 'S1' })]);
  const f = field();
  f.runways[0].length_m = 2700;
  f.exits.push({ runway: '18/36', end: '36', node: 3, kind: 'rapid', distance_m: 300 });
  const p = planFlightDay(s, f, { runway: '36', remoteAirlines: ['QZX'] });
  assert.equal(p.movements[0].stand.id, 'S1');
  assert.equal(p.movements[0].requestedStand, 'S1');
  assert.equal(p.movements[0].standPreferenceUsed, 'remote');
  assert.equal(p.movements[0].exit.distance_m, 1800);
  assert.equal(checkFlightDay(s, p), true);
  const override = schedule([flight(60, 'arrival', { standPreference: 'contact' })]);
  assert.equal(planFlightDay(override, f, { remoteAirlines: ['QZX'] }).movements[0].stand.id, 'S0');
});

function geometricField(length=2700) {
  const f=field(3);
  f.runways=[{id:'18/36',length_m:length,ends:[
    {designator:'36',threshold:[0,0],heading_deg:90},
    {designator:'18',threshold:[length,0],heading_deg:270}
  ]}];
  const exitDistance=Math.min(1800,length-100);
  f.nodes=[[exitDistance,0],[40,240],[length-exitDistance,0],[length-40,240]];
  f.exits[1]={...f.exits[1],node:0,distance_m:exitDistance};
  f.holds[0]={...f.holds[0],node:3};
  f.exits[0]={...f.exits[0],distance_m:exitDistance};
  return f;
}

test('aircraft sequence across the entire approach arc and runway occupancy does not touch', () => {
  const f=geometricField();
  const s=schedule([
    flight(600,'arrival',{type:'A320',other_position:[0,1]}),
    flight(601,'departure'),
    flight(602,'arrival',{type:'AT72',other_position:[-.7,-.3]}),
    flight(604,'arrival',{type:'A320',other_position:[0,1]})
  ]);
  const p=planFlightDay(s,f,{runway:'36'});
  assert.equal(checkFlightDay(s,p),true);
  const paths=p.movements.map(m=>createFlightPath(m,f));
  for (let i=1;i<paths.length;i++) {
    assert.ok(paths[i].runwayStart-paths[i-1].runwayEnd>=1);
    assert.ok(Math.abs(paths[i].runwayStart-p.movements[i].runwayOccupancy.start)<1e-8);
  }
  const arrivals=paths.filter(path=>path.approachGate);
  for (let i=1;i<arrivals.length;i++) {
    for (let radius=35000;radius>=10000;radius-=125)
      assert.ok(arrivals[i].approachGate(radius)-arrivals[i-1].approachGate(radius)>=90-1e-8);
    const previous=arrivals[i-1],next=arrivals[i];
    for (let t=next.start;t<=previous.runwayStart;t+=1) {
      const a=previous.sample(t,{}),b=next.sample(t,{});
      assert.ok(Math.hypot(a.x-b.x,a.z-b.z)>500);
    }
  }
  assert.ok(p.movements.every(r=>r.direction==='departure'||r.exitSpeed===8));
  const tampered=structuredClone(p);
  tampered.movements[1].runwayOccupancy.start=tampered.movements[0].runwayOccupancy.end;
  assert.throws(()=>checkFlightDay(s,tampered),/Runway separation/);
});

test('preserves more than forty movements per hour and names an impossible hour', () => {
  const bank=n=>schedule(Array.from({length:n},(_,i)=>
    flight(600,'departure',{flight_number:'QZ'+String(i).padStart(2,'0')})));
  const crowded=bank(45);
  const p=planFlightDay(crowded,field());
  assert.equal(p.movements.length,45);
  assert.deepEqual(p.dropped,[]);
  assert.equal(checkFlightDay(crowded,p),true);
  const spacing=p.assumptions.find(a=>a.kind==='spacing');
  assert.deepEqual(spacing.hourly,[{hour:10,count:45,seconds:80}]);
  assert.throws(()=>planFlightDay(bank(61),field()),/2026-02-03 10:00.*61 movements/);
});

test('narrow-body departures model a reduced takeoff weight on an 1800 m runway', () => {
  const f=geometricField(1800);
  const s=schedule([flight(600,'departure'),flight(610,'departure',{type:'B738'}),
    flight(620,'arrival',{type:'A359'})]);
  const p=planFlightDay(s,f,{runway:'36'});
  assert.equal(p.movements.length,2);
  assert.equal(p.issues.filter(i=>i.kind==='reduced-weight takeoff').length,2);
  assert.match(p.dropped[0].reason,/short/);
  assert.throws(()=>checkFlightDay(s,p),/dropped/);
  assert.equal(checkFlightDay(s,p,{allowDropped:true}),true);
  for (const m of p.movements) {
    assert.ok(m.takeoffSpeeds.weightFraction>=.8 && m.takeoffSpeeds.weightFraction<1);
    assert.ok(m.takeoffSpeeds.rotation<flightSpeeds(m.type).rotation);
    const path=createFlightPath(m,f),lift=path.sample(path.runwayEnd,{});
    assert.ok(lift.x < 1800);
    assert.ok(Math.abs(lift.speed-m.takeoffSpeeds.rotation)<1e-7);
  }
  const shorter=planFlightDay(s,geometricField(900),{runway:'36'});
  assert.equal(shorter.movements.length,0);
  assert.ok(shorter.dropped.every(row=>row.code==='runway length'));
});

test('first reachable exit is chosen by braking distance and exit kind', () => {
  const f=field();
  f.exits.push({id:'early',runway:'18/36',end:'36',node:3,kind:'rapid',distance_m:1100,usable:true},
    {id:'too-early',runway:'18/36',end:'36',node:4,kind:'rapid',distance_m:500,usable:true});
  const p=planFlightDay(schedule([flight(600,'arrival')]),f,{runway:'36'});
  assert.equal(p.movements[0].exit.id,'early');
  assert.equal(p.movements[0].exitSpeed,25);
});

test('same-minute flights are ordered by number regardless of input order', () => {
  const flights=['QZ3','QZ1','QZ2'].map(flight_number=>flight(600,'arrival',{flight_number}));
  const order=rows=>planFlightDay(schedule(rows),field()).movements.map(r=>[r.flight_number,r.time]);
  assert.deepEqual(order(flights),order(flights.toReversed()));
  assert.deepEqual(order(flights).map(r=>r[0]),['QZ1','QZ2','QZ3']);
});

test('short taxi turnarounds are split and stand shortages reported', () => {
  const f=field(1), s=schedule([flight(600,'arrival'),flight(601,'departure')]);
  const network={route:()=>({length:5000}),holdFor:()=>f.holds[0]};
  const p=planFlightDay(s,f,{minimumTurnSeconds:0,network});
  assert.ok(p.movements.every(r=>r.pair===null));
  assert.ok(p.issues.some(i=>i.kind==='stand overflow'));
  assert.ok(p.issues.some(i=>i.kind==='turnaround unpaired'));
  assert.equal(checkFlightDay(s,p,{minimumTurnSeconds:0}),true);
});

test('a count-only sample cannot establish a turnaround identity',()=>{
  const s=schedule([flight(600,'arrival',{unassigned_service:true}),flight(660,'departure')]);
  const plan=planFlightDay(s,field());
  assert.equal(plan.movements.length,2);
  assert.ok(plan.movements.every(r=>r.pair===null));
  assert.equal(checkFlightDay(s,plan),true);
});


test('keeps one occurrence of a service on its selected weekday', () => {
  const s=schedule([
    flight(510,'arrival',{flight_number:'QZ25',weekday:1}),
    flight(480,'arrival',{flight_number:'QZ25',weekday:1}),
    flight(470,'arrival',{flight_number:'QZ25',weekday:0}),
    flight(585,'departure',{flight_number:'QZ25',weekday:1}),
    flight(600,'departure',{flight_number:'QZ25',weekday:1,unassigned_service:true})
  ]);
  const p=planFlightDay(s,field());
  assert.deepEqual(p.movements.map(r=>r.sourceIndex),[1,0,3,4]);
  assert.equal(p.movements.filter(m=>m.flight_number==='QZ25' && m.direction==='arrival').length,1);
  assert.equal(p.movements[1].unassigned_service,true);
  assert.equal(p.movements[1].pair,null);
  assert.deepEqual(p.duplicates.map(d=>[d.sourceIndex,d.keptSourceIndex]),[[0,1]]);
  assert.ok(p.issues.some(i=>i.kind==='duplicate service'));
  assert.equal(checkFlightDay(s,p),true);
  assert.throws(()=>checkFlightDay(s,{...p,duplicates:[]}),/Duplicate service exclusions/);
});

test('unknown reported types record the estimated A320 in the movement and issue', () => {
  const s=schedule([flight(600,'departure',{type:'ZZ99'})]);
  const p=planFlightDay(s,field());
  const m=p.movements[0];
  assert.equal(m.sourceType,'ZZ99');
  assert.equal(m.type,'A320');
  assert.equal(m.typeStatus,'Estimated');
  assert.match(m.typeReason,/ZZ99.*A320/);
  assert.ok(p.issues.some(i=>i.kind==='aircraft type fallback'&&i.reason===m.typeReason));
});

test('business jet speeds and light piston climb match the representative lower estimates', () => {
  assert.deepEqual([flightSpeeds('C25C').approach,flightSpeeds('C25C').touchdown,
    flightSpeeds('C25C').rotation,flightSpeeds('C25C').initialClimb,flightSpeeds('C25C').climb],
  [53,49,55,63,88]);
  assert.equal(flightSpeeds('C172').climb,38);
});

test('size class bounds pairing while leaving unpaired stand occupancy short', () => {
  const s=schedule([flight(480,'arrival'),flight(500,'departure'),
    flight(600,'arrival'),flight(680,'departure')]);
  const p=planFlightDay(s,field());
  assert.ok(p.movements.every(r=>r.pair===null));
  assert.ok(p.movements.every(r=>r.occupancy.end-r.occupancy.start===900));
  assert.ok(p.issues.some(i=>i.kind==='turnaround unpaired'&&/shorter/.test(i.reason)));
  assert.equal(checkFlightDay(s,p),true);
});

test('nearby stand alternatives cannot hold overlapping aircraft of the assigned size', () => {
  const f=field(3);
  f.stands[1].stop=[32.35,0];
  const s=schedule([flight(600,'arrival',{gate:'S0'}),flight(610,'arrival',{gate:'S1'}),
    flight(630,'arrival',{gate:'S1'})]);
  const p=planFlightDay(s,f);
  assert.deepEqual(p.movements.map(m=>m.stand.id),['S0','S2','S1']);
  assert.equal(checkFlightDay(s,p),true);
  const tampered=structuredClone(p);
  tampered.movements[1].stand=f.stands[1];
  assert.throws(()=>checkFlightDay(s,tampered),/Stand double booked/);
});
