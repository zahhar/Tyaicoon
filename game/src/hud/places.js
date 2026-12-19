// Places: what the search field lists and finds. The data is the scene's: the experience block's `places`
// (the curated short list: landmarks and districts, written by ./city municipal experience), every landmark of the scene
// and the named views of monuments, schools, fountains, waterways and streets. Nothing here names a place, and
// the search runs on this local index only (game/README.md, section 4).
import {t} from '../i18n.js';

const KIND_LABEL = {
  landmark: 'Landmark', district: 'District', monument: 'Monument', school: 'School', fountain: 'Fountain',
  water: 'Waterway', street: 'Street', place: 'Place', address: 'Address',
};
export const kindLabel = kind => t(KIND_LABEL[kind] ?? 'Place');

// Views of the scene that are searchable, with the kind each one gets. Road and fuel studies are research
// captures with technical names: they stay in Survey mode.
//
// `street_views` is a list of frontage studies, not of streets: it holds a hill, courtyards, a river bend and
// advertising captures beside the avenues. A view in that list says what it is with its own `kind` (street, place,
// landmark, monument, school, fountain, water or study). Without one, an id that ends in `-street` or `-avenue` is a street, a
// view of advertising (`-ad-` in its id, or a name of an advertising banner, billboard or panel) is a study that
// stays in Survey mode, and anything else is a place. A name is never read for the kind.
const AD_STUDY = /(?:^|-)ad-|-(?:banner|billboard|panel)$/;
const STREET_ID = /-(?:street|avenue)$/;
export function viewKind(entry, listed) {
  if (listed !== 'street') return listed;
  if (KIND_LABEL[entry.kind] || entry.kind === 'study') return entry.kind;
  const id = String(entry.id ?? '');
  if (AD_STUDY.test(id)) return 'study';
  return STREET_ID.test(id) ? 'street' : 'place';
}
const VIEW_LISTS = [
  ['landmarks', 'landmark'], ['monument_views', 'monument'], ['education_views', 'school'],
  ['fountain_views', 'fountain'], ['water_views', 'water'], ['street_views', 'street'],
];

// A gameplay-camera pose for a place that only has a curated camera (game/README.md, section 4): the viewing
// direction of its eye or offset, from a distance in proportion to how far that camera stood, at the normal
// three-quarter tilt. Places of the experience block carry their own pose, written by the harness the same way.
const RAD = Math.PI / 180;
const METRES_PER_DEGREE = 111320;
export function cameraPose(camera, at) {
  const fallback = {distance: 240, heading: 0, tilt: 55};
  if (!camera) return fallback;
  if (Array.isArray(camera.eye)) {
    const look = camera.look_at ?? at;
    const east = (look[0] - camera.eye[0]) * Math.cos((look[1] + camera.eye[1]) / 2 * RAD) * METRES_PER_DEGREE;
    const north = (look[1] - camera.eye[1]) * METRES_PER_DEGREE;
    const ground = Math.hypot(east, north);
    if (!ground) return fallback;
    return {distance: Math.round(Math.min(700, Math.max(120, ground * 1.6))), heading: Math.round(((Math.atan2(east, north) / RAD) % 360 + 360) % 360 * 10) / 10, tilt: 55};
  }
  if (Array.isArray(camera.offset)) {
    const [east, up, south] = camera.offset;
    const ground = Math.hypot(east, south);
    if (!ground) return fallback;
    const tilt = Math.min(62, Math.max(40, Math.atan2(ground, up) / RAD));
    return {distance: Math.round(Math.min(700, Math.max(120, Math.hypot(east, up, south) * 0.9))),
      heading: Math.round(((Math.atan2(-east, south) / RAD) % 360 + 360) % 360 * 10) / 10, tilt: Math.round(tilt)};
  }
  return fallback;
}

const SPECIAL = {ł: 'l', ø: 'o', đ: 'd', ß: 's', æ: 'a', œ: 'o', ı: 'i'};

// Lowercase without diacritics, one output character per input character, so a match found in the folded
// text highlights the same characters of the original ("sao bento" finds "São Bento").
export function fold(text) {
  let out = '';
  for (const ch of String(text)) {
    const lower = ch.toLowerCase();
    const mapped = SPECIAL[lower] ?? lower.normalize('NFD').replace(/[̀-ͯ]/g, '');
    out += mapped.length === 1 ? mapped : mapped[0] ?? ' ';
  }
  return out;
}

const insideBbox = ([w, s, e, n], place) => place.lon >= w && place.lon <= e && place.lat >= s && place.lat <= n;

function view(entry, kind, rank) {
  const pose = cameraPose(entry.camera, [entry.lon, entry.lat]);
  return {id: entry.id, kind, name: entry.name, lon: entry.camera?.look_at?.[0] ?? entry.lon, lat: entry.camera?.look_at?.[1] ?? entry.lat,
    view: entry.id, rank, featured: false, folded: fold(entry.name), distance: pose.distance, heading: pose.heading, tilt: pose.tilt};
}

// The index of a scene manifest. The experience block's places come first (in their order, `featured`); the
// remaining landmarks and views follow in the manifest's order.
export function buildPlaces(data) {
  const bbox = data.bbox;
  const block = data.experience?.version === 1 ? data.experience : null;
  const places = [];
  const seen = new Set();
  const add = place => {
    if (!place.name || !Number.isFinite(place.lon) || !Number.isFinite(place.lat) || seen.has(place.id)) return;
    if (bbox && !insideBbox(bbox, place)) return;
    seen.add(place.id);
    places.push(place);
  };
  const views = new Map();
  for (const [key, kind] of VIEW_LISTS) for (const entry of data[key] ?? []) views.set(entry.id, [entry, kind]);
  (block?.places ?? []).forEach((entry, index) => {
    const known = entry.view ? views.get(entry.view) : null;
    add({id: entry.id, kind: entry.kind, name: entry.name, lon: entry.lon, lat: entry.lat, view: known ? entry.view : null,
      distance: entry.distance_m, heading: entry.heading_deg, tilt: entry.tilt_deg, rank: index, featured: true,
      folded: fold(entry.name)});
  });
  let rank = 1000;
  for (const [entry, listed] of views.values()) {
    const kind = viewKind(entry, listed);
    if (kind !== 'study') add(view(entry, kind, rank++));
  }
  // A scene without an experience block still has a short list: its first landmarks, in the manifest's order.
  if (!block?.places?.length) {
    places.filter(place => place.kind === 'landmark').slice(0, 8).forEach((place, index) => {
      place.featured = true;
      place.rank = index;
    });
  }
  return places;
}

// The short list shown before anything is typed: featured landmarks, then featured districts.
export function shortList(places, {landmarks = 6, districts = 6} = {}) {
  const featured = kind => places.filter(place => place.featured && place.kind === kind).sort((a, b) => a.rank - b.rank);
  return [
    {title: t('Landmarks'), items: featured('landmark').slice(0, landmarks)},
    {title: t('Districts'), items: featured('district').slice(0, districts)},
  ].filter(group => group.items.length);
}

// Ranked matches for a query: names that start with it, then words that start with it, then any substring;
// featured places win ties. Every query word must match. Returns [{place, ranges: [[from, to], ...]}].
export function searchPlaces(places, query, limit = 8) {
  const words = fold(query).split(/[\s,.;:/-]+/).filter(Boolean);
  if (!words.length) return [];
  const found = [];
  for (const place of places) {
    const text = place.folded;
    let score = 0;
    const ranges = [];
    for (const word of words) {
      const at = text.indexOf(word);
      if (at < 0) { score = -1; break; }
      const wordStart = at === 0 || /[^a-z0-9]/.test(text[at - 1]);
      let best = at;
      if (!wordStart) {
        const later = text.indexOf(` ${word}`);
        if (later >= 0) best = later + 1;
      }
      const atWord = best === 0 || /[^a-z0-9]/.test(text[best - 1]);
      score += best === 0 ? 100 : atWord ? 70 : 30;
      ranges.push([best, best + word.length]);
    }
    if (score < 0) continue;
    score += place.featured ? 15 : 0;
    score -= Math.min(place.name.length, 60) * 0.05;
    found.push({place, score, ranges: mergeRanges(ranges)});
  }
  found.sort((a, b) => b.score - a.score || a.place.rank - b.place.rank || a.place.name.localeCompare(b.place.name));
  return found.slice(0, limit).map(({place, ranges}) => ({place, ranges}));
}

function mergeRanges(ranges) {
  const sorted = ranges.sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const range of sorted) {
    const last = out[out.length - 1];
    if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]);
    else out.push([...range]);
  }
  return out;
}
