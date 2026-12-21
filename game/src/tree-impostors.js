// Far-level tree impostors (PERFORMANCE.md Phase 3.2) and the screen-door cross-fade they share with the
// mid-level crowns.
//
// Pipeline
//   1. bakeImpostorAtlas() renders each form's real mid-level crown (the `<form> overview` mesh of
//      vegetation.js, unit space: crown diameter 1, tree height 1) from views x views directions on the upper
//      hemisphere, laid out as a hemi-octahedral grid. Two RGBA8 atlases come back:
//        albedo  rgb = map * vertex tone * material colour (sRGB texture), a = coverage
//        normal  rgb = OBJECT-SPACE normal of the unit crown * 0.5 + 0.5 (the same outward "crown volume"
//                normals the mid material lights with), a = depth along the view direction
//                (0.5 = the frame plane through the crown centre, 1 = radius towards the viewer).
//      Normals are in object space, so the runtime transforms them exactly as three.js transforms the mid
//      mesh's vertex normals (divide by instance scale squared, rotate by the instance matrix, normalMatrix).
//      The sun and sky therefore light both levels identically, at any time of day.
//   2. createImpostorMesh() draws one 2-triangle billboard per tree with a MeshStandardMaterial patched in
//      onBeforeCompile: scene lights, fog and shadow receiving stay standard. Each instance reuses the mid
//      crown's instance matrix and colour, so recorded height, crown diameter, rotation and tint are kept.
//   3. addDitherFade() patches the mid crown material and the impostor material with complementary Bayer 4x4
//      masks driven by the same per-instance projected crown height, so in the transition band every pixel
//      is covered by exactly one of the two levels and nothing pops.
//   4. createImpostorCaster() gives one crossed quad per tree for far shadow cascades (Phase 4).
//
// Hemi-octahedral mapping (y up): a direction d with d.y >= 0 is projected onto the octahedron
// |x|+|y|+|z| = 1, its (x, z) diamond is rotated 45 degrees into the square [-1, 1]^2:
//   a = x / s, b = z / s, s = |x|+|y|+|z|;  u = a + b, v = a - b.
// Grid frame (i, j) sits at u = 2 i / (views - 1) - 1, so the outer ring holds horizontal views (street level)
// and an even view count never lands exactly on the zenith.
import * as THREE from 'three';

export const DEFAULT_VIEWS = 8;
export const DEFAULT_CELL = 64;
export const DEFAULT_THRESHOLD_PX = 24;
export const DEFAULT_BAND_PX = 8;

// ---------- Class B metric (PERFORMANCE.md section 4) ----------

/** Device pixels per metre at distance d for a perspective camera. */
export function pixelsPerMetre(distance, viewportHeightPx, fovDeg) {
  return viewportHeightPx / (2 * Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2) * distance);
}

/** Distance at which a crown of `crownHeight` metres projects to `px` device pixels. */
export function switchDistance(crownHeight, viewportHeightPx, fovDeg, px = DEFAULT_THRESHOLD_PX) {
  return (crownHeight * viewportHeightPx) / (2 * Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2) * px);
}

/** Pixel scale used by the shaders: projected size in px = metres * pxScale / distance. */
export function pixelScale(viewportHeightPx, fovDeg) {
  return viewportHeightPx / (2 * Math.tan(THREE.MathUtils.degToRad(fovDeg) / 2));
}

/**
 * Mid-level visibility for one tree, the same formula the shaders evaluate per instance:
 * 1 = only the mid crown, 0 = only the impostor, in between = complementary dither.
 * `mid` / `impostor` say which instanced batches the tree must be in (both inside the band).
 */
export function lodFade(crownHeight, distance, {pxScale, threshold = DEFAULT_THRESHOLD_PX, band = DEFAULT_BAND_PX}) {
  const px = (crownHeight * pxScale) / Math.max(distance, 1e-3);
  const fade = THREE.MathUtils.clamp((px - threshold) / Math.max(band, 1e-3) + 0.5, 0, 1);
  return {px, fade, mid: fade > 0, impostor: fade < 1};
}

// ---------- hemi-octahedral helpers ----------

/** Unit direction (upper hemisphere; y is clamped to >= 0) -> [u, v] in [-1, 1]. */
export function octEncode(direction) {
  const x = direction.x,
    y = Math.max(direction.y, 0),
    z = direction.z;
  const s = Math.abs(x) + y + Math.abs(z) || 1;
  const a = x / s,
    b = z / s;
  return [a + b, a - b];
}

/** [u, v] in [-1, 1] -> unit direction on the upper hemisphere. */
export function octDecode(u, v, target = new THREE.Vector3()) {
  const a = (u + v) / 2,
    b = (u - v) / 2;
  return target.set(a, Math.max(0, 1 - Math.abs(a) - Math.abs(b)), b).normalize();
}

/** Direction from the crown centre to the bake camera for grid frame (i, j). */
export function frameDirection(i, j, views = DEFAULT_VIEWS, target) {
  return octDecode((2 * i) / (views - 1) - 1, (2 * j) / (views - 1) - 1, target);
}

/** Image axes of a frame looking back along `direction`; mirrored exactly in GLSL (impBasis). */
export function frameBasis(direction) {
  const right = new THREE.Vector3(direction.z, 0, -direction.x); // cross(up, direction)
  if (right.lengthSq() < 1e-8) right.set(1, 0, 0);
  right.normalize();
  const up = new THREE.Vector3().crossVectors(direction, right).normalize();
  return {right, up};
}

/** Continuous grid coordinate of a view direction, each axis in [0, views - 1]. */
export function frameCoordinate(direction, views = DEFAULT_VIEWS) {
  const [u, v] = octEncode(direction);
  return [((u + 1) / 2) * (views - 1), ((v + 1) / 2) * (views - 1)];
}

// ---------- atlas layout ----------

/**
 * Packs one views x views tile per form into a power-of-two atlas.
 * UV origin is bottom-left (WebGL); frame (i, j) of a form covers
 * [offset + (i, j) * frame, offset + (i + 1, j + 1) * frame].
 */
export function atlasLayout(names, {views = DEFAULT_VIEWS, cell = DEFAULT_CELL} = {}) {
  const tile = views * cell;
  const columns = 2 ** Math.ceil(Math.log2(Math.max(1, Math.ceil(Math.sqrt(names.length)))));
  const rows = 2 ** Math.ceil(Math.log2(Math.max(1, Math.ceil(names.length / columns))));
  const width = columns * tile,
    height = rows * tile;
  const forms = {};
  names.forEach((name, index) => {
    const x = (index % columns) * tile,
      y = Math.floor(index / columns) * tile;
    forms[name] = {
      index,
      x,
      y,
      size: tile,
      offset: [x / width, y / height],
      frame: [cell / width, cell / height],
    };
  });
  return {width, height, views, cell, tile, forms};
}

/** Atlas UV of local frame coordinate (s, t in [0, 1]) of frame (i, j) of a form. */
export function atlasUV(layout, name, i, j, s, t) {
  const f = layout.forms[name];
  return [f.offset[0] + (i + s) * f.frame[0], f.offset[1] + (j + t) * f.frame[1]];
}

// ---------- sources ----------

/** Unit-space bounds the bake and the shaders share: crown centre, enclosing radius and crown height. */
export function crownBounds(geometry) {
  if (!geometry.boundingBox) geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  const center = box.getCenter(new THREE.Vector3());
  const radius = box.getSize(new THREE.Vector3()).length() / 2;
  return {center, radius, span: box.max.y - box.min.y, bottom: box.min.y, top: box.max.y};
}

/**
 * The real mid-level crowns of vegetation.js, without changing that module: builds one synthetic tree per
 * form and takes the `<form> overview` batch (geometry + material) it creates. `dead` has no foliage, so its
 * mid level is the branch scaffold with the wood material; `stump` has no mid level.
 * Replace with a direct export once vegetation.js exposes its recipes (see the integration notes).
 */
export async function midCrownSources(names = ['lime', 'broadleaf', 'birch', 'columnar', 'conifer', 'dead']) {
  const {buildVegetation} = await import('./vegetation.js');
  const features = names.map((form, i) => ({
    id: 'impostor-' + form,
    geometry: {type: 'Point', coordinates: [i * 1000 + 0.5, 0.5]},
    properties: {kind: 'tree', form, height_m: 10},
  }));
  const {vegetation} = buildVegetation(features, (p) => p, () => 0);
  const sources = [];
  for (const form of names) {
    const mesh = vegetation.children.find((m) => m.name === form + ' overview');
    if (!mesh) continue;
    // Typical crown proportions (crown diameter / height) of this form, read back from the instance matrix.
    const m = new THREE.Matrix4(),
      scale = new THREE.Vector3();
    mesh.getMatrixAt(0, m);
    m.decompose(new THREE.Vector3(), new THREE.Quaternion(), scale);
    const spread = scale.x / scale.y;
    sources.push({name: form, geometry: mesh.geometry, material: mesh.material, prescale: new THREE.Vector3(spread, 1, spread)});
  }
  return sources;
}

// ---------- bake ----------

const normalBakeVertex = /* glsl */ `
uniform vec3 impCenter; uniform float impRadius; uniform vec3 impDirection;
varying vec3 vObjectNormal; varying vec2 vUv; varying float vDepth;
void main() {
  vObjectNormal = normal;
  vUv = uv;
  vDepth = dot(position - impCenter, impDirection) / (2.0 * impRadius) + 0.5;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;
const normalBakeFragment = /* glsl */ `
uniform sampler2D map; uniform float useMap; uniform float alphaCut;
varying vec3 vObjectNormal; varying vec2 vUv; varying float vDepth;
void main() {
  if (useMap > 0.5 && texture2D(map, vUv).a < alphaCut) discard;
  // Alpha 0 is reserved for "no surface", so depth is stored in [1/255, 1].
  gl_FragColor = vec4(normalize(vObjectNormal) * 0.5 + 0.5, (1.0 + 254.0 * clamp(vDepth, 0.0, 1.0)) / 255.0);
}`;

/**
 * Pushes values of covered texels (alpha > 0) into uncovered ones so bilinear and mip filtering never pull
 * in the clear colour. `channels` 3 keeps the uncovered alpha (albedo coverage stays 0); 4 also fills alpha
 * (normal/depth). Pure function on an RGBA8 array, rows bottom-up.
 */
export function dilateChannels(data, width, height, passes = 4, channels = 3) {
  let covered = new Uint8Array(width * height);
  for (let i = 0; i < covered.length; i++) covered[i] = data[i * 4 + 3] > 0 ? 1 : 0;
  const sum = [0, 0, 0, 0];
  for (let pass = 0; pass < passes; pass++) {
    const next = covered.slice();
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++) {
        const k = y * width + x;
        if (covered[k]) continue;
        // Most empty texels are far from an edge. Only average colours next to coverage.
        // The loop below still clips the neighbourhood at the four atlas borders.
        if (x > 0 && x + 1 < width && y > 0 && y + 1 < height &&
            !(covered[k - 1] || covered[k + 1] ||
              covered[k - width - 1] || covered[k - width] || covered[k - width + 1] ||
              covered[k + width - 1] || covered[k + width] || covered[k + width + 1])) continue;
        let n = 0;
        sum.fill(0);
        for (let dy = -1; dy <= 1; dy++)
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx,
              yy = y + dy;
            if (xx < 0 || yy < 0 || xx >= width || yy >= height) continue;
            const q = yy * width + xx;
            if (!covered[q]) continue;
            for (let c = 0; c < channels; c++) sum[c] += data[q * 4 + c];
            n++;
          }
        if (!n) continue;
        for (let c = 0; c < channels; c++) data[k * 4 + c] = Math.round(sum[c] / n);
        next[k] = 1;
      }
    covered = next;
  }
  return data;
}

const toLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSRGB = (c) => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);

/** Divides sRGB-encoded RGBA8 colour by its coverage (in linear space), so fringe texels keep full colour. */
export function unpremultiplySRGB(color) {
  for (let i = 0; i < color.length; i += 4) {
    const a = color[i + 3];
    if (a === 0 || a === 255) continue;
    for (let c = 0; c < 3; c++)
      color[i + c] = Math.round(255 * toSRGB(Math.min(1, toLinear(color[i + c] / 255) / (a / 255))));
  }
  return color;
}

/**
 * Texels that dilation did not reach still get filtered in at small sizes (deep mips, frame borders):
 * give them the frame's mean colour and a normal facing the frame's viewer at the centre depth, instead of
 * black and a downward (0, 0, 0) normal that rendered as dark strokes along billboard edges.
 */
function fillFrames(color, normal, layout, names) {
  const {width, views, cell} = layout;
  const direction = new THREE.Vector3();
  for (const name of names) {
    const tile = layout.forms[name];
    for (let j = 0; j < views; j++)
      for (let i = 0; i < views; i++) {
        frameDirection(i, j, views, direction);
        const x0 = tile.x + i * cell,
          y0 = tile.y + j * cell;
        const mean = [0, 0, 0];
        let n = 0;
        for (let y = y0; y < y0 + cell; y++)
          for (let x = x0; x < x0 + cell; x++) {
            const o = (y * width + x) * 4;
            if (color[o + 3] === 0) continue;
            for (let c = 0; c < 3; c++) mean[c] += color[o + c];
            n++;
          }
        const fillColor = n ? mean.map((v) => Math.round(v / n)) : [140, 140, 140];
        const fillNormal = [direction.x, direction.y, direction.z].map((v) => Math.round((v * 0.5 + 0.5) * 255));
        fillNormal.push(128);
        for (let y = y0; y < y0 + cell; y++)
          for (let x = x0; x < x0 + cell; x++) {
            const o = (y * width + x) * 4;
            if (color[o + 3] === 0 && color[o] + color[o + 1] + color[o + 2] === 0) color.set(fillColor, o);
            if (normal[o + 3] === 0) normal.set(fillNormal, o);
          }
      }
  }
}

/** Dilates the albedo (coverage kept) and the normal/depth atlas (each with its own coverage). */
export function dilateAtlas(color, normal, width, height, passes = 4) {
  dilateChannels(color, width, height, passes, 3);
  dilateChannels(normal, width, height, passes + 2, 4);
  return {color, normal};
}

/**
 * Mip chain whose alpha keeps, per frame cell, at least the share of texels passing `alphaTest` that level 0 has.
 * Plain box-filtered alpha thins alpha-tested crowns at a distance (a 6 px tree lost about half its pixels);
 * this is the usual coverage-preserving rescale, done per frame so forms and views stay independent.
 * Returns [{data, width, height}], level 0 first. RGBA8, rows bottom-up.
 */
export function coverageMips(data, width, height, cell, alphaTest, fill = 0) {
  const levels = [{data, width, height}];
  const cut = alphaTest * 255;
  let previous = levels[0];
  let size = cell;
  while (previous.width > 1 || previous.height > 1) {
    const w = Math.max(1, previous.width >> 1),
      h = Math.max(1, previous.height >> 1);
    const next = new Uint8Array(w * h * 4);
    const src = previous.data;
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        // Colour weighted by alpha, so empty (black or merely dilated) texels never darken a covered one.
        let alpha = 0;
        const rgb = [0, 0, 0],
          plain = [0, 0, 0];
        for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
          const o = (Math.min(previous.height - 1, 2 * y + dy) * previous.width + Math.min(previous.width - 1, 2 * x + dx)) * 4;
          alpha += src[o + 3];
          for (let c = 0; c < 3; c++) {
            rgb[c] += src[o + c] * src[o + 3];
            plain[c] += src[o + c];
          }
        }
        const o = (y * w + x) * 4;
        for (let c = 0; c < 3; c++) next[o + c] = alpha ? Math.round(rgb[c] / alpha) : (plain[c] + 2) >> 2;
        next[o + 3] = (alpha + 2) >> 2;
      }
    size >>= 1;
    if (size >= 1) {
      const scale = 1 << (levels.length);
      for (let cy = 0; cy < h / size; cy++)
        for (let cx = 0; cx < w / size; cx++) {
          // Target: share of level-0 texels of this cell that pass the test, moved by `fill` towards the
          // share of level-k texels whose footprint holds any passing texel (what a multisampled mesh
          // of many small sprays covers at that size).
          let target = 0,
            any = 0;
          for (let y = cy * size * scale; y < (cy + 1) * size * scale; y++)
            for (let x = cx * size * scale; x < (cx + 1) * size * scale; x++) if (data[(y * width + x) * 4 + 3] >= cut) target++;
          target /= (size * scale) ** 2;
          if (fill > 0) {
            for (let y = cy * size; y < (cy + 1) * size; y++)
              for (let x = cx * size; x < (cx + 1) * size; x++) {
                let hit = false;
                for (let yy = y * scale; yy < (y + 1) * scale && !hit; yy++)
                  for (let xx = x * scale; xx < (x + 1) * scale; xx++) if (data[(yy * width + xx) * 4 + 3] >= cut) { hit = true; break; }
                if (hit) any++;
              }
            target += fill * (any / size ** 2 - target);
          }
          if (target === 0) continue;
          const alphas = [];
          for (let y = cy * size; y < (cy + 1) * size; y++)
            for (let x = cx * size; x < (cx + 1) * size; x++) alphas.push(next[(y * w + x) * 4 + 3]);
          const share = (k) => alphas.filter((a) => a * k >= cut).length / alphas.length;
          // Only ever raise alpha: a mip level may cover more than level 0 (gaps between leaves close, as
          // they do on the mid crown at that size), never less.
          if (share(1) >= target) continue;
          let lo = 1,
            hi = 16;
          for (let i = 0; i < 14; i++) {
            const mid = (lo + hi) / 2;
            if (share(mid) < target) lo = mid;
            else hi = mid;
          }
          for (let y = cy * size; y < (cy + 1) * size; y++)
            for (let x = cx * size; x < (cx + 1) * size; x++) {
              const o = (y * w + x) * 4 + 3;
              next[o] = Math.min(255, Math.round(next[o] * hi));
            }
        }
    }
    // Refill the colour of empty texels from covered neighbours, as at level 0 (filtering reaches them).
    dilateChannels(next, w, h, 2, 3);
    previous = {data: next, width: w, height: h};
    levels.push(previous);
  }
  return levels;
}

function atlasTexture(data, width, height, srgb, mipmaps = true, levels = null) {
  const texture = new THREE.DataTexture(data, width, height);
  texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = mipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  texture.generateMipmaps = mipmaps && !levels;
  if (levels) texture.mipmaps = levels;
  // Frames are cell-aligned powers of two, so mip levels up to log2(cell) never mix neighbouring frames.
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

function readForm(renderer, reads) {
  for (const {target, buffer} of reads) {
    renderer.readRenderTargetPixels(target, 0, 0, target.width, target.height, buffer);
  }
}

/**
 * Renders the impostor atlases, all at once (tests, demo). Viewers use bakeImpostorAtlasAsync.
 * @param renderer THREE.WebGLRenderer (state is restored afterwards)
 * @param sources  [{name, geometry, material, prescale}] unit-space mid crowns (see midCrownSources)
 * @returns {albedo, normal, layout, forms: {name: {center, radius, span, bottom, top, ...layout tile}},
 *           pixels: {albedo, normal}} pixels are the CPU copies (RGBA8, bottom-up rows) when keepPixels.
 */
export function bakeImpostorAtlas(renderer, sources, options = {}) {
  const steps = bakeSteps(renderer, sources, options);
  let step = steps.next();
  while (!step.done) {
    readForm(renderer, step.value);
    step = steps.next();
  }
  const raw = step.value;
  return atlasFromPixels(raw, finishAtlasPixels(raw.color, raw.normal, raw.layout, raw.names, options), options);
}

/**
 * The same bake for a running viewer (docs/MUNICIPAL.md: no task over 50 ms after ready): programs
 * compiled with compileAsync, the GPU part at once while loading, the CPU post-processing (un-premultiply,
 * dilation, frame fill, coverage mips) in a worker, and the upload spread over frames.
 * `frame` waits for the next frame (default requestAnimationFrame); `worker` false runs it inline.
 */
export async function bakeImpostorAtlasAsync(renderer, sources, options = {}) {
  const frame = options.frame ?? (() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  // Destination textures, allocated now while the scene is still loading: the first write into a new
  // texture blocked the main thread for about 80 ms when it came during busy frames. The pixels are
  // uploaded in pieces at the end (see below).
  const layout = atlasLayout(sources.map((source) => source.name), {views: options.views, cell: options.cell});
  const {width, height, tile} = layout;
  const empty = () => {
    const texture = new THREE.DataTexture(null, width, height);
    texture.source.dataReady = false; // allocate storage only
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
    texture.needsUpdate = true;
    return texture;
  };
  const coverage = (options.coverageAlpha ?? 0.3) > 0;
  const albedo = empty();
  albedo.colorSpace = THREE.SRGBColorSpace;
  albedo.mipmaps = [];
  if (coverage)
    for (let w = width, h = height; ; w = Math.max(1, w >> 1), h = Math.max(1, h >> 1)) {
      albedo.mipmaps.push({data: null, width: w, height: h});
      if (w === 1 && h === 1) break;
    }
  albedo.minFilter = coverage ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  const normal = empty();
  normal.colorSpace = THREE.NoColorSpace;
  normal.minFilter = THREE.LinearFilter;
  if (!options.keepPixels) for (const texture of [albedo, normal]) renderer.initTexture(texture);
  // Compile the bake programs first (in parallel where KHR_parallel_shader_compile exists), so no bake
  // step links a program synchronously.
  // The compiled materials are kept until the bake ends: disposing them would release the programs.
  const made = [];
  try {
    const scene = new THREE.Scene();
    for (const source of sources) {
      const {albedo, normals} = bakeMaterials(source.material, options.msaa ?? 4);
      made.push(albedo, normals);
      scene.add(new THREE.Mesh(source.geometry, albedo), new THREE.Mesh(source.geometry, normals));
    }
    await renderer.compileAsync(scene, new THREE.OrthographicCamera());
  } catch {
    // Compiling at first use is slower but correct.
  }
  const steps = bakeSteps(renderer, sources, options);
  // Queue both reads before waiting so they can complete in the same fence polling interval.
  // Limit outstanding pixel buffers to one form while the viewer continues to render.
  const asyncRead = renderer.readRenderTargetPixelsAsync && options.syncRead !== true;
  let step = steps.next();
  while (!step.done) {
    if (asyncRead) {
      await Promise.all(step.value.map(({target, buffer}) =>
        renderer.readRenderTargetPixelsAsync(target, 0, 0, target.width, target.height, buffer)));
    } else {
      readForm(renderer, step.value);
    }
    step = steps.next();
  }
  const raw = step.value;
  for (const material of made) material.dispose();
  options.onBaked?.();
  const settings = {dilate: options.dilate ?? 4, coverageAlpha: options.coverageAlpha ?? 0.3, coverageFill: options.coverageFill ?? 0};
  let finished;
  if (options.worker !== false && typeof Worker !== 'undefined') {
    finished = await new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./impostor-worker.js', import.meta.url), {type: 'module'});
      worker.onmessage = ({data}) => {
        worker.terminate();
        if (data.error) reject(new Error(data.error));
        else resolve(data);
      };
      worker.onerror = (event) => {
        worker.terminate();
        reject(new Error(event.message || 'Impostor worker failed'));
      };
      worker.postMessage({color: raw.color, normal: raw.normal, layout: raw.layout, names: raw.names, settings},
        [raw.color.buffer, raw.normal.buffer]);
    });
  } else {
    await frame();
    finished = finishAtlasPixels(raw.color, raw.normal, raw.layout, raw.names, settings);
  }
  if (options.keepPixels) return atlasFromPixels(raw, finished, options);
  // Send up to 512 KiB per frame in 128 KiB strips, stopping early on slow uploads.
  // renderer.copyTextureToTexture reads the unpack state back with
  // gl.getParameter, a synchronous round trip that waited about 80 ms for a busy GPU process.
  const gl = renderer.getContext();
  const levels = finished.mips ?? [{data: finished.color, width, height}];
  const stripBytes = 128 * 1024;
  let remaining = 0, deadline = 0;
  const jobs = [];
  levels.forEach((level, k) => jobs.push([albedo, k, level]));
  jobs.splice(1, 0, [normal, 0, {data: finished.normal, width, height}]);
  for (const [texture, level, {data, width: w, height: h}] of jobs) {
    const rows = Math.max(1, Math.floor(stripBytes / (w * 4)));
    for (let y = 0; y < h; y += rows) {
      const n = Math.min(rows, h - y);
      const bytes = w * n * 4;
      if (remaining < bytes || performance.now() >= deadline) {
        await frame();
        deadline = performance.now() + 1;
        remaining = 4 * stripBytes;
      }
      remaining -= bytes;
      renderer.state.bindTexture(gl.TEXTURE_2D, renderer.properties.get(texture).__webglTexture);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      gl.texSubImage2D(gl.TEXTURE_2D, level, 0, y, w, n, gl.RGBA, gl.UNSIGNED_BYTE, data.subarray(y * w * 4, (y + n) * w * 4));
    }
  }
  return {albedo, normal, layout: raw.layout, forms: raw.forms, pixels: null};
}

/** Post-processing of the read-back pixels, worker-safe. Returns {color, normal, mips}. */
export function finishAtlasPixels(color, normal, layout, names, {dilate = 4, coverageAlpha = 0.3, coverageFill = 0} = {}) {
  unpremultiplySRGB(color);
  if (dilate) dilateAtlas(color, normal, layout.width, layout.height, dilate);
  fillFrames(color, normal, layout, names);
  const mips = coverageAlpha ? coverageMips(color, layout.width, layout.height, layout.cell, coverageAlpha, coverageFill) : null;
  return {color, normal, mips};
}

function atlasFromPixels(raw, {color, normal, mips}, {normalMipmaps = false, keepPixels = false} = {}) {
  const {width, height} = raw.layout;
  const albedo = atlasTexture(color, width, height, true, true, mips);
  // Normals are not mipmapped: Lambert of an averaged normal is darker than the averaged Lambert the
  // multisampled mid crown shows when lit from behind (measured: -10 to -50% luma at 24 px).
  const normalTexture = atlasTexture(normal, width, height, false, normalMipmaps);
  if (!keepPixels) {
    // The GPU copy is all the viewer needs: drop the CPU pixels (about 27 MB with mips) after upload.
    for (const texture of [albedo, normalTexture]) {
      texture.onUpdate = () => {
        texture.image = {data: null, width, height};
        texture.mipmaps = texture.mipmaps.map(({width: w, height: h}) => ({data: null, width: w, height: h}));
        texture.onUpdate = null;
      };
    }
  }
  return {albedo, normal: normalTexture, layout: raw.layout, forms: raw.forms, pixels: keepPixels ? {albedo: color, normal} : null};
}

function bakeMaterials(mat, msaa, center = new THREE.Vector3(), radius = 1) {
  const albedo = new THREE.MeshBasicMaterial({
    color: mat.color ?? 0xffffff,
    map: mat.map ?? null,
    vertexColors: Boolean(mat.vertexColors),
    alphaTest: mat.alphaTest || 0,
    alphaToCoverage: Boolean(msaa && mat.alphaTest),
    side: mat.side,
  });
  albedo.blending = THREE.NoBlending;
  const normals = new THREE.ShaderMaterial({
    uniforms: {
      impCenter: {value: center},
      impRadius: {value: radius},
      impDirection: {value: new THREE.Vector3()},
      map: {value: mat.map ?? null},
      useMap: {value: mat.map && mat.alphaTest ? 1 : 0},
      alphaCut: {value: mat.alphaTest || 0},
    },
    vertexShader: normalBakeVertex,
    fragmentShader: normalBakeFragment,
    side: mat.side,
    blending: THREE.NoBlending,
  });
  return {albedo, normals};
}

// The GPU part, one step per form: render its views into both targets and read its tile back. Each step
// saves and restores the renderer state, so the viewer can render between steps.
function* bakeSteps(renderer, sources, {views = DEFAULT_VIEWS, cell = DEFAULT_CELL, msaa = 4} = {}) {
  const names = sources.map((s) => s.name);
  const layout = atlasLayout(names, {views, cell});
  const {width, height} = layout;
  const targetOptions = {
    depthBuffer: true,
    generateMipmaps: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
  };
  // 4x MSAA plus alpha-to-coverage turns sub-texel leaves and twigs into fractional coverage instead of
  // all-or-nothing texels, which is what the mid crown looks like at the switch distance.
  // Read each form back before reusing its targets. Only the CPU arrays span the full atlas.
  const size = layout.tile;
  const albedoTarget = new THREE.WebGLRenderTarget(size, size, {
    ...targetOptions, colorSpace: THREE.SRGBColorSpace, samples: msaa, resolveDepthBuffer: false,
  });
  const normalTarget = new THREE.WebGLRenderTarget(size, size, targetOptions);
  const color = new Uint8Array(width * height * 4),
    normal = new Uint8Array(width * height * 4);
  const scene = new THREE.Scene();
  // One render per target lets Three.js resolve MSAA once for all non-overlapping views.
  const grid = new THREE.ArrayCamera();
  for (let j = 0; j < views; j++) for (let i = 0; i < views; i++) {
    const direction = frameDirection(i, j, views);
    const {right, up} = frameBasis(direction);
    const camera = new THREE.OrthographicCamera();
    camera.matrixAutoUpdate = false;
    camera.matrix.makeBasis(right, up, direction);
    camera.viewport = new THREE.Vector4(i * cell, j * cell, cell, cell);
    grid.cameras.push(camera);
  }
  const forms = {};
  const reads = [
    {target: albedoTarget, out: color, buffer: new Uint8Array(size * size * 4)},
    {target: normalTarget, out: normal, buffer: new Uint8Array(size * size * 4)},
  ];
  const withState = (work) => {
    const saved = {
      target: renderer.getRenderTarget(),
      clear: renderer.getClearColor(new THREE.Color()),
      alpha: renderer.getClearAlpha(),
      autoClear: renderer.autoClear,
      shadows: renderer.shadowMap.enabled,
    };
    renderer.autoClear = false;
    renderer.shadowMap.enabled = false;
    try {
      work();
    } finally {
      renderer.setRenderTarget(saved.target);
      renderer.setClearColor(saved.clear, saved.alpha);
      renderer.autoClear = saved.autoClear;
      renderer.shadowMap.enabled = saved.shadows;
    }
  };
  const direction = new THREE.Vector3();
  for (const source of sources) {
    // Bake in "typical proportions" space: unit crown scaled by prescale (crown diameter / height of the
    // form). Narrow forms then fill their frames, and leaf textures are minified in the bake roughly as
    // they are on screen. The shader maps instances back with instanceMatrix * diag(1 / prescale).
    const prescale = source.prescale ? source.prescale.clone() : new THREE.Vector3(1, 1, 1);
    const geometry = source.geometry.clone().scale(prescale.x, prescale.y, prescale.z);
    const bounds = crownBounds(geometry);
    forms[source.name] = {...layout.forms[source.name], ...bounds, prescale, unit: crownBounds(source.geometry.clone())};
    const {center, radius} = bounds;
    const {albedo, normals} = bakeMaterials(source.material, msaa, center, radius);
    const mesh = new THREE.Mesh(geometry, albedo);
    mesh.frustumCulled = false;
    scene.add(mesh);
    for (const camera of grid.cameras) {
      Object.assign(camera, {left: -radius, right: radius, top: radius, bottom: -radius, near: 0.001, far: 4 * radius});
      camera.updateProjectionMatrix();
      direction.setFromMatrixColumn(camera.matrix, 2);
      camera.matrix.setPosition(direction.multiplyScalar(2 * radius).add(center));
      camera.updateMatrixWorld(true);
    }
    normals.onBeforeRender = (_renderer, _scene, camera) => {
      normals.uniforms.impDirection.value.setFromMatrixColumn(camera.matrixWorld, 2);
    };
    withState(() => {
      // Clear between forms so uncovered samples have zero coverage and depth alpha.
      renderer.setClearColor(0x000000, 0);
      for (const [target, material] of [[albedoTarget, albedo], [normalTarget, normals]]) {
        mesh.material = material;
        renderer.setRenderTarget(target);
        renderer.clear(true, true, false);
        renderer.render(scene, grid);
      }
    });
    scene.remove(mesh);
    geometry.dispose();
    albedo.dispose();
    normals.dispose();
    const tile = layout.forms[source.name];
    yield reads;
    for (const {out, buffer} of reads) {
      for (let row = 0; row < size; row++)
        out.set(buffer.subarray(row * size * 4, (row + 1) * size * 4), ((tile.y + row) * width + tile.x) * 4);
    }
  }
  albedoTarget.dispose();
  normalTarget.dispose();
  return {color, normal, layout, forms, names};
}

// ---------- screen-door cross-fade ----------

const materialUniforms = new WeakMap();
/** The dither and impostor uniforms a material was patched with (shared with its clones' programs). */
export function impostorUniforms(material) {
  return materialUniforms.get(material);
}

// The first Bayer sample is 0.5 / 16. Leave a guard for float32 projection
// and interpolation at the edge of the fade. Distances are in tile space.
export function lastBranchDistance(pxScale, threshold, band) {
  const first = threshold - (0.5 - 0.5 / 16) * Math.max(band, 1e-3);
  return first > 0.01 ? pxScale / (first - 0.01) : Infinity;
}

const bayerGLSL = /* glsl */ `
float lodBayer4(vec2 p) {
  // Interleave the two bit pairs of the 4x4 Bayer rank. A dynamically
  // indexed 16-element array can become a chain of selects on mobile GPUs.
  ivec2 q = ivec2(p);
  int x = q.x ^ q.y;
  int rank = ((x & 1) << 3) | ((q.y & 1) << 2) | (x & 2) | ((q.y & 2) >> 1);
  return (float(rank) + 0.5) / 16.0;
}`;

/**
 * Shared uniforms: update once per frame (cheap) or per resize / fov change with updateFadeUniforms().
 * nearDistance / nearBand (metres) place the near-to-mid cross-fade (vegetation.js detailDistance); a band
 * of 0 disables it.
 */
export function createFadeUniforms({threshold = DEFAULT_THRESHOLD_PX, band = DEFAULT_BAND_PX, nearDistance = 70, nearBand = 0} = {}) {
  return {
    lodPxScale: {value: 1000},
    lodThreshold: {value: threshold},
    lodBand: {value: band},
    lodNearDistance: {value: nearDistance},
    lodNearBand: {value: nearBand},
  };
}

/** Uses the live drawing-buffer height (device pixels) and the camera's vertical fov. */
export function updateFadeUniforms(uniforms, renderer, camera) {
  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  uniforms.lodPxScale.value = pixelScale(size.y, camera.fov);
  return uniforms.lodPxScale.value;
}

/** Near-level visibility for one tree (same formula as the shaders): 1 near only, 0 mid only. */
export function nearFade(distance, nearDistance, nearBand) {
  if (!(nearBand > 0)) return distance <= nearDistance ? 1 : 0;
  return THREE.MathUtils.clamp((nearDistance + nearBand / 2 - distance) / nearBand, 0, 1);
}

/**
 * Patches a material with a Bayer 4x4 screen-door mask for the three tree levels. Two fades are computed
 * per instance in the vertex stage, so all levels of one tree agree and cover complementary pixels:
 *   fN  near fade, 1 within nearDistance - nearBand / 2 of the eye, from the distance to the instance
 *       origin raised 5 m (the point vegetation.js measures its detail distance to);
 *   fI  mid-over-impostor fade, from the projected crown height (lodFade(): crown height =
 *       span * |instance y axis|, distance to the transformed crown centre), or the material uniform
 *       uniform lodFade (impostorUniforms(material).lodFade) in mode 'uniform' (whole-batch fades).
 * role 'near' keeps bayer < fN, role 'mid' keeps fN <= bayer < fI, role 'far' (impostor) keeps bayer >= fI.
 * useNear false makes fN = 0 for this material (a mid level without a near level, e.g. dead trees).
 * Chains any existing onBeforeCompile. Returns the per-material uniforms.
 */
export function addDitherFade(material, {role = 'mid', mode = 'distance', shared = createFadeUniforms(), center, span = 1, useNear = true} = {}) {
  if (!['near', 'mid', 'far'].includes(role)) throw new Error(`Unknown dither role ${role}`);
  const own = {
    lodCrownCenter: {value: center ? center.clone() : new THREE.Vector3(0, 0.5, 0)},
    lodCrownSpan: {value: span},
    lodFade: {value: 1},
    lodNearUse: {value: useNear ? 1 : 0},
  };
  const keep = {
    near: 'lodB < vLodNear',
    mid: 'lodB >= vLodNear && lodB < vLodFade',
    far: 'lodB >= vLodFade',
  }[role];
  const previous = material.onBeforeCompile;
  const previousKey = material.customProgramCacheKey;
  material.onBeforeCompile = function (shader, renderer) {
    previous?.call(this, shader, renderer);
    Object.assign(shader.uniforms, shared, own);
    shader.vertexShader = shader.vertexShader
      .replace(
        'void main() {',
        `uniform float lodPxScale, lodThreshold, lodBand, lodFade, lodCrownSpan, lodNearDistance, lodNearBand, lodNearUse;
uniform vec3 lodCrownCenter;
varying float vLodFade;
varying float vLodNear;
void main() {`,
      )
      .replace(
        '#include <project_vertex>',
        `#include <project_vertex>
{
  mat4 lodModel = modelMatrix;
  #if defined( USE_BATCHING )
  lodModel = modelMatrix * batchingMatrix;
  #elif defined( USE_INSTANCING )
  lodModel = modelMatrix * instanceMatrix;
  #endif
#if ${mode === 'distance' ? 1 : 0}
  vec3 lodCentre = (lodModel * vec4(lodCrownCenter, 1.0)).xyz;
  float lodPx = lodCrownSpan * length(lodModel[1].xyz) * lodPxScale / max(distance(lodCentre, cameraPosition), 1e-3);
  vLodFade = clamp((lodPx - lodThreshold) / max(lodBand, 1e-3) + 0.5, 0.0, 1.0);
#else
  vLodFade = lodFade;
#endif
  float lodNearD = distance(lodModel[3].xyz + vec3(0.0, 5.0, 0.0), cameraPosition);
  vLodNear = lodNearUse * (lodNearBand > 0.0
    ? clamp((lodNearDistance + 0.5 * lodNearBand - lodNearD) / lodNearBand, 0.0, 1.0)
    : step(lodNearD, lodNearDistance));
}`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', `varying float vLodFade;\nvarying float vLodNear;\n${bayerGLSL}\nvoid main() {`)
      .replace(
        '#include <alphatest_fragment>',
        `#include <alphatest_fragment>
{
  float lodB = lodBayer4(gl_FragCoord.xy);
  if (!(${keep})) discard;
}`,
      );
  };
  material.customProgramCacheKey = function () {
    return previousKey.call(this) + '|lodFade:' + role + ':' + mode;
  };
  // Not in userData: Material.copy JSON-clones userData (texture uniforms warn, and the copies would be
  // detached). Twins made by clone() share these through the onBeforeCompile closure.
  materialUniforms.set(material, {...materialUniforms.get(material), ...own});
  material.needsUpdate = true;
  return own;
}

// ---------- impostor material and mesh ----------

const impostorCommon = /* glsl */ `
uniform vec3 impCenter;
uniform float impRadius;
uniform float impViews;
uniform vec3 impPrescale;
vec3 impDecode(vec2 g) {
  vec2 uv = g / (impViews - 1.0) * 2.0 - 1.0;
  float a = (uv.x + uv.y) * 0.5, b = (uv.x - uv.y) * 0.5;
  return normalize(vec3(a, max(0.0, 1.0 - abs(a) - abs(b)), b));
}
vec2 impEncode(vec3 d) {
  d.y = max(d.y, 0.0);
  d /= max(abs(d.x) + d.y + abs(d.z), 1e-6);
  return vec2(d.x + d.z, d.x - d.z);
}
void impBasis(vec3 d, out vec3 right, out vec3 up) {
  right = vec3(d.z, 0.0, -d.x);
  right = dot(right, right) < 1e-8 ? vec3(1.0, 0.0, 0.0) : normalize(right);
  up = normalize(cross(d, right));
}`;

const impostorVertexHead = /* glsl */ `
${impostorCommon}
varying vec3 vImpFrame0, vImpFrame1, vImpFrame2; // xy = grid frame, z = weight
varying vec2 vImpLocal0, vImpLocal1, vImpLocal2;
varying mat3 vImpNormalMatrix;
varying vec3 vImpScale2;
varying float vImpDepthScale;
vec2 impLocal(vec2 frame, vec3 p, vec3 eye) {
  vec3 f = impDecode(frame), r, u;
  impBasis(f, r, u);
  vec3 ray = normalize(p - eye);
  float t = dot(impCenter - p, f) / (abs(dot(ray, f)) < 1e-4 ? 1e-4 : dot(ray, f));
  vec3 q = p + ray * t - impCenter;
  return vec2(dot(q, r), dot(q, u)) / (2.0 * impRadius) + 0.5;
}`;

const impostorVertexBody = /* glsl */ `
  // Baked space = unit crown * impPrescale.
  mat4 impUnbake = mat4(vec4(1.0 / impPrescale.x, 0.0, 0.0, 0.0), vec4(0.0, 1.0 / impPrescale.y, 0.0, 0.0), vec4(0.0, 0.0, 1.0 / impPrescale.z, 0.0), vec4(0.0, 0.0, 0.0, 1.0));
  mat4 impModel = modelMatrix * impUnbake;
  mat3 impLinear = mat3(impUnbake);
  #if defined( USE_BATCHING )
  impModel = modelMatrix * batchingMatrix * impUnbake;
  impLinear = mat3(batchingMatrix) * mat3(impUnbake);
  #elif defined( USE_INSTANCING )
  impModel = modelMatrix * instanceMatrix * impUnbake;
  impLinear = mat3(instanceMatrix) * mat3(impUnbake);
  #endif
  vec3 impEye = (inverse(impModel) * vec4(cameraPosition, 1.0)).xyz;
  vec3 impView = normalize(impEye - impCenter);
  vec3 impRight, impUp;
  impBasis(impView, impRight, impUp);
  vec2 impCorner = uv * 2.0 - 1.0;
  vec3 impPosition = impCenter + (impCorner.x * impRight + impCorner.y * impUp) * impRadius;
  vec2 impG = (impEncode(impView) * 0.5 + 0.5) * (impViews - 1.0);
#if IMPOSTOR_BLEND
  vec2 impBase = clamp(floor(impG), vec2(0.0), vec2(impViews - 2.0));
  vec2 impF = clamp(impG - impBase, 0.0, 1.0);
  if (impF.x + impF.y <= 1.0) {
    vImpFrame0 = vec3(impBase, 1.0 - impF.x - impF.y);
    vImpFrame1 = vec3(impBase + vec2(1.0, 0.0), impF.x);
    vImpFrame2 = vec3(impBase + vec2(0.0, 1.0), impF.y);
  } else {
    vImpFrame0 = vec3(impBase + vec2(1.0), impF.x + impF.y - 1.0);
    vImpFrame1 = vec3(impBase + vec2(0.0, 1.0), 1.0 - impF.x);
    vImpFrame2 = vec3(impBase + vec2(1.0, 0.0), 1.0 - impF.y);
  }
#else
  vImpFrame0 = vec3(clamp(floor(impG + 0.5), vec2(0.0), vec2(impViews - 1.0)), 1.0);
  vImpFrame1 = vec3(vImpFrame0.xy, 0.0);
  vImpFrame2 = vec3(vImpFrame0.xy, 0.0);
#endif
  vImpLocal0 = impLocal(vImpFrame0.xy, impPosition, impEye);
  vImpLocal1 = impLocal(vImpFrame1.xy, impPosition, impEye);
  vImpLocal2 = impLocal(vImpFrame2.xy, impPosition, impEye);
  vImpNormalMatrix = normalMatrix * impLinear;
  vImpScale2 = vec3(dot(impLinear[0], impLinear[0]), dot(impLinear[1], impLinear[1]), dot(impLinear[2], impLinear[2]));
  vImpDepthScale = length(mat3(modelViewMatrix) * impLinear * impView);
  vec3 objectNormal = impView / impPrescale;
  #ifdef USE_TANGENT
  vec3 objectTangent = impRight;
  #endif`;

const impostorFragmentHead = /* glsl */ `
uniform sampler2D impAlbedo;
uniform sampler2D impNormal;
uniform vec2 impOffset;
uniform vec2 impFrameSize;
uniform vec2 impTexel;
uniform float impRadius;
uniform mat4 projectionMatrix;
varying vec3 vImpFrame0, vImpFrame1, vImpFrame2;
varying vec2 vImpLocal0, vImpLocal1, vImpLocal2;
varying mat3 vImpNormalMatrix;
varying vec3 vImpScale2;
varying float vImpDepthScale;
// Samples unconditionally (implicit derivatives stay defined in uniform control flow; branching around
// the fetch picked wrong mip levels along billboard edges) and masks instead. The margin keeps the
// filter footprint of the current mip level inside the frame.
void impSample(vec3 frame, vec2 local, inout vec4 albedo, inout vec4 normalDepth) {
  vec2 margin = max(impTexel / impFrameSize, 0.75 * fwidth(local));
  float inside = step(margin.x, local.x) * step(local.x, 1.0 - margin.x) * step(margin.y, local.y) * step(local.y, 1.0 - margin.y);
  vec2 l = clamp(local, margin, 1.0 - margin);
  vec2 uv = impOffset + (frame.xy + l) * impFrameSize;
  vec2 dx = dFdx(local) * impFrameSize, dy = dFdy(local) * impFrameSize;
  float w = frame.z * inside;
  albedo += textureGrad(impAlbedo, uv, dx, dy) * w;
  normalDepth += textureGrad(impNormal, uv, dx, dy) * w;
}`;

const impostorMapFragment = /* glsl */ `
  vec4 impA = vec4(0.0), impN = vec4(0.0);
  impSample(vImpFrame0, vImpLocal0, impA, impN);
  impSample(vImpFrame1, vImpLocal1, impA, impN);
  impSample(vImpFrame2, vImpLocal2, impA, impN);
  diffuseColor *= impA;`;

const impostorNormalFragment = /* glsl */ `
  {
    float impWeight = vImpFrame0.z + vImpFrame1.z + vImpFrame2.z;
    vec3 impObjectNormal = impN.rgb / max(impWeight, 1e-4) * 2.0 - 1.0;
    normal = normalize(vImpNormalMatrix * (impObjectNormal / vImpScale2));
  }`;

const impostorDepthFragment = /* glsl */ `
#if IMPOSTOR_DEPTH
  {
    float impWeight = max(vImpFrame0.z + vImpFrame1.z + vImpFrame2.z, 1e-4);
    float impOffsetDepth = ((impN.a / impWeight * 255.0 - 1.0) / 254.0 - 0.5) * 2.0 * impRadius * vImpDepthScale;
    vec3 impViewPos = -vViewPosition;
    impViewPos += normalize(vViewPosition) * impOffsetDepth;
    vec4 impClip = projectionMatrix * vec4(impViewPos, 1.0);
    gl_FragDepth = clamp(impClip.z / impClip.w * 0.5 + 0.5, 0.0, 1.0);
  }
#endif`;

/**
 * Impostor material for one form. A MeshStandardMaterial underneath (roughness 1 like the mid crowns), so
 * hemisphere/sun lighting, fog and received shadows are standard three.js.
 * Options: blend (3-frame barycentric blend, default true), depth (write per-pixel depth from the atlas,
 * default true; disables early-z), fade ({shared} from createFadeUniforms to enable the 'far' dither),
 * alphaTest (default 0.3, tuned against the mid crowns at 24 px: 0.5 loses 15-35% of the crown pixels),
 * alphaToCoverage (default false; use it for 'dead', whose sub-pixel twigs the mid level shows as MSAA
 * coverage: luma 101 vs 111 with it, 54 vs 111 without).
 */
export function createImpostorMaterial(atlas, name, {blend = true, depth = true, fade = null, alphaTest = 0.3, alphaToCoverage = false, roughness = 1} = {}) {
  const form = atlas.forms[name];
  if (!form) throw new Error(`No impostor frames for form ${name}`);
  const material = new THREE.MeshStandardMaterial({roughness, alphaTest, alphaToCoverage, side: THREE.DoubleSide});
  const uniforms = {
    impCenter: {value: form.center},
    impPrescale: {value: form.prescale},
    impRadius: {value: form.radius},
    impViews: {value: atlas.layout.views},
    impAlbedo: {value: atlas.albedo},
    impNormal: {value: atlas.normal},
    impOffset: {value: new THREE.Vector2(...form.offset)},
    impFrameSize: {value: new THREE.Vector2(...form.frame)},
    impTexel: {value: new THREE.Vector2(1 / atlas.layout.width, 1 / atlas.layout.height)},
  };
  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('void main() {', `#define IMPOSTOR_BLEND ${blend ? 1 : 0}\n${impostorVertexHead}\nvoid main() {`)
      .replace('#include <beginnormal_vertex>', impostorVertexBody)
      .replace('#include <begin_vertex>', 'vec3 transformed = impPosition / impPrescale;');
    shader.fragmentShader = shader.fragmentShader
      .replace('void main() {', `#define IMPOSTOR_DEPTH ${depth ? 1 : 0}\n${impostorFragmentHead}\nvoid main() {`)
      .replace('#include <map_fragment>', impostorMapFragment)
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + impostorNormalFragment)
      .replace('#include <alphatest_fragment>', '#include <alphatest_fragment>\n' + impostorDepthFragment);
  };
  material.customProgramCacheKey = () => `impostor:${blend}:${depth}`;
  materialUniforms.set(material, {...materialUniforms.get(material), ...uniforms});
  if (fade) addDitherFade(material, {role: 'far', shared: fade.shared ?? fade, center: form.unit.center, span: form.unit.span});
  return material;
}

/** Billboard geometry: positions are a vertical quad (used by raycasting), uv drives the shader corners. */
export function impostorGeometry(form) {
  const {center: c, radius: r} = form.unit ?? form;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute(
    'position',
    new THREE.Float32BufferAttribute([c.x - r, c.y - r, c.z, c.x + r, c.y - r, c.z, c.x - r, c.y + r, c.z, c.x + r, c.y + r, c.z], 3),
  );
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 1, 1], 2));
  geometry.setIndex([0, 1, 2, 2, 1, 3]);
  // Bounds of the whole crown so instanced frustum culling matches the mid mesh.
  geometry.boundingSphere = new THREE.Sphere(c.clone(), r);
  geometry.boundingBox = new THREE.Box3().setFromCenterAndSize(c, new THREE.Vector3(2 * r, 2 * r, 2 * r));
  return geometry;
}

/**
 * InstancedMesh of impostors for one form. Fill it with the mid crown's instance matrices and colours
 * (tree.matrix / tree.leaf, or tree.bark for 'dead'). castShadow is off: use createImpostorCaster.
 */
export function createImpostorMesh(atlas, name, count, options = {}) {
  const form = atlas.forms[name];
  const mesh = new THREE.InstancedMesh(impostorGeometryFor(atlas, name), options.material ?? createImpostorMaterial(atlas, name, options), count);
  mesh.name = name + ' impostors';
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  return mesh;
}

/**
 * Simplified far-cascade shadow caster per tree: three horizontal slices of the top view (6 triangles), plus
 * optionally the crossed vertical quads of the two horizon frames. Its main-pass material writes neither
 * colour nor depth; three.js derives the shadow depth material from map + alphaTest. Keep it on a
 * cascade-only layer (vegetation.js TREE_LAYERS.farCaster) so the main pass never draws it.
 */
/** One billboard geometry per form and atlas, shared by every batch (InstancedMesh or BatchedMesh). */
export function impostorGeometryFor(atlas, name) {
  atlas.geometries ??= new Map();
  if (!atlas.geometries.has(name)) atlas.geometries.set(name, impostorGeometry(atlas.forms[name]));
  return atlas.geometries.get(name);
}

/** Caster geometry and material per form and options, shared by every batch. */
export function casterPartsFor(atlas, name, {alphaTest = 0.5, vertical = false} = {}) {
  atlas.casters ??= new Map();
  const key = name + ':' + alphaTest + ':' + vertical;
  if (!atlas.casters.has(key)) atlas.casters.set(key, casterParts(atlas, name, alphaTest, vertical));
  return atlas.casters.get(key);
}

export function createImpostorCaster(atlas, name, count, options = {}) {
  const {geometry, material} = casterPartsFor(atlas, name, options);
  const mesh = new THREE.InstancedMesh(geometry, material, count);
  mesh.name = name + ' impostor casters';
  mesh.castShadow = true;
  mesh.receiveShadow = false;
  return mesh;
}

function casterParts(atlas, name, alphaTest, vertical) {
  const form = atlas.forms[name];
  const {center: c, radius: r} = form;
  const views = atlas.layout.views;
  const positions = [],
    uvs = [],
    index = [];
  // Three horizontal slices (lower, middle, upper crown) textured with the frame nearest the zenith: under
  // any sun their union is an elongated blob like the crown's own shadow. Crossed vertical quads (the
  // plan's first idea, `vertical: true`) cast thin lines under a high sun that read as dark strokes in the
  // far cascade, so they are optional.
  const top = frameDirection(Math.floor(views / 2), Math.floor(views / 2), views);
  const quads = [
    {direction: top, dy: -0.25 * form.span, size: 0.85},
    {direction: top, dy: 0, size: 1},
    {direction: top, dy: 0.25 * form.span, size: 0.7},
  ];
  if (vertical) quads.push({direction: new THREE.Vector3(0, 0, 1), dy: 0, size: 1}, {direction: new THREE.Vector3(1, 0, 0), dy: 0, size: 1});
  for (const {direction, dy, size} of quads) {
    const [gi, gj] = frameCoordinate(direction, views).map(Math.round);
    const {right, up} = frameBasis(direction);
    if (direction === top) {
      // Lay the near-zenith frame flat: its image axes projected onto the ground plane.
      right.y = 0;
      up.y = 0;
      right.normalize();
      up.normalize();
    }
    const start = positions.length / 3;
    for (const [s, t] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ]) {
      const p = c
        .clone()
        .addScaledVector(right, (2 * s - 1) * r * size)
        .addScaledVector(up, (2 * t - 1) * r * size);
      p.y += dy;
      p.divide(form.prescale); // baked space -> unit crown space of the instance matrices
      positions.push(p.x, p.y, p.z);
      // The texture keeps its full frame, so a smaller slice is a scaled copy of the top view.
      uvs.push(...atlasUV(atlas.layout, name, gi, gj, s, t));
    }
    index.push(start, start + 1, start + 2, start + 2, start + 1, start + 3);
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  geometry.setIndex(index);
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  const material = new THREE.MeshBasicMaterial({map: atlas.albedo, alphaTest, side: THREE.DoubleSide, colorWrite: false, depthWrite: false});
  return {geometry, material};
}
