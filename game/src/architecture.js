import * as THREE from 'three';
import {fasciaLetters} from './station-lettering.js';
import {activityIndex, activityMap, darkness, footprintSeed, nightLook, toneAtNight, windowSpec, workplaceLight} from './building-light.js';
import {surface, streetTexture} from './terrain-palette.js';
import {entryIndexAt, entryTriangles} from './feature-ranges.js';
import {LANDMARK_BASE_SHARE, LANDMARK_TIER_SIZES, tierOfSize, tieredEntryIndexAt, tieredEntryRange} from './landmark-tiers.js';
import {meshElements, orientedSecondExtent, partElementSize} from './landmark-elements.js';

// Selection tint. Must stay equal to the emissive colour the viewer used before materials were shared.
export const LANDMARK_HIGHLIGHT_EMISSIVE = 0x1a2924;

// Every landmark uses the same parameters, so they share one material instance.
let sharedLandmarkMaterial = null;
export function landmarkMaterial() {
  if (!sharedLandmarkMaterial) {
    sharedLandmarkMaterial = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.78, side: THREE.DoubleSide });
    // The ?night=2 tone and dark-finish lift; a no-op (nightTone 0) in the default look.
    sharedLandmarkMaterial.onBeforeCompile = shader => toneAtNight(shader, true);
    sharedLandmarkMaterial.customProgramCacheKey = () => 'landmark-tone-1';
  }
  return sharedLandmarkMaterial;
}

const finishes = new Map();
function finishMaterial(name) {
  if (!name) return landmarkMaterial();
  if (!finishes.has(name)) {
    const material = new THREE.MeshStandardMaterial({
      vertexColors: true, roughness: 1, side: THREE.DoubleSide,
      map: name === 'marking' ? null : streetTexture(name),
    });
    material.shadowSide = THREE.BackSide;
    // The ?night=2 tone only: a textured finish (deck asphalt, paving) stays as dark as the streets around it.
    material.onBeforeCompile = shader => toneAtNight(shader);
    material.customProgramCacheKey = () => 'landmark-finish-tone-1';
    finishes.set(name, material);
  }
  return finishes.get(name);
}

// One highlight clone per shared base material. Selection swaps the mesh to the
// clone instead of tinting the shared instance, which would tint every landmark.
const highlights = new WeakMap();
function highlightFor(material) {
  let highlight = highlights.get(material);
  if (!highlight) {
    highlight = material.clone();
    highlight.onBeforeCompile = material.onBeforeCompile;
    highlight.customProgramCacheKey = material.customProgramCacheKey.bind(material);
    highlight.emissive.setHex(LANDMARK_HIGHLIGHT_EMISSIVE);
    highlights.set(material, highlight);
  }
  return highlight;
}

export function setLandmarkHighlight(object, on) {
  if (on) {
    if (object.userData.unhighlightedMaterial) return;
    object.userData.unhighlightedMaterial = object.material;
    object.material = Array.isArray(object.material) ? object.material.map(highlightFor) : highlightFor(object.material);
  } else if (object.userData.unhighlightedMaterial) {
    object.material = object.userData.unhighlightedMaterial;
    delete object.userData.unhighlightedMaterial;
  }
}

// Each assembled landmark has one draw call and one picking target.
function geometryForPart(part) {
  let geometry;
  switch (part.kind) {
    case 'fascia-letters':
      geometry = fasciaLetters(part.text, part.height);
      break;
    case 'mesh':
      geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(part.vertices.flat(), 3));
      geometry.setIndex(part.faces.flat());
      break;
    case 'beam': {
      const start = new THREE.Vector3(...part.start);
      const end = new THREE.Vector3(...part.end);
      const direction = end.clone().sub(start);
      const length = direction.length();
      if (!length) return null;
      geometry = new THREE.CylinderGeometry(part.radius, part.radius, length, part.sides);
      geometry.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(
        new THREE.Vector3(0, 1, 0), direction.divideScalar(length)));
      const midpoint = start.lerp(end, 0.5);
      geometry.translate(midpoint.x, midpoint.y, midpoint.z);
      break;
    }
    case 'box':
      geometry = new THREE.BoxGeometry(...part.size);
      break;
    case 'cylinder':
      geometry = new THREE.CylinderGeometry(part.top, part.bottom, part.height, part.sides);
      break;
    case 'sphere':
      geometry = new THREE.SphereGeometry(0.5, part.sides, Math.max(4, Math.ceil(part.sides / 2)));
      geometry.scale(...part.size);
      break;
    default:
      throw new Error(`Unsupported architectural part: ${part.kind}`);
  }
  if (part.yaw) geometry.rotateY(part.yaw);
  if (part.center) geometry.translate(...part.center);
  return geometry;
}

// The element size in metres (landmark-elements.js) behind each triangle of one part's piece: a number when the whole part
// is one element, else a Float64Array with one size per triangle (a mesh part is judged per connected component).
function partSizes(part, piece, triangles) {
  if (part.kind === 'mesh') {
    const {triangleElement, sizes} = meshElements(part.vertices, part.faces.flat());
    const out = new Float64Array(triangles).fill(Infinity);
    for (let t = 0; t < triangles; t++) if (triangleElement[t] >= 0) out[t] = sizes[triangleElement[t]];
    return out;
  }
  const points = piece.getAttribute('position');
  return (part.kind === 'fascia-letters' ? orientedSecondExtent(points.array, points.count) : partElementSize(part)) ?? Infinity;
}

// Compute part (worker-safe): the geometry and the finish of each material group, in order (null is the
// shared landmark material). Make part: assembleLandmark, or tile-build.js with landmarkMaterials.
// `dropBelow` (metres, HLOD parents): parts whose largest dimension is below it are left out.
// `tiers` (leaf landmarks, scene setting geometry.landmark_tiers): also returns `tiers: {counts}`, the triangles of each
// detail tier (landmark-tiers.js, base first), and writes the index base-first, tier by tier. The vertices, normals and
// everything else are unchanged. A model with finishes (textured) is all base; `tiers` is null when nothing is below the base.
export function landmarkGeometry(spec, project, baseAt, uvOrigin = [0, 0], {dropBelow = 0, tiers = false} = {}) {
  const [originX, originZ] = project(spec.origin);
  const positions = [], colors = [], byFinish = new Map();
  const textured = spec.parts.some(p => p.street_finish);
  const uvs = [];
  const illumination = spec.parts.some(p => p.illumination) ? [] : null;
  const roles = {'window':1,'cool wash':2,'warm wash':3,'warm aperture':4};
  const tierSizes = tiers && !textured ? (Array.isArray(tiers) ? tiers : LANDMARK_TIER_SIZES) : null;
  const tierBy = tierSizes ? new Map() : null;
  for (const part of spec.parts) {
    const piece = geometryForPart(part);
    if (!piece) continue;
    if (dropBelow) {
      piece.computeBoundingBox();
      const size = piece.boundingBox.getSize(new THREE.Vector3());
      if (Math.max(size.x, size.y, size.z) < dropBelow) {
        piece.dispose();
        continue;
      }
    }
    const offset = positions.length / 3;
    const finish = part.street_finish;
    if (!byFinish.has(finish)) byFinish.set(finish, []);
    const indices = byFinish.get(finish);
    const color = new THREE.Color(surface[finish] ?? part.color);
    const points = piece.getAttribute('position');
    for (let i = 0; i < points.count; i++) {
      const x = points.getX(i) + originX, z = points.getZ(i) + originZ;
      positions.push(x, points.getY(i) + baseAt(x, z), z);
      colors.push(color.r, color.g, color.b);
      if (illumination) {
        const sample = part.center || [points.getX(i),points.getY(i),points.getZ(i)];
        illumination.push(roles[part.illumination] || 0,...sample);
      }
      if (textured) uvs.push((x + uvOrigin[0]) / 1.5, (z + uvOrigin[1]) / 1.5);
    }
    const index = piece.getIndex();
    for (let i = 0; i < (index?.count ?? points.count); i++) {
      indices.push(offset + (index ? index.getX(i) : i));
    }
    if (tierBy) {
      if (!tierBy.has(finish)) tierBy.set(finish, []);
      const list = tierBy.get(finish), triangles = (index?.count ?? points.count) / 3;
      const size = partSizes(part, piece, triangles);
      for (let t = 0; t < triangles; t++) list.push(typeof size === 'number' ? size : size[t]);
    }
    piece.dispose();
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
  if (illumination) geometry.setAttribute('nightSurface',new THREE.Float32BufferAttribute(illumination,4));
  if (textured) geometry.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  let offset = 0;
  const finishes = [];
  for (const [name, indices] of byFinish) {
    if (textured) geometry.addGroup(offset, indices.length, finishes.length);
    offset += indices.length;
    finishes.push(name ?? null);
  }
  const order = [...byFinish.values()].flat();
  geometry.setIndex(order);
  geometry.computeVertexNormals();
  if (!tierSizes) return {geometry, finishes: textured ? finishes : null};
  // The normals are summed in the original triangle order above, so they do not depend on the tiers; only the index changes.
  // A model keeps its own largest elements whatever their absolute size: everything at least LANDMARK_BASE_SHARE of the
  // model's largest element is base, so a small memorial made only of small pieces never loses its body far away.
  const sizeOf = [...tierBy.values()].flat();
  let largest = 0;
  for (const size of sizeOf) if (Number.isFinite(size) && size > largest) largest = size;
  const tierOf = sizeOf.map(size => (size >= largest * LANDMARK_BASE_SHARE ? 0 : tierOfSize(size, tierSizes)));
  const counts = new Array(tierSizes.length + 1).fill(0);
  for (const tier of tierOf) counts[tier]++;
  if (counts[0] === tierOf.length || tierOf.length * 3 !== order.length) return {geometry, finishes: null, tiers: null};
  const starts = [], sorted = new Array(order.length);
  let run = 0;
  for (const count of counts) { starts.push(run); run += count * 3; }
  for (let t = 0; t < tierOf.length; t++) {
    const at = starts[tierOf[t]];
    starts[tierOf[t]] += 3;
    sorted[at] = order[3 * t]; sorted[at + 1] = order[3 * t + 1]; sorted[at + 2] = order[3 * t + 2];
  }
  geometry.setIndex(sorted);
  return {geometry, finishes: null, tiers: {counts, sizes: tierSizes}};
}

// Materials for landmarkGeometry's finishes, created in group order as assembleLandmark always did.
export function landmarkMaterials(finishes) {
  return finishes ? finishes.map(finishMaterial) : landmarkMaterial();
}

export function assembleLandmark(spec, project, baseAt) {
  const {geometry, finishes} = landmarkGeometry(spec, project, baseAt);
  const mesh = new THREE.Mesh(geometry, landmarkMaterials(finishes));
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.userData.architecture = spec;
  return mesh;
}

// Only meshes with authored luminous surfaces use this program. One material variant is shared
// by every feature using the same base finish. Profile and stable seed are constant vertex attributes.
const nightMaterials = new WeakMap();
function architecturalLightMaterial(base) {
  if (nightMaterials.has(base)) return nightMaterials.get(base);
  const mat = base.clone();
  mat.onBeforeCompile = shader => {
    shader.uniforms.windowProfiles = activityMap;
    shader.uniforms.windowNight = darkness;
    shader.vertexShader = 'attribute vec4 nightSurface; attribute vec2 buildingKey; varying vec4 vNightSurface; flat varying vec2 vBuildingKey;\n'+
      shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nvNightSurface=nightSurface; vBuildingKey=buildingKey;');
    shader.fragmentShader = workplaceLight + '\nuniform sampler2D windowProfiles; uniform float windowNight; varying vec4 vNightSurface; flat varying vec2 vBuildingKey;\n'+
      shader.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
float role = vNightSurface.x;
vec3 glow = vec3(0.);
if (role > 9.5) {
  glow = vNightSurface.yzw;
} else if (role > 7.5) {
  // Curtain walls have no separate panes. The wall tangent, storey and
  // orientation are constant in model space, independent of the camera.
  vec2 grid = vNightSurface.yz;
  vec2 shares = texelFetch(windowProfiles,ivec2(int(vBuildingKey.x),0),0).rg;
  float chance = grid.y < 1. ? shares.g : shares.r;
  vec2 cell = floor(grid);
  uvec3 h = uvec3(ivec3(ivec2(cell),int(vNightSurface.w)+int(mod(vBuildingKey.y,997.)))) * 1664525u + 1013904223u;
  h.x += h.y*h.z; h.y += h.z*h.x; h.z += h.x*h.y;
  h ^= h >> 16u; h.x += h.y*h.z;
  float room = float(h.x >> 8u) / 16777216.;
  vec2 aa = clamp(fwidth(grid)*.5,vec2(.01),vec2(.25));
  vec2 size = vec2(.425,role>8.5 ? .5 : .325);
  vec2 pane = 1.-smoothstep(size-aa,size+aa,abs(fract(grid)-.5));
  if (role>8.5) pane.y=1.;
  vec3 tint = mix(vec3(.49,.32,.17),vec3(.24,.34,.47),room);
  tint *= .56 + .44 * fract(room * 17.);
  glow = tint * pane.x * pane.y * occupiedRoom(chance,room,cell.y,vBuildingKey.y);
} else if (role > .5 && role < 1.5) {
  vec4 profile = texelFetch(windowProfiles,ivec2(int(vBuildingKey.x),0),0);
  float fraction = vNightSurface.z < 3.2 ? profile.g : profile.r;
  vec3 cell = floor(vNightSurface.yzw / vec3(3.,3.2,3.));
  float seed = fract(sin(dot(cell,vec3(12.1,78.2,39.4))+mod(vBuildingKey.y,997.))*4375.3);
  if (profile.a >= .5 && vNightSurface.z >= 3.2)
    glow = vec3(.52,.43,.33)*(.62+.38*fract(seed*17.))*occupiedRoom(fraction,seed,cell.y,vBuildingKey.y);
  else glow = vec3(.98,.64,.34)*smoothstep(seed,seed+.035,fraction);
} else if (role > 4.5) {
  // ?night=2 washes (runtimeLighting): strength in y, height above the landmark's base in z, falloff + 4 x top in w
  // (0 even, 1 up, 2 crown, 3 signage; top in metres above the base).
  float code = mod(vNightSurface.w, 4.), top = floor(vNightSurface.w / 4.);
  float rise = code > .5 && code < 1.5 ? mix(1.,.3,smoothstep(0.,26.,vNightSurface.z)) : 1.;
  if (code > 1.5) {
    float y = vNightSurface.z - top;
    rise = code < 2.5 ? smoothstep(-max(7., top*.12), -max(5., top*.1), y) : smoothstep(-2.6,-2.4,y)*(1.-smoothstep(-.9,-.7,y))*1.6;
  }
  vec3 tint = role < 5.5 ? vec3(.62,.76,1.) : role < 6.5 ? vec3(1.,.76,.5) : vec3(.95,.92,.86);
  glow = (code > 2.5 ? vec3(.5) : diffuseColor.rgb) * tint * vNightSurface.y * rise * .8;
} else if (role > 1.5) {
  float wash = .48 + .22*cos(vNightSurface.z*.22);
  if (role < 2.5) glow = diffuseColor.rgb * vec3(.65,.78,1.)*wash;
  else if (role < 3.5) glow = diffuseColor.rgb * vec3(1.,.79,.55)*wash;
  else glow = vec3(.94,.49,.15);
}
totalEmissiveRadiance += windowNight*glow;`);
    toneAtNight(shader, !base.map);
  };
  mat.customProgramCacheKey = () => 'authored-building-light-6';
  nightMaterials.set(base,mat);
  return mat;
}
// Writes the feature's light profile and seed to vertices [start, end) of `keys` (buildingKey, 2 per vertex).
function writeBuildingKey(keys, feature, start, end) {
  const profile = activityIndex(windowSpec(feature.properties.buildingLight,feature.id)), seed = footprintSeed(feature.id);
  for (let i = start; i < end; i++) { keys[2*i] = profile; keys[2*i+1] = seed; }
}
// A reviewed glass finish gets a curtain grid (8) or panes along an
// existing ribbon (9). Other walls may take a wash (5-7). Never relight
// authored luminous parts, roofs or trim as office windows.
const WASH_ROLES = {cool:5, warm:6, neutral:7}, WASH_FALLOFFS = {even:0, up:1, crown:2, signage:3};
function runtimeLighting(geometry, feature, start, end) {
  const wash = feature && nightLook.profiles ? nightLook.facades.get(feature.id) ?? feature.properties?.buildingLight?.facadeWash : null;
  const workplace = feature && nightLook.profiles?.workplaces?.[feature.id];
  const bands = feature && nightLook.profiles?.steadyLights?.[feature.id];
  if (!wash && !workplace && !bands) return false;
  if (!geometry.hasAttribute('nightSurface'))
    geometry.setAttribute('nightSurface', new THREE.Float32BufferAttribute(new Float32Array(geometry.getAttribute('position').count * 4), 4));
  const surface = geometry.getAttribute('nightSurface'), position = geometry.getAttribute('position'), normal = geometry.getAttribute('normal');
  let base = Infinity, top = -Infinity;
  for (let i = start; i < end; i++) {
    base = Math.min(base, position.getY(i));
    top = Math.max(top, position.getY(i));
  }
  // The roof height from the data when known: a spire or mast would lift the model's highest vertex above it.
  const roof = feature.properties?.height_m > 0 ? Math.min(top - base, feature.properties.height_m) : top - base;
  const code = WASH_FALLOFFS[wash?.falloff] ?? 0, w = code + 4 * Math.round(Math.max(0, roof));
  const color = geometry.getAttribute('color');
  const glass = workplace?.storey_m > 0 && color && normal && new Map();
  if (glass) {
    for (const hex of workplace.glass ?? []) glass.set(new THREE.Color(hex).getHex(),8);
    for (const hex of workplace.bands ?? []) glass.set(new THREE.Color(hex).getHex(),9);
  }
  // A fixed light on a reviewed landmark finish, independent of office hours.
  const steady = bands && color && new Map(Object.entries(bands).map(([hex,rule]) =>
    [new THREE.Color(hex).getHex(), {min:rule.min_m, max:rule.max_m, glow:new THREE.Color(rule.tint)}]));
  const sample = (glass || steady) && new THREE.Color();
  for (let i = start; i < end; i++) {
    if (surface.getX(i) > 0 || (normal && normal.getY(i) > 0.6)) continue;
    const finish = sample && sample.fromBufferAttribute(color,i).getHex();
    const light = steady?.get(finish);
    if (light && position.getY(i)-base >= light.min && position.getY(i)-base <= light.max) {
      surface.setXYZW(i,10,light.glow.r,light.glow.g,light.glow.b);
      continue;
    }
    const role = glass && Math.abs(normal.getY(i)) < .4 && glass.get(finish);
    if (role) {
      const nx = normal.getX(i), nz = normal.getZ(i);
      const along = position.getX(i)*nz - position.getZ(i)*nx;
      const level = (position.getY(i)-base)/workplace.storey_m;
      surface.setXYZW(i,role,along/3,level,Math.round(Math.atan2(nz,nx)*64)+256);
    } else if (wash) surface.setXYZW(i, WASH_ROLES[wash.tint] ?? 6, Math.min(1, wash.strength ?? .7), position.getY(i) - base, w);
  }
  surface.needsUpdate = true;
  return true;
}
export function installArchitecturalLight(mesh, feature) {
  if (feature && nightLook.profiles) runtimeLighting(mesh.geometry, feature, 0, mesh.geometry.getAttribute('position').count);
  if (!mesh.geometry.hasAttribute('nightSurface') || !feature) return;
  const keys = new Float32Array(mesh.geometry.getAttribute('position').count*2);
  writeBuildingKey(keys, feature, 0, keys.length / 2);
  mesh.geometry.setAttribute('buildingKey',new THREE.BufferAttribute(keys,2));
  const variant = architecturalLightMaterial;
  mesh.material = Array.isArray(mesh.material) ? mesh.material.map(variant) : variant(mesh.material);
}

// Landmark batches (docs/MUNICIPAL.md, section 10): every landmark, memorial, overlay shell and facade
// of a tile that shares a material, vertex layout, shadow flags, viewer list and toggle flags is one draw.
// Each landmark keeps its own vertex and triangle range, in emission order, so a batch draws the same
// triangles in the same order as the single meshes did, only without the per-object state changes.
//
// Compute part (worker-safe). add(geometry, material, options): `geometry` as landmarkGeometry or a shell
// returns it (indexed or not, normals computed); `material` a material key or, with groups, one key per
// group; options.entry the landmark's entry object (shared by its pieces), the remaining options are the
// batch key. finish() returns one record per batch: geometry (indexed, bounding sphere computed), the key
// fields, entries[] and ends[] (cumulative triangles per entry, feature-ranges.js) and vertexEnds[].
//
// Detail tiers (landmark-tiers.js): add(..., {tiers: {counts, sizes}}) with the `tiers` of landmarkGeometry({tiers: true}) says
// the geometry's index is written base-first by tier. A batch with such a piece writes its index in global tier order: the
// base triangles of every piece (entry order), then tier 1 of every piece, and so on; pieces without tiers are all base. The
// vertex layout, vertexEnds and entries are the same as without tiers, `ends` stays the cumulative triangle COUNT per entry
// (no longer a range), and the record has tierSizes, tierEnds (cumulative triangles per tier) and tierEntryEnds (cumulative
// triangles per tier and entry, landmark-tiers.js), from which picking and the selection highlight find an entry's triangles.
export function createLandmarkBatches() {
  const batches = new Map();
  function add(geometry, material, {entry, castShadow = false, receiveShadow = false, list = '', assumed, lightingReceiver, bankSamples, tiers = null} = {}) {
    const index = geometry.index?.array ?? null;
    const count = index ? index.length : geometry.getAttribute('position').count;
    const pieces = Array.isArray(material) && geometry.groups.length
      ? geometry.groups.map(({start, count: length, materialIndex}) => [material[materialIndex], start, Math.min(start + length, count)])
      : [[Array.isArray(material) ? material[0] : material, 0, count]];
    const names = Object.keys(geometry.attributes).sort();
    for (const [key, start, end] of pieces) {
      if (end <= start) continue;
      const id = [list, key, names.join(','), castShadow, receiveShadow, assumed, lightingReceiver ?? '', Boolean(bankSamples)].join('|');
      if (!batches.has(id)) {
        batches.set(id, {material: key, names, castShadow, receiveShadow, list, assumed, lightingReceiver, bankSamples: Boolean(bankSamples),
          pieces: [], vertices: 0, triangles: 0, entries: [], ends: [], vertexEnds: [], tierSizes: null});
      }
      const batch = batches.get(id);
      // The vertices this piece uses, in their original order, and its index rewritten to them.
      let used, local;
      if (!index) {
        used = null;
        local = null;
      } else if (start === 0 && end === count) {
        used = null;
        local = index;
      } else {
        const remap = new Int32Array(geometry.getAttribute('position').count).fill(-1);
        for (let i = start; i < end; i++) remap[index[i]] = 0;
        let next = 0;
        used = [];
        for (let v = 0; v < remap.length; v++) if (remap[v] === 0) { remap[v] = next++; used.push(v); }
        local = new Uint32Array(end - start);
        for (let i = start; i < end; i++) local[i - start] = remap[index[i]];
      }
      const vertexCount = used ? used.length : index ? geometry.getAttribute('position').count : end - start;
      const attributes = names.map(name => {
        const attribute = geometry.getAttribute(name), size = attribute.itemSize, array = attribute.array;
        if (!used) return index ? array : array.subarray(start * size, end * size);
        const out = new array.constructor(used.length * size);
        used.forEach((v, k) => { for (let c = 0; c < size; c++) out[k * size + c] = array[v * size + c]; });
        return out;
      });
      // Cumulative triangles at the end of each tier of this piece (only for a whole, indexed geometry written by tier).
      let tierEnds = null;
      if (tiers && local && pieces.length === 1 && tiers.counts.reduce((sum, n) => sum + n, 0) * 3 === end - start) {
        let run = 0;
        tierEnds = tiers.counts.map(n => run += n);
        if (batch.tierSizes && batch.tierSizes.length !== tiers.sizes.length) throw new Error('Landmark batch with different detail tiers');
        batch.tierSizes ??= Array.from(tiers.sizes);
      }
      if (batch.entries.at(-1) !== entry) {
        batch.entries.push(entry);
        batch.ends.push(0);
        batch.vertexEnds.push(0);
      }
      batch.pieces.push({attributes, index: local, offset: batch.vertices, vertexCount, tierEnds, entry: batch.entries.length - 1});
      batch.vertices += vertexCount;
      batch.triangles += (end - start) / 3;
      batch.ends[batch.ends.length - 1] = batch.triangles;
      batch.vertexEnds[batch.vertexEnds.length - 1] = batch.vertices;
    }
  }
  function finish() {
    const records = [];
    for (const batch of batches.values()) {
      const geometry = new THREE.BufferGeometry();
      batch.names.forEach((name, k) => {
        const first = batch.pieces[0].attributes[k];
        const size = first.length / batch.pieces[0].vertexCount;
        const array = new first.constructor(batch.vertices * size);
        for (const piece of batch.pieces) array.set(piece.attributes[k], piece.offset * size);
        geometry.setAttribute(name, new THREE.BufferAttribute(array, size));
      });
      const index = new (batch.vertices > 65535 ? Uint32Array : Uint16Array)(batch.triangles * 3);
      let at = 0;
      const tiered = batch.tierSizes ? {tierSizes: batch.tierSizes, tierEnds: null, tierEntryEnds: null} : null;
      if (!tiered) {
        for (const piece of batch.pieces) {
          if (piece.index) for (let i = 0; i < piece.index.length; i++) index[at++] = piece.index[i] + piece.offset;
          else for (let i = 0; i < piece.vertexCount; i++) index[at++] = piece.offset + i;
        }
      } else {
        // Tier by tier, each tier piece by piece in entry order; a piece without tiers is all base.
        const tierCount = batch.tierSizes.length + 1, entryCount = batch.entries.length;
        tiered.tierEnds = new Uint32Array(tierCount);
        tiered.tierEntryEnds = new Uint32Array(tierCount * entryCount);
        for (let tier = 0; tier < tierCount; tier++) {
          const counts = new Float64Array(entryCount);
          for (const piece of batch.pieces) {
            const triangles = piece.index ? piece.index.length / 3 : piece.vertexCount / 3;
            const first = piece.tierEnds ? (tier ? piece.tierEnds[tier - 1] : 0) : tier ? triangles : 0;  // (empty beyond the base)
            const last = piece.tierEnds ? piece.tierEnds[tier] : triangles;
            for (let i = first * 3; i < last * 3; i++) index[at++] = (piece.index ? piece.index[i] : i) + piece.offset;
            counts[piece.entry] += last - first;
          }
          let run = tier ? tiered.tierEnds[tier - 1] : 0;
          for (let e = 0; e < entryCount; e++) tiered.tierEntryEnds[tier * entryCount + e] = run += counts[e];
          tiered.tierEnds[tier] = run;
        }
      }
      geometry.setIndex(new THREE.BufferAttribute(index, 1));
      geometry.computeBoundingSphere();
      const {material, castShadow, receiveShadow, list, assumed, lightingReceiver, bankSamples, entries, ends, vertexEnds} = batch;
      records.push({geometry, material, castShadow, receiveShadow, list, assumed, lightingReceiver, bankSamples, entries, ends, vertexEnds, ...tiered});
    }
    batches.clear();
    return records;
  }
  return {add, finish};
}

// Make part: the batch mesh. `entries` are {feature, architecture, modeledRoof} objects; picking resolves a
// hit with entryAt/featureAt like the building batches. Luminous landmarks get the night variant of the
// material and their own light profile per vertex range. A tiered batch (tierSizes, tierEnds, tierEntryEnds; see
// createLandmarkBatches) keeps them as userData.landmarkTiers; its `ends` are counts, so entryAt reads the tier tables.
export function landmarkBatchMesh({geometry, material, castShadow, receiveShadow, list, assumed, lightingReceiver, bankSamples, entries, ends, vertexEnds,
  tierSizes, tierEnds, tierEntryEnds}) {
  if (nightLook.profiles) entries.forEach((entry, i) => runtimeLighting(geometry, entry.feature, i ? vertexEnds[i - 1] : 0, vertexEnds[i]));
  if (geometry.hasAttribute('nightSurface') && entries.every(entry => entry.feature)) {
    const keys = new Float32Array(geometry.getAttribute('position').count * 2);
    entries.forEach((entry, i) => writeBuildingKey(keys, entry.feature, i ? vertexEnds[i - 1] : 0, vertexEnds[i]));
    geometry.setAttribute('buildingKey', new THREE.BufferAttribute(keys, 2));
    material = architecturalLightMaterial(material);
  }
  const mesh = new THREE.Mesh(geometry, material);
  mesh.castShadow = Boolean(castShadow);
  mesh.receiveShadow = Boolean(receiveShadow);
  const tiers = tierEnds ? {sizes: tierSizes, ends: tierEnds, entryEnds: tierEntryEnds, entryCount: entries.length} : null;
  const entryAt = tiers ? hit => entries[tieredEntryIndexAt(tierEnds, tierEntryEnds, entries.length, hit.faceIndex)]
    : hit => entries[entryIndexAt(ends, hit.faceIndex)];
  Object.assign(mesh.userData, {landmarkBatch: true, entries, ends, vertexEnds, entryAt, featureAt: hit => entryAt(hit)?.feature});
  if (tiers) mesh.userData.landmarkTiers = tiers;
  if (list === 'buildings') mesh.userData.assumed = assumed;
  if (list === 'detailed') mesh.userData.bankSamples = bankSamples;
  if (lightingReceiver) mesh.userData.lightingReceiver = lightingReceiver;
  return mesh;
}

// Selection highlight on landmark batches: a temporary mesh per batch holding only the matching entries'
// vertices and triangles (same values, same order) with the batch material's highlight clone. It is a child
// of the batch, drawn after the opaque pass's ordinary meshes (renderOrder 1), so at equal depth it covers
// exactly the selected landmark; nothing else is hidden or changed. Returns the meshes for
// clearLandmarkHighlight. Meshes that are not batches are switched with setLandmarkHighlight.
export function highlightLandmarks(meshes, match) {
  const made = [];
  for (const mesh of meshes) {
    const {landmarkBatch, entries, ends, vertexEnds, landmarkTiers} = mesh.userData;
    if (!landmarkBatch) {
      if (match(mesh.userData)) {
        setLandmarkHighlight(mesh, true);
        made.push(mesh);
      }
      continue;
    }
    const chosen = [];
    entries.forEach((entry, i) => { if (match(entry)) chosen.push(i); });
    if (!chosen.length) continue;
    const highlight = new THREE.Mesh(entryGeometry(mesh.geometry, chosen, ends, vertexEnds, landmarkTiers), highlightFor(mesh.material));
    highlight.receiveShadow = mesh.receiveShadow;
    highlight.renderOrder = 1;
    highlight.userData.landmarkHighlight = true;
    highlight.userData.entries = chosen.map(i => entries[i]);
    highlight.raycast = () => {};
    // Tile meshes set per-object state before drawing (hlod-fade.js dither); the highlight shares the batch's.
    highlight.onBeforeRender = mesh.onBeforeRender;
    mesh.add(highlight);
    highlight.updateMatrixWorld(true);
    made.push(highlight);
  }
  return made;
}

export function clearLandmarkHighlight(made) {
  for (const object of made) {
    if (!object.userData.landmarkHighlight) {
      setLandmarkHighlight(object, false);
      continue;
    }
    object.removeFromParent();
    object.geometry.dispose();
  }
}

// Vertices and triangles of the chosen entries of a landmark batch, copied into a compact geometry. It holds every triangle
// of the entries, whatever the batch draws: a tiered batch's `tiers` ({ends, entryEnds, entryCount}) say where each entry's
// triangles are (tier by tier, in the entry order of the batch), and the copy keeps that order.
export function entryGeometry(source, chosen, ends, vertexEnds, tiers = null) {
  const index = source.index.array;
  let vertices = 0, triangles = 0;
  for (const i of chosen) {
    vertices += vertexEnds[i] - (i ? vertexEnds[i - 1] : 0);
    triangles += ends[i] - (i ? ends[i - 1] : 0);
  }
  const geometry = new THREE.BufferGeometry();
  for (const [name, attribute] of Object.entries(source.attributes)) {
    const size = attribute.itemSize, array = new attribute.array.constructor(vertices * size);
    let at = 0;
    for (const i of chosen) {
      const first = i ? vertexEnds[i - 1] : 0;
      array.set(attribute.array.subarray(first * size, vertexEnds[i] * size), at);
      at += (vertexEnds[i] - first) * size;
    }
    geometry.setAttribute(name, new THREE.BufferAttribute(array, size, attribute.normalized));
  }
  const out = new (vertices > 65535 ? Uint32Array : Uint16Array)(triangles * 3);
  let at = 0;
  if (tiers) {
    // Tier by tier, the chosen entries in batch order inside each tier; vertex ranges are those of the entries.
    const starts = new Map();
    let offset = 0;
    for (const i of chosen) { starts.set(i, offset); offset += vertexEnds[i] - (i ? vertexEnds[i - 1] : 0); }
    const wanted = new Set(chosen);
    for (let tier = 0; tier < tiers.ends.length; tier++) {
      for (let i = 0; i < tiers.entryCount; i++) {
        if (!wanted.has(i)) continue;
        const first = i ? vertexEnds[i - 1] : 0, shift = starts.get(i) - first;
        const [t0, t1] = tieredEntryRange(tiers.ends, tiers.entryEnds, tiers.entryCount, i, tier);
        for (let k = t0 * 3; k < t1 * 3; k++) out[at++] = index[k] + shift;
      }
    }
  } else {
    let offset = 0;
    for (const i of chosen) {
      const first = i ? vertexEnds[i - 1] : 0;
      const [t0, t1] = entryTriangles(ends, i);
      for (let k = t0 * 3; k < t1 * 3; k++) out[at++] = index[k] - first + offset;
      offset += vertexEnds[i] - first;
    }
  }
  geometry.setIndex(new THREE.BufferAttribute(out, 1));
  geometry.boundingSphere = source.boundingSphere?.clone() ?? null;
  return geometry;
}
