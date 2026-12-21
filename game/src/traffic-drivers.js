import {terminalRouting} from './traffic-stands.js';
import {clamp,fraction,stopInset,sampleLane} from './traffic-network.js';
import {trafficBody} from './road-flow.js';
import {prepareTripRoutes,tripOptions} from './traffic-demand.js';
import {receivingSpace} from './traffic-queues.js';
import {approachConflict,bodyOverlap,clearAdvance,privateAdvance,collisionIndex,connectorExit,crossingClaimBlocked,junctionBlocked,junctionBodies,junctionMovement,longitudinalObstacle,movementSweep,privateBody,scheduledBodies,scratchBody,bodyArena,sweptBusIndex} from './traffic-collisions.js';

const intentStart=scratchBody();
import {createTransitMotion} from './traffic-transit-motion.js';
import {clearStopMetre,sweepArrival,sweptIds} from './transit-sweep.js';
import {createKnotRecovery,MOVED_M,REVERSE_STEP_M,SEPARATION_M} from './knot-recovery.js';
import {interpolateTransitRig} from './transit-footprints.js';
import {createTransitPriority} from './transit-priority.js';

// A clipped network can end at a signal. There is no outgoing movement to
// request a grant for, but the car still has to wait on this side of the line.
export function waitAtTerminalSignal(car,net,time){
  const lane=car.lane;
  if(car.next || car.committed || !lane.signal || !lane.approach)return false;
  const edge=lane.length-stopInset(lane,car.length)+.6;
  return car.m<edge && net.lamp(lane,time)==='red';
}

const step=.5;
export const CAR_FIELDS=11, TRANSIT_FIELDS=9;
// Retained heap of one car in a checkpoint (the copied driver state and its history), measured in Node at 14:05:
// about 1.6 MB for 1,800 cars (REPORT.md section 25).
export const CHECKPOINT_CAR_BYTES=900;
const standstill=1.6;
const busYieldSetback=2.6;
// At 50 km/h transit covers 90 metres in roughly one junction clearance
// interval. Check the car before it enters the box, through its receiving lane.
const transitApproachMetres=90;
const privateApproachMetres=48;
const exitClearanceMetres=22;

export function shortTurnMerge(lane,length){
  return lane.length>length+1 && lane.length<16 && lane.next.some(move=>move.turn!=='through' &&
    move.lane.incoming.some(other=>other!==lane && (other.way===move.lane.way ||
      other.next?.some(exit=>exit.lane===move.lane && exit.turn==='through'))));
}
export function shortTurnStopInset(lane,length){
  return Math.min(lane.length-length/2-.5,stopInset(lane,length)+.5);
}
export function acceleration(speed,desired,gap=Infinity,lead=0,headway=1.4,power=1.55) {
  const target=standstill+Math.max(0,speed*headway+speed*(speed-lead)/(2*Math.sqrt(power*2.2)));
  return clamp(power*(1-(speed/Math.max(.5,desired))**4-(target/Math.max(.1,gap))**2),-7,power);
}
function legalMovements(car,lane,network) {
  const rules=network.constraints.get(lane.way)??[];
  return lane.next.filter(move=>{
    if(!move.lane.privateTraffic)return false;
    const only=new Map();
    for(const rule of rules){
      const prefix=rule.ways.slice(0,-1);
      if(!prefix.every((way,i)=>car.history.at(i-prefix.length)===way))continue;
      if(move.lane.way===lane.way)continue;
      const match=move.lane.way===rule.ways.at(-1);
      if(match && rule.rule.startsWith('no_'))return false;
      if(rule.rule.startsWith('only_'))only.set(rule.id,only.get(rule.id)||match);
    }
    return [...only.values()].every(Boolean);
  });
}

function pickMovement(car,lane,network) {
  const eligible=legalMovements(car,lane,network);
  // Choose a road first. Three parallel exit lanes must not triple the number
  // of trips choosing that destination; keep the lane where the layout permits.
  const exits=new Map();
  const destinationDraw=fraction('destination/'+car.id+'/'+lane.to);
  const choices=tripOptions(car,lane,eligible,destinationDraw);
  const open=network.standQueue?.size ? choices.filter(m=>!network.standQueue.has(m.lane)) : choices;
  for(const move of open.length?open:choices){
    const key=move.lane.way+'/'+move.lane.direction;
    const existing=exits.get(key);
    // Prefer a free parallel lane on ties, without cutting across a
    // whole carriageway to avoid a lane that also serves a bus route.
    const cost=m=>Math.abs(m.lane.order-lane.order)+(m.lane.shared ? 0.65 : 0);
    if(!existing || cost(move)<cost(existing))
      exits.set(key,move);
  }
  const options=[...exits.values()];
  const weights=options.map(m=>m.turn==='through'?5:1);
  let ticket=fraction(car.id+'/'+lane.id+'/'+car.visits)*weights.reduce((a,b)=>a+b,0);
  return options.find((_,i)=>(ticket-=weights[i])<0);
}
function gapAhead(car,other) {
  return other?other.m-car.m-(car.length+other.length)/2:Infinity;
}
function desiredSpeed(lane,id,profile) {
  const ref=profile.behaviour?.speed50, posted=lane.speedKph;
  const u=Math.max(.0001,fraction('speed/'+id));
  const normal=Math.sqrt(-2*Math.log(u))*Math.cos(2*Math.PI*fraction('v/'+id));
  const mean=ref && posted===ref.postedKmh?ref.meanKmh:posted*.94;
  const sd=ref && posted===ref.postedKmh?(ref.p85Kmh-mean)/1.036:posted*.10;
  return clamp(mean+sd*normal,posted*.56,posted*1.38)/3.6;
}
// Neighbour states include the other lane while a car is between markings.
function ordered(cars) {
  const lanes=new Map();
  function add(id,car){if(!lanes.has(id))lanes.set(id,[]);lanes.get(id).push(car);}
  for(const car of cars){add(car.lane.id,car);if(car.changing)add(car.changing.from.id,car);}
  for(const list of lanes.values())list.sort((a,b)=>b.m-a.m || a.id.localeCompare(b.id));
  return lanes;
}
export function aheadObstacle(other,car,lane) {
  if(!longitudinalObstacle(other,lane,car.width))return false;
  if(!other.footprints?.length || !Number.isFinite(other.m))return true;
  const front=car.m+car.length/2,rear=car.m-car.length/2;
  const otherFront=other.m+(other.length??12)/2,otherRear=other.m-(other.length??12)/2;
  // A body straddling a private car in the longitudinal projection is a
  // side-by-side conflict. Geometry checks handle it; treating it as a
  // following leader creates a negative gap and a permanent brake.
  return otherRear>=front || otherFront<=rear;
}
function laneChangeTargetFree(car,lane,rows,time){
  const pose=privateBody({...car,lane,connector:null,changing:null},car.m,time);
  for(const other of rows.get(lane.id)??[]){
    if(other===car)continue;
    const bodies=other.footprints?.length?other.footprints:[privateBody(other,other.m,time)];
    if(bodies.some(body=>bodyOverlap(pose,body)))return false;
  }
  return true;
}
function neighbors(list,car,lane=car.lane){
  let ahead, behind;
  for(const other of list??[]){
    if(other===car || !aheadObstacle(other,car,lane))continue;
    if(other.m>=car.m)ahead=other;else {behind=other;break;}
  }
  return {ahead,behind};
}
export function laneChange(car,rows,net,time,holdingInset=stopInset){
  const blocked=car.wait>=12 && car.speed<.35;
  if(car.changing || car.committed || car.connector && car.m<connectorExit(car.connector.old,car.lane)+car.length/2 ||
      car.m<(blocked?6:10) || car.lane.length-car.m<(blocked?car.length:22) ||
      car.speed<1 && !blocked || time<car.consider)return;
  const aspect=net.lamp(car.lane,time);
  if(blocked && aspect!=null && aspect!=='green')return;
  car.consider=time+2;
  const knobs=net.profile.behaviour?.laneChange;
  const chance=clamp(car.speed*2/1000*(knobs?.opportunitiesPerKm??.5),0,1);
  if(!blocked && fraction(car.id+'/'+time)>chance)return;
  const current=neighbors(rows.get(car.lane.id),car), before=acceleration(car.speed,car.desired,gapAhead(car,current.ahead),current.ahead?.speed);
  for(const other of car.lane.siblings){
    if(!other.privateTraffic || other.accessOnly!==car.lane.accessOnly)continue;
    const move=other.next?.find(candidate=>candidate.lane.way===car.next?.lane.way &&
      candidate.lane.direction===car.next?.lane.direction && candidate.turn===car.next?.turn);
    if(blocked && !move)continue;
    // A neighbouring lane can have an earlier holding line for a sweeping
    // bus. The lateral manoeuvre must finish before either approach line.
    if(other.junctionInset!=null && other.length-car.m<
        holdingInset(other,car.length)+Math.max(car.length,car.speed*3))continue;
    if(!laneChangeTargetFree(car,other,rows,time))continue;
    const target=neighbors(rows.get(other.id),car,other);
    const forward=gapAhead(car,target.ahead),back=target.behind?gapAhead(target.behind,car):Infinity;
    if(forward<standstill+car.speed*car.headway*.65 || back<standstill+(target.behind?.speed??0)*car.headway*.65)continue;
    const after=acceleration(car.speed,car.desired,forward,target.ahead?.speed);
    if(target.behind && !target.behind.history && back<standstill+target.behind.speed*2)continue;
    const follower=target.behind?.history?target.behind:null;
    const followerGain=follower?acceleration(follower.speed,follower.desired,back,car.speed)
      -acceleration(follower.speed,follower.desired,gapAhead(follower,target.ahead),target.ahead?.speed):0;
    if((blocked ? target.ahead && forward<Math.max(14,car.length*2) || before>1.0 && !car.braking
        : after-before+.28*followerGain<.12) || followerGain<-(car.assertive?4:2.5))continue;
    car.changing={from:car.lane,start:time,indicator:other.offsetM>car.lane.offsetM?'right':'left'};
    car.lane=other;car.next=blocked?move:pickMovement(car,other,net);
    const list=rows.get(other.id)??[];list.push(car);list.sort((a,b)=>b.m-a.m);rows.set(other.id,list);
    return;
  }
}
export function hasPriority(a,b,net,t){
  const rank=c=>net.lamp(c.lane,t)==null && c.lane.controls.some(s=>s.kind==='stop'||s.kind==='yield')?0:1;
  if(rank(a)!==rank(b))return rank(a)>rank(b);
  const u=a.lane.parts.at(-1),v=b.lane.parts.at(-1);
  if(u.dx*v.dx+u.dz*v.dz<-.65 && (a.next?.turn==='left')!==(b.next?.turn==='left'))return b.next?.turn==='left';
  const cross=u.dx*v.dz-u.dz*v.dx;
  if(Math.abs(cross)>.35)return cross>0;
  return a.wait>b.wait || (a.wait===b.wait && a.id<b.id);
}
export function movementsConflict(a,b){
  if(a.lane.id===b.lane.id || a.next.lane.id===b.next.lane.id)return true;
  const u=a.lane.parts.at(-1),v=b.lane.parts.at(-1);
  const alignment=u.dx*v.dx+u.dz*v.dz;
  if(alignment>.80 && a.next.lane.way===b.next.lane.way)
    return (a.lane.offsetM-b.lane.offsetM)*(a.next.lane.offsetM-b.next.lane.offsetM)<=0;
  if(alignment<-.80 && a.next.turn!=='left' && b.next.turn!=='left')return false;
  return true;
}
// If a car waiting at the next stop line would still occupy this junction,
// include its next legal connector in the bus check before admitting it.
export function blockedPastShortLink(car,link,time,net,buses) {
  const minimum=connectorExit(car.lane,link)+car.length+busYieldSetback+.5;
  if(link.length>=minimum)return false;
  const ahead={...car,lane:link,m:0,connector:null,changing:null,visits:car.visits+1,
    travel:car.travel+car.lane.length-car.m,
    localDestination:car.localDestination || !car.lane.accessOnly && link.accessOnly,
    history:car.lane.way===link.way?car.history:[...car.history,link.way]};
  ahead.next=pickMovement(ahead,link,net);
  return Boolean(ahead.next && junctionBlocked(ahead,time,buses));
}

// Shallow merges can share pavement well before their common node. Sample
// the two approaches backwards in metres. Reserve three extra metres for
// the nose, leaving room for a car at the upstream end. Ordinary parallel
// lanes of a single road and short internal signal links keep their rules.
export function mergeApproaches(lanes){
  const tapers=new Map();
  const inputs=new Map();
  for(const lane of lanes){
    if(!lane.privateTraffic || lane.length<22 || !lane.next.length)continue;
    if(!inputs.has(lane.to))inputs.set(lane.to,[]);
    const a=sampleLane(lane,lane.length);
    for(const other of inputs.get(lane.to)){
      if(lane.from===other.from)continue;
      const b=sampleLane(other,other.length);
      if(a.dx*b.dx+a.dz*b.dz<.78)continue;
      for(let d=Math.min(35,lane.length-7,other.length-7);d>=0;d-=1){
        const p=sampleLane(lane,lane.length-d),q=sampleLane(other,other.length-d);
        if(Math.hypot(p.x-q.x,p.z-q.z)>4.5)continue;
        for(const [x,y] of [[lane,other],[other,lane]]){
          if(!tapers.has(x))tapers.set(x,{inset:0,peers:new Set()});
          const group=tapers.get(x);
          group.inset=Math.max(group.inset,d+3);
          group.peers.add(y);
        }
        break;
      }
    }
    inputs.get(lane.to).push(lane);
  }
  return tapers;
}

// Diagnostics: with a map set, every step records per car id why a car at a junction was or was not admitted
// (check-traffic-density.mjs --explain). Off in the game.
let explained=null;
export function explainJunctions(map){explained=map;}
// options.transit: a stand-in for the lane simulation's transit (transit-follow-traffic.js, carBubble + transitFollow).
export function createDrivers(net,scheduled=()=>[],display=()=>[],options={}) {
  const tickBodies=bodyArena();
  const {profile}=net;
  const eligible=prepareTripRoutes(net);
  // New trips enter at open network approaches or leave the tip of a local
  // access branch. Splitting a long street must not create another origin.
  const ports=eligible.filter(l=>!l.incoming.some(p=>p.privateTraffic) &&
    (!l.accessOnly || Number.isFinite(l.outboundSteps)));
  let cars=[],tick=null,serial=0,desiredPopulation=0;
  // The opt-in lane preview seeds local roads and admits cars at the boundary.
  // Vehicles near the camera or in the protected set may not be culled on contact.
  // The normal timetable renderer does not start this simulation.
  const bubbleOn=Boolean(net.limits?.carBubble);
  let bubble=null,bubbleSet=new Set(),bubbleLanes=bubbleOn?[]:eligible,bubblePorts=bubbleOn?[]:ports;
  const bubbleStats={fed:0,dropped:0,removedByTransit:0,reseeds:0,removedWhy:{},overlapInViewS:0,patienceReleases:0,carOverlapPairS:0,busDrains:0};
  // A lead car can retry a blocked movement after a wait. The signal gate
  // and physical transit clearance still apply even on an aged request.
  const PATIENCE_S=net.limits?.bubblePatience??8;
  // Counting variants: signal priority for transit (bubblePriority, the cap in seconds) and no admission into a bus's
  // lane near an unsignalled junction mouth while the bus is due (bubbleMouth, metres).
  const priority=bubbleOn && net.limits?.bubblePriority>0 ? createTransitPriority(net,{cap:net.limits.bubblePriority}) : null;
  priority?.install();
  const laneMid=new Map();
  const portSet=new Set(ports);
  const midOf=l=>{let m=laneMid.get(l);if(!m){const p=l.parts[l.parts.length>>1];m=[p.x+p.dx*p.length/2,p.z+p.dz*p.length/2];laneMid.set(l,m);}return m;};
  let filledAt=null;
  function setBubble(lonLat,radius){
    if(!bubbleOn)return;
    if(!lonLat){bubble=null;bubbleSet=new Set();bubbleLanes=[];bubblePorts=[];return;}
    const [x,z]=net.project(lonLat);
    if(bubble && bubble.r===radius && Math.hypot(x-bubble.x,z-bubble.z)<25)return;
    const jump=!bubble || !filledAt || bubble.r!==radius || Math.hypot(x-filledAt.x,z-filledAt.z)>radius/2;
    bubble={x,z,r:radius};
    if(jump)filledAt=bubble;
    if(net.limits?.mobileLanes)transit.setArea?.(x,z,radius,jump);
    bubbleLanes=eligible.filter(l=>{const [mx,mz]=midOf(l);return Math.hypot(mx-x,mz-z)<=radius;});
    bubbleSet=new Set(bubbleLanes);
    bubblePorts=bubbleLanes.filter(l=>portSet.has(l) || l.incoming.some(p=>p.privateTraffic && !bubbleSet.has(p)));
    if(tick!==null && updateStands(tick) && !jump)desiredPopulation=Math.min(population(net.clock(tick).level,tick),carCap);
    if(jump && tick!==null){
      // A paused clock won't take the next simulation step. Publish the new neighbourhood
      // at the existing tick, retaining every bus in its existing timeline.
      tickBodies.reset();
      fillBubble(tick);
      generation++;
    }
  }
  const routing=options.transit?.stands ? terminalRouting(options.transit.stands) : null;
  net.standQueue=routing?.reserved;
  function updateStands(time){return routing?.update(bubbleSet,time);}
  function fillBubble(t){
    // Keep the cars still inside; seed the bubble's empty lanes at the demand spacing.
    const before=cars.length;
    cars=cars.filter(c=>{
      if(bubbleSet.has(c.lane)||protectedIds.has(c.id))return true;
      const body=privateBody(c,c.m,t,tickBodies.take());
      return view ? visible(body.x,body.z) : Math.hypot(body.x-bubble.x,body.z-bubble.z)<bubble.r;
    });
    bubbleStats.dropped+=before-cars.length;bubbleStats.reseeds++;
    const occupied=new Set(cars.map(c=>c.lane));
    const bodies=collisionIndex(),buses=collisionIndex();
    for(const c of cars)bodies.add(privateBody(c,c.m,t,tickBodies.take()));
    for(const body of scheduledBodies(display(),net))buses.add(body);
    for(const body of transit.bodies())buses.add(body);
    for(let seconds=1;seconds<=8;seconds++)
      for(const body of transit.forecast(t+seconds))buses.add(body);
    const spatial=busSpatialIntent(t),level=net.clock(t).level;
    desiredPopulation=Math.min(population(level,t),carCap);
    for(const l of bubbleLanes){
      if(occupied.has(l))continue;
      const headway=bubbleHeadway(l,t);
      // A jump gets no warm-up arrivals. Compute demand over the whole
      // link, then place the cars only where the intersection is clear.
      const first=l.incoming.length>1?12:6;
      const last=l.length-Math.max(l.next.length>1?14:5,driverStopInset(l,4.6));
      if(!Number.isFinite(headway) || last<first)continue;
      const count=Math.min(1+Math.floor((last-first)/7),Math.floor(l.length/headway+fraction(l.id)));
      if(!count)continue;
      const pitch=Math.min(headway,(last-first)/Math.max(1,count-1));
      const start=first+fraction('queue/'+l.id)*(last-first-(count-1)*pitch);
      for(let i=0;i<count && cars.length<carCap;i++)
        spawn(l,start+i*pitch,l.id+'/b'+t+'/'+serial++,undefined,bodies,buses,t,spatial);
    }
  }
  const checkpoints=new Map();
  let previousTransit;
  const holds=new Map(),history=new Map();
  const transit=options.transit??createTransitMotion(scheduled,net);
  transit.attachCars?.(()=>cars);
  // Knot corrections (traffic/knot-corrections): knotSlide lets a car touching a bus slide along it without real
  // overlap (clearAdvance); knotUnyield lets a car whose body blocked a bus's last step stop yielding to that bus.
  // Both off: today's simulation.
  const slideOn=Boolean(net.limits?.knotSlide || net.limits?.knotCorrections);
  // yieldOutsideSweep (traffic/knot-corrections, B): a car yields outside a transit vehicle's swept area (its whole
  // body through the movement, rear swing included), never inside it, and is not admitted into a junction a moving
  // vehicle sweeps before the car has cleared it. Off: today's yield and admission.
  const sweepOn=Boolean(net.limits?.yieldOutsideSweep);
  const sweepStats={capped:0,skippedInside:0,heldB2:0,maxB2Wait:0,escapes:0};
  // knotRecovery (R): a bus-car pair in mutual hold 45 s is released toward each other only (real overlap still
  // forbidden), then the car may reverse up to 1 m (knot-recovery.js). Off: today's simulation.
  const recoveryOn=Boolean(net.limits?.knotRecovery);
  let recovery=recoveryOn?createKnotRecovery():null;
  // carRelease (project, 13 Dec: cars are scenery, buses and trolleybuses must run): a private car held in a mutual
  // hold with a transit vehicle for RELEASE_S is taken out of the lane simulation, but only where the user cannot see
  // it. Visibility comes from setView (the camera's ground centre and radius of drawn cars, plus a margin); with no view
  // set nothing is released, unless the headless harness says so (carReleaseHeadless). Transit is never removed, nor a
  // protected car (selected, followed, details open). Boundary entries refill toward the demand table as for any car
  // that leaves. Off: today's simulation.
  const releaseOn=Boolean(net.limits?.carRelease), releaseHeadless=Boolean(net.limits?.carReleaseHeadless);
  const watchKnots=recoveryOn || releaseOn, RELEASE_S=20, VIEW_MARGIN_M=80;
  let view=null, protectedIds=new Set();
  const releaseSince=new Map(), releaseStats={released:0,byMinute:new Map(),mutualPairs:[]};
  const visible=(x,z)=>view ? view.some(v=>Math.hypot(x-v.x,z-v.z)<v.radius+VIEW_MARGIN_M) : !releaseHeadless;
  const unyieldOn=Boolean(net.limits?.knotUnyield || net.limits?.knotCorrections);
  const tapers=bubbleOn?mergeApproaches(net.lanes.values()):new Map();
  function driverStopInset(lane,length){
    // A short turning approach can end inside the through vehicle's
    // swept envelope even when its centre is behind the stop line.
    if(bubbleOn && lane.length>length+4 && lane.length<18 && lane.next.some(m=>m.lane.incoming.some(other=>other!==lane && other.way!==lane.way)))
      return Math.max(stopInset(lane,length),Math.min(lane.length-length/2-.5,length/2+5));
    if(bubbleOn && shortTurnMerge(lane,length))
      return Math.max(shortTurnStopInset(lane,length),Math.min(lane.length-length/2-.5, length/2+4));
    if(bubbleOn && lane.junction!=='roundabout' &&
      lane.next.some(move=>move.lane.junction==='roundabout'))
      return Math.max(stopInset(lane,length),length/2+4);
    if(tapers.has(lane))return Math.max(stopInset(lane,length),tapers.get(lane).inset+length/2);
    const mapped=stopInset(lane,length);
    if(bubbleOn && lane.signal && !lane.signalRoots && lane.length<20){
      const inset=scheduled.holdSetback?.(lane)??0;
      if(inset>0)return Math.max(mapped,length/2+inset);
    }
    if(bubbleOn && lane.signal && lane.length<20 && lane.length>=length+standstill+1)
      return Math.min(mapped,lane.length-length/2-standstill);
    if(bubbleOn && lane.junctionInset!=null && lane.length>20)
      return Math.max(mapped+2.5,length/2+(scheduled.holdSetback?.(lane)??0));
    if(lane.junctionInset==null)return mapped;
    return Math.max(mapped,length/2+(scheduled.holdSetback?.(lane)??0));
  }
  function protectedPocket(car,move=car.next){
    const lane=move?.lane;
    if(!lane || !lane.signal && !lane.crossings.length && !lane.controls.some(c=>c.kind==='stop'))return null;
    // A distinct controller needs its own stop. If the car fits entirely
    // between nodes it can queue there instead of waiting for both greens.
    if(bubbleOn && lane.signal && lane.signal!==car.lane.signal && lane.length>=car.length+standstill+1){
      const inset=scheduled.holdSetback?.(lane)??0;
      if(inset+car.length+standstill<=lane.length)return null;
      return lane;
    }
    if(bubbleOn && lane.signalRoots && lane.signal===car.lane.signal)return lane;
    const clearance=connectorExit(car.lane,lane)+car.length/2+.5;
    return lane.length-driverStopInset(lane,car.length)<clearance?lane:null;
  }
  function advancePlanned(car,distance){
    const from=car.lane,move=car.next,lane=move.lane;
    const state={...car,lane,m:0,connector:{old:from,turn:move.turn},changing:null,visits:car.visits+1,
      travel:car.travel+distance,history:from.way===lane.way?car.history:[...car.history,lane.way].slice(-net.historySize),
      localDestination:car.localDestination || !from.accessOnly && lane.accessOnly};
    state.next=pickMovement(state,lane,net);
    return state;
  }
  function busSpatialIntent(time){
    const intents=collisionIndex(),{paths,heads}=transit.intent(time,transitApproachMetres);
    for(const body of paths)intents.add(body);
    return {intents,active:paths.length,heads};
  }
  // seedOutsideIntent (traffic/knot-corrections, A): at a seed, no car whose body lies in a placed transit vehicle's
  // path within 40 m (dwelling vehicles included), and no front car of its lane whose stop position lies in one. A
  // refused placement is simply not made; boundary entries refill toward the demand table. Off: today's seed.
  const seedOutside=Boolean(net.limits?.seedOutsideIntent);
  let seedRefused=0,lastSeed=null;
  function spawn(lane,m,id,entrySpeed,bodies,buses,time,spatial,seedPaths=null){
    const body=profile.models?.length?trafficBody(profile,id):null;
    const desired=desiredSpeed(lane,id,profile), assertive=fraction('gap/'+id)<(profile.behaviour?.laneChange?.discretionaryShare??.2);
    // Existing traffic has already accelerated. Boundary entries start rolling,
    // with an individual response that stays with the driver for the whole trip.
    const speed = entrySpeed ?? desired * (.70 + .28 * fraction('cruise/' + id));
    // Estimated urban starts and following gaps for the local model.
    // Keep truck/van acceleration and the legacy controller unchanged.
    const power = (body?.body === 'truck' ? .9 : body?.body === 'van' ? 1.25 : bubbleOn ? 2.15 : 1.55)
      * (.72 + .62 * fraction('acceleration/' + id));
    const headway = (bubbleOn ? 1.1 : profile.behaviour?.laneChange?.minimumGapSeconds ?? 1.4)
      * ((assertive ? .72 : .94) + .43 * fraction('following/' + id));
    const c={id,lane,m,speed:Math.min(desired,speed),desired,assertive,length:body?.length??4.6,width:body?.width??1.8,
      power,headway,cornerSpeed:4.0+2.7*fraction('turn/'+id),
      travel:0,tripMetres:250+fraction('trip/'+id)*700,history:[lane.way],visits:0,wait:0,consider:0};
    c.next=pickMovement(c,lane,net);
    // A dense queue belongs on the parallel general lane. A moving
    // start in a shared lane also needs room for a bus to brake behind it.
    if(bubbleOn && lane.shared && bubbleHeadway(lane,time)<desired*1.5+standstill+c.length)return;
    const remaining=lane.length-m;
    // Seed traffic and boundary entries begin upstream of the control box.
    // They will cross it through ordinary clearance arbitration.
    if(c.next && (lane.junctionInset!=null || tapers.has(lane)) && remaining<driverStopInset(lane,c.length))return;
    const pose=privateBody(c,m,time,tickBodies.take());
    // Do not seed or admit a vehicle whose nearest legal connector opens
    // directly into an approaching transit movement. The entry can retry.
    if(spatial?.active && c.next && remaining<34 &&
        spatial.intents.query(pose,remaining+14) &&
        Number.isFinite(approachConflict(c,time,advancePlanned,remaining+14,spatial.intents,spatial.heads,false)))return;
    if(seedPaths){
      const inPath=p=>seedPaths.paths.nearby(p,1).some(b=>bodyOverlap(p,b,0)>0);
      if(inPath(pose)){seedRefused++;return;}
      if(seedPaths.front && c.next){
        const stopM=lane.length-Math.max(driverStopInset(lane,c.length),c.length/2+1);
        if(stopM>m && inPath(privateBody(c,stopM,time,tickBodies.take()))){seedRefused++;return;}
      }
    }
    for(const obstacle of [...bodies.nearby(pose),...buses.nearby(pose)])
      if(bodyOverlap(pose,obstacle))return;
    bodies.add(pose);cars.push(c);
  }
  function spacing(lane,level){
    return clamp(112.5/(.012+level)/lane.load,18,4500)/lane.demandScale;
  }
  // In the bubble with the far-traffic table (net.farDemand, traffic-far-demand.js): a lane's headway and entry
  // interval come from its link's density and flow for the hour; a lane with no link keeps laneDemand.
  const farDemand=()=>bubbleOn?net.farDemand:null;
  // A shared link needs room for a moving start and a clear junction
  // at both ends. Existing cars can use shorter links to continue a trip.
  function bubbleHeadway(lane,t){
    const r=farDemand()?.read(lane,t);
    if(net.standQueue?.has(lane) || lane.shared && lane.length<65)return Infinity;
    return r?clamp(1/Math.max(r.perMetre,1/4500),6.5,4500):spacing(lane,net.laneDemand(lane,t));
  }
  function population(level,t=tick??0){
    if(farDemand())return bubbleLanes.reduce((n,l)=>n+l.length/bubbleHeadway(l,t),0);
    return bubbleLanes.reduce((n,l)=>n+l.length/spacing(l,level),0);
  }
  // The device profile's bound on lane-simulated cars (`net.limits.cars`, REPORT.md sections 21 and 25): new cars
  // enter only below it. Without a bound the population is as before.
  const carCap=net.limits?.cars>0?net.limits.cars:Infinity;
  const cappedPopulation=level=>Math.min(population(level),carCap);
  function seed(at){
    cars=[];holds.clear();serial=0;tick=at;tickBodies.reset();
    if(recoveryOn)recovery=createKnotRecovery();
    updateStands(at);
    const level=net.clock(at).level;desiredPopulation=farDemand()?Math.min(population(level,at),carCap):cappedPopulation(level);
    const bodies=collisionIndex(), buses=collisionIndex();
    const parked=scheduledBodies(display(),net);
    transit.seed(at,parked);
    for(const body of [...parked,...transit.bodies()])buses.add(body);
    // Cold starts place moving traffic between junctions. Leave space for
    // bus departures already under way and for vehicles clearing a junction.
    for(let seconds=1;seconds<=8;seconds++)
      for(const body of transit.forecast(at+seconds))buses.add(body);
    const spatial=busSpatialIntent(at);
    let paths=null;seedRefused=0;
    if(seedOutside){
      paths=collisionIndex();
      for(const [id,state] of transit.snapshot())if(state.footprints?.length){
        for(const body of state.footprints)paths.add(body);
        for(const body of scheduled.pathAhead?.(id,state.progress,40,true)??[])paths.add(body);
      }
    }
    for(const l of bubbleLanes){
      // Signal queues are already part of the link mean. A moving start
      // uses the flowing fraction. Form a stopped queue only on the entry
      // of a closed controller, never on a short internal crossing link.
      const table=farDemand()?.read(l,at);
      const signal=table && net.lamp(l,at);
      const queued=signal && signal!=='green' && !l.signalRoots && table.movingPerMetre<table.perMetre;
      const motion=queued ? undefined : table?.movingPerMetre;
      const places=[];
      const headway=bubbleOn
        ? Math.max(bubbleHeadway(l,at),motion==null ? 0 : 1/Math.max(motion,1/4500))
        : spacing(l,net.laneDemand(l,at));
      for(let m=6+fraction(l.id)*headway;m<l.length-5;m+=headway){
        if(l.incoming.length>1 && m<12 || l.next.length>1 && l.length-m<14)continue;
        places.push(m);
      }
      if(queued){
        const line=l.length-driverStopInset(l,4.6);
        for(let i=0;i<places.length;i++)places[i]=line-(places.length-1-i)*8;
      }
      places.forEach((m,i)=>m>=4 && spawn(l,m,l.id+'/'+at+'/'+serial++,queued?0:undefined,bodies,buses,at,spatial,
        paths&&{paths,front:i===places.length-1}));
    }
    // Above the profile's car cap the seeded cars are thinned evenly, by a stable draw per car (demand scaled down
    // everywhere, not cut by distance from anything).
    if(cars.length>carCap){
      const keep=carCap/cars.length;
      cars=cars.filter(c=>fraction('cap/'+c.id)<keep);
    }
    if(net.limits?.recordSeed)lastSeed={at,refused:seedRefused,cars:cars.map(c=>({id:c.id,lane:c.lane.id,m:c.m,next:Boolean(c.next)}))};
  }
  function advance(t,capture){
    if(capture){
      previousTransit=transit.frame();
      for(const c of cars)c.displayStart={lane:c.lane,m:c.m,connector:c.connector,
        changing:c.changing?{...c.changing}:null,next:c.next,length:c.length,width:c.width,id:c.id,speed:c.speed};
    }
    const standsChanged=updateStands(t);
    const beforeBuses=transit.bodies();
    tickBodies.reset();
    const bodies=collisionIndex();
    for(const c of cars)bodies.add(privateBody(c,c.m,t-step,tickBodies.take()));
    const stationary=display(),parked=scheduledBodies(stationary,net);
    const clearedPath=[];
    if(beforeBuses.length || parked.length){
      for(const car of cars){
        if(!car.committed && !(car.connector && car.m<connectorExit(car.connector.old,car.lane)+car.length/2))continue;
        // A stopped car keeps its actual occupied box, without indefinitely
        // booking empty future space in front of the vehicle it is following.
        if(car.wait>=3)continue;
        const pocket=protectedPocket(car);
        if(car.committed && pocket){
          const clearance=car.lane.length-car.m+pocket.length+car.length/2+.5;
          for(const {body} of movementSweep(car,t-step,advancePlanned,Math.min(clearance,25),null,tickBodies))clearedPath.push(body);
        }else clearedPath.push(...junctionBodies(car,t-step,null,tickBodies));
      }
    }
    transit.advance(t,bubbleOn?collisionIndex():bodies,bubbleOn?[...parked]:[...parked,...clearedPath],recoveryOn?recovery.transitRelease():null);
    if(bubbleOn){
      const transitNow=collisionIndex();
      // Conservative check against incoming transit before private cars advance.
      for(const body of transit.bodies())transitNow.add(body);
      const before=cars.length;
      const snap=transit.snapshot();
      cars=cars.filter(c=>{const body=privateBody(c,c.m,t,tickBodies.take());const hit=transitNow.nearby(body).find(o=>bodyOverlap(body,o,0)>.05);
        if(hit && net.limits?.recordRemovals){const s=snap.get?.(hit.id),cos=body.dx*hit.dx+body.dz*hit.dz,row=s?.rows?.[0];
          const k=(c.speed<.3?'stopped car':'moving car')+(row?.lane===c.lane?(row.m<c.m?', bus behind on its lane':', bus ahead on its lane'):row?', bus on another lane':', bus off the network')
            +(cos>.7?', same way':cos<-.7?', opposite':', crossing')+(s?.st?.atBudget?', bus at its floor ('+s.st.floorBudget+' s, '+(s.st.lagMetres>50?'>50':s.st.lagMetres>10?'10-50':'<10')+' m behind)':s?.st?.followHeld?', bus held':'')+((s?.st?.speed??0)<.3?', bus stopped':', bus moving')
            +(row?.lane===c.lane?', gap '+Math.round(c.m-row.m-(row.length+c.length)/2):'');
          bubbleStats.removedWhy[k]=(bubbleStats.removedWhy[k]??0)+1;
          if(row && row.lane!==c.lane && (bubbleStats.examples??=[]).length<8)bubbleStats.examples.push({bus:hit.id,part:hit.part,busLane:row.lane.id,busOff:row.lane.offsetM,busM:+row.m.toFixed(1),
            carLane:c.lane.id,carOff:c.lane.offsetM,carM:+c.m.toFixed(1),lat:+Math.abs((hit.x-body.x)*-body.dz+(hit.z-body.z)*body.dx).toFixed(2),
            lon:+((hit.x-body.x)*body.dx+(hit.z-body.z)*body.dz).toFixed(1),connector:Boolean(c.connector),carNext:c.next?.lane.id});}
        // Only out of view (cars are scenery); in view the car stays and the overlap is counted. Its bus keeps to the
        // queue in the first place (transit-follow-traffic.js), bounded by its 240 s budget.
        if(hit && (protectedIds.has(c.id) || visible(body.x,body.z))){bubbleStats.overlapInViewS+=step;c.contactSince=null;return true;}
        if(!hit){c.contactSince=null;return true;}
        // A sweep against the previous pose can clear on the next step.
        // Allow a full intent horizon to drive out before off-screen recovery.
        c.contactSince??=t;
        return t-c.contactSince<8;});
      bubbleStats.removedByTransit+=before-cars.length;
    }
    let inWay=null;
    if(unyieldOn)for(const [bus,ids] of transit.blockingCars())for(const id of ids)
      ((inWay??=new Map()).get(id)??inWay.set(id,new Set()).get(id)).add(bus);
    const ignoreFor=car=>{
      const base=inWay?.get(car.id)??null;
      const r=recoveryOn?recovery.forCar(car.id):null;
      if(r?.phase!=='car')return base;
      const set=new Set(base??[]);set.add(r.bus);return set;
    };
    const rows=ordered([...cars,...[...transit.rows(),...stationary].filter(row=>row.lane)]);
    priority?.update(t,transit.snapshot(),rows,step);
    if(bubbleOn)for(const c of cars)if(c.holdsBus>=t-2)for(const o of rows.get(c.lane.id)??[])
      if(o!==c && o.m>c.m && o.history && !(o.holdsBus>=t-2))o.holdsBus=t;
    const near=new Map(), grants=new Set(), yieldToBus=new Set(), intentStops=new Map(),
      demand=net.clock(t).level;
    const afterBuses=transit.bodies();
    const buses=sweptBusIndex(beforeBuses,[...afterBuses,...parked],transit.forecast(t+step));
    const busMovements=sweptBusIndex(beforeBuses,[...afterBuses,...parked],
      [...transit.forecast(t+1),...transit.forecast(t+2)]);
    const checkBus=beforeBuses.length || afterBuses.length || parked.length;
    const spatial=busSpatialIntent(t);
    // B: the swept area = published paths (spatial.intents) + current footprints + 0.5 m samples over the first 6 m.
    let nearSweep=null;
    if(sweepOn){
      nearSweep=collisionIndex();
      for(const [id,state] of transit.snapshot())if(state.footprints?.length){
        for(const body of state.footprints)nearSweep.add({...body,aheadM:0});
        for(const body of scheduled.pathAhead?.(id,state.progress,6,true,.5)??[])nearSweep.add(body);
      }
    }
    const sweptBy=body=>sweptIds(body,[spatial.intents,nearSweep]);
    // The last metre on the car's lane, from `from` back at most 12 m, where its whole body is outside every swept
    // area; null when the car's own body is already inside one (transit-sweep.js).
    const clearStop=(car,from)=>{
      const r=clearStopMetre(car.m,from,m=>privateBody(car,m,t,tickBodies.take()),[spatial.intents,nearSweep]);
      if(r.inside)sweepStats.skippedInside++;if(r.capped)sweepStats.capped++;
      return r.metre;
    };
    const intentConflict=(car)=>{
      if(!spatial.active || car.committed || !car.next || car.changing)return Infinity;
      const left=car.lane.length-car.m;
      if(left>privateApproachMetres)return Infinity;
      const start=privateBody(car,car.m,t,intentStart);  // only asked about, never kept
      if(!spatial.intents.query(start,left+exitClearanceMetres))return Infinity;
      return approachConflict(car,t,advancePlanned,Math.min(66,left+exitClearanceMetres),spatial.intents,spatial.heads,true,ignoreFor(car));
    };
    for(const c of cars){
      if(c.changing && t-c.changing.start-(c.changing.blocked??0)>=4)c.changing=null;
      if(!bubbleOn || c.wait>=6)laneChange(c,rows,net,t,driverStopInset);
      // A following bus must let its leader finish a permitted crossing.
      // clearAdvance still tests actual vehicle bodies on every step.
      const clearingSignal=c.lane.signalRoots && c.enteredSignal===c.lane.signal.id;
      const conflict=bubbleOn && (c.holdsBus>=t-2 || clearingSignal) ? Infinity : intentConflict(c);
      if(Number.isFinite(conflict) && (!bubbleOn || c.wait<9)){
        const line=c.lane.length-Math.max(driverStopInset(c.lane,c.length),c.length/2+busYieldSetback);
        const stop=Math.max(c.m,Math.min(line,c.m+conflict-2.1));
        if(!sweepOn)intentStops.set(c,stop);
        else{const clear=clearStop(c,stop);if(clear!=null)intentStops.set(c,clear);}
      }
      if(c.next && c.lane.length-c.m<driverStopInset(c.lane,c.length)+Math.max(6,c.speed*2.2)){
        const key=c.lane.to;
        if(!near.has(key))near.set(key,[]);
        if(!neighbors(rows.get(c.lane.id),c).ahead)near.get(key).push(c);
      }
    }
    const merging=new Set();
    if(tapers.size)for(const car of cars){
      if(car.committed && tapers.has(car.lane))merging.add(car.lane);
      if(tapers.has(car.connector?.old) && car.m<connectorExit(car.connector.old,car.lane)+car.length/2)
        merging.add(car.connector.old);
    }
    const alternatives=new Map(),claims=collisionIndex(),pathCache=new Map();
    function clearancePath(car){
      if(pathCache.has(car))return pathCache.get(car);
      const old=car.connector?.old;
      const remaining=car.lane.length-car.m;
      const rear=car.length/2+.5;
      const active=old && car.m<connectorExit(old,car.lane)+rear;
      let distance=active?connectorExit(old,car.lane)+rear-car.m:0;
      if(car.next && (car.committed || remaining<driverStopInset(car.lane,car.length)+3)){
        const pocket=protectedPocket(car);
        if(pocket || junctionMovement(car) || car.next.lane.incoming.length>1)
          distance=remaining+(pocket?pocket.length:connectorExit(car.lane,car.next.lane))+rear;
      }
      const path=distance>0?[...movementSweep(car,t,advancePlanned,Math.min(distance,25),null,tickBodies)]:[];
      pathCache.set(car,path);
      return path;
    }
    for(const c of cars){
      const inPocket=c.connector && c.m<connectorExit(c.connector.old,c.lane)+c.length/2;
      if(!inPocket && !(c.committed && (junctionMovement(c) || protectedPocket(c))))continue;
      // Waiting releases the claim on empty road, but never releases the
      // rectangle occupied by the vehicle at a distinct adjacent OSM node.
      if(c.wait>=3){const body=privateBody(c,c.m,t-step,tickBodies.take());body.occupied=true;claims.add(body);}
      else for(const {body} of clearancePath(c))claims.add(body);
    }
    // B2 (transit-sweep.js sweepArrival): not admitted while a moving vehicle sweeps the car's clearance path first.
    function b2Blocks(car){
      const r=sweepArrival(clearancePath(car),car.speed,car.b2Wait??0,spatial.intents,spatial.heads);
      if(r.escape)sweepStats.escapes++;
      return r.blocks;
    }
    function canClearExit(car,move){
      const meters=car.length+standstill+(move.turn==='through'?0:connectorExit(car.lane,move.lane));
      const link=move.lane,pocket=protectedPocket(car,move);
      if(pocket){
        // A short exit with an upstream stop line cannot hold a whole
        // vehicle. Use its control before the upstream connector starts.
        const aspect=net.lamp(pocket,t);
        if(aspect && (aspect!=='green' || net.lamp(pocket,t+1.5)!=='green' ||
            !net.queues.serviceOpen(pocket,t)))return false;
        if(!aspect && pocket.controls.some(c=>c.kind==='stop') && car.wait<1)return false;
        if(pocket.crossings.some(c=>net.pedestrian(c,t)!=null))return false;
        const onward=advancePlanned({...car,next:move},car.lane.length-car.m).next;
        if(!onward || !receivingSpace(onward.lane,car.length+standstill+
            connectorExit(pocket,onward.lane),lane=>laneTail(lane,car.width)))return false;
      }
      if(!receivingSpace(link,meters,lane=>laneTail(lane,car.width)))return false;
      return !checkBus || !blockedPastShortLink(car,link,t,net,busMovements);
    }
    for(const [key,approach] of near){
      if(bubbleOn){
        const held=(holds.get(key)??[]).filter(r=>r.until>t);
        if(held.length)holds.set(key,held);else holds.delete(key);
        const reserved=held.slice();
        for(const c of approach){
          if(c.committed)continue;
          if(c.wait>=5 && (!canClearExit(c,c.next) || net.standQueue?.has(c.next.lane)) && !c.changing && t>=(c.reconsider??0)){
            c.reconsider=t+3;
            const old=c.next.lane;
            const options=legalMovements(c,c.lane,net).filter(m=>!net.standQueue?.has(m.lane) && m.lane.accessOnly===old.accessOnly &&
              (m.lane.way===old.way && m.lane.direction===old.direction ||
                c.wait>=32 && !old.accessOnly && !c.lane.accessOnly) && canClearExit(c,m));
            const move=options.find(m=>m.lane.way===old.way && Math.abs(m.lane.order-c.lane.order)<=1)
              ?? options.find(m=>m.lane.way!==old.way);
            if(move){c.next=move;continue;}
          }
          const l=c.lane, prior=c.lastEntry?.permit;
          const within=c.enteredSignal && c.enteredSignal===l.signal?.id && prior?.signal===c.enteredSignal;
          const signal=within?null:net.lamp(l,t);
          if(signal && signal!=='green' && !(signal==='amber' && c.speed>1 && c.speed**2/5>l.length-c.m-c.length/2)){
            explained?.set(c.id,'signal '+signal);continue;
          }
          // If the next link cannot store the car, wait upstream until
          // its signal also clears. Never issue a permit for a red exit.
          const pocket=protectedPocket(c);
          if(pocket && (!pocket.signalRoots || pocket.signal!==l.signal)){
            const aspect=net.lamp(pocket,t);
            if(aspect && aspect!=='green')continue;
          }
          if(l.crossings.some(v=>net.pedestrian(v,t)!=null) ||
              pocket?.crossings.some(v=>net.pedestrian(v,t)!=null))continue;
          if(!signal && l.controls.some(v=>v.kind==='stop') && c.wait<1)continue;
          // Counting floor (bubbleMode 'follower'): pure followers, signals as gates, no other junction logic.
          if(net.limits?.bubbleMode==='follower'){grants.add(c);continue;}
          if(c.wait<9 && !within && (intentStops.has(c) || checkBus && junctionMovement(c) && junctionBlocked(c,t,busMovements,ignoreFor(c)))){yieldToBus.add(c);continue;}
          if(reserved.some(r=>movementsConflict(c,r)))continue;
          // Before entering a divided junction, look through its internal
          // links and allow five metres beyond the outbound connector.
          if(c.next.lane.signalRoots && !l.signalRoots){
            let next=advancePlanned(c,l.length-c.m),exitFrom=c;
            for(let i=0;i<4 && next.next && next.lane.signalRoots;i++){
              exitFrom=next;
              next=advancePlanned(next,next.lane.length);
            }
            const open=lane=>receivingSpace(lane,c.length+standstill+5,l=>laneTail(l,c.width));
            // After a long wait the driver can take a clear adjacent exit
            // on the same road. Keep that legal choice through the internal
            // links instead of switching lanes inside the intersection.
            if(!open(next.lane)){
              if(c.wait<40)continue;
              const alt=legalMovements(exitFrom,exitFrom.lane,net).find(move=>move.lane.way===next.lane.way &&
                move.lane.direction===next.lane.direction && Math.abs(move.lane.order-next.lane.order)===1 && open(move.lane));
              if(!alt)continue;
              alternatives.set(c,{from:exitFrom.lane,move:alt});
            }
          }
          if(c.next.lane.incoming.length>1 && !receivingSpace(c.next.lane,c.length+standstill,lane=>laneTail(lane,c.width)))continue;
          const gap=!approach.some(b=>b!==c && !b.committed && !b.lane.signalRoots && !intentStops.has(b) && (!net.lamp(b.lane,t) || net.lamp(b.lane,t)==='green') && movementsConflict(c,b) && hasPriority(b,c,net,t));
          const holding=c.holdsBus>=t-2, patience=holding || l.signalRoots?0:PATIENCE_S;
          if(!gap && c.wait<patience)continue;
          if(!gap){bubbleStats.patienceReleases++;if(holding)bubbleStats.busDrains++;}
          const taper=tapers.get(l);
          if(taper){
            if([...taper.peers].some(lane=>merging.has(lane)))continue;
            if(!receivingSpace(c.next.lane,c.length+standstill+6,lane=>laneTail(lane,c.width)))continue;
            merging.add(l);
          }
          if((l.length<18 && l.next.some(m=>m.lane.incoming.length>1)) || shortTurnMerge(c.lane,c.length) || (c.lane.junction!=='roundabout' && c.next?.lane.junction==='roundabout')){
            // Hold an entry until its physical merge corridor is clear.
            // Circulating cars retain priority and need no future-path claim.
            const path=clearancePath(c);
            if(crossingClaimBlocked(path,claims) || crossingClaimBlocked(path,bodies,true))continue;
            for(const {body} of path)claims.add(body);
          }
          grants.add(c);
          reserved.push(c);
        }
        continue;
      }
      // On prolonged spillback, try a clear legal receiving lane before
      // committing. Through drivers may take another public street after
      // a longer wait. A destination trip keeps its local branch.
      for(const car of approach){
        if(car.committed || car.wait<24 || t<(car.reconsider??0))continue;
        const aspect=net.lamp(car.lane,t);
        if(aspect && aspect!=='green')continue;
        car.reconsider=t+8;
        const blocked=move=>{
          if(!canClearExit(car,move))return true;
          const candidate={...car,next:move};
          return checkBus && (junctionBlocked(candidate,t,busMovements,ignoreFor(car)) || Number.isFinite(intentConflict(candidate)));
        };
        if(!blocked(car.next))continue;
        const old=car.next, sameRoad=m=>m.lane.way===old.lane.way && m.lane.direction===old.lane.direction;
        const moves=legalMovements(car,car.lane,net).filter(move=>move!==old &&
          move.lane.accessOnly===old.lane.accessOnly && (sameRoad(move) ||
            car.wait>=75 && !car.lane.accessOnly && !old.lane.accessOnly));
        moves.sort((a,b)=>Number(sameRoad(b))-Number(sameRoad(a)) ||
          Math.abs(a.lane.order-car.lane.order)-Math.abs(b.lane.order-car.lane.order));
        const clear=moves.find(move=>!blocked(move));
        if(clear){
          car.next=clear;
          intentStops.delete(car);
        }
      }
      const reserved=(holds.get(key)??[]).filter(r=>r.until>t);
      if(reserved.length)holds.set(key,reserved);else holds.delete(key);
      // `held` records why a car at a junction was not admitted (diagnostics only, explainJunctions()).
      const held=(c,reason)=>{explained?.set(c.id,reason);return false;};
      const candidates=approach.filter(c=>{
        if(reserved.some(r=>movementsConflict(c,r)))return held(c,'conflicting movement still reserved');
        if(!c.committed && (intentStops.has(c) ||
          checkBus && junctionMovement(c) && junctionBlocked(c,t,busMovements,ignoreFor(c))) &&
          !(sweepOn && !intentStops.has(c) && sweptBy(privateBody(c,c.m,t,tickBodies.take())).size)){
          yieldToBus.add(c);
          return held(c,intentStops.has(c)?'stopped for an approaching bus':'bus in the junction');
        }
        if(sweepOn && !c.committed && checkBus && b2Blocks(c)){
          c.b2Wait=(c.b2Wait??0)+step;sweepStats.heldB2++;sweepStats.maxB2Wait=Math.max(sweepStats.maxB2Wait,c.b2Wait);
          return held(c,'a moving bus will sweep the junction first');
        }
        if(sweepOn)c.b2Wait=0;
        const l=c.lane,within=c.enteredSignal && c.enteredSignal===l.signal?.id,
          signal=within?null:net.lamp(l,t);
        if(!canClearExit(c,c.next))return held(c,'no room to clear the exit');
        if(signal==='green' && !net.queues.serviceOpen(l,t))return held(c,'queue service closed on green');
        if(signal && signal!=='green' && !(signal==='amber' && c.speed>1 && c.speed**2/5>l.length-c.m-c.length/2))return held(c,'signal '+signal);
        if(!signal && l.controls.some(v=>v.kind==='stop') && c.wait<1)return held(c,'stop sign');
        if(l.crossings.some(v=>net.pedestrian(v,t)!=null))return held(c,'pedestrian on the crossing');
        return true;
      });
      // For simultaneous arrivals right-hand priority can form a cycle. Age breaks that tie.
      while(candidates.length){
        const winner=candidates.find(a=>candidates.every(b=>a===b || !movementsConflict(a,b) || hasPriority(a,b,net,t)))
          ??candidates.reduce((a,b)=>a.wait>b.wait || (a.wait===b.wait && a.id<b.id)?a:b);
        const path=clearancePath(winner);
        // A different OSM node can occupy this turn's physical corridor.
        // Check the actual bodies before granting entry, while the car can
        // still stop upstream. Same-flow following remains longitudinal.
        if(crossingClaimBlocked(path,claims) || crossingClaimBlocked(path,bodies,true)){
          held(winner,'path claimed by another movement');
          candidates.splice(candidates.indexOf(winner),1);
          continue;
        }
        grants.add(winner);
        explained?.set(winner.id,'admitted');
        for(const {body} of path)claims.add(body);
        for(let i=candidates.length-1;i>=0;i--){
          if(candidates[i]!==winner && movementsConflict(winner,candidates[i]))held(candidates[i],'gave way to a conflicting movement');
          if(candidates[i]===winner || movementsConflict(winner,candidates[i]))candidates.splice(i,1);
        }
      }
    }
    const done=new Set(),entering=new Map();
    // Keep the rear of a turning car in the previous lane's following
    // calculation until the connector clears, including diverging exits.
    const clearing=new Map();
    if(bubbleOn)for(const car of cars){
      const old=car.connector?.old;
      if(!old || car.m>=connectorExit(old,car.lane)+car.length/2)continue;
      const rear=car.m-car.length/2;
      if(!clearing.has(old) || clearing.get(old).rear>rear)clearing.set(old,{rear,speed:car.speed});
    }
    const before=new Map();
    for(const [id,list] of rows){
      for(let i=0;i<list.length;i++){
        const car=list[i];
        if(!car.history || car.lane.id!==id)continue;
        let j=i-1;
        while(j>=0 && !aheadObstacle(list[j],car,car.lane))j--;
        before.set(car,list[j]);
      }
    }
    function laneTail(lane,width) {
      return rows.get(lane.id)?.findLast(row=>(!bubbleOn || row.lane===lane || row.changing?.from===lane) && longitudinalObstacle(row,lane,width));
    }
    function admit(lane,m,length,width){
      // Another incoming movement or a newly admitted car may already occupy the
      // entrance even when the previous tick's lane tail has moved away.
      const last=entering.get(lane.id);
      if(last!=null && last<m+length/2+standstill)return false;
      const tail=laneTail(lane,width);
      return !tail || tail.lane.id!==lane.id || tail.m-tail.length/2>=m+length/2+standstill;
    }
    for(const c of cars){
      const rec=recoveryOn?recovery.forCar(c.id):null;
      if(rec?.phase==='reverse'){
        // R step 2: reverse along the lane at 0.5 m/s, never through a body (the partner by real overlap only).
        const back=Math.min(REVERSE_STEP_M,rec.reverseLeft),m2=c.m-back;
        let ok=back>0 && m2-c.length/2>=0;
        if(ok){
          const body=privateBody(c,m2,t,tickBodies.take());
          for(const o of bodies.nearby(body))if(o.id!==c.id && bodyOverlap(body,o)>0){ok=false;break;}
          if(ok)for(const o of buses.nearby(body))if(bodyOverlap(body,o,o.id===rec.bus?0:undefined)>0){ok=false;break;}
        }
        if(ok){c.m=m2;rec.reverseLeft-=back;rec.reversed+=back;}else rec.stuck=true;
        c.speed=0;c.braking=true;c.reversing=ok;c.wait+=step;
        bodies.add(privateBody(c,c.m,t,tickBodies.take()));
        continue;
      }
      if(rec?.phase==='hold'){
        c.speed=0;c.braking=true;c.reversing=false;c.wait+=step;
        bodies.add(privateBody(c,c.m,t,tickBodies.take()));
        continue;
      }
      if(recoveryOn)c.reversing=false;
      const lane=c.lane,front0=before.get(c);
      const front=rec?.phase==='car' && (front0?.busId??front0?.id)===rec.bus?null:front0;
      // Use start-of-step snapshots for the leader even when it has just left the lane.
      const prev=front?history.get(front.id):null;
      let gap=front?(prev?.m??front.m)-c.m-(front.length+c.length)/2:Infinity, lead=prev?.speed??front?.speed??0;
      const end=lane.length,controlled=lane.signal || lane.controls.length || lane.crossings.length || lane.next.length>1;
      const stopMargin=yieldToBus.has(c)?Math.max(driverStopInset(lane,c.length),c.length/2+busYieldSetback):driverStopInset(lane,c.length);
      let stopAt=Math.max(0,Math.min(end-stopMargin,intentStops.get(c)??Infinity));
      if(sweepOn && yieldToBus.has(c) && !intentStops.has(c)){const clear=clearStop(c,stopAt);if(clear!=null)stopAt=clear;}
      if(intentStops.has(c)){
        const headroom=stopAt-c.m+standstill;
        if(headroom<gap){gap=headroom;lead=0;}
      }
      if((c.next && !c.committed && !grants.has(c) && (controlled || near.has(lane.to))) ||
          waitAtTerminalSignal(c,net,t)){
        const g=stopAt-c.m+standstill;
        if(g<gap){gap=g;lead=0;}
      }
      // In the bubble the successor lane's tail stays the leader after admission too (no body test replaces it).
      if(c.next && (!c.committed || bubbleOn)){
        const tail=laneTail(c.next.lane,c.width);
        if(watchKnots)c.tailBus=tail?.busId??null;
        if(tail && tail!==c){
          const g=end-c.m+tail.m-(c.length+tail.length)/2;
          if(g<gap){gap=g;lead=tail.speed;}
        }
      }
      if(lane.junction==='roundabout' || c.next?.lane.junction==='roundabout'){
        // A vehicle can span several short roundabout links. Follow its
        // selected route beyond the next link to find the actual queue tail.
        let route=c, distance=lane.length-c.m, segment=distance;
        for(let hop=0;hop<8 && route.next && distance<30;hop++){
          route=advancePlanned(route,segment);
          const occupants=rows.get(route.lane.id);
          for(const other of occupants??[]){
            if(other.id===c.id || !other.history || other.lane!==route.lane)continue;
            const g=distance+other.m-(c.length+other.length)/2;
            if(g<gap){gap=g;lead=other.speed??0;}
          }
          if(route.lane.junction!=='roundabout')break;
          segment=route.lane.length;
          distance+=segment;
        }
      }
      const leaving=clearing.get(lane);
      if(leaving){
        const g=end-c.m+leaving.rear-c.length/2;
        if(g<gap){gap=g;lead=leaving.speed;}
      }
      // On a tight bend a longitudinal gap can overstate bumper clearance.
      if(bubbleOn && front?.history && c.lane.parts.length>1 && gap<6) {
        const a=sampleLane(lane,c.m),b=sampleLane(lane,prev?.m??front.m);
        const physical=(b.x-a.x)*a.dx+(b.z-a.z)*a.dz;
        const span=front.length*Math.abs(b.dx*a.dx+b.dz*a.dz)+front.width*Math.abs(b.dz*a.dx-b.dx*a.dz);
        gap=Math.min(gap,physical-(span+c.length)/2);
      }
      const target=c.next?.turn && c.next.turn!=='through' && end-c.m<14?Math.min(c.desired,c.cornerSpeed):c.desired;
      const accel=acceleration(c.speed,target,gap,lead,c.headway,c.power);
      const nextSpeed=Math.max(0,c.speed+step*accel);
      const planned=Math.min(Math.max(0,gap-standstill),step*(c.speed+nextSpeed)/2);
      const envelope=Math.min(Math.max(0,gap-standstill),planned+nextSpeed*step);
      const limitIds=watchKnots && c.wait>=10?new Set():null;
      const clear=clearAdvance(c,envelope,t,bubbleOn?busMovements:buses,bodies,slideOn || bubbleOn,rec?.phase==='car'?rec.bus:null,limitIds);
      if(watchKnots){c.limitIds=limitIds?.size?limitIds:null;c.frontBus=front0?.busId??null;}
      const requested=Math.min(planned,clear);
      const d=bubbleOn && requested>0 ? privateAdvance(c,requested,t,bodies) : requested;
      c.braking=accel<-.8 || nextSpeed<.25 || d<planned-.01;
      c.speed=Math.min(nextSpeed,d/step+.05);c.wait=c.speed<.35?c.wait+step:0;
      c.room=Math.min(Math.max(0,gap-standstill-d),Math.max(0,clear-d));
      c.m+=d;c.travel+=d;
      bodies.add(privateBody(c,c.m,t,tickBodies.take()));
      if(grants.has(c) && c.m>=stopAt-.05 && !c.committed){
        c.committed=true;
        const alreadyReleased=c.enteredSignal && c.enteredSignal===lane.signal?.id &&
          c.lastEntry?.permit?.signal===c.enteredSignal;
        c.permit=alreadyReleased?c.lastEntry.permit:{time:t,lane:lane.id,signal:lane.signal?.id,
          aspect:net.lamp(lane,t)};
        const pocket=protectedPocket(c);
        if(bubbleOn)c.relief=alternatives.get(c);
        c.pocketExit=pocket?advancePlanned(c,lane.length-c.m).next:null;
        c.pocketSignal=pocket?.signal?.id;
        c.pocketPermit=bubbleOn && pocket?.signalRoots && c.pocketSignal && c.pocketSignal===lane.signal?.id
          ? c.permit : pocket?{time:t,lane:pocket.id,signal:c.pocketSignal,aspect:net.lamp(pocket,t)}:null;
        const list=holds.get(lane.to)??[];
        // Stop-line release and rear clearance concern a specific movement.
        // Through lanes with separate exits can discharge alongside one another.
        holds.set(lane.to,[...list,{lane,next:c.next,until:t+clamp((c.length+2)/Math.max(3,c.speed),.9,3.8)}]);
      }
      if(c.m>=end){
        if(!c.next){done.add(c);continue;}
        if(bubbleOn && !bubbleSet.has(c.next.lane) && !protectedIds.has(c.id)){done.add(c);bubbleStats.dropped++;continue;}
        if(!admit(c.next.lane,c.m-end,c.length,c.width)){
          c.m=end-.001;c.speed=0;c.braking=true;continue;
        }
        entering.set(c.next.lane.id,c.m-end-c.length/2);
        const old=lane,move=c.next;
        c.lastEntry={from:old.id,to:move.lane.id,permit:c.permit};
        c.permit=c.pocketPermit;
        c.pocketPermit=null;
        if(!old.accessOnly && move.lane.accessOnly)c.localDestination=true;
        c.m-=end;c.lane=move.lane;c.visits++;c.committed=Boolean(c.pocketExit);c.wait=0;c.changing=null;
        c.connector={old,turn:move.turn};
        const signal=c.lane.signal?.id;
        c.enteredSignal=signal && (old.signal?.id===signal || c.pocketSignal===signal)?signal:null;
        c.pocketSignal=null;
        if(c.history.at(-1)!==c.lane.way){
          c.history.push(c.lane.way);
          if(c.history.length>net.historySize)c.history.shift();
        }
        c.desired=desiredSpeed(c.lane,c.id,profile);
        // The upstream grant covers the whole short pocket. Stopping again
        // inside it would leave the rear across the entrance.
        c.next=c.pocketExit??pickMovement(c,c.lane,net);
        if(c.relief?.from===c.lane){c.next=c.relief.move;c.relief=null;}
        c.pocketExit=null;
      }
    }
    cars=cars.filter(c=>!done.has(c));
    if(bubbleOn && net.limits?.recordRemovals){
      const index=collisionIndex(),own=cars.map(c=>{const b={...privateBody(c,c.m,t,tickBodies.take()),id:c.id};index.add(b);return b;});
      for(const b of own)for(const o of index.nearby(b))if(o.id>b.id && bodyOverlap(b,o,0)>.05)bubbleStats.carOverlapPairS+=step;
    }
    // A terminal can release the last closed feeder between demand samples.
    // Reopen it immediately even when the previous population budget was zero.
    if(standsChanged || t%30===0)desiredPopulation=farDemand()?Math.min(population(demand,t),carCap):cappedPopulation(demand);
    if(Number.isInteger(t) && cars.length<desiredPopulation)for(const l of bubblePorts){
      if(cars.length>=desiredPopulation)break;
      if(bubbleOn && (net.standQueue?.has(l) || l.shared))continue;
      const demandHere=net.laneDemand?.(l,t)??demand, far=farDemand()?.read(l,t);
      // Do not feed the saturated table flow straight into an urban queue.
      // Bound the admission rate to one car per 4 s, or 8 s on bus links.
      const interval=far?Math.max(l.served?8:4,Math.round(1/Math.max(far.flow,1/3600)))
        :Math.round(12/clamp((.007+demandHere)*l.load/2,.015,2)/l.demandScale);
      const phase=Math.floor(fraction(l.id)*interval);
      if((t+phase)%interval)continue;
      if(bubbleOn){
        let busy=false;
        // Defer a boundary arrival if there is spillback within about
        // ten seconds at urban road speed. Follow the continuing lane
        // even where a side street breaks the chain of single exits.
        for(let lane=l,dist=0;lane && dist<145;){
          const q=laneTail(lane,1.8);
          if(q && q.speed<.3 && dist+q.m<145){busy=true;break;}
          dist+=lane.length;
          lane=lane.soleExit ?? lane.next.find(m=>m.turn==='through' && m.lane.privateTraffic && m.lane.order===lane.order)?.lane;
        }
        if(busy)continue;
      }
      const tail=laneTail(l,1.8);
      if(l.length>12 && (!tail || tail.m-tail.length/2>13) && admit(l,5,12,1.8)){
        if(bubbleOn && l.served && spatial.active){
          const p=l.parts[0],x=p.x-p.dz*l.offsetM,z=p.z+p.dx*l.offsetM;
          if(spatial.intents.nearby({x,z,length:22,width:4}).some(b=>Math.abs((b.x-x)*p.dz-(b.z-z)*p.dx)<3))continue;
        }
        const before=cars.length;spawn(l,5,l.id+'@'+t,1.3+2*fraction('entry/'+l.id+'/'+t),bodies,buses,t,spatial);
        if(bubbleOn)bubbleStats.fed+=cars.length-before;
      }
    }
    if(recoveryOn)recoverKnots(t,yieldToBus,intentStops);
    if(releaseOn)releaseKnots(t,yieldToBus,intentStops);
    tick=t;history.clear();
    for(const c of cars)history.set(c.id,{m:c.m,speed:c.speed});
  }
  // The bus-car pairs in mutual hold this step: the vehicle's step is failed by the car, and the car is stood and
  // limited by that vehicle (its body, leader or exit tail) or is yielding.
  function mutualPairs(yieldToBus,intentStops){
    const states=transit.snapshot(),byId=new Map(cars.map(c=>[c.id,c])),mutual=new Map();
    for(const [bus,s] of states){
      if(!s.blamed || !s.override?.holding || (s.override.speed??0)>=.05 || !s.footprints?.length)continue;
      for(const id of s.blamed){
        const c=byId.get(id);
        if(!c || c.speed>=.05 || c.wait<10)continue;
        if(c.limitIds?.has(bus) || c.frontBus===bus || c.tailBus===bus || yieldToBus.has(c) || intentStops.has(c))
          mutual.set(bus+'|'+id,{bus,car:c});
      }
    }
    return mutual;
  }
  // carRelease: take out the car of a pair held RELEASE_S, where it cannot be seen.
  function releaseKnots(t,yieldToBus,intentStops){
    const mutual=mutualPairs(yieldToBus,intentStops),gone=new Set();
    for(const key of [...releaseSince.keys()])if(!mutual.has(key))releaseSince.delete(key);
    releaseStats.mutualPairs=[];
    for(const [key,{bus,car}] of mutual){
      const since=releaseSince.get(key)??t;releaseSince.set(key,since);
      const body=privateBody(car,car.m,t);
      releaseStats.mutualPairs.push({bus,car:car.id,x:body.x,z:body.z,since});
      if(t-since<RELEASE_S || gone.has(car) || protectedIds.has(car.id) || visible(body.x,body.z))continue;
      gone.add(car);releaseSince.delete(key);
      releaseStats.released++;
      const minute=Math.floor(t/60);releaseStats.byMinute.set(minute,(releaseStats.byMinute.get(minute)??0)+1);
    }
    if(gone.size)cars=cars.filter(c=>!gone.has(c));
  }
  // R: find the bus-car pairs in mutual hold this step, then measure and advance each active recovery.
  function recoverKnots(t,yieldToBus,intentStops){
    const states=transit.snapshot(),byId=new Map(cars.map(c=>[c.id,c])),mutual=new Map();
    for(const [bus,s] of states){
      if(!s.blamed || !s.override?.holding || (s.override.speed??0)>=.05 || !s.footprints?.length)continue;
      for(const id of s.blamed){
        const c=byId.get(id);
        if(!c || c.speed>=.05 || c.wait<10)continue;
        if(c.limitIds?.has(bus) || c.frontBus===bus || c.tailBus===bus || yieldToBus.has(c) || intentStops.has(c))
          mutual.set(bus+'|'+id,{bus,car:id});
      }
    }
    recovery.observe(t,mutual);
    for(const [key,r] of [...recovery.active]){
      const s=states.get(r.bus),c=byId.get(r.car),front=s?.footprints?.[0];
      if(!c || !front){recovery.advance(key,t,{gone:true});continue;}
      const body=privateBody(c,c.m,t);
      r.busStart??={x:front.x,z:front.z};r.carStart??={lane:c.lane.id,m:c.m};
      if(r.phase==='car' && r.carPhaseStart==null)r.carPhaseStart={lane:c.lane.id,m:c.m};
      if(r.phase==='hold' && r.busAtHold==null)r.busAtHold={x:front.x,z:front.z};
      const moved=(a,b)=>Math.hypot(a.x-b.x,a.z-b.z);
      const from=r.carPhaseStart??r.carStart;
      recovery.advance(key,t,{
        separated:s.footprints.every(f=>bodyOverlap(body,f,SEPARATION_M)===0),
        transitMoved:moved(front,r.busStart)>=MOVED_M,
        carMoved:c.lane.id!==from.lane || c.m-from.m>=MOVED_M,
        reverseStuck:Boolean(r.stuck),
        partnerMovedLength:r.busAtHold!=null && moved(front,r.busAtHold)>=front.length,
      });
    }
  }
  // Rewind checkpoints: 24 by default; a device profile bounds them in megabytes (`net.limits.checkpointMb`) by the
  // measured cost of a copied car (CHECKPOINT_CAR_BYTES), never fewer than 2 (REPORT.md section 25).
  const checkpointLimit=()=>{
    const mb=net.limits?.checkpointMb;
    if(!(mb>0))return 24;
    return clamp(Math.floor(mb*1048576/(Math.max(1,cars.length)*CHECKPOINT_CAR_BYTES)),2,24);
  };
  function saveCheckpoint(){
    // A checkpoint retains the entire service snapshot, regardless of
    // local car count. Re-seed on phone seeks instead of caching 24 copies.
    if(net.limits?.mobileLanes)return;
    // Lane references and movement choices are immutable. Copy mutable driver state.
    checkpoints.set(tick,{cars:cars.map(c=>({...c,history:[...c.history],changing:c.changing?{...c.changing}:null})),
      holds:new Map(holds),population:desiredPopulation,previousTransit,transit:transit.snapshot()});
    const limit=checkpointLimit();
    while(checkpoints.size>limit)checkpoints.delete(checkpoints.keys().next().value);
  }
  // Incremented whenever the world is re-seeded or restored from a checkpoint: snapshots of two generations must
  // not be interpolated into each other (traffic-frames.js).
  let generation=0;
  // The start of a seek: seed or restore a checkpoint when the target is behind, too far ahead or nothing runs yet.
  function prepare(target,fastPlayback=false){
    if(tick===null || target<tick || target-tick>(fastPlayback?40:600)){
      generation++;
      const epoch=Math.floor(target/30)*30;
      const keys=[...checkpoints.keys()].filter(k=>k<=target && target-k<=30);
      if(keys.length){
        tick=Math.max(...keys);const cached=checkpoints.get(tick);
        cars=cached.cars.map(c=>({...c,history:[...c.history],changing:c.changing?{...c.changing}:null}));
        holds.clear();for(const [id,end] of cached.holds)holds.set(id,end);
        desiredPopulation=cached.population;
        previousTransit=cached.previousTransit;transit.restore(tick,cached.transit);
        updateStands(tick);
        if(recoveryOn)recovery=createKnotRecovery();
      }else seed(net.limits?.mobileLanes ? target-2 : epoch-12);
      history.clear();for(const c of cars)history.set(c.id,{m:c.m,speed:c.speed});
    }
  }
  function update(seconds,fastPlayback=false){
    const target=Math.ceil(seconds/step)*step;
    prepare(target,fastPlayback);
    while(tick<target){
      const nextTick=tick+step;
      advance(nextTick,nextTick===target || nextTick%30===0);
      if(tick%30===0)saveCheckpoint();
    }
  }
  function poses(center,radius,seconds,limit,fastPlayback=false){
    update(seconds,fastPlayback);
    const [x,z]=net.project(center),result=[];
    for(const c of cars){
      const start=c.displayStart, f=clamp(1+(seconds-tick)/step,0,1);
      if(f<1 && !start)continue;
      let state=c,m=c.m;
      if(f<1){
        if(start.lane===c.lane || start.lane.siblings.includes(c.lane)){
          m=start.m+(c.m-start.m)*f;
        }else{
          m=start.m+(start.lane.length-start.m+c.m)*f;
          if(m<start.lane.length)state=start;else m-=start.lane.length;
        }
      }
      const lane=state.lane;
      let indicator=state.changing?.indicator;
      const p=privateBody(state, Math.min(m,lane.length-.000001),state.changing?.waiting?tick:seconds);
      if(state.connector && m<connectorExit(state.connector.old,state.lane))indicator??=state.connector.turn;
      else if(state.next && lane.length-m<Math.max(12,c.speed*3))indicator??=state.next.turn;
      const dist=(x-p.x)**2+(z-p.z)**2;
      if(dist<=radius**2)result.push({id:c.id,lane:lane.id,m,xy:net.unproject(p.x,p.z),dx:p.dx,dz:p.dz,
        speed:c.speed,braking:c.braking,length:c.length,width:c.width,lastEntry:c.lastEntry,indicator:['right','left'].includes(indicator)?indicator:null,
        deck:lane.deck??lane.deck_outline_id,changingLane:Boolean(c.changing),dist});
    }
    return result.sort((a,b)=>a.dist-b.dist).slice(0,limit);
  }
  // Continuous running (traffic-worker.js): step forward towards `goal` until the deadline, never re-seeding for
  // being behind. The display lags instead of the world jumping (docs/MUNICIPAL.md, traffic worker protocol).
  function stepToward(goal,deadline=Infinity){
    if(tick===null || goal<tick){update(goal);return true;}
    const target=Math.ceil(goal/step)*step;
    while(tick<target && performance.now()<deadline){
      advance(tick+step,false);
      if(tick%30===0)saveCheckpoint();
    }
    return tick>=target;
  }
  const laneIndex=new Map();
  {let i=0;for(const lane of net.lanes.values())laneIndex.set(lane,i++);}
  // Packed state at the current tick for the main thread. Cars: CAR_FIELDS numbers each (id number, x, z, dx, dz
  // in the network metre frame, speed, flags, lane index, metre on the lane, length, width); flags: 1 braking,
  // 2 changing lane, 4 left indicator, 8 right indicator. Transit: TRANSIT_FIELDS each (id number, lon, lat, yaw,
  // metre, offset, speed, elapsed delay, flags); flags: 1 hidden, 2 holding, 4 braking, 8 left, 16 right.
  // `name` turns a string id into a stable number (traffic-worker.js keeps the table).
  // take(n): a Float64Array of at least n numbers (the worker reuses the buffers the main thread returns); the
  // lengths in use are carsLength and transitLength.
  function pack(name,take=n=>new Float64Array(n)){
    const cars_=take(cars.length*CAR_FIELDS);
    let k=0;
    for(const c of cars){
      const lane=c.lane,m=Math.min(c.m,lane.length-.000001);
      let indicator=c.changing?.indicator;
      const p=privateBody(c,m,tick);
      if(c.connector && m<connectorExit(c.connector.old,c.lane))indicator??=c.connector.turn;
      else if(c.next && lane.length-m<Math.max(12,c.speed*3))indicator??=c.next.turn;
      cars_[k++]=name(c.id);cars_[k++]=p.x;cars_[k++]=p.z;cars_[k++]=p.dx;cars_[k++]=p.dz;cars_[k++]=c.speed;
      cars_[k++]=(c.braking?1:0)|(c.changing?2:0)|(indicator==='left'?4:indicator==='right'?8:0);
      cars_[k++]=laneIndex.get(lane);cars_[k++]=m;cars_[k++]=c.length;cars_[k++]=c.width;
    }
    const frame=transit.frame(),transit_=take(frame.poses.size*TRANSIT_FIELDS);
    k=0;
    for(const [id,pose] of frame.poses){
      transit_[k++]=name(id);
      transit_[k++]=pose.xy?.[0]??NaN;transit_[k++]=pose.xy?.[1]??NaN;transit_[k++]=pose.xy?.[2]??NaN;
      transit_[k++]=pose.meter??NaN;transit_[k++]=pose.offset??NaN;transit_[k++]=pose.speed??0;
      transit_[k++]=pose.elapsedDelay??0;
      transit_[k++]=(pose.hidden?1:0)|(pose.holding?2:0)|(pose.braking?4:0)|
        (pose.indicator==='left'?8:pose.indicator==='right'?16:0);
    }
    return {time:tick,generation,cars:cars_,transit:transit_,carsLength:cars.length*CAR_FIELDS,transitLength:frame.poses.size*TRANSIT_FIELDS};
  }
  // A seek: restore a checkpoint or re-seed when the target is behind or more than 600 s ahead, else step there.
  const seekTo=seconds=>update(seconds);
  return {poses,stepToward,seekTo,pack,transitStates:()=>transit.snapshot(),get seedRefused(){return seedRefused;},get sweepStats(){return sweepStats;},get recoveryStats(){return recovery?.stats??null;},
    get releaseStats(){return releaseStats;},get bubbleStats(){return {...bubbleStats,priority:priority?.report()??null,cars:cars.length,lanes:bubbleLanes.length};},setBubble,get desiredPopulation(){return desiredPopulation;},
    setView(list){view=list?.length?list:null;},setProtected(ids){protectedIds=new Set(ids??[]);},isVisible:(x,z)=>visible(x,z),get lastSeed(){return lastSeed;},get tick(){return tick;},get generation(){return generation;},transitFrame(seconds){
    update(seconds);
    const frame=transit.frame();
    if(seconds===tick || !previousTransit)return frame;
    const f=clamp(1+(seconds-tick)/step,0,1),poses=new Map();
    for(const [id,prev] of previousTransit.poses){
      const next=frame.poses.get(id);
      if(!prev.xy || !next?.xy){poses.set(id,prev);continue;}
      const mix=(a,b)=>a+f*(b-a);
      const delta=next.xy[2]-prev.xy[2];
      const xy=[mix(prev.xy[0],next.xy[0]),mix(prev.xy[1],next.xy[1]),
        prev.xy[2]+f*Math.atan2(Math.sin(delta),Math.cos(delta))];
      poses.set(id,{...prev,xy,meter:mix(prev.meter,next.meter),offset:mix(prev.offset,next.offset),
        rig:interpolateTransitRig(prev.rig,next.rig,f),
        speed:mix(prev.speed,next.speed),elapsedDelay:mix(prev.elapsedDelay,next.elapsedDelay)});
    }
    for(const [id,next] of frame.poses)if(!poses.has(id))poses.set(id,{hidden:true,elapsedDelay:next.elapsedDelay});
    return {time:seconds,poses};
  }};
}
