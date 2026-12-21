// Short, connected readings for the selected feature. Keep the original rows in More.
import {about, dateText, metres, sourceLine} from './fact-text.js';
import {clockText, departureTime} from './transit-lookup.js';

import {citySettings} from '../city-settings.js';
const compass = ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'];
const fly = (lon, lat, distance = 160) => ({do: 'visit', lon, lat, distance});
const rideName = (mode, ref) => (mode === 'trolleybus' ? 'Trolleybus ' : 'Bus ') + ref;
const row = (key, label, text, source, extras = {}) => ({
  id: 'discover-' + key, label, text, source, sourceKey: source, status: 'derived', ...extras,
});

// Do not count the async reload of a selection as a new visit. Only the last ten hosts are retained.
function fresh(c, topic, bucket = "discoveries") {
  if (!c.rotation) return true;
  const recent = c.rotation[bucket] ??= new Map();
  if (recent.has(c.id)) return recent.get(c.id) === topic;
  const show = ![...recent.values()].includes(topic);
  recent.set(c.id, show ? topic : null);
  if (recent.size > 10) recent.delete(recent.keys().next().value);
  return show;
}

export function rideRows(c) {
  const stop = c.thing?.nearest_stop?.value;
  if (!c.card?.ride || !c.cardStop || !stop) return [];
  const [route, mode] = c.card.ride, [name, lon, lat] = c.cardStop;
  const source = citySettings.timetable + ' · ' + dateText(c.serviceDate);
  return [
    row('from', 'Nearby', `${stop.name} · ${about(stop.distance_m)}`, source,
      {method:'Straight line from the building centre to the platform.', destination:stop.name, range:stop.distance_m, action:c.fromAction}),
    row('ride', 'Direct', `${rideName(mode, route)} to ${name}`, source, {
      method:'A scheduled trip serves both stops in this order on the service day. Check departure times at the stop.',
      destination:name, action:fly(lon,lat)}),
  ];
}

function building(c, facts, extras) {
  const {story, place, ride} = c.card ?? {};
  const data = c.city.cards;
  const own = facts.find(r => ['state','inside','by','built','height','floors','operator'].includes(r.id));
  const lead = [];
  if (own && (!story || (story[0][0] === 'Nearby' && story.length < 3))) {
    const f = c.thing?.floors?.value;
    if (own.id === 'floors' && f?.purpose === 'Multi-apartment' && f.like && f.district) {
      const floors = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve'][f.floors] ?? f.floors;
      lead.push({...own, label:'Here', status:'derived', text: f.like === 1
        ? `The only ${floors}-storey apartment block recorded in ${f.district}.`
        : `One of ${f.like} ${floors}-storey apartment blocks in ${f.district}.`});
    } else lead.push(own);
  }
  if (story) {
    for (const [i, [label, text, key, target, destination]] of story.entries()) {
      const ref = c.card.sources?.[key] ?? data.sources?.[key];
      if (!ref) continue;
      lead.push(row(i, label, text, ref.name + ' · checked ' + dateText(ref.checked),
        {status:ref.status?.toLowerCase() ?? 'observed', url:ref.url, destination, action:target ? fly(...target) : null}));
    }
    return lead;
  }
  const district = c.thing?.district?.value?.name;
  if (c.card?.clue && place && fresh(c, place[0], 'localClues')) {
    const [name, lon, lat, distance, direction] = place;
    const source = 'OpenStreetMap · ' + dateText(c.sources?.osm?.snapshot);
    if (!lead.length && district) {
      const here = extras.find(r => r.id === 'district');
      if (here) lead.push({...here, text:district});
    }
    lead.push(row('place', 'Explore', `${name} · ${metres(distance)} ${compass[direction]}`, source, {
      method:'Straight line to the named map feature, rounded to 10 m.', destination:name, range:distance, action:fly(lon,lat,210)
    }));
    const terrain = Number.isFinite(c.card.groundChange);
    const counts = c.card.buildingCounts;
    const citation = counts ? 'Mapped buildings in the city scene' : terrain ? 'City terrain model'
      : c.card.reference ? citySettings.reference : source;
    lead.push(row('clue', c.card.compare ? 'Compare' : 'Look for', c.card.clue, citation, {
      destination:c.card.compareName, action:c.card.compare ? fly(...c.card.compare,210) : null,
      url:c.card.reference, method:counts
        ? 'Main building centres within 100 m of each pin. Outbuildings are excluded.'
        : terrain ? 'Ground elevation at the second point compared with the first, rounded to the nearest 5 m.'
          : 'Editorial note on the mapped place or a translation of its ' + citySettings.language + ' name.'
    }));
    return lead;
  }
  const here = extras.find(r => r.id === 'district');
  const stop = c.thing?.nearest_stop?.value;
  const street = c.street?.districts?.value;
  const other = street?.find(d => d !== district);
  const named = c.street?.named_after?.value?.map(v => v.label).filter(Boolean);
  const road = c.street?.name?.value;
  const onStreet = c.thing?.address?.value?.startsWith(road + ' ');
  if (ride && stop && c.cardStop && fresh(c, c.cardStop[0])) {
    lead.push(...rideRows(c));
  } else {
    const streetFact = (text, fact) => lead.push(row('road', 'Street', text, sourceLine(fact, c.sources), {method:fact.method}));
    if (onStreet && named?.length && named[0].length < 42) {
      streetFact('Named after ' + named[0] + '.', c.street.named_after);
    } else if (onStreet && c.street.addresses?.value === 1) {
      streetFact('The only registered address on this street.', c.street.addresses);
    } else if (onStreet && district && other && street.includes(district)) {
      streetFact(`This street has addresses in ${district} and ${other}.`, c.street.districts);
    } else if (district && here && !lead.length) lead.push({...here, text:district});
    const level = data.levels?.[c.card?.level];
    if (place && !c.card?.clue && fresh(c, place[0])) {
      const [name, lon, lat, distance, direction, source, rise] = place;
      lead.push(row('place', 'Explore', `${name} · ${metres(distance)} ${compass[direction]}`,
        source === 'osm' ? 'OpenStreetMap · ' + dateText(c.sources?.osm?.snapshot) : 'Mapped viewpoints in the city scene',
        {destination:name, range:distance, action:fly(lon,lat,240), method:'Straight line to the mapped point. Direction rounded to the nearest eighth turn.'}));
      if (rise && lead.length < 3) {
        lead.push(row('land', 'Terrain', `The ground there is about ${Math.abs(rise)} m ${rise > 0 ? 'higher' : 'lower'} than here.`,
          'City terrain model', {method:'Ground at the destination minus ground at the footprint centre, rounded to 5 m.'}));
      }
      if (level && lead.length < 3 && fresh(c, level[0], 'levelReferences')) {
        lead.push(row('level', 'City', `About level with the ground at ${level[0]}.`, 'City terrain model',
          {destination:level[0], action:fly(level[1],level[2],240), method:'Ground elevations within 3 m, sites at least 2.5 km apart.'}));
      }
    } else if (stop && stop.distance_m < 600) {
      const r = extras.find(r => r.id === 'stop');
      if (r) lead.push({...r, text:`${stop.name} · ${about(stop.distance_m)}`, destination:stop.name, range:stop.distance_m, action:c.fromAction});
    }
  }
  return lead;
}

function transport(c, facts) {
  const meta = c.city.cards.transit;
  const trip = c.journey;
  if (!trip?.length || meta.date !== c.serviceDate) return [];
  const source = citySettings.timetable + ' · ' + dateText(c.serviceDate);
  const districtSource = source + ' and municipal district boundaries';
  const zones = trip.map(s => meta.districts[s.id]);
  const lead = [];
  if (c.type === 'stop') {
    const d = c.transit?.next?.[0], next = trip[d?.index + 1];
    if (!d || d.platform !== trip[d.index]?.id || !next?.name || next.at < d.seconds) return [];
    const shapes = c.transit.routes.find(r => r.route === d.route && r.mode === d.mode)?.shapes;
    lead.push(row('due', 'Due', `${departureTime(d)} · ${rideName(d.mode,d.route)}${d.destination ? ' to ' + d.destination : ''}`, source,
      {action: shapes?.length ? {do:'route', route:d.route, shapes:[d.shape]} : null}));
    const minutes = Math.round((next.at - d.seconds) / 60);
    lead.push(row('next', 'One stop', `${next.name} · ${minutes || '<1'} min ride`, source, {destination:next.name, action:next.action}));
    const rest = trip.slice(d.index + 2).filter(s => s.name && s.name !== next.name && s.at > next.at);
    const theme = meta.themes[next.id];
    const dest = (theme && rest.find(s => meta.themes[s.id] === theme)) ??
      rest.find(s => meta.themes[s.id]) ?? rest.find(s => meta.districts[s.id] && zones[d.index] && meta.districts[s.id] !== zones[d.index]);
    if (dest) lead.push(row('later', 'Stay on', `${dest.name} at ${clockText(dest.at)}`, source, {destination:dest.name, action:dest.action}));
  } else {
    const next = facts.find(r => r.id === 'nextStop');
    const i = trip.findIndex(s => s.id === c.live?.nextStopId && clockText(s.at) === c.live.nextTime);
    if (!next || i < 0) return [];
    lead.push({...next,label:'Next',text:`${c.live.nextTime} · ${c.live.nextStop}`,destination:trip[i].name, action:next.action ?? trip[i].action});
    const zone = zones[i], end = zones.findIndex((z,j) => j > i && z !== zone);
    const n = (end < 0 ? zones.length : end) - i;
    if (zone && n > 1 && (end < 0 || zones[end])) {
      const first = i === 0 || (zones[i-1] && zone !== zones[i-1]);
      lead.push(row('zone', 'District', first ? `First of ${n} stops in ${zone}.` : `The next ${n} stops are in ${zone}.`, districtSource));
    } else if (zone && zones[i+1] && zones[i+1] !== zone) {
      lead.push(row('zone', 'District', `From ${zone} into ${zones[i+1]}.`, districtSource));
    }
    const count = new Set(zones).size, minutes = Math.round((trip.at(-1).at - trip[0].departure) / 60);
    if (zones.every(Boolean) && count > 1 && minutes > 0) {
      lead.push(row('trip', 'City', `The full trip links ${count} districts in ${minutes} minutes.`, districtSource));
    } else {
      const later = trip.slice(i+1).find(s => meta.themes[s.id] && s.name);
      if (later) lead.push(row('later','Stay on',`${later.name} at ${clockText(later.at)}`,source,{destination:later.name, action:later.action}));
    }
  }
  return lead;
}

export function discovery(c, facts, extras) {
  if (![1, 2].includes(c.city?.cards?.version)) return null;
  if (c.type === 'stop' || c.type === 'vehicle') return transport(c, facts);
  if (['building','education','landmark','fuel'].includes(c.type)) return building(c, facts, extras);
  return null;
}
