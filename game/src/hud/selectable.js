// What a click can select in the game view, and what it is called (game/README.md, section 4, "Selecting").
//
// A whitelist, decided from a feature's own record: buildings, streets that have a name, bridges, stops, transit
// vehicles, monuments, fountains and water that has a name. Ground, grass, plazas, unnamed water, street surface
// without a street name, lamps, trees, signs, signals, crossings and cars are not selectable: the game view treats
// them as empty space. The words "Object" and "Selected object" never reach the screen: a thing without a name shows
// its kind and, where the data has it, its address. Survey mode keeps its own picking and does not use this file.
//
// Pure functions over feature records (no DOM, no three.js), so they run in node tests. The picker reads
// `selectableType` on every candidate it meets (cheap: a few property reads, no allocation); `describe` runs once per
// selection, when the properties file has merged the full record in.

import {t} from '../i18n.js';

// A word of the data ("Statue", "Departure board") in the interface's language; a value the catalog does not know stays as the data has it.
const readable = value => t(String(value ?? '').replaceAll('_', ' ').replace(/^./, c => c.toUpperCase()));

const TRANSIT = new Set(['bus', 'trolleybus', 'tram', 'train', 'ferry', 'vehicle', 'departure board', 'arrival board']);
const EDUCATION = {school: 'School', kindergarten: 'Kindergarten', university: 'University', college: 'College'};
const BUILDING_KINDS = {
  apartments: 'Apartment building', house: 'House', detached: 'House', semidetached_house: 'House', terrace: 'Terraced houses',
  residential: 'Residential building', dormitory: 'Dormitory', church: 'Church', chapel: 'Chapel', cathedral: 'Cathedral',
  retail: 'Shop', commercial: 'Commercial building', office: 'Office building', hotel: 'Hotel', government: 'Government building',
  civic: 'Civic building', public: 'Public building', hospital: 'Hospital', industrial: 'Industrial building', warehouse: 'Warehouse',
  garage: 'Garage', garages: 'Garages', shed: 'Shed', roof: 'Shelter', greenhouse: 'Greenhouse', service: 'Service building',
  train_station: 'Station', transportation: 'Station', sports_hall: 'Sports hall', stadium: 'Stadium', museum: 'Museum',
  theatre: 'Theatre', synagogue: 'Synagogue', kiosk: 'Kiosk', barn: 'Barn', ruins: 'Ruins',
};
const USES = {residential: 'Residential building', office: 'Office building', retail: 'Shop', industrial: 'Industrial building',
  hotel: 'Hotel', public: 'Public building', mixed: 'Mixed-use building', service: 'Service building'};
// What a bridge carries, as one text per kind of road (the English text puts the kind in lower case; the German one has its own nouns).
const CARRIES = {motorway: 'Carries a motorway', trunk: 'Carries a main road', primary: 'Carries a main road', secondary: 'Carries a road',
  tertiary: 'Carries a road', unclassified: 'Carries a street', residential: 'Carries a street', living_street: 'Carries a street',
  pedestrian: 'Carries a pedestrian street', service: 'Carries a service road', cycleway: 'Carries a cycle path',
  footway: 'Carries a footway', path: 'Carries a path', steps: 'Carries a steps', track: 'Carries a track'};
const WATER = {river: 'River', stream: 'Stream', canal: 'Canal', lake: 'Lake', pond: 'Pond', reservoir: 'Reservoir', riverbank: 'River'};
const STOPS = {bus: 'Bus stop', trolleybus: 'Trolleybus stop', tram: 'Tram stop', train: 'Station', ferry: 'Ferry pier'};
// The kind of a moving vehicle: the mode without "stop" or "pier".
const VEHICLE_KINDS = {bus: 'Bus', trolleybus: 'Trolleybus', tram: 'Tram', ferry: 'Ferry'};
// The maps above hold English source texts; they are looked up (and translated) when a text is written, so a change of language is followed.
const word = (map, key, fallback = null) => (map[key] ? t(map[key]) : fallback);

// A name worth showing: not empty and not an identifier the data builders made up ("Fountain candidate way 319795069").
const text = value => {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && !/\b(?:candidate|way|node|relation)\s+\d{5,}|^(?:way|node|relation)[ /-]?\d/i.test(name) ? name : '';
};

// The type of what a feature record is, or null when a click on it is a click on empty space.
// `moving` is the record of a vehicle, read from its own object (traffic, transit and ferry meshes).
export function selectableType(feature, architecture = null, moving = null) {
  const p = (moving ?? feature)?.properties;
  if (moving) return TRANSIT.has(p?.kind) ? 'vehicle' : null;
  if (!feature && !architecture) return null;
  const props = feature?.properties ?? {};
  const id = String(feature?.id ?? '');
  if (props.kind === 'water' || props.hydroId) return text(props.name) ? 'water' : null;
  if (props.kind === 'fountain') return 'fountain';
  if (props.kind === 'memorial' || props.kind === 'monument') return 'monument';
  if (props.kind === 'platform') return 'stop';
  if (props.kind === 'bridge') return 'bridge';
  if (props.kind === 'road' || props.kind === 'path') return text(props.name) ? 'street' : null;
  if (props.kind) return null;                      // trees, lamps, signs, signals, crossings, plazas, advertising, rail ...
  if (architecture || id.startsWith('building-') || props.height_m != null || props.activity) return 'building';
  return null;                                      // land cover and anything else without a kind
}

function buildingKind(props, architecture) {
  const activity = props.activity ?? {};
  if ((activity.premises ?? []).some(unit => unit?.category === 'fuel')) return {kind: t('Fuel station'), family: 'fuel'};
  const type = props.building_type ?? activity.mappedType;
  if (EDUCATION[type]) return {kind: t(EDUCATION[type]), family: 'education'};
  if (type && BUILDING_KINDS[type]) return {kind: t(BUILDING_KINDS[type]), family: 'building'};
  const use = activity.use;
  if (use && USES[use]) return {kind: t(USES[use]), family: 'building'};
  if (architecture) return {kind: t('Landmark'), family: 'building'};
  return {kind: t('Building'), family: 'building'};
}

// What the name on the map says: {title, subtitle, detail, type, family}. A named thing leads with its name and carries
// its kind beneath it; an unnamed thing leads with its kind. A building's address, where the data has one, is the line
// under that (`detail`). A street says only its name: "Road" under "Main Street" tells nothing.
export function describe(type, feature, architecture = null, moving = null) {
  const props = (moving ?? feature)?.properties ?? {};
  const named = (title, subtitle, family = type, detail = '') => ({type, family, title, subtitle: subtitle ?? '', detail, official: ''});
  switch (type) {
    case 'building': {
      const activity = props.activity ?? {};
      // The curated name (a landmark's own, "Tyaicoon Cathedral") leads; the long official name of the register goes beneath it in
      // the details, where it differs.
      const mapped = text(activity.mappedName);
      const name = text(props.name) || (!architecture?.overlay && text(architecture?.name)) || mapped || '';
      const {kind, family} = buildingKind(props, architecture);
      const address = text(activity.addresses?.[0]?.label);
      const official = mapped && mapped !== name ? mapped : '';
      return name ? {...named(name, kind, family, address), official} : named(kind, '', family, address);
    }
    case 'street': return named(text(props.name), '');
    case 'bridge': return text(props.name) ? named(text(props.name), t('Bridge')) : named(t('Bridge'), word(CARRIES, props.highway, ''));
    case 'stop': return text(props.name) ? named(text(props.name), word(STOPS, props.mode, t('Stop'))) : named(word(STOPS, props.mode, t('Stop')), '');
    case 'vehicle': {
      const name = text(props.name);
      const kind = props.kind === 'vehicle' ? t('Vehicle') : props.kind === 'train' ? t('Train') : word(VEHICLE_KINDS, props.kind) ?? readable(props.kind);
      return name ? named(name, kind) : named(kind, '');
    }
    case 'monument': return text(props.name) ? named(text(props.name), readable(props.memorial ?? props.kind)) : named(readable(props.memorial ?? props.kind), text(props.inscription));
    case 'fountain': return text(props.name) ? named(text(props.name), t('Fountain')) : named(t('Fountain'), '');
    case 'water': return named(text(props.name), word(WATER, props.waterType, t('Water')));
    default: return null;
  }
}

// --- Where on a street the name goes ---------------------------------------------------------------------------------

// The point of a street nearest to `point` ([x, z] in scene metres) and the direction it runs there: {x, z, dx, dz}.
// `ring` is the centreline in scene metres. Used to set the name along the street at the clicked point.
export function nearestOnLine(line, [px, pz]) {
  let best = null;
  for (let i = 0; i < line.length - 1; i++) {
    const [ax, az] = line[i], [bx, bz] = line[i + 1];
    const dx = bx - ax, dz = bz - az, length = dx * dx + dz * dz;
    if (!length) continue;
    const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / length));
    const x = ax + t * dx, z = az + t * dz, distance = Math.hypot(px - x, pz - z);
    if (!best || distance < best.distance) { const norm = Math.sqrt(length); best = {x, z, dx: dx / norm, dz: dz / norm, distance}; }
  }
  return best;
}

// The screen angle (radians, upright text: -90°..90°) of a street direction, from two projected points.
export function textAngle(x0, y0, x1, y1) {
  let angle = Math.atan2(y1 - y0, x1 - x0);
  if (angle > Math.PI / 2) angle -= Math.PI;
  else if (angle < -Math.PI / 2) angle += Math.PI;
  return angle;
}

// A click is told from a drag by how far the pointer moved and for how long it was down.
export const CLICK = {mouse: {distance: 5, ms: 450}, touch: {distance: 10, ms: 500}, pen: {distance: 7, ms: 500}};
export function isClick({dx, dy, ms, pointerType = 'mouse'}) {
  const limit = CLICK[pointerType] ?? CLICK.mouse;
  return Math.hypot(dx, dy) <= limit.distance && ms <= limit.ms;
}
