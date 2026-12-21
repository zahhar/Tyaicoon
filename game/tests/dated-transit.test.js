import test from 'node:test';
import assert from 'node:assert/strict';
import {continuousService} from '../src/transit-service.js';
import {liveTransit} from '../src/transit-live.js';
import {createTransitLookup,serviceTimeText} from '../src/hud/transit-lookup.js';
import {buildDetails} from '../src/hud/details-kinds.js';

const current=['day','2','bus','Bay',0,[0,0,87000,87000],0];
const previous=['previous-day:night','2','bus','Bay',0,[-300,-300,900,900],'previous-day:0'];
const table={date:'2026-03-29',previousServiceDate:'2026-03-28',serviceTimeZone:'Europe/Helsinki',
  serviceDayStart:Date.parse('2026-03-28T21:00:00Z')/1000,stops:{a:['Pier',0,0],b:['Bay',.01,0]},
  patterns:[{shape:'one',stops:['a','b'],matches:[[0,0],[1000,0]]}],shapes:{one:[[0,0,0],[.01,0,1000]]},
  trips:[current,previous]};

test('explicit previous service replaces estimates, including an empty preceding day',()=>{
  assert.deepEqual(continuousService(table).trips,[current,previous]);
  assert.deepEqual(continuousService({...table,trips:[current]}).trips,[current]);
  assert.equal(continuousService({...table,previousServiceDate:undefined,trips:[current]}).trips.length,2);
});
test('civil times on either side of the clock change and a board without a facts archive',()=>{
  const text=serviceTimeText(table);
  assert.deepEqual([text(3600), text(14399), text(14400)],['00:00','02:59','04:00']);
  const autumn=serviceTimeText({...table,serviceDayStart:Date.parse('2026-10-24T22:00:00Z')/1000});
  assert.deepEqual([autumn(-3600),autumn(7200),autumn(10800)],['00:00','03:00','03:00']);
  const transit=createTransitLookup({...table,trips:[['late','2','bus','Bay',0,[14340,14340,15200,15200]]]})
    .atStop('Pier',0,0,14390,4,'a',()=>({delay:120}));
  const card=buildDetails({type:'stop',title:'Pier',serviceDate:table.date,transit});
  assert.match(card.lines[0].text,/04:01 \(live, sched. 02:59\)/);
  assert.match(card.note,/operator reports/);
});
test('stale measurements expire separately even between polls, and a date change stops polling',async()=>{
  let unix=1000, date=table.date, polls=0;
  const data={...table,trips:[['a','2','bus','Bay',0,[0,0,400,400]],['b','2','bus','Bay',0,[0,0,400,400]]]};
  const index={data,byId:new Map(data.trips.map(t=>[t[0],t]))};
  const vehicles=[{trip:'a',id:'1',time:881,lon:.002,lat:0},{trip:'b',id:'2',time:1000,lon:.005,lat:0}];
  const live=liveTransit({url:'fixture',index,clock:{seconds:()=>200,live:true,date:()=>date},now:()=>unix*1000,
    fetchImpl:async()=>{polls++;return Response.json({version:1,time:1000,vehicles});}});
  await live.poll();
  assert.ok(live.delayOf('a'));
  unix++;
  assert.equal(live.delayOf('a'),null);
  assert.ok(live.delayOf('b'));
  date='2026-03-30';
  await live.poll();
  assert.equal(polls,1);
  assert.equal(live.active,false);
});

test('initial delays reach the bubble before it seeds its first service snapshot',async t=>{
  const {readService}=await import('../src/transit-service.js');
  const order=[];
  const raw={...table,version:1};
  const traffic={bubbleLanePaths:{},attachService(service){
    assert.deepEqual(service.trips.map(r=>r[0]),['day','previous-day:night']);
    order.push('attach');
  }};
  t.mock.method(globalThis,'fetch',async()=>Response.json(raw));
  const saved=globalThis.location;
  globalThis.location={href:'https://example.test/'};
  try{
    await readService({file:'fixture.json',date:table.date,models:[]},'/',traffic,{repeatable:true,
      beforeAttach:async index=>{await Promise.resolve();assert.ok(index.byId.has('day'));order.push('offsets');}});
    assert.deepEqual(order,['offsets','attach']);
  }finally{if(saved)globalThis.location=saved;else delete globalThis.location;}
});

test('stopping a live session releases a host-provided push reader', () => {
  let stopped=0;
  const reader=async()=>new Response(null,{status:503});
  reader.stop=()=>stopped++;
  const live=liveTransit({url:'/stream',index:{data:table},clock:{live:false},fetchImpl:reader});
  live.start(false);
  live.stop();
  assert.equal(stopped,1);
});

test('a late trip occupies its block in the street and lane rosters until its arrival', async () => {
  const {liveShiftedIndex}=await import('../src/transit-follow.js');
  const late=['a','2','bus','Bay',0,[0,0,100,100],0];
  const next=['b','2','bus','Pier',0,[110,110,200,200],0];
  const other=['c','2','bus','Pier',0,[110,110,200,200],'previous-day:0'];
  const data={...table,trips:[late,next,other]};
  const index={data,byId:new Map(data.trips.map(t=>[t[0],t])),active:()=>[next,other]};
  const live=liveTransit({url:'/feed',index,clock:{seconds:()=>120,date:()=>data.date,live:true},now:()=>1000000,
    fetchImpl:async()=>Response.json({version:1,time:1000,vehicles:[],tripsTime:997,trips:[{trip:'a',delay:60}]})});
  await live.poll();
  const lanes=liveShiftedIndex(index,new Map([['a',60]]));
  assert.equal(live.observedAt('a'),997);
  for(const [t,expected] of [[120,['a','c']],[160,['b','c']]]){
    assert.deepEqual(live.roster(index.active(t),t).map(r=>r.trip[0]).sort(),expected);
    assert.deepEqual(lanes.active(t).map(r=>r[0]).sort(),expected);
  }
  const card=buildDetails({type:'vehicle',title:'Bus',live:{nextStop:'Bay'},predicted:true,observedTime:'12:00:04'});
  assert.match(card.note,/12:00:04/);
});

test('only arrivals backed by a current report are labelled live in the short card',()=>{
  const vehicle={type:'vehicle',title:'Bus',live:{nextStop:'Bay',nextTime:'12:00'}};
  const timed=buildDetails({...vehicle,predicted:true});
  assert.ok(timed.short.includes('nextStop'));
  assert.equal(timed.lines[0].text,'Bay at 12:00 (live)');
  assert.equal(buildDetails(vehicle).lines[0].text,'Bay at 12:00');
  const next=[{route:'5',time:'12:00',expected:'12:00'},{route:'6',time:'12:05'}];
  const board=buildDetails({type:'stop',title:'Bay',transit:{next}});
  assert.equal(board.lines[0].text.replaceAll('\u00a0',' '),'5 12:00 (live) · 6 12:05');
});
