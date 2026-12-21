// SPDX-License-Identifier: GPL-3.0-or-later
import {checkProfile} from './lib/check-profile.mjs';
const {host, required} = checkProfile('structures');
// Bridges and tunnels against the scene. For every structure of the inventory
// the test uses the game's own tile code (geometry.js computeTile, in Node) and measures, every 2 m along each mapped way:
//   drawn  the top of the drawn road, path, rail or deck surface (triangles of the tile's own meshes),
//   car    the height at which the game places a vehicle there: the lane simulation (traffic network lanes and
//          their `deck`), the estimated flow (geography roads, deck_outline_id ?? id) and transit (lane deck,
//          else a modelled deck outline under the point), each with model.roadDecks ?? terrain as road-traffic.js,
//   ground the terrain, and the span reference: the straight grade between the ground at the structure's two ends.
// Flags (worst first in the table): vehicles under or above the drawn deck, a deck that follows the valley floor or
// is missing, a step at a deck end, a structure cut at a district or tile boundary, a deck drawn twice, a tunnel
// whose road is drawn or whose vehicles drive in the open. The gate fails when a flag is not in the review list.
//   node game/scripts/check-structures.mjs --bundle <tiles dir> [--inventory structures.json]
import {readFileSync, writeFileSync, mkdirSync, existsSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {computeTile, tileFrame} from '../src/geometry.js';
import {tileInfo} from '../src/tile-build.js';
import {geometryReady} from '../src/geometry-optimize.js';
import {untieredItem} from '../src/landmark-tiers.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const args = Object.fromEntries(process.argv.slice(2).reduce((out, a, i, all) => {
  if (a.startsWith('--')) out.push([a.slice(2), all[i + 1]?.startsWith('--') || all[i + 1] == null ? true : all[i + 1]]);
  return out;
}, []));
const bundle = resolve(required(args, 'bundle'));
const inventoryPath = resolve(required(args, 'inventory'));
const reviewPath = args.review ?? host.review;
const outDir = args.out ? resolve(args.out) : null;
const only = args.only ? new Set(String(args.only).split(',')) : null;

const ROAD_CLEARANCE = 4.5;  // m: free height expected over a road
const TOL = 0.5;          // m: vehicle base to drawn surface
// A street is drawn 0.62 m above the surface a vehicle is placed on (street-space.js base, geometry.js road
// offset); a modelled deck's road top is drawn at the same height above its deck profile. Offsets below are measured
// from that street convention: 0 means "as on any street".
const STREET = 0.62;
const STEP = 1.0;         // m: deck end to approach, as height above the local terrain
const SPACING = 2;        // m between samples
const manifest = JSON.parse(readFileSync(join(bundle, 'scene.json'), 'utf8'));
const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
const review = reviewPath && existsSync(reviewPath) ? JSON.parse(readFileSync(reviewPath, 'utf8')) : {accepted: {}};
const network = manifest.trafficNetwork ? JSON.parse(readFileSync(join(bundle, manifest.trafficNetwork.file), 'utf8')) : {lanes: [], coverage: []};
const info = tileInfo(manifest);
if (info.roofTolerance > 0) await geometryReady();
const size = manifest.tile_size_m ?? 500;
const [originLon, originLat] = manifest.origin;
const metresLon = 111320 * Math.cos(originLat * Math.PI / 180), metresLat = 111132;
const city = ([lon, lat]) => [(lon - originLon) * metresLon, (originLat - lat) * metresLat];
const geo = (x, z) => [originLon + x / metresLon, originLat - z / metresLat];
const entries = new Map(manifest.tiles.map(t => [t.column + ',' + t.row, t]));
const coverage = (network.coverage ?? []).map(c => c.bbox);
const inLanes = ([lon, lat]) => coverage.some(([w, s, e, n]) => lon >= w && lon <= e && lat >= s && lat <= n);

let structures = inventory.structures.filter(s => !only || only.has(s.id));
// Tiles that a structure (with a 60 m margin) touches.
const wanted = new Set();
for (const s of structures) {
  const [w, so, e, n] = s.bbox, [x0, z1] = city([w, so]), [x1, z0] = city([e, n]);
  for (let c = Math.floor((x0 - 60) / size); c <= Math.floor((x1 + 60) / size); c++)
    for (let r = Math.floor((z0 - 60) / size); r <= Math.floor((z1 + 60) / size); r++)
      if (entries.has(c + ',' + r)) wanted.add(c + ',' + r);
}

// ---- per tile: features, deck profiles, terrain and a grid of drawn surface triangles (city frame) ----
const tiles = new Map();
const CELL = 4;
// One grid for the city frame: a tile's meshes may reach into its neighbours (decks drawn by their owner tile).
const grid = new Map();
const portalDecisions = new Map();  // feature@x,z -> {kind: ground | structure | bridge | unresolved}
const cost = {'geo:bridge': 0, 'geo:tunnel': 0, deckStreets: 0};
const structureBoxes = structures.map(s => {
  const [w, so, e, n] = s.bbox, [x0, z1] = city([w, so]), [x1, z0] = city([e, n]);
  return [x0 - 40, z0 - 40, x1 + 40, z1 + 40];
});
const nearStructure = (x, z) => structureBoxes.some(b => x >= b[0] && x <= b[2] && z >= b[1] && z <= b[3]);
// owners: {ends, refs, decode} — triangle ranges and the feature each was drawn for (geometry.js refs), so that one
// mapped way drawn by two generators can be told from two ways drawn close together.
function addTriangles(positions, index, family, ox, oz, owners = null) {
  const count = index ? index.length : positions.length / 3;
  let range = 0;
  for (let i = 0; i + 2 < count; i += 3) {
    let owner = null;
    if (owners) {
      while (range < owners.ends.length - 1 && i / 3 >= owners.ends[range]) range++;
      owner = owners.decode(owners.refs[range]);
    }
    const v = [0, 1, 2].map(j => (index ? index[i + j] : i + j) * 3);
    const xs = v.map(k => positions[k] + ox), ys = v.map(k => positions[k + 1]), zs = v.map(k => positions[k + 2] + oz);
    const minX = Math.min(...xs), maxX = Math.max(...xs), minZ = Math.min(...zs), maxZ = Math.max(...zs);
    if (maxX - minX > 400 || maxZ - minZ > 400) continue;
    if (family === 'portal') continue;
    if (!nearStructure((minX + maxX) / 2, (minZ + maxZ) / 2)) continue;
    const tri = {xs, ys, zs, family, owner};
    for (let cx = Math.floor(minX / CELL); cx <= Math.floor(maxX / CELL); cx++)
      for (let cz = Math.floor(minZ / CELL); cz <= Math.floor(maxZ / CELL); cz++) {
        const key = cx + ',' + cz;
        let list = grid.get(key);
        if (!list) grid.set(key, list = []);
        list.push(tri);
      }
  }
}
const STREET_TOPS = new Set(['asphalt', 'concrete', 'pavement', 'cycle', 'stone', 'lightSetts', 'plazaWalk', 'cyclePavers', 'gravel', 'platform', 'litPlatform']);
const started = Date.now();
for (const key of wanted) {
  const entry = entries.get(key);
  const tile = JSON.parse(readFileSync(join(bundle, entry.file), 'utf8'));
  const frame = tileFrame(tile, info);
  const [ox, oz] = frame.offset;
  const full = computeTile(tile, info);
  const decks = computeTile(tile, info, {decksOnly: true});
  for (const portal of full.portals ?? []) {
    const k = portal.feature + '@' + Math.round(portal.x + ox) + ',' + Math.round(portal.z + oz);
    if (!portalDecisions.has(k)) portalDecisions.set(k, {...portal, x: portal.x + ox, z: portal.z + oz});
  }
  // Triangle cost of the structure generators in this tile (every structure, not only those near a sample).
  const tris = g => (g.index?.length ?? g.attributes.position.array.length / 3) / 3;
  for (const item of full.items) if (item.geometry && ['geo:bridge', 'geo:tunnel'].includes(item.material)) cost[item.material] += tris(item.geometry);
  for (const d of full.decks) for (const b of [...d.street.surfaces, ...d.street.furniture]) if (b.geometry?.attributes?.position) cost.deckStreets += tris(b.geometry);
  // A feature ref (geometry.js tileOutput): section * 2^24 + index over buildings, geography, context, vegetation.
  const sections = [tile.buildings ?? [], tile.geography ?? [], tile.context ?? [], tile.vegetation ?? tile.geography ?? []];
  const wayOf = ref => {
    const f = ref >= 0 ? sections[Math.floor(ref / 2 ** 24)]?.[ref % 2 ** 24] : null;
    const m = f && /^osm-way-(\d+)-/.exec(f.id);
    return m ? +m[1] : f?.id ?? null;
  };
  for (const listed of full.items) {
    // A tiered landmark batch (geometry.landmark_tiers) has its index by size tier; read it in entry order, which `ends` describe.
    const item = untieredItem(listed);
    const g = item.geometry;
    if (!g?.attributes?.position) continue;
    let family = null;
    if (item.type === 'mesh' && ['geo:bridge', 'geo:road', 'geo:rail', 'geo:path', 'geo:court'].includes(item.material)) family = item.material === 'geo:bridge' ? 'ribbon' : item.material.slice(4);
    else if (item.material === 'geo:tunnel') family = 'portal';
    else if (item.type === 'landmarks' && item.list === 'detailed') family = 'structure';
    const owners = item.span ? {ends: item.span.ends, refs: item.span.refs, decode: wayOf}
      : item.type === 'landmarks' && item.entries ? {ends: item.ends, refs: [...item.entries].map(e => full.landmarks.refs[e]), decode: wayOf} : null;
    if (family) addTriangles(g.attributes.position.array, g.index, family, ox, oz, owners);
  }
  for (const s of full.street.surfaces) if (STREET_TOPS.has(s.kind)) addTriangles(s.geometry.attributes.position.array, s.geometry.index, 'street', ox, oz, {ends: s.ends, refs: s.features, decode: wayOf});
  for (const d of full.decks) for (const s of d.street.surfaces) if (STREET_TOPS.has(s.kind)) addTriangles(s.geometry.attributes.position.array, s.geometry.index, 'deck', ox, oz, {ends: s.ends, refs: s.features, decode: ref => typeof ref === 'number' ? wayOf(ref) : wayOf(-1)});
  tiles.set(key, {tile, frame, ox, oz, roadDecks: decks.roadDecks, elevation: decks.elevation,
    features: tile.geography ?? [], lamps: tile.street_lighting ?? [], architecture: new Set((tile.architecture ?? []).map(a => a.target))});
}
const tileAt = (x, z) => tiles.get(Math.floor(x / size) + ',' + Math.floor(z / size));
function ground(x, z) {
  const t = tileAt(x, z);
  return t ? t.elevation(x - t.ox, z - t.oz) : null;
}
// model.roadDecks.get(id) over the loaded tiles (tiles.js decks()), in the city frame.
function deckFn(id) {
  if (id == null) return null;
  for (const t of tiles.values()) {
    const fn = t.roadDecks.get(id);
    if (fn) return (x, z) => fn(x - t.ox, z - t.oz);
  }
  return null;
}
function drawnAt(x, z) {
  const out = [];
  for (const tri of grid.get(Math.floor(x / CELL) + ',' + Math.floor(z / CELL)) ?? []) {
    const {xs, ys, zs} = tri;
    const d = (zs[1] - zs[2]) * (xs[0] - xs[2]) + (xs[2] - xs[1]) * (zs[0] - zs[2]);
    if (Math.abs(d) < 1e-9) continue;
    const a = ((zs[1] - zs[2]) * (x - xs[2]) + (xs[2] - xs[1]) * (z - zs[2])) / d;
    const b = ((zs[2] - zs[0]) * (x - xs[2]) + (xs[0] - xs[2]) * (z - zs[2])) / d;
    const c = 1 - a - b;
    if (a < -1e-6 || b < -1e-6 || c < -1e-6) continue;
    out.push({y: a * ys[0] + b * ys[1] + c * ys[2], family: tri.family, owner: tri.owner});
  }
  return out;
}
// Points every SPACING m along a lon/lat polyline, offset to the right of its direction by `offset` m.
function samples(coords, offset = 0) {
  const pts = coords.map(city), out = [];
  for (let i = 1; i < pts.length; i++) {
    const [ax, az] = pts[i - 1], [bx, bz] = pts[i], len = Math.hypot(bx - ax, bz - az);
    if (len < 1e-3) continue;
    const dx = (bx - ax) / len, dz = (bz - az) / len;
    for (let m = i === 1 ? 0 : SPACING / 2; m <= len; m += SPACING)
      out.push({x: ax + dx * m - dz * offset, z: az + dz * m + dx * offset, dx, dz});
  }
  return out;
}
function pointInRing(x, z, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i], [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
  }
  return inside;
}

// Water surfaces of the manifest (hydrography.js: level plane, else the terrain + 0.22 m), in the city frame.
const datum = manifest.terrain?.datum_m ?? 0;
const waters = (manifest.hydrography?.features ?? []).filter(f => f.properties.role === 'surface' && f.geometry.type === 'Polygon').map(f => {
  const rings = f.geometry.coordinates.map(r => r.map(city)), l = f.properties.level;
  const [lx, lz] = l ? city(l.origin) : [0, 0];
  const xs = rings[0].map(p => p[0]), zs = rings[0].map(p => p[1]);
  return {rings, box: [Math.min(...xs), Math.min(...zs), Math.max(...xs), Math.max(...zs)],
    height: (x, z) => l ? l.elevation - datum + (x - lx) * l.east - (z - lz) * l.north : (ground(x, z) ?? 0) + 0.22};
});
function waterLevel(x, z) {
  for (const w of waters) {
    if (x < w.box[0] || x > w.box[2] || z < w.box[1] || z > w.box[3]) continue;
    if (pointInRing(x, z, w.rings[0]) && !w.rings.slice(1).some(h => pointInRing(x, z, h))) return w.height(x, z);
  }
  return null;
}

// ---- scene features by OSM way and outline ----
const byWay = new Map(), byId = new Map(), outlines = [];
for (const [key, t] of tiles) for (const f of t.features) {
  byId.set(f.id, {f, key});
  const m = /^osm-way-(\d+)-/.exec(f.id);
  if (m) {
    const list = byWay.get(+m[1]) ?? [];
    if (!list.some(e => e.f.id === f.id)) list.push({f, key});
    byWay.set(+m[1], list);
  }
  if (f.properties.deck_axis && f.geometry.type === 'Polygon') outlines.push({f, ring: f.geometry.coordinates[0].map(city)});
}
const lanesByWay = new Map();
for (const lane of network.lanes) {
  const list = lanesByWay.get(lane.way) ?? [];
  list.push(lane);
  lanesByWay.set(lane.way, list);
}
const detailBoxes = manifest.details ?? [];

// What the game would put at one sample: drawn tops near the expected level, vehicle heights per system.
function judge(x, z, car, reference) {
  const g = ground(x, z);
  const drawn = drawnAt(x, z);
  // The drawn surface a vehicle belongs on: the nearest top to the vehicle base, among surfaces within 12 m.
  car += STREET;
  const near = drawn.filter(d => Math.abs(d.y - car) < 12);
  const best = near.reduce((a, d) => (!a || Math.abs(d.y - car) < Math.abs(a.y - car) ? d : a), null);
  const above = near.filter(d => d.y > car + TOL).reduce((a, d) => Math.max(a, d.y), -Infinity);
  return {g, drawn, best, above, reference};
}

const results = [];
for (const s of structures) {
  const ways = s.ways, scene = ways.flatMap(w => byWay.get(w) ?? []);
  const outlineFeatures = s.outlines.flatMap(o => byWay.get(o) ?? []);
  const lanes = ways.flatMap(w => lanesByWay.get(w) ?? []);
  const row = {id: s.id, kind: s.kind, name: s.name, modes: s.modes, crosses: s.crosses, length_m: s.length_m,
    lanes_max: s.lanes_max, layers: s.layers, levels: s.levels, districts: s.districts,
    scenes: detailBoxes.filter(d => { const [w, so, e, n] = d.bbox, [W, S, E, N] = s.bbox; return W <= e && E >= w && S <= n && N >= so; }).map(d => d.id),
    holds: {}, measured: {}, flags: []};
  results.push(row);
  // Roof access ramps are drawn with their building (geometry.js addRoofRamp) and are not measured here.
  const sceneWays = scene.filter(e => ['road', 'bridge', 'path', 'rail'].includes(e.f.properties.kind) && e.f.geometry.type === 'LineString' && !e.f.properties.roof_access);
  // ---- holdings ----
  const forms = new Set();
  for (const {f} of [...scene, ...outlineFeatures]) {
    const p = f.properties;
    if (p.tunnel) forms.add('tunnel way (not drawn)');
    else if (p.roof_access) forms.add('roof access ramp (drawn with its building)');
    else if (p.deck_axis) forms.add(p.structure === 'utility-deck' ? 'utility deck' : 'modelled deck outline');
    else if (p.deck_outline_id) forms.add('carriageway on modelled deck');
    else if (p.deck_profile) forms.add('profiled standalone deck');
    else if (p.standalone_deck) forms.add('standalone deck');
    else if (p.kind === 'bridge' && p.structure === 'deck-outline') forms.add('outline without axis');
    else if (p.kind === 'bridge') forms.add('generic bridge ribbon');
    else if (p.kind === 'rail') forms.add('rail at ground');
    else forms.add(`${p.kind} at ground`);
  }
  const arch = [...scene, ...outlineFeatures].filter(({f, key}) => tiles.get(key).architecture.has(f.id)).length;
  const lampCount = (() => {
    const pts = sceneWays.flatMap(({f}) => samples(f.geometry.coordinates));
    let n = 0;
    for (const t of tiles.values()) for (const lamp of t.lamps) {
      const [lx, lz] = city(lamp.geometry.coordinates);
      if (pts.some(p => Math.hypot(p.x - lx, p.z - lz) < 9)) n++;
    }
    return n;
  })();
  row.holds = {in_scene: scene.length > 0, features: scene.length, forms: [...forms].sort(), structure_model: arch > 0,
    lamps_within_9m: lampCount, lanes: lanes.length, lane_decks: [...new Set(lanes.map(l => l.deck).filter(Boolean))],
    flow_roads: scene.filter(({f}) => f.properties.motorDirections?.some(Boolean)).length};
  if (!scene.length && !lanes.length) { row.status = 'not in the 3D scene'; continue; }
  // ---- span reference: ground at the two ends of the structure's mapped ways (abutments) ----
  const endPoints = [];
  for (const {f} of sceneWays) { const c = f.geometry.coordinates; endPoints.push(city(c[0]), city(c.at(-1))); }
  // ---- samples along drawn ways (car = flow rule) and along lanes (car = lane and transit rules) ----
  const stats = {samples: 0, under: {flow: 0, lane: 0, transit: 0}, above: {flow: 0, lane: 0, transit: 0},
    worst: {flow: 0, lane: 0, transit: 0}, sunk: 0, missing: 0, spanSamples: 0, twice: 0, tunnelOpen: 0};
  const profile = [];
  const record = (system, x, z, car) => {
    const j = judge(x, z, car);
    if (args.debug === s.id) console.log(system, x.toFixed(1), z.toFixed(1), 'car', car.toFixed(2), 'ground', j.g?.toFixed(2), j.drawn.map(d => d.family + ':' + d.y.toFixed(2)).join(' '));
    const d = j.best ? car - j.best.y : null;
    if (j.above > -Infinity && (d == null || Math.abs(d) > TOL)) stats.under[system]++;
    else if (d != null && d > TOL) stats.above[system]++;
    if (d != null && Math.abs(d) > Math.abs(stats.worst[system])) stats.worst[system] = +d.toFixed(2);
    if (j.above > -Infinity && (d == null || Math.abs(d) > TOL)) {
      const below = j.above - car;
      if (below > Math.abs(stats.worst[system])) stats.worst[system] = -+below.toFixed(2);
    }
    return j;
  };
  const isTunnel = s.kind === 'tunnel';
  const wayIds = new Set(s.ways);
  for (const {f} of sceneWays) {
    const p = f.properties, pts = samples(f.geometry.coordinates);
    const ends = [city(f.geometry.coordinates[0]), city(f.geometry.coordinates.at(-1))];
    const g0 = ground(...ends[0]), g1 = ground(...ends[1]);
    const total = pts.length;
    const flowDeck = deckFn(p.deck_outline_id ?? f.id);
    pts.forEach((pt, i) => {
      stats.samples++;
      const g = ground(pt.x, pt.z);
      if (g == null) return;
      const t = total > 1 ? i / (total - 1) : 0;
      const reference = g0 != null && g1 != null ? g0 + (g1 - g0) * t : g;
      const drawn = drawnAt(pt.x, pt.z);
      const tops = drawn.filter(d => d.y > g - 1 && d.y < Math.max(reference, g) + 15);
      // Tunnel ways are not drawn (geometry.js and street-space.js skip `tunnel`) and the estimated flow leaves
      // them out (road-flow.js); only lane vehicles can be placed there (below).
      if (isTunnel) return;
      const span = reference - g > 2;  // over a dip: a river, a road or a railway cutting
      if (span) stats.spanSamples++;
      const top = tops.reduce((a, d) => (a == null || d.y > a ? d.y : a), null);
      if (top == null) stats.missing++;
      else if (span && top < reference - 1.0) stats.sunk++;
      // Two surface families at one point within 1.5 m of each other, both above the ground: drawn twice.
      // Over the span, two road surfaces of different generators 0.08–1.5 m apart are one carriageway drawn twice
      // (a ground street and a deck street, or a ribbon and either). Left out: a modelled outline's paving under
      // its deck street (0.12 m, by design), a structure model's slab, a profiled shell's underside.
      // One of the structure's ways drawn by two generators (street, deck street, ribbon) within 0.5 m of each
      // other: the same carriageway twice (coplanar or stacked). A profiled deck's shell underside (0.72 m under its
      // deck street, same way) is not a second top.
      {
        const byOwner = new Map();
        for (const d of tops) if (wayIds.has(d.owner) && ['street', 'deck', 'ribbon'].includes(d.family)) {
          const m = byOwner.get(d.owner) ?? new Map();
          m.set(d.family, Math.max(m.get(d.family) ?? -Infinity, d.y));
          byOwner.set(d.owner, m);
        }
        for (const m of byOwner.values()) {
          const ys = [...m.values()];
          if (ys.length > 1 && ys.some((a, i) => ys.some((b, j) => i !== j && Math.abs(a - b) <= 0.5))) { stats.twice++; break; }
        }
      }
      if (p.motorDirections?.some(Boolean) && !inLanes(geo(pt.x, pt.z))) {
        const car = (flowDeck ?? ground)(pt.x, pt.z);
        record('flow', pt.x, pt.z, car);
      }
      if (i % 5 === 0) profile.push({way: p.osmId ?? f.id, i, ground: +g.toFixed(2), reference: +reference.toFixed(2), top: top == null ? null : +top.toFixed(2)});
    });
    // Deck ends against the drawn approach just beyond them: the height above the local terrain 0.5 m inside the
    // end against that 1.5 m outside it (a street is drawn 0.62 m above the terrain whatever the bank's slope).
    if (!isTunnel && pts.length > 1) for (const [k, pt] of [[0, pts[0]], [1, pts.at(-1)]]) {
      const dir = k ? 1 : -1;
      const ix = pt.x - pt.dx * dir * 0.5, iz = pt.z - pt.dz * dir * 0.5;
      const ax = pt.x + pt.dx * dir * 1.5, az = pt.z + pt.dz * dir * 1.5;
      const g = ground(ix, iz), ga = ground(ax, az);
      if (g == null || ga == null) continue;
      const deckTop = drawnAt(ix, iz).filter(d => d.y > g - 1 && d.y < g + 15).reduce((a, d) => Math.max(a, d.y), -Infinity);
      const approach = drawnAt(ax, az).filter(d => d.y > ga - 1 && d.y < ga + 15 && ['street', 'road', 'path', 'deck', 'ribbon', 'structure'].includes(d.family));
      if (deckTop === -Infinity || !approach.length) continue;
      const rise = deckTop - g;
      const nearest = approach.reduce((a, d) => (Math.abs(d.y - ga - rise) < Math.abs(a.y - ga - rise) ? d : a));
      const step = rise - (nearest.y - ga);
      if (args.debug === s.id) console.log('end', k, pt.x.toFixed(1), pt.z.toFixed(1), 'ground', g.toFixed(2), 'deckTop', deckTop.toFixed(2), 'approach', approach.map(d => d.family + ':' + d.y.toFixed(2)).join(' '), 'ga', ga.toFixed(2));
      if (Math.abs(step) > Math.abs(stats.endStep ?? 0)) stats.endStep = +step.toFixed(2);
    }
  }
  for (const lane of lanes) {
    if (!inLanes(lane.coordinates[0]) && !inLanes(lane.coordinates.at(-1))) continue;
    const fn = deckFn(lane.deck);
    for (const pt of samples(lane.coordinates, lane.offsetM ?? 0)) {
      if (ground(pt.x, pt.z) == null) continue;
      // Private lane vehicles never enter a tunnel lane (traffic-demand.js privateTraffic, traffic-drivers.js);
      // a transit lane through a tunnel would be drawn at the terrain over it.
      if (isTunnel || lane.tunnel) { if (lane.transit) stats.tunnelOpen++; continue; }
      record('lane', pt.x, pt.z, (fn ?? ground)(pt.x, pt.z));
      if (lane.transit) {
        const xy = geo(pt.x, pt.z);
        const outline = fn ? null : outlines.find(o => pointInRing(pt.x, pt.z, o.ring));
        const tf = fn ?? deckFn(outline?.f.id) ?? ground;
        record('transit', pt.x, pt.z, tf(pt.x, pt.z));
      }
    }
  }
  // ---- clearance: deck underside over every drawn way it crosses, and over water ----
  const clearance = [];
  if (!isTunnel) {
    const own = new Set([...s.ways, ...s.outlines]);
    const mine = sceneWays.map(({f}) => f.geometry.coordinates.map(city));
    const box = pts => [Math.min(...pts.map(p => p[0])), Math.min(...pts.map(p => p[1])), Math.max(...pts.map(p => p[0])), Math.max(...pts.map(p => p[1]))];
    const mineBox = mine.length ? box(mine.flat()) : null;
    const meet = (a, b, c, d) => {
      const r = [b[0] - a[0], b[1] - a[1]], q = [d[0] - c[0], d[1] - c[1]], den = r[0] * q[1] - r[1] * q[0];
      if (Math.abs(den) < 1e-9) return null;
      const t = ((c[0] - a[0]) * q[1] - (c[1] - a[1]) * q[0]) / den, u = ((c[0] - a[0]) * r[1] - (c[1] - a[1]) * r[0]) / den;
      return t > 0.02 && t < 0.98 && u >= 0 && u <= 1 ? [a[0] + t * r[0], a[1] + t * r[1]] : null;
    };
    const seen = new Set();
    for (const {f: o} of mineBox ? byId.values() : []) {
      const op = o.properties, m = /^osm-way-(\d+)-/.exec(o.id), way = m ? +m[1] : null;
      if (!['road', 'rail', 'path'].includes(op.kind) || o.geometry.type !== 'LineString' || op.tunnel || op.roof_access ||
          own.has(way) || (op.deck_outline_id && s.outlines.some(id => op.deck_outline_id.startsWith(`osm-way-${id}-`)))) continue;
      const pts = o.geometry.coordinates.map(city), ob = box(pts);
      if (ob[0] > mineBox[2] || ob[2] < mineBox[0] || ob[1] > mineBox[3] || ob[3] < mineBox[1]) continue;
      for (const line of mine) for (let i = 1; i < line.length; i++) for (let j = 1; j < pts.length; j++) {
        const at = meet(line[i - 1], line[i], pts[j - 1], pts[j]);
        if (!at) continue;
        const key = way + '@' + Math.round(at[0]) + ',' + Math.round(at[1]);
        if (seen.has(key)) continue;
        seen.add(key);
        const drawn = drawnAt(...at);
        // The crossed way's running surface: its lowest drawn top here (the carriageway, not a kerb or platform).
        const ownTops = drawn.filter(d => d.owner === way && d.y > (ground(...at) ?? -Infinity) - 1);
        if (!ownTops.length) continue;  // the crossed way is not drawn here
        const below = Math.min(...ownTops.map(d => d.y));
        if (args.debug === s.id) console.log('own', way, ownTops.map(d => d.family + ':' + d.y.toFixed(2)).join(' '), 'ground', ground(...at)?.toFixed(2));
        const over = drawn.filter(d => own.has(d.owner) && d.y > below + 0.2);
        if (!over.length) continue;
        const underside = Math.min(...over.map(d => d.y));
        const lanesThere = lanesByWay.get(way) ?? [];
        const [tallest, label] = op.kind === 'rail' ? [4.7, 'a train'] : op.kind === 'path' ? [2.5, 'a cyclist'] :
          op.trolleyWire ? [5.6, 'a trolleybus pole on its wire'] : (op.transitLanes?.length || lanesThere.some(l => l.transit)) ? [3.4, 'a bus'] : [4.0, 'a lorry'];
        const value = +(underside - below).toFixed(2);
        if (args.debug === s.id) console.log('cross', way, op.name ?? op.highway, 'segment', i, 'of', line.length - 1, 'ground', ground(...at)?.toFixed(2), 'below', below.toFixed(2), 'underside', underside.toFixed(2), 'top', Math.max(...over.map(d => d.y)).toFixed(2), 'families', [...new Set(over.map(d => d.family))].join(','), 'endsGround', ground(...line[0])?.toFixed(2), ground(...line.at(-1))?.toFixed(2), 'dist to ends', Math.hypot(at[0]-line[0][0],at[1]-line[0][1]).toFixed(1), Math.hypot(at[0]-line.at(-1)[0],at[1]-line.at(-1)[1]).toFixed(1));
        clearance.push({crossed: `${op.name ?? op.highway ?? op.kind} (way ${way})`, kind: op.kind, lonlat: geo(...at).map(v => +v.toFixed(7)),
          clearance_m: value, tallest_m: tallest, tallest_label: label, through: value < tallest,
          crossed_y: +below.toFixed(2), underside_y: +underside.toFixed(2),
          abutment_ground_min: +Math.min(ground(...line[0]) ?? Infinity, ground(...line.at(-1)) ?? Infinity).toFixed(2),
          to_nearest_end_m: +Math.min(Math.hypot(at[0] - line[0][0], at[1] - line[0][1]), Math.hypot(at[0] - line.at(-1)[0], at[1] - line.at(-1)[1])).toFixed(1)});
      }
    }
    // Water: the deck underside over the modelled water surface (hydrography level) where a sample is over water.
    let water = Infinity, waterAt = null;
    for (const {f} of sceneWays) for (const pt of samples(f.geometry.coordinates)) {
      const w = waterLevel(pt.x, pt.z);
      if (w == null) continue;
      const over = drawnAt(pt.x, pt.z).filter(d => own.has(d.owner) && d.y > w);
      if (!over.length) continue;
      const c = Math.min(...over.map(d => d.y)) - w;
      if (c < water) { water = c; waterAt = geo(pt.x, pt.z); }
    }
    if (Number.isFinite(water)) clearance.push({crossed: 'water surface', kind: 'water', lonlat: waterAt.map(v => +v.toFixed(7)),
      clearance_m: +water.toFixed(2), tallest_m: 0, tallest_label: 'the water', through: water < 0});
    clearance.sort((a, b) => a.clearance_m - b.clearance_m);
  }
  // ---- cuts ----
  const cutNodes = lanes.filter(l => l.from < 0 || l.to < 0);
  const pieces = new Map();
  for (const {f} of sceneWays) pieces.set(f.properties.osmId ?? f.id, (pieces.get(f.properties.osmId ?? f.id) ?? 0) + 1);
  const continuation = sceneWays.filter(({f}) => /-continuation-/.test(f.id));
  const unresolved = row.holds.lane_decks.filter(id => !deckFn(id));
  const ends = {ground: 0, structure: 0, bridge: 0, unresolved: 0};
  if (isTunnel) {
    const ids = new Set(sceneWays.map(({f}) => f.id));
    for (const d of portalDecisions.values()) if (ids.has(d.feature)) ends[d.kind]++;
  }
  row.measured = {samples: stats.samples, span_samples: stats.spanSamples, vehicles_under: stats.under, vehicles_above: stats.above,
    worst_vehicle_offset_m: stats.worst, deck_sunk_samples: stats.sunk, deck_missing_samples: stats.missing,
    drawn_twice_samples: stats.twice, end_step_m: stats.endStep ?? null, lane_cut_nodes: cutNodes.length,
    pieces: Math.max(0, ...pieces.values()), continuation_pieces: continuation.length, unresolved_lane_decks: unresolved,
    tunnel_ends: ends, tunnel_open_vehicle_samples: stats.tunnelOpen, clearance, profile};
  // ---- flags ----
  const f = row.flags;
  for (const system of ['lane', 'transit', 'flow']) {
    if (stats.under[system] >= 3) f.push(`${system} vehicles under the deck (${stats.under[system]} samples, worst ${stats.worst[system]} m)`);
    else if (stats.above[system] >= 3) f.push(`${system} vehicles above the deck (${stats.above[system]} samples, worst ${stats.worst[system]} m)`);
  }
  if (unresolved.length) f.push(`lane deck not in the scene: ${unresolved.join(', ')}`);
  if (!isTunnel && stats.spanSamples >= 3 && stats.sunk / stats.spanSamples > 0.1) f.push(`deck follows the valley floor (${stats.sunk}/${stats.spanSamples} span samples more than 1 m under the abutment grade)`);
  if (!isTunnel && stats.missing >= 5 && stats.missing / Math.max(1, stats.samples) > 0.2) f.push(`no drawn surface (${stats.missing}/${stats.samples} samples)`);
  if (!isTunnel && Math.abs(stats.endStep ?? 0) > STEP) f.push(`step of ${stats.endStep} m at a deck end`);
  if (cutNodes.length) f.push(`cut at a district boundary in the lane graph (${cutNodes.length} lanes end at a cut vertex)`);
  if (continuation.length && !isTunnel) f.push(`cut at a detail-scene boundary (${continuation.length} continuation pieces)`);
  if (!isTunnel && stats.twice >= 5) f.push(`drawn twice (${stats.twice} samples where one way has two generated tops within 0.5 m)`);
  if (isTunnel && stats.tunnelOpen >= 3) f.push(`transit can be drawn in the open over the tunnel (${stats.tunnelOpen} samples of transit lanes)`);
  for (const c of clearance.filter(c => c.through)) f.push(`${c.tallest_label} would pass through the deck over ${c.crossed} (clearance ${c.clearance_m} m)`);
  for (const c of clearance.filter(c => !c.through && c.kind === 'road' && c.clearance_m < ROAD_CLEARANCE)) f.push(`road clearance ${c.clearance_m} m over ${c.crossed} (under ${ROAD_CLEARANCE} m)`);
  const accepted = review.accepted?.[s.id];
  row.status = f.length ? (accepted ? 'accepted' : 'flagged') : 'ok';
  if (accepted) row.review = accepted;
  row.score = Math.max(0, ...['lane', 'transit', 'flow'].map(k => Math.abs(stats.worst[k]) * (stats.under[k] + stats.above[k] >= 3 ? 1 : 0)))
    + (stats.spanSamples ? 5 * stats.sunk / stats.spanSamples : 0) + Math.abs(stats.endStep ?? 0) * (Math.abs(stats.endStep ?? 0) > STEP ? 1 : 0)
    + (cutNodes.length ? 3 : 0) + (continuation.length ? 1 : 0) + (unresolved.length ? 2 : 0) + (stats.tunnelOpen >= 3 ? 4 : 0) + f.length * 0.1
    + clearance.filter(c => c.through || (c.kind === 'road' && c.clearance_m < ROAD_CLEARANCE)).reduce((a, c) => Math.max(a, 5 - c.clearance_m), 0);
}
results.sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || a.id.localeCompare(b.id));
const flagged = results.filter(r => r.status === 'flagged');
const summary = {bundle, network: manifest.trafficNetwork?.file ?? null, inventory: inventory.provenance?.osm?.snapshot,
  structures: results.length, in_scene: results.filter(r => r.status !== 'not in the 3D scene').length,
  ok: results.filter(r => r.status === 'ok').length, flagged: flagged.length,
  accepted: results.filter(r => r.status === 'accepted').length, seconds: Math.round((Date.now() - started) / 1000), tiles: tiles.size,
  tunnel_ends: results.reduce((a, r) => { for (const [k, v] of Object.entries(r.measured?.tunnel_ends ?? {})) a[k] = (a[k] ?? 0) + v; return a; }, {}),
  triangles: Object.fromEntries(Object.entries(cost).map(([k, v]) => [k, Math.round(v)]))};
console.log(JSON.stringify(summary));
for (const r of results.filter(r => r.flags?.length).slice(0, Number(args.top ?? 25)))
  console.log(`${r.status.padEnd(8)} ${r.score.toFixed(1).padStart(5)} ${r.id} ${r.name ?? ''}: ${r.flags.join('; ')}`);
if (outDir) {
  mkdirSync(outDir, {recursive: true});
  writeFileSync(join(outDir, 'measure.json'), JSON.stringify({summary, results}, null, 1) + '\n');
  const cell = v => String(v ?? '').replace(/\|/g, '/');
  const lines = ['| # | Structure | Kind | Modes | Crosses | Length m | Scenes | Scene holds | Lane / transit / flow worst m | Flags |', '|---|---|---|---|---|---:|---|---|---|---|'];
  results.filter(r => r.status !== 'not in the 3D scene').forEach((r, i) => {
    const w = r.measured.worst_vehicle_offset_m ?? {};
    lines.push(`| ${i + 1} | ${cell(r.name ?? '(unnamed)')} \`${r.id}\` | ${r.kind} | ${r.modes.join(', ')} | ${cell(r.crosses.slice(0, 3).join('; '))} | ${r.length_m} | ${r.scenes.join(', ')} | ${cell(r.holds.forms.join(', '))}${r.holds.structure_model ? ', model' : ''}; lanes ${r.holds.lanes}; lamps ${r.holds.lamps_within_9m} | ${w.lane ?? 0} / ${w.transit ?? 0} / ${w.flow ?? 0} | ${r.status === 'ok' ? 'ok' : cell(r.flags.join('; ')) + (r.status === 'accepted' ? ' (accepted: ' + cell(r.review) + ')' : '')} |`);
  });
  writeFileSync(join(outDir, 'measure.md'), lines.join('\n') + '\n');
  const rows = results.flatMap(r => (r.measured?.clearance ?? []).map(c => ({r, c}))).sort((a, b) =>
    (b.c.through - a.c.through) || (a.c.clearance_m - a.c.tallest_m) - (b.c.clearance_m - b.c.tallest_m));
  const table = ['| # | Structure | Crosses | At (lon, lat) | Clearance m | Tallest vehicle there | Result |', '|---|---|---|---|---:|---|---|'];
  rows.forEach(({r, c}, i) => table.push(`| ${i + 1} | ${cell(r.name ?? '(unnamed)')} \`${r.id}\` | ${cell(c.crossed)} | ${c.lonlat.join(', ')} | ${c.clearance_m} | ${c.tallest_label} (${c.tallest_m} m) | ${c.through ? 'passes through the deck' : c.kind === 'road' && c.clearance_m < ROAD_CLEARANCE ? 'under 4.5 m' : 'ok'} |`));
  writeFileSync(join(outDir, 'clearance.md'), table.join('\n') + '\n');
}
if (args.gate && flagged.length) {
  console.error(`${flagged.length} flagged structure(s) are not in the review list ${reviewPath}`);
  process.exit(1);
}
