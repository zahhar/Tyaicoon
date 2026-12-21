// SPDX-License-Identifier: GPL-3.0-or-later
import {cityId,icao} from './journey-ticket.js';

const registry='https://raw.githubusercontent.com/shalenchanka/Tyaicoon-cities/published/index.json';
const label=(s,n)=>typeof s==='string' && s.trim() && [...s].length<=n && !/[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(s);
const coordinate=(value,max)=>Number.isFinite(value)&&Math.abs(value)<=max;

// Only a reviewed registry card supplies the destination. Never accept a URL
// in the handoff, even as a fallback for an unknown city.
function validSite(play) {
  if(typeof play!=='string'||play.length>2048 ||
     !/^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*\/(?:[a-zA-Z0-9._~-]+\/)*$/.test(play)) return false;
  const url=new URL(play);
  return !url.hostname.split('.').some(s=>s.startsWith('xn--')) && url.href===play && url.hostname.length<=253 && !/\.(localhost|local|internal|home\.arpa)$/.test(url.hostname);
}
export function readCard(card) {
  if(card?.version===2) {
    const {gateways=[],airports=[]}=card;
    if(!Array.isArray(gateways)||gateways.length>128||!Array.isArray(airports)||!(gateways.length+airports.length))
      throw Error('Invalid gateway list');
    const seen=new Set();
    for(const g of gateways) {
      if(!['train','bus','ship'].includes(g?.mode)||!label(g.code,24)||!/^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(g.code)||
          !label(g.name,100)||!coordinate(g.lat,90)||!coordinate(g.lon,180)||seen.has(g.mode+':'+g.code))
        throw Error('Invalid gateway');
      seen.add(g.mode+':'+g.code);
    }
    card={...card,airports};
  }
  if(![1,2].includes(card?.version)||!cityId(card.id)||!label(card.name,80)||!validSite(card.play)||
     typeof card.engine!=='string'||!/^[a-f0-9]{7,40}$/.test(card.engine)||
     !Array.isArray(card.airports)||(card.version===1&&!card.airports.length)||card.airports.length>32) throw Error('Invalid city card');
  const codes=new Set();
  for(const a of card.airports) {
    if(!icao(a?.icao)||codes.has(a.icao)||!label(a.name,100)||!coordinate(a.lat,90)||!coordinate(a.lon,180)||
       ('iata' in a && (typeof a.iata!=='string'||!/^[A-Z]{3}$/.test(a.iata)))) throw Error('Invalid airport');
    codes.add(a.icao);
  }
  return card;
}
export function readIndex(index) {
  if(![1,2].includes(index?.version)||!Array.isArray(index.cities)||index.cities.length>1000) throw Error('Unsupported directory');
  const ids=new Set(),sites=new Set();
  const flights=[];
  for(const row of index.cities) {
    const city=readCard(row);
    if(index.version===1 && city.version!==1) throw Error('Unexpected card version');
    if(ids.has(city.id)||sites.has(city.play)) throw Error('Ambiguous city');
    ids.add(city.id); sites.add(city.play);
    if(city.airports.length) flights.push(city);
  }
  return flights;
}
export function course(a,b) {
  const rad=Math.PI/180,lon=(b.lon-a.lon)*rad,x=a.lat*rad,y=b.lat*rad;
  return (360+Math.atan2(Math.sin(lon)*Math.cos(y),
    Math.cos(x)*Math.sin(y)-Math.sin(x)*Math.cos(y)*Math.cos(lon))/rad)%360;
}
export function registered(home,cities,origin) {
  return cities.some(city=>city.id===home.id && city.play===home.play && city.airports.some(a=>a.icao===origin));
}

// Never silently follow a changed host, directory or airport selection.
export async function confirmDeparture(book,origin,selected) {
  const {cities,live}=await book.list();
  if(!live||!registered(book.home,cities,origin)) return null;
  return destinations(book.home,cities,origin).find(r=>r.city.id===selected.city.id &&
    r.url.href===selected.url.href && r.city.name===selected.city.name && r.airport.name===selected.airport.name)??null;
}

export function destinations(home,cities,origin) {
  if(!home.airports.some(a=>a.icao===origin)) return [];
  return cities.filter(city=>city.id!==home.id && city.play!==home.play).flatMap(city=>city.airports.map(airport=>{
    const url=new URL(city.play);
    url.search=new URLSearchParams({trip:'1',fromCity:home.id,fromAirport:origin,toAirport:airport.icao});
    return {city,airport,url};
  })).sort((a,b)=>a.city.name.localeCompare(b.city.name,'en')||a.airport.icao.localeCompare(b.airport.icao,'en'));
}
export function resolveArrival(home,cities,ticket) {
  if(!ticket||ticket.fromCity===home.id) return null;
  const city=cities.find(c=>c.id===ticket.fromCity);
  const airport=city?.airports.find(a=>a.icao===ticket.fromAirport);
  const here=home.airports.find(a=>a.icao===ticket.toAirport);
  return airport&&here&&city.play!==home.play ? {city,airport,here} : null;
}

async function json(url,limit,request,timeout=3500) {
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeout);
  try {
    const response=await request(url,{credentials:'omit',referrerPolicy:'no-referrer',redirect:'error',
      cache:'no-cache',signal:controller.signal});
    if(!response.ok||!response.body||Number(response.headers.get('content-length'))>limit) throw Error('Directory unavailable');
    const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true});
    let size=0,text='';
    for(;;) {
      const {done,value}=await reader.read();
      if(done) return JSON.parse(text+decoder.decode());
      if((size+=value.byteLength)>limit) { await reader.cancel(); throw Error('Oversize directory'); }
      text+=decoder.decode(value,{stream:true});
    }
  } finally { clearTimeout(timer); }
}
async function liveCities(request,timeout) {
  const index=await json(registry,2000000,request,timeout);
  const age=Date.now()-Date.parse(index.checkedAt);
  if(!(age>=-300000 && age<48*3600000)) throw Error('Registry checks have expired');
  return readIndex(index);
}

export async function directory(href,request=fetch,ticket=null) {
  const base=new URL('.',href);
  const saved=timeout=>json(new URL('cities.json',base),2000000,request,timeout).then(readIndex);
  // One short time budget for landing. A saved origin can frame a shot, never authorize a departure.
  const budget=ticket?1600:undefined;
  const local=ticket && saved(budget).catch(()=>[]);
  const incoming=ticket && liveCities(request,budget).catch(()=>local);
  const home=readCard(await json(new URL('city.json',base),65536,request,budget));
  if(home.play!==base.href) throw Error('This card belongs to another site');
  let last,pending;
  async function load() {
    try {
      last=await liveCities(request);
      return {cities:last,live:true};
    } catch {
      last??=await saved();
      return {cities:last,live:false};
    } finally { pending=null; }
  }
  const arrival=ticket && resolveArrival(home,await incoming,ticket);
  return {home,arrival,list:()=>pending??=load()};
}
