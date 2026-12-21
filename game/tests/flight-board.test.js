import test from 'node:test';
import assert from 'node:assert/strict';
import { applyBoard } from '../src/flight-board.js';

const days=['2026-12-20','2026-12-21','2026-12-22','2026-12-23','2026-12-24','2026-12-25','2026-12-26'];
const now=Date.parse('2026-12-21T12:00:00Z');
const flight=(date=days[1],minute=600,number='QZ123')=>({
  date,minute,direction:'arrival',flight_number:number,other_iata:'ABC',airline_name:'Example'
});
function fixture() {
  const block={schedule:{version:1,airport:'ZZZZ',timeZone:'Europe/Vilnius',flights:[
    {weekday:0,minute:600,direction:'arrival',other_iata:'ABC',origin:'YYYY'}
  ]},options:{brands:{Example:'QZX'},airports:{YYYY:[1,2]}}};
  const feed={version:1,airport:'ZZZZ',timeZone:'Europe/Vilnius',days,
    retrieved_at:'2026-12-21T11:00:00Z',flights:days.flatMap(d=>[flight(d),{...flight(d,900,'QZ456'),direction:'departure'}])};
  return {block,feed};
}
function status(date,flights) {
  return {date,retrieved_at:'2026-12-21T11:50:00Z',expires_at:'2026-12-21T12:20:00Z',flights:[...flights, {...flight(date,900,'QZ456'),direction:'departure',status:{code:'SCH',cancelled:false}}]};
}
test('uses the weekly board with known airport mappings and preserves options',()=>{
  const {block,feed}=fixture();
  const result=applyBoard(block,feed,days[1],now);
  assert.equal(result.mode,'schedule');
  assert.equal(result.block.options,block.options);
  assert.equal(result.block.schedule.flights.length,14);
  assert.equal(result.block.schedule.flights[0].other_airport,'YYYY');
  assert.equal(result.block.schedule.flights[0].boardInfo.kind,'scheduled');
  assert.equal(block.schedule.flights.length,1);
});
test('fresh status replaces the whole day, cancels and shifts across midnight',()=>{
  const {block,feed}=fixture();
  feed.status=status(days[1],[
    {...flight(days[1],1430),status:{code:'LAN',cancelled:false,actual:'2026-12-22T00:15',estimated:'2026-12-22T00:10'}},
    {...flight(days[1],620,'QZ124'),status:{code:'CNL',cancelled:true}},
    {...flight(days[1],700,'QZ125'),status:{code:'EST',cancelled:false,estimated:'2026-12-21T11:50'}}
  ]);
  const result=applyBoard(block,feed,days[1],now);
  assert.equal(result.mode,'status');
  assert.equal(result.cancelled,1);
  assert.equal(result.shifted,2);
  const a=result.block.schedule.flights.find(r=>r.flight_number==='QZ123');
  assert.equal(a.weekday,1);
  assert.equal(a.minute,15);
  assert.equal(a.boardInfo.kind,'actual');
  assert.equal(a.boardInfo.delayMinutes,25);
  assert.equal(result.block.schedule.flights.filter(r=>r.weekday===0).length,2);
});
test('expired, future or malformed status leaves schedule unchanged',()=>{
  for(const change of [
    {expires_at:'2026-12-21T11:59:00Z'},
    {retrieved_at:'2026-12-21T12:01:00Z'},
    {flights:[{...flight(),status:{code:'LAN',cancelled:false,actual:'bad'}}]}
  ]) {
    const {block,feed}=fixture();
    feed.status={...status(days[1],[{...flight(),status:{code:'CNL',cancelled:true}}]),...change};
    assert.equal(applyBoard(block,feed,days[1],now).mode,'schedule');
  }
});
test('previous status can carry a late arrival into the current day',()=>{
  const {block,feed}=fixture();
  feed.previousStatus=status(days[0],[{...flight(days[0],1430),
    status:{code:'LAN',cancelled:false,actual:'2026-12-21T00:05'}}]);
  const result=applyBoard(block,feed,days[1],now);
  const row=result.block.schedule.flights.find(r=>r.boardInfo.kind==='actual');
  assert.equal(row.weekday,0);
  assert.equal(row.minute,5);
  assert.equal(row.boardInfo.delayMinutes,15);
});
test('repeated identities are anonymized and untrusted fields are discarded',()=>{
  const {block,feed}=fixture();
  feed.flights.push({...flight(days[1],601),secret:'discard'});
  const result=applyBoard(block,feed,days[1],now);
  const anonymous=result.block.schedule.flights.find(r=>r.unassigned_service);
  assert.equal(anonymous.flight_number,null);
  assert.equal(anonymous.airline_name,null);
  assert.ok(result.block.schedule.flights.every(r=>!('secret' in r)));
});
test('rejects stale, future, uncovered and malformed boards',()=>{
  for(const change of [
    {retrieved_at:'2026-12-19T00:00:00Z'},
    {retrieved_at:'2026-12-21T13:00:00Z'},
    {days:[...days.slice(0,6),days[0]]},
    {flights:[{...flight(),minute:1440}]}
  ]) {
    const {block,feed}=fixture();
    assert.throws(()=>applyBoard(block,{...feed,...change},days[1],now));
  }
  const {block,feed}=fixture();
  assert.throws(()=>applyBoard(block,feed,'2027-01-01',now));
  assert.throws(()=>applyBoard(null,feed,days[1],now));
});
test('previous status outside the week contributes only events shifted into coverage',()=>{
  const {block,feed}=fixture();
  const prior='2026-12-19';
  feed.retrieved_at='2026-12-20T11:00:00Z';
  feed.previousStatus={...status(prior,[
    {...flight(prior,1430,'QZ124'),status:{code:'LAN',cancelled:false,actual:'2026-12-20T00:05'}},
    {...flight(prior,600,'QZ125'),status:{code:'LAN',cancelled:false,actual:'2026-12-19T10:00'}}
  ]),retrieved_at:'2026-12-20T11:50:00Z',expires_at:'2026-12-20T12:20:00Z'};
  // This is the day immediately preceding the board's first date.
  const result=applyBoard(block,feed,days[1],Date.parse('2026-12-20T12:00:00Z'));
  assert.ok(result.block.schedule.flights.some(r=>r.flight_number==='QZ124' && r.weekday===6));
  assert.ok(!result.block.schedule.flights.some(r=>r.flight_number==='QZ125'));
});
test('expires at the earliest active status boundary',()=>{
  const {block,feed}=fixture();
  feed.status=status(days[1],[{...flight(),status:{code:'SCH',cancelled:false}}]);
  feed.previousStatus={...status(days[0],[{...flight(days[0]),status:{code:'LAN',cancelled:false}}]),
    retrieved_at:'2026-12-21T11:40:00Z',expires_at:'2026-12-21T12:05:00Z'};
  const result=applyBoard(block,feed,days[1],now);
  assert.equal(result.expiresAt,Date.parse('2026-12-21T12:05:00Z'));
  assert.equal(applyBoard(block,feed,days[1],Date.parse('2026-12-21T12:05:00Z')).expiresAt,
    Date.parse('2026-12-21T12:20:00Z'));
});
test('accepts Python UTC timestamps and microsecond source sync times',()=>{
  const {block,feed}=fixture();
  feed.retrieved_at='2026-12-21T11:00:00.123456+00:00';
  feed.status=status(days[1],[{...flight(),status:{code:'LAN',cancelled:false,
    actual:'2026-12-21T10:01',source_sync_utc:'2026-12-21T11:49:00.000000Z'}}]);
  const result=applyBoard(block,feed,days[1],now);
  assert.equal(result.mode,'status');
  assert.equal(result.updatedAt,Date.parse(feed.status.retrieved_at));
  assert.equal(result.block.schedule.flights.find(f=>f.weekday===1).boardInfo.updatedAt, Date.parse(feed.retrieved_at));
});
test('incomplete boards fail and incomplete status leaves weekly schedule intact',()=>{
  const {block,feed}=fixture();
  assert.throws(()=>applyBoard(block,{...feed,flights:[]},days[1],now));
  assert.throws(()=>applyBoard(block,{...feed,flights:feed.flights.filter(r=>r.direction==='arrival')},days[1],now));
  feed.status={...status(days[1],[]),flights:[]};
  assert.equal(applyBoard(block,feed,days[1],now).mode,'schedule');
  assert.throws(()=>applyBoard({...block,schedule:{...block.schedule,flights:[]}},feed,days[1],now));
});
test('only approved carrier names reach the plan',()=>{
  const {block,feed}=fixture();
  feed.flights[0].airline_name='Unapproved';
  assert.equal(applyBoard(block,feed,days[1],now).block.schedule.flights.find(r=>r.weekday===6 && r.minute===600).airline_name,null);
});

test('the public board displays a cancellation while the aircraft is removed',()=>{
  const {block,feed}=fixture();
  feed.status=status(days[1],[{...flight(),status:{code:'CNL',cancelled:true}}]);
  const result=applyBoard(block,feed,days[1],now);
  assert.equal(result.rows.find(f=>f.flight_number==='QZ123').boardInfo.kind,'cancelled');
  assert.equal(result.block.schedule.flights.filter(f=>f.weekday===0 && f.direction==='arrival').length,0);
  assert.equal(result.cancelled,1);
});
