import * as THREE from 'three';

const weekdays = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
const smooth = (lo, hi, hour) => THREE.MathUtils.smoothstep(hour, lo, hi);
const band = (h, a, b, c, d) => smooth(a, b, h) * (1 - smooth(c, d, h));

// Parse only complete weekly rules. More complex OSM expressions remain available verbatim in the card.
const schedules = new Map();
function schedule(text) {
  if (schedules.has(text)) return schedules.get(text);
  let result = null;
  if (text === '24/7') result = () => true;
  else if (text) {
    const rules = [];
    for (const clause of text.split(';')) {
      const match = /^(?:(\S+)\s+)?(off|(?:\d\d:\d\d-\d\d:\d\d)(?:,\s*\d\d:\d\d-\d\d:\d\d)*)$/.exec(clause.trim());
      if (!match) { rules.length = 0; break; }
      const [,selector,intervals] = match;
      const days = new Set();
      for (const span of (selector || 'Su-Sa').split(',')) {
        const parts = span.split('-').map(d => weekdays.indexOf(d));
        if (parts.length > 2 || parts.includes(-1)) { days.clear(); break; }
        const [start,end=start] = parts;
        for (let d=start;; d=(d+1)%7) {
          days.add(d);
          if (d === end) break;
        }
      }
      if (!days.size) { rules.length = 0; break; }
      const ranges = [];
      if (intervals !== 'off') for (const pair of intervals.split(',')) {
        const values = pair.trim().split('-').map(t => {
          const [h,m] = t.split(':').map(Number);
          return m < 60 && (h < 24 || h === 24 && m === 0) ? h + m/60 : NaN;
        });
        if (!values.every(Number.isFinite)) { ranges.length = 0; break; }
        ranges.push(values);
      }
      if (!ranges.length && intervals !== 'off') { rules.length = 0; break; }
      rules.push({days, ranges});
    }
    if (rules.length) result = (day,h) => {
      let open = false;
      for (const {days,ranges} of rules) {
        if (days.has(day)) {
          open = ranges.some(([start,end]) => h >= start && (end <= start || h < end));
        }
        if (days.has((day+6)%7) && ranges.some(([start,end]) => end <= start && h < end)) open = true;
      }
      return open;
    };
    // Compile actual closing boundaries once. A later rule may have
    // overridden a nominal closing time, including across midnight.
    if (result) {
      const ends = new Set([0, ...rules.flatMap(rule => rule.ranges.map(([,end]) => end % 24))]);
      const closed = [];
      for (let d=0; d<7; d++) for (const end of ends) {
        const before = end === 0 ? result((d+6)%7, 24-1/120) : result(d, end-1/120);
        if (before && !result(d,end)) closed.push(d*24+end);
      }
      result.sinceClose = (day,h) => {
        let age = Infinity;
        for (const end of closed) age = Math.min(age,(day*24+h-end+168)%168);
        return age;
      };
    }
  }
  schedules.set(text,result);
  return result;
}

// ?night=2 (docs/evidence/night-look/REPORT.md): window shares by use and hour from the city configuration
// (window_profiles, estimated) and facade washes by footprint ID (facades with a `wash`). Null keeps the curves below.
export const nightLook = {profiles:null, facades:new Map()};
const TINTS = {warm:0, cool:1, neutral:2}, FALLOFFS = {even:0, up:1, crown:2, signage:3};
// `lit` (optional): washes by footprint ID from the night lighting inventory (night-look.js); a reviewed
// facade entry with its own wash takes precedence.
export function setNightLook({window_profiles:profiles = null, facades = {}, lit = null} = {}) {
  nightLook.profiles = profiles;
  nightLook.facades = new Map([...(lit ?? new Map()),
    ...Object.entries(facades).filter(([,f]) => f.wash).map(([id,f]) => [id,f.wash])]);
}
function tableShare(table, weekday, h) {
  const list = table[weekday ? 'weekday' : 'weekend'] ?? table.weekday;
  const i = Math.floor(h) % 24, t = h - Math.floor(h);
  return list[i] + (list[(i + 1) % 24] - list[i]) * t;
}

// Visitor hours still control the entrance. Upstairs, the last shifts
// leave over several hours. Never change service, dark or 24-hour uses.
function occupancy(spec, day, h, fraction, open, closed) {
  const hours = schedule(spec.hours), groundHours = schedule(spec.groundHours);
  const dark = spec.profile === 'dark';
  const working = ['office','public','industrial'].includes(spec.profile);
  const active = hours?.(day,h);
  if (hours && !dark) {
    fraction = active ? open : closed;
    if (working && !active && hours.sinceClose) {
      const age = hours.sinceClose(day,h);
      fraction += (open-closed)*(.8*(1-smooth(0,2.5,age)) + .2*(1-smooth(0,5,age)));
    }
  }
  const ground = dark ? 0 : groundHours ? (groundHours(day,h) ? .94 : .02) :
    hours && !active ? closed : fraction;
  return {fraction,ground,hoursApplied:Boolean(hours)};
}

export function windowSpec(spec, id) {
  if (!nightLook.profiles?.workplaces?.[id] || spec?.profile === 'dark' || spec?.profile === 'continuous') return spec;
  return {...spec, profile:'office'};
}

// Use the same stable floor and room choices on detailed fabric and
// authored curtain walls. At low occupancy only individual rooms remain.
export const workplaceLight = `
float occupiedRoom(float chance, float room, float level, float building) {
  uvec3 h = uvec3(ivec3(int(level), 7, int(mod(building,997.0)))) * 1664525u + 1013904223u;
  h.x += h.y*h.z; h.y += h.z*h.x; h.z += h.x*h.y;
  h ^= h >> 16u;
  h.x += h.y*h.z;
  float floorSeed = float(h.x >> 8u) / 16777216.0;
  float team = smoothstep(floorSeed, floorSeed+.055, max(0.,(chance-.10)*1.15));
  float desk = smoothstep(room, room+.012, min(chance,.10));
  return max(desk, team * (1.-smoothstep(.85,.90,room)));
}`;

export const cityLight = {hour:12, day:1, night:0};
export const darkness = {value:0};
export function lightState(spec = {}, clock = cityLight) {
  const {hour:h, day, night} = clock;
  const weekday = day > 0 && day < 6;
  let fraction;
  const look = nightLook.profiles;
  if (look) {
    const table = look.profiles[spec.profile] ?? look.profiles.unknown;
    fraction = spec.profile === 'dark' ? 0 : tableShare(table, weekday, h);
    if (spec.tall && ['residential', 'unknown'].includes(spec.profile)) fraction *= look.tall_building?.factor ?? 1;
    return {...occupancy(spec,day,h,fraction,look.hours_open,look.hours_closed),night,
      facade:Boolean((spec.facade || spec.wash) && night > .01),byFloor:Boolean(table?.lit_by_floor)};
  }
  switch (spec.profile) {
    case 'dark': fraction = 0; break;
    case 'continuous': fraction = .78; break;
    case 'residential': fraction = .055 + .43*band(h,4.7,7,8,10) + .72*band(h,15,18,21.5,24); break;
    case 'office': fraction = .035 + (weekday ? .84 : .18)*band(h,5.6,8.5,17,21); break;
    case 'retail': fraction = .025 + .85*band(h,6,9,20,23); break;
    case 'hotel': fraction = .23 + .48*band(h,15,18,22,24); break;
    case 'industrial': case 'public': fraction = .05 + (weekday ? .65 : .2)*band(h,5.5,8,17,21); break;
    default: fraction = .035 + .19*band(h,6,8,20,23);
  }
  return {...occupancy(spec,day,h,fraction,.83,.025),night,facade:Boolean(spec.facade && night > .01)};
}

const entries = [], indices = new Map();
export const activityMap = {value:null};
function writeEntry(i) {
  const data = activityMap.value.image.data;
  const {fraction,ground,byFloor} = lightState(entries[i]);
  data[4*i] = Math.round(fraction*255);
  data[4*i+1] = Math.round(ground*255);
  // B: facade wash strength; A: tint (bits 0-1), falloff (bits 2-3), windows lit by floor (bit 7). Zero unless ?night=2.
  const wash = entries[i].wash;
  data[4*i+2] = wash ? Math.round(Math.min(1, wash.strength ?? .7)*255) : 0;
  data[4*i+3] = (wash ? (TINTS[wash.tint] ?? 0) | (FALLOFFS[wash.falloff] ?? 0) << 2 : 0) | (byFloor ? 128 : 0);
  // Second row, R: the wall's storeys, for the crown and signage bands (fabric-materials.js).
  const width = activityMap.value.image.width;
  data[4*(width+i)] = Math.min(255, entries[i].levels ?? 0);
}
// Storeys of an ordinary wall: the wall's own storey count when the geometry gives it (`storeys`, the top of its
// window grid, addWindowAttributes), else as building-fabric.js counts them. A tile feature may carry neither floors
// nor a height (follow-up 3: two towers on the avenue fell back to one storey, and their crown lit the whole wall).
function wallLevels(feature, storeys = 0) {
  if (storeys >= 1) return Math.round(storeys);
  const {floors, height_m: height, fabric} = feature.properties ?? {};
  const storey = fabric?.storey_m ?? 3.25;
  return Math.max(1, floors || Math.round((height ?? storey) / storey));
}
// `feature` (optional): with ?night=2 its height and its facade wash join the profile. `storeys` (optional): the
// wall's storeys measured on its geometry.
export function activityIndex(spec = {}, feature = null, storeys = 0) {
  if (nightLook.profiles && feature) {
    const wash = nightLook.facades.get(feature.id) ?? spec.facadeWash ?? null;
    const tall = (feature.properties?.height_m ?? 0) >= (nightLook.profiles.tall_building?.from_m ?? Infinity);
    const levels = wash && FALLOFFS[wash.falloff] >= 2 ? wallLevels(feature, storeys) : 0;
    // Unknown use inside a housing area follows the housing profile (noteHousing below).
    const housing = spec.profile === 'unknown' && !spec.hours && inHousing(feature);
    if (wash || tall || housing) spec = {...spec, ...(wash && {wash}), ...(tall && {tall}), ...(levels && {levels}),
      ...(housing && {profile:'residential'})};
  }
  const key = JSON.stringify([spec.profile,spec.hours,spec.groundHours,spec.wash,spec.tall,spec.levels]);
  if (indices.has(key)) return indices.get(key);
  const i = entries.length;
  indices.set(key,i); entries.push(spec);
  if (!activityMap.value || i >= activityMap.value.image.width) {
    const width = THREE.MathUtils.ceilPowerOfTwo(Math.max(16,i+1));
    const data = new Uint8Array(width*8);
    if (activityMap.value) {
      const old = activityMap.value.image;
      data.set(old.data.subarray(0, old.width*4));
      data.set(old.data.subarray(old.width*4), width*4);
      activityMap.value.dispose();
    }
    activityMap.value = new THREE.DataTexture(data,width,2);
  }
  writeEntry(i); activityMap.value.needsUpdate = true;
  return i;
}

// ?night=2: unlit surfaces lose a little saturation and green ground darkens with the night (follow-up 2: the roofs
// read vivid dark red, the lawns light green). Zero by day and in the default look, where the branch is skipped.
export const nightTone = {value: 0};
// `lift` (authored landmarks, architecture.js): a finish darker than the darkest fabric roof finish (#975440,
// relative luminance .133) is brightened towards it, at most twice, so a dark authored volume keeps a shape at night
// instead of reading as a hole (follow-up 3 of docs/evidence/night-look/REPORT.md). Night only, ?night=2 only.
export function toneAtNight(shader, lift = false) {
  shader.uniforms.nightTone = nightTone;
  shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
uniform float nightTone;`).replace('#include <emissivemap_fragment>', `if (nightTone > 0.0) {
  float toneLuma = dot(diffuseColor.rgb, vec3(.2126,.7152,.0722));${lift ? `
  float toneLift = mix(1.0, clamp(.133/max(toneLuma,.001), 1.0, 2.0), nightTone);
  diffuseColor.rgb *= toneLift; toneLuma *= toneLift;` : ''}
  float toneGreen = smoothstep(.015,.08,diffuseColor.g - max(diffuseColor.r,diffuseColor.b));
  diffuseColor.rgb = mix(diffuseColor.rgb, vec3(toneLuma), .5*nightTone) * (1.0 - .4*toneGreen*nightTone);
}
#include <emissivemap_fragment>`);
}

export function setBuildingTime(day,hour,night) {
  Object.assign(cityLight,{hour,day,night});
  darkness.value = night;
  nightTone.value = nightLook.profiles && nightLook.tone !== false ? night : 0;
  for (let i=0; i<entries.length; i++) writeEntry(i);
  if (activityMap.value) activityMap.value.needsUpdate = true;
}

export function footprintSeed(id) {
  let hash = 2166136261;
  for (const letter of String(id)) hash = Math.imul(hash ^ letter.charCodeAt(0),16777619);
  return (hash >>> 0) % 65521;
}

// Each contiguous triangle range belongs to one footprint, even when many roofs share one draw call. An indexed batch
// (geometry-optimize.js) passes `vertexEnds`: each footprint then owns a contiguous vertex range instead of three
// vertices per triangle.
export function addWindowAttributes(geometry, entries, ends, vertexEnds = null) {
  const values = new Float32Array(2*geometry.getAttribute('position').count);
  const uv = nightLook.profiles ? geometry.getAttribute('uv') : null;
  let vertex = 0;
  entries.forEach(({feature},i) => {
    const last = vertexEnds ? vertexEnds[i] : ends[i]*3;
    // The wall's storeys: its window grid runs one unit of v per storey (fabric-materials.js).
    let storeys = 0;
    if (uv) for (let v = vertex; v < last; v++) storeys = Math.max(storeys, uv.getY(v));
    const profile = activityIndex(feature.properties.buildingLight, feature, storeys);
    const seed = footprintSeed(feature.id);
    for (; vertex < last; vertex++) {
      values[2*vertex] = profile; values[2*vertex+1] = seed;
    }
  });
  geometry.setAttribute('windowKey',new THREE.BufferAttribute(values,2));
}

// ?night=2: a building of unknown use whose mapped neighbours within `radius` metres are mostly housing is in a
// housing area and follows the housing profile (derived; docs/evidence/night-look/REPORT.md, follow-up 2). Needs at
// least `min` neighbours of known use; offices, shops and public buildings around it keep it unknown.
const housed = new Set();
export function noteHousing(features, {radius = 100, share = .5, min = 3} = {}) {
  const cell = 0.0015, grid = new Map(), points = [];
  for (const f of features) {
    const ring = f.geometry?.type === 'Polygon' ? f.geometry.coordinates[0] : f.geometry?.type === 'MultiPolygon' ? f.geometry.coordinates[0][0] : null;
    if (!ring?.length) continue;
    let x = 0, y = 0;
    for (const [lon, lat] of ring) { x += lon; y += lat; }
    const site = {f, x: x / ring.length, y: y / ring.length, profile: f.properties?.buildingLight?.profile};
    points.push(site);
    const key = Math.floor(site.x / cell) + ',' + Math.floor(site.y / cell);
    if (!grid.has(key)) grid.set(key, []);
    grid.get(key).push(site);
  }
  const kx = 111320 * Math.cos(54.7 * Math.PI / 180), ky = 110540, reach = Math.ceil(radius / (cell * ky));
  for (const site of points) {
    if (site.profile !== 'unknown' || site.f.properties?.buildingLight?.hours) continue;
    let known = 0, homes = 0;
    const cx = Math.floor(site.x / cell), cy = Math.floor(site.y / cell);
    for (let i = -reach; i <= reach; i++) for (let j = -reach; j <= reach; j++) {
      for (const other of grid.get((cx + i) + ',' + (cy + j)) ?? []) {
        if (other === site || !other.profile || other.profile === 'unknown' || other.profile === 'dark') continue;
        if (Math.hypot((other.x - site.x) * kx, (other.y - site.y) * ky) > radius) continue;
        known++;
        if (other.profile === 'residential') homes++;
      }
    }
    if (known >= min && homes / known >= share) housed.add(site.f.id);
  }
}
export const inHousing = feature => housed.has(feature.id);
