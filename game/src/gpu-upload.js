// GPU uploads spread over frames (docs/MUNICIPAL.md). three uploads a texture or a geometry the first
// time it is drawn, all at once: a streamed tile's 20 MB light field or 2000² parcel raster, or its few
// megabytes of vertex buffers, then cost one long frame when the tile is shown. These helpers upload them
// before, in slices of at most SLICE_BYTES per call.

import * as THREE from 'three';

export const SLICE_BYTES = 4 << 20;

const formats = {[THREE.RGBAFormat]: 'RGBA', [THREE.RGFormat]: 'RG', [THREE.RedFormat]: 'RED'};
const channels = {RGBA: 4, RG: 2, RED: 1};

// CPU copies nothing reads once the texture is on the GPU (a streamed tile's parcel raster, an HLOD parent's
// coarse light field): `releaseAfterUpload(texture)` drops `image.data` after the upload, through three's own
// upload (onUpdate) or the sliced one below. Several megabytes per tile of JS heap (docs/MUNICIPAL.md,
// R1). Only for textures that are never updated again: a later re-upload would have no data.
const RELEASE = Symbol('release after upload');
export function releaseAfterUpload(texture) {
  if (!texture?.isDataTexture || texture[RELEASE]) return texture;
  texture[RELEASE] = true;
  const previous = texture.onUpdate;
  // three also calls onUpdate after allocating storage only (source.dataReady false, the sliced path below).
  texture.onUpdate = updated => {
    previous?.(updated);
    if (updated.source.dataReady) releaseData(updated);
  };
  return texture;
}
function releaseData(texture) {
  if (texture[RELEASE] && texture.image?.data) texture.image.data = null;
}
export const releasedAfterUpload = texture => Boolean(texture?.[RELEASE]);

export function needsTextureUpload(renderer, texture) {
  const properties = renderer.properties.get(texture);
  return Boolean(texture.image) && !(properties.__webglTexture && properties.__version === texture.version);
}

// Returns step(): uploads the next rows of a DataTexture and returns true once the texture is complete.
// Small or non-data textures upload in one step (renderer.initTexture).
export function textureUploader(renderer, texture, maxBytes = SLICE_BYTES) {
  const image = texture.image, data = image?.data;
  if (!needsTextureUpload(renderer, texture)) return () => true;
  const format = formats[texture.format];
  if (texture.isDataArrayTexture && data && data.byteLength > maxBytes && texture.mipmaps.length === 0) {
    return arrayUploader(renderer, texture, maxBytes);
  }
  const sliced = texture.isDataTexture && !texture.isDataArrayTexture && !texture.isData3DTexture && format &&
    texture.type === THREE.UnsignedByteType && data instanceof Uint8Array && texture.mipmaps.length === 0 &&
    data.byteLength > maxBytes;
  if (!sliced) return () => {
    renderer.initTexture(texture);
    return true;
  };
  // Storage only (three allocates with texStorage2D and skips the data), then rows with texSubImage2D.
  texture.source.dataReady = false;
  renderer.initTexture(texture);
  texture.source.dataReady = true;
  const gl = renderer.getContext();
  const rowBytes = image.width * channels[format];
  const rows = Math.max(1, Math.floor(maxBytes / rowBytes));
  let y = 0;
  return () => {
    if (y >= image.height) return true;
    const handle = renderer.properties.get(texture).__webglTexture;
    if (!handle) return true;  // disposed meanwhile
    const height = Math.min(rows, image.height - y);
    renderer.state.bindTexture(gl.TEXTURE_2D, handle);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, texture.unpackAlignment);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y, image.width, height, gl[format], gl.UNSIGNED_BYTE, data, y * rowBytes);
    y += height;
    if (y >= image.height && texture.generateMipmaps) gl.generateMipmap(gl.TEXTURE_2D);
    if (y >= image.height) releaseData(texture);
    return y >= image.height;
  };
}

// Runs a step() from textureUploader or geometryUploader to the end in slices: steps run back to back for about
// `sliceMs`, then `pause()` (a frame yield) gives the browser its turn, so no slice is a long task whatever the size
// of the upload. With `pauseFirst` the first slice also waits, to leave the caller's own task before the uploads start.
// Resolves once step() has returned true.
export async function uploadSliced(step, pause, {sliceMs = 6, pauseFirst = false, clock = () => performance.now()} = {}) {
  if (pauseFirst) await pause();
  let slice = clock();
  while (!step()) {
    if (clock() - slice >= sliceMs) {
      await pause();
      slice = clock();
    }
  }
}

// Three uploads each dirty layer separately and regenerates the entire mip
// chain after each batch. New facade and roof arrays are not sampled until
// complete, so upload contiguous RGBA layers and build the mip chain once.
function arrayUploader(renderer, texture, maxBytes) {
  const {width, height, depth, data} = texture.image;
  const layerBytes = data.byteLength / depth;
  const layers = Math.max(1, Math.floor(maxBytes / layerBytes));
  const rgba = texture.format === THREE.RGBAFormat && texture.type === THREE.UnsignedByteType &&
    data instanceof Uint8Array && layerBytes === width * height * 4 &&
    !texture.flipY && !texture.premultiplyAlpha && (width * 4) % texture.unpackAlignment === 0;
  texture.source.dataReady = false;
  texture.clearLayerUpdates();
  try { renderer.initTexture(texture); } finally { texture.source.dataReady = true; }
  let z = 0;
  return () => {
    if (z >= depth) return true;
    const handle = renderer.properties.get(texture).__webglTexture;
    if (!handle) return true;
    const end = Math.min(depth, z + layers);
    if (!rgba) {
      for (; z < end; z++) texture.addLayerUpdate(z);
      texture.needsUpdate = true;
      renderer.initTexture(texture);
      return z >= depth;
    }
    const gl = renderer.getContext();
    renderer.state.bindTexture(gl.TEXTURE_2D_ARRAY, handle);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, texture.unpackAlignment);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
    gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, z, width, height, end - z,
      gl.RGBA, gl.UNSIGNED_BYTE, data, z * layerBytes);
    z = end;
    if (z === depth) {
      if (texture.generateMipmaps) gl.generateMipmap(gl.TEXTURE_2D_ARRAY);
      texture.onUpdate?.(texture);
    }
    return z >= depth;
  };
}

// The viewer's renderer, for modules that pre-upload shared textures (fabric-materials.js); null in tests
// and tools without one.
let current = null, currentUploads = null;
export function setUploadRenderer(renderer, uploads = null) {
  current = renderer;
  currentUploads = uploads;
  warmStandIns(renderer);
}
export const uploadRenderer = () => current;
export const nextFrame = () => new Promise(resolve => requestFrame(() => resolve()));

// All tiles waiting for new facade or roof layers share this upload. Give it
// a foreground slot in the tile queue instead of starting another upload
// loop alongside the terrain on an already late frame.
export async function uploadMaterialArray(renderer, texture, uploads = currentUploads) {
  const grant = uploads ? last => uploads(last, () => true, () => -1) : nextFrame;
  let last = uploads ? await grant(null) : null;
  const step = textureUploader(renderer, texture);
  while (!step()) last = await grant(last);
}

// requestAnimationFrame for loading work (docs/MUNICIPAL.md, R6). A hidden page runs no animation
// frames, so uploads paced by frames stopped and a page opened in the background did not load until shown
// (presets waited forever). While `document.hidden` the callback runs from a message-channel task instead:
// nothing is drawn then, so there are no frames to protect, and unlike setTimeout it is not throttled to once
// per second in background tabs. A request made while visible falls back the same way if the page is hidden
// before its frame comes. Visible pages keep plain requestAnimationFrame (same callbacks and timestamps).
const waitingFrames = new Set();
let watchingVisibility = false;
const pageHidden = () => globalThis.document?.hidden === true;
function soon(run) {
  if (typeof MessageChannel !== 'function') return void setTimeout(run, 0);
  const channel = new MessageChannel();
  channel.port1.onmessage = () => {
    channel.port1.close();
    run();
  };
  channel.port2.postMessage(0);
}
export function requestFrame(callback) {
  let done = false, id = null;
  const entry = {};
  const run = time => {
    if (done) return;
    done = true;
    waitingFrames.delete(entry);
    if (id !== null && time === undefined) globalThis.cancelAnimationFrame?.(id);
    callback(time ?? performance.now());
  };
  entry.fallback = () => soon(() => run());
  if (typeof requestAnimationFrame !== 'function' || pageHidden()) {
    entry.fallback();
    return;
  }
  id = requestAnimationFrame(run);
  waitingFrames.add(entry);
  if (!watchingVisibility && globalThis.document?.addEventListener) {
    watchingVisibility = true;
    document.addEventListener('visibilitychange', () => {
      if (!pageHidden()) return;
      for (const waiting of [...waitingFrames]) {
        waitingFrames.delete(waiting);
        waiting.fallback();
      }
    });
  }
}

// Vertex and index buffers of the meshes under `root`: returns step(), which uploads the next meshes up to
// maxBytes by drawing stand-ins that share their geometry (and instance attributes) into a 1×1 target with
// nothing to draw (draw range 0). The tile's own objects are not touched. True once all are uploaded.
let scratch = null;
function scratchScene() {
  if (scratch) return scratch;
  const scene = new THREE.Scene();
  scene.overrideMaterial = new THREE.MeshBasicMaterial();
  scene.matrixWorldAutoUpdate = false;
  const target = new THREE.WebGLRenderTarget(1, 1, {depthBuffer: false});
  const camera = new THREE.OrthographicCamera();
  scratch = {scene, target, camera};
  return scratch;
}
// The stand-ins' programs (plain, instanced, instanced with colours), compiled in the background once: a
// program first linked in a draw waits for every compile queued before it (100–250 ms during streaming).
let warmed = null;
function warmStandIns(renderer) {
  if (warmed?.renderer === renderer) return warmed.done;
  const {scene, camera} = scratchScene();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0, 0, 0, 0, 0, 0, 0], 3));
  const coloured = new THREE.InstancedMesh(geometry, scene.overrideMaterial, 1);
  coloured.setColorAt(0, new THREE.Color());
  const meshes = [new THREE.Mesh(geometry, scene.overrideMaterial), new THREE.InstancedMesh(geometry, scene.overrideMaterial, 1), coloured];
  for (const mesh of meshes) scene.add(mesh);
  const state = {renderer, ready: false};
  // Programs depend on the target (output colour space, tone mapping): compile for the 1×1 target.
  const previous = renderer.getRenderTarget();
  renderer.setRenderTarget(scratch.target);
  const compiled = renderer.compileAsync(scene, camera);
  renderer.setRenderTarget(previous);
  state.done = compiled.catch(() => {}).finally(() => {
    geometry.dispose();
    state.ready = true;
  });
  scene.clear();
  warmed = state;
  return state.done;
}

function geometryBytes(geometry, mesh, first) {
  let bytes = 0;
  if (first) {
    bytes += geometry.index?.array.byteLength ?? 0;
    for (const attribute of Object.values(geometry.attributes)) bytes += attribute.array?.byteLength ?? 0;
  }
  if (mesh.isInstancedMesh) bytes += mesh.instanceMatrix.array.byteLength + (mesh.instanceColor?.array.byteLength ?? 0);
  return bytes;
}
// Buffers cost more per byte than texture rows here (bufferData 8–14 ms per 1.4 MB on ANGLE/Metal): half a slice.
export function geometryUploader(renderer, root, maxBytes = SLICE_BYTES / 2) {
  const queue = [];
  const seen = new Set();
  root.traverse(object => {
    if (!object.isMesh || object.isBatchedMesh || !object.geometry || seen.has(object.geometry) && !object.isInstancedMesh) return;
    seen.add(object.geometry);
    queue.push(object);
  });
  // Charge the shared vertex buffers only once, but upload each instance matrix.
  seen.clear();
  let index = 0;
  return () => {
    if (index >= queue.length) return true;
    warmStandIns(renderer);
    if (!warmed.ready) return false;
    const {scene, target, camera} = scratchScene();
    let bytes = 0;
    const ranges = new Map();
    while (index < queue.length && (bytes === 0 || bytes < maxBytes)) {
      const mesh = queue[index];
      const geometry = mesh.geometry;
      if (!geometry.attributes.position) { index++; continue; }
      const cost = geometryBytes(geometry, mesh, !seen.has(geometry));
      if (bytes && bytes + cost > maxBytes) break;
      index++;
      bytes += cost;
      seen.add(geometry);
      let proxy;
      if (mesh.isInstancedMesh) {
        proxy = new THREE.InstancedMesh(geometry, scene.overrideMaterial, 0);
        proxy.instanceMatrix = mesh.instanceMatrix;
        proxy.instanceColor = mesh.instanceColor;
        proxy.count = mesh.count;
      } else proxy = new THREE.Mesh(geometry, scene.overrideMaterial);
      proxy.frustumCulled = false;
      scene.add(proxy);
      // Instanced batches can share geometry while uploading distinct instance matrices.
      // Keep the original range once so later proxies cannot restore the temporary zero.
      if (!ranges.has(geometry)) ranges.set(geometry, geometry.drawRange.count);
      geometry.drawRange.count = 0;
    }
    const previous = renderer.getRenderTarget(), {autoClear, sortObjects} = renderer;
    const {autoReset} = renderer.info, counts = {...renderer.info.render};
    renderer.info.autoReset = false;
    renderer.autoClear = false;
    // Nothing is drawn. Sorting would compute bounds for every instance of
    // every temporary proxy, including the full trunk lists of new forests.
    renderer.sortObjects = false;
    renderer.setRenderTarget(target);
    try {
      renderer.render(scene, camera);
    } finally {
      renderer.setRenderTarget(previous);
      renderer.autoClear = autoClear;
      renderer.sortObjects = sortObjects;
      renderer.info.autoReset = autoReset;
      Object.assign(renderer.info.render, counts);
      for (const [geometry, count] of ranges) geometry.drawRange.count = count;
      scene.clear();
    }
    return index >= queue.length;
  };
}

// Assembly and uploads already have independent queues. During a camera move
// give them a shared turn so a completed worker and an upload cannot both
// consume the last few milliseconds of a paint. A late frame can be skipped
// only once, even if every subsequent frame is late.
export function motionFrames(schedule = requestFrame, clock = () => performance.now()) {
  const queue = [];
  let until = -Infinity, deferredAt = null;
  const moving = () => clock() < until && !pageHidden();
  function run(time) {
    if (!moving()) {
      const previous = deferredAt;
      deferredAt = null;
      for (const callback of queue.splice(0)) callback(time, previous);
      return;
    }
    // Leave room for one assembly slice plus the browser's own work.
    if (deferredAt === null && clock() - time > 1000 / 60 - 4) {
      deferredAt = time;
      schedule(run);
      return;
    }
    const next = queue.shift(), previous = deferredAt;
    deferredAt = queue.length ? time : null;
    if (queue.length) schedule(run);
    next(time, previous);
  }
  return {
    cameraMoved(time) { until = time + 100; },
    request(callback) {
      if (!moving() && !queue.length) return schedule(callback);
      queue.push(callback);
      if (queue.length === 1) schedule(run);
    },
  };
}

// Share the frame's upload slots across tiles. A burst of completed workers
// must not give every tile a full upload allowance in the very same frame.
// Order ready slices by the live camera priority, promoting long waits.
export function sharedUploads(schedule = requestFrame, clock = () => performance.now()) {
  let queue = [], previous = null, singleSlots = 0;
  function frame(now, deferredAt = null) {
    const ready = [], waiting = [];
    const start = clock(), late = start - now >= 9;
    for (const item of queue) {
      // An intentionally skipped upload slot is not a slow display frame.
      // Use the last actual animation frame when checking the GPU backlog.
      const last = deferredAt ?? item.last ?? previous;
      const calm = last !== null && now - last < 34;
      item.last = now;
      item.age++;
      if (!item.live()) { item.resolve(now); continue; }
      item.rank = item.priority();
      item.calm = calm;
      // On a slow device ten frames can take several seconds per slice.
      // Admit one waiting foreground slice even without a calm frame.
      if (calm || item.age > 10 || item.rank < 0 || (Number.isFinite(item.rank) && start - item.since >= 64)) ready.push(item);
      else waiting.push(item);
    }
    previous = now;
    const rank = item => item.age > 24 || (item.age > 12 && Number.isFinite(item.rank)) ? -item.age : item.rank;
    ready.sort((a,b) => rank(a) - rank(b));
    // The animation and vehicle pass can already have spent most of a
    // 60 Hz frame. Leave room for compositing instead of issuing both
    // upload batches then. Always allow one to avoid starving detail.
    const slots = late || !ready[0]?.calm ? 1 : 2;
    // Keep a foreground slot for the nearest facades, even when many
    // off-camera uploads have aged past the promotion threshold. Give
    // those jobs a turn on every fourth single-slot frame as well.
    if (slots === 2 || ++singleSlots % 4 !== 0) {
      const foreground = ready.findIndex(item => item.rank < 4);
      if (foreground > 0) ready.unshift(...ready.splice(foreground, 1));
    }
    for (const item of ready.splice(0, slots)) item.resolve(now);
    queue = ready.concat(waiting);
    if (queue.length) schedule(frame);
  }
  return (last, live, priority) => new Promise(resolve => {
    queue.push({last, live, priority, resolve, age: 0, since: clock()});
    if (queue.length === 1) schedule(frame);
  });
}
