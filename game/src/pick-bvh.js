// Picking on merged batch geometry (docs/MUNICIPAL.md, "Picking with three-mesh-bvh"). A click used to
// test every triangle of every building, landmark and street-space batch (60–75 ms on the pilot). A bounding
// volume hierarchy per geometry makes a raycast logarithmic in its triangle count.
//
// - BVHs are built off the main thread by three-mesh-bvh's worker, one geometry at a time, in idle time;
//   the main thread only copies the position and index arrays and reads back the serialised tree.
// - `indirect: true` leaves the index buffer untouched, so drawing order and face indices (entryAt,
//   featureAt) stay exactly as before.
// - Mesh.prototype.raycast uses the BVH only when the geometry has one and its position and index arrays
//   are the ones it was built from; otherwise it is three.js's own raycast. A click before the BVH is
//   ready is just slower.
import {Mesh} from 'three';
import {MeshBVH} from 'three-mesh-bvh';
import {GenerateMeshBVHWorker} from 'three-mesh-bvh/src/workers/GenerateMeshBVHWorker.js';

const MIN_TRIANGLES = 256;
const queue = [], queued = new WeakSet();
let generator = null, running = false, releaseTimer;

const original = Mesh.prototype.raycast;
Mesh.prototype.raycast = function raycast(raycaster, intersects) {
  const bvh = this.geometry?.boundsTree;
  if (bvh && current(this.geometry, bvh)) return bvh.raycastObject3D(this, raycaster, intersects);
  return original.call(this, raycaster, intersects);
};

function current(geometry, bvh) {
  const position = geometry.attributes.position;
  return bvh.source.position === position.array && bvh.source.version === position.version &&
    bvh.source.index === (geometry.index?.array ?? null);
}

const triangles = geometry => (geometry.index ? geometry.index.count : geometry.attributes.position?.count ?? 0) / 3;

// three-mesh-bvh builds over the geometry's draw range. A tiered landmark batch (landmark-tiers.js) far from the camera draws
// a prefix of its index, but the tree is built once and used at every distance, so it always covers the whole index.
const wholeIndex = geometry => geometry.index && (geometry.drawRange.start !== 0 || geometry.drawRange.count < geometry.index.count)
  ? {range: {start: 0, count: geometry.index.count}} : {};

// Queue BVH builds for the meshes under `roots` that lack one. Cheap: one traversal, no geometry work.
export function ensurePickBVH(roots, releaseIdle = false) {
  if (globalThis.__bisect?.has('noBvh')) return;
  for (const root of roots) if (root?.isObject3D) root.traverse(object => {
    const geometry = object.geometry;
    if (!object.isMesh || object.isSkinnedMesh || !geometry?.attributes.position || queued.has(geometry)) return;
    if (geometry.morphAttributes?.position || geometry.attributes.position.isInterleavedBufferAttribute) return;
    if (triangles(geometry) < MIN_TRIANGLES) return;
    queued.add(geometry);
    let disposed = false;
    geometry.addEventListener('dispose', () => { disposed = true; });
    queue.push({geometry, disposed: () => disposed});
  });
  pump(releaseIdle);
}

const idle = () => new Promise(resolve => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(() => resolve(), {timeout: 200});
  else setTimeout(resolve, 16);
});

async function pump(releaseIdle) {
  if (running || !queue.length) return;
  clearTimeout(releaseTimer);
  running = true;
  generator ??= new GenerateMeshBVHWorker();
  while (queue.length) {
    const {geometry, disposed} = queue.shift();
    if (disposed()) continue;
    await idle();
    if (disposed()) continue;
    const position = geometry.attributes.position, source = {position: position.array, version: position.version,
      index: geometry.index?.array ?? null};
    try {
      const bvh = await generator.generate(geometry, {indirect: true, maxLeafSize: 10, ...wholeIndex(geometry)});
      if (disposed()) continue;
      bvh.source = source;
      if (current(geometry, bvh)) geometry.boundsTree = bvh;
      else queued.delete(geometry);  // changed during the build: built again on the next ensurePickBVH
    } catch (error) {
      console.warn('Pick BVH build failed', error);
    }
  }
  running = false;
  // Completed trees live on geometry, independently of the builder.
  if (releaseIdle) releaseTimer = setTimeout(() => {
    if (!running && !queue.length) {
      generator?.dispose();
      generator = null;
    }
  }, 8000);
}

// Terminal page teardown only. An idle build may still be awaiting a worker response.
export function releasePickBVH() {
  clearTimeout(releaseTimer);
  queue.length = 0;
  generator?.dispose();
  generator = null;
}

// Synchronous build, for tests.
export function buildPickBVH(geometry) {
  const position = geometry.attributes.position;
  const bvh = new MeshBVH(geometry, {indirect: true, maxLeafSize: 10, ...wholeIndex(geometry)});
  bvh.source = {position: position.array, version: position.version, index: geometry.index?.array ?? null};
  geometry.boundsTree = bvh;
  return bvh;
}
