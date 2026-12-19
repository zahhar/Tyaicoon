import * as THREE from 'three';
import {activityMap, darkness, toneAtNight, workplaceLight} from './building-light.js';
import {nextFrame, textureUploader, uploadRenderer} from './gpu-upload.js';
import {t} from './i18n.js';

// Three adjacent bays form one repeat. Their sizes in metres are set by the mesh.
const palettes = {
  plaster: ['#dbc9ae', '#cda999', '#e3daca', '#b8c2ac', '#d2bc9a'],
  brick: ['#a47865', '#ae8c70', '#a9947e', '#bc927c'],
  timber: ['#a59368', '#859581', '#b59a6b', '#a68978', '#94a1a0'],
  panel: ['#b8b7aa', '#c5bdb3', '#b4babb', '#c5b4a1'],
  office: ['#9ca8a9', '#b4b9b4', '#91a4ac'],
  hall: ['#a3aba9', '#ada69a', '#9dabae'],
  service: ['#938d7e', '#ac9c8b', '#9b9f99'],
  canopy: ['#aaa9a1'],
  kindergarten: ['#eadbc7', '#ddd6be'], school: ['#b9886c', '#d2bd9b'],
  university: ['#b1b8b7', '#c5c6bc'], 'academic-court': ['#e1cfae', '#e7dcc6'],
};

// Read when used (getters), so the names follow the interface's language.
export const familyNames = {
  get plaster() { return t('Plastered street block'); }, get brick() { return t('Brick masonry'); }, get timber() { return t('Timber house'); },
  get panel() { return t('Panel apartment block'); }, get office() { return t('Glazed commercial block'); }, get hall() { return t('Clad hall'); },
  get kindergarten() { return t('Kindergarten group wing'); }, get school() { return t('School classroom block'); },
  get university() { return t('University teaching block'); }, get 'academic-court'() { return t('Historic academic courtyard'); },
  get service() { return t('Utility building'); }, get canopy() { return t('Open canopy'); },
};

function canvas(width, height, paint) {
  const element = document.createElement('canvas');
  element.width = width;
  element.height = height;
  paint(element.getContext('2d'));
  return element;
}

// Filtering shared by the single CanvasTextures and the layer arrays, so both sample alike.
function filtered(map) {
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  return map;
}

// Keep backing stores only for actual CanvasTextures. Array layers are
// copied immediately and a busy street can allocate dozens in one turn.
function layerPixels(width, height, paint) {
  const element = canvas(width, height, paint);
  try { return element.getContext('2d').getImageData(0, 0, width, height).data; }
  finally { element.width = 0; }
}
function texture(width, height, paint) {
  return filtered(new THREE.CanvasTexture(canvas(width, height, paint)));
}

const facadeSize = [384, 128], roofSize = [128, 128];

const educationBays = {kindergarten: [93, 69, 31], school: [112, 62, 19],
  university: [88, 98, 9], 'academic-court': [54, 80, 19]};

function paintFacade(family, wall, mask = false) {
  return ctx => {
    function rect(x, y, w, h, color) {
      ctx.fillStyle = mask ? (typeof color === 'string' ? '#000' : '#fff') : color;
      ctx.fillRect(x, y, w, h);
    }
    rect(0, 0, 384, 128, wall);
    if (family === 'brick' || family === 'timber') {
      const row = family === 'brick' ? 5 : 8;
      for (let y = 0; y < 128; y += row) {
        rect(0, y, 384, 1, '#46392d39');
        rect(0, y + 1, 384, 1, '#ffffff28');
        if (family === 'brick') {
          for (let x = (y / row % 2) * 7; x < 384; x += 14) rect(x, y, 1, row, '#ddd4bd5c');
        }
      }
    }
    if (family === 'hall' || family === 'service') {
      for (let x = 0; x < 384; x += 8) rect(x, 0, 2, 128, '#50595838');
    }
    for (let bay = 0; bay < 3; bay++) {
      const x = bay * 128;
      if (family === 'service') {
        rect(x + 25, 30, 78, 98, '#656d68');
        rect(x + 29, 34, 70, 94, '#828881');
        for (let y = 40; y < 126; y += 11) rect(x + 30, y, 69, 1, '#424944');
        continue;
      }
      if (family === 'panel') {
        rect(x, 0, 2, 128, '#81827a'); rect(x, 124, 128, 3, '#92938b');
      }
      const office = family === 'office', hall = family === 'hall';
      const education = educationBays[family];
      if (education) {
        const [width, height, top] = education;
        const left = x + (128 - width) / 2;
        if (family === 'kindergarten') rect(left-8, top-7, width+16, height+17, ['#c77945','#658e89','#c8ae51'][bay]);
        if (family === 'school') rect(x, 90, 128, 9, '#e3d6c1');
        if (family === 'academic-court') {
          rect(x, 0, 128, 6, '#f4e3c2');
          rect(left-5, top-5, width+10, height+11, '#f5ead4');
        }
        const glass = ctx.createLinearGradient(0, top, 0, top+height);
        glass.addColorStop(0, '#4d646b');
        glass.addColorStop(1, '#93aaa9');
        rect(left, top, width, height, glass);
        const panes = family === 'school' ? 4 : 2;
        for (let i=1; i<panes; i++) rect(left + width*i/panes, top, 3, height, '#d6d6c9');
        rect(left, top+height*.28, width, 3, '#d6d6c9');
        if (family === 'university') rect(x, 0, 9, 128, '#ebebdc');
        continue;
      }
      const w = office ? 124 : hall ? 88 : family === 'timber' ? 44 : 60;
      const h = office ? 88 : hall ? 31 : family === 'plaster' ? 71 : 57;
      const l = x + (128 - w) / 2, t = hall ? 16 : office ? 7 : (128 - h) / 2;
      if (family === 'timber') {
        for (const side of [-1, 1]) {
          const s = side < 0 ? l - 14 : l + w + 3;
          rect(s, t - 2, 11, h + 4, '#616c59');
          for (let y = t + 3; y < t + h; y += 7) rect(s, y, 11, 1, '#414d43');
        }
      }
      rect(l - 4, t - 4, w + 8, h + 9, office ? '#6d7f82' : '#dbd5c6');
      rect(l, t, w, h, '#344747');
      const glass = ctx.createLinearGradient(0, t, 0, t + h);
      glass.addColorStop(0, office ? '#526c75' : '#455b61');
      glass.addColorStop(0.52, office ? '#8da4a9' : ['#809395', '#72868a', '#9eaaa5'][bay]);
      glass.addColorStop(1, office ? '#586d73' : '#535e5e');
      rect(l + 3, t + 3, w - 6, h - 6, glass);
      rect(l + w / 2 - 1.5, t, 3, h, office ? '#50636b' : '#d4cfc0');
      if (!hall) rect(l, t + h * 0.35, w, 2, office ? '#687f85' : '#c5c6b7');
      if (family === 'plaster' || family === 'timber') {
        rect(l - 7, t + h + 1, w + 14, 4, '#eee6d4');
        rect(l - 5, t + h + 5, w + 11, 3, '#72695769');
      }
      if (family === 'panel' && bay === 2) {
        rect(l - 12, t + h - 17, w + 24, 28, '#a09c91');
        rect(l - 13, t + h - 20, w + 26, 4, '#dedbcf');
        rect(l - 11, t + h + 10, w + 22, 4, '#6d716a');
      }
    }
  };
}

function paintRoof(kind) {
  return ctx => {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 128, 128);
    ctx.fillStyle = '#55555544';
    if (kind === 'tile') {
      for (let y = 0; y < 128; y += 16) {
        ctx.fillRect(0, y, 128, 2);
        for (let x = (y % 32 ? 8 : 0); x < 128; x += 16) ctx.fillRect(x, y, 2, 16);
      }
    } else {
      ctx.fillRect(0, 0, kind === 'metal' ? 3 : 1, 128);
      if (kind === 'felt') ctx.fillRect(0, 0, 128, 1);
    }
  };
}

function roofMap(kind) {
  return texture(...roofSize, paintRoof(kind));
}

const roofMaps = new Map();
export function sharedRoofMap(kind) {
  if (!roofMaps.has(kind)) roofMaps.set(kind, roofMap(kind));
  return roofMaps.get(kind);
}

// Nearby education footprints beyond the detailed tiles use the same metre-scaled facade and roof.
export function baseFabricMaterials() {
  const walls = new Map(), roofs = new Map();
  const material = map => new THREE.MeshStandardMaterial({map, vertexColors: true, roughness: .88, side: THREE.DoubleSide});
  return (family, seed, roof, wallColor) => {
    const wall = mappedColor(wallColor) ?? palettes[family][seed % palettes[family].length];
    const key = family + wall;
    if (!walls.has(key)) walls.set(key, material(texture(...facadeSize, paintFacade(family, wall))));
    if (!roofs.has(roof)) roofs.set(roof, material(sharedRoofMap(roof)));
    return [walls.get(key), roofs.get(roof)];
  };
}

export function mappedColor(value) {
  const name = value?.toLowerCase();
  if (name && (/^#[0-9a-f]{6}$/.test(name) || Object.hasOwn(THREE.Color.NAMES, name))) return name;
  return null;
}

// One texture array per surface: layer i of the facade array is the i-th distinct family + wall colour,
// layer i of the roof array the i-th roof finish, in first-use order. Every layer is painted by the same
// canvas code as before and keeps the CanvasTexture filtering (RepeatWrapping, mipmaps, sRGB,
// anisotropy 4). Facade alpha carries the glazing mask for night lighting.
class LayerArray {
  constructor([width, height]) {
    this.width = width;
    this.height = height;
    this.keys = new Map();
    this.painters = [];
    this.args = [];
    this.uniform = {value: null};
  }
  // `args` records what was painted, so a layer table built off the main thread (tile-worker.js) can be
  // replayed here in the same first-use order.
  layer(key, paint, args = null) {
    if (!this.keys.has(key)) {
      this.keys.set(key, this.painters.length);
      this.painters.push(paint);
      this.args.push(args);
    }
    return this.keys.get(key);
  }
  // Paints the layers not painted yet. The array keeps spare layers (multiples of 16), so a tile that adds
  // layers paints and uploads only those (addLayerUpdate); it is reallocated, copying the painted bytes, only
  // when it is full. `pause` (async, optional) is awaited between layers to keep frames short.
  finish() {
    return this.paintNew(null);
  }
  // Serialised: tiles finishing at the same time paint each new layer once.
  finishAsync(pause) {
    this.queue = (this.queue ?? Promise.resolve()).then(() => this.paintNew(pause));
    return this.queue;
  }
  paintNew(pause) {
    const {width, height, painters} = this;
    const painted = this.painted ?? 0, target = painters.length;
    if (!target || painted === target) return pause ? Promise.resolve(this.uniform.value) : this.uniform.value;
    const row = width * 4, size = row * height;
    const capacity = this.uniform.value?.image.depth ?? 0;
    let map = this.uniform.value;
    const grow = target > capacity;
    if (grow) {
      const data = new Uint8Array(size * Math.ceil(target / 16) * 16);
      if (this.data) data.set(this.data.subarray(0, painted * size));
      this.data = data;
    }
    const paintLayer = layer => {
      const pixels = layerPixels(width, height, painters[layer]);
      if (this.width === facadeSize[0]) {
        const [family, wall] = this.args[layer];
        const mask = layerPixels(width, height, paintFacade(family,wall,true));
        for (let i=0; i<pixels.length; i+=4) pixels[i+3] = mask[i];
      }
      // CanvasTexture uploads with flipY; texture arrays cannot, so rows are flipped here.
      for (let y = 0; y < height; y++) {
        this.data.set(pixels.subarray((height - 1 - y) * row, (height - y) * row), layer * size + y * row);
      }
    };
    const grown = () => {
      const array = filtered(new THREE.DataArrayTexture(this.data, width, height, this.data.length / size));
      array.magFilter = THREE.LinearFilter;
      array.minFilter = THREE.LinearMipmapLinearFilter;
      array.generateMipmaps = true;
      array.needsUpdate = true;
      // Set once three (or the sliced uploader) has sent pixel data, not just allocated storage.
      array.onUpdate = updated => { if (updated.source.dataReady) updated.userData.onGpu = true; };
      return array;
    };
    // `uploaded`: a grown array already on the GPU (uploaded in slices over frames, gpu-upload.js).
    const publish = (uploaded = null) => {
      if (grow) {
        this.uniform.value?.dispose();
        map = uploaded ?? grown();
        this.uniform.value = map;
      } else if (map.userData.onGpu) {
        for (let layer = painted; layer < target; layer++) map.addLayerUpdate(layer);
        map.needsUpdate = true;
      } else {
        // Not on the GPU yet: the first upload must send every layer. With layer updates pending, three
        // allocates the array and uploads only those layers, so the earlier ones stayed black (black roofs,
        // M2a review: a tile adding a roof finish before the array was first drawn).
        map.clearLayerUpdates();
        map.needsUpdate = true;
      }
      this.painted = target;
      return map;
    };
    if (!pause) {
      for (let layer = painted; layer < target; layer++) paintLayer(layer);
      return publish();
    }
    return (async () => {
      let slice = performance.now();
      for (let layer = painted; layer < target; layer++) {
        paintLayer(layer);
        if (performance.now() - slice > 8) {
          await pause();
          slice = performance.now();
        }
      }
      // A grown array (18.9 MB for 96 façade layers) would upload in one frame when first drawn.
      const renderer = grow ? uploadRenderer() : null;
      if (!renderer) return publish();
      const array = grown();
      const step = textureUploader(renderer, array);
      while (!step()) await nextFrame();
      return publish(array);
    })();
  }
}

// Replaces the 2D map lookup with a lookup in a texture array at the vertex's `fabricLayer`. The code is
// shared by walls and roofs. The wall program also adds window emission.
function sampleLayers(material, layers, windows) {
  material.onBeforeCompile = shader => {
    shader.uniforms.fabricMap = layers.uniform;
    shader.vertexShader = shader.vertexShader
      .replace('#include <uv_pars_vertex>', `#include <uv_pars_vertex>
attribute float fabricLayer;
varying vec2 vFabricUv;
flat varying float vFabricLayer;`)
      .replace('#include <uv_vertex>', `#include <uv_vertex>
vFabricUv = uv;
vFabricLayer = fabricLayer;`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <map_pars_fragment>', `#include <map_pars_fragment>
uniform sampler2DArray fabricMap;
varying vec2 vFabricUv;
flat varying float vFabricLayer;`)
      .replace('#include <map_fragment>', `vec4 sampledDiffuseColor = texture( fabricMap, vec3( vFabricUv, vFabricLayer ) );
diffuseColor.rgb *= sampledDiffuseColor.rgb;`);
    toneAtNight(shader);
    if (windows) {
      shader.uniforms.windowProfiles = activityMap;
      shader.uniforms.windowNight = darkness;
      shader.vertexShader = shader.vertexShader.replace('attribute float fabricLayer;', `attribute float fabricLayer;
attribute vec2 windowKey;
flat varying vec2 vWindowKey;
flat varying float vOrientation;`).replace('vFabricUv = uv;', `vFabricUv = uv;
vWindowKey = windowKey;
vOrientation = dot(normal.xz,vec2(13.71,31.29));`);
      shader.fragmentShader = shader.fragmentShader.replace('uniform sampler2DArray fabricMap;', `uniform sampler2DArray fabricMap;
${workplaceLight}
uniform sampler2D windowProfiles;
uniform float windowNight;
flat varying vec2 vWindowKey;
flat varying float vOrientation;`).replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
vec4 activity = texelFetch(windowProfiles,ivec2(int(vWindowKey.x),0),0);
float chance = vFabricUv.y < 1.0 ? activity.g : activity.r;
// B and A are zero unless ?night=2 (building-light.js writeEntry): facade wash, tint, falloff, windows lit by floor.
int lookCode = int(activity.a * 255.0 + 0.5);
vec2 cell = floor(vFabricUv * vec2(3.0,1.0));
// Integer hash (PCG3D): a sin-based hash differed between this program and its HLOD fade twin on the Apple GPU,
// so lit windows reshuffled when a tile's fade began or ended (docs/MUNICIPAL.md).
uvec3 windowHash = uvec3(ivec3(int(cell.x), int(cell.y), int(mod(vWindowKey.y,997.0)) + 1024*int(round(vOrientation*64.0)))) * 1664525u + 1013904223u;
windowHash.x += windowHash.y*windowHash.z; windowHash.y += windowHash.z*windowHash.x; windowHash.z += windowHash.x*windowHash.y;
windowHash ^= windowHash >> 16u;
windowHash.x += windowHash.y*windowHash.z; windowHash.y += windowHash.z*windowHash.x; windowHash.z += windowHash.x*windowHash.y;
float seed = float(windowHash.x >> 8u) / 16777216.0;
float lit = smoothstep(seed,seed+.035,chance);
bool workplace = lookCode >= 128 && vFabricUv.y >= 1.0;
if (workplace) lit = occupiedRoom(chance,seed,cell.y,vWindowKey.y);
vec3 lightTint = workplace ? mix(vec3(.58,.42,.26),vec3(.36,.44,.55),seed)*(.62+.38*fract(seed*17.)) : vec3(1.,.62,.30);
totalEmissiveRadiance += lightTint*lit*windowNight*sampledDiffuseColor.a;
if (activity.b > 0.0) {
  int tint = lookCode & 3, falloff = (lookCode >> 2) & 3;
  vec3 washColor = tint == 1 ? vec3(.62,.76,1.0) : tint == 2 ? vec3(.95,.92,.86) : vec3(1.0,.76,.5);
  float rise = falloff == 1 ? mix(1.0,.32,smoothstep(0.0,7.0,vFabricUv.y)) : 1.0;
  if (falloff >= 2) {
    // Crown (2): the top storeys, at least two, fading in from below. Signage (3): a band in the top storey.
    float top = texelFetch(windowProfiles,ivec2(int(vWindowKey.x),1),0).r*255.0;
    float depth = falloff == 2 ? max(2.0, top*.12) : .55;
    float y = vFabricUv.y - (top - depth);
    rise = falloff == 2 ? smoothstep(-.6,.4,y) : smoothstep(0.0,.08,y)*(1.0 - smoothstep(depth - .12,depth - .02,y))*1.6;
  }
  // A sign glows by itself (a dark glass tower would hide it); a wash and a crown brighten the wall's own finish,
  // so its pattern stays visible (follow-up 3: a crown of flat grey read as a white panel).
  vec3 washBase = falloff == 3 ? vec3(.5) : diffuseColor.rgb;
  totalEmissiveRadiance += washBase*washColor*activity.b*rise*windowNight*.8;
}`);
    }
  };
  material.customProgramCacheKey = () => windows ? 'fabric-windows-5' : 'fabric-layers-1';
  return material;
}

// One wall and one roof material for every ordinary building; `layers` gives a footprint's layer in each.
export function fabricLayers() {
  const facades = new LayerArray(facadeSize), roofs = new LayerArray(roofSize);
  const make = layers => sampleLayers(new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.88, side: THREE.DoubleSide,
  }), layers, layers === facades);
  // Created on first use, as the per-colour materials were: three sorts opaque draws by material id
  // before depth, so this keeps fabric after the street surfaces built earlier. The roof material gets
  // the lower id: coplanar party walls and eave trims then tie-break closest to the per-colour order
  // (pilot overview 0.013% of pixels differ, against 0.08% with walls first and 0.3% when eager).
  let shared = null;
  const materials = () => shared ??= (roof => ({roof, wall: make(facades)}))(make(roofs));
  return {
    get wall() {
      return materials().wall;
    },
    get roof() {
      return materials().roof;
    },
    layers(family, seed, roof, wallColor) {
      const wall = mappedColor(wallColor) ?? palettes[family][seed % palettes[family].length];
      return [this.facadeLayer(family, wall), this.roofLayer(roof)];
    },
    facadeLayer(family, wall) {
      return facades.layer(family + wall, paintFacade(family, wall), [family, wall]);
    },
    roofLayer(roof) {
      return roofs.layer(roof, paintRoof(roof), roof);
    },
    // Layer i of each array, as [family, wall] and roof finish; see tile-build.js remapLayers.
    table() {
      return {facades: [...facades.args], roofs: [...roofs.args]};
    },
    finish() {
      return {facades: facades.finish(), roofs: roofs.finish()};
    },
    async finishAsync(pause) {
      return {facades: await facades.finishAsync(pause), roofs: await roofs.finishAsync(pause)};
    },
    // State of both arrays for diagnostics (check-roofs.mjs): layers known, painted, capacity and texture.
    state() {
      const of = array => ({layers: array.painters.length, painted: array.painted ?? 0, texture: array.uniform.value});
      return {facades: of(facades), roofs: of(roofs)};
    },
  };
}
