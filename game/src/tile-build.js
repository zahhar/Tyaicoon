import * as THREE from 'three';
import {tileFrame, computeTile, indexOutput, statuses, courtMaterial, deckWay, streetBlind} from './geometry.js';
import {geometryReady} from './geometry-optimize.js';
import {ROOF_DETAILS} from './fabric-roofs.js';
import {makeStreetSpace, createStreetMaterials, streetInstanceGeometry} from './street-space.js';
import {clearedStreet, unlitWater} from './snow.js';
import {streamedVegetation, vegetationResources} from './vegetation.js';
import {landCoverMaterial, landCoverGrain, terrainParcels, parcelRaster} from './land-cover.js';
import {paintPlaza} from './plaza-material.js';
import {batchMesh, featureOutlineGeometries} from './building-fabric.js';
import {pointInRings} from './hydrography.js';
import {entryIndexAt} from './feature-ranges.js';
import {addWindowAttributes, nightLook, noteHousing} from './building-light.js';
import {fabricLayers} from './fabric-materials.js';
import {installArchitecturalLight, landmarkMaterials, landmarkBatchMesh} from './architecture.js';
import {shellMaterial} from './roof-plans.js';
import {releaseAfterUpload, requestFrame} from './gpu-upload.js';
import {parentInfo} from './hlod.js';
import {parentOutput, decodeBaked, BAKE_FORMAT} from './hlod-bake.js';
import {createPrefetcher, workerFetch} from './parent-prefetch.js';

// docs/MUNICIPAL.md, the make part of the tile pipeline. computeTile (geometry.js) turns one tile into
// typed arrays, in a worker (tile-worker.js) or inline; makeTile turns that into meshes with shared
// materials and the picking callbacks the viewer used before (userData.feature / featureAt / entryAt).
//
//   const builder = createTileBuilder({manifest, shared: createSharedResources(manifest)});
//   const result = await builder.build(renderJson, {signal});   // TileResult, see makeTile
//
// A version 1 scene goes through the same path as one tile: build(wrapV1(scene)) or geometryFor(scene).

const SECTION = 2 ** 24;
const FEATURE_SECTIONS = ['buildings', 'geography', 'vegetation', 'land_cover', 'street_lighting', 'outdoor_advertising'];

// A version 1 scene as one tile in its own frame (origin at the bbox centre). `tile.manifest` describes
// it, so build() needs no separate manifest.
export function wrapV1(scene) {
  const [west, south, east, north] = scene.bbox;
  const manifest = {};
  for (const [key, value] of Object.entries(scene)) {
    if (![...FEATURE_SECTIONS, 'architecture'].includes(key)) manifest[key] = value;
  }
  Object.assign(manifest, {wrapped: 1, origin: [(west + east) / 2, (south + north) / 2], tile_size_m: null});
  return {
    version: 3, v1: true, column: 0, row: 0, bbox: scene.bbox,
    buildings: scene.buildings?.features ?? [],
    geography: scene.geography?.features ?? [],
    vegetation: scene.vegetation?.features ?? null,
    land_cover: scene.land_cover ? scene.land_cover.features ?? [] : null,
    street_lighting: scene.street_lighting?.features ?? [],
    outdoor_advertising: scene.outdoor_advertising?.features ?? [],
    ...(scene.airfield_lights ? {airfield_lights: scene.airfield_lights.rows} : {}),
    ...(scene.airfield_objects ? {airfield_objects: scene.airfield_objects.rows} : {}),
    shorelines: scene.hydrography?.features.filter(f => f.properties.role === 'surface' && !f.properties.underground).map(f => f.geometry),
    architecture: scene.architecture ?? [],
    context: [],
    terrain: scene.terrain ?? null,
    terrain_detail_normal: scene.terrain_detail_normal,
    terrain_detail_height: scene.terrain_detail_height,
    manifest,
  };
}

// What computeTile needs from a version 3 manifest, and `center`: the city-frame point that is world
// (0, 0, 0) in the viewer, the manifest bbox centre as in tiles.js sceneFrame. Tiles are placed at their
// city-frame origin minus this centre; a version 1 scene is already centred.
//
// `ground` is one grid and one parcel raster for the whole manifest, which each tile cuts its part from, so
// tiles reproduce the version 1 ground texel for texel: grid nodes as geometryFor placed them (lattice
// rows x columns over the bbox, now without the 256 cap) and the raster at the version 1 density
// min(1.6, 2048 / extent) px/m. A merged bundle (city lattice or several districts) uses its lattice step
// and 1.6 px/m, the plan's per-tile density; `{parcels: 'fine'}` asks for 1.6 px/m everywhere.
export function tileInfo(manifest = {}, {parcels = 'scene'} = {}) {
  const origin = manifest.wrapped ? null : manifest.origin ?? null;
  let center = [0, 0], ground = null;
  if (origin && manifest.bbox) {
    const [west, south, east, north] = manifest.bbox;
    const metresLon = 111320 * Math.cos(origin[1] * Math.PI / 180);
    center = [((west + east) / 2 - origin[0]) * metresLon, (origin[1] - (south + north) / 2) * 111132];
    const x0 = (west - origin[0]) * metresLon, x1 = (east - origin[0]) * metresLon;
    const z0 = (origin[1] - north) * 111132, z1 = (origin[1] - south) * 111132;
    const width = x1 - x0, depth = z1 - z0;
    const terrain = manifest.terrain ?? {};
    const lattices = terrain.lattices ?? [];
    const step = terrain.city_lattice?.step_m;
    const merged = Boolean(step) || lattices.length > 1;
    const [columns, rows] = step ? [Math.round(width / step) + 1, Math.round(depth / step) + 1]
      : lattices.length ? [lattices[0].columns, lattices[0].rows] : [2, 2];
    const scale = parcels === 'fine' || merged ? 1.6 : Math.min(1.6, 2048 / Math.max(width, depth));
    ground = {x0, z0, x1, z1, columns: Math.max(2, columns), rows: Math.max(2, rows), bbox: manifest.bbox,
      raster: [Math.max(2, Math.ceil(width * scale)), Math.max(2, Math.ceil(depth * scale))]};
  }
  // Optional simplification of leaf roofs (geometry-optimize.js): metres of position error, absent or 0 = off.
  const roofTolerance = manifest.geometry?.roof_tolerance_m;
  // Optional cheaper roof surface of leaf tiles (fabric-roofs.js ROOF_DETAILS): `exact`; absent or unknown = full.
  const roofDetail = ROOF_DETAILS.includes(manifest.geometry?.roof_detail) ? manifest.geometry.roof_detail : null;
  // Optional merging of collinear points in leaf kerbs, markings and wires (street-space.js thinKeep): metres, absent or 0 = off.
  const stripTolerance = typeof manifest.geometry?.strip_tolerance_m === 'number' ? manifest.geometry.strip_tolerance_m : 0;
  // Optional detail tiers of leaf landmarks (landmark-tiers.js): only `true` turns them on.
  const landmarkTiers = manifest.geometry?.landmark_tiers === true;
  return {
    origin, center, ground,
    tile_size_m: manifest.tile_size_m ?? 500,
    bbox: manifest.bbox ?? null,
    datum_m: manifest.terrain?.datum_m ?? null,
    land_cover: manifest.totals ? (manifest.totals.land_cover ?? 0) > 0 : undefined,
    ...(roofTolerance > 0 ? {roofTolerance} : {}),
    ...(roofDetail ? {roofDetail} : {}),
    ...(stripTolerance > 0 ? {stripTolerance} : {}),
    ...(landmarkTiers ? {landmarkTiers} : {}),
  };
}

function geographyMaterial(kind, color) {
  const material = kind === 'water'
    ? new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide, toneMapped: false })
    : new THREE.MeshStandardMaterial({ color, roughness: 0.95, side: THREE.DoubleSide });
  if (kind === 'water') material.onBeforeCompile = unlitWater;
  if (kind === 'road' || kind === 'bridge') material.onBeforeCompile = clearedStreet;
  return material;
}

// Materials, textures and instanced geometries shared by every tile of a manifest. Created lazily by key
// (see geometry.js tileOutput) and never disposed by a tile; dispose() releases them all.
export function createSharedResources(manifest = {}, options = {}) {
  const materials = new Map();
  const fabric = fabricLayers();
  const streets = new Map();
  const geometries = new Map();
  let vegetation = null;
  let grain = null;
  function create(key, params) {
    const split = key.indexOf(':');
    const kind = split < 0 ? key : key.slice(0, split);
    const name = split < 0 ? '' : key.slice(split + 1);
    if (key.startsWith('street|')) {
      const [, scope, surface] = key.split('|');
      return streetMaterials(scope)(surface);
    }
    switch (kind) {
      case 'geo': return geographyMaterial(name, params?.color);
      case 'status': return new THREE.MeshStandardMaterial({ color: statuses[name].color, roughness: 0.92 });
      case 'heightVertex': return new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.92 });
      case 'court': return courtMaterial(name === 'undefined' ? undefined : name);
      case 'landmark': return landmarkMaterials(null);
      case 'landmarkFinish': return landmarkMaterials([name])[0];
      case 'shell': return shellMaterial(name);
      // 'fabric' creates both fabric materials, roof first (fabric-materials.js), at the first fabric building.
      case 'fabric':
        if (name === 'wall') return fabric.wall;
        if (name === 'roof') return fabric.roof;
        void fabric.roof;
        return null;
      case 'veg':
        vegetation ??= vegetationResources();
        if (name.startsWith('recipe:')) vegetation.recipe(name.slice(7));
        return null;
      default: throw new Error(`Unknown shared material ${key}`);
    }
  }
  function material(key, params) {
    if (!materials.has(key)) materials.set(key, create(key, params));
    return materials.get(key);
  }
  function streetMaterials(scope) {
    if (!streets.has(scope)) streets.set(scope, createStreetMaterials());
    return streets.get(scope);
  }
  return {
    info: tileInfo(manifest, options),
    fabric,
    material,
    streetMaterials,
    canonical() {
      for (const key of CANONICAL_MATERIALS) material(key);
    },
    streetGeometry(kind) {
      if (!geometries.has(kind)) geometries.set(kind, streetInstanceGeometry(kind));
      return geometries.get(kind);
    },
    vegetation() {
      return vegetation ??= vegetationResources();
    },
    grain() {
      return grain ??= landCoverGrain();
    },
    // Everything owned here, for memory estimates that must not count shared resources per tile.
    owned() {
      const set = new Set([...materials.values()].flat().filter(Boolean));
      for (const geometry of geometries.values()) set.add(geometry);
      if (grain) set.add(grain);
      if (vegetation) for (const value of Object.values(vegetation)) if (value?.isMaterial || value?.isBufferGeometry) set.add(value);
      return set;
    },
    dispose() {
      for (const material of [...materials.values()].flat()) material?.dispose?.();
      for (const geometry of geometries.values()) geometry.dispose();
      grain?.dispose();
      materials.clear();
      geometries.clear();
    },
  };
}

const STREET_KINDS = ['pavement', 'marking', 'kerb', 'asphalt', 'transit', 'wire', 'gravel', 'stone', 'cycle',
  'concrete', 'earth', 'sand', 'lawn', 'unpaved', 'plazaWalk', 'cyclePavers', 'lightSetts', 'platform', 'pole', 'poleBlack', 'stopSign',
  'shelterRoof', 'signBack', 'signalCase', 'signalLens'];
export const CANONICAL_MATERIALS = [
  'landmark', ...STREET_KINDS.map(kind => `street|main|${kind}`),
  'veg:resources', ...['lime', 'broadleaf', 'birch', 'columnar', 'conifer', 'dead'].map(form => `veg:recipe:${form}`),
  'fabric',
];

// Streamed mesh normals only go to the shader. Signed normalized bytes keep
// direction within 1/254 per component, with no change to positions or picking.
export function compactNormals(geometry) {
  const normal = geometry.attributes.normal;
  if (normal?.itemSize !== 3 || normal.normalized || !(normal.array instanceof Float32Array)) return;
  const src = normal.array, dst = new Int8Array(src.length);
  for (let i = 0; i < src.length; i++) {
    if (!(Math.abs(src[i]) <= 1.00001)) return; // preserve non-unit custom attributes
    dst[i] = Math.round(src[i] * 127);
  }
  geometry.attributes.normal = {array: dst, itemSize: 3, normalized: true};
}

// After upload: replace the CPU copy by a stub of one item (count stays; a raycast reading it gets NaN, not
// an exception).
function releaseArray() {
  this.array = new this.array.constructor(this.itemSize);
}

// Lean tiles (device profile `low` and `minimal`, game view only): no height-mode colours and no CPU copy of
// the fabric colours, which only the Survey height-mode swap reads. Set once by main.js before any tile builds.
let leanTiles = false;
export function setLeanTiles(value) { leanTiles = Boolean(value); }

function unpackGeometry(pack) {
  const geometry = new THREE.BufferGeometry();
  for (const [name, {array, itemSize, normalized}] of Object.entries(pack.attributes)) {
    geometry.setAttribute(name, new THREE.BufferAttribute(array, itemSize, normalized));
  }
  if (pack.index) geometry.setIndex(new THREE.BufferAttribute(pack.index, 1));
  for (const {start, count, materialIndex} of pack.groups) geometry.addGroup(start, count, materialIndex);
  if (pack.sphere) {
    const [x, y, z, r] = pack.sphere;
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(x, y, z), r);
  }
  return geometry;
}

// Feature reference numbers (geometry.js tileOutput) back to the tile's own feature objects.
function resolver(tile) {
  const sections = [tile.buildings ?? [], tile.geography ?? [], tile.context ?? [], tile.vegetation ?? tile.geography ?? []];
  return ref => ref < 0 ? undefined : sections[Math.floor(ref / SECTION)][ref % SECTION];
}

function unpackStreet({surfaces, furniture, stats, stopFrames}, resolve, mapFeature = feature => feature) {
  return {
    surfaces: surfaces.map(({kind, geometry, features, ends}) => ({
      kind, geometry: unpackGeometry(geometry), features: Array.from(features, ref => mapFeature(resolve(ref))), ends,
    })),
    furniture: furniture.map(({kind, matrices, features}) => ({kind, matrices, features: Array.from(features, ref => mapFeature(resolve(ref)))})),
    stats, stopFrames: new Map(stopFrames),
  };
}

// Rewrites tile-local texture array layers to the shared arrays' layers.
function remapLayers(attribute, map) {
  if (map.every((value, index) => value === index)) return;
  const array = attribute.array;
  for (let i = 0; i < array.length; i++) array[i] = map[array[i]];
}

// Make part. Returns the TileResult:
//   group           THREE.Group at the tile origin (vertices are tile-relative), matrixAutoUpdate off.
//                   World is the city frame minus info.center (the manifest bbox centre, as tiles.js).
//   selectables     buildings and landmark geography, picking as before (userData.feature/featureAt/entryAt)
//   buildingBatches every building mesh (batches, landmark buildings, overlay shells and facades)
//   counts, bounds  computeTile counts; THREE.Box3 in world coordinates
//   elevation(x, z) terrain height at world x, z
//   dispose()       geometry, per-tile textures and materials; shared resources stay
// plus what the viewer reads from a scene model: streetSpace, streetMeshes, stopFrames (world), setNight,
// vegetation (group), updateVegetation, pickVegetation, setStreetBlind, roadDecks and monumentDecks (world
// functions), lightingDecks, detailedGeography, blindDecks, buildingOutlines(feature) (world), buildingFeatures,
// hasTerrain, origin ([x, z] of the tile origin in world), timings.
const FABRIC = Symbol('fabric');
// makeTile runs the steps at once (version 1, tests); makeTileAsync (the builder) yields to the browser between
// steps whenever a slice took more than 4 ms, and paints new fabric texture layers in slices, so a tile
// arriving never blocks a frame for long (docs/MUNICIPAL.md).
export function makeTile(computed, tile, shared, options = {}) {
  const steps = makeTileSteps(computed, tile, shared, options);
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value;
    if (step.value === FABRIC) shared.fabric.finish();
  }
}

export const pauseFrame = () => globalThis.scheduler?.yield ? globalThis.scheduler.yield() : new Promise(resolve => setTimeout(resolve, 0));

// scheduler.yield() can run a whole chain of continuations between two paints.
// Share one assembly turn per frame across arriving tiles during a pan. At
// rest let the browser schedule the short tasks normally, including startup.
export function assemblyPause(moving, frame = requestFrame, idle = pauseFrame) {
  const queue = [];
  function next() {
    queue.shift()();
    if (queue.length) frame(next);
  }
  return () => {
    if (!moving()) return idle();
    return new Promise(resolve => {
      queue.push(resolve);
      if (queue.length === 1) frame(next);
    });
  };
}

export async function makeTileAsync(computed, tile, shared, options = {}, pause = pauseFrame, moving = null) {
  const steps = makeTileSteps(computed, tile, shared, options);
  let slice = performance.now();
  for (let step = steps.next(); ; step = steps.next()) {
    if (step.done) return step.value;
    if (step.value === FABRIC) await shared.fabric.finishAsync(pause);
    if (performance.now() - slice > (moving?.() ? 1.5 : 4)) {
      await pause();
      slice = performance.now();
    }
  }
}

// A tile's own material (parcel raster, plaza paint). Outside makeTileSteps on purpose, see the note there.
function tileMaterialFor(key, computed, tile, shared, info) {
  if (key === 'tile:landcover') {
    const cover = computed.landCover;
    const material = landCoverMaterial(cover ? {features: terrainParcels(tile)} : null, cover?.bbox, cover?.width, cover?.depth,
      {raster: cover?.raster ?? (cover?.crop ? cover : null), grain: shared.grain(),
        relief: tile.terrain_detail_normal, frame: computed.frame, center: info.center, tileBounds: tile.bbox,
        // Leaves only: an HLOD parent's column and row are in its own level's grid.
        tileKey: tile.v1 || tile.level || tile.parent || tile.column === undefined ? null : `${tile.column},${tile.row}`});
    // Streamed tiles: nothing reads the parcel raster on the CPU once it is on the GPU (docs/MUNICIPAL.md, R1).
    if (!tile.v1 && material.map) releaseAfterUpload(material.map);
    return material;
  }
  return paintPlaza(computed.plazas[Number(key.slice('tile:plaza:'.length))]);
}

// A function of world x, z from one in tile-local coordinates. At module level on purpose: made inside
// makeTileSteps, the returned closure shared that function's context and kept the whole tile group alive for as long
// as anything held the function. The model's elevation snapshot of the opening tiles does, for the whole session, so
// the first copies of the opening view's eight tiles were never collected (REPORT.md section 33).
function offsetBy(fn, ox, oz) {
  return (x, z) => fn(x - ox, z - oz);
}

// Memory (docs/MUNICIPAL.md, R1): no closure created here may reference `computed`, the worker's whole
// output. V8 keeps every captured variable of a function in one context shared by all its closures, so one
// capture of `computed` let the tile's long-lived callbacks (setNight, featureAt, dispose, ...) pin all of it:
// the normals, UVs and texture layers that releaseArray drops after upload, the street and vegetation arrays
// and the parcel raster, 30–80 MB per HLOD parent that no memory estimate saw. Closures read the small pieces
// they need from locals instead (params, entry flags).
function* makeTileSteps(computed, tile, shared, {info = tile.v1 ? tileInfo(tile.manifest) : shared.info, timings = {}} = {}) {
  const started = performance.now();
  const resolve = resolver(tile);
  // World placement of the tile origin; vertices stay relative to it.
  const ox = computed.frame.offset[0] - (info.center?.[0] ?? 0), oz = computed.frame.offset[1] - (info.center?.[1] ?? 0);
  const group = new THREE.Group();
  group.name = tile.v1 ? 'Scene' : `tile ${tile.column},${tile.row}`;
  group.position.set(ox, 0, oz);
  group.matrixAutoUpdate = false;
  group.updateMatrix();
  const own = {geometries: [], materials: []};
  const params = computed.params;
  // Materials in a fixed global order (three sorts opaque draws by material id): the eager prefix every tile
  // records first (geography, status, height mode), then CANONICAL_MATERIALS, then what remains in the order
  // this tile uses it. So the order does not depend on which tile is built first, nor on the scene.
  const resolved = new Map();
  for (const key of computed.order) {
    if (key.startsWith('tile:')) {
      const made = tileMaterialFor(key, computed, tile, shared, info);
      own.materials.push(made);
      resolved.set(key, made);
    } else {
      resolved.set(key, shared.material(key, params[key]));
    }
    if (key === 'heightVertex') shared.canonical();
  }
  const material = key => Array.isArray(key) ? key.map(material)
    : resolved.has(key) ? resolved.get(key) : shared.material(key, params[key]);
  const facadeLayers = computed.fabric.facades.map(([family, wall]) => shared.fabric.facadeLayer(family, wall));
  const roofLayers = computed.fabric.roofs.map(roof => shared.fabric.roofLayer(roof));
  const entryRoofs = computed.entries.modeledRoof;
  const entries = Array.from(computed.entries.refs, (ref, index) => ({feature: resolve(ref), modeledRoof: Boolean(entryRoofs[index])}));
  // Landmark batch entries (geometry.js landmarkMesh): one per landmark, memorial, overlay shell or facade.
  const landmarkSpecs = computed.landmarks?.specs, landmarkRoofs = computed.landmarks?.modeledRoof;
  const landmarkEntries = computed.landmarks ? Array.from(computed.landmarks.refs, (ref, index) => {
    const spec = landmarkSpecs[index], roof = landmarkRoofs[index];
    return {feature: resolve(ref), architecture: spec >= 0 ? tile.architecture[spec] : undefined, modeledRoof: roof < 0 ? undefined : Boolean(roof)};
  }) : [];
  const lists = {buildings: [], detailed: [], blind: []};
  const tieredLandmarks = [];
  const lightingDecks = [], surfaces = [];
  let streetSpace = null, vegetation = null;
  const geometry = pack => {
    if (!tile.v1 && leanTiles) compactNormals(pack); // inline builds without a worker
    const made = unpackGeometry(pack);
    own.geometries.push(made);
    // Streamed tiles keep only what the CPU still reads (positions and indices for picking and outlines);
    // normals, UVs and texture layers are dropped once on the GPU, fabric batch colours in batchMesh.
    if (!tile.v1) for (const name of ['normal', 'uv', 'fabricLayer']) made.getAttribute(name)?.onUpload(releaseArray);
    if (!tile.v1 && leanTiles) made.getAttribute('color')?.onUpload(releaseArray);
    return made;
  };
  for (const item of computed.items) {
    yield;
    if (item.type === 'mesh') {
      const mesh = new THREE.Mesh(geometry(item.geometry), material(item.material));
      if (item.castShadow) mesh.castShadow = true;
      if (item.receiveShadow) mesh.receiveShadow = true;
      if (item.visible === false) mesh.visible = false;
      const user = item.user ?? {};
      // HLOD's material merge drops the feature list. Keep the distinction from terrain for the opening scan.
      if (tile.parent && !item.list && /^(landmark$|landmarkFinish:|shell:|status:)/.test(item.material)) {
        mesh.userData.mergedBuilding = true;
      }
      if (item.architecture >= 0) mesh.userData.architecture = tile.architecture[item.architecture];
      if (item.feature >= 0) mesh.userData.feature = resolve(item.feature);
      if (item.span) {
        const {ends,refs} = item.span;
        mesh.userData.featureAt = hit => resolve(refs[entryIndexAt(ends,hit.faceIndex)]);
      }
      if (item.material === 'tile:landcover') {
        const parcels = [...(tile.land_cover ?? [])].reverse();
        const frame = tileFrame(tile,info);
        mesh.userData.featureAt = hit => {
          const [x,y] = frame.unproject(hit.point.x-ox,hit.point.z-oz);
          return parcels.find(f => (f.geometry.type === 'Polygon' ? [f.geometry.coordinates] : f.geometry.coordinates)
            .some(rings => pointInRings(x,y,rings)));
        };
      }
      if (!item.list && (mesh.userData.feature || mesh.userData.featureAt)) surfaces.push(mesh);
      installArchitecturalLight(mesh,mesh.userData.feature);
      if (user.lightingReceiver) mesh.userData.lightingReceiver = user.lightingReceiver;
      if (user.waterColor) mesh.userData.waterColor = mesh.material.color.clone();
      if ('modeledRoof' in user) mesh.userData.modeledRoof = user.modeledRoof;
      if ('assumed' in user) mesh.userData.assumed = user.assumed;
      group.add(mesh);
      lists[item.list]?.push(mesh);
    } else if (item.type === 'batch') {
      const made = geometry(item.geometry);
      const layers = made.getAttribute('fabricLayer');
      if (layers) remapLayers(layers, item.material === 'fabric:roof' ? roofLayers : facadeLayers);
      const mesh = batchMesh({
        geometry: made, material: material(item.material), heightMaterial: item.heightMaterial ? material(item.heightMaterial) : null,
        heightColors: item.heightColors && !leanTiles ? new THREE.BufferAttribute(item.heightColors, 3) : null, onUpload: tile.v1 ? null : releaseArray,
        assumed: item.assumed, receiveShadow: item.receiveShadow, role: item.role,
        entries: Array.from(item.entries, index => entries[index]), ends: item.ends, vertexEnds: item.vertexEnds,
      });
      if (item.material === 'fabric:wall') {
        if (nightLook.profiles) noteHousing(mesh.userData.entries.map(entry => entry.feature));
        addWindowAttributes(made,mesh.userData.entries,item.ends,item.vertexEnds);
      }
      group.add(mesh);
      lists.buildings.push(mesh);
    } else if (item.type === 'landmarks') {
      // Landmark batches keep every attribute on the CPU: the selection highlight copies the selected
      // landmark's ranges (normals and finish UVs included) from them (architecture.js highlightLandmarks).
      const made = unpackGeometry(item.geometry);
      own.geometries.push(made);
      const mesh = landmarkBatchMesh({...item, geometry: made, material: material(item.material),
        entries: Array.from(item.entries, index => landmarkEntries[index])});
      group.add(mesh);
      // Tiered batches draw a prefix of their index far away (tiles.js updateLandmarkDetail).
      if (item.tierEnds) tieredLandmarks.push(mesh);
      lists[item.list]?.push(mesh);
    } else if (item.type === 'street') {
      const street = unpackStreet(computed.street, resolve);
      for (const surface of street.surfaces) {
        own.geometries.push(surface.geometry);
        if (!tile.v1) for (const name of ['normal', 'uv', 'color']) surface.geometry.getAttribute(name)?.onUpload(releaseArray);
      }
      streetSpace = makeStreetSpace(street, {material: shared.streetMaterials('main'), geometry: shared.streetGeometry});
      group.add(streetSpace);
    } else if (item.type === 'vegetation') {
      if (!globalThis.__bisect?.has('noVegetation')) {
        vegetation = yield* streamedVegetation(computed.vegetation, resolve, shared.vegetation());
      }
      if (vegetation) group.add(vegetation.vegetation);
    } else if (item.type === 'deck') {
      const deck = computed.decks[item.index];
      const copies = new Map();
      const copy = feature => {
        if (!copies.has(feature)) copies.set(feature, deckWay(feature));
        return copies.get(feature);
      };
      const street = unpackStreet(deck.street, resolve, copy);
      for (const surface of street.surfaces) {
        own.geometries.push(surface.geometry);
        if (!tile.v1) for (const name of ['normal', 'uv', 'color']) surface.geometry.getAttribute(name)?.onUpload(releaseArray);
      }
      const surface = makeStreetSpace(street, {material: shared.streetMaterials('deck:' + deck.id), geometry: shared.streetGeometry});
      if (deck.blind) {
        surface.visible = false;
        group.add(surface);
        lists.blind.push(surface);
      } else {
        streetSpace.add(surface);
      }
      lightingDecks.push({id: deck.id, group: surface});
    }
  }
  yield FABRIC;
  // Everything built here is placed once: compose local matrices now instead of every frame and
  // compute bounds at build time (docs/MUNICIPAL.md). Vegetation LOD meshes added later keep defaults.
  for (const child of group.children) {
    child.traverse(object => {
      if (object.geometry && !object.geometry.boundingSphere) object.geometry.computeBoundingSphere();
      if (!object.matrixAutoUpdate) return;
      object.matrixAutoUpdate = false;
      object.updateMatrix();
    });
  }
  group.updateMatrixWorld(true);
  const buildings = lists.buildings, detailedGeography = lists.detailed, blindDecks = lists.blind;
  // Deck profiles are closures; the main thread rebuilds them from the same features (cheap, no geometry).
  const decks = computeTile(tile, info, {decksOnly: true});
  const local = fn => offsetBy(fn, ox, oz);
  const world = map => ox || oz ? new Map([...map].map(([id, fn]) => [id, local(fn)])) : map;
  const stopFrames = new Map([...streetSpace.userData.stopFrames].map(([id, frame]) => [id, ox || oz
    ? {...frame, x: frame.x + ox, z: frame.z + oz, signX: frame.signX + ox, signZ: frame.signZ + oz} : frame]));
  const bounds = new THREE.Box3();
  if (computed.bounds) {
    bounds.min.fromArray(computed.bounds, 0).add(group.position);
    bounds.max.fromArray(computed.bounds, 3).add(group.position);
  }
  const buildingFeatures = [...new Set(buildings.flatMap(mesh => mesh.userData.entries?.map(entry => entry.feature) ?? [mesh.userData.feature]))].filter(Boolean);
  timings.make = performance.now() - started;
  return {
    group, origin: [ox, oz], frame: computed.frame,
    trafficRoads: tile.parent ? [] : (tile.geography??[]).filter(f=>f.properties.kind==='signal' || f.properties.motorDirections?.some(Boolean)),
    selectables: [...buildings, ...detailedGeography, ...surfaces],
    buildingBatches: buildings, buildingFeatures, tieredLandmarks,
    counts: computed.counts, bounds,
    elevation: ox || oz ? local(decks.elevation) : decks.elevation,
    localElevation: decks.elevation,
    hasTerrain: computed.hasTerrain,
    streetSpace, streetMeshes: streetSpace.children, stopFrames, adPaving: new Map(computed.adPaving),
    setNight: night => streetSpace.userData.setNight(night),
    vegetation: vegetation?.vegetation, updateVegetation: vegetation?.updateVegetation, pickVegetation: vegetation?.pickVegetation,
    setStreetBlind: streetBlind({detailedGeography, streetSpace, blindDecks}),
    roadDecks: world(decks.roadDecks), monumentDecks: world(decks.monumentDecks),
    localRoadDecks: decks.roadDecks, localMonumentDecks: decks.monumentDecks,
    lightingDecks, detailedGeography, blindDecks,
    buildingOutlines(feature) {
      const outlines = featureOutlineGeometries(buildings, feature);
      if (ox || oz) for (const outline of outlines) outline.translate(ox, 0, oz);
      return outlines;
    },
    timings,
    dispose() {
      if (!globalThis.__bisect?.has('keepVegHooks')) vegetation?.detach?.();  // keepVegHooks: the old behaviour, to compare
      group.removeFromParent();
      group.traverse(object => {
        if (object.isInstancedMesh) object.dispose();
      });
      for (const made of own.geometries) made.dispose();
      for (const made of own.materials) {
        made.map?.dispose();
        made.dispose();
      }
      own.geometries.length = own.materials.length = 0;
    },
  };
}

// Compute and make on the calling thread. Used by geometryFor and when workers are unavailable.
export function buildTileSync(tile, shared, info = tile.v1 ? tileInfo(tile.manifest) : shared.info) {
  const t0 = performance.now();
  const computed = computeTile(tile, info);
  const timings = {compute: performance.now() - t0};
  return makeTile(computed, tile, shared, {info, timings});
}

// Version 1 entry point (geometry.js geometryFor): the scene as one tile, meshes added straight to `scene`
// in the order and with the fields the viewer always had.
export function geometryFor(data, scene) {
  const tile = wrapV1(data);
  const shared = createSharedResources(tile.manifest);
  const result = buildTileSync(tile, shared);
  for (const child of [...result.group.children]) scene.add(child);
  const {project, width, depth} = projectV1(data.bbox);
  return {
    buildings: result.buildingBatches, buildingOutlines: result.buildingOutlines, lightingDecks: result.lightingDecks,
    roadDecks: result.roadDecks, monumentDecks: result.monumentDecks, streetSpace: result.streetSpace,
    vegetation: result.vegetation, updateVegetation: result.updateVegetation, pickVegetation: result.pickVegetation,
    detailedGeography: result.detailedGeography, streetFeatureForHit: hit => hit.object.userData.featureAt?.(hit),
    setStreetBlind: result.setStreetBlind, selectables: result.selectables, elevation: result.elevation,
    hasTerrain: result.hasTerrain, project, width, depth, timings: result.timings,
  };
}

function projectV1([west, south, east, north]) {
  const originLon = (west + east) / 2;
  const originLat = (south + north) / 2;
  const metresLat = 111132;
  const metresLon = 111320 * Math.cos(originLat * Math.PI / 180);
  return {
    project: ([lon, lat]) => [ (lon - originLon) * metresLon, (originLat - lat) * metresLat ],
    width: (east - west) * metresLon,
    depth: (north - south) * metresLat,
  };
}

// A forest can have over 100,000 four-field picking records. Only compact
// ordinary trees for worker messages. Baked files and other metadata keep
// the original rows. Each index pair is an ID end offset and a leaf number.
export function packTreeStubs(rows, transfers) {
  if (!rows?.length) return rows;
  const leaves = new Map(), ids = new Array(rows.length);
  const index = new Uint32Array(2 * rows.length);
  let end = 0;
  for (let i = 0; i < rows.length; i++) {
    const [id, kind, leaf, light] = rows[i];
    if (typeof id !== 'string' || kind !== 'tree' || light != null) return rows;
    if (!leaves.has(leaf)) leaves.set(leaf, leaves.size);
    ids[i] = id;
    end += id.length;
    index[2 * i] = end;
    index[2 * i + 1] = leaves.get(leaf);
  }
  transfers.add(index.buffer);
  return {ids: ids.join(''), leaves: [...leaves.keys()], index};
}

function unpackTreeStubs({ids, leaves, index}) {
  const trees = new Array(index.length / 2);
  let start = 0;
  for (let i = 0; i < trees.length; i++) {
    const end = index[2 * i];
    trees[i] = {id: ids.slice(start, end), inspectionLeaf: leaves[index[2 * i + 1]], properties: {kind: 'tree'}};
    start = end;
  }
  return trees;
}

export function makeParent(computed, slim, shared, info, timings = {}, maker = makeTile) {
  const stubs = list => list?.map(([id,kind,inspectionLeaf,buildingLight]) => ({
    id, inspectionLeaf, properties: {...(kind && {kind}),...(buildingLight && {buildingLight})},
  })) ?? null;
  const tile = {
    version: 3, level: slim.level, column: slim.column, row: slim.row, bbox: slim.bbox, parent: true,
    buildings: stubs(slim.ids.buildings) ?? [], geography: stubs(slim.ids.geography) ?? [],
    context: stubs(slim.ids.context) ?? [],
    vegetation: slim.ids.vegetation?.index ? unpackTreeStubs(slim.ids.vegetation) : stubs(slim.ids.vegetation),
    architecture: slim.architecture, land_cover: [], terrain: null, terrainMosaic: slim.terrainMosaic,
  };
  const made = maker(computed, tile, shared, {info, timings});
  return made.then ? made.then(result => finishParent(result, computed, slim, info)) : finishParent(made, computed, slim, info);
}

function finishParent(result, computed, slim, info) {
  result.level = slim.level;
  result.dropBelow = info.dropBelow;
  // The worker's light field (local rect) placed in world coordinates, for tile-lighting.js.
  if (computed.lightField) {
    const [x, z, w, d] = computed.lightField.rect;
    result.lightField = {...computed.lightField, rect: [x + result.group.position.x, z + result.group.position.z, w, d]};
  }
  result.pickable = false;
  // What tile-lighting.js reads from a record's render data: the merged lamps and deck outlines.
  result.render = {street_lighting: slim.street_lighting, street_lighting_context: slim.street_lighting_context,
    geography: slim.deckOutlines, context: []};
  return result;
}

function abortError() {
  return new DOMException('Tile build aborted', 'AbortError');
}

// Generator version of baked HLOD parents (docs/MUNICIPAL.md): compiled in by vite.config.js from the
// source of the modules that make a parent (game/scripts/lib/generator-hash.mjs). Null where it was not compiled
// in (Node tests, the Vite dev server): every parent is then built at runtime.
export const GENERATOR = typeof __TILE_GENERATOR__ === 'string' ? __TILE_GENERATOR__ : null;

// Whether this viewer may use the manifest's baked parents; warns once when a bundle has baked parents of
// another generator (they would show geometry of other code, so they are ignored and built at runtime).
export function bakedParents(manifest, generator = GENERATOR) {
  const hlod = manifest?.hlod;
  if (!hlod?.parents) return false;
  if (generator && hlod.generator === generator && hlod.format === BAKE_FORMAT) return true;
  // The dev server compiles no generator in (vite.config.js): expected there, so not a warning.
  (generator ? console.warn : console.info)(`Baked HLOD parents not used: made by generator ${hlod.generator} (format `
    + `${hlod.format}), this viewer is ${generator ?? 'not built with one'} (format ${BAKE_FORMAT}); parents are built at runtime.`);
  return false;
}

// The download worker (parent-fetch-worker.js) of the next tile builder, started by warmTileDownloads before the
// manifest arrives, so the opening view's first tile requests do not wait for the worker's script (R8).
let warmFetchWorker = null;
const fetchWorker = () => new Worker(new URL('./parent-fetch-worker.js', import.meta.url), {type: 'module'});
export function warmTileDownloads() {
  if (!warmFetchWorker && typeof Worker !== 'undefined') warmFetchWorker = fetchWorker();
}

export function workerCount() {
  const cores = globalThis.navigator?.hardwareConcurrency ?? 2;
  return Math.max(1, Math.min(4, cores - 1));
}

// Builder with a pool of min(4, hardwareConcurrency - 1) workers. build(render, {signal}) resolves to a
// TileResult; a job aborted while queued never runs, one aborted while running is dropped when it returns.
// Without Worker support (or with {workers: 0}) tiles are computed inline, one per task.
// recycleParentWorkers: a worker that has returned a runtime parent is terminated and replaced at once. Merging a
// parent leaves 160–580 MB of garbage in the worker's heap until its collector runs, and the next parent could
// start on top of it (REPORT.md sections 22 and 26); a fresh worker gives that memory back at once. The
// replacement loads its script while the other workers build (about 0.8 s on a phone-class CPU).
export function createTileBuilder({manifest = {}, shared = createSharedResources(manifest), workers: poolSize = workerCount(), assemblyFrame,
  generator = GENERATOR, prefetchConcurrency = 16, recycleParentWorkers = false, recycleEvery = 0} = {}) {
  const useWorkers = poolSize > 0 && typeof Worker !== 'undefined';
  const useBaked = bakedParents(manifest, generator);
  // The offline builder uses full resolution tiles and no per-landmark
  // lighting overrides. Preserve those runtime variants when requested.
  const canUseBake = spec => useBaked && spec.baked && !leanTiles && !nightLook.profiles?.steadyLights;
  const pool = [];
  const queue = [];
  const stats = {recycled: 0};
  let nextId = 1;
  let disposed = false;
  // During continuous movement several completed workers can flood the
  // main thread with mesh assembly, even on a machine with spare cores.
  // Keep the pool warm. Resume the whole queue after the last camera move,
  // including when the viewer no longer requests animation frames.
  let movingUntil = 0, resumeTimer;
  const moving = () => performance.now() < movingUntil;
  const pause = assemblyPause(moving, assemblyFrame);
  const assemble = (computed, tile, resources, options) => makeTileAsync(computed, tile, resources, options, pause, moving);
  function cameraMoved() {
    if (!useWorkers || disposed) return;
    movingUntil = performance.now() + 180;
    if (poolSize > 2 && resumeTimer == null) resumeTimer = setTimeout(resume, 180);
  }
  function resume() {
    const remaining = movingUntil - performance.now();
    if (remaining > 0) { resumeTimer = setTimeout(resume, Math.ceil(remaining)); return; }
    resumeTimer = null;
    pump();
  }
  // Inputs of runtime parents, downloaded ahead of their jobs (parent-prefetch.js); a parent job goes to a
  // worker once its inputs have arrived, with the bodies transferred.
  // The bodies are read in a worker of their own (parent-fetch-worker.js), not on the busy main thread.
  const fetchBody = useWorkers ? workerFetch(() => {
    const worker = warmFetchWorker ?? fetchWorker();
    warmFetchWorker = null;
    return worker;
  }) : null;
  const prefetcher = useWorkers ? createPrefetcher({fetch: fetchBody, concurrency: prefetchConcurrency, onReady: () => pump()}) : null;
  const inputsOf = parent => prefetcher && parent && !parent.baked ? parent.urls : null;
  function spawn() {
    const worker = new Worker(new URL('./tile-worker.js', import.meta.url), {type: 'module'});
    const slot = {worker, job: null};
    worker.onmessage = ({data}) => finish(slot, data);
    worker.onerror = event => {
      event.preventDefault?.();
      const job = slot.job;
      slot.job = null;
      worker.terminate();
      pool.splice(pool.indexOf(slot), 1);
      job?.reject(new Error(event.message || 'Tile worker failed'));
      pump();
    };
    pool.push(slot);
    return slot;
  }
  function pump() {
    while (queue.length && !disposed) {
      if (resumeTimer != null && pool.filter(slot => slot.job).length >= 2) return;
      let slot = pool.find(candidate => !candidate.job);
      if (!slot && pool.length < poolSize) slot = spawn();
      if (!slot) return;
      // The first job that can run now, leaves before parents (near tiles first, docs/MUNICIPAL.md R8): a
      // runtime parent waits for its prefetched inputs.
      const runnable = job => !inputsOf(job.parent) || prefetcher.ready(job.parent.urls);
      const leaf = queue.findIndex(job => !job.parent);
      const index = leaf >= 0 ? leaf : queue.findIndex(runnable);
      if (index < 0) return;
      const [job] = queue.splice(index, 1);
      clearTimeout(slot.idle);
      slot.job = job;
      job.posted = performance.now();
      job.onPosted?.(Boolean(job.parent?.baked));
      if (job.bytes) {
        slot.worker.postMessage({id: job.id, bytes: job.bytes, info: job.info}, [job.bytes]);
        continue;
      }
      if (inputsOf(job.parent)) {
        const buffers = prefetcher.take(job.parent.urls);
        job.claimed = false;
        slot.worker.postMessage({id: job.id, parent: {...job.parent, buffers}, info: job.info}, buffers.filter(Boolean));
        continue;
      }
      slot.worker.postMessage(job.parent ? {id: job.id, parent: job.parent, info: job.info}
        : job.url ? {id: job.id, url: job.url, info: job.info} : {id: job.id, tile: job.tile, info: job.info});
    }
  }
  function claim(job) {
    const urls = inputsOf(job.parent);
    if (!urls) return;
    prefetcher.claim(urls);
    job.claimed = true;
  }
  function unclaim(job) {
    if (job.claimed) prefetcher.release(job.parent.urls);
    job.claimed = false;
  }
  function finish(slot, data) {
    const job = slot.job;
    slot.job = null;
    slot.jobs = (slot.jobs ?? 0) + 1;
    if ((recycleParentWorkers && job?.parent && !job.parent.baked && !data.notScene && !data.bakedFailed)
      || (recycleEvery && slot.jobs >= recycleEvery && !data.notScene && !data.bakedFailed)) {
      slot.worker.terminate();
      pool.splice(pool.indexOf(slot), 1);
      stats.recycled++;
      if (!disposed && pool.length < poolSize && !recycleEvery) spawn();
    } else if (recycleEvery) {
      // A phone can sit on the same view for minutes. Release temporary
      // triangulation and raster heaps even after a short burst of builds.
      slot.idle = setTimeout(() => {
        if (disposed || slot.job || !pool.includes(slot)) return;
        slot.worker.terminate();
        pool.splice(pool.indexOf(slot), 1);
        stats.recycled++;
      }, 2500);
    }
    pump();
    if (!job || job.id !== data.id) return;
    if (job.signal?.aborted || disposed) {
      job.signal?.removeEventListener('abort', job.onAbort);
      return job.reject(abortError());
    }
    // The URL did not hold a version 1 scene (e.g. a street scene built from the atlas): send the tile.
    if (data.notScene && job.url) {
      job.url = null;
      queue.unshift(job);
      pump();
      return;
    }
    // A baked parent could not be used (missing file, another generator): build it from its leaves.
    if (data.bakedFailed && job.parent?.baked) {
      console.warn(`Baked HLOD parent L${job.parent.level}:${job.parent.column},${job.parent.row} not used (${data.bakedFailed}); building it at runtime.`);
      job.parent = {...job.parent, baked: null};
      claim(job);
      queue.unshift(job);
      pump();
      return;
    }
    job.signal?.removeEventListener('abort', job.onAbort);
    if (data.error) return job.reject(new Error(data.error));
    try {
      const timings = {...data.timings, queued: job.posted - job.created, roundTrip: performance.now() - job.posted, done: performance.now()};
      // `before` (ordered streaming, screenshots): wait for the tiles requested earlier, so shared materials
      // and fabric layers are created in the same order on every run.
      const made = Promise.resolve(job.before?.()).then(async () => {
        if (data.slim || data.source == null) {
          if (moving()) await pause();
          if (job.signal?.aborted || disposed) throw abortError();
          if (data.slim) return makeParent(data.result, data.slim, shared, job.info, timings, assemble);
          return assemble(data.result, job.tile, shared, {info: job.info, timings});
        }
        // Give input a chance between message delivery, parsing and assembly.
        // Recheck after each yield so a cancelled leaf never starts the next step.
        await pause();
        if (job.signal?.aborted || disposed) throw abortError();
        const start = performance.now();
        const render = JSON.parse(data.source);
        data.source = null;
        if (performance.now() - start > 4) await pause();
        if (job.signal?.aborted || disposed) throw abortError();
        const result = await assemble(data.result, render, shared, {info: job.info, timings});
        result.render = render;
        return result;
      });
      made.then(job.resolve, job.reject);
    } catch (error) {
      job.reject(error);
    }
  }
  // `url`: where a version 1 scene came from. The worker then fetches and parses it itself instead of the
  // main thread structured-cloning the whole scene (about 80 ms for the pilot); references resolve against
  // the main thread's own parse, which has the same order.
  function build(render, {signal, url = null, bytes = null, before = null} = {}) {
    if (disposed) return Promise.reject(new Error('Tile builder disposed'));
    const tile = render?.version === 1 && !render.v1 ? wrapV1(render) : render;
    // `lean`: the worker skips data only Survey reads (height-mode colours); v1 scenes are Survey's.
    const info = tile?.v1 ? tileInfo(tile.manifest) : leanTiles ? {...shared.info, lean: true} : shared.info;
    if (signal?.aborted) return Promise.reject(abortError());
    if (!useWorkers) {
      return new Promise(resolve => setTimeout(resolve, 0)).then(async () => {
        if (info.roofTolerance > 0) await geometryReady();
        if (signal?.aborted) throw abortError();
        return buildTileSync(tile, shared, info);
      });
    }
    return new Promise((resolve, reject) => {
      const job = {id: nextId++, tile, info, signal, resolve, reject, created: performance.now(),
        url: tile?.v1 ? url : null, bytes: tile?.v1 ? null : bytes, before};
      job.onAbort = () => {
        const index = queue.indexOf(job);
        if (index >= 0) {
          queue.splice(index, 1);
          reject(abortError());
        }
      };
      signal?.addEventListener('abort', job.onAbort, {once: true});
      queue.push(job);
      pump();
    });
  }
  // HLOD parent (docs/MUNICIPAL.md): spec {urls, level, column, row, leaves, baked}. The leaves' render files
  // are downloaded ahead as raw bytes (prefetch) and transferred to the worker, which parses and merges them, so
  // the main thread neither parses nor clones them; with `baked` (the
  // URL of the parent's file from bake-parents.mjs, docs/MUNICIPAL.md) it decodes that file instead.
  // onPosted(baked): a runtime merge runs to completion once posted, but a
  // baked download can still be interrupted. A fallback reports its new mode.
  function buildParent(spec, {signal, before = null, onPosted = null} = {}) {
    if (disposed) return Promise.reject(new Error('Tile builder disposed'));
    if (signal?.aborted) return Promise.reject(abortError());
    const info = parentInfo(leanTiles ? {...shared.info, lean: true} : shared.info, spec);
    // A reviewed steady light needs its own feature when the worker merges a parent.
    if (nightLook.profiles?.steadyLights) info.steadyIds = new Set(Object.keys(nightLook.profiles.steadyLights));
    const baked = canUseBake(spec) ? {url: spec.baked, generator, key: spec.inputs, encoding: manifest.hlod.encoding ?? null} : null;
    const parent = {urls: spec.urls, level: spec.level, column: spec.column, row: spec.row, baked};
    if (!useWorkers) return buildParentInline(parent, info, signal);
    return new Promise((resolve, reject) => {
      const job = {id: nextId++, parent, info, signal, resolve, reject, created: performance.now(), before, onPosted};
      job.onAbort = () => {
        const index = queue.indexOf(job);
        if (index >= 0) {
          queue.splice(index, 1);
          unclaim(job);
          reject(abortError());
        } else if (job.parent.baked) {
          // Keep the slot occupied until the worker acknowledges this id.
          pool.find(slot => slot.job === job)?.worker.postMessage({cancel: job.id});
        }
      };
      claim(job);
      signal?.addEventListener('abort', job.onAbort, {once: true});
      queue.push(job);
      pump();
    });
  }
  async function buildParentInline(parent, info, signal) {
    const t0 = performance.now();
    let output = null;
    if (parent.baked) {
      try {
        const response = await fetch(parent.baked.url, {signal});
        if (!response.ok) throw new Error(`request failed (${response.status})`);
        const body = parent.baked.encoding === 'gzip' ? new Response(response.body.pipeThrough(new DecompressionStream('gzip'))) : response;
        output = (await decodeBaked(await body.arrayBuffer(), {generator, key: parent.baked.key})).value;
      } catch (error) {
        if (signal?.aborted) throw abortError();
        console.warn(`Baked HLOD parent L${parent.level}:${parent.column},${parent.row} not used (${error.message}); building it at runtime.`);
      }
    }
    if (!output) {
      const children = await Promise.all(parent.urls.map(url => fetch(url).then(response => response.json())));
      if (signal?.aborted) throw abortError();
      output = parentOutput(children, parent, info);
    }
    if (signal?.aborted) throw abortError();
    if (output.result.landCover && typeof document !== 'undefined') output.result.landCover.raster = parcelRaster(output.parcels, output.result.landCover);
    indexOutput(output.result, info);
    return makeParent(output.result, output.slim, shared, info, {compute: performance.now() - t0});
  }
  // HLOD parents wanted now, nearest first ([{urls, baked}], as for buildParent): download the inputs of the
  // runtime ones in that order, ahead of their jobs (parent-prefetch.js). `keep`: render files of leaves about to
  // load, kept if already prefetched so the leaf adopts them (adoptPrefetched) instead of downloading again.
  // `lead`: leaf render files downloaded before the parent inputs, for leaves to adopt (start-up, R8).
  function prefetch(parents, {keep = [], lead = []} = {}) {
    if (!prefetcher || disposed) return;
    prefetcher.want(parents.filter(spec => !canUseBake(spec)).flatMap(spec => spec.urls), {keep, lead});
  }
  return {
    build,
    acceptsLeafBytes: useWorkers,
    cameraMoved,
    buildParent,
    prefetch,
    // Starts the worker pool before its first job (start-up, docs/MUNICIPAL.md R8), so the workers' scripts are
    // requested ahead of the opening view's tile files, which otherwise hold the browser's connections to the host
    // (up to six over HTTP/1.1) and delayed the first build by seconds.
    startWorkers() {
      while (useWorkers && !disposed && pool.length < poolSize) spawn();
    },
    // Start-up (docs/MUNICIPAL.md R8): parent inputs wait until `promise` settles (the base layer download), and
    // a promise for when the near leaves and those holds have downloaded (resolved at once without prefetching).
    holdPrefetch(promise) { prefetcher?.hold(promise); },
    prefetchGate: () => prefetcher ? prefetcher.gate() : Promise.resolve(),
    // Promise of a prefetched body (ArrayBuffer) not claimed by a parent job, or null.
    adoptPrefetched: url => prefetcher?.adopt(url) ?? null,
    // Prefetched bodies not yet handed to a worker (bytes) and downloads running.
    prefetchStats: () => ({bytes: prefetcher?.bytes ?? 0, loading: prefetcher?.loading ?? 0, entries: prefetcher?.size ?? 0}),
    shared,
    poolSize: useWorkers ? poolSize : 0,
    stats,
    get pending() {
      return queue.length + pool.filter(slot => slot.job).length;
    },
    dispose() {
      disposed = true;
      clearTimeout(resumeTimer);
      prefetcher?.clear();
      fetchBody?.dispose();
      for (const job of queue.splice(0)) job.reject(abortError());
      for (const slot of pool.splice(0)) {
        clearTimeout(slot.idle);
        slot.job?.reject(abortError());
        slot.worker.terminate();
      }
    },
  };
}
