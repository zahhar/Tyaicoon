// What the details of a selected thing say (game/README.md, sections 1 to 4; game/README.md, section 4, "Details").
// One description per kind, as data and small readers, so a second city gets the same views from its own facts bundle: nothing here
// names a city. Pure functions over the selection, the facts bundle's records and the live timetable (no DOM, no three.js), so they
// run in node tests.
//
// The structure of every view:
//   header   kind, name, address or "beside <address>"
//   lines    up to three connected leads plus the detail rows with their status and footnotes
//   place    at most two of them are about the place (street and nearest stop, district), each with a real comparison where the facts
//            carry one; a richer thing spends its lines on itself
//   city     legacy rotating line for kinds without discovery cards
//   stories  optional longer notes. Short sourced threads are rendered in lines by discovery.js.
//   note     for views that say "now" about vehicles: they follow the timetable, not a live position
//   sources  the footnotes: who, when and how, identical sources sharing one numeral; past four, one publisher and date share one
//            footnote; a line is never dropped to save a source line
//
// A line shows only when the data has it. Nothing is ever shown empty or as "unknown". Filler is not shown (3.4 "Never"): roof shape,
// footprint area, "modelled from", registered purpose, lane counts, speed limits, advertising panels, platform codes, the simulated
// vehicle model. Heights are shown only when published (observed); estimated and synthetic heights never.
//
// Open slots for the harness (`properties.details` on the scene feature, and `story`, `night`, `state` in the facts): read with no code
// change; see docs/MUNICIPAL.md, section 5.
import {sourceLine, sourceKey, numberSources, statusOf, floorsText, rankText, number, plural, km, ordinal, about, dateText, seriesAt} from './fact-text.js';
import {streetGloss} from './walk.js';
import {discovery, rideRows} from './discovery.js';
import {metresBetween} from './transit-lookup.js';
import {poolFor, chooseCity} from './city-pool.js';
import {t} from '../i18n.js';

// Only an estimate carries a sign; a derived value is cited in its source line ("counted from …", "derived from …").
export const SIGN = {observed: '', derived: '', estimated: '~'};
export const LEGEND = {
  get observed() { return t('Recorded: read from a source.'); },
  get derived() { return t('Derived: worked out from recorded values.'); },
  get estimated() { return t('Estimated: an informed guess, not measured.'); },
};

const present = x => x !== null && x !== undefined && String(x).trim() !== '';
const text = x => { const s = typeof x === 'string' ? x.trim() : ''; return s && !/\b(?:candidate|way|node|relation)\s+\d{5,}/i.test(s) ? s : ''; };
const readable = x => String(x ?? '').replaceAll('_', ' ').replace(/^./, c => c.toUpperCase());
// A word of the data ("Abandoned", "Christian", "Statue") in the interface's language; a value the catalog does not know stays as the data has it.
const dataWord = x => t(readable(x));
const val = fact => fact?.value;
const labels = list => (Array.isArray(list) ? list : []).map(x => x?.label).filter(Boolean);

// Kinds of building for which a number of floors means nothing (a nave, a tower, a hall, a stand).
export const NO_FLOORS = new Set(['church', 'chapel', 'cathedral', 'synagogue', 'mosque', 'temple', 'tower', 'bell_tower', 'stadium', 'sports_hall',
  'ruins', 'shed', 'garage', 'garages', 'roof', 'kiosk', 'barn', 'greenhouse', 'train_station', 'transportation', 'hangar', 'service']);
const NO_FLOOR_PURPOSES = /religi|worship|sport|stadium|station|market|hall/i;
const PUBLISHED = /observ|measur|publish/i;

export function lengthMetres(coordinates) {
  let total = 0;
  for (let i = 0; i < coordinates.length - 1; i++) {
    const [lon0, lat0] = coordinates[i], [lon1, lat1] = coordinates[i + 1];
    const k = Math.cos((lat0 + lat1) / 2 * Math.PI / 180);
    total += Math.hypot((lon1 - lon0) * 111320 * k, (lat1 - lat0) * 110574);
  }
  return total;
}

// --- Lines -------------------------------------------------------------------------------------------------------------------
// A line: {id, label, text, status, source, method, items, action, measures}. `fact` supplies the status, source and method. The label is an
// English source text, translated here (the catalog has every label this file passes).
function line(c, id, label, body, fact, extra = {}) {
  if (!present(body)) return null;
  return {id, label: t(label), text: String(body), status: statusOf(fact), source: sourceLine(fact, c.sources), sourceKey: sourceKey(fact), method: fact?.method ?? null, ...extra};
}
// A pseudo-fact for what the scene itself carries (hours, equipment) or the live timetable.
const sceneFact = (status, source, date) => ({status, source, date});

const routeList = routes => Object.entries(routes ?? {}).flatMap(([mode, refs]) => (refs ?? []).map(ref => ({ref, mode})));
const ROUTES_OF = {
  trolleybus: ['trolleybuses {refs}', 'trolleybuses {refs} and {more} more'],
  bus: ['buses {refs}', 'buses {refs} and {more} more'],
};
const routesText = (routes, limit = 4) => {
  const parts = [];
  for (const [mode, refs] of Object.entries(routes ?? {})) {
    if (!refs?.length) continue;
    const [plain, extra] = ROUTES_OF[mode === 'trolleybus' ? 'trolleybus' : 'bus'];
    parts.push(t(refs.length > limit ? extra : plain, {refs: refs.slice(0, limit).join(', '), more: refs.length - limit}));
  }
  return parts.join(' · ');
};
const modeWord = mode => (mode === 'trolleybus' ? 'trolleybus' : 'bus');

// The street facts of a tile for a street key or name (the tile's `streets` section is keyed by street key).
export function streetFactsFor(tile, key, name) {
  const streets = tile?.streets ?? {};
  if (key && streets[key]) return streets[key];
  return Object.values(streets).find(s => val(s.name) === name) ?? null;
}

// --- Building -----------------------------------------------------------------------------------------------------------------
function buildingLines(c) {
  const th = c.thing ?? {}, props = c.props, activity = props.activity ?? {}, thing = [], place = [];
  const type = props.building_type ?? activity.mappedType;
  const worship = Boolean(val(th.religion)) || ['church', 'chapel', 'cathedral', 'synagogue', 'mosque', 'temple'].includes(type);

  // State: only when it is not in use; a curated state (with its date) wins.
  const state = th.state ?? (['abandoned', 'ruined', 'under construction'].includes(String(activity.condition).toLowerCase())
    ? {value: activity.condition, status: 'Observed', source: 'osm', date: activity.date} : null);
  if (val(state)) thing.push(line(c, 'state', 'State', state.date ? t('{state} · seen {date}', {state: dataWord(val(state)), date: dateText(state.date)}) : dataWord(val(state)), state));

  const inside = (val(th.inside) ?? []).filter(present);
  if (inside.length) thing.push(line(c, 'inside', 'Inside', inside.slice(0, 3).join(', '), th.inside));
  if (worship) {
    const tradition = [val(th.religion), val(th.denomination)].filter(present).map(dataWord).join(', ');
    if (tradition) thing.push(line(c, 'tradition', 'Tradition', tradition, th.religion ?? th.denomination));
  }
  const style = labels(val(th.style)), architect = labels(val(th.architect));
  if (style.length || architect.length) thing.push(line(c, 'by', 'Style', [style.join(', '), architect.length ? t('by {names}', {names: architect.join(', ')}) : ''].filter(Boolean).join(', '), th.architect ?? th.style));
  const inception = val(th.inception);
  if (inception?.year) thing.push(line(c, 'built', 'Built', worship && inception.year < 1800 ? t('has stood here since {year}', {year: inception.year}) : String(inception.year), th.inception));

  // Floors with a yardstick; hidden where a storey count means nothing.
  const floors = th.floors, n = Number(val(floors)?.floors);
  const tall = Number(props.height_m) > n * 5 && PUBLISHED.test(props.height_status ?? '');
  // Broad registry categories can describe a service wing rather than the named host.
  const comparable = ![1, 2].includes(c.city?.cards?.version) || ['Multi-apartment', 'Single-family', 'Two-family'].includes(val(floors)?.purpose);
  const yardstick = comparable && Boolean(val(floors)?.like && val(floors)?.of > 1);
  if (n >= 1 && yardstick && !NO_FLOORS.has(type) && !NO_FLOOR_PURPOSES.test(val(floors)?.purpose ?? '') && !tall && c.family !== 'fuel') thing.push(line(c, 'floors', 'Floors', floorsText(floors), floors, {measures: ['floors']}));
  else if (n >= 1 && !yardstick) c.suppressed.push({id: 'floors', why: 'a storey count with no yardstick is a bare number'});
  else if (n >= 1) c.suppressed.push({id: 'floors', why: `a number of floors means nothing for ${type ?? c.family}`});

  // Height: only a published (observed) height; an estimated or synthetic one is never shown.
  const h = Number(props.height_m);
  if (h > 0 && PUBLISHED.test(props.height_status ?? '')) thing.push(line(c, 'height', 'Height', `${Math.round(h)} m`, sceneFact('Observed', 'osm', activity.date), {measures: ['floors']}));
  else if (h > 0) c.suppressed.push({id: 'height', why: `${String(props.height_status ?? 'synthetic').toLowerCase()} heights are not shown`});

  if (present(activity.hours)) thing.push(line(c, 'hours', 'Open', String(activity.hours), sceneFact('Observed', 'osm', activity.date)));
  const operator = val(th.operator);
  if (operator && (c.family === 'education' || c.family === 'fuel' || worship)) thing.push(line(c, 'operator', c.family === 'fuel' ? 'Network' : 'Part of', readable(operator), th.operator));

  // Place: the street (its length and what runs along it, not its address rank), the nearest stop, the district.
  const street = val(th.street), sf = c.street;
  if (street?.name) {
    const parts = [street.distance_m ? t('{name}, {distance} m away', {name: street.name, distance: Math.round(street.distance_m)}) : street.name];
    if (sf && val(sf.length_m)) parts.push(t('{length} long', {length: km(val(sf.length_m))}));
    const along = sf && ridesText(sf, true);
    if (along) parts.push(along);
    // Nothing beyond the name the address already gives ("Street: Pylimo g." under "Pylimo g. 18"): no line.
    const address = String(val(th.address) ?? val(th.beside)?.address ?? c.address ?? '');
    if (parts.length === 1 && address.includes(street.name)) c.suppressed.push({id: 'street', why: 'only the street name, already in the address'});
    else place.push(line(c, 'street', 'Street', parts.join(' · '), sf?.length_m ?? th.street, {measures: ['street']}));
  }
  const stop = val(th.nearest_stop);
  if (stop?.name) place.push(line(c, 'stop', 'Stop', `${stop.name}, ${about(stop.distance_m)}: ${routesText(stop.routes) || t('no routes')}`, th.nearest_stop, {measures: ['stops']}));
  const district = val(th.district)?.name, df = district && c.city?.districts?.[district]?.addresses;
  const dr = rankText(df?.rank, 'districts by addresses');
  if (district) place.push(line(c, 'district', 'District', `${district}${dr ? `, ${dr}` : ''}`, df ?? th.district, {measures: ['district']}));
  return {thing: thing.filter(Boolean), place: place.filter(Boolean)};
}

// The address line of the header: the register's, "part of …" when inherited, "beside …" for a place.
function buildingHeader(c) {
  const th = c.thing ?? {};
  const address = th.address, beside = val(th.beside);
  if (val(address)) return {text: address.status === 'Derived' && address.via ? t('part of {address}', {address: val(address)}) : val(address), fact: address};
  if (beside?.address) return {text: t('beside {address}', {address: beside.address}), fact: th.beside};
  return {text: c.address ?? '', fact: null};
}

// --- Stop ---------------------------------------------------------------------------------------------------------------------
function stopLines(c) {
  const th = c.thing ?? {}, thing = [], place = [];
  if (!th.stop) return {thing, place};          // no match in the timetable: place lines only (and the city line)
  const routes = val(th.routes) ?? {}, live = c.transit;
  const tt = sceneFact('Derived', 'gtfs', c.serviceDate ?? th.stop?.date);
  if (live?.next?.length) thing.push(line(c, 'next', 'Next', live.next.map(d => `${d.route} ${d.time}`).join(' · '), tt, {why: t('Scheduled departures after the city time now; real delays are not known here.')}));
  const refs = routeList(routes);
  if (refs.length) {
    const routeAction = ({ref, mode}) => {
      const match = live?.routes?.find(r => r.route === ref && (r.mode == null || r.mode === mode));
      return match?.shapes?.length ? {do:'route', route:ref, shapes:match.shapes} : null;
    };
    const shown = refs.slice(0, 8);
    const prefix = t(refs.length === 1 ? '{n} call here: ' : '{n} calls here, among them ', {n: refs.length});
    thing.push(line(c, 'routes', 'Routes', `${prefix}${shown.map(r => r.ref).join(', ')}`, th.routes,
      {items: shown.map(r => ({text: r.ref, action: routeAction(r)})),
        itemsPrefix: prefix, itemsMore: refs.length > shown.length ? t(' and {more} more', {more: refs.length - shown.length}) : ''}));
  }
  if (val(th.departures)) thing.push(line(c, 'departures', 'Departures here', `${t('{n} a day', {n: number(val(th.departures))})}${rankText(th.departures.rank, 'platforms') ? `, ${rankText(th.departures.rank, 'platforms')}` : ''}`, th.departures, {measures: ['departures', 'stops']}));
  const s = val(th.service);
  if (s) {
    const day = s.day, dayText = day ? t(day.last_after_midnight ? '{first} to {last} (after midnight)' : '{first} to {last}', {first: day.first, last: day.last}) : '';
    const body = s.night ? (dayText ? t('Served through the night; by day {days}', {days: dayText}) : t('Served through the night')) : dayText;
    if (body) thing.push(line(c, 'service', 'Service', body, th.service));
  }
  const near = val(th.nearest_stops);
  if (Array.isArray(near) && near.length) place.push(line(c, 'nearby', 'Nearby', near.slice(0, 3).map(n => `${n.name} ${Math.round(n.distance_m)} m`).join(', '), th.nearest_stops, {measures: ['stops']}));
  return {thing: thing.filter(Boolean), place: place.filter(Boolean)};
}

// --- Vehicle ------------------------------------------------------------------------------------------------------------------
function vehicleLines(c) {
  const r = c.route, live = c.live ?? {}, thing = [];
  const tt = sceneFact('Derived', 'gtfs', c.serviceDate);
  if (live.nextStop) thing.push(line(c, 'nextStop', 'Next stop', live.nextTime ? t('{stop} at {time}', {stop: live.nextStop, time: live.nextTime}) : live.nextStop, tt,
    {action: live.nextStopId && c.nextStopSelectable ? {do: 'stop', id: live.nextStopId} : null, why: t('From the simulated position on the scheduled trip.')}));
  if (r) {
    const ends = val(r.ends);
    const route = [ends?.length === 2 ? t('{from} to {to}', {from: ends[0], to: ends[1]}) : '', val(r.length_m) ? km(val(r.length_m)) : '', val(r.stops) ? t('{n} stops', {n: val(r.stops)}) : ''].filter(Boolean).join(', ');
    if (route) thing.push(line(c, 'route', 'Route', route, r.length_m ?? r.ends, {measures: ['route_length']}));
    const out = seriesAt(val(r.vehicles_out), c.seconds), hw = val(r.headway_by_hour)?.[String(Math.floor(c.seconds / 3600))];
    if (out) thing.push(line(c, 'now', 'Now', (hw ? t('one of {n} scheduled to be on the road on this route; every {minutes} minutes at this hour', {n: number(out), minutes: hw}) : t('one of {n} scheduled to be on the road on this route', {n: number(out)})), r.vehicles_out, {measures: ['on_road']}));
    const tripRank = val(r.trips) ? rankText(r.trips.rank, val(r.mode) === 'trolleybus' ? 'trolleybus routes' : 'bus routes') : '';
    if (val(r.trips)) thing.push(line(c, 'today', 'Today', `${t('{n} trips', {n: number(val(r.trips))})}${tripRank ? `, ${tripRank}` : ''}`, r.trips, {measures: ['route_trips']}));
  }
  return {thing: thing.filter(Boolean), place: []};
}

// What runs along a street: "3 trolleybus and 41 bus routes run along it; 13 stops" (long) or "42 bus and 3 trolleybus routes, 22 stops" (short).
// The whole phrase is one catalog text per case (one mode with one or several routes, or both modes in either order), so the verb and the
// word order follow the language. A mode that is not a trolleybus counts as a bus, as before.
const RIDES = {
  short: {
    'bus:1': '{a} bus route', 'bus:n': '{a} bus routes', 'trolleybus:1': '{a} trolleybus route', 'trolleybus:n': '{a} trolleybus routes',
    'bus+trolleybus': '{a} bus and {b} trolleybus routes', 'trolleybus+bus': '{a} trolleybus and {b} bus routes',
  },
  long: {
    'bus:1': '{a} bus route runs along it', 'bus:n': '{a} bus routes run along it', 'trolleybus:1': '{a} trolleybus route runs along it',
    'trolleybus:n': '{a} trolleybus routes run along it',
    'bus+trolleybus': '{a} bus and {b} trolleybus routes run along it', 'trolleybus+bus': '{a} trolleybus and {b} bus routes run along it',
  },
};
function ridesText(sf, short = false) {
  const rides = val(sf.routes), stops = val(sf.stops);
  const parts = Object.entries(rides ?? {}).filter(([, refs]) => refs?.length).map(([mode, refs]) => [modeWord(mode), refs.length]);
  let routes = '';
  if (parts.length) {
    const table = short ? RIDES.short : RIDES.long, names = parts.map(([mode]) => mode).join('+');
    const key = parts.length === 1 ? `${parts[0][0]}:${parts[0][1] === 1 ? 1 : 'n'}` : names;
    // Two modes (always plural), in the order the data has them; a repeated mode (tram and ferry both count as a bus) keeps the English joining.
    if (table[key]) routes = t(table[key], {a: parts[0][1], b: parts[1]?.[1]});
    else routes = `${parts.map(([mode, n]) => `${n} ${mode}`).join(' and ')} routes${short ? '' : ' run along it'}`;
  }
  return [routes, stops ? plural(stops, 'stop') : ''].filter(Boolean).join(short ? ', ' : '; ');
}

// --- Street -------------------------------------------------------------------------------------------------------------------
const ORDINARY_SURFACES = new Set(['asphalt', 'paved', 'concrete', 'unknown']);
// What is underfoot, in plain words, for the mapped surface values worth saying; any other value (or an ordinary one) is not shown.
export const SURFACE_WORDS = {
  sett: 'Stone setts', cobblestone: 'Cobblestones', 'cobblestone:flattened': 'Cobblestones', unhewn_cobblestone: 'Cobblestones',
  paving_stones: 'Paving stones', 'paving_stones:30': 'Paving stones', bricks: 'Bricks', brick: 'Bricks', 'concrete:plates': 'Concrete slabs',
  'concrete:lanes': 'Concrete lanes', stone: 'Stone', gravel: 'Gravel', fine_gravel: 'Fine gravel', pebblestone: 'Pebbles', compacted: 'Compacted gravel',
  ground: 'Bare earth', dirt: 'Bare earth', earth: 'Bare earth', grass: 'Grass', grass_paver: 'Grass pavers', sand: 'Sand', wood: 'Wooden boards',
  metal: 'Metal', rubber: 'Rubber', tartan: 'Running track',
};
function streetLines(c) {
  const sf = c.street, thing = [], place = [];
  if (!sf) return {thing, place};
  if (val(sf.length_m)) { const r = rankText(sf.length_m.rank, 'named streets', 'longest'); thing.push(line(c, 'length', 'Length', `${km(val(sf.length_m))}${r ? `, ${r}` : ''}`, sf.length_m, {measures: ['street']})); }
  // An address count only with its yardstick (a sharp rank); a bare count ("Addresses 6") says nothing.
  if (val(sf.addresses)) { const r = rankText(sf.addresses.rank, 'streets with addresses'); if (r) thing.push(line(c, 'addresses', 'Addresses', `${number(val(sf.addresses))}, ${r}`, sf.addresses, {measures: ['addresses', 'street']})); else c.suppressed.push({id: 'addresses', why: 'an address count without a sharp rank is a bare number'}); }
  const along = ridesText(sf);
  if (along) thing.push(line(c, 'rides', 'Rides here', along, sf.routes ?? sf.stops, {measures: ['stops']}));
  const named = labels(val(sf.named_after));
  if (named.length) thing.push(line(c, 'named', 'Named after', named.join(', '), sf.named_after));
  const surface = c.props.surface;
  const underfoot = present(surface) && !ORDINARY_SURFACES.has(String(surface).toLowerCase()) ? SURFACE_WORDS[String(surface).toLowerCase()] : null;
  if (underfoot) thing.push(line(c, 'surface', 'Underfoot', t(underfoot), sceneFact('Observed', 'osm', null)));
  else if (present(surface) && !ORDINARY_SURFACES.has(String(surface).toLowerCase())) c.suppressed.push({id: 'surface', why: `no plain word for the surface value "${surface}"`});
  const dist = val(sf.districts);
  if (Array.isArray(dist) && dist.length) place.push(line(c, 'district', 'District', dist.slice(0, 3).join(', '), sf.districts, {measures: ['district']}));
  return {thing: thing.filter(Boolean), place: place.filter(Boolean)};
}

// --- Other kinds ---------------------------------------------------------------------------------------------------------------
function monumentLines(c) {
  const th = c.thing ?? {}, thing = [];
  if (present(c.props.public_art)) thing.push(line(c, 'form', 'Form', dataWord(c.props.public_art), sceneFact('Observed', 'osm', c.props.sourceTimestamp)));
  if (val(th.artist)) thing.push(line(c, 'artist', 'By', String(val(th.artist)), th.artist));
  const subject = val(th.subject) ?? labels(val(th.named_after)).join(', ');
  if (present(subject)) thing.push(line(c, 'subject', 'Dedicated to', String(subject), th.subject ?? th.named_after));
  const when = val(th.inception)?.year ?? val(th.start_date);
  if (present(when)) thing.push(line(c, 'unveiled', 'Unveiled', String(when), th.inception ?? th.start_date));
  const inscription = text(val(th.inscription) ?? c.props.inscription);
  if (inscription) thing.push(line(c, 'inscription', 'Inscription', inscription.length > 80 ? `${inscription.slice(0, 79).trimEnd()}…` : inscription, th.inscription ?? sceneFact('Observed', 'osm', null)));
  return {thing: thing.filter(Boolean), place: []};
}
function bridgeLines(c) {
  const axis = c.props.deck_axis, m = Array.isArray(axis) && axis.length > 1 ? lengthMetres(axis) : 0;
  return {thing: m > 20 ? [line(c, 'length', 'Length', m >= 1000 ? km(m) : `${Math.round(m / 10) * 10} m`, sceneFact('Derived', 'osm', null), {measures: ['street']})] : [], place: []};
}
function waterLines(c) {
  const nav = c.props.navigation;
  return {thing: present(nav) ? [line(c, 'navigation', 'Boats', String(nav).replace(/^Contains a /, '').replace(/^./, ch => ch.toUpperCase()), sceneFact('Observed', 'osm', null))] : [], place: []};
}

const READERS = {building: buildingLines, landmark: buildingLines, education: buildingLines, fuel: buildingLines, stop: stopLines, vehicle: vehicleLines,
  street: streetLines, bridge: bridgeLines, monument: monumentLines, water: waterLines, fountain: () => ({thing: [], place: []})};
export const DETAIL_KINDS = Object.fromEntries(Object.keys(READERS).map(k => [k, {read: READERS[k]}]));

// --- The short form at the thing ----------------------------------------------------------------------------------------------
// Under the name, at the thing, only the most telling lines of the kind (two or three); "More" opens the rest. Per kind, the ids in order of
// preference; a line the view does not have is skipped, and when fewer than two are found the first lines of the view fill in.
export const SHORT_LINES = {
  building: ['state', 'by', 'built', 'inside', 'tradition', 'hours', 'height', 'floors', 'stop'],
  landmark: ['by', 'built', 'tradition', 'state', 'height', 'inside'],
  education: ['operator', 'built', 'hours', 'stop'],
  fuel: ['operator', 'hours'],
  stop: ['next', 'routes', 'service'],
  vehicle: ['nextStop', 'now', 'route'],
  street: ['length', 'rides', 'named', 'surface'],
  monument: ['artist', 'subject', 'unveiled', 'form'],
  bridge: ['length'],
  water: ['navigation'],
  fountain: [],
};
export function shortLines(lines, family, type, most = 3) {
  const order = SHORT_LINES[family] ?? SHORT_LINES[type] ?? [];
  const picked = order.map(id => lines.find(l => l.id === id)).filter(Boolean).slice(0, most);
  for (const l of lines) { if (picked.length >= Math.min(2, most)) break; if (!picked.includes(l)) picked.push(l); }
  return picked.map(l => l.id);
}

// --- The view ------------------------------------------------------------------------------------------------------------------
// `sel`: {type, family, title, subtitle, detail (the scene's address), official, feature, record, architecture, id,
//   thing (facts of this thing), street (facts of its street), route (facts of its route), city (the city file), sources,
//   cityName, seconds (city clock), serviceDate, transit (live timetable of a stop), live (a vehicle's next stop), rotation,
//   nextStopSelectable}.
const STOP_KINDS = {bus: 'Bus stop', trolleybus: 'Trolleybus stop', 'bus,trolleybus': 'Bus and trolleybus stop', 'trolleybus,bus': 'Trolleybus and bus stop'};
function stopKind(words) {
  const known = STOP_KINDS[words.join()];
  return known ? t(known) : `${words.map((w, i) => (i ? w : readable(w))).join(' and ')} stop`;
}
export function buildDetails(sel) {
  const spec = DETAIL_KINDS[sel.family] ?? DETAIL_KINDS[sel.type];
  const feature = sel.record ?? sel.feature;
  const props = feature?.properties ?? {};
  const curated = props.details ?? {};
  const c = {...sel, props, curated, suppressed: [], address: sel.detail ?? '', seconds: sel.seconds ?? 0};
  const read = spec ? spec.read(c) : {thing: [], place: []};
  let thing = read.thing, place = read.place;
  // The harness's open slots on the scene feature: use, lit at night.
  const slots = [];
  if (curated.use && present(curated.use.value)) slots.push(line(c, 'use', 'Use', curated.use.name ? `${dataWord(curated.use.value)} · ${curated.use.name}` : dataWord(curated.use.value), {status: curated.use.status ?? 'Observed', source: 'details', date: curated.use.observed}));
  if (curated.lit && typeof curated.lit.value === 'boolean') slots.push(line(c, 'lit', 'Lit at night', t(curated.lit.value ? 'Yes' : 'No'), {status: curated.lit.status ?? 'Observed', source: 'details', method: curated.lit.how}));
  thing = [...slots.filter(Boolean), ...thing];

  // At most four lines about the thing and its place; a richer thing keeps fewer place lines.
  const room = 4;
  place = place.slice(0, Math.max(0, Math.min(2, room - thing.length)));
  thing = thing.slice(0, room - place.length);
  const related = [...thing, ...place].flatMap(l => l.measures ?? []);

  const header = c.type === 'building' ? buildingHeader(c) : {text: sel.detail ?? '', fact: null};
  // Discovery leads replace the city pool on supported cards.
  const mode = c.type === 'vehicle' ? (c.route ? val(c.route.mode) : c.live?.mode) : null;
  const lead = discovery(c, thing, read.place);
  if (lead?.length) {
    const ids = new Set(lead.map(l => l.id));
    if (ids.has('discover-due')) {
      const later = c.transit.next.slice(1).map(d => d.route + ' ' + d.time).join(' · ');
      thing = thing.flatMap(item => item.id !== 'next' ? [item] : later ? [{...item, label: t('Later'), text:later}] : []);
    }
    // A local comparison has priority in the preview. Keep its direct ride in More.
    const extra = ids.has('discover-clue') ? rideRows(c) : [];
    if (extra.length) {
      ids.add('stop');
      const [name, lon, lat] = c.card.place;
      const origin = extra[0].action;
      // Map and timetable pins can differ by a few metres. Prefer the actual boarding point.
      if (origin?.do === 'visit' && c.card.feature?.includes('-platform-') &&
          name === c.thing.nearest_stop.value.name && metresBetween(lon,lat,origin.lon,origin.lat) <= 10) {
        const i = lead.findIndex(l=>l.id==='discover-place');
        if (i >= 0) lead[i] = {...extra.shift(), id:'discover-place', label: t('Stop')};
      }
    }
    thing = [...lead, ...extra, ...thing.filter(l => !ids.has(l.id))];
    place = place.filter(l => !ids.has(l.id));
  }
  const glosses = c.city?.cards?.glosses;
  for (const line of [...thing, ...place]) {
    const a = line.action;
    if (a?.do !== 'visit') continue;
    line.gloss = glosses?.[line.destination];
    if (line.range == null && c.origin) line.range = metresBetween(...c.origin, a.lon, a.lat);
  }
  const entries = lead === null && sel.city ? poolFor(c.type, sel.city, {seconds: c.seconds, mode, district: val(c.thing?.district)?.name, routes: sel.routes}) : [];
  const chosen = sel.rotation ? chooseCity(entries, sel.rotation, {seed: sel.id ?? sel.title, related}) : entries[0] ?? null;
  const cityLine = chosen ? {id: chosen.id, label: sel.cityName ? t('In {city}', {city: sel.cityName}) : t('In the city'), text: chosen.text, status: statusOf(chosen.fact), source: sourceLine(chosen.fact, sel.sources), sourceKey: sourceKey(chosen.fact), method: chosen.fact?.method ?? null, live: Boolean(chosen.live)} : null;

  const stories = [];
  const mural = props.wall_art_record;
  if (text(mural?.artist)) {
    stories.push({title: t('Street art'), text: t('The colours on this wall are a miniature interpretation of a mural by {artist}{year}.', {artist: text(mural.artist), year: Number.isInteger(mural.year) ? ' (' + mural.year + ')' : ''}), status: 'observed', source: null});
  }
  const story = val(c.thing?.story) ?? curated.story;
  if (story?.text) stories.push({title: text(story.title), text: text(story.text), status: 'observed', source: c.thing?.story ? sourceLine(c.thing.story, sel.sources) : null, sourceKey: c.thing?.story ? sourceKey(c.thing.story) : null});
  for (const s of Array.isArray(curated.stories) ? curated.stories : []) if (text(s?.text)) stories.push({title: text(s.title), text: text(s.text), status: statusOf({status: s.status ?? 'Observed'}), source: null});

  // External references are opened only on explicit request.
  const wiki = val(c.thing?.wikipedia) ?? val(c.street?.wikipedia);
  const links = wiki ? Object.entries(wiki).filter(([, url]) => /^https:\/\/[a-z]+\.wikipedia\.org\//.test(url)).map(([lang, url]) => ({label: lang === 'lt' ? 'Wikipedija' : 'Wikipedia', url})) : [];

  // The title is the link when the profile gives the thing a page: building_overrides `wikipedia`, or `link` (a vessel's operator page).
  const own = props.wikipedia ?? props.link;
  const titleLink = typeof own?.url === 'string' && (/^https:\/\/[a-z]+\.wikipedia\.org\//.test(own.url) || (own === props.link && own.url.startsWith('https://'))) ? own.url : null;

  const reference = mural?.sources?.[1];
  if (typeof reference === 'string' && reference.startsWith('https://')) links.push({label: t('Mural'), url: reference});
  let references = 0;
  for (const entry of lead ?? []) {
    if (entry.url?.startsWith('https://') && !links.some(l => l.url === entry.url)) {
      links.push({label: t('Reference {n}', {n: ++references}), url:entry.url});
    }
  }

  // Footnote numerals, consecutive in order of first appearance: the header's address, the lines, the city line, the story. Every line
  // stays; past four source lines, lines of one publisher and date share one footnote (numberSources).
  const cited = [...thing, ...place, ...(cityLine ? [cityLine] : []), ...stories];
  const headerCite = header.fact ? {text: sourceLine(header.fact, sel.sources), key: sourceKey(header.fact)} : null;
  const {marks, sources} = numberSources([headerCite, ...cited.map(l => (l.source ? {text: l.source, key: l.sourceKey} : null))]);
  const headerMark = marks[0];
  cited.forEach((l, i) => { l.mark = marks[i + 1]; });
  const sayNow = sel.type === 'vehicle' || (sel.type === 'stop' && thing.some(l => l.id === 'next' || l.id === 'discover-due'));
  const note = sayNow ? (dateText(sel.serviceDate) ? t('Follows the timetable for {date}, not a live position.', {date: dateText(sel.serviceDate)}) : t('Follows the timetable for the service date, not a live position.')) : null;
  const outbuilding = Boolean(val(c.thing?.outbuilding));

  // A stop's kind from the modes that call there: "Bus and trolleybus stop".
  const modes = sel.type === 'stop' ? Object.keys(val(c.thing?.routes) ?? {}).filter(m => (c.thing.routes.value[m] ?? []).length) : [];
  const kindLabel = modes.length ? stopKind(modes.map(modeWord)) : sel.subtitle ?? '';
  return {
    type: sel.type, id: sel.id ?? null, kind: kindLabel, title: sel.title, official: text(sel.official) && text(sel.official) !== sel.title ? text(sel.official) : '',
    addressGloss: streetGloss(glosses, header.text), titleGloss: glosses?.[sel.title], titleLink,
    address: header.text, addressMark: headerMark, lines: thing, place, city: cityLine, stories, links, note, sources,
    suppressed: c.suppressed, outbuilding, short: lead?.length ? lead.map(l => l.id) : shortLines([...thing, ...place], sel.family, sel.type),
  };
}

// Whether a model has anything to open: a line, a place, a city line or a story.
export const hasContent = model => Boolean(model && (model.lines.length || model.place.length || model.city || model.stories.length || model.links?.length || model.titleLink));
