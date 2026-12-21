// SPDX-License-Identifier: GPL-3.0-or-later
const keys=['trip','fromCity','fromAirport','toAirport'];
export const cityId=value=>typeof value==='string' && value.length<=48 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
export const icao=value=>typeof value==='string' && /^[A-Z]{4}$/.test(value);

export function readTicket(params) {
  if(params.get('trip')!=='1'||keys.some(key=>params.getAll(key).length!==1)) return null;
  const fromCity=params.get('fromCity'),fromAirport=params.get('fromAirport'),toAirport=params.get('toAirport');
  return cityId(fromCity)&&icao(fromAirport)&&icao(toAirport)?{fromCity,fromAirport,toAirport}:null;
}

// A handoff is an opening instruction, never part of a shared view or refresh.
export function consumeTicket(url,history) {
  const params=url.searchParams;
  // The transit viewer also uses ?trip=<service ID>, including numeric IDs.
  if(!params.has('trip')||!keys.slice(1).some(key=>params.has(key))) return null;
  const ticket=readTicket(params);
  for(const key of keys) params.delete(key);
  try { history.replaceState(history.state,'',url.href); } catch { return null; }
  return ticket;
}
