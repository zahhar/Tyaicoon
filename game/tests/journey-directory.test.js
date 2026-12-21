// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {confirmDeparture,directory,course,destinations,resolveArrival,readCard,readIndex} from '../src/journey-directory.js';
import {consumeTicket,readTicket} from '../src/journey-ticket.js';
import {selectPostcard} from '../src/postcard-page.js';

const gate=(icao,lat=0,lon=0)=>({icao,name:'Test field',lon,lat});
const card=(id,...airports)=>({id,version:1,play:'https://'+id+'.example.org/game/',name:id,engine:'abc1234',airports});
const a=card('harbor',gate('ZZAA')),b=card('orchard',gate('ZZBB',1),gate('ZZCC',2));
const c=card('grove',gate('ZZCC',2));
const snapshot={version:1,cities:[a,b,c]};
const index={...snapshot,checkedAt:new Date().toISOString()};
const response=data=>Response.json(data);

test('one route per airport, editions disambiguated by site, no route back to the same city',()=>{
  const routes=destinations(a,readIndex(index),'ZZAA');
  assert.deepEqual(routes.map(r=>[r.city.id,r.airport.icao]),[['grove','ZZCC'],['orchard','ZZBB'],['orchard','ZZCC']]);
  assert.equal(routes[2].url.href,b.play+'?trip=1&fromCity=harbor&fromAirport=ZZAA&toAirport=ZZCC');
  assert.deepEqual(destinations(a,index.cities,'ZZDD'),[]);
  const ticket=readTicket(routes[2].url.searchParams);
  assert.deepEqual(resolveArrival(b,index.cities,ticket),{city:a,airport:a.airports[0],here:b.airports[1]});
  for(const [key,value] of [['fromCity','orchard'],['fromAirport','ZZZZ'],['toAirport','ZZAA']])
    assert.equal(resolveArrival(b,index.cities,{...ticket,[key]:value}),null);
});

test('consume handoff once, retaining the city camera, building animation and fragment',()=>{
  const url=new URL(b.play+'?trip=1&fromCity=harbor&fromAirport=ZZAA&toAirport=ZZBB&arrive=a&time=13:42#park');
  const h={state:{n:2},replaceState(state,title,path){assert.equal(state,h.state);assert.equal(path,url.href);}};
  assert.equal(selectPostcard({shots:[{}]},url.searchParams,{last:0,travel:true}),-1);
  assert.equal(selectPostcard({shots:[{}]},url.searchParams,{last:0}),0);
  for(const id of ['1','1234','other']) {
    const transit=new URL(b.play+'?trip='+id);
    assert.equal(consumeTicket(transit,h),null);
    assert.equal(transit.search,'?trip='+id);
  }
  assert.equal(consumeTicket(url,h).toAirport,'ZZBB');
  assert.equal(url.href,b.play+'?arrive=a&time=13%3A42#park');
  assert.equal(consumeTicket(url,h),null);
  for(const extra of ['&trip=1','&fromCity=harbor','&toAirport=ZZCC','&fromAirport=AAAA'])
    assert.equal(readTicket(new URLSearchParams('trip=1&fromCity=harbor&fromAirport=ZZAA&toAirport=ZZBB'+extra)),null);
  assert.equal(readTicket(new URLSearchParams('trip=1&fromCity=https://bad.example&fromAirport=ZZAA&toAirport=ZZBB')),null);
});

test('the catalogue rejects unsafe URLs, confusing labels and ambiguous IDs',()=>{
  for(const play of ['http://a.example/','https://a.example/?next=b','https://a.example/#x',
    'https://a.example@b.example/','https://127.0.0.1/','https://xn--p.example.org/','https://a.example/../',
    'https://a.example:8080/','https://a.localhost/','javascript:void(0)']) assert.throws(()=>readCard({...a,play}));
  assert.throws(()=>readCard({...a,name:'Airport\u202e'}));
  assert.throws(()=>readIndex({...index,cities:[a,a]}));
  assert.throws(()=>readCard({...a,airports:[gate('ABCD'),gate('ABCD')]}));
  assert.throws(()=>readCard({...a,airports:[gate('ABCD',100)]}));
});

test('fresh published index supersedes bundled cards, then a removal takes effect on reopening',async()=>{
  let live=index;
  const book=await directory(a.play,async (url,options)=>{
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    assert.equal(options.referrerPolicy,'no-referrer');
    return response(String(url).endsWith('/city.json')?a:live);
  });
  assert.equal((await book.list()).cities.length,3);
  live={...index,cities:[]};
  assert.deepEqual(await book.list(),{cities:[],live:true});
});

test('a bundled list can be read but cannot authorize a departure when checks fail',async()=>{
  for(const stale of [snapshot,{...index,checkedAt:'2000-01-01T00:00:00Z'},{...index,version:3},null]){
    const book=await directory(a.play,url=>String(url).endsWith('/city.json')?response(a):
      String(url).endsWith('/cities.json')?response(snapshot):stale?response(stale):new Response('x',{status:503}));
    assert.deepEqual(await book.list(),{cities:snapshot.cities,live:false});
  }
  await assert.rejects(directory(a.play,()=>response(b)),/another site/);
  await assert.rejects(directory(a.play,()=>new Response('x'.repeat(65537))),/Oversize/);
});

test('the initial heading crosses the antimeridian in the short direction',()=>{
  assert.equal(course({lon:179,lat:0},{lon:-179,lat:0}),90);
  assert.equal(course({lon:-179,lat:0},{lon:179,lat:0}),270);
});

test('selection must still match a live listing for both sites',async()=>{
  const selected=destinations(a,index.cities,'ZZAA').at(-1);
  const check=(cities,live=true)=>confirmDeparture({home:a,list:async()=>({cities,live})},'ZZAA',selected);
  assert.equal((await check(index.cities)).url.href,selected.url.href);
  for(const cities of [[a,c],[b,c],[a,{...b,play:'https://replacement.example.org/'}],
    [a,{...b,airports:[gate('ZZBB')]}],[{...a,airports:[gate('ZZDD')]},b]]) assert.equal(await check(cities),null);
  assert.equal(await check(index.cities,false),null);
});

test('all combinations of air, rail, coach and ferry expose only usable flight routes',()=>{
  const cities=[];
  for(let mask=1;mask<16;mask++) {
    const row={...card('city-'+mask),version:2};
    const gateways=['train','bus','ship'].filter((_,i)=>mask&(2<<i))
      .map(mode=>({mode,code:'CENTRAL',lat:1,lon:2,name:'Terminal'}));
    if(gateways.length) row.gateways=gateways;
    if(mask&1) row.airports=[gate('ZZAA')];
    else delete row.airports;
    cities.push(row);
  }
  const flights=readIndex({version:2,cities});
  assert.equal(flights.length,8);
  for(const row of cities) {
    const home=readCard(row);
    assert.equal(destinations(home,flights,'ZZAA').length,row.airports?7:0);
  }
  assert.throws(()=>readCard({...a,version:2,airports:[],gateways:[]}));
  assert.throws(()=>readCard({...cities[1],gateways:[...cities[1].gateways,...cities[1].gateways]}));
});

test('arrival reads overlap, live removals win and a saved arrival cannot authorize departure',async()=>{
  const ticket={fromCity:b.id,fromAirport:'ZZBB',toAirport:'ZZAA'};
  for(const offline of [true,false]) {
    const calls=[];
    let release;
    const gate=new Promise(resolve=>{release=resolve;});
    const request=async url=>{
      calls.push(new URL(url).pathname.split('/').pop());
      await gate;
      if(String(url).includes('githubusercontent')) {
        if(offline) throw Error('offline');
        return response({...index,cities:[a]});
      }
      return response(String(url).endsWith('/city.json')?a:snapshot);
    };
    const pending=directory(a.play,request,ticket);
    assert.deepEqual(calls.sort(),['cities.json','city.json','index.json']);
    release();
    const book=await pending;
    assert.equal(book.arrival?.city.id,offline?b.id:undefined);
    assert.equal(await confirmDeparture(book,'ZZAA',destinations(a,index.cities,'ZZAA')[0]),null);
  }
});
