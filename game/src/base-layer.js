// L0 base layer (game/README.md, game/README.md): the whole camera area as one terrain mesh
// with a painted ground texture (water, green areas, land use, roads by class), drawn under and beyond the
// detailed tiles at every zoom, plus district names. Built by `./city municipal base` (harness/base_layer.py) and referenced
// from the manifest as `base`; a scene without one simply has no base layer.
//
// - Loaded once at start, decoded and painted in a worker (base-worker.js), so the first recognizable frame
//   does not wait for the detailed tiles.
// - Detail coverage: the rectangles of the detailed district grids (manifest terrain.lattices). In the game view
//   tile ground is drawn only inside them (clipGround, installed on every tile ground material through
//   land-cover.js setGroundPatch); a tile's square outside them would otherwise be flat grey.
// - At the edge of detailed coverage, the tile vertices descend or rise to the triangular base surface.
//   The 20 m coverage mask keeps the base visible through loading and under the very end of this overlap.
// - The texture fades into the haze colour over the last EDGE_M of the base rectangle: no hard edge.
// Nothing here names a place.
import * as THREE from 'three';
import {assembleLandmark} from './architecture.js';
import {GROUND_BASE_COLOR_HOOK, GROUND_DEBUG, GROUND_DEBUG_OUTPUT, groundDebugShader, landCoverGrain} from './land-cover.js';

import {footprintShape} from './footprint-shape.js';
import {ordinaryBuilding} from './building-fabric.js';
import {baseFabricMaterials} from './fabric-materials.js';
import {basePalette, localPalette, sampleBaseHeight} from './base-paint.js';
import {releaseAfterUpload, textureUploader, uploadSliced} from './gpu-upload.js';
import {trimTerrainRows} from './city-ranges.js';
import {darkness, toneAtNight} from './building-light.js';
import {drawnLeaves} from './hlod-fade.js';
import {nightStructures} from './night-look.js';

const SINK = 0.4;          // metres below the tile ground, so tile edges overlap the base
const EDGE_M = 1200;       // fade to the haze colour at the edge of the base rectangle
const MASK_STEP = 20;      // metres per mask texel
const LABEL_FROM = 1400;   // camera distance at which district names start to show
const GROUND_STRIP_BYTES = 2 << 20;   // one texSubImage2D strip of the ground map (about 2 ms on a laptop, ANGLE/Metal)

// The overview has only RGB, with road and water strokes already painted over the imagery.
// Match their swatches before grain and night tint, fading out at filtered edges.
function paintedSurfaces({road, casing, water}) {
  const distance = hex => `distance(rgb, vec3(${new THREE.Color(hex).toArray().map(v => v.toFixed(6))}))`;
  const streets = [casing, road.major, road.primary, road.secondary, road.tertiary, road.local, road.service];
  const nearest = streets.map(distance).reduce((a, b) => `min(${a}, ${b})`);
  return `1.0 - smoothstep(vec2(0.002), vec2(0.010), vec2(${nearest}, ${distance(water)}))`;
}

// The base worker, started before the manifest arrives (warmBaseWorker), so its script is not queued behind the
// opening view's tile files on the browser's connections (docs/MUNICIPAL.md R8). The first base layer takes it.
let warmWorker = null;
const baseWorker = () => new Worker(new URL('./base-worker.js', import.meta.url), {type: 'module'});
export function warmBaseWorker() {
  if (!warmWorker && typeof Worker !== 'undefined') warmWorker = baseWorker();
}
// A warm worker no base layer took (the scene has none).
export function releaseBaseWorker() {
  warmWorker?.terminate();
  warmWorker = null;
}

// Red controls height outside the surveyed area. Green feathers land colour inside its
// perimeter. Measure from the union so two neighbouring survey windows have no internal seam.
export function coverageChannels(surveyed, heightBlend, width, height) {
  const distance = surveyed.slice();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (distance[i]) distance[i] = Math.min(3, 1 + (x ? distance[i - 1] : 0), 1 + (y ? distance[i - width] : 0));
    }
  }
  const pixels = new Uint8Array(2 * distance.length);
  for (let y = height - 1; y >= 0; y--) {
    for (let x = width - 1; x >= 0; x--) {
      const i = y * width + x;
      distance[i] = Math.min(distance[i], 1 + (x + 1 < width ? distance[i + 1] : 0),
        1 + (y + 1 < height ? distance[i + width] : 0));
      pixels[2 * i] = heightBlend[i];
      pixels[2 * i + 1] = distance[i] >= 3 ? 255 : distance[i] === 2 ? 128 : 0;
    }
  }
  return pixels;
}

// Limit the survey height blend at the outside of the union of actual tile ground.
// Two zero texels ensure linear sampling is zero at even a sub-texel-aligned boundary;
// the following four texels ease back to the original height. Shared leaf edges stay inside.
export function tileBoundaryBlend(heightBlend, rectangles, baseRect, width, height, step = MASK_STEP) {
  const distance = new Uint8Array(width * height);
  for (const [x0, z0, x1, z1] of rectangles) {
    const i0 = Math.max(0, Math.ceil((x0 - baseRect[0]) / step - 0.5));
    const i1 = Math.min(width, Math.ceil((x1 - baseRect[0]) / step - 0.5));
    const j0 = Math.max(0, Math.ceil((z0 - baseRect[1]) / step - 0.5));
    const j1 = Math.min(height, Math.ceil((z1 - baseRect[1]) / step - 0.5));
    for (let j = j0; j < j1; j++) distance.fill(6, j * width + i0, j * width + i1);
  }
  for (let j = 0; j < height; j++) for (let i = 0; i < width; i++) {
    const k = j * width + i;
    if (distance[k]) distance[k] = Math.min(distance[k], 1 + (i ? distance[k - 1] : 0), 1 + (j ? distance[k - width] : 0));
  }
  const result = new Uint8Array(distance.length);
  for (let j = height - 1; j >= 0; j--) for (let i = width - 1; i >= 0; i--) {
    const k = j * width + i;
    distance[k] = Math.min(distance[k], 1 + (i + 1 < width ? distance[k + 1] : 0),
      1 + (j + 1 < height ? distance[k + width] : 0));
    const t = Math.max(0, Math.min(1, (distance[k] - 2) / 4));
    result[k] = Math.round(heightBlend[k] * t * t * (3 - 2 * t));
  }
  return result;
}

// Only texels entirely inside a ground rectangle participate in the drawn mask.
function maskBounds([x0, z0, x1, z1], [x, z], width, height) {
  return [
    Math.max(0, Math.ceil((x0 - x) / MASK_STEP)), Math.max(0, Math.ceil((z0 - z) / MASK_STEP)),
    Math.min(width, Math.floor((x1 - x) / MASK_STEP)), Math.min(height, Math.floor((z1 - z) / MASK_STEP)),
  ];
}

// Three r180's texture update ranges assume RGBA. Use the same WebGL2 upload path as
// gpu-upload.js for R/RG, keeping the complete CPU image for the first draw and context recovery.
function uploadMaskRect(renderer, mask, x, y, width, height, stride) {
  const props = renderer.properties?.get(mask);
  if (!props?.__webglTexture || props.__version !== mask.version) {
    mask.needsUpdate = true;
    return;
  }
  const gl = renderer.getContext();
  renderer.state.bindTexture(gl.TEXTURE_2D, props.__webglTexture);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, mask.unpackAlignment);
  gl.pixelStorei(gl.UNPACK_ROW_LENGTH, mask.image.width);
  try {
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, width, height, stride === 2 ? gl.RG : gl.RED,
      gl.UNSIGNED_BYTE, mask.image.data, (y * mask.image.width + x) * stride);
  } finally {
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  }
}

// A pan usually adds or removes a single strip of tiles. Repaint its bounding rectangle
// from all overlapping leaves, including any that stayed drawn while their neighbours faded.
export function createDrawnMask(renderer, tileGround, baseRect, width, height, core, coverage) {
  const stride = coverage ? 2 : 1;
  const data = new Uint8Array(width * height * stride);
  const texture = new THREE.DataTexture(data, width, height, coverage ? THREE.RGFormat : THREE.RedFormat);
  const bounds = new Map();
  for (const [key, ground] of tileGround) bounds.set(key, maskBounds(ground, baseRect, width, height));
  texture.needsUpdate = true;
  let previous = new Set();
  function update(keys) {
    let left = width, top = height, right = 0, bottom = 0;
    function include(key) {
      const box = bounds.get(key);
      if (!box || box[0] >= box[2] || box[1] >= box[3]) return;
      left = Math.min(left, box[0]);
      top = Math.min(top, box[1]);
      right = Math.max(right, box[2]);
      bottom = Math.max(bottom, box[3]);
    }
    for (const key of previous) if (!keys.has(key)) include(key);
    for (const key of keys) if (!previous.has(key)) include(key);
    previous = keys;
    if (left >= right || top >= bottom) return false;
    for (let y = top; y < bottom; y++) data.fill(0, (y * width + left) * stride, (y * width + right) * stride);
    for (const key of keys) {
      const box = bounds.get(key);
      if (!box) continue;
      const x0 = Math.max(left, box[0]), x1 = Math.min(right, box[2]);
      const y0 = Math.max(top, box[1]), y1 = Math.min(bottom, box[3]);
      if (x0 >= x1) continue;
      for (let y = y0; y < y1; y++) for (let i = y * width + x0; i < y * width + x1; i++) {
        data[i * stride] = core[i];
        if (coverage) data[i * stride + 1] = coverage[i];
      }
    }
    uploadMaskRect(renderer, texture, left, top, right - left, bottom - top, stride);
    return true;
  }
  return {texture, update, get count() { return previous.size; }};
}

// releaseTextureData (phones): the ground overview and the detail window images drop their pixel copy once uploaded
// (gpu-upload.js releaseAfterUpload), about 20 MB on `low`. They are written once; a lost WebGL context cannot
// restore them, and the game then asks for a reload anyway. The coverage, mask and height textures are rewritten as
// tiles arrive and keep their data.
// pause: a frame yield (tile-build.js pauseFrame). With it the ground map (4096 px, 64 MB on the desktop profile) goes to
// the GPU in strips of 2 MB spread over a dozen short slices before `ready` settles, instead of one 90 to 110 ms
// texSubImage2D inside the first draw; without it (screenshot runs) three uploads the whole map at the first draw.
export function createBaseLayer({manifest, baseUrl, frame, manager, renderer, scene, labels, render, textureSize, releaseTextureData = false, pause = null}) {
  const entry = manifest.base;
  if (!entry?.file || entry.version !== 1) return null;
  const url = new URL(entry.file, new URL(baseUrl, location.href)).href;
  const [cx, cz] = frame.center;
  const group = new THREE.Group();
  group.name = 'Base layer (L0)';
  group.visible = false;
  scene.add(group);
  let buildingsVisible = true, backdropMesh = null;
  let mesh = null, heights = null, terrain = null, rect = null, tileGround = new Map();
  let drawnMask = null;
  // Static coverage texture over the base rectangle (known from the manifest before the file arrives).
  const baseRect = entry.rect;
  // For clipBeyondDrawn: the drawn-ground mask and the base rectangle in world metres (x, z, width, depth).
  const beyondMask = {value: null}, beyondRect = {value: new THREE.Vector4(baseRect[0] - cx, baseRect[1] - cz, baseRect[2] - baseRect[0], baseRect[3] - baseRect[1])};
  const maskSize = [Math.ceil((baseRect[2] - baseRect[0]) / MASK_STEP), Math.ceil((baseRect[3] - baseRect[1]) / MASK_STEP)];
  const coverageData = new Uint8Array(maskSize[0] * maskSize[1]);
  const city = frame.city;
  for (const lattice of manifest.terrain?.lattices ?? []) {
    const [w, s, e, n] = lattice.bbox;
    const [x0, z1] = city.project([w, s]), [x1, z0] = city.project([e, n]);
    const [i0, j0, i1, j1] = maskBounds([x0, z0, x1, z1], baseRect, ...maskSize);
    if (i0 < i1) for (let j = j0; j < j1; j++) coverageData.fill(255, j * maskSize[0] + i0, j * maskSize[0] + i1);
  }
  // Continue the tile surface for four mask texels beyond its source extent. Draw it down
  // onto the actual triangular base surface there, leaving detail heights intact on the inside.
  const blendWidth = 4 * MASK_STEP;
  const coverageBlend = coverageData.slice();
  for (const lattice of manifest.terrain?.lattices ?? []) {
    const [west, south, east, north] = lattice.bbox;
    const [x0, z0] = city.project([west, north]), [x1, z1] = city.project([east, south]);
    const i0 = Math.max(0, Math.floor((x0 - blendWidth - baseRect[0]) / MASK_STEP));
    const j0 = Math.max(0, Math.floor((z0 - blendWidth - baseRect[1]) / MASK_STEP));
    const i1 = Math.min(maskSize[0], Math.ceil((x1 + blendWidth - baseRect[0]) / MASK_STEP));
    const j1 = Math.min(maskSize[1], Math.ceil((z1 + blendWidth - baseRect[1]) / MASK_STEP));
    for (let j = j0; j < j1; j++) for (let i = i0; i < i1; i++) {
      const k = j * maskSize[0] + i;
      if (coverageBlend[k] === 255) continue;
      const x = baseRect[0] + (i + 0.5) * MASK_STEP, z = baseRect[1] + (j + 0.5) * MASK_STEP;
      const d = Math.hypot(Math.max(0, x0 - x, x - x1), Math.max(0, z0 - z, z - z1));
      const t = Math.max(0, 1 - d / blendWidth);
      coverageBlend[k] = Math.max(coverageBlend[k], Math.round(255 * t * t * (3 - 2 * t)));
    }
  }
  // Leave the base in place under the last part of the overlap, where both surfaces coincide.
  const coreData = coverageBlend.map(v => v > 32 ? 255 : 0);
  const maskPixels = coverageChannels(coverageData, coverageBlend, ...maskSize);
  const coverage = new THREE.DataTexture(maskPixels, maskSize[0], maskSize[1], THREE.RGFormat, THREE.UnsignedByteType);
  coverage.minFilter = coverage.magFilter = THREE.LinearFilter;
  coverage.generateMipmaps = false;
  coverage.needsUpdate = true;
  const coverageRect = {value: new THREE.Vector4(baseRect[0] - cx, baseRect[1] - cz, baseRect[2] - baseRect[0], baseRect[3] - baseRect[1])};
  const coverageMap = {value: coverage};
  const baseHeights = {value: null};
  // One camera-centred window adds local road and parcel detail without enlarging the city texture.
  // Both sources use sRGB textures. Three.js samples their RGB in the same linear colour space.
  const overviewReady = {value: 0};
  const overview = {value: null}, localMap = {value: null};
  const localRect = {value: new THREE.Vector4(0, 0, 1, 1)}, localActive = {value: 0};
  let detailWorker = null, pendingWindow = false, requestedWindow = null, installedWindow = null;
  let localImages = [];
  let requestRender = render;
  const localShader = `
    uniform sampler2D localGroundMap;
    uniform vec4 localGroundRect;
    uniform float localGroundActive;
    #define SNOW_BASE
    vec2 overviewSurfaces(vec3 rgb) { return ${paintedSurfaces(basePalette)}; }
    vec2 localSurfaces(vec3 rgb) { return ${paintedSurfaces(localPalette)}; }
    vec3 overviewPaint, localPaint;
    float localWeight, paintWeight = 0.0;
    vec2 paintedSurfaces() {
      if (paintWeight == 0.0) return vec2(0.0);
      if (localWeight == 0.0) return paintWeight * overviewSurfaces(overviewPaint);
      if (localWeight == 1.0) return paintWeight * localSurfaces(localPaint);
      return paintWeight * mix(overviewSurfaces(overviewPaint), localSurfaces(localPaint), localWeight);
    }
    vec3 localGroundColor(vec2 worldXZ, vec3 overviewColor, float share) {
      vec2 uv = (worldXZ - localGroundRect.xy) / localGroundRect.zw;
      vec2 edge = min(uv, 1.0 - uv);
      paintWeight = share;
      overviewPaint = localPaint = overviewColor;
      localWeight = localGroundActive * smoothstep(0.0, 0.14, min(edge.x, edge.y));
      if (localWeight <= 0.0) return overviewColor;
      localPaint = texture2D(localGroundMap, uv).rgb;
      return mix(overviewColor, localPaint, localWeight);
    }`;
  function bindLocal(shader) {
    shader.uniforms.localGroundMap = localMap;
    shader.uniforms.localGroundRect = localRect;
    shader.uniforms.localGroundActive = localActive;
  }
  function clipGround(material) {
    const previous = material.onBeforeCompile, previousKey = material.customProgramCacheKey();
    material.onBeforeCompile = (shader, renderer) => {
      previous?.call(material, shader, renderer);
      bindLocal(shader);
      shader.uniforms.groundOverview = overview;
      shader.uniforms.groundOverviewReady = overviewReady;
      shader.fragmentShader = shader.fragmentShader.replace(
        GROUND_BASE_COLOR_HOOK,
        localShader + `
        uniform sampler2D groundOverview;
        uniform float groundOverviewReady;
        vec3 groundBaseColor(vec2 worldXZ, vec3 fallbackColor, bool mapped) {
          vec2 uv = (worldXZ - detailRect.xy) / detailRect.zw;
          if (groundOverviewReady < 0.5 || any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) return fallbackColor;
          float confidence = mapped ? texture2D(detailCoverage, uv).g : 0.0;
          if (confidence >= 1.0) return fallbackColor;
          ${GROUND_DEBUG ? `if (!mapped) { vec2 luv = (worldXZ - localGroundRect.xy) / localGroundRect.zw; vec2 le = min(luv, 1.0 - luv);
            groundSource = localGroundActive * smoothstep(0.0, 0.14, min(le.x, le.y)) > 0.5 ? 2.0 : 3.0; }` : ''}
          return mix(localGroundColor(worldXZ, texture2D(groundOverview, uv).rgb, 1.0 - confidence), fallbackColor, confidence);
        }`);
      shader.uniforms.detailCoverage = coverageMap;
      shader.uniforms.detailRect = coverageRect;
      shader.uniforms.baseHeights = baseHeights;
      shader.vertexShader = `varying vec2 detailWorld;
        uniform sampler2D detailCoverage;
        uniform sampler2D baseHeights;
        uniform vec4 detailRect;
        uniform float groundOverviewReady;
        float baseSurface(vec2 uv) {
          ivec2 last = textureSize(baseHeights, 0) - 1;
          vec2 pos = clamp(uv, 0.0, 1.0) * vec2(last);
          ivec2 a = min(ivec2(pos), last - 1);
          vec2 t = pos - vec2(a);
          float b = texelFetch(baseHeights, a + ivec2(1,0), 0).r;
          float d = texelFetch(baseHeights, a + ivec2(0,1), 0).r;
          if (t.x + t.y <= 1.0) {
            float h = texelFetch(baseHeights, a, 0).r;
            return h + (b-h)*t.x + (d-h)*t.y;
          }
          float h = texelFetch(baseHeights, a + ivec2(1), 0).r;
          return h + (d-h)*(1.0-t.x) + (b-h)*(1.0-t.y);
        }
      ` + shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
        vec3 groundWorld = (modelMatrix * vec4(position, 1.0)).xyz;
        detailWorld = groundWorld.xz;
        vec2 uvDetail = (detailWorld - detailRect.xy) / detailRect.zw;
        float weight = texture2D(detailCoverage, uvDetail).r;
        if (groundOverviewReady > 0.5 && weight < 1.0) {
          transformed.y += (1.0 - weight) * (baseSurface(uvDetail) - ${SINK} + 0.03 - groundWorld.y);
        }`);
      shader.fragmentShader = 'uniform sampler2D detailCoverage;\nuniform vec4 detailRect;\nvarying vec2 detailWorld;\n' + shader.fragmentShader
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
          vec2 detailUv = (detailWorld - detailRect.xy) / detailRect.zw;
          if (detailUv.x >= 0.0 && detailUv.y >= 0.0 && detailUv.x <= 1.0 && detailUv.y <= 1.0 && texture2D(detailCoverage, detailUv).r < 0.001) discard;`);
    };
    material.customProgramCacheKey = () => previousKey + '|detail-clip';
  }
  // Tile edge skirts (edge-skirt.js): drawn only where the base is masked just inside the edge (`within`: the base
  // is cut away under this tile, so the step is open) and not beyond it (`beyond`: no drawn tile's ground covers the
  // far side). Before the base file arrives nothing is masked and the strip is drawn whole.
  function clipBeyondDrawn(material) {
    material.onBeforeCompile = shader => {
      shader.uniforms.baseMask = beyondMask;
      shader.uniforms.baseMaskRect = beyondRect;
      shader.uniforms.baseMaskReady = {get value() { return beyondMask.value ? 1 : 0; }};
      shader.vertexShader = 'attribute vec2 beyond;\nattribute vec2 within;\nvarying vec2 vBeyond;\nvarying vec2 vWithin;\n' + shader.vertexShader
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n vBeyond = beyond;\n vWithin = within;');
      shader.fragmentShader = 'uniform sampler2D baseMask;\nuniform vec4 baseMaskRect;\nuniform float baseMaskReady;\nvarying vec2 vBeyond;\nvarying vec2 vWithin;\n' + shader.fragmentShader
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
          vec2 beyondUv = (vBeyond - baseMaskRect.xy) / baseMaskRect.zw;
          vec2 withinUv = (vWithin - baseMaskRect.xy) / baseMaskRect.zw;
          if (baseMaskReady > 0.5 && (texture2D(baseMask, beyondUv).r > 0.5 || texture2D(baseMask, withinUv).r < 0.5)) discard;`);
    };
    material.customProgramCacheKey = () => 'tile-edge-skirt-v2';
    return material;
  }
  let districtLabels = [];
  let forecourts = [], education = [];
  const schoolMaterials = baseFabricMaterials();
  const previousEye = new THREE.Vector2(Infinity, Infinity);
  const maxSize = Math.min(renderer.capabilities.maxTextureSize, textureSize ?? 4096);

  // `downloaded`: the base file has arrived (settles before `ready`, also on failure).
  let markDownloaded;
  const downloaded = new Promise(resolve => { markDownloaded = resolve; });
  const ready = new Promise((resolve, reject) => {
    const worker = warmWorker ?? baseWorker();
    warmWorker = null;
    worker.onmessage = async ({data}) => {
      if (data.view) {
        pendingWindow = false;
        if (data.error) {
          detailWorker = null;
          worker.terminate();
        } else if (requestedWindow && requestedWindow.every((v, i) => v === data.view[i])) {
          const image = new THREE.DataTexture(data.pixels, data.size, data.size);
          image.colorSpace = THREE.SRGBColorSpace;
          image.minFilter = THREE.LinearMipmapLinearFilter;
          image.magFilter = THREE.LinearFilter;
          image.generateMipmaps = true;
          image.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
          image.needsUpdate = true;
          if (releaseTextureData) releaseAfterUpload(image);
          if (installedWindow) localMap.value.dispose();
          localMap.value = image;
          installedWindow = data.view;
          localImages = data.images ?? [];
          const [x0, z0, x1, z1] = installedWindow;
          localRect.value.set(x0 - cx, z0 - cz, x1 - x0, z1 - z0);
          localActive.value = 1;
        }
        requestRender();
        return;
      }
      markDownloaded();
      if (data.downloaded) return;
      if (data.pixels) detailWorker = worker;
      else worker.terminate();
      if (!data.ok) { reject(new Error(data.error)); return; }
      try {
        let map;
        if (data.pixels) {
          const pixels = new Uint8Array(data.pixels.buffer);
          map = new THREE.DataTexture(pixels, data.size, data.size, THREE.RGBAFormat);
          if (releaseTextureData) releaseAfterUpload(map);
        } else {
          // No OffscreenCanvas in workers (older Safari): paint here from the vectors.
          const {paintBase} = await import('./base-paint.js');
          const image = document.createElement('canvas');
          image.width = image.height = maxSize;
          const overview = [];
          if (data.meta.ground_imagery) {
            const {readGroundImage} = await import('./ground-imagery.js');
            try {
              overview.push(await readGroundImage(data.meta.ground_imagery.overview, url));
            } catch (error) {
              console.warn('Using mapped land cover for the ground overview.', error);
            }
          }
          paintBase(image.getContext('2d'), {...data.meta, ...data.vectors}, maxSize, undefined, data.meta.rect, overview);
          overview[0]?.image.close?.();
          map = new THREE.CanvasTexture(image);
        }
        await build(data.meta, data.heights, map, data.backdrop);
        resolve(true);
      } catch (error) { reject(error); }
    };
    worker.onerror = event => { markDownloaded(); worker.terminate(); reject(new Error(event.message || 'Base layer worker failed.')); };
    // ?night=2: lit buildings of the night lighting inventory without a detailed footprint wash the backdrop.
    const TINTS = {warm: [255, 184, 107], neutral: [242, 230, 209], cool: [179, 209, 255]};
    const lit = nightStructures.points.filter(p => p.kind === 'building')
      .map(p => [...p.point, ...(TINTS[p.tint] ?? TINTS.warm).map(v => Math.round(v * Math.min(1, p.strength ?? .5)))]);
    const overviewFile = releaseTextureData ? entry.ground_imagery?.overview?.file : null;
    worker.postMessage({url, overviewFile, size: maxSize, releaseTextureData, ...(lit.length && {lit})});
  });

  async function build(meta, values, map, backdrop) {
    terrain = meta.terrain;
    heights = values;
    rect = meta.rect;
    tileGround = new Map(Object.entries(meta.tile_ground ?? {}));
    if (tileGround.size) {
      coverageBlend.set(tileBoundaryBlend(coverageBlend, tileGround.values(), baseRect, ...maskSize));
      coreData.set(coverageBlend.map(value => value > 32 ? 255 : 0));
      // Preserve the independently computed green colour-feather channel.
      for (let i = 0; i < coverageBlend.length; i++) maskPixels[2 * i] = coverageBlend[i];
      coverage.needsUpdate = true;
    }
    const {columns, rows, step_m: step} = terrain;
    baseHeights.value = new THREE.DataTexture(heights, columns, rows, THREE.RedFormat, THREE.FloatType);
    baseHeights.value.needsUpdate = true;
    const [x0, z0] = rect;
    const positions = new Float32Array(columns * rows * 3), uvs = new Float32Array(columns * rows * 2);
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < columns; c++) {
        const k = r * columns + c;
        positions[k * 3] = x0 + c * step - cx;
        positions[k * 3 + 1] = heights[k] - SINK;
        positions[k * 3 + 2] = z0 + r * step - cz;
        uvs[k * 2] = c / (columns - 1);
        uvs[k * 2 + 1] = r / (rows - 1);
      }
    }
    const index = new Uint32Array((columns - 1) * (rows - 1) * 6);
    let n = 0;
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < columns - 1; c++) {
        const a = r * columns + c, b = a + 1, d = a + columns, e = d + 1;
        index.set([a, d, b, b, d, e], n);
        n += 6;
      }
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    geometry.computeVertexNormals();
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    map.flipY = false;
    map.colorSpace = THREE.SRGBColorSpace;
    map.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
    map.generateMipmaps = true;
    map.minFilter = THREE.LinearMipmapLinearFilter;
    map.magFilter = THREE.LinearFilter;
    map.needsUpdate = true;
    // Red hides base ground in the core. Green hides backdrop buildings inside the survey.
    drawnMask = createDrawnMask(renderer, tileGround, baseRect, ...maskSize, coreData,
      backdrop?.positions.length ? coverageData : null);
    const mask = drawnMask.texture;
    beyondMask.value = mask;
    beyondRect.value.set(rect[0] - cx, rect[1] - cz, rect[2] - rect[0], rect[3] - rect[1]);
    // Unknown detailed ground uses this same map, grain and lighting model. Keeping
    // those inputs aligned prevents a tonal edge when a tile fades onto the base.
    const baseGrain = landCoverGrain();
    const material = new THREE.MeshStandardMaterial({map, roughness: 1, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 4});
    material.addEventListener('dispose', () => baseGrain.dispose());
    material.name = 'base layer';
    const extent = {value: new THREE.Vector2(rect[2] - rect[0], rect[3] - rect[1])};
    material.onBeforeCompile = shader => {
      bindLocal(shader);
      shader.uniforms.detailRect = coverageRect;
      shader.uniforms.baseMask = {value: mask};
      shader.uniforms.baseGroundGrain = {value: baseGrain};
      shader.uniforms.baseExtent = extent;
      shader.uniforms.baseEdge = {value: EDGE_M};
      shader.fragmentShader = shader.fragmentShader
        .replace('#include <common>', '#include <common>\n' + (GROUND_DEBUG ? groundDebugShader() : '') + 'uniform sampler2D baseMask;\nuniform sampler2D baseGroundGrain;\nuniform vec2 baseExtent;\nuniform float baseEdge;\nuniform vec4 detailRect;\n' + localShader)
        .replace('#include <map_fragment>', `
          if (texture2D(baseMask, vMapUv).r > 0.5) discard;
          #include <map_fragment>
          vec2 groundMetres = detailRect.xy + vMapUv * detailRect.zw;
          diffuseColor.rgb = localGroundColor(groundMetres, diffuseColor.rgb, 1.0);
          ${GROUND_DEBUG ? `{ vec2 luv = (groundMetres - localGroundRect.xy) / localGroundRect.zw; vec2 le = min(luv, 1.0 - luv);
            groundSource = localGroundActive * smoothstep(0.0, 0.14, min(le.x, le.y)) > 0.5 ? 5.0 : 6.0; }` : ''}
          vec4 grain = texture2D(baseGroundGrain, groundMetres / 2.4) - 0.5;
          float variation = texture2D(baseGroundGrain, groundMetres / 58.0).r - 0.5;
          diffuseColor.rgb *= 1.0 + grain.b * 0.18 + variation * 0.10;`)
        .replace('#include <fog_fragment>', `
          #include <fog_fragment>
          #ifdef USE_FOG
            vec2 baseFromEdge = min(vMapUv, 1.0 - vMapUv) * baseExtent;
            float baseInside = smoothstep(0.0, baseEdge, min(baseFromEdge.x, baseFromEdge.y));
            gl_FragColor.rgb = mix(fogColor, gl_FragColor.rgb, baseInside);
          #endif`);
      toneAtNight(shader);
      if (GROUND_DEBUG) shader.fragmentShader = shader.fragmentShader.replace('#include <dithering_fragment>', '#include <dithering_fragment>\n' + GROUND_DEBUG_OUTPUT);
    };
    material.customProgramCacheKey = () => 'base-layer-v2' + (GROUND_DEBUG ? '|ground-debug' : '');
    mesh = new THREE.Mesh(geometry, material);
    mesh.name = 'Base terrain';
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = -1;
    mesh.userData.baseLayer = true;
    trimTerrainRows(mesh, columns, rows);
    group.add(mesh);
    if (backdrop?.positions.length) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(backdrop.positions, 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(backdrop.normals, 3, true));
      geometry.setIndex(new THREE.BufferAttribute(backdrop.indices, 1));
      if (backdrop.wash) geometry.setAttribute('nightWash', new THREE.BufferAttribute(backdrop.wash, 3, true));
      const material = new THREE.MeshLambertMaterial({color: 0xb5a497});
      material.onBeforeCompile = shader => {
        if (backdrop.wash) {
          shader.uniforms.windowNight = darkness;
          shader.vertexShader = 'attribute vec3 nightWash;\nvarying vec3 vNightWash;\n' + shader.vertexShader
            .replace('#include <begin_vertex>', '#include <begin_vertex>\n vNightWash = nightWash;');
          shader.fragmentShader = 'uniform float windowNight;\nvarying vec3 vNightWash;\n' + shader.fragmentShader
            .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n totalEmissiveRadiance += diffuseColor.rgb * vNightWash * windowNight * .8;');
        }
        toneAtNight(shader);
        shader.uniforms.baseMask = {value: mask};
        shader.uniforms.baseExtent = extent;
        shader.vertexShader = 'uniform vec2 baseExtent;\nvarying vec2 baseUv;\n' + shader.vertexShader
          .replace('#include <begin_vertex>', '#include <begin_vertex>\n baseUv = position.xz / baseExtent;');
        shader.fragmentShader = 'uniform sampler2D baseMask;\nvarying vec2 baseUv;\n' + shader.fragmentShader
          .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
            if (texture2D(baseMask, baseUv).g > 0.5) discard;`);
      };
      material.customProgramCacheKey = () => backdrop.wash ? 'base-building-backdrop-v1|night-wash' : 'base-building-backdrop-v1';
      backdropMesh = new THREE.Mesh(geometry, material);
      backdropMesh.name = 'Base building backdrop';
      backdropMesh.position.set(x0 - cx, 0, z0 - cz);
      backdropMesh.visible = buildingsVisible;
      group.add(backdropMesh);
    }
    // Nothing draws the base before `ready` settles. Until the last strip has landed the texture is partly empty, so
    // the ground map is not bound to the tiles' ground shaders and the group stays hidden.
    if (pause) await uploadSliced(textureUploader(renderer, map, GROUND_STRIP_BYTES), pause, {pauseFirst: true});
    overview.value = map;
    overviewReady.value = 1;
    localMap.value = map;
    group.visible = true;
    forecourts = (meta.fuel_stations ?? []).map(spec => {
      const [x, z] = frame.project(spec.origin);
      return {spec, x, z, mesh: null};
    });
    education = (meta.education_buildings ?? []).map(feature => {
      const [x, z] = frame.project(feature.origin);
      return {feature, x, z, mesh: null};
    });
    buildLabels(meta.districts ?? []);
    render();
  }

  function buildLabels(districts) {
    if (!labels) return;
    labels.replaceChildren();
    districtLabels = districts.map(d => {
      const element = document.createElement('div');
      element.className = 'district-label';
      element.textContent = d.name;
      labels.append(element);
      const x = d.x - cx, z = d.z - cz;
      // Larger districts win when names would overlap (area from the base file).
      return {element, point: new THREE.Vector3(x, elevation(x, z) ?? 0, z), priority: d.area_km2 ?? 0, size: null};
    });
  }

  // Base height (world y) at world x, z, or null outside the base.
  function elevation(x, z) {
    if (!heights) return null;
    return sampleBaseHeight(terrain, heights, x + cx - rect[0], z + cz - rect[1]);
  }

  // Tiles whose ground is drawn: built leaves, and the leaves of a built HLOD parent that is displayed (without
  // HLOD every built tile is drawn). During an HLOD cross-fade (hlod-fade.js) a leaf square counts only when the
  // tiles fading in and out over it together cover every pixel: a tile fading in over nothing (an HLOD parent
  // arriving after the opening view became playable, docs/MUNICIPAL.md R8) keeps the base drawn under it until
  // its fade ends, so the dithered pixels show the base, not the sky.
  function updateMask() {
    return drawnMask.update(drawnLeaves(manager.loaded?.() ?? manager.records.values()));
  }

  const projected = new THREE.Vector3();
  function updateLabels(camera, distance) {
    if (!districtLabels.length) return;
    const show = distance > LABEL_FROM;
    labels.hidden = !show;
    if (!show) return;
    const opacity = Math.min(1, (distance - LABEL_FROM) / LABEL_FROM);
    labels.style.opacity = String(opacity);
    const width = renderer.domElement.clientWidth, height = renderer.domElement.clientHeight;
    const candidates = [];
    for (const label of districtLabels) {
      projected.copy(label.point).project(camera);
      const off = projected.z > 1 || Math.abs(projected.x) > 1.1 || Math.abs(projected.y) > 1.1;
      if (off) { label.element.hidden = true; continue; }
      if (!label.size) {
        // Measured once, while shown: the label's box in CSS pixels.
        label.element.hidden = false;
        label.size = [label.element.offsetWidth || label.element.textContent.length * 9, label.element.offsetHeight || 18];
      }
      candidates.push({label, x: (projected.x + 1) / 2 * width, y: (1 - projected.y) / 2 * height, w: label.size[0], h: label.size[1],
        priority: label.priority});
    }
    const kept = declutter(candidates, {width, height});
    candidates.forEach((candidate, index) => {
      const shown = kept.has(index);
      candidate.label.element.hidden = !shown;
      if (shown) candidate.label.element.style.transform = `translate(${candidate.x}px, ${candidate.y}px)`;
    });
  }

  return {
    ready,
    downloaded,
    stopWorker() { detailWorker?.terminate(); },
    group,
    clipGround,
    clipBeyondDrawn,
    elevation,
    setBuildingsVisible(value) {
      buildingsVisible = value;
      if (backdropMesh) backdropMesh.visible = value;
    },
    blendElevation(x, z, height) {
      if (!rect) return height;
      const u = (x + cx - rect[0]) / (rect[2] - rect[0]) * maskSize[0] - 0.5;
      const v = (z + cz - rect[1]) / (rect[3] - rect[1]) * maskSize[1] - 0.5;
      const i = Math.floor(u), j = Math.floor(v);
      if (i < 0 || j < 0 || i + 1 >= maskSize[0] || j + 1 >= maskSize[1]) return height;
      const sx = u - i, sz = v - j, k = j * maskSize[0] + i;
      const north = coverageBlend[k] * (1 - sx) + coverageBlend[k + 1] * sx;
      const south = coverageBlend[k + maskSize[0]] * (1 - sx) + coverageBlend[k + maskSize[0] + 1] * sx;
      const weight = (north * (1 - sz) + south * sz) / 255;
      if (weight >= 1) return height;
      const h = elevation(x, z);
      return h == null ? height : height * weight + (h - SINK + 0.03) * (1 - weight);
    },
    // Per rendered frame: mask under drawn tiles and the district names. True when the mask changed.
    setRenderCallback(callback) { requestRender = callback; },
    frame(camera, distance, {mask: masking = true, target} = {}) {
      if (!mesh) return false;
      if (installedWindow) localActive.value = Math.max(0, Math.min(1, (1700 - distance) / 400));
      if (detailWorker && target && distance < 1700) {
        // Nested scales keep a sub-metre texel at street level. Snap by a quarter window so
        // small camera movements reuse the same pixels. Keep at most one worker request in flight.
        const span = distance < 300 ? 768 : 2048;
        const snap = span / 4;
        const x = Math.round((target.x + cx) / snap) * snap, z = Math.round((target.z + cz) / snap) * snap;
        if (!requestedWindow || requestedWindow[0] !== x - span / 2 || requestedWindow[1] !== z - span / 2
          || requestedWindow[2] !== x + span / 2) requestedWindow = [x - span / 2, z - span / 2, x + span / 2, z + span / 2];
        if (!pendingWindow && (!installedWindow || !installedWindow.every((v, i) => requestedWindow[i] === v))) {
          pendingWindow = true;
          detailWorker.postMessage({view: requestedWindow, size: Math.min(1536, Math.floor(maxSize / 2))});
        }
      }
      if (Math.hypot(camera.position.x - previousEye.x, camera.position.z - previousEye.y) > 40) {
        previousEye.set(camera.position.x, camera.position.z);
        for (const site of education) {
          const nearby = Math.hypot(site.x - previousEye.x, site.z - previousEye.y) < 950;
          if (nearby && !site.mesh) {
            site.mesh = new THREE.Group();
            const geom = site.feature.geometry;
            for (const rings of geom.type === 'Polygon' ? [geom.coordinates] : geom.coordinates) {
              const shape = footprintShape(rings, frame.project);
              if (!shape) continue;
              const ground = (x, z) => (elevation(x, z) ?? 0) - SINK;
              // The 100 m base grid smooths local grading. The median ground level avoids
              // lifting a whole teaching block onto a high plinth for one uphill corner.
              const levels = rings[0].slice(0, -1).map(p => ground(...frame.project(p))).sort((a,b) => a-b);
              const mid = Math.floor(levels.length / 2);
              const base = (levels[mid] + levels[Math.floor((levels.length - 1) / 2)]) / 2;
              site.mesh.add(ordinaryBuilding(site.feature, shape, base, ground, schoolMaterials));
            }
            group.add(site.mesh);
          } else if (!nearby && site.mesh) {
            group.remove(site.mesh);
            for (const child of site.mesh.children) child.geometry.dispose();
            site.mesh = null;
          }
        }
        for (const site of forecourts) {
          const nearby = Math.hypot(site.x - previousEye.x, site.z - previousEye.y) < 1200;
          if (nearby && !site.mesh) {
            const ground = elevation(site.x, site.z);
            if (ground === null) continue;
            site.mesh = assembleLandmark(site.spec, frame.project, () => ground - SINK);
            group.add(site.mesh);
          }
          if (site.mesh) site.mesh.visible = nearby;
        }
      }
      updateLabels(camera, distance);
      return masking ? updateMask() : false;
    },
    // Distance from a world point to the farthest corner of the base rectangle (0 before it has loaded).
    farthest(point) {
      if (!rect) return 0;
      let far = 0;
      for (const x of [rect[0] - cx, rect[2] - cx]) for (const z of [rect[1] - cz, rect[3] - cz]) far = Math.max(far, Math.hypot(x - point.x, z - point.z, point.y));
      return far;
    },
    stats: () => mesh ? {vertices: mesh.geometry.attributes.position.count, triangles: mesh.geometry.index.count / 3,
      backdropTriangles: (backdropMesh?.geometry.index.count ?? 0) / 3,
      localWindow: installedWindow, localImages, texture: mesh.material.map.image?.width,
      maskTexels: maskSize[0] * maskSize[1], masked: drawnMask.count} : null,
    rect: () => rect && [rect[0] - cx, rect[1] - cz, rect[2] - cx, rect[3] - cz],
  };
}

// Labels that fit without overlapping (centred boxes {x, y, w, h, priority}, CSS pixels): placed greedily by
// priority, then by distance from the screen centre, each keeping `gap` pixels from those already placed.
// Returns the set of kept indices.
export function declutter(candidates, {width = 0, height = 0, gap = 10} = {}) {
  const order = candidates.map((c, index) => ({c, index, centre: Math.hypot(c.x - width / 2, c.y - height / 2)}))
    .sort((a, b) => (b.c.priority ?? 0) - (a.c.priority ?? 0) || a.centre - b.centre);
  const placed = [], kept = new Set();
  for (const {c, index} of order) {
    const clash = placed.some(p => Math.abs(p.x - c.x) * 2 < p.w + c.w + 2 * gap && Math.abs(p.y - c.y) * 2 < p.h + c.h + 2 * gap);
    if (clash) continue;
    placed.push(c);
    kept.add(index);
  }
  return kept;
}
