import test from 'node:test';
import assert from 'node:assert/strict';
import {buildTrafficLanes,trafficLanes,trafficClock,localTraffic,signalShift} from '../src/road-flow.js';
const profile={weekly:Array.from({length:7},(_,i)=>Array.from({length:24},(_,h)=>h<5?.04:i<5?.9:.45)),
  speedReference:{morningKmh:20.7,eveningKmh:16.8,freeKmh:35}};
const clock=trafficClock(profile,'2026-12-04');
function road(id,start,end,props={}){
  return {id,geometry:{type:'LineString',coordinates:[[start,0],[end,0]]},
    properties:{kind:'road',highway:'primary',width:12,lanes:4,motorDirections:[true,true],...props}};
}
test('uses local weekday and changes continuously across midnight and hour boundaries',()=>{
  assert.equal(clock(8*3600).level,.9);
  assert.equal(clock(32*3600).level,.45);
  assert.ok(clock(17*3600).delay>clock(8*3600).delay);
  assert.equal(clock(32*3600).delay,.22*.45);
  for(const time of [86400,17*3600,604800])assert.ok(Math.abs(clock(time).area-clock(time-.01).area)<.011);
});
test('a configured city can use hourly demand without measured rush-hour speeds',()=>{
  const city={weekly:profile.weekly,speedReference:{freeKmh:35}};
  const at=trafficClock(city,'2026-12-04')(28800);
  assert.ok(Number.isFinite(at.area) && Number.isFinite(at.delay));
  const arterial=trafficLanes([road('public',0,800)],p=>p);
  const cars=localTraffic(arterial,at,400,0,500,40);
  assert.ok(cars.length>0 && cars.every(c=>Number.isFinite(c.x+c.z+c.speed)));
});
test('keeps directions, excludes bus lanes and joins continuing road sections',()=>{
  const props={transitLanes:[0],motorDirections:[false,true]};
  const paths=trafficLanes([road('a',0,200,props),road('b',200,400,props),road('closed',0,400,{motorDirections:[false,false]})],p=>p);
  assert.equal(paths.length,3);
  assert.ok(paths.every(l=>l.length===400 && l.parts.every(p=>p.dx===-1)));
});
test('peak has more cars and lower speeds on the same road, with deterministic seeks',()=>{
  const lanes=trafficLanes([road('r',0,1200)],p=>p);
  const at=t=>localTraffic(lanes,clock(t),600,0,700,400);
  const peak=at(8*3600),night=at(3*3600);
  assert.ok(peak.length>night.length*3);
  assert.ok(peak.reduce((a,c)=>a+c.speed,0)/peak.length<night.reduce((a,c)=>a+c.speed,0)/night.length);
  assert.deepEqual(at(8*3600),peak);
  const next=at(8*3600+1), car=peak.find(c=>next.some(n=>n.id===c.id));
  assert.notEqual(car.x,next.find(c=>c.id===car.id).x);
});
test('uses bridge deck centre lines and recognises a signal approach',()=>{
  const bridge=road('bridge',0,120,{kind:'bridge',deck_outline_id:'deck'});
  const signal={properties:{kind:'signal'},geometry:{type:'Point',coordinates:[121,3]}};
  const lanes=trafficLanes([bridge,signal],p=>p);
  assert.ok(lanes.some(l=>l.signal));
  assert.ok(lanes.every(l=>l.parts[0].deck==='deck'));
});

test('estimated-flow drivers on one free lane have distinct physical speeds and retain bumper gaps',()=>{
  const paths=trafficLanes([road('open',0,550,{lanes:1,motorDirections:[true,false]})],p=>p);
  const at=t=>localTraffic(paths,{seconds:t,level:.9,area:0,delay:0},275,0,500,100);
  const before=at(300),after=new Map(at(300.1).map(c=>[c.id,c]));
  const released=before.filter(c=>after.has(c.id));
  const speeds=released.map(c=>(after.get(c.id).x-c.x)*10);
  assert.ok(released.length>=8);
  assert.ok(Math.max(...speeds)-Math.min(...speeds)>2);
  for(const [i,c] of released.entries())assert.ok(Math.abs(c.speed-speeds[i])<.001);
  const ordered=before.sort((a,b)=>a.x-b.x);
  for(let i=1;i<ordered.length;i++){
    const lead=ordered[i],follower=ordered[i-1];
    const clearance=lead.x-follower.x-(lead.length+follower.length)/2;
    assert.ok(clearance>=1.6+Math.min(8,lead.speed*.8)-1e-6);
  }
});

test('a bus crossing a street does not lend its speed to a stationary queue',()=>{
  const paths=trafficLanes([road('stop',0,400,{width:3.2,lanes:1,motorDirections:[true,false]})],p=>p);
  const bus={x:200,z:0,dx:0,dz:1,length:18,width:2.55,speed:5},history={};
  const at=t=>localTraffic(paths,{seconds:t,level:1,area:0,delay:0},200,0,450,100,{history,bodies:[bus]});
  // Let the approaching car reach the crossing before sampling the queue.
  for(let i=0;i<5;i++){bus.z=i-5;at(300+i*.2);}
  bus.z=0;
  const first=at(301).filter(c=>c.x<200).sort((a,b)=>b.x-a.x)[0];
  bus.z+=1;
  const held=at(301.2).find(c=>c.id===first.id);
  assert.equal(held.x,first.x);
  assert.equal(held.speed,0);
  assert.ok(held.braking);
});

test('an estimated car leaves moving room behind a bus without reversing on departure',()=>{
  const paths=trafficLanes([road('stop',0,400,{width:3.2,lanes:1,motorDirections:[true,false]})],p=>p);
  const bus={x:200,z:0,dx:1,dz:0,length:18,width:2.55,speed:0},history={};
  const at=t=>localTraffic(paths,{seconds:t,level:1,area:0,delay:0},200,0,450,100,{history,bodies:[bus]});
  let sample;
  for(let t=300;t<=320;t+=.25)sample=at(t);
  const front=sample.filter(c=>c.x<191).sort((a,b)=>b.x-a.x)[0];
  bus.speed=4;
  let last=front.x;
  for(let i=1;i<=16;i++){
    bus.x+=1;
    const c=at(320+i*.25).find(c=>c.id===front.id);
    assert.ok(c.x>=last);
    last=c.x;
    if(i>=4)assert.ok(bus.x-9-c.x-c.length/2>=1.6+3.2-1e-6);
  }
  assert.ok(last>front.x);
});

test('estimated-flow cars queue behind a stopped bus and release progressively',()=>{
  const paths=trafficLanes([road('stop',0,400,{width:3.2,lanes:1,motorDirections:[true,false]})],p=>p);
  const bus={x:200,z:0,dx:1,dz:0,length:18,width:2.55,speed:0},history={};
  const at=(t,bodies)=>localTraffic(paths,{seconds:t,level:1,area:0,delay:0},200,0,450,100,{history,bodies});
  const initial=at(300,[bus]);
  const approaching=new Set(initial.filter(c=>c.x<191).map(c=>c.id));
  let sample;
  for(let t=300.25;t<=320;t+=.25){
    sample=at(t,[bus]);
    for(const c of sample){
      assert.ok(c.x+c.length/2<=191 || c.x-c.length/2>=209);
      if(approaching.has(c.id))assert.ok(c.x<191);
    }
  }
  const front=sample.filter(c=>c.x<191).sort((a,b)=>b.x-a.x)[0];
  assert.ok(front.x>185 && front.speed===0);
  const released=at(320.25,[]).find(c=>c.id===front.id);
  assert.ok(released.x>front.x && released.x-front.x<.2);
});

test('an empty estimated lane does not spawn mid-lane cars when demand rises',()=>{
  const paths=trafficLanes([road('empty',0,1200,{lanes:1,motorDirections:[true,false]})],p=>p);
  const history={};
  const first=localTraffic(paths,{seconds:300,level:-1,area:0,delay:0},600,0,700,400,{history});
  assert.deepEqual(first,[]);
  const second=localTraffic(paths,{seconds:301,level:1,area:0,delay:0},600,0,700,400,{history});
  assert.ok(second.every(car=>car.x<16), 'newly admitted cars should remain at the lane entrance');
});

test('empty lanes skip bus checks while a lone merged guest still brakes for the bus',()=>{
  const paths=trafficLanes([road('quiet',0,400,{width:3.2,lanes:1,motorDirections:[true,false]})],p=>p);
  const lane=paths[0],history={};
  lane.hosts=true;
  const bus={x:200,y:0,z:0,dx:1,dz:0,length:18,width:2.55,speed:0};
  let samples=0;
  const at=seconds=>localTraffic(paths,{seconds,level:-1,area:0,delay:0},200,0,450,Infinity,
    {history,bodies:[bus],elevation:()=>{ samples++; return 0; }});
  assert.deepEqual(at(300),[]);
  assert.deepEqual(at(300.25),[]);
  assert.equal(samples,0);
  assert.equal(history.lanes.get(lane.key).size,0);
  history.guests.set(lane.key,[{id:'guest',m:186,m0:100,speed:10,length:4.6,factor:1,lateral:0}]);
  const [guest]=at(300.5);
  assert.equal(samples,1);
  assert.equal(guest.id,'guest');
  assert.ok(guest.braking && guest.speed===0 && guest.m<188);
  assert.equal(history.lanes.get(lane.key).size,0);
});

test('clipped unsorted traffic preserves full queues, braking and merges while moving and paused',()=>{
  const paths=trafficLanes([road('four',0,200,{lanes:4,width:12.8}),road('five',200,420,{lanes:5,width:16})],p=>p);
  const dropped=paths.find(lane=>lane.merge);
  const bus={x:125,z:0,dx:0,dz:1,length:18,width:2.55,speed:0};
  const full={},clipped={};
  let merged=0,braked=0,excluded=0;
  function compare(t,x,outputRadius){
    const time=clock(28800+t),bodies=t<20?[bus]:[];
    const reference=localTraffic(paths,time,x,0,500,Infinity,{history:full,bodies});
    const visible=localTraffic(paths,time,x,0,500,Infinity,{history:clipped,bodies,outputRadius,unsorted:true});
    const expected=reference.filter(car=>car.dist<=outputRadius**2);
    assert.deepEqual(visible.sort((a,b)=>a.dist-b.dist),expected);
    excluded+=reference.length-expected.length;
    for(const c of visible){
      if(c.braking)braked++;
      if(c.lane===dropped.merge.host && c.id.startsWith(dropped.key+':'))merged++;
    }
  }
  for(let i=0;i<240;i++){
    compare(i/4,170,90);
    if(i%4===0){
      compare(i/4,380,30);
      assert.deepEqual(clipped,full);
    }
  }
  assert.ok(merged>0 && braked>0 && excluded>0);
  assert.deepEqual(clipped,full);
});

test('unsorted output never bypasses the nearest-car limit or expands the simulation radius',()=>{
  const paths=trafficLanes([road('open',0,1200)],p=>p);
  const at=(limit,options)=>localTraffic(paths,clock(28800),600,0,250,limit,options);
  const all=at(Infinity);
  assert.ok(all.length>5);
  assert.deepEqual(at(5,{unsorted:true}),all.slice(0,5));
  assert.deepEqual(at(Infinity,{outputRadius:1000}),all);
});

test('a known lane still admits a car departing early in the next slot',()=>{
  const paths=trafficLanes([road('open',0,1200,{lanes:1,motorDirections:[true,false]})],p=>p);
  const at=(seconds,level,history)=>localTraffic(paths,{seconds,level,area:0,delay:0},0,0,1300,400,{history});
  const history={};
  assert.deepEqual(at(302.9,-1,history),[]);
  // Slot 176 starts just before the nominal departure, at about 175.79 spacings.
  const first=at(302.95,1)[0];
  assert.ok(first.x<1);
  assert.deepEqual(at(302.95,1,history),[first]);
});

test('a newly streamed estimated lane admits its existing road traffic',()=>{
  const history={};
  localTraffic([],{seconds:300,level:1,area:0,delay:0},600,0,700,400,{history});
  const paths=trafficLanes([road('streamed',0,1200,{lanes:1,motorDirections:[true,false]})],p=>p);
  const cars=localTraffic(paths,{seconds:301,level:1,area:0,delay:0},600,0,700,400,{history});
  assert.ok(cars.some(car=>car.x>100), 'initially visible traffic should not wait for a full route traversal');
});

test('a street continues through a mapped signal on one path, so a car keeps its identity across the junction',()=>{
  const a=road('approach',0,200,{lanes:1,motorDirections:[true,false]}),b=road('beyond',200,420,{lanes:1,motorDirections:[true,false]});
  const signal={properties:{kind:'signal'},geometry:{type:'Point',coordinates:[201,0]}};
  const paths=trafficLanes([a,b,signal],p=>p);
  assert.equal(paths.length,1);
  assert.deepEqual(paths[0].stopLines,[200]);
  // Follow every car near the stop line for 40 s at a peak: it is never dropped while on the path, it never moves
  // backwards, and it never jumps (the approach compression is continuous through the stop line).
  const time=t=>({...clock(8*3600+t),seconds:8*3600+t});
  const history={};
  let previous=new Map(),followed=0;
  for(let t=0;t<=40;t+=.1){
    const cars=new Map(localTraffic(paths,time(t),210,0,400,200,{history}).map(c=>[c.id,c]));
    for(const [id,c] of previous){
      if(c.m<150 || c.m>260)continue;
      const now=cars.get(id);
      assert.ok(now,'car '+id+' dropped at m='+c.m.toFixed(1));
      assert.ok(now.m>=c.m-1e-9 && now.m-c.m<2.5,'car '+id+' moved '+(now.m-c.m).toFixed(2)+' m in 0.1 s');
      followed++;
    }
    previous=cars;
  }
  assert.ok(followed>100);
});

test('a street whose lane count changes at a join continues lane by lane from the kerb, so its cars do not end there',()=>{
  const four=road('four',0,200,{lanes:4,width:12.8}),five=road('five',200,420,{lanes:5,width:16});
  const paths=trafficLanes([four,five],p=>p);
  // Each lane of the four-lane section continues. The five-lane section has three lanes towards it (westbound):
  // the two from the kerb continue, and the innermost is dropped at the join and merges into its neighbour.
  const through=paths.filter(p=>p.length>400);
  assert.equal(through.length,4);
  const dropped=paths.filter(p=>p.length<=220);
  assert.equal(dropped.length,1);
  const host=through.find(p=>p.key===dropped[0].merge?.host);
  assert.ok(host,'the dropped lane merges into a through lane');
  assert.equal(host.parts.find(q=>q.x===200).start,dropped[0].merge.at);
  // Its neighbour: of the through lanes in its direction, the one nearest the centre line.
  const westbound=through.filter(p=>p.parts[0].dx<0).sort((a,b)=>Math.abs(a.parts[0].offset)-Math.abs(b.parts[0].offset));
  assert.equal(host,westbound[0]);
});

test('cars of a dropped lane merge into the neighbour lane with their identity, without a jump or an overlap',()=>{
  const four=road('four',0,200,{lanes:4,width:12.8}),five=road('five',200,420,{lanes:5,width:16});
  const paths=trafficLanes([four,five],p=>p);
  const dropped=paths.find(p=>p.merge), host=paths.find(p=>p.key===dropped.merge.host);
  const time=t=>({...clock(8*3600+t),seconds:8*3600+t});
  const history={};
  let previous=new Map(),merged=0,followed=0;
  for(let t=0;t<=120;t+=.1){
    const cars=new Map(localTraffic(paths,time(t),210,0,400,400,{history}).map(c=>[c.id,c]));
    for(const [id,c] of previous){
      const from=c.lane===dropped.key;
      // Every car that has driven on the dropped lane is followed until it is near the end of the host path.
      if(!from && !id.startsWith(dropped.key+':') || c.lane===host.key && c.m>host.length-5)continue;
      const now=cars.get(id);
      assert.ok(now,'car '+id+' ended at m='+c.m.toFixed(1)+' on '+c.lane);
      assert.ok(Math.hypot(now.x-c.x,now.z-c.z)<2.5,'car '+id+' jumped '+Math.hypot(now.x-c.x,now.z-c.z).toFixed(2)+' m');
      if(from && now.lane===host.key)merged++;
      followed++;
    }
    // No two cars overlap: a merged car is beside a car of the lane until a bumper gap separates them along it.
    const inHost=[...cars.values()].filter(c=>c.lane===host.key).sort((a,b)=>a.m-b.m);
    for(let i=1;i<inHost.length;i++){
      const a=inHost[i-1],b=inHost[i],along=(b.x-a.x)*a.dx+(b.z-a.z)*a.dz,across=Math.abs((b.z-a.z)*a.dx-(b.x-a.x)*a.dz);
      assert.ok(Math.abs(along)>=(a.length+b.length)/2+.5 || across>=1.9,
        'cars '+a.id+' and '+b.id+' overlap: '+along.toFixed(2)+' m along, '+across.toFixed(2)+' m across');
    }
    previous=cars;
  }
  assert.ok(merged>=5,'merged '+merged);
  assert.ok(followed>500);
});

test('between two close signals estimated-flow cars slow down but keep moving, with a gentle catch-up',()=>{
  const sections=[road('a',0,100,{lanes:1,motorDirections:[true,false]}),road('b',100,150,{lanes:1,motorDirections:[true,false]}),
    road('c',150,420,{lanes:1,motorDirections:[true,false]})];
  const lights=[100,150].map(x=>({properties:{kind:'signal'},geometry:{type:'Point',coordinates:[x+1,0]}}));
  assert.deepEqual(trafficLanes([...sections,...lights],p=>p)[0].stopLines,[100,150]);
  // Shown position m - shift over the free position m, at the strongest compression: continuous, and advancing at
  // no less than 1 - pressure and no more than 1 + pressure/2 (summed hold-backs of two overlapping approaches left
  // 1 - 2*pressure, nearly standing; a catch-up over 65 m reached 1 + pressure).
  const p=.48,shown=m=>m-signalShift([100,150],m,p).shift;
  let low=Infinity,high=0;
  for(let m=0;m<320;m+=.05){
    const slope=(shown(m+.05)-shown(m))/.05;
    low=Math.min(low,slope);high=Math.max(high,slope);
  }
  assert.ok(low>=1-p-1e-6,'slowest '+low.toFixed(3));
  assert.ok(high<=1+p/2+1e-6,'fastest '+high.toFixed(3));
});

test('a car that merges at the start of a short dropped lane is not seeded again under its id',()=>{
  // The dropped lane is shorter than the merge window: its cars merge as soon as they are seeded.
  const four=road('four',0,200,{lanes:4,width:12.8}),five=road('five',200,230,{lanes:5,width:16});
  const paths=trafficLanes([four,five],p=>p);
  assert.ok(paths.find(p=>p.merge && p.length<45),'a short dropped lane');
  const time=t=>({...clock(8*3600+t),seconds:8*3600+t});
  const history={};
  for(let t=0;t<=120;t+=.05){
    const ids=new Set();
    for(const c of localTraffic(paths,time(t),100,0,400,400,{history})){
      assert.ok(!ids.has(c.id),'car '+c.id+' twice at t='+t.toFixed(2));
      ids.add(c.id);
    }
  }
});

test('incremental flow keeps joins, merges, signal distances and densities identical',()=>{
  const roads=Array.from({length:280},(_,i)=>road('r'+i,i*50,i*50+50,{lanes:i%3===0?2:4}));
  roads.push({properties:{kind:'signal'},geometry:{type:'Point',coordinates:[150,0]}});
  const args=[roads,p=>p,undefined,parts=>({distance:parts.reduce((s,p)=>s+p.len,0)})];
  const job=buildTrafficLanes(...args);
  let result,n=0;
  do{result=job.next();n++;}while(!result.done);
  assert.ok(n>8);
  assert.deepEqual(result.value,trafficLanes(...args));
});

test('panning with a paused clock keeps a queue and releases it only when time advances',()=>{
  const paths=trafficLanes([road('stop',0,400,{width:3.2,lanes:1,motorDirections:[true,false]})],p=>p);
  const bus={x:200,z:0,dx:1,dz:0,length:18,width:2.55,speed:0},history={};
  const at=(seconds,x,bodies)=>localTraffic(paths,{seconds,level:1,area:0,delay:0},x,0,500,100,{history,bodies});
  at(300,200,[bus]);
  const queue=at(320,200,[bus]);
  const front=queue.filter(c=>c.x<191).sort((a,b)=>b.x-a.x)[0];
  assert.ok(front && front.speed===0);
  // A camera move can remove the bus from the drawn footprints.
  const positions=cars=>new Map(cars.map(({id,x,z,speed,braking})=>[id,{x,z,speed,braking}]));
  for(const x of [100,300,200])assert.deepEqual(positions(at(320,x,[])),positions(queue));
  const next=at(320.1,200,[]).find(c=>c.id===front.id);
  assert.ok(next.x>front.x && next.x-front.x<.02);
});

test('paused traffic keeps lane changes while roads stream in and still applies the current view',()=>{
  const roads=[road('four',0,200,{lanes:4,width:12.8}),road('five',200,420,{lanes:5,width:16})];
  const paths=trafficLanes(roads,p=>p), history={};
  const step=(lanes,t,include)=>localTraffic(lanes,clock(28800+t),400,0,800,400,{history,include});
  let t=0,before;
  do{
    t+=.1;
    before=step(paths,t);
  }while(!history.guests.size && t<120);
  assert.ok(history.guests.size);
  const expanded=trafficLanes([...roads,road('new',600,1000)],p=>p);
  const after=step(expanded,t);
  assert.ok(after.some(c=>c.x>600));
  assert.deepEqual(after.filter(c=>c.x<500),before);
  assert.deepEqual(step(expanded,t,x=>x<160),before.filter(c=>c.x<160));
});

test('another approach streaming in does not reassign the lanes already in use',()=>{
  const oneWay={motorDirections:[true,false]};
  const a=road('a',0,100,{...oneWay,lanes:2,width:8});
  const b=road('b',-100,100,{...oneWay,lanes:3,width:10});
  b.geometry.coordinates[0][1]=70;
  const out=road('out',100,400,{...oneWay,lanes:4,width:12.8});
  const history=new Map();
  const join=roads=>trafficLanes(roads,p=>p,undefined,null,history);
  const original=join([a,out]);
  const extended=join([b,a,out]);
  for(const path of original.filter(p=>p.key.startsWith('a/'))){
    assert.equal(path.length,400);
    assert.deepEqual(extended.find(p=>p.key===path.key).parts,path.parts);
  }
  assert.equal(extended.filter(p=>p.parts.at(-1).way==='out').length,4);
  join([]);
  assert.equal(history.size,0);
  assert.deepEqual(join([b,a,out]),trafficLanes([b,a,out],p=>p));
});

test('offset lanes follow a bend continuously even on a short segment',()=>{
  const curve=road('curve',0,300);
  curve.geometry.coordinates=[[0,0],[100,0],[102,2],[102,100]];
  const paths=trafficLanes([curve],p=>p), history={};
  let previous=new Map(),crossings=0;
  for(let i=0;i<600;i++){
    const cars=localTraffic(paths,clock(28800+i*.05),100,0,400,200,{history});
    for(const c of cars){
      const last=previous.get(c.id);
      if(!last || c.m<95 || c.m>110)continue;
      if(last.m<100 && c.m>=100)crossings++;
      assert.ok(Math.hypot(c.x-last.x,c.z-last.z)<1.6,'sideways step on '+c.id);
    }
    previous=new Map(cars.map(c=>[c.id,c]));
  }
  assert.ok(crossings>5);
});
