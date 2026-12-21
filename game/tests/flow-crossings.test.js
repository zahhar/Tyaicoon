// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveFlowCrossings} from '../src/road-flow.js';
import {bodyOverlap} from '../src/traffic-collisions.js';

const profile={models:[{id:'car',length:4,width:2}],mix:{car:1}};
const path=(key,x,z,dx,dz)=>({key,length:100,parts:[{x,z,dx,dz,start:0,len:100,offset:0,deck:key}]});
const paths=[path('east',-50,0,1,0),path('south',0,-50,0,1)];
function car(lane,m,y=0,slot=1){
  const {x,z,dx,dz}=lane.parts[0];
  return {id:lane.key+':'+slot,lane:lane.key,m,x:x+dx*m,z:z+dz*m,dx,dz,y,speed:5};
}
const cross=(cars,history=null,time=0,bodies=[])=>resolveFlowCrossings(paths,cars,bodies,profile,()=>0,history,time);

test('intersecting estimated streams seed clear and keep both cars',()=>{
  const cars=[car(paths[0],50),car(paths[1],50)];
  cross(cars);
  assert.equal(cars.length,2);
  assert.equal(bodyOverlap(...cars),0);
  assert.equal(cars[1].x,0);
  assert.ok(cars[1].braking && cars[1].m<50);
});
test('a stopped car stays in its queue, clears the crossing and releases',()=>{
  const entry={},history={lanes:new Map([['east',new Map([[1,entry]])]]),guests:new Map()};
  const fixed={id:'tram',x:0,z:0,dx:0,dz:1,y:0,width:2,length:16};
  cross([car(paths[0],46)],history);
  const held=car(paths[0],48);
  cross([held],history,.4,[fixed]);
  assert.ok(held.m>=46 && held.m<48);
  assert.equal(bodyOverlap(held,fixed),0);
  assert.equal(entry.m,held.m);
  assert.equal(entry.speed,0);
  const next=car(paths[0],held.m+.2);
  cross([next],history,.8);
  assert.ok(next.m>held.m && next.speed>0);
});
test('grade separation preserves both movements and seeks discard reservations',()=>{
  const cars=[car(paths[0],50),car(paths[1],50,6)];
  cross(cars);
  assert.deepEqual(cars.map(c=>c.m),[50,50]);
  const history={lanes:new Map(),guests:new Map()};
  cross([car(paths[1],50)],history,60);
  const rewind=car(paths[0],50);
  cross([rewind],history,30);
  assert.equal(rewind.m,50);
});
test('a lane vehicle has priority across the handover, including its exit',()=>{
  const lane={id:'through',lane:'simulation',x:-6,z:0,dx:1,dz:0,y:0,width:2,length:4,speed:4};
  const estimated=car(paths[1],50);
  cross([estimated,lane]);
  assert.ok(estimated.m<47);
  assert.equal(lane.x,-6);
});

import {boundaryLanes} from '../src/traffic-sim.js';
test('the same midpoint admits an entire crossing link or leaves it to flow',()=>{
  const lane=(x,z)=>({length:100,parts:[{x,z,dx:1,dz:0,length:100}]});
  const owns=boundaryLanes([lane(40,0),lane(60,5)],[0,0],100,25);
  assert.equal(owns(120,0,1,0),true);
  assert.equal(owns(80,5,1,0),false);
  assert.equal(owns(120,0,-1,0),null);
  assert.equal(owns(80,5,0,1),null);
});
test('distant packed mobile lanes stay lazy',()=>{
  const far={length:10,start:0,end:6,segments:new Float64Array([2000,0,1,0,0,10]),
    get parts(){throw Error('materialised distant geometry');}};
  assert.equal(boundaryLanes([far],[0,0],100,25)(2000,0,1,0),null);
});
test('a late lane snapshot can occupy a previously usable estimated slot',()=>{
  const entry={},history={lanes:new Map([['east',new Map([[1,entry]])]]),guests:new Map()};
  const tram={id:'tram',x:0,z:0,dx:0,dz:1,y:0,width:2,length:16};
  cross([car(paths[0],50)],history);
  const displaced=car(paths[0],50),clear=car(paths[1],80);
  const vehicles=[displaced,clear];
  cross(vehicles,history,.1,[tram]);
  assert.equal(vehicles.length,2);
  assert.equal(bodyOverlap(displaced,tram),0);
  assert.equal(entry.m,displaced.m);
  assert.equal(clear.m,80);
});

test('successive short road paths reserve the shared join even with different headings',()=>{
  const first=path('approach',-34,0,1,0);
  const second=path('continuation',0,0,Math.cos(.207),Math.sin(.207));
  const joined=[first,second];
  let previous=-Infinity;
  const history={lanes:new Map(),guests:new Map()};
  for(let i=0;i<45;i++){
    const cars=[car(first,Math.min(34,33+i*.15)),car(second,.18+i*.15)];
    resolveFlowCrossings(joined,cars,[],profile,()=>0,history,i*.25);
    assert.equal(bodyOverlap(cars[0],cars[1],0),0,JSON.stringify({i,cars}));
    assert.equal(cars.length,2);
    assert.ok(cars[1].m>=previous);
    if(cars[1].m===previous)assert.equal(cars[1].speed,0);
    previous=cars[1].m;
  }
  assert.equal(previous,.18+44*.15);
});

test('a stateless seed clears adjacent road ends at a shallow angle',()=>{
  const a=path('west',-34.986,0,1,0);
  const b=path('east',0,0,Math.cos(.207),Math.sin(.207));
  const cars=[car(a,33.994),car(b,.178)];
  for(const c of cars){c.width=2;c.length=4;}
  assert.ok(bodyOverlap(...cars,0)>1);
  resolveFlowCrossings([a,b],cars,[],profile,()=>0,null,48641.815);
  assert.equal(bodyOverlap(...cars,0),0);
  assert.equal(cars.length,2);
});

test('a stopped continuation has priority over the end of its approach',()=>{
  const approach=path('approach',-35,0,1,0);approach.length=35;approach.parts[0].len=35;
  const continuation=path('continuation',0,0,Math.cos(.207),Math.sin(.207));
  continuation.length=24;continuation.parts[0].len=24;
  const a=car(approach,34), b=car(continuation,.6);
  resolveFlowCrossings([approach,continuation],[a,b],[],profile,()=>0,null,0);
  assert.equal(b.m,.6);
  assert.ok(a.m<34);
  assert.equal(bodyOverlap(a,b),0);
});

test('a queued continuation keeps the approach clear over successive frames',()=>{
  const approach=path('approach',-35,0,1,0);approach.length=35;approach.parts[0].len=35;
  const continuation=path('continuation',0,0,Math.cos(.207),Math.sin(.207));
  continuation.length=24;continuation.parts[0].len=24;
  const history={lanes:new Map(),guests:new Map()};
  let last=-Infinity;
  for(let i=0;i<20;i++){
    const a=car(approach,Math.min(35,34+i*.2)), b=car(continuation,.6);
    resolveFlowCrossings([approach,continuation],[a,b],[],profile,()=>0,history,i*.04);
    assert.equal(bodyOverlap(a,b),0);
    assert.ok(a.m>=last);
    last=a.m;
    assert.equal(b.m,.6);
  }
});

test('a saturated short continuation keeps its queue order and releases the approach',()=>{
  const a=path('approach',-35,0,1,0),b=path('exit',0,0,1,0);
  a.length=a.parts[0].len=35;
  b.length=b.parts[0].len=16;
  const history={lanes:new Map(),guests:new Map()};
  let held;
  for(let i=0;i<3;i++){
    const queue=[.5,5,9.5,14].map((m,j)=>car(b,m,0,j));
    const cars=[car(a,34),...queue];
    resolveFlowCrossings([a,b],cars,[],profile,()=>0,history,i*.25);
    for(let j=1;j<cars.length;j++){
      assert.ok(cars[j-1].x<cars[j].x);
      assert.equal(bodyOverlap(cars[j-1],cars[j]),0);
    }
    held=cars[0].m;
  }
  const released=car(a,34);
  resolveFlowCrossings([a,b],[released],[],profile,()=>0,history,.75);
  assert.ok(released.m>held);
});

test('a late bus displaces a seed behind the whole occupied queue',()=>{
  const blockers=Array.from({length:10},(_,i)=>({id:'bus'+i,x:48-6*i,z:0,
    dx:1,dz:0,width:2,length:6,y:0}));
  const seed=car(paths[0],95);
  cross([seed],null,0,blockers);
  assert.ok(seed.m<55 && seed.m>=0);
  assert.ok(blockers.every(other=>bodyOverlap(seed,other)===0));
  assert.equal(seed.speed,0);
});
