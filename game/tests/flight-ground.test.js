// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {createGroundPath} from '../src/flight-ground.js';
import {poseAt} from '../src/airfield-network.js';

const stand={id:'S1',stop:[120,-80],heading_deg:90,elevation_m:2};
const exit={node:4}, hold={node:5};
const field={nodes:[[0,0]],elevation_m:2};
const arrival={direction:'arrival',stand,exit}, departure={direction:'departure',stand,hold};
const air=(direction)=>({start:100,end:200,sample(t,out) {
  Object.assign(out,{x:0,y:2,z:0,heading:Math.PI/2,pitch:0,bank:0,
    speed:direction==='arrival'?5:4.5});
  return out;
}});
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-5,a+' != '+b);

test('arrival follows a routed polyline and stops with stand heading',()=>{
  let args;
  const network={route(...a) {args=a; return {points:[[0,0],[80,0],[120,-80]],length:200};}};
  const path=createGroundPath(arrival,field,network,air('arrival'));
  assert.deepEqual(args,[exit,'S1']);
  assert.equal(path.start,200);
  const a={}, b={}, mid={};
  path.sample(path.start,a); path.sample(path.end,b);
  near(a.x,0); near(a.z,0); near(a.speed,5);
  near(b.x,120); near(b.z,-80); near(b.heading,Math.PI/2); near(b.speed,0);
  assert.equal(b.phase,'parked'); assert.equal(b.beacon,false);
  path.sample((path.start+path.end)/2,mid);
  assert.ok(mid.speed>0 && mid.beacon && mid.gear && mid.nav && !mid.strobe);
  for(let t=path.start;t<=path.end;t+=.1) {
    path.sample(t,mid);
    assert.ok([mid.x,mid.y,mid.z,mid.heading,mid.speed].every(Number.isFinite));
  }
});

test('departure reaches the hold at the air path time and speed',()=>{
  let args;
  const network={route(...a) {args=a; return {polyline:[[120,-80],[60,-80],[0,0]]};}};
  const path=createGroundPath(departure,field,network,air('departure'));
  assert.deepEqual(args,['S1',hold]); assert.equal(path.end,100);
  const a={}, b={};
  path.sample(path.start,a); path.sample(path.end,b);
  near(a.x,120); near(a.z,-80); near(a.speed,0); near(a.heading,Math.PI/2);
  near(b.x,0); near(b.z,0); near(b.speed,4.5); near(b.heading,Math.PI/2);
});

test('straight fallback is only used without a network',()=>{
  assert.ok(createGroundPath(arrival,field,null,air('arrival')));
  assert.equal(createGroundPath(arrival,field,{route:()=>null},air('arrival')),null);
  assert.equal(createGroundPath(arrival,field,{route:()=>({points:[[0,0],[NaN,1]]})},air('arrival')),null);
  assert.equal(createGroundPath({...arrival,stand:null},field,null,air('arrival')),null);
  assert.equal(createGroundPath({...departure,hold:null},field,null,air('departure')),null);
});

test('reversed route is oriented from the exit and sample reuses its output',()=>{
  const path=createGroundPath(arrival,field,{route:()=>({points:[[120,-80],[0,0]]})},air('arrival'));
  const out={};
  assert.equal(path.sample(path.start,out),out); near(out.x,0);
  assert.equal(path.sample(path.end+30,out),out); near(out.x,120);
});

test('the network can return packed scene coordinates',()=>{
  const network={route(){return {points:new Float32Array([0,0,80,0,120,-80])};}};
  const path=createGroundPath(arrival,field,network,air('arrival'));
  assert.ok(path.length>150);
  const p=path.sample(path.end,{});
  near(p.x,120);
  near(p.z,-80);
});

const route = (points, length, nodes = [], edges = []) => ({
  flat: Float64Array.from(points.flat()), length, nodes, edges,
});
const angle = (a, b) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

test('mapped corners use the network pose, limit yaw and reach normal taxi speed on the straight',()=>{
  const terminal={...stand,stop:[240,-80]};
  const mapped=route([[0,0],[120,0],[120,-80],[240,-80]],320);
  const network={poseAt,route:()=>mapped};
  const path=createGroundPath({...arrival,stand:terminal},field,network,air('arrival'),14);
  let min=Infinity, max=0, previous;
  const p={};
  for(let t=path.start;t<path.end;t+=.05) {
    path.sample(t,p);
    if(p.z < -15 && p.z > -65) near(p.x,120);
    if(Math.hypot(p.x-120,p.z)<11) min=Math.min(min,p.speed);
    max=Math.max(max,p.speed);
    if(previous !== undefined) assert.ok(angle(previous,p.heading)/.05 < 15*Math.PI/180);
    previous=p.heading;
  }
  assert.ok(min<5 && max>=10);
  path.sample(path.end,p);
  near(p.x+14,240);
});

test('taxi waits at the hold until the scheduled runway clearance',()=>{
  const still={start:100,sample(t,out){air('departure').sample(t,out);out.speed=0;}};
  for(const dwell of [0, 3, 12]) {
    const path=createGroundPath(departure,field,null,still,0,{holdSeconds:dwell});
    assert.equal(path.sample(100-dwell-.1,{}).phase,'taxi');
    if(dwell>0) {
      const p=path.sample(100-dwell/2,{});
      assert.equal(p.phase,'hold');
      near(p.speed,0); near(p.x,0); near(p.z,0);
    }
  }
});

test('pushback drives the stand lead-in tail first, pauses, and follows the pushback route', () => {
  const nose = {id:'P1', stop:[80,100], heading_deg:90};
  const taxi = route([[40,100],[40,30],[0,0]],120);
  const reverse = route([[80,100],[40,100]],40);
  const network = {poseAt, route() { throw new Error('use the pushback route'); },
    pushback(id,to) {
      assert.equal(id,nose.id);
      assert.deepEqual(to,{hold});
      return {...reverse,headingStart:90,headingAfter:0,route:taxi};
    }};
  const still = {start:200,sample(t,out) { return Object.assign(out,
    {x:0,z:0,y:2,heading:Math.atan2(-40,30),speed:0}); }};
  const p = createGroundPath({...departure,stand:nose},field,network,still,10);
  const a = p.sample(p.start+5,{});
  assert.equal(a.phase,'pushback');
  near(a.speed,1.6); near(a.heading,Math.PI/2);
  assert.ok(a.x<70 && a.x>40);
  const pause = p.sample(p.start+21,{});
  assert.equal(pause.phase,'pushback');
  near(pause.speed,0); near(pause.x,40);
  const end = p.sample(p.end,{});
  near(end.x,0); near(end.z,0); near(end.speed,0);
});

test('crossing stops before the runway and waits for the reserved opening', () => {
  const nodes = [[0,80],[0,40],[0,0],[0,-40],[0,-120],[-500,0],[500,0]];
  const edges = [[0,1],[1,2],[2,3],[3,4],[5,2],[2,6]].map(([a,b],i) =>
    [a,b,i<4?'taxiway':'runway',i<4?'A':'09/27',0,0,[]]);
  const mapped = {...route(nodes.slice(0,5),200,[0,1,2,3,4],[0,1,2,3]),crossesRunway:true};
  const network = {nodes,edges,runways:[{id:'east-west',ref:'09/27',width_m:36}],
    holds:[{node:1,runway:'east-west'},{node:3,runway:'east-west'}],poseAt,route:()=>mapped};
  const fly = {end:40,sample(t,out){return Object.assign(out,{x:0,z:80,y:2,heading:0,speed:5});}};
  const distant = {id:'North', stop:[0,-120],heading_deg:0};
  let reserved;
  const p = createGroundPath({...arrival,stand:distant},field,network,fly,0,{
    reserveCrossing(start,end,id) {
      assert.equal(id,'east-west');
      reserved={start,end};
      return start+10;
    }});
  const waiting = p.sample(reserved.start+5,{});
  assert.equal(waiting.phase,'hold');
  near(waiting.z,40); near(waiting.speed,0);
  assert.ok(p.sample((reserved.start+reserved.end)/2+10,{}).speed>0);
  near(p.sample(p.end,{}).z,-120);
});

test('a stand behind the runway exit does not force an instant reversal',()=>{
  const path=createGroundPath({...arrival,stand:{...stand,stop:[-650,180]}},field,null,air('arrival'));
  const early=path.sample(path.start+3,{});
  assert.ok(Math.abs(early.heading-Math.PI/2)<.15);
});
