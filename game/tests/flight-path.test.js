// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {createFlightPath, flightSpeedStatus, flightSpeeds, arrivalFinalSeconds, flightMinRunway} from '../src/flight-path.js';
import {flightAirframe} from '../src/flight-speeds.js';

const rad = Math.PI / 180;
const near = (a, b, tol = 1e-5) => assert.ok(Math.abs(a-b) < tol, `${a} vs ${b}`);
const angle = (a, b) => Math.abs(Math.atan2(Math.sin(a-b), Math.cos(a-b)));
function fixture(reverse = false) {
  const ends = [
    {designator: '09', threshold: [100, 200], heading_deg: 90, elevation_m: 120},
    {designator: '27', threshold: [2700, 200], heading_deg: 270, elevation_m: 126}
  ];
  const runway = {length_m: 2600, width_m: 45, ends};
  const field = {nodes: reverse ? [[700, 160], [2640, 160]] : [[2100, 240], [160, 240]]};
  return {runway, end: ends[reverse ? 1 : 0], field, exit: {node: 0}, hold: {node: 1}};
}
function path(direction, reverse = false, bearing = null, type = 'A320') {
  const {field, ...records} = fixture(reverse);
  return createFlightPath({direction, time: 43200, type, otherBearing: bearing, ...records}, field);
}
function sample(p, t) {
  const out = {};
  assert.equal(p.sample(t, out), out);
  return out;
}
function distance(a, b) {
  return Math.hypot(a.x-b.x, a.y-b.y, a.z-b.z);
}

test('arrival touches down at the scheduled time and exits on the specified node', () => {
  for (const reverse of [false, true]) {
    const p = path('arrival', reverse, 30);
    const f = fixture(reverse);
    const touchdown = sample(p, 43200);
    const frame=flightAirframe('A320'), pivot=(frame.mainGear-.5)*frame.length;
    near(touchdown.y, f.end.elevation_m + (reverse ? -1 : 1)*6*300/2600 + pivot*Math.sin(5*rad));
    near(touchdown.speed, flightSpeeds('A320').touchdown);
    assert.equal(touchdown.gear, 1);
    assert.equal(touchdown.landing, true);
    const end = sample(p, p.end);
    near(end.x, f.field.nodes[0][0]);
    near(end.z, f.field.nodes[0][1]);
    near(end.speed, 5);
    assert.equal(end.strobe, false);
    assert.deepEqual(sample(p, p.end+999), end);
    assert.deepEqual(sample(p, p.start-999), sample(p, p.start));
  }
});

test('departure starts at the hold and starts its takeoff roll at the scheduled time', () => {
  for (const reverse of [false, true]) {
    const p = path('departure', reverse, 240);
    const f = fixture(reverse), start = sample(p, p.start), roll = sample(p, 43200);
    near(start.x, f.field.nodes[1][0]);
    near(start.z, f.field.nodes[1][1]);
    near(start.speed, 0);
    near(roll.speed, 4.5);
    assert.ok(['lineup', 'takeoff-roll'].includes(roll.phase));
    assert.equal(sample(p, 43201).phase, 'takeoff-roll');
    const end = sample(p, p.end);
    assert.equal(end.phase, 'turn');
    assert.equal(end.gear, 0);
    assert.equal(end.beacon, true);
    assert.equal(end.nav, true);
  }
});

test('3 degree final, speed estimates and type-dependent rotation', () => {
  const p = path('arrival');
  let last, first;
  for (let t = 43200-200; t < 43200; t += .1) {
    const s = sample(p, t);
    if (s.phase === 'final') {
      first ??= s;
      last = s;
    }
  }
  assert.ok(first && last);
  near((first.y-last.y)/(last.x-first.x), Math.tan(3*rad), 1e-7);
  assert.ok(first.y > 500);
  assert.equal(flightSpeedStatus, 'Estimated');
  const small = path('arrival', false, null, 'C172');
  assert.ok(sample(small, 43200).speed < sample(p, 43200).speed);
});

test('type aliases use shared model families and rotorcraft cannot enter a runway path', () => {
  for (const [alias, model] of [['A20N','A320S'], ['A21N','A321S'], ['AT72','AT76'],
    ['E175','E190'], ['Q400','DH8D'], ['B38M','B38M']]) {
    assert.deepEqual(flightSpeeds(alias), flightSpeeds(model));
    assert.equal(flightAirframe(alias), flightAirframe(model));
    assert.equal(arrivalFinalSeconds(alias), arrivalFinalSeconds(model));
  }
  assert.equal(flightSpeeds('A19N'),flightSpeeds('A319'));
  assert.equal(flightSpeeds('A21N'),flightSpeeds('A321'));
  assert.ok(flightSpeeds('A21N').rotation>flightSpeeds('A20N').rotation);
  assert.ok(flightSpeeds('AT72').approach < 57);
  assert.ok(flightSpeeds('A333').approach < 73);
  assert.ok(flightSpeeds('B789').approach > flightSpeeds('A333').approach);
  assert.ok(flightMinRunway('A333') > flightMinRunway('AT72'));
  for (const type of ['R44','EC135','EC45','H2T']) {
    assert.equal(flightSpeeds(type), null);
    assert.throws(() => path('arrival',false,null,type), /Rotorcraft/);
  }
});

test('gear moves continuously and initial climb holds speed until 900 metres', () => {
  const p=path('departure');
  let lift, prev;
  for(let t=43200;t<43400;t+=.1) {
    const s=sample(p,t);
    if(s.phase==='climb' && lift===undefined) lift=t;
    if(lift!==undefined && s.y-s.ground<890) assert.ok(s.speed<=flightSpeeds('A320').initialClimb+.01);
    if(prev) assert.ok(Math.abs(s.gear-prev.gear)<.06);
    prev=s;
  }
  assert.ok(lift!==undefined);
  assert.equal(sample(p,lift+2).gear,1);
  assert.equal(sample(p,lift+7).gear,0);
  const arrival=path('arrival');
  let partial=false, up=false, down=false;
  for(let t=arrival.start;t<43200;t+=.5) {
    const {gear}=sample(arrival,t);
    up ||= gear===0; down ||= gear===1; partial ||= gear>0 && gear<1;
  }
  assert.ok(up && down && partial);
});

test('runway exit follows the provided tangent and stays centred until the turnout', () => {
  const {field,...records}=fixture();
  const p=createFlightPath({direction:'arrival',time:43200,type:'A320',exitTangent:120*rad,exitSpeed:8,...records},field);
  const end=sample(p,p.end);
  near(end.x,field.nodes[0][0]);
  near(end.z,field.nodes[0][1]);
  near(end.speed,8);
  assert.ok(angle(end.heading,120*rad)<1e-6);
  const earlier=sample(p,43200+10);
  near(earlier.z,200,0.01);
});

test('dense random-access sampling is finite and continuous in position, heading and speed', () => {
  for (const direction of ['arrival', 'departure']) {
    for (const reverse of [false, true]) {
      for (const bearing of [null, 0, 90, 180, 270]) {
        const p = path(direction, reverse, bearing);
        const dt = .025;
        let prev = sample(p, p.start);
        for (let t = p.start+dt; t <= p.end; t += dt) {
          const curr = sample(p, t);
          for (const key of ['x','y','z','heading','pitch','bank','speed']) assert.ok(Number.isFinite(curr[key]), key);
          assert.ok(distance(prev, curr) < 4, `${direction} position ${distance(prev,curr)} at ${t}`);
          assert.ok(angle(prev.heading, curr.heading) < .15, `${direction} heading at ${t}`);
          assert.ok(Math.abs(prev.speed-curr.speed) < .5, `${direction} speed at ${t}`);
          assert.ok(Math.abs(curr.bank) <= 25*rad);
          prev = curr;
        }
        const t = (p.start+p.end)/2;
        const expected = sample(p, t);
        sample(p, p.end);
        assert.deepEqual(sample(p, t), expected);
      }
    }
  }
});

test('all fixed-wing meshes clear the pavement when rotating on their main axle',async()=>{
  const {airframes}=await import('../src/airframes.js');
  const {airframeGeometry}=await import('../src/aircraft-geometry.js');
  for(const a of Object.values(airframes)) {
    if(a.mount==='rotor') continue;
    const departure=path('departure',false,null,a.type);
    const lift=43200+(flightSpeeds(a.type).rotation-4.5)/2+2;
    const p=sample(departure,lift);
    const pivot=(a.mainGear-.5)*a.length;
    near(p.y-p.ground,pivot*Math.sin(p.pitch),.002);
    for(const level of ['near','mid','far']) {
      const g=airframeGeometry(a,level),{gear,position}=g.attributes;
      let clearance=Infinity;
      for(let i=0;i<position.count;i++) {
        if(gear.getX(i) || position.getX(i)<=pivot) continue;
        clearance=Math.min(clearance,p.y-p.ground+position.getY(i)*Math.cos(p.pitch)-position.getX(i)*Math.sin(p.pitch));
      }
      assert.ok(clearance>.1,a.type+' '+level+' clearance '+clearance);
      g.dispose();
    }
  }
});

test('mapped line-up follows the lead-on, with a shorter roll for reduced takeoff speeds', async () => {
  const {poseAt} = await import('../src/airfield-network.js');
  const end={designator:'09',threshold:[0,0],end:[0,0],heading_deg:90,elevation_m:0};
  const runway={id:'w1',ref:'09/27',length_m:1800,ends:[end,
    {designator:'27',threshold:[1800,0],end:[1800,0],heading_deg:270}]};
  const nodes=[[0,0],[120,0],[1800,0],[80,70]];
  const hold={node:3,distance_m:80};
  const arc=[[80,70]];
  for(let i=0;i<=16;i++) arc.push([120-40*Math.cos(i*Math.PI/32),40-40*Math.sin(i*Math.PI/32)]);
  const flat=Float64Array.from(arc.flat());
  const route={flat,length:30+20*Math.PI};
  const network={nodes,edges:[[0,1,'runway',runway.ref],[1,2,'runway',runway.ref]],
    route(from,to){return to.node===1?route:null;},poseAt};
  const movement={direction:'departure',time:43200,type:'A320',runway,end,hold};
  const standard=createFlightPath(movement,network,network);
  const reduced=createFlightPath({...movement,takeoffSpeeds:{rotation:65,initialClimb:75,climb:110}},network,network);
  const p=sample(reduced,reduced.start);
  near(p.x,80); near(p.z,70); near(p.heading,0); near(p.speed,0);
  const roll=sample(reduced,43200);
  near(roll.x,120); near(roll.z,0); near(roll.heading,Math.PI/2);
  let last=p;
  for(let t=reduced.start+.05;t<43200;t+=.05) {
    const v=sample(reduced,t);
    if(v.z>40) near(v.x,80);
    else assert.ok(Math.abs(Math.hypot(v.x-120,v.z-40)-40)<.1);
    assert.ok(angle(v.heading,last.heading)<15*rad*.05);
    last=v;
  }
  assert.ok(reduced.runwayEnd < standard.runwayEnd);
  assert.ok(sample(reduced,reduced.runwayEnd).x+200<sample(standard,standard.runwayEnd).x);
});

test('mapped lead-off clears the runway and follows the selected edge', async () => {
  const {poseAt} = await import('../src/airfield-network.js');
  const {runway,end}=fixture();
  runway.ref='09/27';
  const exit={node:1,kind:'rapid',angle_deg:0,ref:'A'};
  const nodes=[[100,200],[1600,200],[2700,200],[1700,242]];
  const geometry=[1600,200,1630,201,1658,210,1680,225,1700,242];
  const mapped={flat:Float64Array.from(geometry),length:110,edges:[2]};
  const network={nodes,poseAt,edges:[[0,1,'runway',runway.ref],[1,2,'runway',runway.ref],[1,3,'taxiway','A']],
    route(from,to){return to.node===3?mapped:null;}};
  const p=createFlightPath({direction:'arrival',time:43200,type:'A320',exitSpeed:25,exit,runway,end},network,network);
  assert.equal(p.runwayStart,43200);
  assert.equal(p.runwayEnd,p.end);
  assert.equal(p.exitNode,3);
  near(p.approachGate(35000),p.start);
  near(Math.hypot(sample(p,p.approachGate(24000)).x-end.threshold[0],sample(p,p.approachGate(24000)).z-end.threshold[1]),24000,.1);
  const clear=sample(p,p.end);
  near(clear.x,1700); near(clear.z,242);
  assert.ok(clear.speed<=8+1e-6);
  let peak=0;
  for(let t=43200;t<=p.end;t+=.05) {
    const s=sample(p,t);
    if(s.phase==='exit') peak=Math.max(peak,s.speed);
    if(s.x<1600) near(s.z,200,.01);
  }
  assert.ok(peak>8 && peak<=25);
});
