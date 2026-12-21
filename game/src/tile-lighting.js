// Street lighting over streamed tiles (scene format v3). The lamp model, light pools and receiver shader are
// those of street-lighting.js; this module only distributes them over tiles.
//
// - Poles and heads: each tile instances its own lamps (render `street_lighting`), at deck heights from the
//   loaded decks. Picking returns the lamp record; the inspector merges its properties file.
// - Light pools: every tile has light fields (one for the ground, one per deck it carries) that are windows
//   of one scene-wide texel lattice, covering the tile's content bounds (roads are not clipped at tile edges).
//   A field receives the tile's own lamps, its `street_lighting_context` lamps (other tiles' lamps whose light
//   reaches it) and the own lamps of every loaded tile within reach, each lamp once. With the lattice of a
//   single-district bundle (origin at its bbox centre) the texels equal the version 1 scene field.
// - Receivers: the tile's ground, path/road/plaza surfaces, street space and deck surfaces, as in version 1.

import * as THREE from 'three';
import {fieldLattice, lampDecks, lampMaterials, lampMeshes, lampParts, lampShapes, lightField} from './street-lighting.js';
import {releaseAfterUpload, textureUploader} from './gpu-upload.js';
import {lampCuller} from './lamp-culling.js';
import {HIDE_ALL_PARTS_M, lampAt, lampPosition} from './lamp-transfer.js';

const REACH_M = 60;         // farther than any light pool radius (2.45 × the highest optical height)
const SPILL_M = 1000;       // a field covers at most this much beyond its tile square
// A field before its first paint (by day, or queued): black, one texel, shared.
const BLANK = new THREE.DataTexture(new Uint8Array(4), 1, 1);
BLANK.needsUpdate = true;

export function sceneLattice(frame, manifest) {
  const {width, depth} = frame;
  // Single districts keep the version 1 density (texels identical to the whole-scene field); the city keeps
  // the version 1 maximum density instead of spreading 2048 texels over 30 km.
  const scene = manifest.wrapped || manifest.origin_kind === 'scene';
  return fieldLattice(width, depth, scene ? Math.min(1.25, 2048 / Math.max(width, depth)) : 1.25);
}

// Lattice window [i0, j0, i1, j1] covering a world rectangle [x0, z0, x1, z1] plus two texels.
export function latticeWindow(lattice, [x0, z0, x1, z1]) {
  const {width, depth, nx, nz} = lattice;
  return [
    Math.floor((x0 / width + 0.5) * nx) - 2, Math.floor((z0 / depth + 0.5) * nz) - 2,
    Math.ceil((x1 / width + 0.5) * nx) + 2, Math.ceil((z1 / depth + 0.5) * nz) + 2,
  ];
}

export function createTileLighting({frame, manifest, model}) {
  const intensity = {value: 0};
  const shapes = lampShapes();
  const materials = lampMaterials(intensity);
  const colors = new Map();
  const color = rgb => {
    if (!colors.has(rgb)) colors.set(rgb, new THREE.Color(rgb));
    return colors.get(rgb);
  };
  const lattice = sceneLattice(frame, manifest);
  const tiles = new Map();
  const none = () => {};

  // Deck outlines a lamp may stand on. Profiles come from the loaded tiles; an outline with a road deck
  // axis whose tile is not loaded still claims its lamps (they light that deck, never the ground below).
  function decks() {
    const outlines = new Map();
    for (const record of tiles.values()) for (const f of record.outlines) outlines.set(f.id, f);
    const list = lampDecks([...outlines.values()], model.project, model.roadDecks, model.monumentDecks);
    const known = new Set(list.map(d => d.key));
    for (const f of outlines.values()) {
      if (known.has(f.id) || !f.properties.deck_axis) continue;
      list.push({key: f.id, height: () => NaN, ring: f.geometry.coordinates[0].map(model.project)});
    }
    return list;
  }

  // A city parent can supply thousands of lamps to dozens of fields. Project once, lazily
  // (fixed fields never ask each other), and skip distant runs without reordering the lamps.
  // Use actual positions because a lamp can lie outside its owner's tile square.
  function lampRuns(lamps) {
    const runs = [];
    for (let start = 0; start < lamps.length; start += 128) {
      const count = Math.min(128, lamps.length - start);
      const xz = new Float64Array(2 * count);
      let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < count; i++) {
        const [x, z] = model.project(lampPosition(lamps, start + i));
        xz[2 * i] = x;
        xz[2 * i + 1] = z;
        minX = Math.min(minX, x);
        minZ = Math.min(minZ, z);
        maxX = Math.max(maxX, x);
        maxZ = Math.max(maxZ, z);
      }
      runs.push({start, xz, minX, minZ, maxX, maxZ});
    }
    return runs;
  }

  // Light pools of one tile: every candidate lamp painted in scene order into cleared fields, so the result
  // (including the 255 clamp) does not depend on the order in which tiles arrived.
  function offer(state, source) {
    if (!source.lamps.length) return false;
    const [x0, z0, sx, sz] = state.extent;
    const left = x0 - REACH_M, right = x0 + sx + REACH_M;
    const top = z0 - REACH_M, bottom = z0 + sz + REACH_M;
    let changed = false;
    source.runs ??= lampRuns(source.lamps);
    for (const {start, xz, minX, minZ, maxX, maxZ} of source.runs) {
      if (maxX <= left || minX >= right || maxZ <= top || minZ >= bottom) continue;
      for (let i = 0; i < xz.length; i += 2) {
        const x = xz[i], z = xz[i + 1];
        if (!(x > left && x < right && z > top && z < bottom)) continue;
        const f = lampAt(source.lamps, start + i / 2);
        if (state.candidates.has(f.id)) continue;
        state.candidates.set(f.id, f);
        changed = true;
      }
    }
    return changed;
  }
  // Repaints are queued and done one tile per frame, into second textures that are uploaded in slices over
  // the next frames (gpu-upload.js) and then blended in by the receivers over the HLOD fade time
  // (docs/MUNICIPAL.md): a tile arriving at night no longer brightens its neighbours' pools in one
  // frame, and no frame paints and uploads several 20 MB fields at once. By day (intensity 0) the queue
  // waits; the pools are invisible and the fields stay unallocated (a shared black texel).
  const pending = new Set();
  let active = null;
  function repaint(state) {
    pending.add(state);
  }
  function paintFields(state) {
    const deckList = decks();
    const targets = new Map();
    function paint(key, ...args) {
      if (!state.fields.has(key)) return;
      if (!targets.has(key)) targets.set(key, lightField(lattice.width, lattice.depth, lattice, state.window));
      targets.get(key).paint(...args);
    }
    const lamps = [...state.candidates.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
    for (const f of lamps) {
      lampParts(f, {project: model.project, elevation: model.elevation, decks: deckList}, null, paint);
    }
    // Repaints always start from scratch. Retaining a paint closure would
    // retain its pixels even after the uploaded texture released image.data.
    const next = new Map();
    for (const key of state.fields.keys()) {
      const field = targets.get(key);
      next.set(key, {texture: field ? releaseAfterUpload(field.texture) : BLANK});
    }
    return next;
  }
  function swap(state, next) {
    for (const [key, painted] of next) {
      const field = state.fields.get(key);
      if (field.texture !== BLANK) field.texture.dispose();
      field.texture = painted.texture;
      field.current.value = painted.texture;
      field.next.value = painted.texture;
      field.blend.value = 0;
    }
  }
  const fadeMs = () => 1000 * (globalThis.__hlodFadeSeconds ?? 0.3);
  let renderer = null;
  // Per frame. True while a field uploads or blends in.
  let lastTick = 0;
  function tick(now = performance.now()) {
    const calm = now - lastTick < 34;  // uploads wait while frames are long (tiles.js frameDone)
    lastTick = now;
    if (active?.uploads.length) {
      if (calm && active.uploads[0]()) active.uploads.shift();
      if (active.uploads.length) return true;
      for (const [key, field] of active.state.fields) field.next.value = active.next.get(key).texture;
      active.start = now + 17;  // from the next frame on
      return true;
    }
    if (active) {
      const t = Math.max(0, Math.min(1, (now - active.start) / fadeMs()));
      for (const field of active.state.fields.values()) field.blend.value = t;
      if (t < 1) return true;
      swap(active.state, active.next);
      active = null;
    }
    if (!pending.size || !(intensity.value > 0)) return false;
    const state = pending.values().next().value;
    pending.delete(state);
    if (!tiles.has(state.key)) return false;
    const next = paintFields(state);
    // Without a renderer (tests, tools) three uploads at the first draw.
    const uploads = renderer ? [...next.values()].filter(field => field.texture !== BLANK).map(field => textureUploader(renderer, field.texture)) : [];
    if (!uploads.length) for (const [key, field] of state.fields) field.next.value = next.get(key).texture;
    active = {state, next, uploads, start: now + 34};
    return true;
  }
  // Fields of a tile about to be shown (tiles.js prepare): at night a queued first paint is done now, in
  // place, so the tile shows with its pools; returns the textures to upload before it is shown.
  function prepare(record) {
    const state = tiles.get(record.key);
    if (!state) return [];
    if (pending.has(state) && intensity.value > 0 && active?.state !== state) {
      pending.delete(state);
      swap(state, paintFields(state));
    }
    return [...state.fields.values()].map(field => field.texture).filter(texture => texture !== BLANK);
  }
  // Two textures and a blend per field; the receivers' shader mixes them (tileIrradianceMaterial).
  function blendField(field) {
    return Object.assign(field, {current: {value: field.texture}, next: {value: field.texture}, blend: {value: 0}});
  }

  function receivers(result) {
    const list = [];
    for (const mesh of result.group.children) if (mesh.userData.lightingReceiver) list.push([mesh, mesh.userData.lightingReceiver]);
    for (const mesh of result.streetSpace?.children ?? []) if (!mesh.isInstancedMesh && mesh.name !== 'wire') list.push([mesh, 'ground']);
    for (const deck of result.lightingDecks ?? []) deck.group.traverse(mesh => { if (!mesh.isInstancedMesh) list.push([mesh, deck.id]); });
    return list;
  }

  function add(record) {
    const {render, result} = record;
    if (!render || !result) return;
    const lamps = render.street_lighting ?? [];
    const context = render.street_lighting_context ?? [];
    const outlines = [...(render.geography ?? []), ...(render.context ?? [])]
      .filter(f => f.properties.structure === 'deck-outline' && f.geometry.type === 'Polygon');
    // Field window: content bounds and tile square, at most SPILL_M beyond the square.
    const [sx0, sz0, sx1, sz1] = record.square;
    const b = result.bounds && !result.bounds.isEmpty() ? result.bounds : null;
    const rect = [
      Math.max(sx0 - SPILL_M, Math.min(sx0, b?.min.x ?? sx0)), Math.max(sz0 - SPILL_M, Math.min(sz0, b?.min.z ?? sz0)),
      Math.min(sx1 + SPILL_M, Math.max(sx1, b?.max.x ?? sx1)), Math.min(sz1 + SPILL_M, Math.max(sz1, b?.max.z ?? sz1)),
    ];
    const window = latticeWindow(lattice, rect);
    const [i0, j0, i1, j1] = window;
    const extent = [(i0 / lattice.nx - 0.5) * lattice.width, (j0 / lattice.nz - 0.5) * lattice.depth,
      ((i1 - i0) / lattice.nx) * lattice.width, ((j1 - j0) / lattice.nz) * lattice.depth];
    const state = {key: record.key, window, lamps, outlines, fields: new Map(), candidates: new Map(), meshes: [], clones: [], extent};
    tiles.set(record.key, state);
    // An HLOD parent (docs/MUNICIPAL.md) brings one coarse field painted in the worker from all its
    // lamps (hlod-light.js); every receiver samples it, and it is never repainted here.
    const coarse = result.lightField;
    if (coarse) {
      const texture = new THREE.DataTexture(coarse.pixels, coarse.width, coarse.height);
      texture.minFilter = texture.magFilter = THREE.LinearFilter;
      texture.needsUpdate = true;
      // Never repainted: the pixels (16 MB for a city parent) leave the JS heap once uploaded.
      releaseAfterUpload(texture);
      result.lightField = {...coarse, pixels: null};
      state.fields.set('ground', blendField({texture, rect: coarse.rect}));
      state.fixed = true;
    }
    const list = coarse ? receivers(result).map(([mesh]) => [mesh, 'ground']) : receivers(result);
    for (const [, key] of list) {
      if (!state.fields.has(key)) state.fields.set(key, blendField({texture: BLANK, rect: extent}));
    }
    // Poles and heads of the tile's own lamps (one batch per form, also for an HLOD parent's merged lamps).
    const batches = new Map();
    const dropBelow = result.dropBelow ?? 0;
    const visibleLamps = dropBelow >= HIDE_ALL_PARTS_M ? [] : lamps;
    const deckList = visibleLamps.length ? decks() : [];
    for (const f of visibleLamps) {
      lampParts(f, {project: model.project, elevation: model.elevation, decks: deckList}, (form, tint, isLit, matrix) => {
        // HLOD parents (docs/MUNICIPAL.md) leave out parts narrower than their drop size; pools stay.
        if (dropBelow) {
          const e = matrix.elements;
          if (Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[8], e[9], e[10])) < dropBelow) return;
        }
        const id = form + (isLit ? '/lit' : '');
        if (!batches.has(id)) batches.set(id, {form, isLit, items: []});
        batches.get(id).items.push([matrix, tint, f]);
      }, none);
    }
    state.meshes = lampMeshes(batches.values(), shapes, materials, color);
    state.cull = lampCuller(state.meshes);
    // Lamps (world coordinates) live in the tile group, offset back, so they show and fade with their tile.
    for (const mesh of state.meshes) {
      mesh.position.copy(result.group.position).negate();
      mesh.updateMatrix();
      mesh.matrixAutoUpdate = false;
      result.group.add(mesh);
    }
    // Light pools: this tile's own and context lamps and the loaded neighbours' lamps; then this tile's
    // lamps into the neighbours' fields.
    if (!state.fixed) {
      offer(state, state);
      offer(state, {lamps: context});
    }
    for (const other of tiles.values()) {
      if (other === state) continue;
      if (!state.fixed) offer(state, other);
      if (!other.fixed && offer(other, state)) repaint(other);
    }
    if (!state.fixed) repaint(state);
    // Receivers sample the tile's fields.
    const clones = new Map();
    const lit = (material, key) => {
      const field = state.fields.get(key);
      if (!field || !material?.isMeshStandardMaterial) return material;
      const id = key + '\u0000' + material.uuid;
      if (!clones.has(id)) clones.set(id, tileIrradianceMaterial(material, field, intensity));
      return clones.get(id);
    };
    for (const [mesh, key] of list) {
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map(m => lit(m, key)) : lit(mesh.material, key);
    }
    state.clones = [...clones.values()];
  }

  function remove(record) {
    const state = tiles.get(record.key);
    if (!state) return;
    tiles.delete(record.key);
    for (const mesh of state.meshes) {
      mesh.removeFromParent();
      mesh.dispose();
    }
    for (const material of state.clones) material.dispose();
    for (const field of state.fields.values()) if (field.texture !== BLANK) field.texture.dispose();
    pending.delete(state);
    if (active?.state === state) {
      for (const next of active.next.values()) if (next.texture !== BLANK) next.texture.dispose();
      active = null;
    }
  }

  return {
    add, remove,
    cull(camera) { for (const state of tiles.values()) state.cull?.(camera); },
    get meshes() { return [...tiles.values()].flatMap(state => state.meshes); },
    setIntensity(value) { intensity.value = value; },
    tick,
    prepare,
    // The viewer's renderer: repainted fields upload in slices before they blend in.
    setRenderer(value) { renderer = value; },
    lattice,
  };
}

// street-lighting.js irradianceMaterial with two field textures mixed by `blend` (tile repaints blend in).
function tileIrradianceMaterial(original, field, intensity) {
  const mat = original.clone(),
    originalKey = original.customProgramCacheKey();
  const rect = {value: new THREE.Vector4(...field.rect)};
  mat.onBeforeCompile = (shader, renderer) => {
    original.onBeforeCompile(shader, renderer);
    shader.uniforms.streetPower = intensity;
    shader.uniforms.streetIrradiance = field.current;
    shader.uniforms.streetIrradianceNext = field.next;
    shader.uniforms.streetBlend = field.blend;
    shader.uniforms.streetRect = rect;
    shader.vertexShader =
      'varying vec2 streetXZ;\n' +
      shader.vertexShader.replace(
        '#include <project_vertex>',
        '#include <project_vertex>\n streetXZ=(modelMatrix*vec4(transformed,1.0)).xz;',
      );
    // Both conditions are uniform across the draw. Daylight needs no light field and a settled tile needs only one.
    shader.fragmentShader =
      'varying vec2 streetXZ; uniform vec4 streetRect; uniform sampler2D streetIrradiance; uniform sampler2D streetIrradianceNext; uniform float streetBlend; uniform float streetPower;\n' +
      shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        `if (streetPower != 0.0) {
          vec2 streetUv = (streetXZ - streetRect.xy) / streetRect.zw;
          vec3 streetLight = texture2D(streetIrradiance, streetUv).rgb;
          if (streetBlend != 0.0) {
            streetLight = mix(streetLight, texture2D(streetIrradianceNext, streetUv).rgb, streetBlend);
          }
          outgoingLight += diffuseColor.rgb * streetLight * streetPower * 1.15;
        }
        #include <opaque_fragment>`,
      );
  };
  mat.customProgramCacheKey = () => originalKey + '-street-irradiance-blend-v2';
  return mat;
}
