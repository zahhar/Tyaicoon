import test from 'node:test';
import assert from 'node:assert/strict';
import {arrivalReservation,bodyFootprints,limitTransitAdvances,reserveTransferFront} from '../src/transit-footprints.js';
import {bodyOverlap} from '../src/traffic-collisions.js';

const route=(id,from,to,yaw,xy,joint=false)=>({id,from,to,length:joint?18:12,
  footprints:m=>{const [x,z]=xy(m);return bodyFootprints({x,z,yaw,length:joint?18:12,width:2.55,id,joint});}});

test('a crossing vehicle waits for the occupied section to clear',()=>{
  const a=route('a',0,12,0,m=>[m,0]);
  const b=route('b',0,12,Math.PI/2,m=>[6,12-m]);
  const limits=limitTransitAdvances([a,b]);
  assert.ok(limits.get('b')<12);
  for(const x of a.footprints(limits.get('a')))for(const y of b.footprints(limits.get('b')))
    assert.equal(bodyOverlap(x,y,0),0);
});

test('parallel separated lanes keep their full advance',()=>{
  const a=route('a',0,12,0,m=>[m,0],true);
  const b=route('b',0,12,0,m=>[m,4],true);
  assert.deepEqual([...limitTransitAdvances([a,b]).values()],[12,12]);
});

test('articulated rear sections reserve their actual space',()=>{
  const a=route('a',0,4,0,m=>[m,0],true);
  const b=route('b',0,14,Math.PI/2,m=>[-5,12-m],true);
  const limits=limitTransitAdvances([a,b]);
  assert.ok(limits.get('b')<14);
});

test('both swept radii participate in the broad phase',()=>{
  const a=route('a',0,80,0,m=>[-80+m,0]);
  const b=route('b',0,80,Math.PI,m=>[80-m,0]);
  const limits=limitTransitAdvances([a,b]);
  assert.ok(limits.get('b')<80);
});

test('a drive leaving a slot cannot jump across an occupied section',()=>{
  const parked=route('a',0,0,0,()=>[20,0]);
  const drive={...route('b',0,40,0,m=>[m,0]),recover:'drive',minimum:0};
  const limits=limitTransitAdvances([parked,drive]);
  assert.ok(limits.get('b')<20);
});

test('a moving service follows its curved path through an occupied section',()=>{
  const parked=route('a',0,0,0,()=>[10,12]);
  // The straight chord misses the parked vehicle, but the lane bends into it.
  const moving=route('b',0,20,0,m=>[m,12*Math.sin(Math.PI*m/20)]);
  const limits=limitTransitAdvances([parked,moving]);
  assert.ok(limits.get('b')<10);
});

test('the previous trip reserves its last position for others during the handover',()=>{
  const reservation={...route('arrival/next',0,0,0,()=>[0,0]),owner:'next'};
  const owner=route('next',0,10,0,m=>[m-10,0]);
  const crossing=route('crossing',0,12,Math.PI/2,m=>[0,12-m]);
  assert.equal(limitTransitAdvances([owner,reservation]).get('next'),10);
  assert.ok(limitTransitAdvances([crossing,reservation]).get('crossing')<12);
  assert.equal(limitTransitAdvances([crossing]).get('crossing'),12);
});

test('a shorter outgoing assignment cannot free the incoming trailer early',()=>{
  const shape=[[0,0,0],[.001,0,111]];
  const inbound={trip:['in'],length:18,shape};
  const index={body:trip=>trip[0]==='in'?{length:18,joint:true}:{length:12}};
  const reserved=arrivalReservation('out',inbound,index,{meter:50,xy:[0,0,0],offset:0},()=>[0,0]);
  assert.equal(reserved.length,18);
  assert.equal(reserved.footprints().length,2);
  const follower=route('following',0,4,0,m=>[m-17,0]);
  const limits=limitTransitAdvances([reserved,follower]);
  assert.ok(limits.get('following')<2.1);
  assert.equal(limitTransitAdvances([follower]).get('following'),4);
});

test('transfer clearance projects forward only and leaves the trailer fixed',()=>{
  const rig=route('turn',0,1,Math.PI/2,m=>[0,-m],true);
  const parts=rig.footprints(0), [head,tail]=structuredClone(parts);
  reserveTransferFront(parts,4);
  assert.deepEqual(parts[1],tail);
  assert.equal(parts[0].length,head.length+4);
  assert.equal(parts[0].z,head.z-2);
  assert.equal(parts[0].z+parts[0].length/2,head.z+head.length/2);
  assert.deepEqual(rig.footprints(0),[head,tail]);
});

test('a saturated forward buffer cannot mask contact with a parked body',()=>{
  const parked=route('parked',0,0,0,()=>[14,0]);
  const drive=route('drive',0,8,0,m=>[m,0]);
  const bodyAt=drive.footprints;
  drive.footprints=m=>reserveTransferFront(bodyAt(m),6);
  const position=limitTransitAdvances([parked,drive]).get('drive');
  assert.ok(position>1.8 && position<=2.01);
  assert.ok(bodyOverlap(bodyAt(position)[0],parked.footprints(0)[0],0)<.01);
  assert.equal(limitTransitAdvances([drive]).get('drive'),8);
});
