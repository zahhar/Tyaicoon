// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {handoverCheck} from '../scripts/lib/transit-handovers.mjs';

function run(frames) {
  const index={follow:{layovers:[{from:['in'],to:['out',null,null,null,0],end:100}]},
    data:{patterns:[{matches:[[50,0]]}]}};
  const check=handoverCheck(index,100,101);
  frames.forEach((f,i)=>check.sample(100+i/4,new Map(Object.entries(f).map(([id,meter])=>
    [id,typeof meter==='number'?{meter,x:meter,z:0}:meter]))));
  return check.report();
}

test('a late handover can wait visibly and advance beyond the first call',()=>{
  const report=run([{in:100},{in:100},{out:50},{out:61}]);
  assert.equal(report.moved,1);
  assert.equal(report.maxDelay,.5);
  assert.deepEqual(report.failed,[]);
});

test('hidden and stalled departures fail independently of overlap counts',()=>{
  assert.equal(run([{in:100},{},{out:75},{out:90}]).failed[0].missing,1);
  assert.equal(run([{in:100},{out:50},{in:100},{out:75},{out:90}]).failed[0].missing,1);
  assert.equal(run([{in:100},{out:50},{out:55}]).failed[0].moved,null);
  assert.equal(run([{in:100},{in:100}]).failed[0].switched,null);
});

test('schedule progress cannot clear a physically stalled handover',()=>{
  const pose=(meter,z)=>({meter,x:1,z});
  const frames=[{in:100},{out:pose(50,10)},{out:pose(80,10)}];
  assert.equal(run(frames).moved,0);
  assert.equal(run([...frames,{out:pose(90,21)}]).moved,1);
});
