import assert from 'node:assert/strict';
import test from 'node:test';
import {approachConflict,bodyOverlap,clearAdvance,collisionIndex,connectorExit,connectorPose,crossingClaimBlocked,junctionBlocked,junctionBodies,longitudinalObstacle,movementSweep,privateAdvance,privateBody,scheduledBodies,sweptBusIndex} from '../src/traffic-collisions.js';
import {createDrivers} from '../src/traffic-drivers.js';
import {buildNetwork} from '../src/traffic-network.js';

function straight(id, x,z, dx=1,dz=0,offsetM=0) {
  return {id,offsetM,length:64,parts:[{x,z,dx,dz,length:64,at:0}]};
}
const box=(x,z,dx=1,dz=0,length=12,width=2.55,layer=0)=>({id:'bus',part:0,x,z,dx,dz,length,width,layer});

test('planar body checks distinguish grade, parallel clearance, and an angled straddling bus',()=>{
  const car={...box(0,0,1,0,4.6,1.8),id:'car'};
  assert.equal(bodyOverlap(car,box(0,3)),0);
  assert.equal(bodyOverlap(car,box(0,0,1,0,12,2.55,1)),0);
  assert.ok(bodyOverlap(car,box(0,3,.8,.6))>0);
});

test('an articulated rear can block another lane without a longitudinal map match',()=>{
  const footprints=[box(8,3),box(1,.7,.98,.199,7,2.55)];
  const rows=[{id:'reported-off-lane',busId:'one',lane:null,footprints}];
  const bodies=scheduledBodies(rows,{});
  assert.equal(bodies.length,2);
  const driver={id:'driver',lane:straight('general',-20,0),m:12,length:4.6,width:1.8};
  const available=clearAdvance(driver,14,.5,sweptBusIndex(bodies,bodies),collisionIndex());
  assert.ok(available>=0 && available<6);
  assert.equal(bodyOverlap(privateBody(driver,driver.m+available,.5),bodies[1]),0);
});

test('a bus crossing between sampled centres blocks the swept vehicle corridor',()=>{
  const a=box(0,-12,0,1),b=box(0,12,0,1);
  const car={id:'driver',lane:straight('general',-40,0),m:32,length:4.6,width:1.8};
  assert.equal(bodyOverlap(privateBody(car,40,.5),a),0);
  assert.equal(bodyOverlap(privateBody(car,40,.5),b),0);
  const clear=clearAdvance(car,16,.5,sweptBusIndex([a],[b]),collisionIndex());
  assert.ok(clear>0 && clear<5);
});

test('private lane change freezes lateral interpolation when the swept bus takes the gap',()=>{
  const source=straight('source',0,-3.3),target=straight('target',0,0);
  const car={id:'driver',lane:target,m:30,length:4.6,width:1.8,changing:{from:{...source,offsetM:-3.3},start:0}};
  const bus=box(30,.45,1,0);
  const before=privateBody(car,car.m,2);
  const grid=sweptBusIndex([bus],[bus]);
  const clear=clearAdvance(car,0,2.5,grid,collisionIndex());
  const after=privateBody(car,car.m,2.5);
  assert.equal(clear,0);
  assert.equal(car.changing.blocked,.5);
  assert.deepEqual(before,after);
});

test('simulated cars stop short of a stationary bus even when it is on a different lane',()=>{
  const xy=(x,z)=>[x/111320,-z/111132];
  const raw={bbox:[-.002,-.002,.002,.002],lanes:[
    {id:'private',way:1,from:1,to:2,coordinates:[xy(0,0),xy(135,0)],speedKph:50,highway:'primary'},
    {id:'bus',way:2,from:3,to:4,coordinates:[xy(0,4),xy(135,4)],speedKph:40,highway:'busway',transit:true},
  ],movements:[],turnRestrictions:[],crossings:[],controls:[]};
  const profile={weekly:Array.from({length:7},()=>Array(24).fill(.75))};
  const net=buildNetwork(raw,profile,'2026-12-04');
  const [x,z]=net.project(xy(60,0));
  const obstacle=box(x,z+.6);
  const drivers=createDrivers(net,()=>[{id:'bus',lane:net.lanes.get('bus'),m:60,length:12,speed:0,
    footprints:[obstacle]}]);
  let stopped=0;
  for(let t=0;t<45;t+=.25)for(const car of drivers.poses(xy(50,0),110,t,99)){
    const [px,pz]=net.project(car.xy);
    assert.ok(bodyOverlap({...car,x:px,z:pz,layer:0},obstacle)<.003,'car overlaps stopped bus');
    if(car.m<60 && car.m>40 && car.speed<.3)stopped++;
  }
  assert.ok(stopped>5);
});

test('fast bus yields to private car, holds its exact position and finishes after the nominal trip',async()=>{
  const {createTransitMotion}=await import('../src/traffic-transit-motion.js');
  const scheduled=t=>{
    if(t<0 || t>=5)return [];
    return [{id:'bus',lane:null,footprints:[box(t*18,0)],speed:18,
      pose:{xy:[t*18,0,0],meter:t*18,offset:0,speed:18,braking:false,indicator:null}}];
  };
  scheduled.forTrip=(id,t)=>id==='bus'?scheduled(t):[];
  const motion=createTransitMotion(scheduled,{}), queued=collisionIndex(), clear=collisionIndex();
  const stopped={...box(35,0,1,0,4.6,1.8),id:'queued'};
  queued.add(stopped);motion.seed(0);
  for(let t=.5;t<=3;t+=.5){
    motion.advance(t,queued);
    assert.equal(bodyOverlap(motion.bodies()[0],stopped),0);
  }
  const held=motion.frame().poses.get('bus');
  assert.ok(held.holding && held.braking);
  assert.equal(held.speed,0);
  assert.ok(held.meter>20 && held.meter<27);
  const saved=motion.snapshot();
  motion.advance(3.5,clear);
  const resumed=motion.frame().poses.get('bus');
  assert.ok(resumed.meter>held.meter && resumed.meter<=held.meter+.150);
  assert.ok(resumed.speed<=.6);
  assert.equal(resumed.holding,false);
  motion.restore(3,saved);
  motion.advance(3.5,clear);
  assert.deepEqual(motion.frame().poses.get('bus'),resumed);
  for(let t=4;t<=5.5;t+=.5)motion.advance(t,clear);
  assert.ok(motion.frame().poses.get('bus').elapsedDelay>1);
});

test('service and static display feed shared transit overrides through the real worker snapshots',async()=>{
  const {createTrafficState}=await import('../src/traffic-sim.js');
  const {serviceIndex}=await import('../src/transit-service.js');
  const xy=(x,z)=>[x/111320,-z/111132];
  const raw={bbox:[-.002,-.002,.002,.002],lanes:[
    {id:'shared',way:1,from:1,to:2,coordinates:[xy(0,0),xy(135,0)],speedKph:50,highway:'primary'},
  ],movements:[],turnRestrictions:[],crossings:[],controls:[]};
  const profile={weekly:Array.from({length:7},()=>Array(24).fill(0))};
  const service={date:'2026-12-04',trips:[['service','1','bus','Terminal',0,[0,0,20,20]]],
    shapes:{shape:[xy(0,0).concat(0),xy(135,0).concat(135)]},
    patterns:[{shape:'shape',stops:['a','b'],matches:[[0,0],[135,0]]}]};
  const models=[{body:'transit',length:12,width:2.55}];
  let worker,workerSide;
  const previousSelf=globalThis.self;
  globalThis.self={postMessage(packet){worker.onmessage({data:structuredClone(packet)});}};
  const settle=async test=>{for(let i=0;i<200 && !test();i++)await new Promise(resolve=>setTimeout(resolve,0));};
  try {
    await import('../src/traffic-worker.js?held-bus-test');
    workerSide=globalThis.self;
    worker={postMessage(packet){workerSide.onmessage({data:structuredClone(packet)});}};
    const sim=createTrafficState(raw,profile,service.date,worker);
    worker.postMessage({type:'init',raw,profile,date:service.date});
    sim.attachService(service,models);
    const [x,z]=sim.net.project(xy(65,0));
    sim.setDisplayBodies([[{...box(x,z),id:'parked',speed:0}]]);
    sim.request(18);
    await settle(()=>sim.transitPose('service',18)?.holding);
    const frame=sim.transitFrame, pose=sim.transitPose('service',18);
    assert.ok(frame.poses instanceof Map);
    assert.ok(frame.poses.has('service'));
    // The worker holds the bus behind the parked body: the snapshot carries the delay, the plan the position.
    assert.equal(pose.holding,true);
    assert.equal(pose.speed,0);
    assert.ok(pose.elapsedDelay>0);
    const state=serviceIndex(service,sim,models).state(service.trips[0],sim.displayTime(null,18)-pose.elapsedDelay);
    assert.ok(state.meter>40 && state.meter<54,'held behind the parked body at '+state.meter);
    sim.request(22);
    await settle(()=>sim.sampledSeconds>=22);
    assert.ok(sim.transitFrame.poses.has('service'),'late bus remains beyond scheduled arrival');
  } finally{
    globalThis.self=previousSelf;
  }
});

test('a late bus retains its own progress across a gap in road coverage',async()=>{
  const {createTransitMotion}=await import('../src/traffic-transit-motion.js');
  const pose=t=>t>=0 && t<8?{xy:[t*10,0,0],meter:t*10,offset:0,speed:10,braking:false,indicator:null}:null;
  const scheduled=t=>{
    const nominal=pose(t);
    return nominal && (t<3 || t>=4)?[{id:'bus',lane:null,pose:nominal,speed:10,
      footprints:[box(nominal.meter,0)]}]:[];
  };
  scheduled.forTrip=(id,t)=>id==='bus'?scheduled(t):[];
  scheduled.poseForTrip=(id,t)=>id==='bus'?pose(t):null;
  const motion=createTransitMotion(scheduled,{}), queued=collisionIndex(), clear=collisionIndex();
  queued.add({...box(20,0,1,0,4.6,1.8),id:'queued'});
  motion.seed(0);
  for(let t=.5;t<=3;t+=.5)motion.advance(t,queued);
  const original=motion.frame().poses.get('bus');
  assert.ok(original.holding && original.elapsedDelay>1);
  let offNetwork=0,previousMeter=original.meter;
  for(let t=3.5;t<=13;t+=.5){
    motion.advance(t,clear);
    const current=motion.frame().poses.get('bus');
    assert.ok(current && current.elapsedDelay>=original.elapsedDelay-.01);
    assert.ok(current.meter>=previousMeter && current.meter<=previousMeter+5.001);
    previousMeter=current.meter;
    if(!motion.rows().length)offNetwork++;
  }
  assert.ok(offNetwork>=1);
});

test('warm start queues a newly seen bus behind an occupied dwell position',async()=>{
  const {createTransitMotion}=await import('../src/traffic-transit-motion.js');
  const followerMeter=t=>t<0?Math.min(50+t,20):50;
  const row=(id,meters)=>({id,lane:null,footprints:[box(meters,0)],speed:0,
    pose:{xy:[meters,0,0],meter:meters,offset:0,speed:0,indicator:null,braking:true}});
  const scheduled=t=>[row('leading',50),row('following',followerMeter(t))];
  scheduled.forTrip=(id,t)=>scheduled(t).filter(r=>r.id===id);
  const motion=createTransitMotion(scheduled,{});motion.seed(0);
  const state=motion.frame().poses.get('following');
  assert.equal(state.hidden,undefined);
  assert.ok(state.elapsedDelay>0 && state.meter<38);
  assert.equal(bodyOverlap(...motion.bodies()),0);
});

test('a late bus respects the signal at actual passage time',async()=>{
  const {createTransitMotion}=await import('../src/traffic-transit-motion.js');
  const lane={...straight('approach',0,0),length:30,signal:{id:'junction'},crossings:[]};
  const net={unproject:(x,z)=>[x,z],snap:xy=>({lane,m:xy[0]}),lamp:(_lane,t)=>t<14?'red':'green'};
  const schedule=t=>t<0||t>15?[]:[{id:'bus',lane:null,footprints:[box(t*8,0)],speed:8,
    pose:{xy:[t*8,0,0],meter:t*8,offset:0,speed:8,braking:false}}];
  schedule.forTrip=(id,t)=>id==='bus'?schedule(t):[];
  const blockers=collisionIndex(),clear=collisionIndex(), motion=createTransitMotion(schedule,net);
  blockers.add({...box(18,0,1,0,4.6,1.8),id:'queued'});
  motion.seed(0);
  for(let t=.5;t<=3;t+=.5)motion.advance(t,blockers);
  for(let t=3.5;t<=13.5;t+=.5)motion.advance(t,clear);
  const atRed=motion.frame().poses.get('bus');
  assert.ok(atRed.holding && atRed.meter<=23.5,JSON.stringify(atRed));
  for(let t=14;t<=18;t+=.5)motion.advance(t,clear);
  assert.ok(motion.frame().poses.get('bus').meter>atRed.meter+4);
});

test('side and crossing occupancy does not act as a same-direction following leader',()=>{
  const lane=straight('lane',0,0);
  const row={m:30,footprints:[box(30,2.5)]};
  assert.equal(longitudinalObstacle(row,lane,1.8),false);
  assert.equal(longitudinalObstacle(row,lane,3),true);
  assert.equal(longitudinalObstacle({m:30,footprints:[box(30,0,0,1)]},lane,3),false);
});

test('offsided right-turn connector clears the unshifted shared-node path',()=>{
  const approach=straight('right',-64,0,1,0,3.2);
  const exit=straight('bend',0,0,Math.sqrt(.75),.5);
  assert.ok(connectorExit(approach,exit)>=8);
  for(let m=-2;m<5;m+=.2){
    assert.ok(connectorPose(approach,exit,m).z>3,
      'car follows the right-hand approach rather than sweeping into the through lane');
  }
});

test('persistent stand-off may creep through real clearance without penetrating either body',async()=>{
  const {createTransitMotion}=await import('../src/traffic-transit-motion.js');
  const scheduled=t=>t<0||t>60?[]:[{id:'bus',lane:null,footprints:[box(t*4,0)],speed:4,
    pose:{xy:[t*4,0,0],meter:t*4,offset:0,speed:4,braking:false}}];
  scheduled.forTrip=(id,t)=>id==='bus'?scheduled(t):[];
  const blocker={...box(20,2.22,1,0,4.6,1.8),id:'queued'};
  const obstacles=collisionIndex();obstacles.add(blocker);
  const motion=createTransitMotion(scheduled,{});motion.seed(0);
  let crept=0;
  for(let t=.5;t<=36;t+=.5){
    motion.advance(t,obstacles);
    const bus=motion.bodies()[0];
    assert.equal(bodyOverlap(bus,blocker,0),0);
    if(bodyOverlap(bus,blocker)>0){
      assert.ok(motion.frame().poses.get('bus').speed<=.501);
      crept++;
    }
  }
  assert.ok(crept>0);
  assert.ok(motion.frame().poses.get('bus').meter>20);
});

test('a bus yields before cutting across the reserved exit of a committed car',async()=>{
  const {sweptBusClearance}=await import('../src/traffic-transit-motion.js');
  const approach={...straight('road',-64,0),way:1};
  const exit={...straight('down',0,0,0,1),way:2};
  const car={id:'private',lane:approach,next:{lane:exit,turn:'right'},m:61,length:4.6,width:1.8};
  const carNow=privateBody(car,car.m,0);
  const old=box(12,6,-1,0),next=box(5,6,-1,0);
  assert.equal(bodyOverlap(carNow,next),0,'instant front car is short of bus path');
  const clear=collisionIndex(), reserved=collisionIndex();
  for(const envelope of junctionBodies(car,0))reserved.add(envelope);
  assert.ok(sweptBusClearance([old],[next],clear,reserved)<1,'bus holds before trapping the turn');
  assert.equal(sweptBusClearance([old],[next],clear,clear),1,'release after car rear clears the corridor');
  const pending=sweptBusIndex([old],[old],[next]);
  assert.ok(junctionBlocked(car,0,pending),'approaching car detects the bus movement before committing');
});


test('future crossing is visible beyond a simple OSM lane split',()=>{
  const entry={...straight('entry',-12,0),length:12}, link=straight('link',0,0);
  const car={id:'driver',lane:entry,m:3,next:{lane:link,turn:'through'},length:4.6,width:1.8};
  const move=c=>({...c,lane:link,m:0,next:null,connector:{old:entry,turn:'through'}});
  const crossing=collisionIndex();
  crossing.add(box(8,0,0,1));
  assert.equal(approachConflict(car,0,move,10,crossing,new Map()),Infinity);
  assert.ok(approachConflict(car,0,move,25,crossing,new Map())>10);
  const following=box(-20,0,1,0);
  assert.equal(approachConflict({...car,wait:15},0,move,25,crossing,new Map([[following.id,following]])),Infinity,
    'a following bus with a later turn lets its own queue leave');
  const alreadyCrossing={...car,lane:link,m:8,next:null};
  assert.equal(approachConflict(alreadyCrossing,0,move,25,crossing,new Map()),Infinity);
  assert.equal(approachConflict(alreadyCrossing,0,move,25,crossing,new Map(),false),0);
});

test('world-space claims distinguish intersecting OSM connectors, grade and same-lane flow',()=>{
  const car={id:'driver',lane:straight('east',-20,0),m:12,length:4.6,width:1.8};
  const path=[...movementSweep(car,0,()=>null,15)];
  const grid=collisionIndex();
  grid.add({...box(0,0),lane:'east'});
  grid.add({...box(0,0,0,1,12,2.55,1),lane:'north-bridge'});
  assert.equal(crossingClaimBlocked(path,grid),false);
  grid.add({...box(0,0,0,1),lane:'north',occupied:true});
  assert.equal(crossingClaimBlocked(path,grid),true);
  const leaving=[...movementSweep({...car,m:21.25},0,()=>null,15)];
  assert.equal(crossingClaimBlocked(leaving,grid),false);
});


test('a solver step cannot deepen preexisting physical penetration',()=>{
  const lane=straight('lane',-20,0);
  const car={id:'driver',lane,m:21.25,length:4.6,width:1.8};
  const bus=box(0,0,0,1);
  const bodies=sweptBusIndex([bus],[bus]);
  const start=bodyOverlap(privateBody(car,car.m,0),bus,0);
  assert.ok(start>0);
  const advance=clearAdvance(car,3,.5,bodies,collisionIndex());
  assert.equal(advance,3);
  assert.equal(bodyOverlap(privateBody(car,car.m+advance,.5),bus,0),0);
  car.m=18.75;
  assert.ok(bodyOverlap(privateBody(car,car.m,0),bus,0)>0);
  assert.equal(clearAdvance(car,2,.5,bodies,collisionIndex()),0);
});


test('a bridge approach retains both connected road grades only near the ramp mouth',()=>{
  const deck={...straight('deck',-64,0),layer:1,deck:'bridge'};
  const ground={...straight('street',0,0),layer:0};
  const car={id:'driver',lane:deck,m:63,next:{lane:ground,turn:'through'},length:4.6,width:1.8};
  const bus=box(0,0);
  assert.ok(bodyOverlap(privateBody(car,63,0),bus,0)>0);
  const crossingBelow=box(-16,0,0,1);
  assert.equal(bodyOverlap(privateBody(car,48,0),crossingBelow,0),0);
  const afterRamp={...car,lane:ground,m:1,next:null,connector:{old:deck,turn:'through'}};
  assert.ok(bodyOverlap(privateBody(afterRamp,1,0),{...bus,layer:1,deck:'bridge'},0)>0);
});

test('a feeder moves across to its half before meeting oncoming traffic at the node',()=>{
  const feeder=straight('approach',-64,0,1,0,-1.6);
  const target=straight('two-way',0,0,1,0,1.6);
  const driver={id:'a',lane:feeder,next:{lane:target},length:4.6,width:1.84};
  const approaching=privateBody(driver,60,0);
  assert.ok(approaching.z>0 && approaching.z<1.6);
  const other=box(2.3,-1.6,-1,0,4.6,1.84);
  for(let m=58;m<=67;m+=.2)assert.equal(bodyOverlap(privateBody(driver,m,0),other),0);
  const before=privateBody(driver,63.9999,0),after=privateBody(driver,64.0001,0);
  assert.ok(Math.hypot(before.x-after.x,before.z-after.z)<.001);
});

test('opposing tips of a split road keep their separation at the common node',()=>{
  const incoming=straight('short',-5,0);
  incoming.length=incoming.parts[0].length=5;
  const exit=straight('out',0,0,1,0,1.375);
  incoming.next=[{lane:exit}];
  const reverse=straight('return',64,0,-1,0,1.375);
  const leaving=straight('branch',0,0,-1,0,0);
  leaving.length=leaving.parts[0].length=5;
  leaving.incoming=[reverse];
  const car={length:4.7,width:1.88,lane:incoming,next:{lane:exit}};
  const other={length:4.7,width:1.88,lane:reverse,next:{lane:leaving}};
  for(let m=-3;m<=3;m+=.2){
    assert.equal(bodyOverlap(privateBody(car,5+m,0),privateBody(other,64+m,0)),0);
  }
});

test('two-way bends round the inside corner before the centreline node',()=>{
  const approach={...straight('a',-64,0,1,0,1.6),way:1};
  const departure={...straight('b',0,0,.6,.8,1.6),way:1};
  const driver={lane:approach,next:{lane:departure},length:5.35,width:2.02};
  const car=privateBody(driver,62,0);
  assert.ok(car.dz>0 && car.z>1.6);
  assert.equal(bodyOverlap(car,box(2,-.4,-.6,-.8,4.45,1.84),0),0);
});

test('the approach to a shared exit stays in its own queue before the merge',()=>{
  const inner=straight('inner',-64,0),outer=straight('outer',-64,0,1,0,3.2);
  inner.siblings=[outer];
  const exit=straight('exit',0,0,1,0,3.2);
  const a=privateBody({lane:inner,next:{lane:exit},length:4.7,width:1.9},58,0);
  const b=privateBody({lane:outer,next:{lane:exit},length:4.7,width:1.9},58,0);
  assert.equal(a.z,0);
  assert.equal(bodyOverlap(a,b),0);
});

test('a private car waits for crossing traffic and resumes on its own path',()=>{
  const lane=straight('east',0,0),car={id:'driver',lane,m:60,length:4,width:2};
  const grid=collisionIndex();
  grid.add({...box(64,0,0,1,4,2),lane:'north'});
  const advance=privateAdvance(car,4,.5,grid);
  assert.ok(advance>.9 && advance<=1);
  assert.equal(privateAdvance(car,4,.5,collisionIndex()),4);
  const link={...straight('link',64,0),length:1};
  assert.equal(privateAdvance({...car,next:{lane:link}},7,.5,collisionIndex()),4.5);
});
