import * as THREE from 'three';
import {surface} from './terrain-palette.js';
import {toneAtNight} from './building-light.js';
import overlays from '../../configs/terrain/overlays.json' with {type: 'json'};

const overlayTextures = new Map();
function localOverlay(frame, center, bounds) {
  if (!frame || !bounds || typeof document === 'undefined') return null;
  const [a, b, c, d] = bounds;
  const overlay = overlays.find(({bbox: [w, s, e, n]}) => !(e < a || w > c || n < b || s > d));
  if (!overlay) return null;
  const [w, s, e, n] = overlay.bbox;
  let texture = overlayTextures.get(overlay.asset);
  if (!texture) {
    texture = new THREE.TextureLoader().load(`${import.meta.env?.BASE_URL ?? '/'}${overlay.asset}`);
    texture.flipY = false;
    texture.colorSpace = THREE.SRGBColorSpace;
    texture.anisotropy = 4;
    overlayTextures.set(overlay.asset, texture);
  }
  const rect = new THREE.Vector4((w - frame.originLon) * frame.metresLon - center[0],
    (frame.originLat - n) * 111132 - center[1], (e - w) * frame.metresLon, (n - s) * 111132);
  return {texture, rect};
}

// Summer material swatches. The second value selects the metre-scale surface detail.
const materials = {
  // The blue swatch is also a discriminator for antialiased class boundaries.
  submerged: ['#315477', 6],
  unknown: [surface.unknown, 7], parking: [surface.parking, 0], asphalt: [surface.asphalt, 0],
  concrete: [surface.concrete, 0], hardstanding: [surface.hardstanding, 0], rubber: [surface.rubber, 0],
  earth: [surface.earth, 1], sand: [surface.sand, 1], gravel: [surface.gravel, 1],
  lawn: [surface.lawn, 2], meadow: [surface.meadow, 3], woodland: [surface.woodland, 3],
  scrub: [surface.scrub, 3], turf: [surface.turf, 2],
  paving: [surface.paving, 4], setts: [surface.setts, 5],
  // Airfield markings (harness/airfield.py): flat paint on runways and taxiways, no surface detail.
  marking: [surface.marking, 0], marking_yellow: [surface.markingYellow, 0], marking_dark: [surface.markingDark, 0],
};

// Airfield paint (harness/airfield.py) carries its own value in the class channel: PAINT_CLASS reads as detail class 0
// (flat pavement), and its parcels are drawn last in the class pass, widened by PAINT_STROKE_PX, so every texel a
// line touches is marked even where the 0.6-0.9 m line covers only part of it. The near-ground detail never covers
// a marked texel (near-ground.js), so the production pavement with its antialiased paint shows there.
export const PAINT_COVERS = new Set(['marking', 'marking_yellow', 'marking_dark']);
// Both tags round to detail class zero. Keep ordinary hard surfaces at zero.
export const CLEARED_CLASS = 17, PAINT_CLASS = 10, PAINT_STROKE_PX = 2;
export const isPaintClass = alphaByte => Math.abs(alphaByte - PAINT_CLASS) < 4.5;
const PAINT_GLSL = `abs(classAlpha * 255.0 - ${PAINT_CLASS.toFixed(1)}) < 4.5 ? 1.0 : 0.0`;

// Airfield pavement parcels (ids `airfield-`) are cut out of each other and out of the paint, so same-cover parcels meet
// along edges. The canvas antialiases each side of an edge against what lies underneath: a texel half covered by each
// of two neighbours keeps a quarter of the unknown swatch, and in the class channel (unknown is 255) the blend lands on
// lawn and meadow, a faint dashed outline where an end cap or a branch ends inside the same pavement. A one texel
// stroke in the parcel's own value, drawn underneath every exact fill, leaves no unknown at a seam. Only airfield
// parcels take it: elsewhere it would move water and class boundaries. The stroke is one texel at most and never wider
// than AIRFIELD_BLEED_M on the ground (0.7 m: one leaf texel at 1.6 px/m), so a coarse parent raster, where a texel is
// several metres, does not grow the pavement into its neighbours.
export const AIRFIELD_BLEED_PX = 1, AIRFIELD_BLEED_M = 0.7;
export function bleedWidth(bbox, width) {
  const [west, south, east, north] = bbox;
  const metresPerPixel = (east - west) * 111320 * Math.cos((south + north) / 2 * Math.PI / 180) / width;
  return Math.min(AIRFIELD_BLEED_PX, AIRFIELD_BLEED_M / metresPerPixel);
}
export const isAirfieldParcel = (feature) => typeof feature.id === 'string' && feature.id.startsWith('airfield-')
  && !PAINT_COVERS.has(feature.properties.cover);

// Texel density of the parcel map: at most 1.6 px/m and 2048 px across the ground it covers, unless a
// scale is given (version 3 tiles: tile-build.js tileInfo).
export function parcelSize(width, depth, scale = Math.min(1.6, 2048 / Math.max(width, depth))) {
  return [Math.max(2, Math.ceil(width * scale)), Math.max(2, Math.ceil(depth * scale))];
}

// Bake boundaries once into the existing terrain surface, including holes and disjoint parts. Sampling
// that same mesh also follows steep slopes exactly. RGB is the swatch, alpha the detail class. Runs on
// any 2D canvas: a document canvas here, an OffscreenCanvas in tile-worker.js. `crop` ([x, y, w, h] in
// pixels) paints only that window of the width x height map over bbox: a tile's part of one scene-wide
// raster, texel for texel.
export function rasterParcels(features, bbox, width, height, makeCanvas = defaultCanvas, crop = null) {
  const [left, top, cropWidth, cropHeight] = crop ?? [0, 0, width, height];
  const canvas = makeCanvas(cropWidth, cropHeight);
  const paint = canvas.getContext('2d', {willReadFrequently: true});
  const [west, south, east, north] = bbox;
  const paths = [];
  for (const feature of features) {
    const style = materials[feature.properties.cover];
    if (!style) continue;
    const geometry = feature.geometry;
    const polygons = geometry.type === 'MultiPolygon' ? geometry.coordinates : [geometry.coordinates];
    for (const rings of polygons) {
      const path = new Path2D();
      for (const ring of rings) {
        ring.forEach(([lon, lat], index) => {
          const x = (lon - west) / (east - west) * width - left;
          const y = (north - lat) / (north - south) * height - top;
          if (index === 0) path.moveTo(x, y);
          else path.lineTo(x, y);
        });
        path.closePath();
      }
      paths.push([path, style, PAINT_COVERS.has(feature.properties.cover), isAirfieldParcel(feature)]);
    }
  }
  const bleed = bleedWidth(bbox, width);
  function draw(styleIndex) {
    const color = (style) => styleIndex === 0 ? style[0] : 'rgb(' + Math.min(255, style[1] * 40) + ',0,0)';
    paint.fillStyle = color(materials.unknown);
    paint.fillRect(0, 0, canvas.width, canvas.height);
    if (paths.some(([, , , bleed]) => bleed)) {
      paint.lineWidth = bleed;
      for (const [path, style, , bleed] of paths) {
        if (!bleed) continue;
        paint.fillStyle = paint.strokeStyle = styleIndex === 1 ? `rgb(${CLEARED_CLASS},0,0)` : color(style);
        paint.fill(path, 'evenodd');
        paint.stroke(path);
      }
    }
    for (const [path, style, painted, airfield] of paths) {
      paint.fillStyle = styleIndex === 1 && (painted || airfield)
        ? `rgb(${painted ? PAINT_CLASS : CLEARED_CLASS},0,0)` : color(style);
      paint.fill(path, 'evenodd');
    }
    if (styleIndex === 1 && paths.some(([, , painted]) => painted)) {
      // Paint last and widened in the class pass only: the colour pass keeps the line's true width.
      paint.fillStyle = paint.strokeStyle = `rgb(${PAINT_CLASS},0,0)`;
      paint.lineWidth = PAINT_STROKE_PX;
      for (const [path, , painted] of paths) {
        if (!painted) continue;
        paint.fill(path, 'evenodd');
        paint.stroke(path);
      }
    }
    return paint.getImageData(0, 0, canvas.width, canvas.height).data;
  }
  const pixels = draw(0), classes = draw(1);
  for (let i = 0; i < pixels.length; i += 4) pixels[i + 3] = classes[i];
  return new Uint8Array(pixels.buffer);
}

export function terrainParcels(tile) {
  return [...(tile.land_cover ?? []), ...(tile.shorelines ?? []).map(geometry => ({geometry,properties:{cover:'submerged'}}))];
}

// The pixels for a computeTile land-cover request ({bbox, size, crop}) or a whole scene ({bbox, width, depth}).
export function parcelRaster(features, {bbox, size = null, crop = null, width, depth}, makeCanvas = defaultCanvas) {
  const [w, h] = size ?? parcelSize(width, depth);
  const pixels = rasterParcels(features, bbox, w, h, makeCanvas, crop);
  return {pixels, width: crop ? crop[2] : w, height: crop ? crop[3] : h};
}

function defaultCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function parcelTexture(pixels, width, height) {
  const texture = new THREE.DataTexture(pixels, width, height);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

function grainTexture() {
  const size = 128, pixels = new Uint8Array(size * size * 4);
  let seed = 894351;
  function random() {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 4294967296;
  }
  // Seamless low-frequency tonal variation and fine, spatially correlated grass fibres.
  const knots = Float32Array.from({length: 64}, random);
  const grain = Uint8Array.from({length: size * size}, () => random() * 255);
  const knot = (x, y) => knots[(y % 8) * 8 + (x % 8)];
  const smooth = t => t * t * (3 - 2 * t);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const address = y * size + x, i = address * 4;
      const column = Math.floor(x / 16), row = Math.floor(y / 16);
      const u = smooth((x % 16) / 16), v = smooth((y % 16) / 16);
      const top = THREE.MathUtils.lerp(knot(column, row), knot(column + 1, row), u);
      const bottom = THREE.MathUtils.lerp(knot(column, row + 1), knot(column + 1, row + 1), u);
      pixels[i] = THREE.MathUtils.lerp(top, bottom, v) * 255;
      pixels[i + 1] = grain[address];
      pixels[i + 2] = 0.55 * grain[address] + 0.45 * grain[((y + 1) % size) * size + (x + 1) % size];
      pixels[i + 3] = 255;
    }
  }
  const texture = new THREE.DataTexture(pixels, size, size);
  texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.anisotropy = 4;
  texture.needsUpdate = true;
  return texture;
}

// The grain is the same everywhere; tiles share one (createSharedResources in tile-build.js).
export function landCoverGrain() {
  return grainTexture();
}

// `raster` ({pixels, width, height}) is a parcel map made elsewhere, e.g. in a tile worker; `grain` a shared
// grain texture, which the material then does not dispose. The grain is sampled in world metres, so tiles
// placed at their origin continue the pattern of their neighbours.
// A viewer may patch every tile ground material as it is made (game view: base-layer.js clips the ground to the
// detailed districts so the base layer shows elsewhere). Set before tiles are built; null leaves them unchanged.
let groundPatch = null;
export function setGroundPatch(fn) { groundPatch = fn; }
export const GROUND_BASE_COLOR_HOOK = 'vec3 groundBaseColor(vec2 worldXZ, vec3 fallbackColor, bool mapped){ return fallbackColor; } // GROUND_BASE_COLOR';

// ?groundDebug=1 (docs/FIELDWORK.md): every ground pixel is painted in a flat colour naming the layer that supplied
// it, for counting frame shares. Off by default; the shaders below are then unchanged.
export const GROUND_DEBUG = typeof location !== 'undefined' && new URLSearchParams(location.search).get('groundDebug') === '1';
// Source ids -> sRGB colours. Kept in game/scripts/near-ground.mjs as well.
export const GROUND_DEBUG_COLORS = {
  1: '#00ffff',  // tile ground, unknown class, before the base map arrived (flat swatch)
  2: '#ff00ff',  // tile ground, unknown class, base map local window (orthophoto over land use)
  3: '#800080',  // tile ground, unknown class, base map overview
  5: '#ffff00',  // base layer mesh, local window
  6: '#808000',  // base layer mesh, overview
  10: '#ff0000', // mapped parcel: asphalt, concrete, parking, hardstanding, rubber
  11: '#ff8000', // mapped parcel: earth, sand, gravel
  12: '#00ff00', // mapped parcel: lawn, turf
  13: '#008000', // mapped parcel: meadow, woodland, scrub
  14: '#0000ff', // mapped parcel: paving
  15: '#000080', // mapped parcel: setts
  20: '#ff80c0', // near-ground class detail (default; ?ground=1 off), weight over one half
};
export function groundDebugShader() {
  // Raw sRGB bytes / 255, written after the colour-space conversion so the screenshot shows the exact bytes
  // (not THREE.Color, which converts to linear).
  const entries = Object.entries(GROUND_DEBUG_COLORS).map(([id, hex]) => {
    const [r, g, b] = [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(4));
    return `if (abs(id - ${id}.0) < 0.5) return vec3(${r}, ${g}, ${b});`;
  }).join('\n');
  return `float groundSource = 0.0;\nvec3 groundDebugColor(float id) {\n${entries}\nreturn vec3(0.5);\n}\n`;
}
// Appended after the last fragment chunk: the flat source colour, unlit, without fog or tone mapping.
export const GROUND_DEBUG_OUTPUT = 'if (groundSource > 0.0) gl_FragColor = vec4(groundDebugColor(groundSource), 1.0);';

// Near ground (near-ground.js, default; ?ground=1 off): a provider that adds the near-ground class detail to tile ground materials that name
// their tile (options.tileKey). Null (the default) leaves every material as it was.
let nearGround = null;
export function setNearGround(provider) { nearGround = provider; }

export function landCoverMaterial(cover, bbox, width, depth, options = {}) {
  const material = makeLandCoverMaterial(cover, bbox, width, depth, options);
  // The measured-relief and photo-overlay tiles use two more texture units: they keep production.
  if (nearGround && cover && options.tileKey && !material.userData.extraUnits) nearGround.attach(material, options);
  groundPatch?.(material);
  return material;
}

// A measured normal patch shades the close-up ground. The terrain mesh and its collision
// heights still come from the city elevation lattice. Tuples encode east and south in RG8.
function measuredRelief(patch, frame, center) {
  if (!patch?.rg8 || !frame) return null;
  const {width, height, bbox} = patch;
  const bytes = Uint8Array.from(atob(patch.rg8), c => c.charCodeAt(0));
  if (bytes.length !== width * height * 2) throw new Error('Invalid terrain normal patch dimensions');
  const map = new THREE.DataTexture(bytes, width, height, THREE.RGFormat);
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.magFilter = THREE.LinearFilter;
  map.generateMipmaps = true;
  map.needsUpdate = true;
  const [west, south, east, north] = bbox;
  const rect = new THREE.Vector4((west - frame.originLon) * frame.metresLon - center[0],
    (frame.originLat - north) * 111132 - center[1], (east - west) * frame.metresLon, (north - south) * 111132);
  return {map, rect, fade: patch.fade_m};
}

function makeLandCoverMaterial(cover, bbox, width, depth, {raster = null, grain = null, relief = null, frame, center = [0, 0], tileBounds = bbox} = {}) {
  if (!cover) return new THREE.MeshStandardMaterial({color: surface.unknown, roughness: 1});
  if (!cover.features.length && !raster?.pixels) {
    // Empty legacy scenes do not need a full-sized canvas or parcel raster.
    raster = {pixels: new Uint8Array([147, 152, 146, 255]), width: 1, height: 1};
  } else if (!raster) raster = parcelRaster(cover.features, {bbox, width, depth});
  else if (!raster.pixels) raster = parcelRaster(cover.features, raster);
  const material = new THREE.MeshStandardMaterial({map: parcelTexture(raster.pixels, raster.width, raster.height), roughness: 1});
  const detail = grain ?? grainTexture();
  const measured = measuredRelief(relief, frame, center);
  const photo = localOverlay(frame, center, tileBounds);
  material.userData.extraUnits = Boolean(measured || photo);
  material.customProgramCacheKey = () => `${measured ? 'terrain-measured-normal-v2' : 'terrain-parcel-v2'}${photo ? '|photo' : ''}${GROUND_DEBUG ? '|ground-debug' : ''}`;
  // Keep only dimensions in the material's long-lived shader callback, not the
  // potentially large worker raster whose pixels are released after GPU upload.
  const rasterSize = new THREE.Vector2(raster.width, raster.height);
  material.onBeforeCompile = shader => {
    if (measured) {
      shader.uniforms.reliefMap = {value: measured.map};
      shader.uniforms.reliefRect = {value: measured.rect};
      shader.uniforms.reliefFade = {value: measured.fade};
      shader.fragmentShader = `uniform sampler2D reliefMap;
        uniform vec4 reliefRect;
        uniform float reliefFade;
      ` + shader.fragmentShader.replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        vec2 reliefUv = (groundMetres - reliefRect.xy) / reliefRect.zw;
        vec2 reliefEdge = min(reliefUv, 1.0 - reliefUv) * reliefRect.zw;
        float reliefWeight = smoothstep(0.0, reliefFade, min(reliefEdge.x, reliefEdge.y));
        if (reliefWeight > 0.0) {
          vec2 resolution = vec2(textureSize(reliefMap, 0));
          vec2 nodeUv = (0.5 + reliefUv * (resolution - 1.0)) / resolution;
          vec2 slope = texture2D(reliefMap, nodeUv).rg * 2.0 - 1.0;
          vec3 n = normalize(vec3(slope.x, sqrt(max(0.0, 1.0 - dot(slope, slope))), slope.y));
          normal = normalize(mix(normal, mat3(viewMatrix) * n, reliefWeight));
        }`);
    }
    shader.uniforms.groundGrain = {value: detail};
    shader.uniforms.groundRasterSize = {value: rasterSize};
    if (photo) {
      shader.uniforms.localPhoto = {value: photo.texture};
      shader.uniforms.localPhotoRect = {value: photo.rect};
    }
    shader.vertexShader = 'varying vec2 groundMetres;\nvarying vec3 groundWorldNormal;\n' + shader.vertexShader
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n groundMetres = (modelMatrix * vec4(position, 1.0)).xz;\n groundWorldNormal = normalize(mat3(modelMatrix) * normal);');
    shader.fragmentShader = `${GROUND_DEBUG ? groundDebugShader() : ''}uniform sampler2D groundGrain;\nuniform vec2 groundRasterSize;\n${photo ? 'uniform sampler2D localPhoto;\nuniform vec4 localPhotoRect;\n' : ''}varying vec2 groundMetres;\nvarying vec3 groundWorldNormal;\n${GROUND_BASE_COLOR_HOOK}\n` + shader.fragmentShader
      .replace('#include <map_fragment>', `
        #include <map_fragment>
        #define SNOW_GROUND
        // The class is discrete. Reading the interpolated mip alpha invented other classes
        // at boundaries (including submerged), producing holes and paving on grass.
        vec2 classUv = (floor(clamp(vMapUv, 0.0, 0.999999) * groundRasterSize) + 0.5) / groundRasterSize;
        vec4 classSample = texture2D(map, classUv, -100.0);
        float classAlpha = classSample.a;
        float surfaceId = classAlpha > 0.97 ? 7.0 : floor(classAlpha * (255.0 / 40.0) + 0.5);
        // Canvas antialiasing can interpolate unknown (255) and a mapped class
        // through 240. Only discard pixels whose colour also identifies water.
        if (surfaceId == 6.0 && classSample.b > classSample.r * 1.35 && classSample.b > classSample.g * 1.25) discard;
        // Airfield paint (harness/airfield.py) keeps its own colour over the near-ground detail (near-ground.js).
        float groundPaint = ${PAINT_GLSL};
        bool clearedApron = classAlpha * 255.0 >= 5.5 && classAlpha * 255.0 < 19.5;
        ${GROUND_DEBUG ? 'groundSource = surfaceId == 7.0 ? 1.0 : 10.0 + surfaceId;' : ''}
        diffuseColor.rgb = groundBaseColor(groundMetres, diffuseColor.rgb, surfaceId != 7.0);
        ${photo ? `float localPhotoRegion = 0.0;
        if (surfaceId == 2.0 || surfaceId == 3.0) {
          vec2 photoUv = (groundMetres - localPhotoRect.xy) / localPhotoRect.zw;
          if (all(greaterThanEqual(photoUv, vec2(0.0))) && all(lessThanEqual(photoUv, vec2(1.0)))) {
            vec4 grassPhoto = texture2D(localPhoto, photoUv);
            vec2 edge = min(photoUv, 1.0 - photoUv) * localPhotoRect.zw;
            float slope = 1.0 - abs(normalize(groundWorldNormal).y);
            localPhotoRegion = smoothstep(0.0, 20.0, min(edge.x, edge.y)) * smoothstep(0.025, 0.12, slope);
            // Consistent green over the slope; use the photograph's fine
            // luminance rather than its blue aerial cast or captured shadows.
            diffuseColor.rgb *= mix(vec3(1.0), vec3(0.90, 1.08, 0.88), localPhotoRegion);
            float lightness = dot(grassPhoto.rgb, vec3(0.2126, 0.7152, 0.0722));
            // Preserve the photographed spatial pattern, including pale
            // reinforced patches, while re-lighting it with the game palette.
            // Keep the response gradual throughout the bright soil range so
            // the photographed grain does not collapse into a flat plateau.
            float variation = 0.94 + 0.30 * smoothstep(0.06, 0.70, lightness);
            diffuseColor.rgb *= mix(1.0, variation, grassPhoto.a * 0.95);
            float reinforcement = smoothstep(0.22, 0.40, lightness) * grassPhoto.a * 0.45;
            float groundLight = dot(diffuseColor.rgb, vec3(0.2126, 0.7152, 0.0722));
            diffuseColor.rgb = mix(diffuseColor.rgb, groundLight * vec3(1.04, 1.0, 0.91), reinforcement);
          }
        }` : ''}
        diffuseColor.a = opacity;
        vec4 grain = texture2D(groundGrain, groundMetres / 2.4) - 0.5;
        float groundVariation = texture2D(groundGrain, groundMetres / 58.0).r - 0.5;
        float tone = grain.g * 0.09 + groundVariation * 0.035;
        if (surfaceId == 1.0) tone = grain.g * 0.31 + grain.r * 0.07 + groundVariation * 0.11;
        if (surfaceId == 2.0) tone = grain.b * 0.42 + grain.r * 0.09 + groundVariation * 0.15;
        if (surfaceId == 3.0) tone = grain.b * 0.53 + grain.r * 0.14 + groundVariation * 0.33;
        if (surfaceId == 7.0) tone = grain.b * 0.18 + groundVariation * 0.10;
        if (surfaceId == 2.0 || surfaceId == 3.0) {
          // Two differently scaled, offset samples break up the grass at roughly
          // 3–20 m without extra geometry or direction-dependent striping.
          float patches = texture2D(groundGrain, groundMetres / 80.0 + vec2(0.19, 0.37)).r - 0.5;
          float finePatches = texture2D(groundGrain, groundMetres / 27.0 + vec2(0.63, 0.11)).r - 0.5;
          tone += patches * 0.22 + finePatches * 0.12;
          // Ground meshes use translation-only transforms; their interpolated
          // normal gives the actual local slope independent of camera angle.
          float slope = 1.0 - abs(normalize(groundWorldNormal).y);
          float warmth = smoothstep(0.12, 0.5, slope) * 0.45;
          diffuseColor.rgb *= mix(vec3(1.0), vec3(1.09, 1.015, 0.87), warmth);
        }
        if (surfaceId >= 4.0 && surfaceId <= 5.0) {
          vec2 spacing = surfaceId == 4.0 ? vec2(0.52, 0.34) : vec2(0.18, 0.13);
          vec2 grid = groundMetres / spacing;
          vec2 pixel = max(fwidth(grid), vec2(0.001));
          grid.x += mod(floor(grid.y), 2.0) * 0.5;
          vec2 edge = 0.5 - abs(fract(grid) - 0.5);
          vec2 interior = smoothstep(vec2(0.015) - pixel, vec2(0.015) + pixel, edge);
          float detailFade = 1.0 - smoothstep(0.08, 0.65, max(pixel.x, pixel.y));
          tone -= (1.0 - min(interior.x, interior.y)) * 0.32 * detailFade;
        }
        ${photo ? 'tone *= mix(1.0, 0.45, localPhotoRegion);' : ''}
        diffuseColor.rgb *= 1.0 + tone;
      `);
    toneAtNight(shader);
    if (GROUND_DEBUG) shader.fragmentShader = shader.fragmentShader.replace('#include <dithering_fragment>', '#include <dithering_fragment>\n' + GROUND_DEBUG_OUTPUT);
  };
  material.addEventListener('dispose', () => { if (!grain) detail.dispose(); measured?.map.dispose(); material.map.dispose(); });
  return material;
}
