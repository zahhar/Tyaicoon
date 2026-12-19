// Tile streaming for scene format version 3 (docs/MUNICIPAL.md and 2.5).
//
// Frames. The city frame is the equirectangular projection around `manifest.origin` (same formula as
// geometryFor). The world frame of the viewer is the city frame shifted so that the centre of the manifest
// bbox is at x = z = 0: overview camera, sun and shadow camera keep working unchanged, and a version 1 scene
// wrapped as one tile has world = its own geometryFor frame exactly.
//
// Pieces:
// - pure helpers (frames, wanted set, depth range, props merge, memory estimate), unit-tested in Node;
// - createTileManager: wanted set, nearest-first fetching (at most 6 at a time), cancellation, eviction;
// - createTileModel: one model facade over the loaded tiles with the interface main.js used for v1;
// - wrapScene: a version 1 scene as a manifest with one in-memory tile.
// Tiles are built by game/src/tile-build.js (workers); this module never creates geometry itself.

import * as THREE from 'three';
import {measureStream} from './perf.js';
import {createSharedResources, createTileBuilder, wrapV1} from './tile-build.js';
export {warmTileDownloads} from './tile-build.js';
import {createTileLighting} from './tile-lighting.js';
import {createOutdoorAdvertising} from './outdoor-advertising.js';
import {createBusinessSigns, signsMode} from './business-signs.js';
import {phoneUploads, geometryUploader, needsTextureUpload, requestFrame, setUploadRenderer, SLICE_BYTES, textureUploader} from './gpu-upload.js';
import {buildQuadtree, nodeKey, pixelScale, selectNodes} from './hlod.js';
import {startScan} from './building-scan.js';
import {FADE_SECONDS, installFade, setFading} from './hlod-fade.js';

export const METRES_LAT = 111132;
export const METRES_LON_EQUATOR = 111320;
export const FEATURE_SECTIONS = ['buildings', 'geography', 'vegetation', 'land_cover', 'street_lighting', 'outdoor_advertising'];
// Vertical extent assumed for a tile that is not built yet (metres relative to the datum). Generous on
// purpose: a tile wrongly judged invisible would never load.
export const UNBUILT_Y = [-200, 500];

// ------------------------------------------------------------------------------------------------ frames

export function cityFrame(origin) {
  const [lon0, lat0] = origin;
  const metresLon = METRES_LON_EQUATOR * Math.cos(lat0 * Math.PI / 180);
  return {
    lon0, lat0, metresLon,
    project: ([lon, lat]) => [(lon - lon0) * metresLon, (lat0 - lat) * METRES_LAT],
    unproject: (x, z) => [lon0 + x / metresLon, lat0 - z / METRES_LAT],
  };
}

// World frame for a manifest: city frame minus the projected bbox centre.
export function sceneFrame(manifest) {
  const [west, south, east, north] = manifest.bbox;
  const origin = manifest.origin ?? [(west + east) / 2, (south + north) / 2];
  const city = cityFrame(origin);
  const [cx, cz] = city.project([(west + east) / 2, (south + north) / 2]);
  return {
    city, center: [cx, cz],
    project: point => { const [x, z] = city.project(point); return [x - cx, z - cz]; },
    unproject: (x, z) => city.unproject(x + cx, z + cz),
    width: (east - west) * city.metresLon,
    depth: (north - south) * METRES_LAT,
    tileSize: manifest.tile_size_m ?? null,
  };
}

export const tileKey = (column, row) => `${column},${row}`;

// The camera can sit across a tile boundary from the landmark. Both tiles supply
// the slope in the first shot. Use the same projection as the game camera.
export function openingTiles(frame, shot, portrait) {
  if (!shot || !frame.tileSize) return [];
  const {landmark, study} = shot;
  const [x,z] = frame.city.project([landmark.lon, landmark.lat]);
  const angle = study.bearing * Math.PI / 180;
  const distance = study.distance * landmark.height_m * (portrait ? 1.09 : 1);
  const cell = (a,b) => tileKey(Math.floor(a / frame.tileSize), Math.floor(b / frame.tileSize));
  return [...new Set([cell(x,z), cell(x + distance*Math.sin(angle), z - distance*Math.cos(angle))])];
}

// World-space [x0, z0, x1, z1] of a manifest tile entry.
export function tileSquare(frame, entry) {
  if (frame.tileSize && Number.isFinite(entry.column) && Number.isFinite(entry.row)) {
    const size = frame.tileSize;
    const [cx, cz] = frame.center;
    return [entry.column * size - cx, entry.row * size - cz, (entry.column + 1) * size - cx, (entry.row + 1) * size - cz];
  }
  const [west, south, east, north] = entry.bbox;
  const [x0, z0] = frame.project([west, north]);
  const [x1, z1] = frame.project([east, south]);
  return [x0, z0, x1, z1];
}

// ------------------------------------------------------------------------------------------------ wanted set

// tiles: [{key, column, row, box: THREE.Box3 (world)}]. Returns wanted keys, nearest to the target first.
// Wanted = intersects the frustum and lies within loadRadius of the eye, plus one ring of tiles around the
// tile under the camera target, plus `required` keys.
export function selectWanted({tiles, frustum, eye, target, loadRadius, targetCell = null, required = []}) {
  const picked = new Map();
  const flat = new THREE.Vector3();
  for (const tile of tiles) {
    const ring = targetCell && Math.abs(tile.column - targetCell[0]) <= 1 && Math.abs(tile.row - targetCell[1]) <= 1;
    const visible = !ring && tile.box.distanceToPoint(eye) <= loadRadius && frustum.intersectsBox(tile.box);
    if (ring || visible || required.includes(tile.key)) {
      flat.set(THREE.MathUtils.clamp(target.x, tile.box.min.x, tile.box.max.x), 0,
        THREE.MathUtils.clamp(target.z, tile.box.min.z, tile.box.max.z));
      picked.set(tile.key, Math.hypot(flat.x - target.x, flat.z - target.z));
    }
  }
  return [...picked].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1)).map(([key]) => key);
}

// Depth range (2.5): near from the height above ground, far from the farthest corner of the wanted tiles.
export function nearPlane(heightAboveGround) {
  return Math.max(0.5, 0.02 * (Number.isFinite(heightAboveGround) ? heightAboveGround : 0));
}

const corner = new THREE.Vector3();
export function farPlane(eye, boxes, minimum = 100) {
  let far = 0;
  for (const box of boxes) {
    if (box.isEmpty()) continue;
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
      far = Math.max(far, corner.distanceTo(eye));
    }
  }
  return Math.max(minimum, far * 1.02);
}

// ------------------------------------------------------------------------------------------------ properties

// Inverse of the exporter split (harness/scene_tiles.py merge / merge_feature).
export function mergeRecord(render, rest) {
  const result = {...render};
  for (const [key, item] of Object.entries(rest ?? {})) {
    const own = result[key];
    result[key] = own && typeof own === 'object' && !Array.isArray(own) && item && typeof item === 'object' && !Array.isArray(item)
      ? mergeRecord(own, item) : item;
  }
  return result;
}

export function mergeFeature(render, rest) {
  const feature = {};
  for (const [key, value] of Object.entries(render)) if (!['properties', 'context', 'order'].includes(key)) feature[key] = value;
  for (const [key, value] of Object.entries(rest ?? {})) if (key !== 'properties' && key !== 'no_properties') feature[key] = value;
  if (!rest?.no_properties) feature.properties = mergeRecord(render.properties ?? {}, rest?.properties ?? {});
  return feature;
}

// Properties record of a feature id in a tile properties file.
export function propsRecord(props, id) {
  for (const section of FEATURE_SECTIONS) {
    const record = props?.[section]?.[id];
    if (record) return record;
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ memory

const textureBytes = texture => {
  const image = texture?.image;
  const width = image?.width ?? 0, height = image?.height ?? 0, depth = image?.depth ?? 1;
  return width * height * depth * 4 * (texture.generateMipmaps === false ? 1 : 4 / 3);
};

// GPU memory estimate for an object tree: geometry buffers plus textures; `shared` geometries, materials and
// textures (used by every tile) are not counted.
export function estimateBytes(root, shared = new Set()) {
  const seen = new Set();
  let bytes = 0;
  const array = attribute => {
    const data = attribute?.isInterleavedBufferAttribute ? attribute.data : attribute;
    if (!data?.array || seen.has(data)) return;
    seen.add(data);
    bytes += data.array.byteLength;
  };
  root?.traverse?.(object => {
    const geometry = object.geometry;
    if (geometry && !seen.has(geometry) && !shared.has(geometry)) {
      seen.add(geometry);
      for (const attribute of Object.values(geometry.attributes)) array(attribute);
      array(geometry.index);
    }
    if (object.isInstancedMesh) { array(object.instanceMatrix); array(object.instanceColor); }
    for (const material of [object.material].flat()) {
      if (!material || shared.has(material)) continue;
      for (const value of Object.values(material)) {
        if (value?.isTexture && !seen.has(value) && !shared.has(value)) { seen.add(value); bytes += textureBytes(value); }
      }
    }
  });
  return bytes;
}

// JS heap held by a built tile (docs/MUNICIPAL.md, R1). performance.memory counts typed-array backing
// stores, and a tile keeps several the GPU estimate does not see, or sees at another size: positions and
// indices (picking, outlines), fabric colours before upload (batchMesh), texture data not yet released,
// pick BVHs (built later in idle time, so estimated from the triangle count), plus JS objects measured
// once with heap snapshots: about 2 kB per tree (records, matrices, colours, per-part arrays) and up to
// 3 bytes per byte of a parsed render file (1.2-3.3x for the Tyaicoon and pilot tiles).
export const HEAP_PER_TREE = 2048;
export const HEAP_PER_RENDER_BYTE = 3;
// A tile's cost before it is built (the ceiling, phones): max(GPU, heap) per byte of its render file, measured on
// the phone page through two districts (docs/evidence/ux-mobile/REPORT.md section 13): leaves 9–42, median
// 18.5; runtime parents 8–19 per byte of their leaves' files, median 11. A tile built before costs what it cost.
export const LEAF_COST_PER_FILE_BYTE = 20;
export const PARENT_COST_PER_LEAF_FILE_BYTE = 12;
// A runtime parent costs a fixed part (mostly its ground texture before upload) plus a part per byte of its leaves'
// files, per level: the upper envelope of every parent of the Tyaicoon bundle built on the phone page (`low`, 420 × 746,
// DPR 3; REPORT.md section 35), at its cost when built: 112 L1 at 19–91 MB, 40 L2 at 34–150 MB. The fixed part is
// mostly the ground texture (about 24 MB with mipmaps at 2176 × 2176). The cost per file byte alone ran from 5 to
// 450, so the flat 12 above predicted a central L2 at twice its cost (it never started under the ceiling) and an outer
// one at a fifth. Levels above the table use its highest level. game/scripts/check-parent-costs.mjs measures them
// again and fails when a parent costs more than its envelope.
export const PARENT_COST_BY_LEVEL = Object.freeze({
  1: Object.freeze({fixedBytes: 21 * 1048576, perFileByte: 9.0}),
  2: Object.freeze({fixedBytes: 38 * 1048576, perFileByte: 4.6}),
});
// Margin over the envelope, or over what this load measured: the envelope comes from one device and one bundle.
export const PARENT_COST_MARGIN = 1.25;
export function parentCostModel(level, fileBytes) {
  const levels = Object.keys(PARENT_COST_BY_LEVEL).map(Number);
  const model = PARENT_COST_BY_LEVEL[Math.min(Math.max(level, Math.min(...levels)), Math.max(...levels))];
  return model.fixedBytes + model.perFileByte * fileBytes;
}
const BVH_MIN_TRIANGLES = 256;  // pick-bvh.js MIN_TRIANGLES
const BVH_BYTES_PER_TRIANGLE = 17;  // indirect index (4) + nodes of 32 bytes for leaves of up to 10 triangles
export function heapBytes(result, {shared = new Set(), renderBytes = 0} = {}) {
  const seen = new Set();
  let bytes = 0;
  const add = array => {
    const buffer = array?.buffer;
    if (!buffer || typeof buffer.byteLength !== 'number' || seen.has(buffer)) return;
    seen.add(buffer);
    bytes += buffer.byteLength;
  };
  const picked = new Set([...(result?.selectables ?? []), ...(result?.streetMeshes ?? [])]);
  result?.group?.traverse?.(object => {
    const geometry = object.geometry;
    if (geometry && !shared.has(geometry)) {
      for (const attribute of Object.values(geometry.attributes)) add(attribute.isInterleavedBufferAttribute ? attribute.data.array : attribute.array);
      add(geometry.index?.array);
      const bvh = geometry.boundsTree;
      if (bvh) {
        for (const root of bvh._roots ?? []) {
          if (seen.has(root)) continue;
          seen.add(root);
          bytes += root.byteLength ?? 0;
        }
        add(bvh._indirectBuffer);
      } else if (picked.has(object) && !object.isInstancedMesh && !seen.has(geometry)) {
        const triangles = (geometry.index ? geometry.index.count : geometry.attributes.position?.count ?? 0) / 3;
        if (triangles >= BVH_MIN_TRIANGLES) bytes += triangles * BVH_BYTES_PER_TRIANGLE;
      }
      seen.add(geometry);
    }
    if (object.isInstancedMesh) { add(object.instanceMatrix?.array); add(object.instanceColor?.array); }
    for (const colors of Object.values(object.userData?.colorAttributes ?? {})) add(colors?.array);
    for (const material of [object.material].flat()) {
      if (!material || shared.has(material)) continue;
      for (const value of Object.values(material)) if (value?.isTexture && !shared.has(value)) add(value.image?.data);
    }
  });
  add(result?.lightField?.pixels);
  return bytes + HEAP_PER_TREE * (result?.counts?.trees ?? 0) + HEAP_PER_RENDER_BYTE * renderBytes;
}

// ------------------------------------------------------------------------------------------------ manager

const abortError = () => Object.assign(new Error('Tile load cancelled'), {name: 'AbortError'});

async function defaultFetchJson(url, signal) {
  const response = await fetch(url, {signal});
  if (!response.ok) throw new Error(`Tile request failed (${response.status}): ${url}`);
  return response.json();
}

// A street or building can extend well outside its owner cell. On a phone, merging a distant
// parent just to discover that it must immediately split can exhaust the page during a reload.
// Predict that split from the manifest at datum height. Keep the original frustum, priority and
// coverage boxes. Once measured, the actual 3D bounds always take precedence.
function parentContentBox(leaves, frame) {
  const box = new THREE.Box3();
  for (const {entry} of leaves) {
    const bounds = entry.content_bounds;
    if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) continue;
    const [west, south, east, north] = bounds;
    if (east < west || north < south) continue;
    const [x0, z0] = frame.project([west, north]), [x1, z1] = frame.project([east, south]);
    box.expandByPoint(new THREE.Vector3(x0, 0, z0));
    box.expandByPoint(new THREE.Vector3(x1, 0, z1));
  }
  return box.isEmpty() ? null : box;
}

// Two consistent updates distinguish translation from a tap, rotation or teleport.
// A speculative leaf may use spare capacity but never enters the visibility or ready sets.
export function flightLead(previous, target, time, frame) {
  const x = target.x, z = target.z;
  const dx = x - previous?.x, dz = z - previous?.z, dt = time - previous?.time;
  const distance = Math.hypot(dx, dz), size = frame.tileSize;
  const state = {x, z, time, dx, dz, keys: []};
  if (!size || !(dt > 0 && dt < 140) || distance > size * .5 || distance < 3 || distance / dt < .25) return state;
  const last = Math.hypot(previous.dx, previous.dz);
  if (!(last >= 3 && last < size * .5 && dx * previous.dx + dz * previous.dz > .92 * last * distance)) return state;
  const ahead = Math.min(size * 1.65, 360 * distance / dt);
  const cell = t => tileKey(Math.floor((x + frame.center[0] + t * dx) / size), Math.floor((z + frame.center[1] + t * dz) / size));
  const current = cell(0);
  for (const fraction of [.45, 1]) {
    const key = cell(fraction * ahead / distance);
    if (key !== current && !state.keys.includes(key)) state.keys.push(key);
  }
  return state;
}

// options: manifest, baseUrl (scene.json URL), builder ({build(render, {signal})}), parent (THREE.Object3D),
// budgetBytes (default 1 GB), maxFetches (6), fetchJson(url, signal), onChange(event), frame (sceneFrame).
export function createTileManager(options) {
  const {manifest, builder, parent, onChange = () => {}} = options;
  const frame = options.frame ?? sceneFrame(manifest);
  const fetchJson = options.fetchJson ?? defaultFetchJson;
  const maxFetches = options.maxFetches ?? 6;
  // Phones (device profile): parents above maxParentLevel are never selected, and at most maxParentBuilds
  // parents load at once (a parent build merges several leaves' render files in a worker: two at a time held
  // the inputs of both in memory together). Infinity on the desktop.
  const maxParentLevel = options.maxParentLevel ?? Infinity;
  // 'level' (default): a parent's cost from its level's measured envelope (PARENT_COST_BY_LEVEL); 'flat': the former
  // leaves' files × 12, to compare (?parentCost=flat).
  const parentCost = options.parentCost ?? 'level';
  const parentMeasures = new Map();
  const maxParentBuilds = options.maxParentBuilds ?? Infinity;
  // maxHeavyBuilds: at most this many heavy builds (a runtime parent, or a leaf predicted at heavyBuildBytes (16 MB) or
  // more) run at once. A worker holds about one more tile's worth of memory while it builds one (61–78 MB for the
  // 42–65 MB leaves of the old town), which no estimate sees, so phones build one heavy tile at a time.
  const maxHeavyBuilds = options.maxHeavyBuilds ?? Infinity;
  const heavyBuildBytes = options.heavyBuildBytes ?? 16 * 1024 ** 2;
  const startAllowanceBytes = options.startAllowanceBytes ?? 0;
  // ceilingMode 'mean' (the phone default): a tile being fetched or built counts at the mean cost of a built tile and
  // a tile starts while the load is below the ceiling, as before docs/evidence/ux-mobile/REPORT.md section 13. 'own':
  // it counts at its own predicted cost and starts only if that fits (plus startAllowanceBytes). 'own' kept the phone
  // further from its limit but held detailed tiles back on coarse stand-ins for two to three times as long.
  const ceilingMode = options.ceilingMode ?? 'mean';
  // minShowMs: a drawn tile that nothing replaces (no drawn ancestor or descendant) stays drawn at least this long,
  // so a tile at the edge of a passing view does not fade in and straight out again (a flash). 0 on the desktop.
  const minShowMs = options.minShowMs ?? 0;
  // releaseStandIns (on by default): a drawn stand-in (a coarser tile no longer wanted) gives way only when every
  // wanted tile under it is ready, and at the ceiling the last of them could wait for room the stand-in itself
  // holds until the camera moved (REPORT.md section 20: 11–39 s of plain boxes). A wanted tile under a drawn
  // stand-in may then start past the ceiling, one at a time, while the tiles left once the stand-ins go stay
  // within the overflow allowance (ceiling − budget) over the ceiling.
  const releaseStandIns = options.releaseStandIns ?? true;
  // countFirstWave (on by default): while nothing is built, the mean cost of a built tile is unknown and tiles in
  // flight counted nothing, so every wanted tile started at once (a `minimal` load: eight old-town leaves, 294 MB
  // against a 200 MB ceiling, REPORT.md section 26). Until the first tile is built they count at their own
  // predicted cost instead.
  const countFirstWave = options.countFirstWave ?? true;
  // ownCostParents (on by default): HLOD parents start only if they fit at their own predicted cost (fits).
  const ownCostParents = options.ownCostParents ?? true;
  // keepPostedMerges (on by default): a parent whose merge is in a worker is not cancelled (update()).
  const keepPostedMerges = options.keepPostedMerges ?? true;
  const prefetchHeldParents = options.prefetchHeldParents ?? false;
  // retryFailedMs: a tile whose fetch or build failed (a worker killed for memory, a dropped connection) is tried
  // once more after this long; a second failure leaves it to the base layer for the rest of the load.
  const retryFailedMs = options.retryFailedMs ?? 3000;
  // onEvent({type, key, ...}): tile starts, builds, unloads and ceiling holds, for the flight recorder.
  const onEvent = options.onEvent ?? null;
  let budgetBytes = options.budgetBytes ?? 1024 ** 3;
  // ceilingBytes: no new tile starts while the loaded tiles hold this much (device profile; Infinity never
  // stops). Wanted tiles are taken nearest first, so the far ones are left to the base layer. onLimited() is
  // called the first time the ceiling holds a wanted leaf back: a held HLOD parent leaves the base map in the
  // distance, which every phone load does, and is not worth a notice.
  const ceilingBytes = options.ceilingBytes ?? Infinity;
  const onLimited = options.onLimited ?? (() => {});
  const clock = options.now ?? (() => performance.now());
  const graceMs = options.graceMs ?? 3000;
  const ceilingGraceMs = options.ceilingGraceMs ?? 1500;  // floor for hidden tiles when wanted ones wait at the ceiling
  // keepRecentSelections (on by default): a hidden tile wanted in the last RECENT_MS is not evicted to make room for a
  // held tile. With the 1.5 s floor alone, a camera dragged back and forth at the ceiling unloaded leaves 0.1–2 s
  // before the selection wanted them again, and every round cost a fetch, a build, an upload and garbage on both
  // sides (REPORT.md section 31). A time bound, not a count of selections: a still camera makes no new selections,
  // and the held tile must still get its room once the place left behind is old enough.
  const keepRecentSelections = options.keepRecentSelections ?? true;
  const RECENT_MS = 6000;
  // A pan across a whole tile is different from a pinch or a change of heading.
  // Keep the ordinary reversal buffer for the latter. Under pressure, allow
  // hidden, unpinned tiles left behind on a long pan to make room sooner.
  const panDistance = options.panRelease ? manifest.tile_size_m : 0;
  let focusX, focusZ;
  function leftBehind(record) {
    return panDistance > 0 && (focusX - record.focusX) ** 2 + (focusZ - record.focusZ) ** 2 >= panDistance ** 2;
  }
  const panGraceMs = options.panRelease && !options.ordered && ceilingBytes<=220*1048576 ? 220 : 350;
  // Retain a short path of affordable focus cells for a rapid return. These
  // are ordinary cache entries, never pins. Visible work can reclaim them.
  const trail = new Map();
  const returnMs = 30000;
  function trackFocus(target, now) {
    const key = tileKey(Math.floor((target.x + frame.center[0]) / frame.tileSize),
      Math.floor((target.z + frame.center[1]) / frame.tileSize));
    trail.delete(key);
    trail.set(key, now);
    if (trail.size > 12) trail.delete(trail.keys().next().value);
  }
  function returnCells(now) {
    const cells = new Set();
    let remaining = budgetBytes / 2;
    for (const [key, time] of [...trail].reverse()) {
      const r = records.get(key);
      if (now - time >= returnMs || !r?.prepared || r.state !== 'built' || r.wanted || r.displayed ||
          r.bytes > Math.min(remaining, budgetBytes / 8)) continue;
      cells.add(r);
      remaining -= r.bytes;
    }
    return cells;
  }
  // Once a fast pan has crossed half a cell, let hidden side streets
  // yield before the path back. A rotation alone cannot trigger this.
  function sideGrace(r, now) {
    if (!lead?.keys.length || now - lead.time >= 180 || trail.has(r.key)) return Infinity;
    return (focusX - r.focusX) ** 2 + (focusZ - r.focusZ) ** 2 >= (panDistance / 2) ** 2 ? 180 : Infinity;
  }
  // Hidden overview parents can cost as much as several nearby cells.
  // Leave time for a quick pinch back before reclaiming their memory.
  // At overview distance also release hidden close cells after a zoom.
  // Pinned, visible and requested records never enter the candidate set.
  let overview = false;
  const overviewGrace = r => options.panRelease && !options.ordered && (r.entry.parent || overview) && r.prepared ? 1200 : Infinity;
  // unloadFactor: a tile neither wanted nor drawn farther than this times the load radius is unloaded at once.
  const unloadFactor = options.unloadFactor ?? 1.3;
  // idleUnloadMs: a built tile neither wanted nor drawn for this long is unloaded even under the budget
  // (device profile; Infinity keeps it until the budget or the distance unloads it). A tile that was never
  // drawn (wanted only by a passing camera, such as the provisional camera of the opening view) goes after
  // the grace period whatever the profile: keeping it longer saves nothing on screen.
  const idleUnloadMs = options.idleUnloadMs ?? Infinity;
  let nextReleaseAt = Infinity;
  const resolve = file => new URL(file, new URL(options.baseUrl ?? '.', globalThis.location?.href ?? 'http://localhost/')).href;
  const records = new Map();
  for (const entry of manifest.tiles ?? []) {
    const [x0, z0, x1, z1] = tileSquare(frame, entry);
    const box = new THREE.Box3(new THREE.Vector3(x0, UNBUILT_Y[0], z0), new THREE.Vector3(x1, UNBUILT_Y[1], z1));
    const key = tileKey(entry.column ?? 0, entry.row ?? 0);
    records.set(key, {key, entry, column: entry.column ?? 0, row: entry.row ?? 0, square: [x0, z0, x1, z1],
      defaultBox: box, box, state: 'idle', wanted: false, lastWanted: -Infinity, lastWantedAt: -Infinity, controller: null, result: null,
      bytes: 0, ids: null});
  }
  const single = records.size === 1;
  // HLOD (docs/MUNICIPAL.md): parent nodes of the tile quadtree are records too, built by
  // builder.buildParent from their leaves' files. `hlod: false` keeps the flat Phase 2 wanted set.
  const tree = !single && options.hlod !== false && builder.buildParent ? buildQuadtree(manifest.tiles ?? []) : null;
  if (tree) {
    for (const node of tree.values()) {
      if (!node.level) {
        records.get(node.key).node = node;
        continue;
      }
      const leaves = node.leaves.map(entry => records.get(nodeKey(0, entry.column ?? 0, entry.row ?? 0)));
      const box = new THREE.Box3();
      for (const leaf of leaves) box.union(leaf.defaultBox);
      const square = [box.min.x, box.min.z, box.max.x, box.max.z];
      records.set(node.key, {key: node.key, node, entry: {parent: true, level: node.level, column: node.column, row: node.row, leaves: node.leaves},
        contentBox: ceilingBytes < Infinity && node.level <= maxParentLevel && !globalThis.__bisect?.has('noContentBounds')
          ? parentContentBox(leaves, frame) : null,
        column: node.column, row: node.row, level: node.level, square, defaultBox: box, box: box.clone(), state: 'idle', wanted: false,
        lastWanted: -Infinity, lastWantedAt: -Infinity, controller: null, result: null, bytes: 0, ids: null});
    }
  }
  const ids = new Map();              // feature id / architecture target -> record (built tiles only)
  const featureOwners = new WeakMap();
  let detailsBytes = 0;
  const propsCache = new Map();       // props file -> Promise<props>
  const propsLoaded = new Map();      // props file -> props
  let wantedKeys = [], lead = null;
  let preview = null;
  const covered = record => preview && (record.entry.parent
    ? record.entry.leaves.every(preview.covers) : preview.covers(record.entry));
  let required = [];
  let inspectionLeaf = null;
  let inFlight = 0;
  // Keep the hot path proportional to the camera's working set. Loaded
  // records retain manifest order. Pending builds include speculative leads.
  const pendingBuilds = new Set();
  let loadedCache = null;
  let tick = 0;
  let waiters = [];
  let pinned = new Set();
  let lastLoadRadius = Infinity;
  let lastEye = new THREE.Vector3();
  const stats = {fetched: 0, built: 0, rebuilt: 0, rebuiltBytes: 0, rawHits: 0, rawEvicted: 0, cancelled: 0, evicted: 0, failed: 0, retried: 0, peakBytes: 0,
    limited: 0, limitedLeaf: false};
  const scratch = new THREE.PerspectiveCamera();
  const frustum = new THREE.Frustum();
  const matrix = new THREE.Matrix4();

  function totalBytes() {
    let sum = detailsBytes;
    for (const record of loaded()) sum += record.bytes;
    return sum;
  }

  const done = key => records.get(key).state === 'failed' || records.get(key).state === 'built' && records.get(key).prepared;
  // A parent not built in this load: the level's envelope with a margin. Once a parent of that level has been built,
  // the envelope is scaled by the largest measured/envelope ratio of the level (another device or bundle), and never
  // falls below the envelope itself. The envelope keeps the fixed part, so a small parent is never predicted at
  // its files' share alone.
  function predictedParentBytes(level, files) {
    const model = parentCostModel(level, files), measured = parentMeasures.get(level);
    return model * Math.max(1, measured?.scale ?? 1) * PARENT_COST_MARGIN;
  }
  function measureParent(record) {
    const files = (record.entry.leaves ?? []).reduce((sum, leaf) => sum + (leaf.bytes ?? 0), 0);
    const scale = record.bytes / parentCostModel(record.level, files);
    const measured = parentMeasures.get(record.level);
    parentMeasures.set(record.level, measured
      ? {scale: Math.max(measured.scale, scale), count: measured.count + 1}
      : {scale, count: 1});
  }
  // What a tile will cost once built: what it cost last time, else its render file times the measured ratio.
  function predictedBytes(record) {
    // A parent built before costs what it cost when it was built (before its upload released the CPU copies).
    if (record.entry.parent && parentCost === 'level' && record.peakBytes) return record.peakBytes;
    if (record.lastBytes) return record.lastBytes;
    const entry = record.entry;
    if (entry.parent) {
      const files = (entry.leaves ?? []).reduce((sum, leaf) => sum + (leaf.bytes ?? 0), 0);
      if (parentCost === 'level') return predictedParentBytes(record.level, files);
      if (files) return files * PARENT_COST_PER_LEAF_FILE_BYTE;
    } else if (entry.bytes) return entry.bytes * LEAF_COST_PER_FILE_BYTE;
    let built = 0, sum = 0;
    for (const other of loaded()) { built++; sum += other.bytes; }
    return built ? sum / built : 0;
  }
  // The drawn stand-in a wanted tile replaces: its nearest built ancestor that is drawn and no longer wanted.
  function standInOf(record) {
    for (let key = tree?.get(record.key)?.parent; key; key = tree.get(key).parent) {
      const other = records.get(key);
      if (other.state === 'built' && other.displayed && !other.wanted) return other;
    }
    return null;
  }
  // Whether a held tile may start to release a stand-in (releaseStandIns): only one such build at a time, and the
  // load without the stand-ins, with this tile, stays within the overflow allowance over the ceiling.
  function releases(record, load) {
    if (!releaseStandIns || !tree || !standInOf(record)) return false;
    const overflow = Math.max(0, ceilingBytes - budgetBytes);
    return load.total - load.standIns + load.pending + predictedBytes(record) <= ceilingBytes + overflow;
  }
  const heavy = record => Boolean(record.entry.parent) || predictedBytes(record) >= heavyBuildBytes;
  // A parent the ceiling holds back is not prefetched: its leaf files (20–50 MB on a phone) would wait in memory
  // until it may start. Once it may, its build claims the inputs and downloads them first (prefetchHeldParents
  // keeps the old behaviour, to compare).
  const prefetchable = record => prefetchHeldParents || record.state !== 'idle' || ceilingBytes === Infinity || fits(record);
  // What the ceiling holds: the built tiles, less the drawn stand-ins' allowance, plus every tile being fetched or
  // built, at the mean cost of a built tile ('mean') or at its own predicted cost ('own': an old-town leaf costs up
  // to three times the mean, so at the mean a build can start with no room for it).
  function ceilingLoad() {
    let standIns = 0, pending = 0, pendingCount = 0;
    const built = loaded();
    let total = detailsBytes;
    for (const record of built) {
      total += record.bytes;
      if (record.displayed && !record.wanted) standIns += record.bytes;
    }
    for (const record of pendingBuilds) {
      pendingCount++;
      if (ceilingMode === 'own' || (!built.length && countFirstWave)) pending += predictedBytes(record);
    }
    if (ceilingMode !== 'own' && built.length) pending = pendingCount * total / built.length;
    // Overflow allowance (as Cesium's maximumCacheOverflowBytes): a drawn stand-in is never evicted, but it goes
    // as soon as the wanted tile it stands for is built, so its bytes do not count against the ceiling, up to the
    // gap between the ceiling and the budget. Without it, stand-ins filling the ceiling would keep the tiles that
    // replace them from ever starting.
    const credit = Math.min(standIns, Math.max(0, ceilingBytes - budgetBytes));
    return {total, pending, credit, standIns, load: total - credit + pending};
  }
  // At the ceiling: what it holds reaches ceilingBytes. Always false without a ceiling.
  function atCeiling() {
    return ceilingBytes !== Infinity && ceilingLoad().load >= ceilingBytes;
  }
  // A tile starts only if it fits under the ceiling with its own predicted cost.
  // A tile starts if, at its own predicted cost, it overshoots the ceiling by no more than startAllowanceBytes:
  // requiring a whole fit (allowance 0) kept the phone well under its limit but made walks visibly slower.
  function fits(record) {
    if (ceilingBytes === Infinity) return true;
    // An HLOD parent fits at its own predicted cost even in 'mean' mode (ownCostParents): a runtime parent
    // merge holds two to four times its output in the worker until the merge ends, and in mean mode an L2
    // predicted at 160 MB could start at 303/320 MB in the first seconds of a phone load (REPORT.md section 26).
    if (ceilingMode !== 'own' && !(ownCostParents && record.entry.parent)) return ceilingLoad().load < ceilingBytes;
    // A parent gets no stand-in credit either: with a camera moved early, the drawn stand-ins' 77 MB let an L1
    // start at 337 MB built and reach 412 MB while it merged (REPORT.md section 27). Held under a drawn stand-in,
    // it may still start through the release rule (releases), one at a time.
    if (ownCostParents && record.entry.parent) {
      const load = ceilingLoad();
      // A second distant merge can consume the allowance needed when
      // zooming back in. Only reserve it once a nearer overview is in
      // view, over budget, with no unbuilt detail behind this request.
      let allowance = startAllowanceBytes;
      if (options.panRelease && !options.ordered && record.level >= 2 && load.total > budgetBytes &&
          wantedKeys.every(key => records.get(key).entry.parent || done(key))) {
        for (const key of wantedKeys) {
          const nearer = records.get(key);
          if (nearer === record) break;
          if (nearer.level >= 2 && nearer.displayed) { allowance = 0; break; }
        }
      }
      return load.total + load.pending + predictedBytes(record) <= ceilingBytes + allowance;
    }
    return ceilingLoad().load + predictedBytes(record) <= ceilingBytes + startAllowanceBytes;
  }
  // The ceiling holds the wanted set back: it is reached, or the nearest idle wanted tile does not fit.
  function full() {
    if (ceilingBytes === Infinity) return false;
    if (atCeiling()) return true;
    const next = wantedKeys.find(key => records.get(key).state === 'idle');
    return next !== undefined && !fits(records.get(next));
  }
  function isSettled() {
    // A tile held back by the ceiling counts as settled: it waits for room, not for the network.
    const held = full();
    return wantedKeys.every(key => done(key) || held && records.get(key).state === 'idle');
  }
  // The near part of the wanted set (docs/MUNICIPAL.md R8, playable): its leaves. HLOD parents, which stand for
  // farther ground, may still be loading; the base layer is drawn under them meanwhile (base-layer.js).
  function nearSettled() {
    const held = full();
    return wantedKeys.every(key => records.get(key).entry.parent || done(key) || held && records.get(key).state === 'idle');
  }
  // waiters: [{resolve, test}], each resolved once its test passes.
  function checkReady() {
    if (!waiters.length) return;
    const passed = waiters.filter(waiter => waiter.test());
    if (!passed.length) return;
    waiters = waiters.filter(waiter => !passed.includes(waiter));
    for (const waiter of passed) waiter.resolve();
  }
  const waitFor = test => test() ? Promise.resolve() : new Promise(resolveWaiter => waiters.push({resolve: resolveWaiter, test}));

  const sharedSet = () => (typeof options.shared === 'function' ? options.shared() : options.shared) ?? new Set();
  function measure(record) {
    const renderBytes = record.entry.parent ? 0 : record.entry.bytes ?? 0;
    record.heapBytes = heapBytes(record.result, {shared: sharedSet(), renderBytes});
    record.bytes = Math.max(record.gpuBytes ?? 0, record.heapBytes);
  }

  function indexIds(record, render) {
    record.ids = [];
    if (!render || render.version === 1) return;
    for (const section of FEATURE_SECTIONS) {
      for (const feature of render[section] ?? []) {
        if (feature.context || feature.id == null) continue;
        featureOwners.set(feature,record);
        ids.set(feature.id, record);
        record.ids.push(feature.id);
      }
    }
    for (const spec of render.architecture ?? []) {
      if (spec.target == null) continue;
      ids.set(spec.target, record);
      record.ids.push(spec.target);
    }
  }

  // ordered: tiles are attached in the order their loads started (nearest first), not in the order the
  // workers finish, so object ids, draw order and light painting repeat exactly (screenshots).
  let nextSeq = 0, released = 0;
  const finished = new Set(), turns = new Map();
  function release(seq) {
    finished.add(seq);
    while (finished.has(released)) {
      finished.delete(released);
      released++;
      turns.get(released)?.();
      turns.delete(released);
    }
  }
  const turn = seq => seq <= released ? Promise.resolve() : new Promise(resolveTurn => turns.set(seq, resolveTurn));

  // A parent's inputs: its leaves' render files, or the file baked at build time (docs/MUNICIPAL.md).
  function parentInputs(record) {
    return {urls: record.entry.leaves.map(entry => resolve(entry.file)),
      baked: manifest.hlod?.parents?.[record.key] ? resolve(manifest.hlod.parents[record.key].file) : null};
  }

  // A leaf's render file; one already downloaded (or downloading) as a parent input is taken from the builder.
  const textDecoder = new TextDecoder();
  // Raw bytes of recently loaded leaf files, kept up to rawCacheBytes (device profile), least recently used first out:
  // a camera walking the same ground released and fetched the same leaves again every pass (REPORT.md section 31).
  // Bounded per profile, so it does not grow with the city.
  const rawCache = new Map();
  let rawCacheUsed = 0;
  const rawCacheBytes = options.rawCacheBytes ?? 0;
  function keepRaw(url, buffer) {
    if (!rawCacheBytes || !buffer || buffer.byteLength > rawCacheBytes / 4) return;
    if (rawCache.has(url)) { rawCacheUsed -= rawCache.get(url).byteLength; rawCache.delete(url); }
    rawCache.set(url, buffer);
    rawCacheUsed += buffer.byteLength;
    for (const [key, old] of rawCache) {
      if (rawCacheUsed <= rawCacheBytes) break;
      rawCache.delete(key);
      rawCacheUsed -= old.byteLength;
      stats.rawEvicted++;
    }
  }
  function fetchLeaf(url, signal) {
    const cached = rawCache.get(url);
    if (cached) {
      rawCache.delete(url);
      rawCache.set(url, cached);  // most recently used
      stats.rawHits++;
      return Promise.resolve(JSON.parse(textDecoder.decode(cached)));
    }
    const adopted = builder.adoptPrefetched?.(url);
    if (adopted) return adopted.then(buffer => { keepRaw(url, buffer); return JSON.parse(textDecoder.decode(buffer)); }, () => fetchJson(url, signal));
    if (!rawCacheBytes || options.fetchJson) return fetchJson(url, signal);
    return fetch(url, {signal}).then(response => {
      if (!response.ok) throw new Error(`Tile request failed (${response.status}): ${url}`);
      return response.arrayBuffer();
    }).then(buffer => { keepRaw(url, buffer); return JSON.parse(textDecoder.decode(buffer)); });
  }

  // Only rank leaves already in the opening view. Do not expand its memory budget.
  let openingKeys = [];
  let leafHold = null;
  async function load(record) {
    const seq = options.ordered ? nextSeq++ : null;
    const started = performance.now();
    const controller = new AbortController();
    record.controller = controller;
    record.state = 'fetching';
    pendingBuilds.add(record);
    inFlight++;
    let fetching = true;
    try {
      // holdLeaves(): leaf downloads wait for a start-up hold (the opening view's massing, main.js) before they begin.
      if (leafHold && !openingKeys.includes(record.key) && !record.entry.parent && !record.entry.render) await leafHold;
      const render = record.entry.parent ? null : record.entry.render ?? await fetchLeaf(resolve(record.entry.file), controller.signal);
      stats.fetched++;
      inFlight--;
      fetching = false;
      if (controller.signal.aborted) throw abortError();
      pump();
      record.state = 'building';
      const result = record.entry.parent
        ? await builder.buildParent({...parentInputs(record), level: record.level,
          column: record.column, row: record.row, leaves: record.entry.leaves},
        {signal: controller.signal, before: seq !== null ? () => turn(seq) : null, onPosted: () => { record.merging = true; }})
        : await builder.build(render, {signal: controller.signal, entry: record.entry, key: record.key,
          url: manifest.wrapped && options.baseUrl ? resolve(options.baseUrl) : null, before: seq !== null ? () => turn(seq) : null});
      if (seq !== null) await turn(seq);
      if (controller.signal.aborted) {
        result?.dispose?.();
        throw abortError();
      }
      record.result = result;
      pendingBuilds.delete(record);
      record.state = 'built';
      record.prepared = !tree;  // an HLOD tile shows only once prepared (uploads and programs), below
      loadedCache = null;
      if (tree && result.group) {
        record.fade = {value: new THREE.Vector2(1, 0)};
        if (!globalThis.__bisect?.has('noFade')) installFade(result.group, record);
        result.group.visible = false;
      }
      if (result.group && parent && !globalThis.__bisect?.has('noScene')) parent.add(result.group);
      result.group?.updateMatrixWorld(true);
      if (result.bounds && !result.bounds.isEmpty()) {
        record.box = result.bounds.clone();
        // Kept across unloads, widened to the tile's square so a later selection sees at least its ground.
        record.builtBox = record.box.clone().union(new THREE.Box3(new THREE.Vector3(record.square[0], record.box.min.y, record.square[1]), new THREE.Vector3(record.square[2], record.box.max.y, record.square[3])));
      }
      // The budget bounds GPU memory and the JS heap each (docs/MUNICIPAL.md and 11, R1): a tile costs
      // the larger of its GPU estimate and its heap estimate, which includes the parsed render file that
      // picking keeps (its features). Measured again once the tile is uploaded (CPU copies released).
      record.gpuBytes = result.bytes ?? estimateBytes(result.group, sharedSet());
      measure(record);
      record.peakBytes = Math.max(record.peakBytes ?? 0, record.bytes);
      if (record.entry.parent && !record.builtBefore) measureParent(record);
      if (!record.entry.parent) indexIds(record, render);
      else record.ids = [];
      record.render = render ?? result.render;
      stats.built++;
      // Built again in this load: the cost of a tile unloaded and wanted back (REPORT.md section 31).
      if (record.builtBefore) { stats.rebuilt++; stats.rebuiltBytes += record.bytes; }
      record.builtBefore = true;
      stats.peakBytes = Math.max(stats.peakBytes, totalBytes());
      onEvent?.({type: 'built', key: record.key, bytes: record.bytes, ms: Math.round(performance.now() - started), total: totalBytes()});
      onChange({type: 'added', record});
      // Meshes added by listeners (street-lighting lamps) fade with the tile too. Before the tile is shown,
      // its textures and vertex buffers are uploaded in slices over several frames (gpu-upload.js) and its
      // programs (own and fade twins) compiled in the background, so showing it costs no long task (options.prepare, set by createStreaming).
      if (tree) {
        if (!globalThis.__bisect?.has('noFade')) installFade(result.group, record);
        await options.prepare?.(record, () => setFading(result.group, record, true), () => setFading(result.group, record, false));
        if (record.state !== 'built' || record.result !== result) return;
        record.prepared = true;
        measure(record);
        display(clock());
      }
      // Load profile (DevTools performance panel, review scripts): request to shown, with the builder's timings.
      try {
        measureStream(`tile ${record.key}`, {start: started, end: performance.now(), detail: {...result.timings}});
      } catch {
        // No User Timing (old runtimes): the profile is optional.
      }
      evict();
    } catch (error) {
      if (fetching) inFlight--;
      if (error?.name === 'AbortError' || controller.signal.aborted) {
        record.state = 'idle';
        stats.cancelled++;
      } else {
        record.state = 'failed';
        stats.failed++;
        console.error(error);
        if (!record.retried) {
          record.retried = true;
          setTimeout(() => {
            if (record.state !== 'failed') return;
            record.state = 'idle';
            stats.retried++;
            pump();
          }, retryFailedMs).unref?.();
        }
      }
    } finally {
      record.merging = false;
      if (seq !== null) release(seq);
      if (record.controller === controller) {
        pendingBuilds.delete(record);
        record.controller = null;
      }
      pump();
      checkReady();
    }
  }

  function pump() {
    let parentBuilds = 0, heavyBuilds = 0;
    if (maxParentBuilds !== Infinity || maxHeavyBuilds !== Infinity) {
      for (const record of pendingBuilds) {
        if (record.entry.parent) parentBuilds++;
        if (maxHeavyBuilds !== Infinity && heavy(record)) heavyBuilds++;
      }
    }
    // Past the first tile the ceiling holds, only a tile that releases a stand-in may start (releases()).
    let held = false;
    let releasing = false;
    for (const record of pendingBuilds) if (record.releasing) { releasing = true; break; }
    const ahead = lead?.keys.length && clock() - lead.time < 180 ? lead.keys : [];
    const order = ahead.length && wantedKeys.length ? [wantedKeys[0], ...ahead, ...wantedKeys.slice(1)] : wantedKeys;
    for (const key of order) {
      if (inFlight >= maxFetches) break;
      const record = records.get(key);
      if (record.state !== 'idle') continue;
      if (!record.wanted) {
        const used = ceilingLoad();
        if (held || !fits(record) || used.total + used.pending + predictedBytes(record) > budgetBytes) continue;
      }
      if (record.entry.parent && parentBuilds >= maxParentBuilds) continue;
      const isHeavy = maxHeavyBuilds !== Infinity && heavy(record);
      if (isHeavy && heavyBuilds >= maxHeavyBuilds) continue;
      let release = false;
      if (held || !fits(record)) {
        const load = ceilingLoad();
        if (!releasing && releases(record, load)) release = true;
        else {
          if (!held) {
            if (!record.entry.parent && !stats.limitedLeaf) { stats.limitedLeaf = true; onLimited(); }
            stats.limited++;
            if (onEvent && !record.heldLogged) {
              record.heldLogged = true;
              onEvent({type: 'held', key, predicted: predictedBytes(record), ...load, ceiling: ceilingBytes});
            }
          }
          held = true;
          if (releasing || !releaseStandIns || !tree) break;
          continue;
        }
      }
      record.heldLogged = false;
      record.releasing = release;
      if (release) { releasing = true; stats.released = (stats.released ?? 0) + 1; }
      if (record.entry.parent) parentBuilds++;
      if (isHeavy) heavyBuilds++;
      if (onEvent) onEvent({type: 'start', key, predicted: predictedBytes(record), ...ceilingLoad(), ceiling: ceilingBytes, ...(release ? {releases: standInOf(record).key} : {})});
      load(record);
    }
  }

  function unload(record) {
    for (const id of record.ids ?? []) if (ids.get(id) === record) ids.delete(id);
    if (record.entry.props) {
      forgetProps(record.entry.props);
    }
    record.ids = null;
    record.render = null;
    record.result?.group?.removeFromParent();
    record.result?.dispose?.();
    record.result = null;
    record.displayed = record.prepared = false;
    record.rise = null;
    for (const twin of record.twins?.values() ?? []) twin.dispose();
    record.twins = null;
    record.fadingOn = false;
    record.fadeStart = record.lastFadeT = undefined;
    record.state = 'idle';
    loadedCache = null;
    if (record.bytes) record.lastBytes = record.bytes;
    onEvent?.({type: 'unload', key: record.key, bytes: record.bytes, wanted: record.wanted});
    record.bytes = record.gpuBytes = record.heapBytes = 0;
    // A tile unloaded keeps the box it was built with (REPORT.md section 35). The unbuilt box reaches from -200 to
    // 500 m; for a tile beside the camera it touched the view's lower edge while the built box did not, so the tile
    // was wanted, built, no longer wanted, unloaded after the recent-selection floor and wanted again, every 6–7 s
    // with a still camera.
    record.box = record.builtBox ?? record.defaultBox;
    record.everShown = false;
    stats.evicted++;
    onChange({type: 'removed', record});
  }

  function evict() {
    const before = stats.evicted;
    const now = clock();
    let fadeDue = Infinity;
    const candidates = loaded().filter(record => {
      if (record.wanted || record.displayed || pinned.has(record.key)) return false;
      // Let the visible half of an exchange finish. Off-screen tiles can
      // still be reclaimed immediately, even during a fast flight.
      if (options.panRelease && record.fadingOn && record.result?.group?.visible && frustum.intersectsBox(record.box)) {
        const end = record.fadeStart + (globalThis.__hlodFadeSeconds ?? FADE_SECONDS) * 1000;
        if (now < end) { fadeDue = Math.min(fadeDue, end); return false; }
      }
      return true;
    });
    const returning = trail.size ? returnCells(now) : null;
    evictTiles(candidates, now, returning);
    // With a ceiling, room freed here lets held-back tiles start now, not at the next camera move (update runs
    // pump before evict). Without one the order stays as it was.
    if (ceilingBytes !== Infinity && stats.evicted !== before && wantedKeys.some(key => records.get(key).state === 'idle')) pump();
    // A paused camera may not render another frame. Wake it once the first
    // hidden tile can actually be released, including under memory pressure.
    // Recheck after pump: it may have used the space just freed.
    nextReleaseAt = fadeDue;
    if (!candidates.length) return;
    const waiting = heldBack(), over = totalBytes() > budgetBytes;
    const protection = keepRecentSelections ? RECENT_MS : 0;
    for (const record of candidates) {
      if (record.state !== 'built') continue;
      if (returning?.has(record) && record.box.distanceToPoint(lastEye) > unloadFactor * lastLoadRadius) {
        nextReleaseAt = Math.min(nextReleaseAt, trail.get(record.key) + returnMs);
      }
      const keep = Math.min(idleTime(record),
        waiting || over ? overviewGrace(record) : Infinity,
        (waiting || over) && leftBehind(record) ? panGraceMs + 1 : Infinity,
        waiting ? Math.max(protection, ceilingGraceMs + 1) : Infinity,
        over ? Math.max(protection, graceMs + 1) : Infinity);
      if (Number.isFinite(keep)) nextReleaseAt = Math.min(nextReleaseAt, record.lastWantedAt + keep);
    }
  }
  function idleTime(record) {
    return tree && !record.everShown ? Math.min(graceMs, idleUnloadMs) : idleUnloadMs;
  }
  function evictTiles(candidates, now, returning) {
    const unloadDistance = unloadFactor * lastLoadRadius;
    const oldest = (a, b) => (returning ? Number(returning.has(a)) - Number(returning.has(b)) : 0) || a.lastWantedAt - b.lastWantedAt;
    for (const record of candidates) {
      if ((!returning?.has(record) && record.box.distanceToPoint(lastEye) > unloadDistance) ||
          record.lastWantedAt + idleTime(record) <= now) unload(record);
    }
    let bytes = totalBytes();
    // A wanted tile that the ceiling keeps from starting outranks a hidden tile kept only for its grace period:
    // when the camera comes back, the tiles of the place it left would otherwise hold the ceiling for the whole
    // grace and the view it returned to would wait for them. The short floor keeps the tiles that a pinch swaps
    // in and out a second later.
    const recent = record => keepRecentSelections && record.lastWantedAt > now - RECENT_MS;
    const eligible = (r, cutoff) => r.state === 'built' &&
      (r.lastWantedAt + Math.min(overviewGrace(r), sideGrace(r, now)) <= now ||
       (r.lastWantedAt < cutoff && !recent(r)) || (r.lastWantedAt < now - panGraceMs && leftBehind(r)));
    if (heldBack()) {
      const floor = now - ceilingGraceMs;
      for (const record of candidates.filter(r => eligible(r, floor))
        .sort(oldest)) {
        if (!full()) break;
        unload(record);
      }
      bytes = totalBytes();
    }
    if (bytes <= budgetBytes) return;
    // A tile wanted in the last few seconds is kept even over budget: when the wanted set alone exceeds the
    // budget (no HLOD before Phase 3) evicting it would only reload it on the next frustum wobble.
    const graceStart = clock() - graceMs;
    const evictable = candidates.filter(r => eligible(r, graceStart));
    for (const record of evictable.sort(oldest)) {
      if (bytes <= budgetBytes) break;
      bytes -= record.bytes;
      unload(record);
    }
    // A drawn tile is never evicted, a stand-in for an unbuilt wanted node included: evicting it opens a hole
    // that flashes and is filled again a moment later, and that rebuild churn is what pushes a phone tab to its
    // memory limit. At the ceiling, wanted tiles wait instead (atCeiling lets the ones that replace stand-ins
    // start) and the view stays coarser until tiles leave their grace period.
  }
  // Wanted tiles that the ceiling keeps from starting.
  function heldBack() {
    return full() && wantedKeys.some(key => records.get(key).state === 'idle');
  }

  // The keys wanted for a camera, nearest first (no side effects).
  function select(camera, target, loadRadius) {
    if (single) return [...records.keys()];
    scratch.copy(camera, false);
    scratch.near = 0.5;
    scratch.far = Math.max(1, loadRadius);
    scratch.updateProjectionMatrix();
    matrix.multiplyMatrices(scratch.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(matrix);
    const size = frame.tileSize;
    const targetCell = size ? [Math.floor((target.x + frame.center[0]) / size), Math.floor((target.z + frame.center[1]) / size)] : null;
    const keys = tree ? selectHlod(camera, loadRadius)
      : selectWanted({tiles: [...records.values()], frustum, eye: camera.position, target, loadRadius, targetCell, required});
    if (!openingKeys.length) return keys;
    return [...openingKeys.filter(k => keys.includes(k)), ...keys.filter(k => !openingKeys.includes(k))];
  }

  // camera: THREE.PerspectiveCamera with an up-to-date world matrix; target: Vector3 (orbit target).
  function update(camera, target, loadRadius) {
    tick++;
    const now = clock();
    lastLoadRadius = loadRadius;
    lastEye.copy(camera.position);
    overview = Boolean(tree && camera.position.distanceTo(target) >= frame.tileSize * 1.6);
    let keys = select(camera, target, loadRadius);
    // When the near massing already covers a distant group, skip the
    // transient parent merge on phones. Never skip a requested leaf,
    // a visible parent or the fallback for a missing massing chunk.
    if (!overview && preview?.lean && !required.length && !inspectionLeaf) {
      keys = keys.filter(key => {
        const r = records.get(key);
        return !r.entry.parent || r.displayed || !covered(r);
      });
    }
    const changed = keys.length !== wantedKeys.length || keys.some((key, i) => key !== wantedKeys[i]);
    const wanted = new Set(keys);
    if (options.panRelease && tree && !options.ordered && keys.length && !overview) {
      trackFocus(target, now);
      lead = flightLead(lead, target, now, frame);
      lead.keys = lead.keys.filter(k => records.has(k) && !wanted.has(k));
    } else lead = null;
    focusX = target.x; focusZ = target.z;
    for (const key of wantedKeys) records.get(key).wanted = false;
    const touch = record => {
      record.lastWanted = tick; record.lastWantedAt = now;
      record.focusX = focusX; record.focusZ = focusZ;
    };
    for (const key of keys) {
      const record = records.get(key);
      record.wanted = true;
      touch(record);
    }
    for (const key of lead?.keys ?? []) touch(records.get(key));
    for (const record of pendingBuilds) {
      // A posted merge runs to completion in the worker. Keep the result for a return flight.
      if (!record.wanted && !lead?.keys.includes(record.key) && !(keepPostedMerges && record.merging)) {
        record.controller.abort();
        // Parents only: leaves are cancelled on every pan and would push the rest out of the flight recorder.
        if (record.entry.parent) onEvent?.({type: 'cancel', key: record.key, state: record.state});
      }
    }
    wantedKeys = keys;
    if (tree) display(now);
    pump();
    // Parent inputs are downloaded from now on, nearest first, while the workers build (R8 follow-up); after
    // pump, so the near leaves' requests are queued first.
    if (tree && builder.prefetch && changed) {
      const wantedRecords = keys.map(key => records.get(key));
      builder.prefetch(wantedRecords.filter(record => record.entry.parent && record.state !== 'built' && prefetchable(record)).map(parentInputs),
        {keep: wantedRecords.filter(record => !record.entry.parent && (record.state === 'idle' || record.state === 'fetching') && record.entry.file)
          .map(record => resolve(record.entry.file))});
    }
    evict();
    checkReady();
    return changed;
  }

  // Start the downloads that update(camera, target, loadRadius) will need, before the viewer is assembled
  // (docs/MUNICIPAL.md R8): the same selection, the wanted leaves' render files nearest first, then the inputs of
  // the wanted parents. Nothing is built here; update() adopts these downloads (fetchLeaf, the builder's parent
  // jobs) and drops, through the builder's want list, whatever it does not select itself.
  function prefetchFor(camera, target, loadRadius, focusOpening = false) {
    if (!tree || !builder.prefetch) return [];
    const keys = select(camera, target, loadRadius);
    const wantedRecords = keys.map(key => records.get(key));
    builder.startWorkers?.();
    const leaves = wantedRecords.filter(record => !record.entry.parent && record.entry.file && !record.entry.render);
    const focus = focusOpening ? leaves.filter(record => openingKeys.includes(record.key)) : [];
    builder.prefetch(wantedRecords.filter(record => record.entry.parent && prefetchable(record)).map(parentInputs),
      {lead: (focus.length ? focus : leaves).map(record => resolve(record.entry.file))});
    return keys;
  }

  // Quadtree selection: from the roots, a parent is taken where it may be shown (its drop size projects below
  // one pixel at its distance, from the live viewport height and field of view), otherwise its children.
  // Required leaves (presets on decks) split their ancestors down to themselves.
  function selectHlod(camera, loadRadius) {
    const height = camera.userData.viewportHeight ?? (globalThis.innerHeight ?? 1000) * (globalThis.devicePixelRatio ?? 1);
    const scale = pixelScale(height, camera.fov);
    const inView = box => box.distanceToPoint(camera.position) <= loadRadius && frustum.intersectsBox(box);
    // Skipping the merge leaves a parent with only its grid box. A measured child (for example
    // a river path) can reach into a close-up even when that entire grid box is offscreen.
    function visible(node) {
      const record = records.get(node.key);
      if (inView(record.box)) return true;
      return record.contentBox && !record.builtBefore && node.children.some(key => visible(tree.get(key)));
    }
    let nodes = selectNodes(tree, {
      visible,
      distance: node => {
        const record = records.get(node.key);
        const distance = record.box.distanceToPoint(camera.position);
        return record.contentBox && !record.builtBefore
          ? Math.min(distance, record.contentBox.distanceToPoint(camera.position)) : distance;
      },
      scale,
      maxLevel: maxParentLevel,
    }).map(node => node.key);
    const inspectionBox = records.get(inspectionLeaf)?.box;
    const keepInspection = inspectionBox && inspectionBox.distanceToPoint(camera.position) <= loadRadius && frustum.intersectsBox(inspectionBox);
    for (const key of keepInspection ? [...required,inspectionLeaf] : required) {
      if (!tree.has(key)) continue;
      const chain = [];
      for (let node = tree.get(key); node; node = node.parent && tree.get(node.parent)) chain.push(node.key);
      const hit = chain.find(k => nodes.includes(k));
      if (hit === key) continue;
      nodes = nodes.filter(k => k !== hit);
      // Replace the selected ancestor (if any) by its children along the chain, down to the leaf.
      for (let i = hit ? chain.indexOf(hit) : 1; i > 0; i--) {
        for (const child of tree.get(chain[i]).children) if (child !== chain[i - 1]) nodes.push(child);
      }
      nodes.push(key);
    }
    // Nearest first.
    return nodes.sort((a, b) => records.get(a).box.distanceToPoint(camera.position) - records.get(b).box.distanceToPoint(camera.position));
  }

  // What is drawn: each wanted node when built; otherwise its nearest built ancestor, or else its built
  // descendants, so no hole opens while a node builds. Changes cross-fade over FADE_SECONDS.
  function display(now) {
    const shown = new Set();
    const built = key => records.get(key)?.state === 'built' && records.get(key).prepared;
    const descendants = key => built(key) ? [key] : tree.get(key).children.flatMap(descendants);
    for (const key of wantedKeys) {
      if (built(key)) { shown.add(key); continue; }
      let ancestor = tree.get(key).parent;
      while (ancestor && !built(ancestor)) ancestor = tree.get(ancestor).parent;
      if (ancestor) {
        // A cached group must not pop up between a house and its detail.
        if (overview || records.get(ancestor).displayed || !covered(records.get(key))) shown.add(ancestor);
      } else for (const k of descendants(key)) shown.add(k);
    }
    for (const key of [...shown]) {
      for (let a = tree.get(key).parent; a; a = tree.get(a).parent) if (shown.has(a)) { shown.delete(key); break; }
    }
    if (minShowMs > 0 && !options.ordered) {
      const covered = new Set();
      for (const key of shown) for (let a = key; a; a = tree.get(a).parent) covered.add(a);
      for (const record of loaded()) {
        if (!record.displayed || shown.has(record.key) || now - record.shownSince >= minShowMs) continue;
        let replaced = covered.has(record.key);
        for (let a = tree.get(record.key)?.parent; a && !replaced; a = tree.get(a).parent) replaced = shown.has(a);
        if (!replaced) shown.add(record.key);
      }
    }
    for (const record of loaded()) {
      if (!record.prepared) { record.displayed = false; continue; }
      const on = shown.has(record.key);
      if (on) record.everShown = true;
      if (on === Boolean(record.displayed)) continue;
      record.displayed = on;
      if (on) record.shownSince = now;
      // A tile that was never drawn appears at once when nothing else is on screen yet, or while the viewer does
      // not draw the tiles yet (options.instant: before it takes over, the opening view's near tiles).
      const instant = on && (!firstShown || Boolean(options.instant?.()));
      // A prepared leaf replaces the preview once. Parent exchanges
      // retain their complementary fade, including when zooming back in.
      const reversing = record.fadingOn && !instant;
      let scan = on && (!reversing || record.rise) && !instant && !overview && !record.entry.parent && record.result.buildingBatches?.length && covered(record);
      for (let a = record.node?.parent; scan && a; a = tree.get(a).parent) {
        const parent = records.get(a);
        if (parent.displayed || parent.fadingOn || parent.fadeStart === now) scan = false;
      }
      // A quick reversal during a scan must not flash the whole building.
      if (record.rise && !overview && (scan || !on)) record.rise.from = record.rise.progress;
      else record.rise = scan ? startScan(record, preview.duration) : null;
      record.fadeStart = instant ? -Infinity : now;
      // Reverse the same dither mask from its last rendered threshold.
      // Resetting to zero flashes the entire tile during a pinch or a U-turn.
      record.fadeSide = reversing ? record.fade.value.y : on ? 0 : 1;
      record.fadeFrom = reversing ? record.fade.value.x : 0;
    }
    firstShown = firstShown || shown.size > 0;
    tickFades(now);
  }
  let firstShown = false;

  // Per rendered frame: advance cross-fades; true while any is running. `fadingBoxes` lists the boxes of the
  // tiles whose fade ended this tick: their shadows are redrawn then.
  const fadingBoxes = [];
  function loaded() {
    return loadedCache ??= [...records.values()].filter(record => record.state === 'built');
  }
  function tickFades(now = clock()) {
    if (!tree) return false;
    let running = false;
    fadingBoxes.length = 0;
    for (const record of loaded()) {
      const group = record.result?.group;
      if (!group || record.state !== 'built') continue;
      // Screenshot runs (`ordered`, ?shots=1) switch at once so captures are repeatable; a test may set
      // globalThis.__hlodFadeSeconds (the fly-through slows fades down to see each step).
      const seconds = globalThis.__hlodFadeSeconds ?? (options.ordered ? 0 : FADE_SECONDS);
      const elapsed = Math.max(0, now - (record.fadeStart ?? -Infinity));
      const t = seconds > 0 ? Math.min(1, elapsed / (seconds * 1000)) : 1;
      group.visible = Boolean(record.displayed) || t < 1;
      const side = record.fadeSide ?? 0;
      const end = Boolean(record.displayed) === (side === 0) ? 1 : 0;
      const from = record.fadeFrom ?? 0;
      record.fade.value.set(from + (end - from) * t, side);
      if (record.rise) {
        const p = record.displayed
          ? record.rise.from + elapsed / record.rise.duration
          : record.rise.from * (1 - t);
        if (p >= 1 || (!record.displayed && t >= 1)) record.rise = null;
        else record.rise.progress = Math.fround(Math.max(0, p));
      }
      const transitioning = t < 1 || Boolean(record.rise);
      if (transitioning !== Boolean(record.fadingOn)) {
        record.fadingOn = transitioning;
        setFading(group, record, record.fadingOn);
      }
      // Shadows switch once, when the fade ends (hlod-fade.js).
      if (t >= 1 && record.lastFadeT < 1) fadingBoxes.push(record.box);
      record.lastFadeT = t;
      if (transitioning) running = true;
    }
    return running;
  }

  function forgetProps(file) {
    detailsBytes -= propsLoaded.get(file)?.bytes ?? 0;
    propsLoaded.delete(file);
    propsCache.delete(file);
  }

  function trimProps() {
    const limit = Math.min(32*1024**2,budgetBytes/8);
    while (detailsBytes > limit && propsLoaded.size) forgetProps(propsLoaded.keys().next().value);
  }
  function ownerOf(feature) {
    const owner = featureOwners.get(feature);
    return owner?.state === 'built' ? owner : ids.get(feature?.id);
  }

  async function props(record) {
    const file = record.entry.props;
    if (!file) return null;
    if (!propsCache.has(file)) {
      const promise = fetchJson(resolve(file)).then(value => {
        if (propsCache.get(file) === promise) {
          const bytes = record.entry.props_bytes ?? JSON.stringify(value).length;
          propsLoaded.set(file,{value,bytes});
          detailsBytes += bytes;
          trimProps();
          evict();
        }
        return value;
      });
      promise.catch(() => { if (propsCache.get(file) === promise) propsCache.delete(file); });
      propsCache.set(file, promise);
    }
    return propsCache.get(file);
  }

  function mergeDetails(props, feature, architecture) {
    const rest = feature?.id != null ? propsRecord(props, feature.id) : null;
    return {
      feature: rest ? mergeFeature(feature, rest) : feature,
      architecture: architecture ? mergeRecord(architecture, props?.architecture?.[architecture.target] ?? {}) : architecture,
    };
  }

  return {
    frame,
    records,
    uploadPriority(record) {
      const i = wantedKeys.indexOf(record.key);
      return i >= 0 ? i : lead?.keys.includes(record.key) ? wantedKeys.length : Infinity;
    },
    setPreview(value) { preview = options.ordered ? null : value; },
    update,
    prioritizeOpening(keys) { openingKeys = [...new Set(keys)]; },
    // The opening shot bypasses the overview hold. All other leaves wait for it.
    holdLeaves(promise) {
      const hold = Promise.all([leafHold, Promise.resolve(promise).catch(() => {})]).then(() => { if (leafHold === hold) leafHold = null; });
      leafHold = hold;
    },
    ready: () => waitFor(isSettled),
    // Resolves once the wanted leaves are built and prepared (wanted parents may still be loading).
    nearReady: () => waitFor(nearSettled),
    // null when every record of `keys` is settled now; otherwise a promise for when each is.
    // As with ready(), idle tiles at the memory ceiling cannot hold up an opening terrain snapshot.
    pin(keys) { pinned = new Set(keys); },
    unpin() { pinned = new Set(); },
    whenBuilt(keys) {
      const test = () => {
        const held = full();
        return keys.every(key => {
          const record = records.get(key);
          return done(key) || record.state === 'idle' && (held || !record.wanted);
        });
      };
      return test() ? null : waitFor(test);
    },
    settled: isSettled,
    wanted: () => wantedKeys.map(key => records.get(key)),
    // Cached until a tile is attached or unloaded: callers run per frame (elevation, vegetation LOD).
    loaded,
    // Built leaves that are drawn (all built leaves without HLOD): what picking and the inspector use.
    pickable: () => loaded().filter(record => !record.entry.parent && (!tree || record.displayed)),
    inspectLeaf(key) { inspectionLeaf = key; },
    releaseInspectionLeaf(selectedKey) { if (inspectionLeaf !== selectedKey) inspectionLeaf = null; },
    distantHit(ray) {
      let nearest = null;
      for (const record of records.values()) {
        if (!record.entry.parent || !record.displayed || record.state !== 'built' || !ray.ray.intersectsBox(record.box)) continue;
        const result = record.result;
        const candidates = [...result.selectables,...result.streetMeshes].filter(mesh => mesh.visible && mesh.parent?.visible);
        const first = ray.intersectObjects(candidates,false).find(hit => hit.object.visible);
        const treeHit = result.pickVegetation?.(ray);
        for (const hit of [first,treeHit]) {
          if (!hit || nearest && nearest.hit.distance <= hit.distance) continue;
          const owner = hit.object.userData;
          const feature = owner.feature || owner.entryAt?.(hit)?.feature || owner.featureAt?.(hit);
          const column = Math.floor((hit.point.x+frame.center[0])/frame.tileSize);
          const row = Math.floor((hit.point.z+frame.center[1])/frame.tileSize);
          const key = feature?.inspectionLeaf ?? tileKey(column,row);
          if (records.has(key)) nearest = {hit,refine:key};
        }
      }
      return nearest;
    },
    tickFades,
    fadingBoxes: () => fadingBoxes,
    hlod: Boolean(tree),
    prefetchFor,
    require(keys) { required = (keys ?? []).map(cell => Array.isArray(cell) ? tileKey(cell[0], cell[1]) : cell); },
    setBudget(bytes) { budgetBytes = bytes; trimProps(); evict(); },
    overBudget: () => totalBytes() > budgetBytes,
    heldBack,
    // A hidden tile has reached its idle or pressure deadline.
    releaseDue: () => clock() >= nextReleaseAt,
    // The provisional camera of the opening view is not a view anyone saw: tiles it alone wanted count as
    // never drawn, so they go soon after the real camera takes over.
    forgetShown: () => { for (const record of records.values()) record.everShown = false; },
    totalBytes,
    // parentScale: per level, the measured/envelope scale the parent prediction uses and how many parents set it
    // ("L2 1.12×3"); empty until a parent is built. The scale only rises, so one heavy parent holds later ones back.
    stats: () => ({...stats, parentScale: [...parentMeasures].sort((a, b) => a[0] - b[0])
      .map(([level, m]) => `L${level} ${Math.max(1, m.scale).toFixed(2)}×${m.count}`).join(' '), inFlight, overBudget: totalBytes() > budgetBytes, loaded: loaded().length,
      wanted: wantedKeys.length, bytes: totalBytes(), budget: budgetBytes,
      heapBytes: loaded().reduce((sum, r) => sum + (r.heapBytes ?? 0), 0),
      // Parent inputs downloaded but not yet handed to a worker (transient; not part of the tile budget).
      prefetchBytes: builder.prefetchStats?.().bytes ?? 0}),
    ownerOf,
    needsProps: [...records.values()].some(record => record.entry.props),
    // Inspector: full feature and architecture records (render record deep-merged with the properties file).
    detailsNow(feature, architecture) {
      const record = ownerOf(feature) ?? (architecture && ids.get(architecture.target));
      const file = record?.entry.props;
      if (!file) return {feature, architecture};
      const cached = propsLoaded.get(file);
      if (!cached) return null;
      propsLoaded.delete(file);
      propsLoaded.set(file,cached);
      return mergeDetails(cached.value,feature,architecture);
    },
    async details(feature, architecture) {
      const record = ownerOf(feature) ?? (architecture && ids.get(architecture.target));
      if (!record?.entry.props) return {feature, architecture};
      return mergeDetails(await props(record), feature, architecture);
    },
    dispose() {
      for (const record of records.values()) {
        record.controller?.abort();
        if (record.state === 'built') unload(record);
      }
    },
  };
}

// ------------------------------------------------------------------------------------------------ model facade

// One model over all loaded tiles with the interface main.js uses (the geometryFor model of version 1).
// Tile results (tile-build.js makeTile) provide world-space methods and fields.
export function createTileModel(manager, manifest) {
  const frame = manager.frame;
  let resultsOf = null, resultsCache = [];
  const results = () => {
    const loaded = manager.loaded();
    if (loaded !== resultsOf) { resultsOf = loaded; resultsCache = loaded.map(record => record.result); }
    return resultsCache;
  };
  // Picking, selection outlines and feature lists use drawn leaves only (HLOD parents carry feature stubs).
  const leaves = () => manager.pickable().map(record => record.result);
  let night = false, blind = false, vegetationVisible = true, baseElevation = null, blendElevation = null;
  // Loaded squares by tile-grid cell (numeric column/row key -> orders in loaded() and records, flat), rebuilt when
  // loaded() changes. Every vehicle asks for its ground height several times a frame: string keys and pairs made
  // here were a large share of the main thread's allocation (REPORT.md section 18).
  const cellKey = (c, r) => (c + 32768) * 65536 + (r + 32768);
  const grids = new WeakMap();
  function containingRecord(x, z, loaded) {
    const size = frame.tileSize;
    if (!size) return null;
    let cells = grids.get(loaded);
    if (!cells) {
      cells = new Map();
      grids.set(loaded, cells);
      loaded.forEach((record, order) => {
        const [x0, z0, x1, z1] = record.square;
        const c0 = Math.floor((x0 + frame.center[0]) / size + 1e-6), c1 = Math.ceil((x1 + frame.center[0]) / size - 1e-6);
        const r0 = Math.floor((z0 + frame.center[1]) / size + 1e-6), r1 = Math.ceil((z1 + frame.center[1]) / size - 1e-6);
        for (let c = c0; c < c1; c++) for (let r = r0; r < r1; r++) {
          const key = cellKey(c, r);
          if (!cells.has(key)) cells.set(key, []);
          cells.get(key).push(order, record);
        }
      });
    }
    // The cell under the point and its neighbours (points on a square's edge belong to both squares).
    const column = Math.floor((x + frame.center[0]) / size), row = Math.floor((z + frame.center[1]) / size);
    let first = null, firstOrder = Infinity;
    for (let c = column - 1; c <= column + 1; c++) for (let r = row - 1; r <= row + 1; r++) {
      const entries = cells.get(cellKey(c, r));
      if (!entries) continue;
      for (let k = 0; k < entries.length; k += 2) {
        const order = entries[k], record = entries[k + 1];
        if (order >= firstOrder) continue;
        const square = record.square;
        if (Math.max(square[0] - x, 0, x - square[2]) === 0 && Math.max(square[1] - z, 0, z - square[3]) === 0) { first = record; firstOrder = order; }
      }
    }
    return first;
  }
  function elevationIn(loaded, x, z, fallback = baseElevation) {
    // Fast path: the first loaded record (in loaded() order) whose square contains the point, found through a
    // grid of the loaded squares; the same record the scan below would stop at (docs/MUNICIPAL.md R8).
    const containing = containingRecord(x, z, loaded);
    if (containing) {
      const h = containing.result.elevation ? containing.result.elevation(x, z) : 0;
      return blendElevation ? blendElevation(x, z, h) : h;
    }
    let best = null, distance = Infinity;
    for (const record of loaded) {
      const [x0, z0, x1, z1] = record.square;
      const d = Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(z0 - z, 0, z - z1));
      if (d < distance) { distance = d; best = record; }
      if (d === 0) break;
    }
    // Outside every loaded tile the base layer (L0, base-layer.js) knows the ground when there is one.
    if (distance > 0 && fallback) {
      const ground = fallback(x, z);
      if (ground != null) return ground;
    }
    return best?.result.elevation ? best.result.elevation(x, z) : 0;
  }
  const decks = field => ({
    get: id => { for (const result of results()) { const fn = result[field]?.get(id); if (fn) return fn; } },
    has: id => results().some(result => result[field]?.has(id)),
  });
  const model = {
    project: frame.project,
    unproject: frame.unproject,
    width: frame.width,
    depth: frame.depth,
    get hasTerrain() { return manifest.wrapped ? results().some(result => result.hasTerrain) : Boolean(manifest.terrain?.datum_m != null || manifest.terrain?.lattices?.length); },
    get buildings() { return results().flatMap(result => result.buildingBatches ?? []); },
    get selectables() { return leaves().flatMap(result => result.selectables ?? []); },
    get lightingDecks() { return results().flatMap(result => result.lightingDecks ?? []); },
    buildingOutlines: feature => leaves().flatMap(result => result.buildingOutlines?.(feature) ?? []),
    buildingFeatures: () => manager.loaded().filter(record => !record.entry.parent).flatMap(record => record.result.buildingFeatures ?? []),
    // Own (non-context) features of a render section over the loaded tiles, e.g. geography roads and stops.
    features: section => manager.loaded().filter(record => !record.entry.parent).flatMap(record => record.render?.[section] ?? []),
    roadDecks: decks('roadDecks'),
    monumentDecks: decks('monumentDecks'),
    streetSpace: {
      get children() { return leaves().flatMap(result => result.streetMeshes ?? []); },
      userData: {
        get stopFrames() { return new Map(results().flatMap(result => [...(result.stopFrames ?? [])])); },
        setNight(value) { night = value; for (const result of results()) result.setNight?.(value); },
      },
    },
    vegetation: {
      get visible() { return vegetationVisible; },
      set visible(value) { vegetationVisible = value; for (const result of results()) if (result.vegetation) result.vegetation.visible = value; },
      get children() { return results().flatMap(result => result.vegetation?.children ?? []); },
    },
    // makeVegetation brings the camera into each vegetation group's frame itself.
    updateVegetation(camera) {
      for (const result of results()) result.updateVegetation?.(camera);
    },
    pickVegetation(ray) {
      let best;
      for (const result of leaves()) {
        const hit = result.pickVegetation?.(ray);
        if (hit && (!best || hit.distance < best.distance)) best = hit;
      }
      return best;
    },
    streetFeatureForHit: hit => hit.object.userData.featureAt?.(hit),
    setStreetBlind(value) { blind = value; for (const result of results()) result.setStreetBlind?.(value); },
    elevation: (x, z) => elevationIn(manager.loaded(), x, z),
    // The terrain as loaded now: later tile arrivals and evictions do not change what it returns.
    elevationSnapshot() {
      // The manager reuses records and clears result on eviction, including while sliced water is built.
      // Keep just the terrain lookup, so the snapshot does not retain the meshes of evicted tiles.
      const loaded = manager.loaded().map(({square, result}) => ({square, result: {elevation: result.elevation}}));
      const fallback = baseElevation;
      return (x, z) => elevationIn(loaded, x, z, fallback);
    },
    setBaseElevation(fn, blend = null) { baseElevation = fn; blendElevation = blend; },
    // Called by the manager owner when a tile is attached: bring it to the current toggle state.
    adopt(result) {
      if (result.vegetation) result.vegetation.visible = vegetationVisible;
      result.setStreetBlind?.(blind);
      if (night) result.setNight?.(night);
    },
  };
  return model;
}

// ------------------------------------------------------------------------------------------------ version 1

// A version 1 scene (or a street-atlas street scene) as a manifest with one in-memory tile, built by the same
// tile builder. The manifest keeps every non-feature field of the scene (views, sources, metrics, clock).
export function wrapScene(scene) {
  const tile = wrapV1(scene);
  return {
    ...tile.manifest, version: 3, kind: 'city-tiles',
    has_architecture: Boolean(scene.architecture?.length),
    has_water_or_bridge: (scene.geography?.features ?? []).some(f => ['water', 'bridge'].includes(f.properties?.kind)),
    totals: Object.fromEntries([...FEATURE_SECTIONS.map(s => [s, scene[s]?.features?.length ?? 0]), ['architecture', scene.architecture?.length ?? 0]]),
    tiles: [{column: 0, row: 0, bbox: scene.bbox, render: tile, scene}],
  };
}

// ------------------------------------------------------------------------------------------------ viewer glue

// Sum of height_status counts in the manifest metrics (one scene, or a merged bundle keyed by scene).
export function legendCounts(manifest) {
  const metrics = manifest.metrics;
  if (!metrics) return null;
  const sources = metrics.buildings ? [metrics] : Object.values(metrics);
  const counts = {};
  let found = false;
  for (const entry of sources) {
    const statusCounts = entry?.buildings?.height_status_counts;
    if (!statusCounts) continue;
    found = true;
    for (const [status, count] of Object.entries(statusCounts)) counts[status] = (counts[status] ?? 0) + count;
  }
  return found ? counts : null;
}

// Everything main.js needs from streaming. options: manifest, baseUrl, scene, budgetBytes, ceilingBytes and
// The provisional camera that chooses the opening tiles before the viewer exists: the overview, or `view`
// ({position, target, viewportHeight}, scene metres). `viewportHeight` is the drawing-buffer height the game
// camera will select with (device-profile.js drawingHeight); without it selectHlod falls back to
// innerHeight × devicePixelRatio, which on a phone with a capped pixel ratio chooses finer tiles than the game.
export function provisionalCamera(aspect, view, {size = 1000, far = 1e6} = {}) {
  const camera = new THREE.PerspectiveCamera(42, aspect || 1, 1, far);
  const distance = size * (aspect < 1 ? 1.55 : 1.1);
  const aimAt = view ? new THREE.Vector3(...view.target) : new THREE.Vector3();
  if (view) camera.position.set(...view.position);
  else camera.position.set(distance * 0.55, distance * 0.87, distance * 0.96);
  if (view?.viewportHeight) camera.userData.viewportHeight = view.viewportHeight;
  camera.lookAt(aimAt);
  camera.updateMatrixWorld();
  return {camera, aimAt};
}

// onLimited (createTileManager), workers (pool size; 0 builds inline).
export function createStreaming({manifest, baseUrl, scene, budgetBytes, ceilingBytes, idleUnloadMs, graceMs, unloadFactor, maxParentLevel, maxParentBuilds, maxHeavyBuilds, heavyBuildBytes, startAllowanceBytes, ceilingMode, minShowMs, releaseStandIns, countFirstWave, ownCostParents, parentCost, prefetchHeldParents, keepPostedMerges, keepRecentSelections, panRelease, rawCacheBytes, recycleParentWorkers = false, recycleEvery = 0, onLimited, onEvent, workers, ordered = false}) {
  const frame = sceneFrame(manifest);
  const root = new THREE.Group();
  root.name = 'Tiles';
  scene.add(root);
  const listeners = [];
  let model = null;
  const shared = createSharedResources(manifest);
  const builder = createTileBuilder({manifest, shared, recycleParentWorkers, recycleEvery, ...(workers == null ? {} : {workers})});
  let render = () => {};
  const advertising = createOutdoorAdvertising({project: frame.project, render: () => render()});
  const signs = createBusinessSigns({project: frame.project, mode: signsMode(globalThis.location?.search, globalThis.__deviceProfile)});
  // Pre-upload and pre-compile before a tile is shown (setRenderer gives the renderer; until then tiles show
  // as soon as they are built).
  let gpu = null;
  // The next calm frame: uploads wait while frames take long (the GPU is behind, e.g. after a camera jump), as
  // any upload then stalls until it catches up (100–150 ms tasks for a 77 kB buffer). At most ten frames.
  const uploads = panRelease && !ordered ? phoneUploads() : null;
  const frameDone = previous => new Promise(resolve => {
    let last = previous, waited = 0;
    const step = now => {
      if (last !== null && (now - last < 34 || ++waited >= 10)) resolve(now);
      else requestFrame(step);
      last = now;
    };
    requestFrame(step);
  });
  async function prepare(record, twinsOn, twinsOff) {
    if (globalThis.__bisect?.has('noDraw')) return;
    if (!gpu) return;
    const {renderer, camera} = gpu;
    const group = record.result.group;
    // Stops when the tile was evicted meanwhile (its resources are disposed).
    const live = () => record.state === 'built' && record.result?.group === group;
    // Carry the timestamp through a single preparation. Consecutive slices
    // need one new calm frame each, not a second frame to sample the clock.
    let previousFrame = null;
    const nextFrame = async () => {
      previousFrame = uploads
        ? await uploads(previousFrame, live, () => manager.uploadPriority(record))
        : await frameDone(previousFrame);
      return live();
    };
    const textures = new Set(lighting?.prepare(record) ?? []);
    group.traverse(object => {
      for (const material of [object.material].flat()) {
        if (!material) continue;
        for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
      }
    });
    // At most SLICE_BYTES of texture rows and of vertex buffers per frame (gpu-upload.js).
    if (!await nextFrame()) return;
    let spent = 0;
    for (const texture of textures) {
      // A shared texture can already be resident. Its empty uploader should
      // not consume the whole slice or delay the next vertex buffer.
      if (!needsTextureUpload(renderer, texture)) continue;
      const bytes = texture.image?.data?.byteLength ?? SLICE_BYTES;
      if (spent && spent + bytes > SLICE_BYTES) {
        if (!await nextFrame()) return;
        spent = 0;
      }
      const step = textureUploader(renderer, texture);
      while (!step()) if (!await nextFrame()) return;
      spent += Math.min(bytes, SLICE_BYTES);
    }
    if (spent && !await nextFrame()) return;
    const geometry = geometryUploader(renderer, group, uploads ? SLICE_BYTES / 4 : undefined);
    while (!geometry()) if (!await nextFrame()) return;
    // compile() scans the group synchronously. Restore its visibility and fade materials before drawing.
    for (const step of [null, twinsOn]) {
      if (!live()) return;
      // Do not stack a synchronous shader traversal on a late upload.
      if (uploads && performance.now() - previousFrame >= 12 && !await nextFrame()) return;
      step?.();
      const visible = group.visible;
      group.visible = true;
      const compiled = renderer.compileAsync(group, camera, scene, live);
      group.visible = visible;
      if (step) twinsOff();
      await compiled;
    }
  }
  const manager = createTileManager({manifest, baseUrl, builder, parent: root, budgetBytes, ceilingBytes, idleUnloadMs, graceMs, unloadFactor, maxParentLevel, maxParentBuilds, maxHeavyBuilds, heavyBuildBytes, startAllowanceBytes, ceilingMode, minShowMs, releaseStandIns, countFirstWave, ownCostParents, parentCost, prefetchHeldParents, keepPostedMerges, keepRecentSelections, panRelease, rawCacheBytes, onLimited, onEvent, frame, ordered,
    shared: () => new Set([...shared.owned(), ...advertising.owned(), ...signs.owned()]), prepare, instant: () => !gpu,
    onChange(event) {
      const result = event.record.result;
      if (event.type === 'added') advertising.add(event.record);
      if (event.type === 'added') signs.add(event.record);
      if (event.type === 'removed') signs.remove(event.record);
      // A version 1 scene keeps its meshes directly in the scene, as before (clock and street lighting
      // look for water and lighting receivers in scene.children). Its single tile is never evicted.
      if (event.type === 'added' && manifest.wrapped) for (const child of [...result.group.children]) scene.add(child);
      if (event.type === 'added') model.adopt(result);
      if (lighting && event.type === 'added') lighting.add(event.record);
      if (lighting && event.type === 'removed') lighting.remove(event.record);
      for (const listener of listeners) listener(event);
    }});
  model = createTileModel(manager, manifest);
  // Version 3: street lighting per tile (tile-lighting.js). A version 1 scene uses buildStreetLighting.
  const lighting = manifest.wrapped ? null : createTileLighting({frame, manifest, model});
  const legacyFar = Math.max(1000, Math.max(frame.width, frame.depth) * 12);
  // Load radius (game/README.md): the viewer passes a number derived from the camera distance; `null`
  // keeps every tile in the frustum (Survey views without haze). A fog object is still accepted from older
  // callers (its far distance plus a margin), but the viewer no longer passes one.
  const loadRadius = radius => typeof radius === 'number' ? Math.min(Math.max(1, radius), legacyFar)
    : radius ? radius.far + 250 : legacyFar;
  const eye = new THREE.Vector3(), aim = new THREE.Vector3();
  let primeKeys = [];
  let lastProjection = null, lastUpdate = 0, animating = false, extraFar = null;

  function update(camera, target, radius) {
    camera.updateMatrixWorld();
    eye.copy(camera.position);
    aim.copy(target);
    return manager.update(camera, target, loadRadius(radius));
  }
  function depthRange(camera) {
    const ground = model.elevation(camera.position.x, camera.position.z);
    const near = nearPlane(camera.position.y - ground);
    const boxes = manager.wanted().map(record => record.box);
    // Ground drawn beyond the tiles (the base layer) may need a farther plane: extraFar(camera) in metres.
    const far = Math.max(boxes.length ? farPlane(camera.position, boxes) : legacyFar, extraFar?.(camera) ?? 0);
    if (camera.near !== near || camera.far !== far) {
      camera.near = near;
      camera.far = far;
      camera.updateProjectionMatrix();
    }
  }
  // The provisional camera of prime(): the overview, or `view` ({position, target, radius, viewportHeight}).
  const primeCamera = (aspect, view) => provisionalCamera(aspect, view, {size: Math.max(frame.width, frame.depth), far: legacyFar});
  // The clock dims every scene child with userData.waterColor once per paint, and lists them once at start.
  // Tile water shares one material (tile-build.js 'geo:water'), so one stand-in child carrying that
  // material dims the water of every tile, including tiles loaded later.
  let waterProxy = null, iced = false;
  function addWaterProxy() {
    const material = shared.material('geo:water');
    if (!material?.color) return;
    const proxy = new THREE.Object3D();
    proxy.name = 'Tile water (clock stand-in)';
    proxy.material = material;
    proxy.userData.waterColor = material.color.clone();
    proxy.userData.openWater = material.color.clone();
    if (iced) proxy.userData.waterColor.set(ICE_WATER);
    waterProxy = proxy;
    scene.add(proxy);
  }
  // Christmas mode: the still water of the tiles (ponds, basins) turns the colour of ice; the clock applies it on its next paint.
  const ICE_WATER = '#b9d2de';
  function freezeWater(on) {
    iced = Boolean(on);
    if (waterProxy) waterProxy.userData.waterColor.copy(iced ? new THREE.Color(ICE_WATER) : waterProxy.userData.openWater);
  }
  return {
    manager, model, root, sceneFrame: frame, lighting, advertising, signs, freezeWater,
    v1Scene: manifest.wrapped ? manifest.tiles[0].scene : null,
    builder,
    onChange: listener => listeners.push(listener),
    onVisualChange: listener => { render = listener; },
    update,
    ready: () => manager.ready(),
    settled: () => manager.settled(),
    require: keys => manager.require(keys),
    // Per rendered frame: refresh the wanted set when the camera moved, then the depth range (2.5).
    frame(camera, target, radius) {
      signs.frame(camera);
      const key = `${camera.position.x},${camera.position.y},${camera.position.z},${target.x},${target.y},${target.z},${camera.aspect},${loadRadius(radius)},${camera.userData.viewportHeight}`;
      // Also re-run while over budget or a tile is due for release: tiles leave their eviction grace period
      // without the camera moving.
      const now = performance.now();
      if (key !== lastProjection || manager.releaseDue() || ((manager.overBudget() || manager.heldBack()) && now - lastUpdate > 1000)) {
        lastProjection = key;
        lastUpdate = now;
        update(camera, target, radius);
      }
      depthRange(camera);
      const fading = manager.tickFades(now);
      const blending = Boolean(lighting?.tick(now));
      animating = fading || blending;
    },
    // Far-plane distance needed by ground drawn outside the tiles (the base layer); null removes it.
    setExtraFar(fn) { extraFar = fn; },
    // The viewer's renderer and camera, for pre-upload and pre-compilation of arriving tiles.
    setRenderer(renderer, camera) {
      gpu = {renderer, camera};
      lighting?.setRenderer(renderer);
      setUploadRenderer(renderer);
    },
    // True while an HLOD cross-fade runs; the viewer keeps drawing frames until it ends.
    animating: () => animating,
    // Boxes of tiles whose cross-fade advanced in the last frame: their cascade shadows need redrawing.
    fadingBoxes: () => manager.fadingBoxes(),
    // Load the tiles for a provisional camera before the viewer is assembled: the overview, or `view`
    // ({position, target, radius}, scene metres) when the viewer opens somewhere else (the game's home view).
    // `near`: return once the wanted leaves are built; the wanted HLOD parents keep loading and fade in as they
    // arrive (docs/MUNICIPAL.md R8). Only for a viewer that draws the base layer under tiles not drawn yet.
    async prime(aspect, view = null, {near = false, firstTiles = []} = {}) {
      const {camera, aimAt} = primeCamera(aspect, view);
      update(camera, aimAt, view?.radius ?? null);
      primeKeys = manager.wanted().map(record => record.key);
      manager.pin(primeKeys);
      // Let the viewer start shader warm-up once the landmark and slope are ready.
      // Other home tiles remain pinned for water and street detail as usual.
      if (near && firstTiles.length) await manager.whenBuilt(firstTiles);
      else await (near ? manager.nearReady() : manager.ready());
      manager.forgetShown();
      if (!manifest.wrapped) addWaterProxy();
    },
    // Viewer parts built once from the terrain under them (water banks, fountains) wait for the opening tiles
    // that can load within the memory ceiling. Base elevation covers the rest (docs/MUNICIPAL.md R8).
    openingBuilt() {
      const built = manager.whenBuilt(primeKeys);
      if (!built) { manager.unpin(); return null; }
      return built.then(() => manager.unpin());
    },
    // Start downloading what prime(aspect, view) will load, as soon as the manifest is read (docs/MUNICIPAL.md
    // R8): same camera, same selection. Returns the selected keys.
    startDownloads(aspect, view = null, focusOpening = false) {
      const {camera, aimAt} = primeCamera(aspect, view);
      camera.updateMatrixWorld();
      return manager.prefetchFor(camera, aimAt, loadRadius(view?.radius ?? null), focusOpening);
    },
    legendCounts: () => manifest.wrapped ? null : legendCounts(manifest),
    detailsNow: (feature, architecture) => manager.detailsNow(feature, architecture),
    details: (feature, architecture) => manager.details(feature, architecture),
    ownerOf: manager.ownerOf,
    needsProps: manager.needsProps,
    stats: () => manager.stats(),
  };
}
