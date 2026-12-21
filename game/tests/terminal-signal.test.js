import test from 'node:test';
import assert from 'node:assert/strict';
import {waitAtTerminalSignal} from '../src/traffic-drivers.js';

test('a signal still applies before the end of a clipped approach',()=>{
  const net={lamp:(_,t)=>t<20?'red':'green'};
  const lane={signal:{},approach:'east',length:18,junctionInset:2,next:[]};
  const car={lane,length:4,m:13,next:null};
  assert.ok(waitAtTerminalSignal(car,net,15));
  assert.equal(waitAtTerminalSignal(car,net,20),false);
  assert.equal(waitAtTerminalSignal({...car,m:14.5},net,15),false);
  assert.equal(waitAtTerminalSignal({...car,next:{}},net,15),false);
  assert.equal(waitAtTerminalSignal({...car,committed:true},net,15),false);
  assert.equal(waitAtTerminalSignal({...car,lane:{...lane,approach:null}},net,15),false);
});
