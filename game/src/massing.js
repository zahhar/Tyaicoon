// City massing in the game (docs/MUNICIPAL.md level M, docs/MUNICIPAL.md draft 2). Off by default;
// ?massing=1 turns it on (main.js). It loads the harness's massing index and, per 2000 m chunk, draws:
//   m1         every building, near (its geometric error projects over the profile's pixel target farther out)
//   m2         blocks per street cell, far, with the `landmarks` layer drawn beside it
//   canopy     woods and tree crowns, wherever the chunk is in range
// The level is chosen per chunk by geometric_error_m · pixelScale / distance against profile.massing.pixelTarget,
// with 10 % hysteresis. A chunk whose chosen level has not arrived keeps the other level, so no hole opens.
//
// Next to the detailed tiles (D):
//   - m1 and landmark objects carry their owner leaf (format: owner leaf). The vertex shader drops an object
//     exactly when that 500 m leaf is drawn, directly or through a displayed HLOD parent, using a small texture of
//     drawn leaves rebuilt when the drawn set changes.
//   - A chunk with any drawn leaf draws m1 rather than m2 (m1 alone is always correct; m2 blocks cannot be cut
//     per building).
//   - Canopy is cut per pixel where a drawn leaf's square is (D carries its own trees).
// On a close phone flight, ready m1 chunks can replace a temporary overview build. The base layer's flat building
// backdrop is moved to an unrendered layer while massing covers every chunk in range (setBackdrop).
import * as THREE from 'three';
import {drawnLeaves} from './hlod-fade.js';
import {cityLight} from './building-light.js';
import {scanMap, SCAN_GLSL, SCAN_EDGE_GLSL} from './building-scan.js';
import {distantLamps} from './massing-lamps.js';
import {warmObjects} from './warmup.js';
import {ARRIVE_COMMON, RIPPLE_GLSL, arriveVariant, backdropMaterial, createArrivalClock, ghostFrameMs, opaqueHide, overlayMaterial} from './massing-arrive.js';

export function currentMassingJob({chunk, layer, slot}, state) {
  return chunk.layers[layer] === slot && slot.state === state;
}

const LAYER_NAMES = ['m1', 'm2', 'landmarks', 'canopy'];
const HIDDEN_LAYER = 31;   // camera layers never enable it
const RELEASE_MS = 15000;  // a loaded layer neither shown nor wanted this long is released

export const MASSING_DEFAULTS = Object.freeze({pixelTarget: 16, radiusMin: 4000, radiusPerDistance: 4, workers: 1, inFlight: 4,
  mergeBlock: 4, mergeDistance: 2500, forceNearDistance: 3000,
  // Canopy tinted from the ground imagery reads the same as the bare imagery beyond about 6 km (follow-up 2 sheets),
  // so it is not drawn farther: 0.4 M triangles and about 5 MB less at 19 km.
  canopyFar: 6000, canopyShade: 0.9, m2Photo: 0.5, hazeCap: 0.6});

// The index URL: the manifest's massing entry (format: `massing: {version, file, sha256, bytes}`) or ?massingUrl=,
// either the pointer file ({file}) or the index itself.
export async function resolveMassingIndex({manifest, baseUrl, override, fetchJson = url => fetch(url).then(r => {
  if (!r.ok) throw new Error(`Massing request failed (${r.status}): ${url}`); return r.json();
})}) {
  const root = new URL(baseUrl, location.href);
  // Without a pointer in the manifest, the bundle beside the tiles: <id>-tiles/scene.json → <id>-massing/massing.json.
  const beside = /\/([^/]+)-tiles\/[^/]*$/.test(root.pathname) ? new URL(root.pathname.replace(/\/([^/]+)-tiles\/[^/]*$/, '/$1-massing/massing.json'), root).href : null;
  let url = override ? new URL(override, root).href : manifest.massing?.file ? new URL(manifest.massing.file, root).href : beside;
  if (!url) return null;
  let index = await fetchJson(url);
  if (index.kind !== 'city-massing' && index.file) { url = new URL(index.file, url).href; index = await fetchJson(url); }
  if (index.kind !== 'city-massing' || index.version !== 1) throw new Error(`Not a version 1 city massing index: ${url}`);
  return {index, url};
}

// The chunk rectangle of a massing index: [first column, first row, columns, rows].
export function coveredRectangle(entries) {
  const columns = entries.map(c => c.column), rows = entries.map(c => c.row);
  const c0 = Math.min(...columns), r0 = Math.min(...rows);
  return [c0, r0, Math.max(...columns) - c0 + 1, Math.max(...rows) - r0 + 1];
}

// Marks each chunk whose massing is shown (chunk.shown set: its level, or the other level while loading) with 255,
// every other chunk 0. Returns whether any byte changed.
export function coveredChunks(chunks, rect, data, shows = chunk => Boolean(chunk.shown)) {
  let changed = false;
  for (const chunk of chunks) {
    const i = chunk.entry.column - rect[0], j = chunk.entry.row - rect[1];
    if (i < 0 || j < 0 || i >= rect[2] || j >= rect[3]) continue;
    const value = shows(chunk) ? 255 : 0;
    if (data[j * rect[2] + i] !== value) { data[j * rect[2] + i] = value; changed = true; }
  }
  return changed;
}

// During the opening view (massing.js prime): a chunk whose chosen level is queued or loading.
export function openingRequested(chunk) {
  return Boolean(chunk.level) && ['queued', 'loading'].includes(chunk.layers?.[chunk.level]?.state);
}

// Overview landmarks arrive separately from the block geometry. Retain
// a ready near silhouette until the entire replacement can draw.
export function visibleLevel(level, entry, layers) {
  if (!level) return null;
  const near = layers.m1?.state === 'loaded';
  const far = layers.m2?.state === 'loaded';
  if (!near) return far ? 'm2' : null;
  if (level === 'm1' || !far || (entry.landmarks && layers.landmarks?.state !== 'loaded')) return 'm1';
  return 'm2';
}

// Level for one chunk: 'm1' or 'm2', from the projected geometric error, the drawn leaves and the previous choice.
export function chooseLevel(chunk, distance, pixelScale, target, previous = null, forceNear = false) {
  if (!chunk.m2 || forceNear) return chunk.m1 ? 'm1' : chunk.m2 ? 'm2' : null;
  if (!chunk.m1) return 'm2';
  const projected = chunk.m2.geometric_error_m * pixelScale / Math.max(1, distance);
  const limit = previous === 'm2' ? target * 1.1 : target / 1.1;
  return projected <= limit ? 'm2' : 'm1';
}

export {drawnLeaves} from './hlod-fade.js';

// kind: 'owner' (m1, landmarks), 'ground' (m2, far blocks) or 'canopy'. photo: how far the colour moves to the ground
// imagery under the fragment (MASS_PHOTO), and shade: a factor on that imagery colour.
function massingMaterial(kind, uniforms, {photo = 0, shade = 1, arrive = null, intro = false, direct = false} = {}) {
  const material = new THREE.MeshLambertMaterial({vertexColors: true, flatShading: true});
  material.name = `massing ${kind}`;
  material.defines = kind === 'owner' ? {MASS_OWNER: '', ...(arrive ? {MASS_ARRIVE: ''} : {})} : {MASS_GROUND: '', ...(photo > 0 ? {MASS_PHOTO: ''} : {})};
  material.onBeforeCompile = shader => {
    Object.assign(shader.uniforms, uniforms, {massPhoto: {value: photo}, massPhotoShade: {value: shade}});
    const common = '#ifdef MASS_PHOTO\nuniform sampler2D massGround;\nuniform vec4 massGroundRect;\nuniform float massGroundReady;\nuniform float massPhoto;\nuniform float massPhotoShade;\n#endif\n'
      + 'uniform sampler2D massLeaves;\nuniform vec4 massLeafRect;\nuniform vec2 massFrame;\nuniform float massChunk;\nuniform float massLeaf;\n'
      + 'bool massDrawn(ivec2 leaf) {\n  ivec2 t = leaf - ivec2(massLeafRect.xy);\n'
      + '  return t.x >= 0 && t.y >= 0 && t.x < int(massLeafRect.z) && t.y < int(massLeafRect.w) && texelFetch(massLeaves, t, 0).r > 0.5;\n}\n'
      + 'varying float massProfile;\n'
      + (direct ? SCAN_GLSL + SCAN_EDGE_GLSL + ARRIVE_COMMON + 'varying vec2 scanCut; uniform float scanGain;\n' : '')
      + (arrive ? ARRIVE_COMMON + 'uniform float massGhostWait;\n' + (arrive === 'h' ? 'uniform vec2 massIntroOrigin;\n' + RIPPLE_GLSL : '') : '')
      + (intro ? 'uniform vec2 massIntroOrigin;\nuniform float massIntroRadius;\nuniform vec3 massBandColour;\n' : '');
    shader.vertexShader = common + '#ifdef MASS_GROUND\nvarying vec2 vMassCity;\n#endif\n' + shader.vertexShader
      .replace('#include <color_vertex>', `#include <color_vertex>
        // sRGB bytes (the authored values) to linear; alpha carries the owner code, not opacity.
        vColor.rgb = mix(vColor.rgb / 12.92, pow((vColor.rgb + 0.055) / 1.055, vec3(2.4)), step(0.04045, vColor.rgb));
        vColor.a = 1.0;`)
      .replace('#include <project_vertex>', `#include <project_vertex>
        // Preserve the silhouette and its lit bands even after a far block merge.
        int massFlags = int(color.a * 255.0 + 0.5);
        massProfile = (massFlags & 64) == 0 ? 0.0 : 1.0 + float(int(color.b * 255.0 + 0.5) & 1);
        #ifdef MASS_OWNER
          int massCode = massFlags & 63;
          ${direct ? 'scanCut = vec2(1.0, -1.0);' : ''}
          if (massCode > 0) {
            ivec2 massChunkCell = ivec2(floor((modelMatrix[3].xz + massFrame) / massChunk));
            int k = massCode - 1;
            ivec2 massLeafCell = massChunkCell * 4 - 1 + ivec2(k - (k / 6) * 6, k / 6);
            #ifdef MASS_ARRIVE
              if (massDrawn(massLeafCell) || ${arrive ? opaqueHide(arrive === 'c', arrive === 'h') : 'false'}) gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
            #else
              ${direct ? `vec4 state = massArriveState(massLeafCell);
              if (state.r >= 0.0) {
                vec3 world = (modelMatrix * vec4(transformed, 1.0)).xyz;
                scanCut = vec2(scanPhase(world, state.g), state.r);
              } else` : ''}
              if (massDrawn(massLeafCell)) gl_Position = vec4(0.0, 0.0, 2.0, 1.0);
            #endif
          }
        #endif
        #ifdef MASS_GROUND
          vMassCity = (modelMatrix * vec4(transformed, 1.0)).xz + massFrame;
        #endif`);
    shader.fragmentShader = common + '#ifdef MASS_GROUND\nvarying vec2 vMassCity;\n#endif\n' + shader.fragmentShader
      .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
        ${direct ? 'if (clamp(scanCut.x, 0.01, 0.99) <= scanCut.y) discard;' : ''}
        #ifdef MASS_GROUND
          if (massDrawn(ivec2(floor(vMassCity / massLeaf)))) discard;
          ${intro ? `// The intro's wave (intro.js): far blocks and canopy only inside its radius, with a cool front.
          float massIntroD = length(vMassCity - massFrame - massIntroOrigin);
          if (massIntroD > massIntroRadius) discard;` : ''}
        #endif`)
      // Colour from the ground imagery under the fragment (the base layer's overview, which already shows forests and
      // roofs from above): canopy takes it fully, so it adds volume and not a new colour; m2 blocks move part way,
      // so a block shows the mix of roofs it covers instead of one dominant colour. The data colour stays where
      // there is no map.
      .replace('#include <color_fragment>', `#include <color_fragment>
        #ifdef MASS_PHOTO
          vec2 massUv = (vMassCity - massGroundRect.xy) / massGroundRect.zw;
          if (massProfile < 0.5 && massGroundReady > 0.5 && all(greaterThan(massUv, vec2(0.0))) && all(lessThan(massUv, vec2(1.0))))
            diffuseColor.rgb = mix(diffuseColor.rgb, texture2D(massGround, massUv).rgb * massPhotoShade, massPhoto);
        #endif`);
  };
  // The cheap stand-in has no facade mesh. Anchor the synthetic windows in metres,
  // and integrate them into a soft glow once a pixel spans a whole room.
  if (kind !== 'canopy') {
    const previous = material.onBeforeCompile;
    material.onBeforeCompile = (shader, renderer) => {
      previous(shader, renderer);
      shader.vertexShader = 'varying vec3 massPosition;\n' + shader.vertexShader.replace('#include <project_vertex>',
        '#include <project_vertex>\n massPosition = (modelMatrix * vec4(transformed, 1.0)).xyz;');
      shader.fragmentShader = 'varying vec3 massPosition;\nuniform float massNight;\n' +
        shader.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        ${direct ? `totalEmissiveRadiance += buildingScanEdge(scanCut.x - scanCut.y, massNight, scanGain);` : ''}
        vec3 mx = dFdx(massPosition), my = dFdy(massPosition);
        vec3 mNormal = cross(mx, my);
        if (massProfile > 1.5) {
          totalEmissiveRadiance += vColor.rgb * 1.6 * smoothstep(0.18, 0.80, massNight);
        } else if (massProfile < 0.5 && abs(mNormal.y) < 0.04 * length(mNormal.xz)) {
          vec2 horizontal = abs(mNormal.x) > abs(mNormal.z) ? vec2(0.,1.) : vec2(1.,0.);
          vec2 room = vec2(dot(horizontal, massPosition.xz), massPosition.y) / 3.2;
          vec2 footprint = (abs(vec2(dot(horizontal, mx.xz), mx.y)) + abs(vec2(dot(horizontal, my.xz), my.y))) / 3.2;
          float farMix = smoothstep(0.26, 1.0, max(footprint.x, footprint.y));
          vec2 aa = clamp(footprint * 0.5, vec2(0.01), vec2(0.25));
          vec2 pane = 1.0 - smoothstep(vec2(0.24) - aa, vec2(0.24) + aa, abs(fract(room) - 0.5));
          float mask = pane.x * pane.y;
          diffuseColor.rgb *= 1.0 - 0.52 * mix(mask, 0.23, farMix);
          vec3 seed = fract(floor(room.xyx) * vec3(0.1031, 0.1030, 0.0973));
          seed += dot(seed, seed.yzx + 33.33);
          float lamp = step(0.68, fract((seed.x + seed.y) * seed.z));
          totalEmissiveRadiance += vec3(0.39, 0.30, 0.20) * smoothstep(0.23, 0.85, massNight)
            * mix(mask * lamp, 0.062, farMix);
        }`);
    };
  }
  if (intro && kind !== 'owner') {
    const previous = material.onBeforeCompile;
    material.onBeforeCompile = (shader, renderer) => {
      previous(shader, renderer);
      shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
        totalEmissiveRadiance += massBandColour * 0.9 * exp(-pow((massIntroD - massIntroRadius) / 35.0, 2.0)) * step(massIntroRadius, 1e8);`);
    };
  }
  material.customProgramCacheKey = () => `massing-${kind}-${photo}-${shade}-${arrive ?? ''}-${intro ? 'intro' : ''}-${direct ? 'scan' : ''}-v4`;
  return material;
}

export async function loadMassing({manifest, baseUrl, override, frame: sceneFrame, manager, scene, renderer, profile, base, render, onEvent, options = {}}) {
  const resolved = await resolveMassingIndex({manifest, baseUrl, override});
  if (!resolved) return null;
  const {index, url: indexUrl} = resolved;
  const settings = {...MASSING_DEFAULTS, ...(profile.massing ?? {}), ...options};
  const look = settings.look === 'raw' ? 'raw' : 'soft';  // ?massingLook=raw: the data colours, for comparison
  const arrive = arriveVariant(settings.arrive);  // ?arrive=1 (the hybrid) or a|b|c: the arrival look (massing-arrive.js)
  const [cx, cz] = sceneFrame.center;
  const chunkSize = index.layers?.m1?.chunk_size_m ?? index.chunk_size_m ?? 2000;
  const leafSize = index.leaf_size_m ?? 500;
  for (const name of LAYER_NAMES) {
    const size = index.layers?.[name]?.chunk_size_m;
    if (size && size !== chunkSize) console.warn(`Massing layer ${name} uses ${size} m chunks; this renderer assumes one chunk size (${chunkSize} m).`);
  }
  const group = new THREE.Group();
  group.name = 'City massing (M)';
  scene.add(group);

  // Drawn-leaf texture over the chunks' leaves plus one leaf of margin.
  const columns = index.chunks.map(c => c.column), rows = index.chunks.map(c => c.row);
  const perChunk = Math.round(chunkSize / leafSize);
  const leafRect = [Math.min(...columns) * perChunk - 1, Math.min(...rows) * perChunk - 1, 0, 0];
  leafRect[2] = (Math.max(...columns) + 1) * perChunk + 1 - leafRect[0];
  leafRect[3] = (Math.max(...rows) + 1) * perChunk + 1 - leafRect[1];
  const leafData = new Uint8Array(leafRect[2] * leafRect[3]);
  const leafTexture = new THREE.DataTexture(leafData, leafRect[2], leafRect[3], THREE.RedFormat, THREE.UnsignedByteType);
  leafTexture.minFilter = leafTexture.magFilter = THREE.NearestFilter;
  leafTexture.generateMipmaps = false;
  leafTexture.needsUpdate = true;
  // Covered-chunk texture (one byte per chunk of the index's rectangle): 255 where the chunk's massing is shown, so
  // the base backdrop drops its pale boxes there (massing-arrive.js backdropMaterial). Its size is the index's chunk
  // rectangle, fixed for the city, not growing with what is loaded.
  const coveredRect = coveredRectangle(index.chunks);
  const coveredData = new Uint8Array(coveredRect[2] * coveredRect[3]);
  const coveredTexture = new THREE.DataTexture(coveredData, coveredRect[2], coveredRect[3], THREE.RedFormat, THREE.UnsignedByteType);
  coveredTexture.minFilter = coveredTexture.magFilter = THREE.NearestFilter;
  coveredTexture.generateMipmaps = false;
  coveredTexture.needsUpdate = true;
  const uniforms = {massNight: {value: 0}, massLeaves: {value: leafTexture}, massLeafRect: {value: new THREE.Vector4(...leafRect)},
    massCovered: {value: coveredTexture}, massCoveredRect: {value: new THREE.Vector4(...coveredRect)},
    massFrame: {value: new THREE.Vector2(cx, cz)}, massChunk: {value: chunkSize}, massLeaf: {value: leafSize},
    massGround: {value: null}, massGroundRect: {value: new THREE.Vector4(0, 0, 1, 1)}, massGroundReady: {value: 0}};
  const arriveSlow = Number(settings.arriveSlow) || 1;  // debug ?arriveSlow=: stills mid-arrival only
  const direct = arrive === 'h' && !settings.intro && settings.direct !== false;
  const scans = direct ? scanMap(leafRect) : null;
  if (scans) Object.assign(uniforms, {massArrive: {value: scans.texture}, massNow: {value: 0}, scanGain: {value: 1}});
  const arrival = arrive && !direct ? createArrivalClock(leafRect, arrive, arriveSlow) : null;
  if (arrival) Object.assign(uniforms, {massArrive: {value: arrival.texture}, massNow: {value: 0}, massArriveGain: {value: 1},
    // The intro (intro.js) drives these; at rest they change nothing.
    massGhostWait: {value: 0}, massSweep: {value: new THREE.Vector4(1, 0, 0, 0)}, massIntroOrigin: {value: new THREE.Vector2()},
    massPulse: {value: 0}, massIntroRadius: {value: 1e9}, massIntroClear: {value: 0},
    massSky: {value: new THREE.Color(0.75, 0.82, 0.9)},
    massRipple: {value: new THREE.Vector4(0, 1, 1, 1)}, massRipple2: {value: new THREE.Vector4(0.4, 0.35, 0.15, 0)},
    massRingWidth: {value: new THREE.Vector2(8, 40)}});
  const intro = Boolean(settings.intro && arrive === 'h');
  if (intro) uniforms.massBandColour = {value: new THREE.Vector3(0.6, 0.86, 1.0)};
  let introGate = null, preferred = null, introRadius = null;
  const lamps = !intro && look !== 'raw' ? distantLamps(index.lamps, indexUrl, group, uniforms, render) : null;
  const raw = look === 'raw';
  const materials = {owner: massingMaterial('owner', uniforms, {arrive: direct ? null : arrive, direct}),
    // Landmarks are drawn beside m2 only, with no overlay: they keep the plain owner rule.
    landmark: arrive ? massingMaterial('owner', uniforms) : null,
    overlay: arrival ? overlayMaterial(arrive, uniforms, arriveSlow) : null,
    ground: massingMaterial('ground', uniforms, {...(raw ? {} : {photo: settings.m2Photo}), intro}),
    canopy: massingMaterial('canopy', uniforms, {...(raw ? {} : {photo: 1, shade: settings.canopyShade}), intro})};
  const materialFor = layer => layer === 'canopy' ? materials.canopy : layer === 'm2' ? materials.ground
    : layer === 'landmarks' && materials.landmark ? materials.landmark : materials.owner;
  // The ground imagery for the canopy tint: the base terrain's map over its bounding box (city metres). The base
  // builds it when its file arrives, so it is looked up until found.
  function findGround() {
    if (uniforms.massGroundReady.value || look === 'raw') return;
    const terrain = base?.group?.getObjectByName('Base terrain');
    const map = terrain?.material?.map;
    if (!map || !terrain.geometry.boundingBox) return;
    const box = terrain.geometry.boundingBox.clone().applyMatrix4(terrain.matrixWorld);
    uniforms.massGround.value = map;
    uniforms.massGroundRect.value.set(box.min.x + cx, box.min.z + cz, box.max.x - box.min.x, box.max.z - box.min.z);
    uniforms.massGroundReady.value = 1;
  }

  const chunks = index.chunks.map(entry => ({entry, key: entry.key, layers: {}, level: null,
    centre: [(entry.column + 0.5) * chunkSize - cx, (entry.row + 0.5) * chunkSize - cz],
    box: [entry.column * chunkSize - cx, entry.row * chunkSize - cz, (entry.column + 1) * chunkSize - cx, (entry.row + 1) * chunkSize - cz]}));
  const byKey = new Map(chunks.map(c => [c.key, c]));
  if (direct) manager.setPreview?.({
    lean: profile.leanTiles,
    duration: 500 * Math.max(0.1, arriveSlow),
    covers: leaf => byKey.get(`${Math.floor(leaf.column / perChunk)},${Math.floor(leaf.row / perChunk)}`)?.shown === 'm1',
  });
  // Far merge: blocks of mergeBlock x mergeBlock chunks. Where every chunk of a block that is in range shows m2 (or
  // canopy), the block draws them as one mesh per kind ('far' = m2 + landmarks, 'canopy'), so the draw calls far
  // away are bounded by the blocks in view, not by the chunks. Positions are Int16 in 2 dm units from the block
  // centre (an 8 km block spans +-4.1 km, within +-6.5 km).
  const blockSize = settings.mergeBlock * chunkSize;
  const blocks = new Map();
  for (const chunk of chunks) {
    const bc = Math.floor(chunk.entry.column / settings.mergeBlock), br = Math.floor(chunk.entry.row / settings.mergeBlock);
    const key = `${bc},${br}`;
    let block = blocks.get(key);
    if (!block) blocks.set(key, block = {key, members: [], kinds: {},
      centre: [(bc + 0.5) * blockSize - cx, (br + 0.5) * blockSize - cz],
      box: [bc * blockSize - cx, br * blockSize - cz, (bc + 1) * blockSize - cx, (br + 1) * blockSize - cz]});
    block.members.push(chunk);
    chunk.block = block;
  }
  const MERGE_UNIT_DM = 2;
  function mergeBlock(block, kind, members) {
    const layers = kind === 'far' ? ['m2', 'landmarks'] : ['canopy'];
    const parts = [];
    for (const chunk of members) for (const layer of layers) {
      const slot = chunk.layers[layer];
      if (slot?.state === 'loaded') parts.push({chunk, geometry: slot.mesh.geometry});
    }
    let vertices = 0, indices = 0;
    for (const {geometry} of parts) { vertices += geometry.attributes.position.count; indices += geometry.index.count; }
    const positions = new Int16Array(3 * vertices), colors = new Uint8Array(4 * vertices);
    const index = new (vertices > 65535 ? Uint32Array : Uint16Array)(indices);
    let v = 0, n = 0;
    for (const {chunk, geometry} of parts) {
      const source = geometry.attributes.position.array, colour = geometry.attributes.color.array, from = geometry.index.array;
      const ox = (chunk.centre[0] - block.centre[0]) * 10, oz = (chunk.centre[1] - block.centre[1]) * 10;
      const count = geometry.attributes.position.count;
      for (let k = 0; k < count; k++) {
        positions[3 * (v + k)] = Math.round((source[3 * k] + ox) / MERGE_UNIT_DM);
        positions[3 * (v + k) + 1] = Math.round(source[3 * k + 1] / MERGE_UNIT_DM);
        positions[3 * (v + k) + 2] = Math.round((source[3 * k + 2] + oz) / MERGE_UNIT_DM);
      }
      colors.set(colour, 4 * v);
      for (let k = 0; k < from.length; k++) index[n + k] = from[k] + v;
      v += count; n += from.length;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4, true));
    geometry.setIndex(new THREE.BufferAttribute(index, 1));
    geometry.computeBoundingSphere();
    // The block is rebuilt from its members, never from itself: its arrays are dropped once on the GPU.
    for (const attribute of [geometry.attributes.position, geometry.attributes.color, geometry.index]) attribute.onUpload(function () { this.array = null; });
    const mesh = new THREE.Mesh(geometry, kind === 'far' ? materials.ground : materials.canopy);
    mesh.name = `Massing ${kind} block ${block.key}`;
    mesh.raycast = () => {};  // no arrays to test against once uploaded
    mesh.position.set(block.centre[0], 0, block.centre[1]);
    mesh.scale.setScalar(MERGE_UNIT_DM / 10);
    mesh.updateMatrix();
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    group.add(mesh);
    return {mesh, bytes: positions.byteLength + colors.byteLength + index.byteLength, vertices, triangles: indices / 3};
  }
  function dropMerged(block, kind) {
    const slot = block.kinds[kind];
    if (!slot) return;
    group.remove(slot.mesh); slot.mesh.geometry.dispose();
    delete block.kinds[kind];
  }

  // Workers and the request queue.
  const workers = Array.from({length: Math.max(1, settings.workers)}, () =>
    new Worker(new URL('./massing-worker.js', import.meta.url), {type: 'module'}));
  const pending = new Map();
  let nextId = 1, inFlight = 0, queue = [];
  // On a phone give the nearest four blocks first access to the connection.
  // Leave their neighbours queued until the base map has arrived.
  let openingBlocks = options.focusOpening && base?.downloaded ? new Set() : null;
  if (openingBlocks) base.downloaded.then(() => { if (openingBlocks) { openingBlocks = null; pump(); } });
  const timings = [];
  for (const worker of workers) worker.onmessage = ({data}) => {
    const job = pending.get(data.id);
    if (!job) return;
    pending.delete(data.id);
    inFlight--;
    // A fast flight may release the slot and request this same layer again before the reply.
    // A stale failure must not mark the replacement as failed either.
    if (!currentMassingJob(job, 'loading')) { pump(); return; }
    const {slot} = job;
    if (!data.ok) { slot.state = 'failed'; slot.error = data.error; console.warn(`Massing ${job.layer} ${job.chunk.key}: ${data.error}`); pump(); return; }
    const t0 = performance.now();
    const b = data.built;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(b.positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(b.colors, 4, true));
    geometry.setIndex(new THREE.BufferAttribute(b.index, 1));
    geometry.boundingBox = new THREE.Box3(...b.bounds.map(v => new THREE.Vector3(...v)));
    geometry.boundingSphere = geometry.boundingBox.getBoundingSphere(new THREE.Sphere());
    const mesh = new THREE.Mesh(geometry, materialFor(job.layer));
    mesh.name = `Massing ${job.layer} ${job.chunk.key}`;
    mesh.position.set(job.chunk.centre[0], 0, job.chunk.centre[1]);
    mesh.scale.setScalar(0.1);  // decimetres
    mesh.updateMatrix();
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    mesh.userData.massing = {chunk: job.chunk.key, layer: job.layer};
    group.add(mesh);
    // The arrival overlay: the same buffers, drawn blended after the opaque pass while a house arrives or waits.
    let overlay = null;
    if (materials.overlay && job.layer === 'm1') {
      overlay = new THREE.Mesh(geometry, materials.overlay);
      overlay.name = `Massing arrival ${job.chunk.key}`;
      overlay.matrix.copy(mesh.matrix);
      overlay.matrixAutoUpdate = false;
      overlay.visible = false;
      overlay.raycast = () => {};
      group.add(overlay);
    }
    Object.assign(slot, {state: 'loaded', mesh, overlay, bytes: b.bytes, vertices: b.vertices, triangles: b.triangles, lastUsed: performance.now()});
    const timing = {chunk: job.chunk.key, layer: job.layer, objects: b.objects, vertices: b.vertices, triangles: b.triangles,
      fileBytes: data.fileBytes, geometryBytes: b.bytes, ownerOutside: b.ownerOutside, overflow: b.overflow,
      ...Object.fromEntries(Object.entries(data.timing).map(([k, v]) => [k, +v.toFixed(2)])), meshMs: +(performance.now() - t0).toFixed(2)};
    timings.push(timing);
    if (timings.length > 2000) timings.shift();
    onEvent?.('massing-chunk', timing);
    dirtySelection = true;
    render();
    // Before anything draws (prime()), the selection is run here as chunks arrive, so the opening view's
    // coverage is known without a frame.
    if (primed) frame(primed.camera, primed.target);
    pump();
  };
  function request(chunk, layer) {
    const slot = chunk.layers[layer] ??= {state: 'idle'};
    if (slot.state !== 'idle') return;
    slot.state = 'queued';
    queue.push({chunk, layer, slot});
  }
  function pump() {
    queue = queue.filter(job => currentMassingJob(job, 'queued'));
    queue.sort((a, b) => a.chunk.priority - b.chunk.priority);
    while (inFlight < settings.inFlight * workers.length && queue.length) {
      if (openingBlocks && openingBlocks.size >= 4 && !openingBlocks.has(queue[0].chunk.key)) break;
      const job = queue.shift();
      openingBlocks?.add(job.chunk.key);
      const entry = job.chunk.entry[job.layer];
      const id = nextId++;
      job.slot.state = 'loading';
      pending.set(id, job);
      inFlight++;
      workers[id % workers.length].postMessage({id, url: new URL(entry.file, indexUrl).href, soften: look !== 'raw', footFlag: Boolean(arrive), origin: index.origin, chunkSize, datum: index.datum_m});
    }
  }
  function release(chunk, layer) {
    const slot = chunk.layers[layer];
    if (!slot) return;
    if (slot.mesh) { group.remove(slot.mesh); slot.mesh.geometry.dispose(); }
    if (slot.overlay) group.remove(slot.overlay);
    delete chunk.layers[layer];
  }

  // Backdrop: the base layer's flat buildings, hidden from the camera while massing covers the view. The base layer
  // builds it when its file arrives, which may be after this index, so it is looked up until found.
  let backdrop = null, backdropLayers = 0, backdropHidden = false, backdropOriginal = null;
  function setBackdrop(hidden) {
    if (!backdrop) {
      backdrop = base?.group?.getObjectByName('Base building backdrop') ?? null;
      if (!backdrop) return;
      backdropLayers = backdrop.layers.mask;
      backdropHidden = false;
      // The pale boxes are cut per covered chunk, and under ?arrive take the variant's look (massing-arrive.js).
      backdropOriginal = backdrop.material;
      backdrop.material = backdropMaterial(backdropOriginal, arrive, uniforms);
      // This layer first becomes visible in the middle of a fast camera move.
      // Prepare the cutout shader even if it is hidden at scene warm-up.
      backdrop.userData.warmWhenHidden = true;
      warmObjects(backdrop);
    }
    if (hidden === backdropHidden) return;
    backdropHidden = hidden;
    if (hidden) backdrop.layers.set(HIDDEN_LAYER); else backdrop.layers.mask = backdropLayers;
  }

  let lastCovered = false, leafSignature = '', dirtySelection = true, drawnSet = new Set(), lastSelection = null;
  const eye = new THREE.Vector3();
  let scanning = false;
  function updateLeaves() {
    drawnSet = drawnLeaves(manager.loaded());
    const signature = [...drawnSet].sort().join(';');
    if (signature === leafSignature) return false;
    leafSignature = signature;
    leafData.fill(0);
    for (const key of drawnSet) {
      const [c, r] = key.split(',').map(Number);
      const i = c - leafRect[0], j = r - leafRect[1];
      if (i >= 0 && j >= 0 && i < leafRect[2] && j < leafRect[3]) leafData[j * leafRect[2] + i] = 255;
    }
    leafTexture.needsUpdate = true;
    return true;
  }
  const chunkHasDrawnLeaf = chunk => {
    const {column, row} = chunk.entry;
    for (let j = 0; j < perChunk; j++) for (let i = 0; i < perChunk; i++) if (drawnSet.has(`${column * perChunk + i},${row * perChunk + j}`)) return true;
    return false;
  };

  // prime(): the opening view is selected from a provisional camera before the first frame, so its chunks are
  // requested first; the promise settles when every chunk in range shows. Until then (`opening`) a chunk whose
  // chosen level is requested counts as covered: the backdrop leaves bare ground there, not pale boxes.
  let primed = null, opening = true;
  const coveredWaiters = [];
  function prime(camera, target) {
    primed = {camera, target};
    frame(camera, target);
    return new Promise(resolve => { if (!opening) resolve(); else coveredWaiters.push(resolve); });
  }
  function frame(camera, target) {
    // Use the same clock as detailed windows, even at a fixed viewpoint.
    // Sky intensity alone also falls on cloudy afternoons.
    uniforms.massNight.value = cityLight.night;
    if (primed && camera !== primed.camera) primed = null;  // a real camera has taken over
    if (scans) {
      const count = scans.update(manager.loaded());
      uniforms.scanGain.value = Math.min(1, Math.sqrt(2 / Math.max(1, count)));
      // The scan's fragment discard disables early rejection on some
      // phone GPUs. Keep the opaque material outside the moving band.
      if (count || scanning || dirtySelection) {
        for (const chunk of chunks) {
          const mesh = chunk.layers.m1?.mesh;
          if (mesh) mesh.material = count && scans.intersects(chunk.entry.column, chunk.entry.row, perChunk)
            ? materials.owner : materials.landmark;
        }
      }
      scanning = count > 0;
    }
    const leavesChanged = updateLeaves();
    eye.copy(camera.position);
    const viewDistance = camera.position.distanceTo(target);
    const radius = introRadius ?? Math.max(settings.radiusMin, settings.radiusPerDistance * viewDistance);
    const height = camera.userData?.viewportHeight ?? (renderer.domElement.height || 1000);
    const pixelScale = height / (2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2));
    lamps?.frame(pixelScale);
    const lift = Math.max(0, eye.y - target.y);
    const now = performance.now();
    const signature = `${Math.round(eye.x / 50)},${Math.round(eye.y / 50)},${Math.round(eye.z / 50)},${Math.round(radius / 100)},${height}`;
    if (!backdrop) setBackdrop(lastCovered);  // the backdrop may arrive after the last selection
    findGround();
    if (arrival) arrivalFrame(now);
    if (!leavesChanged && !dirtySelection && signature === lastSelection) return;
    lastSelection = signature;
    dirtySelection = false;
    let covered = true;
    for (const chunk of chunks) {
      const [x0, z0, x1, z1] = chunk.box;
      const dx = Math.max(x0 - eye.x, 0, eye.x - x1), dz = Math.max(z0 - eye.z, 0, eye.z - z1);
      const ground = Math.hypot(dx, dz);
      const distance = Math.hypot(ground, lift);
      chunk.priority = preferred?.has(chunk.key) ? distance - 1e7 : distance;
      chunk.distance = distance;
      const inRange = ground <= radius;
      const keep = ground <= radius * 1.3;
      // Near a drawn leaf m1 is forced (owner-leaf hiding is exact); beyond forceNearDistance m2 may stand beside
      // drawn leaves, cut per pixel along their squares, so far chunks can merge.
      // Fetch individual silhouettes ahead of the detail radius. Avoid
      // showing street blocks for just a frame at the edge of a close pan.
      const forceNear = (direct && viewDistance < leafSize * 1.6 && distance < leafSize * 3)
        || (distance < settings.forceNearDistance && chunkHasDrawnLeaf(chunk));
      const level = inRange ? chooseLevel(chunk.entry, distance, pixelScale, settings.pixelTarget, chunk.level, forceNear) : null;
      chunk.level = level;
      const canopyOn = inRange && Boolean(chunk.entry.canopy) && distance <= settings.canopyFar;
      chunk.canopyOn = canopyOn;
      const landmarks = level === 'm2' && chunk.entry.landmarks;
      if (level) request(chunk, level);
      if (landmarks) request(chunk, 'landmarks');
      if (canopyOn) request(chunk, 'canopy');
      const shown = visibleLevel(level, chunk.entry, chunk.layers);
      if (level && !shown) covered = false;
      chunk.shown = shown;
      for (const layer of LAYER_NAMES) {
        const slot = chunk.layers[layer];
        if (!slot) continue;
        const visible = slot.state === 'loaded' && (layer === 'canopy' ? canopyOn : layer === 'landmarks' ? shown === 'm2' : layer === shown);
        if (slot.mesh) slot.mesh.visible = visible && !(layer === 'm1' && introGate?.awaitAll);
        if (visible) slot.gpuFreed = false;  // three.js uploads it again when drawn
        const wanted = layer === level || (layer === 'landmarks' && landmarks) || (layer === 'canopy' && canopyOn);
        if (visible || wanted) slot.lastUsed = now;
        if (!keep || (!visible && !wanted && now - (slot.lastUsed ?? now) > RELEASE_MS)) release(chunk, layer);
      }
    }
    mergeFar(now);
    // While the intro holds every m1 mesh back (introGate.awaitAll), no chunk counts as covered.
    if (coveredChunks(chunks, coveredRect, coveredData, chunk => !(chunk.shown === 'm1' && introGate?.awaitAll)
      && (Boolean(chunk.shown) || (opening && openingRequested(chunk))))) coveredTexture.needsUpdate = true;
    lastCovered = covered;
    if (covered && opening) {
      opening = false;
      primed = null;
      for (const resolve of coveredWaiters.splice(0)) resolve();
    }
    setBackdrop(covered);
    pump();
  }

  // Arrival (massing-arrive.js): the leaf clock, the light scale, night, and which m1 chunks draw their overlay.
  const clockStart = performance.now();
  const clockNow = () => (performance.now() - clockStart) / 1000;
  let arrivalScanned = false, lastArrivalFrame = 0, overlaysVisible = 0;
  function chunkOverlay(chunk, now) {
    // The ripple draws ghosts and condensing houses through the overlay wherever the ring has passed.
    if (arrive === 'h' && uniforms.massRipple2.value.w > 0.5) return true;
    const ghost = arrive === 'c' || (arrive === 'h' && uniforms.massGhostWait.value > 0), data = arrival.data, [x0, z0, w, h] = leafRect;
    // The chunk's leaves and the ring of neighbours its houses may belong to (owner codes reach one leaf out).
    for (let j = -1; j <= perChunk; j++) for (let i = -1; i <= perChunk; i++) {
      const c = chunk.entry.column * perChunk + i - x0, r = chunk.entry.row * perChunk + j - z0;
      if (c < 0 || r < 0 || c >= w || r >= h) continue;
      const o = 4 * (r * w + c);
      if (data[o + 2] > now) return true;
      if (ghost && data[o] < -1000 && data[o + 1] > -1000) return true;
    }
    return false;
  }
  function arrivalFrame(nowMs) {
    const now = (nowMs - clockStart) / 1000;
    lastArrivalFrame = nowMs;
    uniforms.massNow.value = now;
    arrival.update(manager.records.values(), now, !arrivalScanned, introGate);
    arrivalScanned = true;
    const n = arrival.inProgress(now);
    uniforms.massArriveGain.value = Math.min(1, 1 / Math.sqrt(Math.max(1, n / 2)));
    overlaysVisible = 0;
    // Under the intro's gate with every house waiting (awaitAll), each m1 house is drawn by the overlay alone: the
    // opaque m1 pass would draw the same chunk with every vertex collapsed, so it is not drawn at all.
    const allWaiting = Boolean(introGate?.awaitAll);
    for (const chunk of chunks) {
      const m1 = chunk.layers.m1;
      if (m1?.mesh && allWaiting && m1.mesh.visible) { m1.mesh.visible = false; m1.introHidden = true; }
      else if (m1?.introHidden && !allWaiting) { m1.introHidden = false; m1.mesh.visible = chunk.shown === 'm1'; }
      const overlay = chunk.layers.m1?.overlay;
      if (!overlay) continue;
      overlay.visible = chunk.shown === 'm1' && chunkOverlay(chunk, now) && !globalThis.__introProf?.has('overlay');
      if (overlay.visible) overlaysVisible++;
    }
  }
  // True while a house is arriving, and (c) every ghostFrameMs while ghosts wait, so the drift moves on demand too.
  function animating() {
    if (!arrival) return false;
    if (introGate) return true;
    const now = performance.now();
    if ((now - clockStart) / 1000 < arrival.lastEnd) return true;
    return arrive === 'c' && overlaysVisible > 0 && now - lastArrivalFrame > ghostFrameMs;
  }

  // Far blocks: one mesh per kind where every member in range is ready; the members' own meshes are hidden. At most
  // one block is merged per selection (about 1-3 ms each); the next selection continues.
  const MERGED_LAYERS = {far: ['m2', 'landmarks'], canopy: ['canopy']};
  const mergeTimings = [];
  function mergeFar(now) {
    let builds = 0, waiting = false;
    for (const block of blocks.values()) {
      const [x0, z0, x1, z1] = block.box;
      const ground = Math.hypot(Math.max(x0 - eye.x, 0, eye.x - x1), Math.max(z0 - eye.z, 0, eye.z - z1));
      for (const kind of ['far', 'canopy']) {
        const members = block.members.filter(c => kind === 'far' ? c.level : c.canopyOn);
        const ready = ground >= settings.mergeDistance && members.length > 0 && members.every(c => kind === 'far'
          ? c.shown === 'm2' && (!c.entry.landmarks || c.layers.landmarks?.state === 'loaded')
          : c.layers.canopy?.state === 'loaded');
        const signature = members.map(c => c.key).join(';');
        let slot = block.kinds[kind];
        if (ready && slot?.signature !== signature) {
          if (builds < 1) {
            dropMerged(block, kind);
            const t0 = performance.now();
            slot = block.kinds[kind] = {...mergeBlock(block, kind, members), signature, lastUsed: now};
            const timing = {block: block.key, kind, chunks: members.length, vertices: slot.vertices, triangles: slot.triangles,
              geometryBytes: slot.bytes, mergeMs: +(performance.now() - t0).toFixed(2)};
            mergeTimings.push(timing);
            if (mergeTimings.length > 500) mergeTimings.shift();
            onEvent?.('massing-merge', timing);
            builds++;
          } else waiting = true;
        }
        const use = ready && slot?.signature === signature;
        if (slot) {
          slot.mesh.visible = use;
          if (use) slot.lastUsed = now;
          else if (now - slot.lastUsed > RELEASE_MS) dropMerged(block, kind);
        }
        // Members drawn by the block keep their arrays (to rebuild it) but free their GPU buffers until shown again,
        // so a chunk's geometry is on the GPU once, in its own mesh or in its block.
        if (use) for (const c of members) for (const layer of MERGED_LAYERS[kind]) {
          const member = c.layers[layer];
          if (!member?.mesh) continue;
          member.mesh.visible = false;
          if (!member.gpuFreed) { member.mesh.geometry.dispose(); member.gpuFreed = true; }
        }
      }
    }
    if (builds || waiting) { dirtySelection = true; render(); }
  }

  // Counters for the ladder and the report (resident geometry, what the camera draws this frame).
  const frustum = new THREE.Frustum(), matrix = new THREE.Matrix4(), sphere = new THREE.Sphere();
  function stats(camera) {
    // resident.bytes: the chunks' arrays (CPU); resident.gpuBytes: geometry uploaded, chunk meshes not freed for a
    // block plus the blocks (which hold no arrays). resident.mb and gpuMb are the two in MB.
    const out = {chunks: chunks.length, resident: {bytes: 0, gpuBytes: 0, meshes: 0, vertices: 0, triangles: 0}, byLayer: {},
      drawn: {meshes: 0, triangles: 0, byLayer: {}, lampPoints: lamps?.count() ?? 0}, queued: queue.length, inFlight, backdropHidden, drawnLeaves: drawnSet.size,
      pixelTarget: settings.pixelTarget, hazeCap: settings.hazeCap, levels: {m1: 0, m2: 0}};
    if (camera) frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    for (const chunk of chunks) {
      if (chunk.level) out.levels[chunk.level]++;
      for (const [layer, slot] of Object.entries(chunk.layers)) {
        if (slot.state !== 'loaded') continue;
        const l = out.byLayer[layer] ??= {meshes: 0, bytes: 0};
        l.meshes++; l.bytes += slot.bytes;
        out.resident.bytes += slot.bytes; out.resident.meshes++; out.resident.vertices += slot.vertices; out.resident.triangles += slot.triangles;
        if (!slot.gpuFreed) out.resident.gpuBytes += slot.bytes;
        if (camera && slot.mesh.visible) {
          sphere.copy(slot.mesh.geometry.boundingSphere).applyMatrix4(slot.mesh.matrixWorld);
          if (frustum.intersectsSphere(sphere)) {
            out.drawn.meshes++; out.drawn.triangles += slot.triangles;
            const d = out.drawn.byLayer[layer] ??= {meshes: 0, triangles: 0};
            d.meshes++; d.triangles += slot.triangles;
          }
        }
      }
    }
    out.merged = {meshes: 0, bytes: 0, drawn: 0, drawnTriangles: 0};
    for (const block of blocks.values()) for (const [kind, slot] of Object.entries(block.kinds)) {
      out.merged.meshes++; out.merged.bytes += slot.bytes;
      out.resident.gpuBytes += slot.bytes;
      if (camera && slot.mesh.visible) {
        sphere.copy(slot.mesh.geometry.boundingSphere).applyMatrix4(slot.mesh.matrixWorld);
        if (frustum.intersectsSphere(sphere)) {
          out.drawn.meshes++; out.drawn.triangles += slot.triangles; out.merged.drawn++; out.merged.drawnTriangles += slot.triangles;
          const d = out.drawn.byLayer[`block-${kind}`] ??= {meshes: 0, triangles: 0};
          d.meshes++; d.triangles += slot.triangles;
        }
      }
    }
    out.resident.mb = +(out.resident.bytes / 1048576).toFixed(2);
    out.resident.gpuMb = +(out.resident.gpuBytes / 1048576).toFixed(2);
    return out;
  }

  return {
    group, index, indexUrl, frame, prime, stats, animating,
    // Both variants share geometry. Compile the scan before the first
    // arriving tile has to switch materials in the middle of a pan.
    scanMaterial: direct ? materials.owner : null,
    // The intro's handles (intro.js): its uniforms, the leaf gate ({admit: Uint8Array over leafRect, awaitAll}) or
    // null, the chunks to request first, and the leaf rectangle and frame to address leaves.
    intro: intro ? {uniforms, leafRect, leafSize, cx, cz,
      setGate(gate) { introGate = gate; dirtySelection = true; },
      prefer(keys) { preferred = keys ? new Set(keys) : null; dirtySelection = true; },
      // The massing radius while the intro holds the camera (null: the profile's own).
      setRadius(metres) { introRadius = metres; dirtySelection = true; },
      // The ripple's pace (intro.js): the distance from (x, z) to the nearest chunk in range whose chosen level has
      // not arrived yet (Infinity when all have), so the ring never runs ahead of the loaded massing.
      readyRadius(x, z) {
        let nearest = Infinity;
        for (const chunk of chunks) {
          if (!chunk.level || chunk.shown) continue;
          const [x0, z0, x1, z1] = chunk.box;
          nearest = Math.min(nearest, Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(z0 - z, 0, z - z1)));
        }
        return nearest;
      }} : null,
    // Arrival counters for the recordings (arrival-record.mjs).
    arrival: () => scans ? scans.stats() : arrival ? {variant: arrive, inProgress: arrival.inProgress(clockNow()), ghostLeaves: arrival.ghosts, overlaysVisible,
      gain: +uniforms.massArriveGain.value.toFixed(2), started: arrival.started, queuedMaxS: +arrival.queuedMax.toFixed(2)} : null,
    timings: () => timings.slice(),
    mergeTimings: () => mergeTimings.slice(),
    chunk: key => byKey.get(key),
    dispose() {
      openingBlocks = null;
      for (const chunk of chunks) for (const layer of Object.keys(chunk.layers)) release(chunk, layer);
      for (const block of blocks.values()) for (const kind of Object.keys(block.kinds)) dropMerged(block, kind);
      for (const worker of workers) worker.terminate();
      setBackdrop(false);
      if (backdrop && backdropOriginal) {
        delete backdrop.userData.warmWhenHidden;
        backdrop.material.dispose();
        backdrop.material = backdropOriginal;
      }
      if (scans) { manager.setPreview?.(null); scans.texture.dispose(); }
      arrival?.dispose(); materials.overlay?.dispose(); materials.landmark?.dispose();
      scene.remove(group);
      lamps?.dispose();
      leafTexture.dispose();
      coveredTexture.dispose();
      materials.owner.dispose(); materials.ground.dispose(); materials.canopy.dispose();
    },
  };
}
