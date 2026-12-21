// docs/MUNICIPAL.md: the compute part of one tile off the main thread. Receives {id, tile, info},
// answers {id, result, timings} with every typed array transferred, or {id, error}.
// HLOD parents (3.1): {id, parent: {urls, buffers, level, column, row}, info} parses the leaves' render files
// (`buffers`, prefetched and transferred by the main thread; fetched here where missing) and
// runs hlod-bake.js parentOutput (merge, computeTile, light field); it answers with the result plus `slim`, the
// little the main thread needs of the merged data (feature ids for picking references, lamps, terrain windows).
// With `parent.baked` ({url, generator}, docs/MUNICIPAL.md) the same output is read from the file
// game/scripts/bake-parents.mjs wrote at build time instead; when that fails (missing file, another generator)
// the answer is {id, bakedFailed: reason} and the builder asks again without `baked`.
import {computeTile, indexOutput, transferables} from './geometry.js';
import {geometryReady} from './geometry-optimize.js';
import {parcelRaster, terrainParcels} from './land-cover.js';
import {parentOutput, decodeBaked} from './hlod-bake.js';
import {compactNormals, packTreeStubs, wrapV1} from './tile-build.js';
import {packTerrainMosaic} from './terrain-transfer.js';
import {HIDE_ALL_PARTS_M, packCoarseLamps} from './lamp-transfer.js';

const decoder = new TextDecoder();

async function fetchJson(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Tile request failed (${response.status}): ${url}`);
  return response.json();
}

// The parcel map is rasterised here; the RGBA bytes (alpha is the detail class, so they must stay
// unpremultiplied) are transferred and wrapped in a DataTexture on the main thread.
function raster(result, parcels) {
  if (result.landCover && parcels?.length && typeof OffscreenCanvas !== 'undefined') {
    let canvas;
    try {
      result.landCover.raster = parcelRaster(parcels, result.landCover, (w, h) => (canvas = new OffscreenCanvas(w, h)));
    } finally {
      // getImageData returned an independent buffer. Release the backing
      // store before the next tile rather than waiting for worker GC.
      if (canvas) canvas.width = 0;
    }
  }
}

async function bakedParent(baked, signal) {
  const t0 = performance.now();
  const response = await fetch(baked.url, {signal});
  if (!response.ok) throw new Error(`Baked parent request failed (${response.status}): ${baked.url}`);
  // Inflated while it downloads (the file is stored gzip-compressed, bake-parents.mjs).
  const bytes = await (baked.encoding === 'gzip' ? new Response(response.body.pipeThrough(new DecompressionStream('gzip'))) : response).arrayBuffer();
  const t1 = performance.now();
  const {value} = await decodeBaked(bytes, {generator: baked.generator, key: baked.key});
  return {...value, timings: {fetch: t1 - t0, decode: performance.now() - t1}};
}

// Narrow the attributes before transfer. The main thread never receives
// both the full and compact copies. Landmark highlights retain float normals.
function compact(result) {
  for (const item of result.items) {
    if (item.type === 'mesh' || item.type === 'batch') compactNormals(item.geometry);
  }
}

let downloading = null;
self.onmessage = async ({data}) => {
  if (data.cancel != null) {
    if (downloading?.id === data.cancel) downloading.controller.abort();
    return;
  }
  const {id, info} = data;
  try {
    const t0 = performance.now();
    if (data.parent) {
      const {urls, level, column, row, baked} = data.parent;
      let output = null;
      if (baked) {
        const controller = new AbortController();
        downloading = {id, controller};
        try {
          output = await bakedParent(baked, controller.signal);
          if (controller.signal.aborted) return self.postMessage({id, cancelled: true});
        } catch (error) {
          self.postMessage(controller.signal.aborted ? {id, cancelled: true} : {id, bakedFailed: error?.message ?? String(error)});
          return;
        } finally {
          downloading = null;
        }
      } else {
        // `buffers`: the inputs the main thread prefetched (parent-prefetch.js), transferred; null entries
        // (failed downloads) are fetched here.
        const {buffers} = data.parent;
        const children = await Promise.all(urls.map((url, i) => buffers?.[i] ? JSON.parse(decoder.decode(buffers[i])) : fetchJson(url)));
        const fetched = performance.now();
        output = parentOutput(children, {level, column, row}, info);
        output.timings.fetch = fetched - t0;
      }
      const t1 = performance.now();
      raster(output.result, output.parcels);
      // Built or decoded, a parent is triangle soup here; the leaves' indexed form goes to the GPU (geometry.js
      // indexOutput). Before compact(): the new arrays are the ones narrowed and transferred.
      const t2 = performance.now();
      indexOutput(output.result, info);
      if (info.lean) compact(output.result);
      const timings = {...output.timings, raster: t2 - t1, index: performance.now() - t2, baked: Boolean(baked)};
      const transfers = transferables(output.result);
      if (output.result.lightField && info.dropBelow >= HIDE_ALL_PARTS_M) {
        output.slim.street_lighting = packCoarseLamps(output.slim.street_lighting, transfers);
      }
      output.slim.terrainMosaic = packTerrainMosaic(output.slim.terrainMosaic);
      transferables(output.slim.terrainMosaic, transfers);
      output.slim.ids.vegetation = packTreeStubs(output.slim.ids.vegetation, transfers);
      self.postMessage({id, result: output.result, slim: output.slim, timings}, [...transfers]);
      return;
    }
    let tile = data.tile, fetchMs = 0, source = null;
    if (data.bytes) {
      // Return the original text for picking. Cloning the parsed graph would
      // deserialize thousands of objects even when the camera has moved on.
      source = decoder.decode(data.bytes);
      tile = JSON.parse(source);
      fetchMs = performance.now() - t0;
    }
    if (data.url) {
      const scene = await fetchJson(data.url);
      if (scene?.version !== 1 || !scene.buildings) {
        self.postMessage({id, notScene: true});
        return;
      }
      tile = wrapV1(scene);
      fetchMs = performance.now() - t0;
    }
    // A scene that sets info.roofTolerance loads the roof simplifier (meshoptimizer wasm) here, once per worker.
    if (info.roofTolerance > 0) await geometryReady();
    const t1 = performance.now();
    const result = computeTile(tile, info);
    const t2 = performance.now();
    raster(result, result.landCover ? terrainParcels(tile) : null);
    if (info.lean && !tile.v1) compact(result);
    const t3 = performance.now();
    self.postMessage({id, result, source, timings: {fetch: fetchMs, compute: t2 - t1, raster: t3 - t2}}, [...transferables(result)]);
  } catch (error) {
    self.postMessage({id, error: error?.stack ?? String(error)});
  }
};
