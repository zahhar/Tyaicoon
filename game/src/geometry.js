import {footprintShape} from './footprint-shape.js';
import {frontageFinish, addRoofRuns} from './roof-plans.js';
import * as THREE from 'three';
import { modeledRoof, subdivideTriangle } from './roofs.js';
import { computeStreetSpace } from './street-space.js';
import { adDimensions } from './outdoor-advertising.js';
import { computeVegetation, packVegetation } from './vegetation.js';
import { surface } from './terrain-palette.js';
import { plazaLayout } from './plaza-material.js';
import { ordinaryBuilding, appendOrdinaryBuilding, createBuildingBatches } from './building-fabric.js';
import { weldEntries } from './geometry-optimize.js';
import { fabricLayers } from './fabric-materials.js';
import { landmarkGeometry, createLandmarkBatches } from './architecture.js';
import { geometryFor as buildV1 } from './tile-build.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

// docs/MUNICIPAL.md. computeTile is the compute part of every generator: plain data in, geometry as
// typed arrays out, no materials, canvases or document access, so it runs in tile-worker.js. The make part
// (materials, meshes, picking) is makeTile in tile-build.js. geometryFor, the version 1 entry point, wraps
// the scene as one tile and runs both on the main thread.

export const statuses = {
  Observed: { color: '#b37956', label: 'Observed' },
  Derived: { color: '#6b9990', label: 'Derived' },
  Estimated: { color: '#c4b38a', label: 'Estimated' },
  Synthetic: { color: '#a99baa', label: 'Synthetic' },
};

export function geometryFor(data, scene) {
  return buildV1(data, scene);
}

const metresLat = 111132;

// The metric frame of one tile. A version 1 scene (tile.v1) keeps its own frame: origin at the bbox centre,
// ground over the bbox. A version 3 tile uses the city frame of the manifest (info.origin), with vertices
// relative to the tile's north-west corner (column * size, row * size) and ground over the tile square
// clipped to the manifest bbox.
export function tileFrame(tile, info = {}) {
  if (tile.v1 || !info.origin) {
    const [west, south, east, north] = tile.bbox;
    const originLon = (west + east) / 2;
    const originLat = (south + north) / 2;
    const metresLon = 111320 * Math.cos(originLat * Math.PI / 180);
    const width = (east - west) * metresLon;
    const depth = (north - south) * metresLat;
    return {
      v1: true, originLon, originLat, metresLon, offset: [0, 0], width, depth,
      project: ([lon, lat]) => [ (lon - originLon) * metresLon, (originLat - lat) * metresLat ],
      unproject: (x, z) => [originLon + x / metresLon, originLat - z / metresLat],
      ground: {x0: -width / 2, z0: -depth / 2, x1: width / 2, z1: depth / 2, bbox: tile.bbox},
    };
  }
  const [originLon, originLat] = info.origin;
  const metresLon = 111320 * Math.cos(originLat * Math.PI / 180);
  const size = info.tile_size_m ?? 500;
  const ox = tile.column * size, oz = tile.row * size;
  const project = ([lon, lat]) => [(lon - originLon) * metresLon - ox, (originLat - lat) * metresLat - oz];
  const unproject = (x, z) => [originLon + (x + ox) / metresLon, originLat - (z + oz) / metresLat];
  const [west, south, east, north] = info.bbox ?? tile.bbox;
  const [bx0, bz1] = project([west, south]), [bx1, bz0] = project([east, north]);
  const x0 = Math.max(0, bx0), z0 = Math.max(0, bz0), x1 = Math.min(size, bx1), z1 = Math.min(size, bz1);
  const ground = x1 > x0 && z1 > z0
    ? {x0, z0, x1, z1, bbox: [unproject(x0, z1)[0], unproject(x0, z1)[1], unproject(x1, z0)[0], unproject(x1, z0)[1]]}
    : null;
  return {v1: false, originLon, originLat, metresLon, offset: [ox, oz], width: size, depth: size, project, unproject, ground};
}

// A parent's terrain: the windows of its leaf tiles (exact copies of one lattice), each answering for its own
// tile square; a point in no listed tile takes the nearest one.
export function mosaicSampler(windows, unproject, datumM, offset, leafSize) {
  const samplers = new Map(windows.map(w => [w.column + ',' + w.row, {...w, sampler: terrainSampler(w.terrain, unproject, datumM, w.terrain_detail_height)}]));
  const nearest = new Map();
  function pick(column, row) {
    const key = column + ',' + row;
    const own = samplers.get(key);
    if (own) return own.sampler;
    if (!nearest.has(key)) {
      let best = null, distance = Infinity;
      for (const w of samplers.values()) {
        const d = Math.hypot(w.column - column, w.row - row);
        if (d < distance) { distance = d; best = w; }
      }
      nearest.set(key, best?.sampler ?? null);
    }
    return nearest.get(key);
  }
  return {
    hasTerrain: [...samplers.values()].some(w => w.sampler.hasTerrain),
    elevation(x, z) {
      const sampler = pick(Math.floor((x + offset[0]) / leafSize), Math.floor((z + offset[1]) / leafSize));
      return sampler ? sampler.elevation(x, z) : 0;
    },
  };
}

// Bilinear (triangle-split) terrain height in the frame's local metres. The datum is the manifest's
// terrain.datum_m for tiles and the first finite sample for a version 1 scene.
export function terrainSampler(terrain, unproject, datumM = null, detail = null) {
  const hasTerrain = Boolean(terrain?.bbox && terrain.rows >= 2 && terrain.columns >= 2 && terrain.elevations?.length === terrain.rows * terrain.columns);
  const datum = !hasTerrain ? 0 : Number.isFinite(datumM) ? datumM : terrain.elevations.find(Number.isFinite) ?? 0;
  const terrainValue = (column, row) => {
    const value = terrain.elevations[row * terrain.columns + column];
    return Number.isFinite(value) ? value - datum : 0;
  };
  let detailValues = null;
  if (detail?.heights_i16le) {
    const bytes = atob(detail.heights_i16le);
    if (bytes.length !== detail.width * detail.height * 2) throw new Error('Invalid terrain detail height data');
    detailValues = new Int16Array(detail.width * detail.height);
    for (let i = 0; i < detailValues.length; i++) {
      const u = bytes.charCodeAt(2 * i) | bytes.charCodeAt(2 * i + 1) << 8;
      detailValues[i] = u >= 32768 ? u - 65536 : u;
    }
  }
  function elevation(x, z) {
    if (!hasTerrain) return 0;
    const [lon, lat] = unproject(x, z);
    const [left, bottom, right, top] = terrain.bbox;
    const column = THREE.MathUtils.clamp((lon - left) / (right - left) * (terrain.columns - 1), 0, terrain.columns - 1);
    const row = THREE.MathUtils.clamp((top - lat) / (top - bottom) * (terrain.rows - 1), 0, terrain.rows - 1);
    const leftColumn = Math.min(Math.floor(column), terrain.columns - 2);
    const topRow = Math.min(Math.floor(row), terrain.rows - 2);
    const horizontal = column - leftColumn;
    const vertical = row - topRow;
    const tl = terrainValue(leftColumn, topRow);
    const tr = terrainValue(leftColumn + 1, topRow);
    const bl = terrainValue(leftColumn, topRow + 1);
    const br = terrainValue(leftColumn + 1, topRow + 1);
    const base = horizontal + vertical <= 1 ? tl + (tr - tl) * horizontal + (bl - tl) * vertical
      : br + (bl - br) * (1 - horizontal) + (tr - br) * (1 - vertical);
    if (!detailValues) return base;
    const [w, s, e, n] = detail.bbox;
    if (lon <= w || lon >= e || lat <= s || lat >= n) return base;
    const u = (lon - w) / (e - w) * (detail.width - 1), v = (n - lat) / (n - s) * (detail.height - 1);
    const i = Math.min(Math.floor(u), detail.width - 2), j = Math.min(Math.floor(v), detail.height - 2);
    const a = u - i, b = v - j, k = j * detail.width + i;
    const h = (detailValues[k] * (1-a) * (1-b) + detailValues[k+1] * a * (1-b)
      + detailValues[k+detail.width] * (1-a) * b + detailValues[k+detail.width+1] * a * b) / 100 + detail.origin_m - datum;
    const mx = 111320 * Math.cos((s + n) * Math.PI / 360), mz = metresLat;
    const edge = Math.min((lon-w)*mx, (e-lon)*mx, (lat-s)*mz, (n-lat)*mz);
    const t = Math.min(1, edge / detail.fade_m), weight = t * t * (3 - 2*t);
    return base + (h - base) * weight;
  }
  return {elevation, hasTerrain, datum};
}

// Subdivide only ground triangles touching the local measured patch. The sampler fades
// to the original mesh at its boundary, so neighbouring coarse triangles still meet.
function refineTerrain(geometry, detail, project, elevation) {
  if (!detail) return geometry;
  const [w, s, e, n] = detail.bbox, [x0, z0] = project([w, n]), [x1, z1] = project([e, s]);
  const g = geometry.index ? geometry.toNonIndexed() : geometry;
  const pos = g.getAttribute('position'), uv = g.getAttribute('uv'), normal = g.getAttribute('normal');
  const positions = [], uvs = [], normals = [];
  const read = i => [pos.getX(i), pos.getY(i), pos.getZ(i), uv.getX(i), uv.getY(i),
    normal.getX(i), normal.getY(i), normal.getZ(i)];
  const midpoint = (a, b) => {
    const p = a.map((v, i) => (v + b[i]) / 2);
    // Outside the patch retain the original triangle edge exactly, including on HLOD
    // meshes whose edge spans several finer terrain cells.
    if (p[0] <= x0 || p[0] >= x1 || p[2] <= z0 || p[2] >= z1) return p;
    p[1] = elevation(p[0], p[2]);
    const h = 1, nx = -(elevation(p[0]+h,p[2])-elevation(p[0]-h,p[2])) / (2*h);
    const nz = -(elevation(p[0],p[2]+h)-elevation(p[0],p[2]-h)) / (2*h), len = Math.hypot(nx,1,nz);
    p[5] = nx / len; p[6] = 1 / len; p[7] = nz / len;
    return p;
  };
  function triangle(a, b, c, depth) {
    const hit = Math.max(a[0],b[0],c[0]) >= x0 && Math.min(a[0],b[0],c[0]) <= x1 &&
      Math.max(a[2],b[2],c[2]) >= z0 && Math.min(a[2],b[2],c[2]) <= z1;
    if (depth && hit) {
      const ab = midpoint(a,b), bc = midpoint(b,c), ca = midpoint(c,a);
      triangle(a,ab,ca,depth-1); triangle(ab,b,bc,depth-1);
      triangle(ca,bc,c,depth-1); triangle(ab,bc,ca,depth-1);
    } else for (const p of [a,b,c]) {
      positions.push(p[0],p[1],p[2]); uvs.push(p[3],p[4]); normals.push(p[5],p[6],p[7]);
    }
  }
  for (let i=0; i<pos.count; i+=3) triangle(read(i),read(i+1),read(i+2),2);
  const result = new THREE.BufferGeometry();
  result.setAttribute('position',new THREE.Float32BufferAttribute(positions,3));
  result.setAttribute('uv',new THREE.Float32BufferAttribute(uvs,2));
  result.setAttribute('normal',new THREE.Float32BufferAttribute(normals,3));
  if (g !== geometry) g.dispose();
  geometry.dispose();
  return result;
}

// Plain-data output of computeTile. Materials are named by key (created by tile-build.js
// createSharedResources in the order recorded here, which fixes three's opaque sort tie-breaks); features
// by reference number: section << 24 | index in [buildings, geography, context, vegetation source].
const SECTION = 2 ** 24;
// `merge` (HLOD parents, docs/MUNICIPAL.md): every visible single mesh (landmarks, overlay shells,
// courts, building meshes with fittings, geography surfaces) is merged with the others of the same material,
// shadow flags and lighting receiver into one draw. Parents are not picked, so per-feature meshes are not
// needed there.
function tileOutput(tile, vegetationSource, {merge = false, indexed = false, lean = false} = {}) {
  const refs = new Map();
  [tile.buildings ?? [], tile.geography ?? [], tile.context ?? [], vegetationSource ?? []].forEach((list, section) =>
    list.forEach((feature, index) => { if (!refs.has(feature)) refs.set(feature, section * SECTION + index); }));
  const specs = new Map((tile.architecture ?? []).map((spec, index) => [spec, index]));
  const order = [], seen = new Set(), items = [], params = {}, buckets = new Map();
  return {
    items, order, params,
    // Parameters a shared material is made from, when they are defined here (geography colours).
    param(key, value) {
      params[key] = value;
    },
    ref: feature => refs.get(feature) ?? -1,
    spec: spec => specs.get(spec) ?? -1,
    use(key) {
      if (!seen.has(key)) {
        seen.add(key);
        order.push(key);
      }
      return key;
    },
    mesh(geometry, material, options = {}) {
      if (merge && !options.keepFeature && (options.type ?? 'mesh') === 'mesh' && options.visible !== false && material !== 'tile:landcover') {
        collect(geometry, material, options);
        return;
      }
      if (!geometry.boundingSphere) geometry.computeBoundingSphere();
      // Single meshes are one entry: their vertices are welded as a whole, the triangles keep their order.
      const pack = packGeometry(geometry);
      items.push({type: 'mesh', geometry: indexed && options.type === undefined ? indexPack(pack, null, {normalBytes: lean ? 3 : 12}).pack : pack, material, ...options});
    },
    // Appends the merged meshes; called once, after everything else was emitted.
    flush() {
      for (const {material, castShadow, receiveShadow, user, parts} of buckets.values()) {
        const geometry = mergeGeometries(parts, false);
        if (!geometry) continue;
        geometry.computeBoundingSphere();
        items.push({type: 'mesh', geometry: packGeometry(geometry), material, castShadow, receiveShadow, user});
      }
      buckets.clear();
    },
  };
  function collect(geometry, material, options) {
    const source = geometry.index ? geometry.toNonIndexed() : geometry;
    const pieces = Array.isArray(material) && geometry.groups.length
      ? geometry.groups.map(({start, count, materialIndex}) => [material[materialIndex], slice(source, start, count)])
      : [[Array.isArray(material) ? material[0] : material, source]];
    const user = {};
    if (options.user?.lightingReceiver === 'ground') user.lightingReceiver = 'ground';
    if (options.user?.waterColor) user.waterColor = true;
    for (const [key, piece] of pieces) {
      piece.clearGroups();
      const names = Object.keys(piece.attributes).sort().join(',');
      const bucket = `${key}|${names}|${Boolean(options.castShadow)}|${Boolean(options.receiveShadow)}|${user.lightingReceiver ?? ''}|${Boolean(user.waterColor)}`;
      if (!buckets.has(bucket)) buckets.set(bucket, {material: key, castShadow: Boolean(options.castShadow), receiveShadow: Boolean(options.receiveShadow), user, parts: []});
      buckets.get(bucket).parts.push(piece);
    }
  }
  // Vertices [start, start + count) of a non-indexed geometry (group ranges count indices of the original;
  // toNonIndexed keeps that order, so the same range addresses the same triangles).
  function slice(geometry, start, count) {
    const out = new THREE.BufferGeometry();
    for (const [name, attribute] of Object.entries(geometry.attributes)) {
      out.setAttribute(name, new THREE.BufferAttribute(attribute.array.slice(start * attribute.itemSize, (start + count) * attribute.itemSize), attribute.itemSize, attribute.normalized));
    }
    return out;
  }
}

// A packed non-indexed geometry as an indexed one (geometry-optimize.js weldEntries): `ends` are the cumulative triangle
// counts of its entries (default one entry), whose vertices are welded separately. Returns {pack, vertexEnds}; the
// pack is returned as it is when it is indexed already, is not a triangle list, or welding does not make it smaller
// (strips of separate quads with per-quad normals share almost nothing, and the index costs six bytes a triangle).
// `normalBytes`: what a normal costs once the worker has narrowed it (3 on the lean profile, else 12).
export function indexPack(pack, ends = null, {normalBytes = 12} = {}) {
  const position = pack.attributes.position;
  const count = position ? position.array.length / 3 : 0;
  if (pack.index || !count || count % 3) return {pack, vertexEnds: null};
  const {attributes, index, vertexEnds} = weldEntries(pack.attributes, ends ?? [count / 3]);
  const bytes = (set, vertices) => Object.entries(set).reduce((sum, [name, {array, itemSize}]) =>
    sum + (name === 'normal' && itemSize === 3 && array instanceof Float32Array ? normalBytes : array.BYTES_PER_ELEMENT * itemSize) * vertices, 0);
  if (bytes(attributes, attributes.position.array.length / 3) + index.byteLength >= bytes(pack.attributes, count)) return {pack, vertexEnds: null};
  return {pack: {...pack, attributes, index}, vertexEnds};
}

// The finished output of an HLOD parent (decodeBaked(...).value or hlod-bake.js parentOutput(...).result, triangle
// soup) as the indexed form the leaves have, in place: every mesh item, building batch (roofs and walls: height
// colours welded with the rest, entries welded separately so `ends` stay valid, `vertexEnds` added) and street surface
// goes through indexPack, which leaves what is not a plain triangle list, is indexed already or would not get smaller
// as it is. Triangle order never changes, so expandIndexed of the result is the soup; the baked file format and what
// computeTile returns for a parent stay the same. Runs in the tile worker (tile-worker.js) or inline (tile-build.js),
// before the normals are narrowed. `info.indexed === false` (tests) and version 1 scenes keep soup; `info.lean`
// prices normals as the worker will leave them (1 byte a component).
export function indexOutput(result, info = {}) {
  if (info.indexed === false || result.frame?.v1) return result;
  const normalBytes = info.lean ? 3 : 12;
  for (const item of result.items) {
    if (item.type === 'mesh') item.geometry = indexPack(item.geometry, null, {normalBytes}).pack;
    else if (item.type === 'batch' && !item.vertexEnds) indexBatchItem(item, normalBytes);
  }
  for (const street of [result.street, ...(result.decks ?? []).map(deck => deck.street)]) {
    for (const surface of street?.surfaces ?? []) {
      if (surface.vertexEnds) continue;
      const {pack, vertexEnds} = indexPack(surface.geometry, surface.ends);
      if (vertexEnds) Object.assign(surface, {geometry: pack, vertexEnds});
    }
  }
  return result;
}

// A batch item with its height colours welded as one more attribute (they are per vertex, one colour per entry).
function indexBatchItem(item, normalBytes) {
  const {geometry, heightColors, ends} = item;
  const joined = heightColors ? {...geometry, attributes: {...geometry.attributes, heightColor: {array: heightColors, itemSize: 3}}} : geometry;
  const {pack, vertexEnds} = indexPack(joined, ends, {normalBytes});
  if (!vertexEnds) return;
  const {heightColor, ...attributes} = pack.attributes;
  item.geometry = {...pack, attributes};
  if (heightColor) item.heightColors = heightColor.array;
  item.vertexEnds = vertexEnds;
}

export function packGeometry(geometry) {
  const attributes = {};
  for (const [name, attribute] of Object.entries(geometry.attributes)) {
    attributes[name] = {array: attribute.array, itemSize: attribute.itemSize, normalized: attribute.normalized};
  }
  const sphere = geometry.boundingSphere;
  return {
    attributes, index: geometry.index?.array ?? null,
    groups: geometry.groups.map(({start, count, materialIndex}) => ({start, count, materialIndex})),
    sphere: sphere ? [sphere.center.x, sphere.center.y, sphere.center.z, sphere.radius] : null,
  };
}

// tile: a version 3 render file (docs/MUNICIPAL.md) or tile-build.js wrapV1(scene).tile.
// info: {origin, tile_size_m, bbox, datum_m, land_cover} from the manifest (tile-build.js tileInfo).
// Highway classes whose tunnels get a portal even without mapped car directions (a busway, a service ramp).
const ROAD_PORTALS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential',
  'service', 'busway', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link', 'living_street']);

export function computeTile(tile, info = {}, {decksOnly = false} = {}) {
  const frame = tileFrame(tile, info);
  const {project, unproject, width, depth} = frame;
  // World-anchored texture coordinates (roofs, finishes) use the scene frame, so they do not jump at tiles.
  const uvOrigin = frame.offset;
  const architecture = new Map((tile.architecture ?? []).map(spec => [spec.target, spec]));
  const terrain = tile.terrain;
  const localHeightDetail = tile.terrain_detail_height ?? tile.terrainMosaic?.find(w => w.terrain_detail_height)?.terrain_detail_height;
  const datumM = frame.v1 ? null : info.datum_m ?? terrain?.datum_m;
  const {elevation, hasTerrain} = tile.terrainMosaic
    ? mosaicSampler(tile.terrainMosaic, unproject, datumM, frame.offset, info.leafSize ?? 500)
    : terrainSampler(terrain, unproject, datumM, localHeightDetail);
  // HLOD parents (docs/MUNICIPAL.md): elements narrower than dropBelow metres are left out.
  const dropBelow = info.dropBelow ?? 0;
  // Context features (neighbouring tiles' streets) feed queries and deck profiles but emit nothing.
  const geography = tile.context?.length ? [...(tile.geography ?? []), ...tile.context] : tile.geography ?? [];
  const vegetationSource = tile.vegetation ?? tile.geography ?? [];
  // Leaves are indexed here (geometry-optimize.js). computeTile still returns HLOD parents as triangle soup, the form
  // their baked files encode (hlod-bake.js), and so does a version 1 scene (Survey); the tile worker and the inline
  // builder index a parent's finished output afterwards (indexOutput), whether it was built or decoded.
  // info.indexed === false asks for soup in every case (tests).
  const indexed = !info.level && !frame.v1 && info.indexed !== false;
  const out = decksOnly ? {use: key => key, ref: () => -1, param() {}} : tileOutput(tile, vegetationSource, {merge: Boolean(info.level), indexed, lean: Boolean(info.lean)});
  const {use, ref} = out;
  // Landmarks, memorials, overlay shells and facades: one batch per shared material and flag set
  // (architecture.js createLandmarkBatches). HLOD parents merge them like every other single mesh.
  const landmarks = decksOnly || info.level ? null : createLandmarkBatches();
  // Detail tiers of leaf landmarks (info.landmarkTiers, scene setting geometry.landmark_tiers; landmark-tiers.js). HLOD parents
  // never have them: they merge landmarks like any other mesh, and parentInfo drops the setting.
  const landmarkTiers = landmarks && info.landmarkTiers ? {tiers: true} : {};
  const landmarkEntries = [];
  function landmarkMesh(geometry, material, {bankSamples, tiers, ...options}) {
    if (!landmarks) return out.mesh(geometry, material, options);
    const entry = {index: landmarkEntries.length, feature: options.feature, architecture: options.architecture ?? -1, modeledRoof: options.user?.modeledRoof};
    landmarkEntries.push(entry);
    landmarks.add(geometry, material, {entry, castShadow: options.castShadow, receiveShadow: options.receiveShadow, list: options.list,
      assumed: options.user?.assumed, lightingReceiver: options.user?.lightingReceiver, bankSamples, tiers});
    geometry.dispose();
  }
  function flushLandmarks() {
    if (!landmarks) return null;
    for (const record of landmarks.finish()) {
      const {geometry, material, castShadow, receiveShadow, list, assumed, lightingReceiver, bankSamples, entries, ends, vertexEnds,
        tierSizes, tierEnds, tierEntryEnds} = record;
      out.items.push({type: 'landmarks', geometry: packGeometry(geometry), material, castShadow, receiveShadow, list, assumed,
        lightingReceiver, bankSamples, entries: Int32Array.from(entries, entry => entry.index), ends: Float64Array.from(ends),
        vertexEnds: Int32Array.from(vertexEnds), ...(tierEnds ? {tierSizes, tierEnds, tierEntryEnds} : {})});
    }
    return {
      refs: Int32Array.from(landmarkEntries, entry => entry.feature),
      specs: Int32Array.from(landmarkEntries, entry => entry.architecture),
      modeledRoof: Int8Array.from(landmarkEntries, entry => entry.modeledRoof === undefined ? -1 : entry.modeledRoof ? 1 : 0),
    };
  }
  let landCover = null;
  const plazas = [];
  function ground() {
    const g = frame.ground;
    if (!g) return;
    if (!frame.v1 && info.ground) return tileGround(g, info.ground);
    let columns, rows, at;
    if (frame.v1) {
      columns = hasTerrain ? Math.min(256, Math.max(2, terrain.columns)) : 2;
      rows = hasTerrain ? Math.min(256, Math.max(2, terrain.rows)) : 2;
      at = (column, row) => [width * (column / (columns - 1) - 0.5), depth * (row / (rows - 1) - 0.5)];
    } else {
      // Without a manifest grid: one vertex per lattice spacing of the tile's own terrain window.
      const [left, bottom, right, top] = hasTerrain ? terrain.bbox : [0, 0, 0, 0];
      const stepX = hasTerrain ? (right - left) / (terrain.columns - 1) * frame.metresLon : Infinity;
      const stepZ = hasTerrain ? (top - bottom) / (terrain.rows - 1) * metresLat : Infinity;
      columns = Math.max(2, Math.ceil((g.x1 - g.x0) / stepX - 1e-9) + 1);
      rows = Math.max(2, Math.ceil((g.z1 - g.z0) / stepZ - 1e-9) + 1);
      at = (column, row) => [g.x0 + (g.x1 - g.x0) * column / (columns - 1), g.z0 + (g.z1 - g.z0) * row / (rows - 1)];
    }
    const positions = [];
    const indices = [], uv = [];
    for (let row = 0; row < rows; row++) {
      for (let column = 0; column < columns; column++) {
        const [x, z] = at(column, row);
        positions.push(x, elevation(x, z), z);
        uv.push(column / (columns - 1), row / (rows - 1));
        if (row === rows - 1 || column === columns - 1) continue;
        const start = row * columns + column;
        indices.push(start, start + columns, start + 1, start + 1, start + columns, start + columns + 1);
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();
    landCover = {bbox: g.bbox, width: g.x1 - g.x0, depth: g.z1 - g.z0};
    out.mesh(refineTerrain(geometry, localHeightDetail, project, elevation), use('tile:landcover'), {receiveShadow: true, user: {lightingReceiver: 'ground'}});
  }
  // The tile's part of the manifest-wide ground (tile-build.js tileInfo): the same grid nodes, diagonals,
  // normals and texels as one scene-wide ground mesh, clipped exactly to the tile square. Cells crossing
  // the border are cut along it with position, normal and UV interpolated linearly, which is what the
  // whole mesh would have shown there; the parcel texture is the scene raster's window under the tile.
  function tileGround(g, grid) {
    const [ox, oz] = frame.offset;
    const {columns, rows} = grid;
    const gw = grid.x1 - grid.x0, gd = grid.z1 - grid.z0;
    const dx = gw / (columns - 1), dz = gd / (rows - 1);
    // HLOD parents take every stride-th grid node (docs/MUNICIPAL.md); leaves use them all. Indices
    // below count those nodes; ci / cj give the grid node they stand for.
    const stride = grid.stride ?? 1;
    const ci = k => Math.min(k * stride, columns - 1), cj = k => Math.min(k * stride, rows - 1);
    const nodeCount = count => Math.ceil((count - 1) / stride) + 1;
    const nColumns = nodeCount(columns), nRows = nodeCount(rows);
    const clampCell = (value, count) => Math.min(count - 2, Math.max(0, value));
    const i0 = clampCell(Math.floor((g.x0 + ox - grid.x0) / dx / stride), nColumns), i1 = clampCell(Math.ceil((g.x1 + ox - grid.x0) / dx / stride) - 1, nColumns);
    const j0 = clampCell(Math.floor((g.z0 + oz - grid.z0) / dz / stride), nRows), j1 = clampCell(Math.ceil((g.z1 + oz - grid.z0) / dz / stride) - 1, nRows);
    // Compute normals at retained nodes from neighbouring fine-grid heights. The source
    // windows include a halo, so the same node has the same slope in adjacent tiles.
    const nodes = new Map();
    const points = new Map();
    const point = (i, j) => {
      const key = i + ',' + j;
      if (points.has(key)) return points.get(key);
      const x = grid.x0 + gw * (ci(i) / (columns - 1)) - ox;
      const z = grid.z0 + gd * (cj(j) / (rows - 1)) - oz;
      const result = [Math.fround(x), Math.fround(elevation(x, z)), Math.fround(z)];
      points.set(key, result);
      return result;
    };
    const nodeAt = (i, j) => {
      const key = i + ',' + j;
      if (nodes.has(key)) return nodes.get(key);
      const p = point(i, j);
      const left = point(Math.max(0, i - 1), j);
      const right = point(Math.min(nColumns - 1, i + 1), j);
      const top = point(i, Math.max(0, j - 1));
      const bottom = point(i, Math.min(nRows - 1, j + 1));
      const nx = -(right[1] - left[1]) / Math.max(1e-9, right[0] - left[0]);
      const nz = -(bottom[1] - top[1]) / Math.max(1e-9, bottom[2] - top[2]);
      const length = Math.hypot(nx, 1, nz);
      const result = [...p, Math.fround(nx / length), Math.fround(1 / length), Math.fround(nz / length)];
      nodes.set(key, result);
      return result;
    };
    // Window of the scene raster under the tile, widened and aligned to 64 texels so mip levels 0-6
    // average the same texel blocks as the scene-wide texture.
    const [rasterWidth, rasterHeight] = grid.raster;
    const window = (from, to, size) => {
      const start = Math.max(0, Math.floor(from * size / 64 - 1) * 64);
      return [start, Math.min(size, Math.ceil(to * size / 64 + 1) * 64) - start];
    };
    const [left, cropWidth] = window(ci(i0) / (columns - 1), ci(i1 + 1) / (columns - 1), rasterWidth);
    const [top, cropHeight] = window(cj(j0) / (rows - 1), cj(j1 + 1) / (rows - 1), rasterHeight);
    const vertex = (i, j) => {
      return [...nodeAt(i, j),
        (ci(i) / (columns - 1) * rasterWidth - left) / cropWidth, (cj(j) / (rows - 1) * rasterHeight - top) / cropHeight];
    };
    const clip = (polygon, axis, limit, sign) => {
      const result = [];
      for (let k = 0; k < polygon.length; k++) {
        const p = polygon[k], q = polygon[(k + 1) % polygon.length];
        const dp = sign * (p[axis] - limit), dq = sign * (q[axis] - limit);
        if (dp >= 0) result.push(p);
        if ((dp < 0) !== (dq < 0)) {
          const t = dp / (dp - dq);
          result.push(p.map((value, n) => value + (q[n] - value) * t));
        }
      }
      return result;
    };
    const out3 = [], outNormal = [], outUv = [];
    // A parent draws ground only over the leaf tiles that exist (grid.leaves: 'column,row' keys).
    const leafSize = grid.leafSize ?? 500;
    const covered = (i, j, di = 1, dj = 1) => {
      if (!grid.leaves) return true;
      const c0 = Math.floor((grid.x0 + gw * ci(i) / (columns - 1)) / leafSize), c1 = Math.floor((grid.x0 + gw * ci(i + di) / (columns - 1)) / leafSize);
      const r0 = Math.floor((grid.z0 + gd * cj(j) / (rows - 1)) / leafSize), r1 = Math.floor((grid.z0 + gd * cj(j + dj) / (rows - 1)) / leafSize);
      for (let c = c0; c <= c1; c++) for (let r = r0; r <= r1; r++) if (grid.leaves.has(c + ',' + r)) return true;
      return false;
    };
    // Refine boundary blocks to the leaf lattice and join the coarse interior with a
    // transition fan. Only blocks next to the perimeter need additional triangles.
    const renderStride = grid.renderStride ?? 1;
    const edgeBlock = (i, j) => i <= i0 || j <= j0 ||
      Math.min(i + renderStride, nColumns - 1) > i1 || Math.min(j + renderStride, nRows - 1) > j1;
    const emit = triangle => {
      let polygon = triangle;
      if (!polygon.every(p => p[0] >= g.x0 && p[0] <= g.x1 && p[2] >= g.z0 && p[2] <= g.z1)) {
        polygon = clip(clip(clip(clip(polygon, 0, g.x0, 1), 0, g.x1, -1), 2, g.z0, 1), 2, g.z1, -1);
      }
      const polygons = [];
      if (!grid.leaves || !polygon.length) polygons.push(polygon);
      else {
        const size = grid.leafSize ?? 500;
        const minX = Math.floor((Math.min(...polygon.map(p => p[0])) + ox) / size);
        const maxX = Math.floor((Math.max(...polygon.map(p => p[0])) + ox - 1e-7) / size);
        const minZ = Math.floor((Math.min(...polygon.map(p => p[2])) + oz) / size);
        const maxZ = Math.floor((Math.max(...polygon.map(p => p[2])) + oz - 1e-7) / size);
        for (let c = minX; c <= maxX; c++) for (let r = minZ; r <= maxZ; r++) {
          if (!grid.leaves.has(c + ',' + r)) continue;
          const x = c * size - ox, z = r * size - oz;
          polygons.push(clip(clip(clip(clip(polygon, 0, x, 1), 0, x + size, -1), 2, z, 1), 2, z + size, -1));
        }
      }
      for (const part of polygons) for (let k = 2; k < part.length; k++) for (const p of [part[0], part[k - 1], part[k]]) {
        out3.push(p[0], p[1], p[2]);
        outNormal.push(p[3], p[4], p[5]);
        outUv.push(p[6], p[7]);
      }
    };
    for (let bj = Math.floor(j0 / renderStride) * renderStride; bj <= j1; bj += renderStride) {
      for (let bi = Math.floor(i0 / renderStride) * renderStride; bi <= i1; bi += renderStride) {
        const ei = Math.min(bi + renderStride, nColumns - 1), ej = Math.min(bj + renderStride, nRows - 1);
        if (edgeBlock(bi, bj)) {
          for (let j = Math.max(j0, bj); j < Math.min(ej, j1 + 1); j++) {
            for (let i = Math.max(i0, bi); i < Math.min(ei, i1 + 1); i++) {
              if (!covered(i, j)) continue;
              const a = vertex(i, j), b = vertex(i, j + 1), c = vertex(i + 1, j), d = vertex(i + 1, j + 1);
              emit([a, b, c]);
            emit([c, b, d]);
            }
          }
          continue;
        }
        if (!covered(bi, bj, ei - bi, ej - bj)) continue;
        const left = edgeBlock(bi - renderStride, bj), right = edgeBlock(ei, bj);
        const top = edgeBlock(bi, bj - renderStride), bottom = edgeBlock(bi, ej);
        if (!(left || right || top || bottom)) {
          const a = vertex(bi, bj), b = vertex(bi, ej), c = vertex(ei, bj), d = vertex(ei, ej);
          emit([a, b, c]);
            emit([c, b, d]);
          continue;
        }
        const boundary = [];
        const side = (x0, y0, x1, y1, fine) => {
          const steps = fine ? Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) : 1;
          for (let k = 0; k < steps; k++) boundary.push(vertex(x0 + (x1 - x0) * k / steps, y0 + (y1 - y0) * k / steps));
        };
        side(bi, bj, bi, ej, left);
        side(bi, ej, ei, ej, bottom);
        side(ei, ej, ei, bj, right);
        side(ei, bj, bi, bj, top);
        const center = vertex(Math.floor((bi + ei) / 2), Math.floor((bj + ej) / 2));
        for (let k = 0; k < boundary.length; k++) emit([center, boundary[k], boundary[(k + 1) % boundary.length]]);
        }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(out3, 3));
    geometry.setAttribute('normal', new THREE.Float32BufferAttribute(outNormal, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(outUv, 2));
    landCover = {bbox: grid.bbox, size: grid.raster, crop: [left, top, cropWidth, cropHeight]};
    out.mesh(refineTerrain(geometry, localHeightDetail, project, elevation), use('tile:landcover'), {receiveShadow: true, user: {lightingReceiver: 'ground'}});
  }
  function polygons(geometry) {
    if (geometry?.type === 'Polygon') return [geometry.coordinates];
    if (geometry?.type === 'MultiPolygon') return geometry.coordinates;
    return [];
  }
  function lines(geometry) {
    if (geometry?.type === 'LineString') return [geometry.coordinates];
    if (geometry?.type === 'MultiLineString') return geometry.coordinates;
    return [];
  }
  const landStyles = {
    fuel_station: {color: "#777d7c", width: 1, offset: 0.12},
    memorial: { color: '#555b55', width: 1, offset: 0.05 },
    court: { color: '#658150', width: 1, offset: 0.18 },
    stadium: { color: '#596c58', width: 1, offset: 0.4 },
    plaza: { color: surface.plaza, width: 1, offset: 0.46 },
    water: { color: surface.water, width: 3.2, offset: 1.15 },
    road: { color: surface.asphalt, width: 4.5, offset: 0.62 },
    rail: { color: surface.rail, width: 3.2, offset: 0.25 },
    railHead: { color: surface.railHead, width: 0.115, offset: 0.34 },
    path: { color: surface.paving, width: 1.5, offset: 0.95 },
    // A deck's road top is drawn as high above its deck profile as a street above the ground (road offset), so
    // the deck meets its approaches and vehicles placed on the profile sit on it as on any street
    // (docs/FIELDWORK.md). It was 2.8 m: every generic, standalone and named deck stood 2.2 m above its
    // approaches, and vehicles on the ground under it.
    bridge: { color: surface.bridge, width: 6, offset: 0.62 },
    tunnel: { color: '#141719', width: 1, offset: 0 },
  };
  // Created eagerly before the ground, as geometryFor always did (see tile-build.js geographyMaterial).
  for (const [kind, {color}] of Object.entries(landStyles)) out.param('geo:' + kind, {color});
  for (const kind of Object.keys(landStyles)) use('geo:' + kind);
  function surfaceMesh(geometry, kind, material = 'geo:' + kind, picking = {}) {
    geometry.computeVertexNormals();
    const user = {};
    if (kind === 'water') user.waterColor = true;
    if (['path','road','plaza'].includes(kind)) user.lightingReceiver = 'ground';
    out.mesh(geometry, material, {receiveShadow: kind !== 'water', castShadow: kind === 'bridge', user, ...picking});
  }
  function addCourt(feature) {
    for (const rings of polygons(feature.geometry)) {
      const shape = footprintShape(rings, project);
      if (!shape) continue;
      const points = shape.getPoints();
      let axis = new THREE.Vector2(1, 0);
      for (let i = 1; i < points.length; i++) {
        const edge = points[i].clone().sub(points[i-1]);
        if (edge.lengthSq() > axis.lengthSq()) axis = edge;
      }
      axis.normalize();
      const across = new THREE.Vector2(-axis.y, axis.x);
      const local = p => new THREE.Vector2(p.dot(axis),p.dot(across));
      const bounds = new THREE.Box2().setFromPoints(points.map(local));
      const flat = new THREE.ShapeGeometry(shape);
      const {position} = flat.attributes;
      const vertices = [], uv = [];
      for (let i = 0; i < flat.index.count; i += 3) {
        const triangle = [0,1,2].map(j => new THREE.Vector2().fromBufferAttribute(position,flat.index.getX(i+j)));
        subdivideTriangle(...triangle, 5, (...corners) => {
          for (const p of corners) {
            vertices.push(p.x,elevation(p.x,-p.y)+0.4,-p.y);
            const t = bounds.getParameter(local(p),new THREE.Vector2());
            uv.push(t.x,t.y);
          }
        });
      }
      flat.dispose();
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
      geometry.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2));
      geometry.computeVertexNormals();
      out.mesh(geometry, use('court:' + feature.properties.sport), {receiveShadow: true, feature: ref(feature)});
    }
  }
  // Drape roads and water over the ground grid. Bridge decks use a modeled centerline slope.
  function bridgeElevation(points, lift = 0, banks) {
    const [x0, z0] = points[0];
    const [x1, z1] = points.at(-1);
    const y0 = elevation(...(banks?.[0] ?? points[0]));
    const y1 = elevation(...(banks?.[1] ?? points.at(-1)));
    const dx = x1 - x0;
    const dz = z1 - z0;
    const squaredLength = dx * dx + dz * dz;
    if (!squaredLength) return elevation;
    return (x, z) => {
      const fraction = THREE.MathUtils.clamp(((x - x0) * dx + (z - z0) * dz) / squaredLength, 0, 1);
      const grade = THREE.MathUtils.lerp(y0, y1, fraction);
      return (banks ? grade : Math.max(elevation(x, z), grade)) + lift;
    };
  }
  // Each cross section uses the height of its nearest point along the mapped plan alignment.
  // Source adapters can estimate a rise above terrain when only the grade order is mapped. A deck never sags below
  // the straight grade between its two ends (a rise over a cutting is measured from the cutting floor).
  function profiledDeck(profile) {
    const points = profile.map(([lon, lat, rise]) => {
      const [x, z] = project([lon, lat]);
      return [x, z, elevation(x, z) + rise];
    });
    const [sx, sz, sy] = points[0], [ex, ez, ey] = points.at(-1);
    const grade = (x, z) => {
      const dx = ex - sx, dz = ez - sz, l2 = dx * dx + dz * dz;
      const t = l2 ? THREE.MathUtils.clamp(((x - sx) * dx + (z - sz) * dz) / l2, 0, 1) : 0;
      return THREE.MathUtils.lerp(sy, ey, t);
    };
    return (x, z) => Math.max(along(x, z), grade(x, z));
    function along(x, z) {
      let best = Infinity, height = points[0][2];
      for (let i = 1; i < points.length; i++) {
        const [ax, az, ay] = points[i - 1], [bx, bz, by] = points[i];
        const dx = bx - ax, dz = bz - az, length2 = dx * dx + dz * dz;
        if (!length2) continue;
        const t = THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / length2, 0, 1);
        const distance2 = (ax + t * dx - x) ** 2 + (az + t * dz - z) ** 2;
        if (distance2 < best) {
          best = distance2;
          height = THREE.MathUtils.lerp(ay, by, t);
        }
      }
      return height;
    }
  }
  const roadDecks = new Map();
  const monumentDecks = new Map();
  // Deck profiles read owned and context features alike (joins and sculptures may cross a tile border).
  const namedDecks = new Map();
  const outlineDecks = new Map();
  function pointInRing(x, z, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, zi] = ring[i], [xj, zj] = ring[j];
      if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) inside = !inside;
    }
    return inside;
  }
  function nearestLine(candidates, x, z) {
    let best = null, distance = Infinity;
    for (const candidate of candidates) {
      const p = candidate.points;
      for (let i = 1; i < p.length; i++) {
        const [ax, az] = p[i - 1], [bx, bz] = p[i], dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
        const t = l2 ? THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / l2, 0, 1) : 0;
        const d = (ax + t * dx - x) ** 2 + (az + t * dz - z) ** 2;
        if (d < distance) { distance = d; best = candidate; }
      }
    }
    return best;
  }
  // Clearance (docs/FIELDWORK.md): a deck profile over a drawn road, railway or path is raised where its
  // underside (0.72 m below the profile) would leave less than the clearance that way needs: 4.6 m over a road
  // (5.7 m under a trolleybus wire), 5.0 m over a railway, 2.6 m over a path. The raise peaks at the crossing and
  // falls to 0 at both deck ends, so the deck still meets its approaches; it is capped at a 10 % grade. Where the
  // terrain carries the crossed way at the deck's own level a capped raise cannot clear it; check-structures.mjs
  // reports what remains.
  const crossers = geography.filter(f => f.geometry?.type === 'LineString' && ['road', 'rail', 'path'].includes(f.properties.kind) &&
    !f.properties.tunnel && !f.properties.deck_outline_id && !f.properties.standalone_deck && !f.properties.roof_access &&
    !f.properties.indoor && f.properties.location !== 'underground').map(f => {
    const points = f.geometry.coordinates.map(project);
    return {f, points, x0: Math.min(...points.map(q => q[0])), x1: Math.max(...points.map(q => q[0])),
      z0: Math.min(...points.map(q => q[1])), z1: Math.max(...points.map(q => q[1]))};
  });
  function withClearance(points, profile) {
    if (points.length < 2) return profile;
    const lengths = [0];
    for (let i = 1; i < points.length; i++) lengths.push(lengths[i - 1] + Math.hypot(points[i][0] - points[i - 1][0], points[i][1] - points[i - 1][1]));
    const total = lengths.at(-1);
    if (!total) return profile;
    const x0 = Math.min(...points.map(q => q[0])), x1 = Math.max(...points.map(q => q[0]));
    const z0 = Math.min(...points.map(q => q[1])), z1 = Math.max(...points.map(q => q[1]));
    const raises = [];
    for (const c of crossers) {
      if (c.x0 > x1 || c.x1 < x0 || c.z0 > z1 || c.z1 < z0) continue;
      const props = c.f.properties;
      const need = props.kind === 'rail' ? 5.0 : props.kind === 'path' ? 2.6 : props.trolleyWire ? 5.7 : 4.6;
      const top = props.kind === 'rail' ? landStyles.rail.offset : landStyles.road.offset;
      for (let i = 1; i < points.length; i++) for (let j = 1; j < c.points.length; j++) {
        const [ax, az] = points[i - 1], [bx, bz] = points[i], [cx, cz] = c.points[j - 1], [dx, dz] = c.points[j];
        const rx = bx - ax, rz = bz - az, qx = dx - cx, qz = dz - cz, den = rx * qz - rz * qx;
        if (Math.abs(den) < 1e-9) continue;
        const t = ((cx - ax) * qz - (cz - az) * qx) / den, u = ((cx - ax) * rz - (cz - az) * rx) / den;
        if (t < 0 || t > 1 || u < 0 || u > 1) continue;
        const x = ax + t * rx, z = az + t * rz, along = lengths[i - 1] + t * (lengths[i] - lengths[i - 1]);
        const edge = Math.min(along, total - along);
        if (edge < 1) continue;  // a way meeting the deck at its end is an approach, not a crossing
        // The crossed street is drawn as strips between terrain samples along it and across it (street-space.js), so
        // in a dip its surface can lie above the terrain at the crossing: take the highest terrain within 8 m along it
        // and across its width.
        const ql = Math.hypot(qx, qz) || 1, half = (Number.isFinite(props.width) ? props.width : 6) / 2;
        const ux = qx / ql, uz = qz / ql;
        let ground = -Infinity;
        for (const along of [-8, -4, 0, 4, 8]) for (const across of [-half, 0, half])
          ground = Math.max(ground, elevation(x + ux * along - uz * across, z + uz * along + ux * across));
        const raise = Math.min(ground + top + need + 0.72 - profile(x, z), 0.10 * edge);
        if (raise > 0) raises.push({along, raise});
      }
    }
    if (!raises.length) return profile;
    const alongAt = (x, z) => {
      let best = Infinity, at = 0;
      for (let i = 1; i < points.length; i++) {
        const [ax, az] = points[i - 1], [bx, bz] = points[i], dx = bx - ax, dz = bz - az, l2 = dx * dx + dz * dz;
        const t = l2 ? THREE.MathUtils.clamp(((x - ax) * dx + (z - az) * dz) / l2, 0, 1) : 0;
        const d = (ax + t * dx - x) ** 2 + (az + t * dz - z) ** 2;
        if (d < best) { best = d; at = lengths[i - 1] + t * (lengths[i] - lengths[i - 1]); }
      }
      return at;
    };
    return (x, z) => {
      const s = alongAt(x, z);
      let bump = 0;
      for (const {along, raise} of raises) bump = Math.max(bump, raise * THREE.MathUtils.clamp(Math.min(s / along, (total - s) / (total - along)), 0, 1));
      return profile(x, z) + bump;
    };
  }
  {
    const features = geography;
    const bridgeOutlines = new Set(features.filter(feature => feature.properties.structure === 'deck-outline').map(feature => feature.properties.name).filter(Boolean));
    for (const feature of features) {
      const { kind, name, structure } = feature.properties;
      if (feature.properties.deck_axis) {
        roadDecks.set(feature.id, bridgeElevation(feature.properties.deck_axis.map(project), feature.properties.deck_lift_m, feature.properties.bank_samples?.map(project)));
        continue;
      }
      const firstLine = lines(feature.geometry)[0];
      if (feature.properties.standalone_deck && firstLine?.length >= 2) {
        const profile = feature.properties.deck_profile;
        const points = firstLine.map(project);
        roadDecks.set(feature.id, withClearance(points, profile ? profiledDeck(profile) : bridgeElevation(points)));
        continue;
      }
      if (kind === 'bridge' && structure === 'centerline' && bridgeOutlines.has(name) && firstLine?.length >= 2) {
        const points = firstLine.map(project);
        namedDecks.set(name, withClearance(points, bridgeElevation(points)));
      }
    }
    // Every other drawn bridge centerline is a deck profile too, under the id its vehicles carry (road-flow.js
    // deck_outline_id ?? id, the lane network's bound `deck`): the ribbon is drawn on it and vehicles drive on it.
    // A centerline that ends on a modelled deck (a ramp joining it) starts at that deck's height there.
    const modelled = features.filter(f => f.properties.deck_axis && f.geometry.type === 'Polygon' && roadDecks.has(f.id))
      .map(f => ({ring: f.geometry.coordinates[0].map(project), height: roadDecks.get(f.id)}));
    const endOn = ([x, z]) => modelled.find(m => pointInRing(x, z, m.ring))?.height(x, z);
    const centerlines = [];
    for (const feature of features) {
      const { kind, name, structure, tunnel } = feature.properties;
      const line = lines(feature.geometry)[0];
      if (kind !== 'bridge' || structure !== 'centerline' || tunnel || feature.properties.deck_outline_id ||
          feature.properties.standalone_deck || feature.properties.roof_access || !(line?.length >= 2) ||
          roadDecks.has(feature.id)) continue;
      const points = line.map(project);
      let profile = namedDecks.get(name) ?? bridgeElevation(points);
      const [start, end] = [endOn(points[0]), endOn(points.at(-1))];
      if (!namedDecks.has(name) && (start != null || end != null)) {
        const [x0, z0] = points[0], [x1, z1] = points.at(-1), dx = x1 - x0, dz = z1 - z0, l2 = dx * dx + dz * dz || 1;
        const y0 = start ?? elevation(x0, z0), y1 = end ?? elevation(x1, z1);
        profile = (x, z) => Math.max(elevation(x, z), THREE.MathUtils.lerp(y0, y1, THREE.MathUtils.clamp(((x - x0) * dx + (z - z0) * dz) / l2, 0, 1)));
      }
      if (!namedDecks.has(name)) profile = withClearance(points, profile);
      roadDecks.set(feature.id, profile);
      centerlines.push({points, profile});
    }
    // An outline without a modelled axis and without a centerline of its name takes the profile of the nearest
    // bridge centerline inside it; before, it was draped over the terrain (down into the valley it spans).
    for (const feature of features) {
      if (feature.properties.structure !== 'deck-outline' || feature.properties.deck_axis) continue;
      let profile = namedDecks.get(feature.properties.name);
      if (!profile && feature.geometry.type === 'Polygon') {
        const ring = feature.geometry.coordinates[0].map(project);
        const inside = centerlines.filter(c => c.points.some(([x, z]) => pointInRing(x, z, ring)) ||
          pointInRing(...c.points[Math.floor(c.points.length / 2)], ring) ||
          pointInRing((c.points[0][0] + c.points.at(-1)[0]) / 2, (c.points[0][1] + c.points.at(-1)[1]) / 2, ring));
        if (inside.length) profile = (x, z) => nearestLine(inside, x, z).profile(x, z);
      }
      if (profile) {
        if (!namedDecks.has(feature.properties.name)) outlineDecks.set(feature.id, profile);
        monumentDecks.set(feature.id, (x, z) => profile(x, z) + landStyles.bridge.offset);
      }
    }
  }
  // The main thread needs only the deck profiles (camera presets on decks); see tile-build.js.
  if (decksOnly) return {frame, elevation, hasTerrain, roadDecks, monumentDecks};
  // Decks without their own model are drawn as streets (docs/FIELDWORK.md): every bridge centerline with a
  // deck profile gets a deck street like a standalone deck, unless it or the outline it lies in has an architecture
  // recipe; an outline without an axis that holds such streets becomes their slab (outlineStreets).
  const streetDecks = new Map(), outlineStreets = new Map();
  {
    const outlineRings = geography.filter(f => f.properties.structure === 'deck-outline' && f.geometry.type === 'Polygon' && !f.properties.deck_axis)
      .map(f => ({f, ring: f.geometry.coordinates[0].map(project)}));
    for (const f of geography) {
      const p0 = f.properties;
      if (p0.kind !== 'bridge' || p0.structure !== 'centerline' || p0.tunnel || p0.deck_outline_id || p0.standalone_deck ||
          p0.roof_access || f.geometry.type !== 'LineString' || architecture.has(f.id) || !roadDecks.has(f.id)) continue;
      const points = f.geometry.coordinates.map(project);
      const middle = [(points[0][0] + points.at(-1)[0]) / 2, (points[0][1] + points.at(-1)[1]) / 2];
      const outline = outlineRings.find(o => pointInRing(...middle, o.ring) || points.some(q => pointInRing(...q, o.ring))) ??
        outlineRings.find(o => o.f.properties.name && o.f.properties.name === p0.name && namedDecks.has(p0.name));
      if (outline && architecture.has(outline.f.id)) continue;
      streetDecks.set(f.id, {feature: f, inOutline: Boolean(outline)});
      if (outline) outlineStreets.set(outline.f.id, [...(outlineStreets.get(outline.f.id) ?? []), points]);
    }
  }
  const roofAccessByBuilding = new Map();
  // Tunnel ends and what each one was decided to enter (addTunnelPortals); returned for check-structures.mjs.
  const portals = [];
  function addRoofRamp(feature, output) {
    const points = feature.geometry.coordinates.map(c => new THREE.Vector2(...project(c)));
    const access = feature.properties.roof_access;
    if (access.descending) points.reverse();
    const top = elevation(...project(access.origin)) + access.height_m + 0.05;
    const start = access.level ? top : elevation(points[0].x, points[0].y) + landStyles.road.offset;
    const lengths = [0];
    for (let i = 1; i < points.length; i++) {
      lengths.push(lengths[i - 1] + points[i].distanceTo(points[i - 1]));
    }
    let previous;
    for (let i = 0; i < points.length; i++) {
      const before = points[Math.max(i - 1, 0)];
      const after = points[Math.min(i + 1, points.length - 1)];
      const direction = after.clone().sub(before).normalize();
      const y = THREE.MathUtils.lerp(start, top, lengths[i] / lengths.at(-1));
      const edge = [-1, 1].map(side => {
        const half = side * (feature.properties.width ?? 3.5) / 2;
        return [points[i].x + half * direction.y, y, points[i].y - half * direction.x];
      });
      if (previous) {
        output.push(...previous[0], ...previous[1], ...edge[0], ...previous[1], ...edge[1], ...edge[0]);
        for (const side of [0, 1]) {
          const a = previous[side], b = edge[side];
          const lowA = [a[0], a[1] - 0.35, a[2]], lowB = [b[0], b[1] - 0.35, b[2]];
          output.push(...a, ...b, ...lowA, ...b, ...lowA, ...lowB);
        }
      }
      previous = edge;
    }
  }
  // The slab edge, underside and a plain parapet of a deck without its own model (docs/FIELDWORK.md): its road
  // top is the deck street, drawn 0.62 m above the profile; the parapet stands 1 m above that, outside the
  // carriageway and any sidewalk drawn on it.
  function addDeckShell(feature, positions) {
    // Points every 4 m or closer, so the shell follows a profile that is not straight between mapped nodes (a
    // clearance raise, a profiled rise).
    const points = [];
    const mapped = feature.geometry.coordinates.map(c => new THREE.Vector2(...project(c)));
    const deckHeight = roadDecks.get(feature.id);
    for (let i = 0; i < mapped.length; i++) {
      if (i) {
        const a = mapped[i - 1], b = mapped[i], steps = Math.ceil(a.distanceTo(b) / 4);
        const ya = deckHeight(a.x, a.y), yb = deckHeight(b.x, b.y);
        let bent = false;
        for (let k = 1; k < steps && !bent; k++) {
          const p = a.clone().lerp(b, k / steps);
          bent = Math.abs(deckHeight(p.x, p.y) - (ya + (yb - ya) * k / steps)) > 0.05;
        }
        if (bent) for (let k = 1; k < steps; k++) points.push(a.clone().lerp(b, k / steps));
      }
      points.push(mapped[i]);
    }
    const p0 = feature.properties, sidewalks = p0.sidewalk && Object.values(p0.sidewalk).some(v => v === 'yes' || v === 'both');
    const halfWidth = (Number.isFinite(p0.width) && p0.width > 0 ? p0.width : landStyles.bridge.width) / 2 + (sidewalks ? 2 : 0) + 0.15;
    const heightAt = roadDecks.get(feature.id);
    const parapet = landStyles.road.offset + 1.0;
    const quad = (a, b, c, d) => positions.push(...a, ...b, ...c, ...b, ...d, ...c);
    let previous;
    for (let i = 0; i < points.length; i++) {
      const along = points[Math.min(i + 1, points.length - 1)].clone().sub(points[Math.max(0, i - 1)]).normalize();
      const p = points[i];
      const y = heightAt(p.x, p.y);
      const at = (offset, h) => [p.x + offset * along.y, y + h, p.y - offset * along.x];
      const edges = [-1, 1].map(side => ({
        bottom: at(side * (halfWidth + .26), -.72),
        outside: at(side * (halfWidth + .26), parapet),
        inside: at(side * halfWidth, parapet),
        foot: at(side * halfWidth, 0),
      }));
      if (previous) {
        quad(previous[0].bottom, previous[1].bottom, edges[0].bottom, edges[1].bottom);
        for (const [j, edge] of edges.entries()) {
          const last = previous[j];
          quad(last.bottom, last.outside, edge.bottom, edge.outside);
          quad(last.outside, last.inside, edge.outside, edge.inside);
          quad(last.inside, last.foot, edge.inside, edge.foot);
        }
      }
      previous = edges;
    }
  }
  const paved = feature => feature.properties.kind === 'bridge' && outlineStreets.has(feature.id);
  function addGeography(features) {
    const positionsByKind = Object.fromEntries(Object.keys(landStyles).map(kind => [kind, []]));
    const spans = Object.fromEntries(Object.keys(positionsByKind).map(kind => [kind,{ends:[],refs:[]}]));
    function finishFeature(feature) {
      if (!feature) return;
      for (const [kind, vertices] of Object.entries(positionsByKind)) {
        const span = spans[kind], end = vertices.length / 9;
        if (end > (span.ends.at(-1) ?? 0)) { span.ends.push(end); span.refs.push(ref(feature)); }
      }
    }
    let previousFeature;
    for (const feature of features) {
      finishFeature(previousFeature);
      previousFeature = feature;
      if (feature.context || feature.properties.hydroSurface) continue;
      const { kind, name, structure, tunnel } = feature.properties;
      if (feature.properties.roof_access) {
        const target = feature.properties.roof_access.target;
        if (architecture.has(target)) {
          if (!roofAccessByBuilding.has(target)) roofAccessByBuilding.set(target, []);
          addRoofRamp(feature, roofAccessByBuilding.get(target));
        } else {
          addRoofRamp(feature, positionsByKind.road);
        }
        continue;
      }
      if (feature.properties.indoor || feature.properties.location === 'underground' || tunnel) continue;
      const modeledStair = roadDecks.has(feature.properties.deck_stair?.target);
      if (['path', 'road'].includes(kind) && lines(feature.geometry).length && !modeledStair) continue;
      if (kind === 'court' && !architecture.has(feature.id)) {
        addCourt(feature);
        continue;
      }
      if (feature.properties.deck_profile || feature.properties.standalone_deck) addDeckShell(feature, positionsByKind.bridge);
      // A bridge centerline with a deck street (streetDecks) is drawn as that street; outside an outline it also gets
      // a shell (inside one, the outline is its slab and carries the parapets).
      if (streetDecks.has(feature.id)) {
        if (!streetDecks.get(feature.id).inOutline) addDeckShell(feature, positionsByKind.bridge);
        continue;
      }
      if (tunnel || feature.properties.standalone_deck || roadDecks.has(feature.properties.deck_outline_id) ||
          (kind === 'bridge' && structure === 'centerline' && namedDecks.has(name))) continue;
      if (!Object.hasOwn(landStyles, kind)) continue;
      const { offset, width: defaultWidth } = landStyles[kind];
      if (architecture.has(feature.id)) {
        const roadDeck = roadDecks.get(feature.id);
        const deck = roadDeck ?? namedDecks.get(name) ?? elevation;
        const deckOffset = roadDeck ? landStyles.road.offset : offset;
        const spec = architecture.get(feature.id);
        const anchor = spec.ground_anchor;
        const sculptureDeck = monumentDecks.get(spec.monument_deck);
        const base = sculptureDeck ? sculptureDeck(...project(spec.origin)) : anchor ? elevation(...project(anchor.location)) + anchor.offset_m
          : feature.geometry.type === 'Point' ? elevation(...project(spec.origin)) + offset : null;
        const landmark = landmarkGeometry(spec, project, (x, z) => base ?? (deck(x, z) + deckOffset), uvOrigin, {dropBelow, ...landmarkTiers});
        landmarkMesh(landmark.geometry, landmarkKeys(landmark.finishes), {
          tiers: landmark.tiers, castShadow: true, receiveShadow: true, feature: ref(feature), architecture: out.spec(spec),
          user: kind === "bridge" ? {lightingReceiver: feature.id} : {}, list: 'detailed',
          bankSamples: Boolean(feature.properties.bank_samples),
        });
        if (kind === 'bridge' && !feature.properties.bank_samples) {
          for (const rings of polygons(feature.geometry)) {
            const shape = footprintShape(rings, project);
            if (!shape) continue;
            const flat = new THREE.ShapeGeometry(shape);
            const vertices = [];
            const pos = flat.attributes.position;
            for (let i=0; i<flat.index.count; i+=3) {
              const tri = [0,1,2].map(j => new THREE.Vector2().fromBufferAttribute(pos,flat.index.getX(i+j)));
              subdivideTriangle(...tri,4,(...corners) => {
                for (const p of corners) vertices.push(p.x,deck(p.x,-p.y)+deckOffset-(roadDeck ? .12 : 0),-p.y);
              });
            }
            flat.dispose();
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute('position',new THREE.Float32BufferAttribute(vertices,3));
            geometry.computeVertexNormals();
            out.mesh(geometry, 'geo:bridge', {user: {lightingReceiver: feature.id}, visible: false, list: 'blind'});
          }
        }
        continue;
      }
      const stair = feature.properties.deck_stair;
      const stairDeck = stair && roadDecks.get(stair.target);
      // A bridge ribbon is as wide as its carriageway estimate (lanes and sides), so the lanes driven on it are on it.
      const mappedWidth = feature.properties.width_m ?? (stairDeck ? feature.properties.width ?? 2
        : kind === 'bridge' ? feature.properties.width ?? null : null);
      const roadWidth = Number.isFinite(mappedWidth) && mappedWidth > 0 ? mappedWidth : defaultWidth;
      const deckFinish = feature.properties.deck_axis && feature.properties.deck_lift_m && feature.properties.surface;
      const output = kind === 'plaza' || deckFinish ? [] : positionsByKind[kind];
      for (const rings of polygons(feature.geometry)) {
        const shape = footprintShape(rings, project);
        if (!shape) continue;
        const flat = new THREE.ShapeGeometry(shape);
        const positions = flat.getAttribute('position');
        const indices = flat.getIndex();
        for (let index = 0; index < indices.count; index += 3) {
          const point = [];
          for (let vertex = index; vertex < index + 3; vertex++) {
            const id = indices.getX(vertex);
            point.push(new THREE.Vector2(positions.getX(id), -positions.getY(id)));
          }
          const roadDeck = roadDecks.get(feature.id);
          const surfaceY = roadDeck ?? (kind === 'bridge' ? namedDecks.get(name) ?? outlineDecks.get(feature.id) ?? elevation : elevation);
          // A configured road-deck outline carries its roadway, walkways and exposed median on one level.
          const isApron = structure === 'station-surface';
          const surfaceOffset = roadDeck || paved(feature) ? landStyles.road.offset - .12 : isApron ? 0.14 : offset;
          const maxEdge = isApron ? 4 : kind === 'plaza' ? 7 : kind === 'water' ? 12 : 28;
          subdivideTriangle(...point, maxEdge, (a, b, c) => {
            for (const { x, y: z } of [a, b, c]) output.push(x, surfaceY(x, z) + surfaceOffset, z);
          });
        }
        flat.dispose();
        if (paved(feature)) {
          // Parapets on the outline's long sides (edges running with the deck streets it holds), slab edge below.
          const streets = outlineStreets.get(feature.id), ring = rings[0].map(project);
          const top = namedDecks.get(name) ?? outlineDecks.get(feature.id) ?? elevation;
          for (let i = 1; i < ring.length; i++) {
            const [a, b] = [ring[i - 1], ring[i]], length = Math.hypot(b[0] - a[0], b[1] - a[1]);
            if (length < 1) continue;
            const mx = (a[0] + b[0]) / 2, mz = (a[1] + b[1]) / 2;
            const near = nearestLine(streets.map(points => ({points})), mx, mz).points;
            let best = Infinity, dot = 0;
            for (let j = 1; j < near.length; j++) {
              const [px, pz] = near[j - 1], [qx, qz] = near[j], l = Math.hypot(qx - px, qz - pz);
              const d = Math.hypot((px + qx) / 2 - mx, (pz + qz) / 2 - mz);
              if (l && d < best) { best = d; dot = ((b[0] - a[0]) * (qx - px) + (b[1] - a[1]) * (qz - pz)) / (length * l); }
            }
            if (Math.abs(dot) < 0.7) continue;  // an end across the roadway: open to the approach
            const steps = Math.max(1, Math.ceil(length / 12));
            for (let k = 0; k < steps; k++) {
              const at = (t, h) => { const x = a[0] + (b[0] - a[0]) * t, z = a[1] + (b[1] - a[1]) * t; return [x, top(x, z) + h, z]; };
              const t0 = k / steps, t1 = (k + 1) / steps;
              output.push(...at(t0, -0.72), ...at(t1, -0.72), ...at(t0, landStyles.road.offset + 1.0),
                ...at(t1, -0.72), ...at(t1, landStyles.road.offset + 1.0), ...at(t0, landStyles.road.offset + 1.0));
            }
          }
        }
        if (deckFinish) {
          const deck = roadDecks.get(feature.id);
          const ring = rings[0].map(project);
          for (let i = 1; i < ring.length; i++) {
            const [a,b] = [ring[i-1],ring[i]];
            const point = (p,depth) => [p[0],deck(...p) + landStyles.road.offset - .12 - depth,p[1]];
            positionsByKind.bridge.push(...point(a,0),...point(b,0),...point(a,1.05),
                                        ...point(a,1.05),...point(b,0),...point(b,1.05));
          }
        }
      }
      if (deckFinish && output.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position',new THREE.Float32BufferAttribute(output,3));
        surfaceMesh(geometry,'bridge',deckFinish === 'grass' ? 'geo:court' : 'geo:road',{feature:ref(feature)});
        continue;
      }
      if (kind === 'plaza' && output.length) {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute('position', new THREE.Float32BufferAttribute(output, 3));
        // A parent of level 2 and up shows plazas in their paving colour: slab joints and inlay bands (at most
        // 1 m wide) are below a pixel there.
        if (dropBelow >= 1) {
          surfaceMesh(geometry, kind);
          continue;
        }
        const key = use('tile:plaza:' + plazas.length);
        plazas.push(plazaLayout(geometry, feature.properties.pavingFinish, project));
        surfaceMesh(geometry, kind, key, {feature:ref(feature)});
        continue;
      }
      for (const line of lines(feature.geometry)) {
        const projected = line.map(project);
        if (projected.length < 2) continue;
        if (stairDeck) {
          if (!stair.top_at_start) projected.reverse();
          const landingEnd = stair.landing_end ?? 0;
          const top = stairDeck(...projected[0]) + landStyles.road.offset + 0.16;
          // Cross the pavement at deck level, then turn onto the flight outside the parapet.
          for (let i = 0; i < landingEnd; i++) {
            const a = new THREE.Vector2(...projected[i]), b = new THREE.Vector2(...projected[i+1]);
            const d = b.clone().sub(a).normalize(), n = new THREE.Vector2(-d.y, d.x).multiplyScalar(roadWidth/2);
            const corner = (p, side) => [p.x + n.x*side, top + 0.01, p.y + n.y*side];
            output.push(...corner(a,-1), ...corner(a,1), ...corner(b,-1), ...corner(a,1), ...corner(b,1), ...corner(b,-1));
          }
          const route = new THREE.CurvePath();
          const points = projected.slice(landingEnd).map(([x, z]) => new THREE.Vector2(x,z));
          for (let i=1; i<points.length; i++) route.add(new THREE.LineCurve(points[i-1],points[i]));
          const foot = elevation(...projected.at(-1)) + landStyles.road.offset + 0.09;
          const stepHeight = (top-foot)/stair.steps;
          const tread = (p, side, y, nx, nz) => [p.x + side*nx, y, p.y + side*nz];
          for (let i=0; i<stair.steps; i++) {
            const a = route.getPoint(i/stair.steps), b = route.getPoint((i+1)/stair.steps);
            const direction = b.clone().sub(a).normalize().multiplyScalar(roadWidth/2);
            const nx = direction.y, nz = -direction.x, h = top-i*stepHeight;
            const left = tread(a,-1,h,nx,nz), right = tread(a,1,h,nx,nz);
            const endLeft = tread(b,-1,h,nx,nz), endRight = tread(b,1,h,nx,nz);
            const lowerLeft = tread(b,-1,h-stepHeight,nx,nz), lowerRight = tread(b,1,h-stepHeight,nx,nz);
            output.push(...left,...right,...endLeft,...right,...endRight,...endLeft,
                        ...endLeft,...endRight,...lowerLeft,...endRight,...lowerRight,...lowerLeft);
            for (const side of [-1, 1]) {
              const ta = tread(a,side,h,nx,nz), tb = tread(b,side,h,nx,nz);
              const ba = tread(a,side,h-0.28,nx,nz), bb = tread(b,side,h-stepHeight-0.28,nx,nz);
              output.push(...ta,...ba,...tb,...tb,...ba,...bb);
              const rail = (p,y) => tread(p,side,y,nx,nz);
              const ra = rail(a,h+1.02), rb = rail(b,h-stepHeight+1.02);
              const la = rail(a,h+0.95), lb = rail(b,h-stepHeight+0.95);
              output.push(...ra,...la,...rb,...rb,...la,...lb);
              if (i % 5 === 0 || i === stair.steps-1) {
                const end = a.clone().lerp(b, 0.20);
                output.push(...ta,...ra,...rail(end,h),...ra,...rail(end,h+1.02),...rail(end,h));
              }
            }
          }
          continue;
        }
        const surfaceY = kind === 'bridge' ? roadDecks.get(feature.id) ?? bridgeElevation(projected) : elevation;
        const lengths = [0];
        for (let index = 1; index < projected.length; index++) {
          const previous = projected[index - 1];
          const next = projected[index];
          lengths.push(lengths[index - 1] + Math.hypot(next[0] - previous[0], next[1] - previous[1]));
        }
        for (let index = 1; index < projected.length; index++) {
          const [x0, z0] = projected[index - 1];
          const [x1, z1] = projected[index];
          const length = lengths[index] - lengths[index - 1];
          if (!length) continue;
          const dx = (z1 - z0) / length * roadWidth / 2;
          const dz = (x0 - x1) / length * roadWidth / 2;
          const segments = Math.ceil(length / 12);
          const edge = (fraction, side) => {
            const x = THREE.MathUtils.lerp(x0, x1, fraction) + dx * side;
            const z = THREE.MathUtils.lerp(z0, z1, fraction) + dz * side;
            return [x, surfaceY(x, z) + offset, z];
          };
          for (let part = 0; part < segments; part++) {
            const start = part / segments;
            const end = (part + 1) / segments;
            const a = edge(start, -1), b = edge(start, 1), c = edge(end, -1), d = edge(end, 1);
            output.push(...a, ...b, ...c, ...b, ...d, ...c);
            if (kind === 'rail' && feature.properties.gauge_mm > 0 && landStyles.railHead.width >= dropBelow) {
              const railWidth = landStyles.railHead.width;
              const gauge = feature.properties.gauge_mm / 1000;
              for (const sign of [-1, 1]) {
                const inside = (sign * gauge - railWidth) / roadWidth;
                const outside = (sign * gauge + railWidth) / roadWidth;
                const raised = (position, side) => {
                  const point = edge(position, side);
                  point[1] += landStyles.railHead.offset - offset;
                  return point;
                };
                const a = raised(start, inside), b = raised(start, outside);
                const c = raised(end, inside), d = raised(end, outside);
                positionsByKind.railHead.push(...a, ...b, ...c, ...b, ...d, ...c);
              }
            }
          }
        }
      }
    }
    finishFeature(previousFeature);
    addTunnelPortals(features, positionsByKind, finishFeature);
    for (const [kind, output] of Object.entries(positionsByKind)) {
      if (!output.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(output, 3));
      surfaceMesh(geometry, kind, undefined, {span:spans[kind]});
    }
  }
  // Tunnel portals (docs/FIELDWORK.md): a tunnel way is not drawn and no vehicle is drawn inside it, so where
  // a road or railway tunnel meets an open way of the scene the open way ends in a dark mouth framed by a concrete
  // headwall, set 0.4 m out from the mapped portal node (in front of a facade the tunnel passes under). Footway
  // underpasses and ends that meet nothing open (underground garages) get none.
  function addTunnelPortals(features, positionsByKind, finishFeature) {
    const key = ([x, z]) => Math.round(x * 2) + ',' + Math.round(z * 2);
    const open = new Set(), tunnels = [];
    for (const feature of [...features, ...(tile.context ?? [])]) {
      const props = feature.properties;
      if (feature.geometry?.type !== 'LineString' || !['road', 'rail', 'bridge'].includes(props.kind)) continue;
      const ends = [feature.geometry.coordinates[0], feature.geometry.coordinates.at(-1)].map(project);
      if (props.tunnel || props.location === 'underground') {
        if (!feature.context && props.kind !== 'bridge' && (props.kind === 'rail' || props.motorDirections?.some(Boolean) || ROAD_PORTALS.has(props.highway))) tunnels.push(feature);
      } else for (const end of ends) open.add(key(end));
    }
    // A "tunnel" that passes under a drawn bridge is the space under that bridge (an underpass of an overpass or a
    // roundabout deck): it gets no portal.
    const decks = [...features, ...(tile.context ?? [])].filter(f => f.properties.kind === 'bridge' && !f.properties.tunnel)
      .flatMap(f => f.geometry.type === 'LineString' ? [f.geometry.coordinates.map(project)]
        : f.geometry.type === 'Polygon' ? [f.geometry.coordinates[0].map(project)] : []);
    const cross = (a, b, c, d) => {
      const side = (p, q, r) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
      return side(a, b, c) !== side(a, b, d) && side(c, d, a) !== side(c, d, b);
    };
    const underDeck = points => decks.some(deck => deck.some((c, i) => i && points.some((a, j) => j && cross(points[j - 1], a, deck[i - 1], c))));
    // Footprints of the tile's buildings (outer rings), for "does the tunnel enter a drawn structure".
    const footprints = (tile.buildings ?? []).flatMap(f => f.geometry?.type === 'Polygon' ? [f.geometry.coordinates[0]]
      : f.geometry?.type === 'MultiPolygon' ? f.geometry.coordinates.map(p => p[0]) : []).map(ring => {
      const r = ring.map(project);
      return {ring: r, x0: Math.min(...r.map(p => p[0])), x1: Math.max(...r.map(p => p[0])), z0: Math.min(...r.map(p => p[1])), z1: Math.max(...r.map(p => p[1]))};
    });
    const inBuilding = ([x, z]) => footprints.some(f => x >= f.x0 && x <= f.x1 && z >= f.z0 && z <= f.z1 && pointInRing(x, z, f.ring));
    // The point `distance` metres into the tunnel from one end (points ordered from that end).
    const along = (points, distance) => {
      let left = distance;
      for (let i = 1; i < points.length; i++) {
        const [ax, az] = points[i - 1], [bx, bz] = points[i], l = Math.hypot(bx - ax, bz - az);
        if (left <= l) return [ax + (bx - ax) * left / l, az + (bz - az) * left / l];
        left -= l;
      }
      return null;
    };
    const quad = (out, a, b, c, d) => out.push(...a, ...b, ...c, ...b, ...d, ...c);
    for (const feature of tunnels) {
      const props = feature.properties, points = feature.geometry.coordinates.map(project);
      const bridged = underDeck(points);
      const width = (props.kind === 'rail' ? 5.5 : Number.isFinite(props.width) && props.width > 0 ? props.width : 7) + 1.2;
      const major = props.kind === 'rail' || !['service', 'living_street', 'residential', 'unclassified'].includes(props.highway);
      for (const ordered of [points, [...points].reverse()]) {
        const [end, inner] = ordered;
        if (!open.has(key(end))) continue;
        const length = Math.hypot(end[0] - inner[0], end[1] - inner[1]);
        if (!length) continue;
        // A portal only where the tunnel enters something: a drawn building over its first 12 m (an opening in the
        // facade), or ground that rises at least 3 m above the portal within 30 m (a headwall in the slope).
        // Under a drawn bridge, or into neither, nothing is drawn (recorded as under a bridge / unresolved).
        let entry = null;
        for (let d = 0; d <= 12 && !entry; d += 0.5) { const p = along(ordered, d); if (p && inBuilding(p)) entry = {p, d}; }
        const base = elevation(...end);
        const rise = Math.max(...[6, 10, 15, 20, 30].map(d => along(ordered, d)).filter(Boolean).map(p => elevation(...p) - base), -Infinity);
        // A mapped building passage (tunnel_type) is an archway: an opening where it enters a building, never a
        // headwall in the ground.
        const passage = props.tunnel_type === 'building_passage';
        const kind = bridged ? 'bridge' : entry ? 'structure' : rise >= 3 && !passage ? 'ground' : 'unresolved';
        portals.push({feature: feature.id, x: end[0], z: end[1], kind, rise: Number.isFinite(rise) ? +rise.toFixed(2) : null});
        if (kind === 'bridge' || kind === 'unresolved') continue;
        const ox = (end[0] - inner[0]) / length, oz = (end[1] - inner[1]) / length;  // outward
        const sx = -oz, sz = ox;                                                       // across
        if (kind === 'structure') {
          // A plain dark opening in the wall where the way enters the footprint (a building passage or a garage
          // ramp reads as a doorway or an archway, not a concrete tunnel mouth).
          let [ex, ez] = entry.p;
          for (let d = entry.d; d > 0; d -= 0.1) { const p = along(ordered, d - 0.1); if (!p || !inBuilding(p)) break; [ex, ez] = p; }
          const cx = ex + ox * 0.15, cz = ez + oz * 0.15, y = elevation(cx, cz) + landStyles.road.offset;
          const half = width / 2 - 0.4, height = major ? 5.0 : 3.6;
          const at = (across, up) => [cx + sx * across, y + up, cz + sz * across];
          quad(positionsByKind.tunnel, at(-half, -0.05), at(half, -0.05), at(-half, height), at(half, height));
          continue;
        }
        const cx = end[0] + ox * 0.4, cz = end[1] + oz * 0.4;
        const y = elevation(cx, cz) + landStyles.road.offset;
        const height = props.kind === 'rail' ? 6.6 : major ? 5.2 : 4.0;
        const at = (across, up, out = 0) => [cx + sx * across + ox * out, y + up, cz + sz * across + oz * out];
        const half = width / 2, wall = 1.4, lintel = 1.3, depth = 0.6;
        // The mouth: a dark face a little inside the headwall.
        quad(positionsByKind.tunnel, at(-half, -0.05, -0.05), at(half, -0.05, -0.05), at(-half, height, -0.05), at(half, height, -0.05));
        // The headwall: two piers and a lintel, front and top faces, standing in front of the mouth.
        const box = (a0, a1, u0, u1) => {
          quad(positionsByKind.bridge, at(a0, u0, depth), at(a1, u0, depth), at(a0, u1, depth), at(a1, u1, depth));
          quad(positionsByKind.bridge, at(a0, u1, 0), at(a1, u1, 0), at(a0, u1, depth), at(a1, u1, depth));
          quad(positionsByKind.bridge, at(a0, u0, 0), at(a0, u0, depth), at(a0, u1, 0), at(a0, u1, depth));
          quad(positionsByKind.bridge, at(a1, u0, depth), at(a1, u0, 0), at(a1, u1, depth), at(a1, u1, 0));
        };
        box(-half - wall, -half, -0.3, height + lintel);
        box(half, half + wall, -0.3, height + lintel);
        box(-half, half, height, height + lintel);
      }
      finishFeature(feature);
    }
  }
  // Status materials and the height-mode vertex colour material, created eagerly before the ground.
  for (const status of Object.keys(statuses)) use('status:' + status);
  use('heightVertex');
  // Layer indices here are local to the tile; tile-build.js remaps them with fabric.table().
  const fabric = fabricLayers();
  // Height mode on merged fabric: the status colour travels as a second vertex colour attribute.
  const statusColors = Object.fromEntries(Object.entries(statuses).map(([status, { color }]) => [status, new THREE.Color(color)]));
  const statusKey = status => Object.hasOwn(statuses, status) ? status : 'Estimated';
  // Raycasts in addRoofRuns read only the material side.
  const castSide = {status: {side: THREE.FrontSide}, shell: {side: THREE.DoubleSide}};
  const batches = createBuildingBatches({heightColors: !info.lean, indexed, roofTolerance: indexed ? info.roofTolerance ?? 0 : 0});
  const fabricOut = {positions: [], uvs: [], colors: []};
  function flatBuilding(shape, base, height) {
    const geometry = new THREE.ExtrudeGeometry(shape, { depth: height, bevelEnabled: false });
    geometry.rotateX(-Math.PI / 2);
    const positions = geometry.getAttribute('position');
    for (let vertex = 0; vertex < positions.count; vertex++) {
      if (positions.getY(vertex) < height / 2) {
        positions.setY(vertex, elevation(positions.getX(vertex), positions.getZ(vertex)) - 0.15);
      } else {
        positions.setY(vertex, base + height);
      }
    }
    geometry.computeVertexNormals();
    return geometry;
  }
  function addBuildings(features) {
    for (const feature of features) {
      const { height_m: height, height_status: status } = feature.properties;
      if (!Number.isFinite(height) || height <= 0) continue;
      const detail = architecture.get(feature.id);
      if (detail && !detail.overlay) {
        const [x, z] = project(detail.ground_anchor?.location ?? detail.origin);
        const base = elevation(x, z) + (detail.ground_anchor?.offset_m ?? 0);
        const access = roofAccessByBuilding.get(feature.id);
        let renderSpec = detail;
        if (access) {
          const [originX, originZ] = project(detail.origin);
          const vertices = [], faces = [];
          for (let i = 0; i < access.length; i += 3) {
            vertices.push([access[i] - originX, access[i + 1] - base, access[i + 2] - originZ]);
            if (vertices.length % 3 === 0) faces.push([vertices.length - 3, vertices.length - 2, vertices.length - 1]);
          }
          renderSpec = {...detail, parts: [...detail.parts, {kind: 'mesh', color: landStyles.road.color, vertices, faces}]};
        }
        const landmark = landmarkGeometry(renderSpec, project, () => base, uvOrigin, {dropBelow, ...landmarkTiers});
        landmarkMesh(landmark.geometry, landmarkKeys(landmark.finishes), {
          tiers: landmark.tiers, castShadow: true, receiveShadow: true, feature: ref(feature), architecture: out.spec(detail),
          ...(info.steadyIds?.has(feature.id) ? {keepFeature:true} : {}),
          user: {assumed: status === 'Estimated' || status === 'Synthetic'}, list: 'buildings',
        });
        continue;
      }
      for (const rings of polygons(feature.geometry)) {
        const shape = footprintShape(rings, project);
        if (!shape) continue;
        const base = Math.max(...rings[0].map(coord => elevation(...project(coord))));
        // The painting is part of the picked building and shares its exact foundation.
        // Leave the original wall, roof plan and distant silhouette intact.
        const painting = feature.properties.wall_art;
        if (painting && !info.level && !detail) {
          const panel = landmarkGeometry(painting, project, () => base, uvOrigin);
          landmarkMesh(panel.geometry, landmarkKeys(panel.finishes), {
            castShadow: false, receiveShadow: true, feature: ref(feature), list: 'buildings',
          });
        }
        const runs = feature.properties.roof_plan?.runs;
        if (!detail && feature.properties.fabric) {
          const assumed = status === 'Estimated' || status === 'Synthetic';
          const heightColor = statusColors[status] ?? statusColors.Estimated;
          let part, source, normals = null, normalsStart = 0;
          if (runs?.length) {
            // Roof fittings sit on the footprint's own roof, found by casting rays at a single mesh.
            // Raycasting a grouped mesh needs a material side for both wall and roof.
            const mesh = ordinaryBuilding(feature, shape, base, elevation, () => [castSide.shell, castSide.shell], uvOrigin, {roofDetail: info.roofDetail});
            addRoofRuns(mesh, runs, project, mesh.userData.roofDeckY, 1);
            const {position, uv, color, normal} = mesh.geometry.attributes;
            source = {positions: position.array, uvs: uv.array, colors: color.array};
            part = {...mesh.userData.fabricPart, end: position.count};
            normals = normal.array;
            mesh.geometry.dispose();
          } else {
            fabricOut.positions.length = fabricOut.uvs.length = fabricOut.colors.length = 0;
            source = fabricOut;
            part = appendOrdinaryBuilding(feature, shape, base, elevation, fabricOut, uvOrigin, {dropBelow, roofGrid: info.roofGrid ?? 0, roofDetail: info.roofDetail});
            normals = part.surfaceNormals;
            normalsStart = part.surfaceStart;
          }
          // One wall and one roof material for all fabric; facade and roof finish are texture array layers.
          // A shopfront's walls are two ranges, the ground floor and the storeys above it (building-fabric.js).
          const groundEnd = part.groundEnd ?? part.wallEnd, split = groundEnd < part.wallEnd;
          const [wallLayer, roofLayer, upperLayer] = fabric.layers(part.family, part.seed, part.roofFinish, part.wallColor, split);
          const entry = {feature, modeledRoof: part.modeledRoof};
          const options = {normals, normalsStart, heightColor};
          use('fabric');
          const wallBatch = batches.batchFor(`wall|${assumed}`, 'fabric:wall', {assumed, role: 0, heightMaterial: 'heightVertex', layered: true});
          batches.add(wallBatch, entry, source, part.start, groundEnd, {...options, layer: wallLayer});
          if (split) batches.add(wallBatch, entry, source, groundEnd, part.wallEnd, {...options, layer: upperLayer});
          batches.add(batches.batchFor(`roof|${assumed}`, 'fabric:roof', {assumed, role: 1, heightMaterial: 'heightVertex', layered: true, simplify: true}),
            entry, source, part.wallEnd, part.end, {...options, layer: roofLayer});
          continue;
        }
        const shellHeight = detail?.overlay ? (detail.massing_height_m ?? height) : height;
        const roof = modeledRoof(shape, feature.properties.roof_shape, shellHeight, base, elevation);
        const geometry = roof ?? flatBuilding(shape, base, shellHeight);
        if (!detail && !runs?.length) {
          // Status massing: one batch per status material, shadow role and assumed flag.
          const material = 'status:' + statusKey(status);
          const assumed = status === 'Estimated' || status === 'Synthetic' || !Object.hasOwn(statuses, status);
          const batch = batches.batchFor(`status|${material}|${assumed}|${!roof}`, material, {assumed, receiveShadow: !roof});
          const position = geometry.getAttribute('position');
          batches.add(batch, {feature, modeledRoof: Boolean(roof)}, {positions: position.array}, 0, position.count);
          geometry.dispose();
          continue;
        }
        const material = detail?.overlay
          ? use('shell:' + frontageFinish(geometry, detail.body_color ?? statuses.Estimated.color, feature.properties.roof_plan, feature.properties, project, uvOrigin))
          : 'status:' + statusKey(status);
        const mesh = new THREE.Mesh(geometry, detail?.overlay ? castSide.shell : castSide.status);
        addRoofRuns(mesh, runs, project, base + shellHeight, 0);
        const user = {
          modeledRoof: Boolean(roof),
          assumed: status === 'Estimated' || status === 'Synthetic' || !Object.hasOwn(statuses, status),
        };
        (detail?.overlay ? landmarkMesh : out.mesh)(mesh.geometry, material, {
          castShadow: true, receiveShadow: !roof, feature: ref(feature), user, list: 'buildings',
          architecture: detail?.overlay ? out.spec(detail) : -1,
        });
        if (detail?.overlay) {
          const facade = landmarkGeometry(detail, project, () => base, uvOrigin, {dropBelow, ...landmarkTiers});
          landmarkMesh(facade.geometry, landmarkKeys(facade.finishes), {
            tiers: facade.tiers, castShadow: true, receiveShadow: true, feature: ref(feature), architecture: out.spec(detail),
            user: {...user}, list: 'buildings',
          });
        }
      }
    }
    // Batch meshes come last, in batch creation order. Entries (one per footprint part, shared by its
    // wall and roof batch) become one tile-wide table.
    const entries = new Map();
    for (const record of batches.finishGeometries()) {
      const indices = record.entries.map(entry => {
        if (!entries.has(entry)) entries.set(entry, entries.size);
        return entries.get(entry);
      });
      out.mesh(record.geometry, record.material, {
        type: 'batch', heightMaterial: record.heightMaterial, assumed: record.assumed,
        receiveShadow: record.receiveShadow, role: record.role,
        heightColors: record.heightColors?.array ?? null,
        entries: Int32Array.from(indices), ends: Float64Array.from(record.ends),
        ...(record.vertexEnds ? {vertexEnds: Int32Array.from(record.vertexEnds)} : {}),
      });
    }
    const table = {refs: new Int32Array(entries.size), modeledRoof: new Uint8Array(entries.size)};
    for (const [entry, index] of entries) {
      table.refs[index] = ref(entry.feature);
      table.modeledRoof[index] = entry.modeledRoof ? 1 : 0;
    }
    return table;
  }
  function landmarkKeys(finishes) {
    return finishes ? finishes.map(name => use(name ? 'landmarkFinish:' + name : 'landmark')) : use('landmark');
  }
  ground();
  addGeography(geography);
  const streetOptions = {uvOrigin, dropBelow, stripTolerance: info.stripTolerance, mergeUnpaved: !frame.v1 && info.mergeUnpaved !== false};
  const street = computeStreetSpace(geography, project, elevation, roadDecks, streetOptions);
  const adPaving = (tile.outdoor_advertising ?? []).flatMap(feature => {
    if (feature.properties.mount !== 'freestanding' || !feature.properties.renderable) return [];
    const [x, z] = project(feature.geometry.coordinates);
    const lift = street.pavingAt(x, z, 0)?.height ?? 0;
    if (feature.properties.kind !== 'poster-column') return lift ? [[feature.id, {lift, baseOffset: 0}]] : [];
    // At an edge a column spans both the pavement and the lower verge. Set the printed section above
    // the highest supporting surface and run the solid plinth down to the lowest.
    const radius = adDimensions(feature.properties).width * 0.525;
    const center = elevation(x, z);
    const samples = [center + lift];
    for (let i = 0; i < 16; i++) {
      const angle = i * Math.PI / 8;
      const px = x + radius * Math.cos(angle), pz = z + radius * Math.sin(angle);
      samples.push(elevation(px, pz) + (street.pavingAt(px, pz, 0)?.height ?? 0));
    }
    return [[feature.id, {lift: Math.max(...samples) - center, baseOffset: Math.min(...samples) - center}]];
  });
  const streetKeys = scope => ({surfaces, furniture}) => {
    for (const {kind} of [...surfaces, ...furniture]) use(`street|${scope}|${kind}`);
  };
  streetKeys('main')(street);
  out.items.push({type: 'street'});
  const trees = computeVegetation(vegetationSource, project, elevation, street.pavingAt, info.level ? {dropBelow, cellSize: frame.width} : {});
  use('veg:resources');
  for (const {entries} of trees) {
    for (const tree of entries) if (tree.form !== 'stump') use('veg:recipe:' + tree.form);
  }
  out.items.push({type: 'vegetation'});
  const decks = [];
  const ownGeography = tile.geography ?? [];
  const ownDecks = new Map(ownGeography.filter(f => f.properties.deck_axis || f.properties.standalone_deck || streetDecks.has(f.id)).map(f => [f.id, f]));
  for (const [id, deckHeight] of roadDecks) {
    const feature = ownDecks.get(id);
    if (!feature || (architecture.has(id) && feature.properties.bank_samples)) continue;
    const originals = new Map();
    const members = feature.properties.standalone_deck || streetDecks.has(id) ? [feature] : ownGeography.filter(f => f.properties.deck_outline_id === id);
    const ways = members.map(f => {
      const copy = deckWay(f);
      originals.set(copy, f);
      return copy;
    });
    const deckStreet = computeStreetSpace(ways, project, deckHeight, new Map(), streetOptions);
    // Reference the originals here; tile-build.js hands picking the same deckWay copies as before.
    for (const batch of [...deckStreet.surfaces, ...deckStreet.furniture]) {
      batch.features = batch.features.map(copy => originals.get(copy) ?? copy);
    }
    streetKeys('deck:' + id)(deckStreet);
    decks.push({id, blind: architecture.has(id), street: deckStreet});
    out.items.push({type: 'deck', index: decks.length - 1});
  }
  const shelterBuildings = new Set(geography.flatMap(f =>
    (f.properties.shelterOutlines ?? []).map(outline => 'building-osm-way-'+outline.way)));
  const entries = addBuildings((tile.buildings ?? []).filter(f => !shelterBuildings.has(f.id)));
  const landmarkTable = flushLandmarks();
  out.flush();
  const finished = finishTile(out, {indexed, sparseTrees: info.lean || !!info.level,
    frame, hasTerrain, landCover, plazas, entries, landmarks: landmarkTable, fabric: fabric.table(), street, trees, decks, adPaving,
    counts: {buildings: tile.buildings?.length ?? 0, geography: tile.geography?.length ?? 0,
      context: tile.context?.length ?? 0, trees: trees.reduce((sum, cell) => sum + cell.entries.length, 0)},
  });
  finished.portals = portals;
  return finished;
}

// Typed arrays for the street space, vegetation and deck results, bounds and counts; see packStreet.
function finishTile(out, {indexed, sparseTrees, frame, hasTerrain, landCover, plazas, entries, landmarks, fabric, street, trees, decks, adPaving, counts}) {
  const {ref} = out;
  const bounds = new THREE.Box3();
  const box = new THREE.Box3();
  const addGeometry = geometry => {
    if (!geometry.attributes.position) return;
    const p = geometry.attributes.position.array;
    for (let i = 0; i < p.length; i += 3) {
      box.min.set(p[i], p[i + 1], p[i + 2]);
      bounds.expandByPoint(box.min);
    }
  };
  const unit = new THREE.Box3(new THREE.Vector3(-0.65, -0.65, -0.65), new THREE.Vector3(0.65, 1.5, 0.65));
  const matrix = new THREE.Matrix4();
  const addInstances = matrices => {
    for (let i = 0; i < matrices.length; i += 16) {
      bounds.union(box.copy(unit).applyMatrix4(matrix.fromArray(matrices, i)));
    }
  };
  let triangles = 0;
  for (const item of out.items) {
    if (!item.geometry) continue;
    const position = item.geometry.attributes.position;
    for (let i = 0; i < position.array.length; i += 3) bounds.expandByPoint(box.min.fromArray(position.array, i));
    triangles += (item.geometry.index?.length ?? position.array.length / 3) / 3;
  }
  const packStreet = ({surfaces, furniture, stats, stopFrames}) => ({
    surfaces: surfaces.map(({kind, geometry, features, ends}) => {
      addGeometry(geometry);
      triangles += geometry.attributes.position.count / 3;
      // Each mapped feature's run of triangles is one entry; indexed surfaces also give its vertex run.
      const {pack, vertexEnds} = indexed ? indexPack(packGeometry(geometry), ends) : {pack: packGeometry(geometry), vertexEnds: null};
      return {kind, geometry: pack, features: Int32Array.from(features, ref), ends: Float64Array.from(ends),
        ...(vertexEnds ? {vertexEnds} : {})};
    }),
    furniture: furniture.map(({kind, matrices, features}) => {
      addInstances(matrices);
      return {kind, matrices, features: Int32Array.from(features, ref)};
    }),
    stats, stopFrames: [...stopFrames],
  });
  const packedStreet = packStreet(street);
  const packedDecks = decks.map(deck => ({...deck, street: packStreet(deck.street)}));
  for (const {entries: list} of trees) for (const t of list) {
    addInstances(t.matrix.elements);
    addInstances(t.stem.elements);
  }
  return {
    version: 1,
    frame: {v1: frame.v1, originLon: frame.originLon, originLat: frame.originLat, metresLon: frame.metresLon,
      offset: frame.offset, width: frame.width, depth: frame.depth, ground: frame.ground},
    hasTerrain, order: out.order, params: out.params, items: out.items, landCover, plazas, entries, landmarks, fabric,
    street: packedStreet, decks: packedDecks, adPaving, vegetation: packVegetation(trees, ref, sparseTrees).cells,
    bounds: bounds.isEmpty() ? null : [...bounds.min.toArray(), ...bounds.max.toArray()],
    counts: {...counts, triangles: Math.round(triangles)},
  };
}

// Make part (main thread): the painted court surface; tile-build.js caches one per sport.
export function courtMaterial(sport) {
  const tile = document.createElement('canvas');
  tile.width = 512;
  tile.height = 256;
  const paint = tile.getContext('2d');
  paint.fillStyle = { basketball: '#798c94', skateboard: '#bcbabb', beachvolleyball: '#d8c399', soccer: '#668654' }[sport] ?? '#adb1a8';
  paint.fillRect(0, 0, tile.width, tile.height);
  if (sport === 'basketball') {
    paint.strokeStyle = '#e6e5d9';
    paint.lineWidth = 2.8;
    paint.strokeRect(12, 12, 488, 232);
    paint.beginPath();
    paint.moveTo(256,12); paint.lineTo(256,244); paint.stroke();
    paint.beginPath();
    paint.arc(256,128,27,0,Math.PI*2); paint.stroke();
    paint.strokeRect(12,91,77,74); paint.strokeRect(423,91,77,74);
  }
  if (sport === 'soccer') {
    // Conventional football markings scale to the mapped training pitch.
    paint.save();
    paint.translate(8, 6);
    paint.scale(496 / 105, 244 / 68);
    paint.strokeStyle = '#e6e9d8';
    paint.lineWidth = 0.35;
    paint.strokeRect(0, 0, 105, 68);
    paint.beginPath();
    paint.moveTo(52.5, 0);
    paint.lineTo(52.5, 68);
    paint.moveTo(61.65, 34);
    paint.arc(52.5, 34, 9.15, 0, Math.PI * 2);
    paint.stroke();
    for (const end of [0, 105]) {
      const direction = end === 0 ? 1 : -1;
      paint.strokeRect(end, 13.84, direction * 16.5, 40.32);
      paint.strokeRect(end, 24.84, direction * 5.5, 18.32);
    }
    paint.restore();
  }
  const map = new THREE.CanvasTexture(tile);
  map.colorSpace = THREE.SRGBColorSpace;
  const material = new THREE.MeshStandardMaterial({map, side: THREE.DoubleSide, roughness: 1});
  return material;
}

// A way on a road deck is drawn as a road or path street space; picking reports this copy.
export function deckWay(f) {
  return {...f, properties: {...f.properties, kind: ['footway','path','cycleway','steps'].includes(f.properties.highway) ? 'path' : 'road'}};
}

// Street-study visibility: landmark geometry hides, the plain deck fallbacks show, signs follow.
export function streetBlind({detailedGeography, streetSpace, blindDecks}) {
  return function setStreetBlind(enabled) {
    for (const mesh of detailedGeography) mesh.visible = !enabled || Boolean(mesh.userData.bankSamples ?? mesh.userData.feature.properties.bank_samples);
    for (const mesh of streetSpace.children) {
      if (mesh.name.startsWith('face:')) mesh.visible = !enabled;
      if (mesh.name.startsWith('stopName:')) mesh.visible = !enabled && document.getElementById('stop-names').checked;
    }
    for (const mesh of blindDecks) mesh.visible = enabled;
  };
}

// Every ArrayBuffer in a computeTile result (vegetation must be packed first), for postMessage.
export function transferables(value, found = new Set()) {
  if (ArrayBuffer.isView(value)) found.add(value.buffer);
  else if (Array.isArray(value)) for (const v of value) transferables(v, found);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) transferables(v, found);
  return found;
}
