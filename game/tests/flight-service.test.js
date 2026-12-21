// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import * as T from 'three';
import {airframes} from '../src/airframes.js';
import {compileService} from '../src/flight-service.js';
import {createFlightLayer, flightDetails} from '../src/flight-layer.js';
import {planFlightDay,checkFlightDay} from '../src/flight-plan.js';

const fixture=name=>JSON.parse(readFileSync(new URL('./fixtures/'+name+'.json',import.meta.url)));
const schedule=fixture('flights'), airfields=fixture('flight-network');
const block={schedule,options:{runway:'18'}};

test('a clock seek traverses both halves of a turn and one parked pose',()=>{
  const service=compileService(block,airfields);
  const trip=service.trips[0],p={};
  assert.equal(service.trips.length,9);
  const m=trip.sample(43500,p);
  assert.equal(p.phase,'parked');
  assert.equal(p.speed,0);
  assert.equal(p.heading,Math.PI/2);
  const frame=airframes[m.type];
  assert.ok(Math.abs(p.x+(.5-frame.noseGear)*frame.length-m.stand.stop[0])<1e-5);
  assert.equal(p.z,m.stand.stop[1]);
  const first={...p};
  trip.sample(44160,p);
  assert.equal(p.phase,'climb');
  trip.sample(43500,p);
  assert.deepEqual(p,first);
  trip.sample(40700,p);
  assert.equal(p.phase,'final');
  assert.match(flightDetails(m).join(' '),/QA101.*BCS3.*To ZZQA.*12:15.*Modelled/);
});

test('same minute bank, midnight clearance and true offline weekly source slots',()=>{
  const rows=[0,565,565,565,565,1439].map((minute,i)=>({...schedule.flights[i],minute,weekday:0}));
  const weekly={...schedule,flights:rows,date:undefined,fields:{type:{status:'Observed'}}};
  const options={date:schedule.date,intervalSeconds:120};
  const plan=planFlightDay(weekly,airfields.airfields[0],options);
  assert.deepEqual(plan.movements.map(m=>m.time),[0,33471,33591,34167,34330,86340]);
  assert.ok(checkFlightDay(weekly,plan,options));
  plan.movements[0].direction='departure';
  assert.throws(()=>checkFlightDay(weekly,plan,options),/Source flight differs/);
  const service=compileService({schedule:weekly,options},airfields);
  assert.equal(service.plan.movements.length,6);
});

test('mixed aircraft use one bounded body buffer and one light draw, with stable pose storage',()=>{
  const scene=new T.Scene(),camera=new T.PerspectiveCamera(54,1,.5,20000);
  camera.position.set(200,850,0);camera.lookAt(200,0,0);
  const layer=createFlightLayer({scene,block,airfields,profile:{name:'low'},atlas:()=>new T.Texture()});
  layer.frame(camera,43500,false);
  const body=scene.getObjectByName('Scheduled aircraft');
  const g=body.geometry;
  assert.equal(layer.stats().visible,9);
  assert.equal(body.parent.children.length,2);
  const live=g.index.array.subarray(0,g.drawRange.count);
  assert.equal(new Set(Array.from(live,i=>g.attributes.flightIndex.getX(i))).size,9);
  layer.frame(camera,43501,true);
  assert.equal(body.geometry,g);
  layer.frame(camera,3600,true);
  assert.equal(body.visible,false);
  layer.frame(camera,43500,false);
  assert.equal(layer.stats().visible,9);
  layer.dispose();
  assert.equal(scene.children.length,0);
});

test('unusable exits and disconnected stands do not get assigned',()=>{
  const airport=structuredClone(airfields.airfields[0]);
  airport.stands[0].connected=false;
  airport.exits.unshift({...airport.exits[0],node:0,kind:'rapid',usable:false});
  const m=planFlightDay(schedule,airport,block.options).movements[0];
  assert.notEqual(m.stand.id,'S1');
  assert.equal(m.exit.node,1);
});

test('a straight rollout does not swerve at a north-south heading',()=>{
  const trip=compileService(block,airfields).trips.at(-1),p={};
  for(let t=43200;t<43240;t+=.1) {
    trip.sample(t,p);
    assert.ok(Math.abs(p.x)<.001);
  }
});

test('strict service rejects missing legs and routes stand overflow away from the runway',()=>{
  const field=structuredClone(airfields);
  field.airfields[0].stands=[];
  const flights=[{minute:420,direction:'arrival',type:'A320'},
    {minute:520,direction:'departure',type:'A320'}];
  const service=compileService({...block,schedule:{...schedule,flights}},field);
  assert.equal(service.trips.length,2);
  for(const trip of service.trips) {
    assert.equal(trip.m.overflow,'Synthetic remote parking');
    const p={};
    trip.sample(trip.arrival?trip.end:trip.start,p);
    assert.ok(Math.abs(p.x)>400);
    assert.equal(p.speed,0);
  }
  flights.push({minute:480,direction:'departure',type:'R44'});
  assert.throws(()=>compileService({...block,schedule:{...schedule,flights}},field),/dropped/);
});

test('the card identifies an unsupported type and its substitute',()=>{
  const flights=[{minute:420,direction:'arrival',type:'ZZ99'}];
  const {plan}=compileService({...block,schedule:{...schedule,flights}},airfields);
  assert.match(flightDetails(plan.movements[0]).join(' '),/ZZ99.*A320/);
});

test('the aircraft view extends beyond a short city far plane without changing it',()=>{
  const scene=new T.Scene(),camera=new T.PerspectiveCamera(54,1,.5,200);
  camera.position.set(200,850,0);camera.lookAt(200,0,0);
  const old=camera.projectionMatrix.clone();
  const layer=createFlightLayer({scene,block,airfields,elevation:()=>12,atlas:()=>new T.Texture()});
  layer.frame(camera,43500,true);
  assert.equal(layer.stats().visible,9);
  assert.ok(layer.stats().aircraft.every(p=>p.y===12));
  assert.equal(camera.far,200);
  assert.ok(camera.projectionMatrix.equals(old));
  layer.dispose();
});

test('mapped taxi routes resolve conflicts without moving runway reservations', async () => {
  const {flightNetwork}=await import('../src/flight-frame.js');
  const {compileDay}=await import('../src/flight-service.js');
  const source=JSON.parse(readFileSync(new URL('../../tests/fixtures/airfield-network-vectors.json',import.meta.url)));
  const field=flightNetwork(source.block,'APRN');
  const flights={
    version:1,airport:'APRN',date:'2026-12-21',timeZone:'UTC',
    flights:[
      {minute:720,direction:'arrival',type:'C172',stand:'w125'},
      {minute:720,direction:'departure',type:'C172',stand:'w120'},
      {minute:723,direction:'departure',type:'C172',stand:'w122'},
    ],
  };
  for (const [runway,action,lastMinute] of [['09','Release early',723],['27','Wait on taxiway',725]]) {
    const options={runway};
    flights.flights[2].minute=lastMinute;
    const planned=planFlightDay(flights,field,options);
    const {plan,trips}=compileDay(flights,field,options);
    assert.deepEqual(plan.movements.map(m=>m.runwayOccupancy),planned.movements.map(m=>m.runwayOccupancy));
    assert.ok(plan.issues.some(i=>i.kind==='taxi resequenced' && i.action===action));
    assert.ok(!plan.issues.some(i=>i.kind==='taxi conflict'));
    for (const a of trips) for (const b of trips) {
      if (a.m.sourceIndex>=b.m.sourceIndex) continue;
      const p={},q={};
      const end=Math.min(a.ground.end,b.ground.end);
      for(let t=Math.max(a.ground.start,b.ground.start);t<end;t+=.25) {
        a.ground.sample(t,p); b.ground.sample(t,q);
        assert.ok(Math.hypot(p.x-q.x,p.z-q.z)>5);
      }
    }
  }
});

test('aircraft details distinguish predicted and confirmed delays from modelled runway times',()=>{
  const m=compileService(block,airfields).plan.movements[0];
  const info={scheduled:'2026-02-02T23:55',event:'2026-02-03T00:12',delayMinutes:17,
    updatedAt:Date.parse('2026-02-02T23:50:00Z'),source:'Test airport',zone:'UTC',code:'EXP'};
  for(const [kind,label] of [['estimated','Est.'],['actual','Actual']]) {
    const lines=flightDetails({...m,boardInfo:{...info,kind}}).join(' ');
    assert.ok(lines.includes('Scheduled 23:55 local · '+label+' 02-03 00:12 · 17 min late'));
    assert.match(lines,/Test airport · Status updated 23:50/);
    assert.ok(lines.includes('Modelled'));
  }
});
