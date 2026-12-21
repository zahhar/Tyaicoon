// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {crossingClaimBlocked,collisionIndex} from '../src/traffic-collisions.js';
import {shortTurnMerge,shortTurnStopInset} from '../src/traffic-drivers.js';
import {stopInset} from '../src/traffic-network.js';

const body=(id,lane,x,z,dx,dz)=>({id,lane,x,z,dx,dz,length:4.7,width:1.9,layer:0});

test('a turn cannot be granted across an occupied adjacent junction', () => {
  const path=[{body:body('turn','approach',-8,0,1,0)},
    {body:body('turn','exit',0,0,0,1)}];
  const occupied=collisionIndex();
  occupied.add(body('cross','other-node',0,0,1,0));
  assert.equal(crossingClaimBlocked(path,occupied,true),true);
});

test('a turning car may leave an existing contact without deepening it', () => {
  const path=[{body:body('turn','approach',0,0,1,0)},
    {body:body('turn','exit',-8,0,1,0)}];
  const occupied=collisionIndex();
  occupied.add(body('other','cross',1,0,0,1));
  assert.equal(crossingClaimBlocked(path,occupied,true),false);
  path.push({body:body('turn','exit',1,0,1,0)});
  assert.equal(crossingClaimBlocked(path,occupied,true),true);
});

test('parallel following remains governed by the lane queue', () => {
  const path=[{body:body('follower','lane',0,0,1,0)},
    {body:body('follower','lane',5,0,1,0)}];
  const occupied=collisionIndex();
  occupied.add(body('leader','lane',7,0,1,0));
  assert.equal(crossingClaimBlocked(path,occupied,true),false);
});

test('adjacent short roundabout connectors do not jump at their shared node', async () => {
  const {privateBody}=await import('../src/traffic-collisions.js');
  const a={id:'a',way:7,junction:'roundabout',offsetM:0,length:1.1,
    parts:[{x:-1.1,z:0,dx:1,dz:0,at:0,length:1.1}]};
  const b={id:'b',way:7,junction:'roundabout',offsetM:0,length:4.5,
    parts:[{x:0,z:0,dx:0,dz:1,at:0,length:4.5}]};
  const c={id:'c',way:7,junction:'roundabout',offsetM:0,length:2,
    parts:[{x:0,z:4.5,dx:-1,dz:0,at:0,length:2}]};
  const before=privateBody({id:'car',lane:b,connector:{old:a,turn:'through'},
    next:{lane:c,turn:'through'},length:4.7,width:1.9},b.length-1e-5,0);
  const after=privateBody({id:'car',lane:c,connector:{old:b,turn:'through'},
    length:4.7,width:1.9},0,0);
  assert.ok(Math.hypot(before.x-after.x,before.z-after.z)<.001);
  assert.ok(before.dx*after.dx+before.dz*after.dz>.999);
});

test('only short turning approaches into a shared through lane need extra setback', () => {
  const approach={length:7.2,way:'side'};
  const through={way:'main'};
  const exit={way:'main',incoming:[approach,through]};
  approach.next=[{lane:exit,turn:'left'}];
  assert.equal(shortTurnMerge(approach,4.7),true);
  through.way='different-map-segment';
  through.next=[{lane:exit,turn:'through'}];
  assert.equal(shortTurnMerge(approach,4.7),true);
  assert.equal(shortTurnMerge({...approach,length:30},4.7),false);
  assert.equal(shortTurnMerge({...approach,length:3},4.7),false);
  assert.equal(shortTurnMerge({...approach,next:[{lane:exit,turn:'through'}]},4.7),false);
  assert.equal(shortTurnMerge({...approach,next:[{lane:{...exit,incoming:[]},turn:'left'}]},4.7),false);
});

test('short turn setback leaves room behind the stop line', () => {
  const lane={length:10,crossings:[]};
  assert.equal(shortTurnStopInset(lane,4.7),stopInset(lane,4.7)+.5);
  assert.equal(shortTurnStopInset({...lane,length:6},4.7),6-4.7/2-.5);
});
