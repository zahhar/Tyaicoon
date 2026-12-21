// Cached cascaded shadow maps for a directional sun (docs/MUNICIPAL.md, Phase 4 and 4.1).
//
// N DirectionalLights share one sun. Light 0 carries the colour and intensity and follows the true
// sun direction every frame; lights 1..N-1 have intensity 0 and exist only for their shadow maps.
// A global patch of the `lights_fragment_begin` chunk lights each fragment once, taking the shadow
// from the nearest cascade whose map covers it (with a short cross-fade into the next one), so no
// per-material setup is needed. The cascade lights must be the only shadow-casting directional
// lights in the scene.
//
// Each cascade's orthographic box is fitted to the bounding sphere of its camera depth slice (its
// size therefore never changes with camera rotation) and snapped to its own texel grid. A cascade
// wants a re-render when:
//   - its snapped origin moves (the slice sphere left the box core; `slack` adds hysteresis),
//   - its contents changed: `invalidate(index | 'all')` or `invalidateBox(box3)`,
//   - the quantised sun stepped (a cascade that renders for another reason adopts the new sun for free),
//   - it is cascade 0 and moving content is active (`setMoving(true)`) or moved this frame (`markMoved()`),
//   - it is cascade 1 and scheduled transit inside its share of the view moved (`setTransit(footprints)`).
// Scheduled transit (section 11, R4): vehicles stay on MOVING_LAYER (cascade 0, full meshes); cascade 1
// renders one box per body section instead (one draw for all buses), built here from the footprints. Its
// texel is about 0.5 m, so the box and the bus body cast the same shadow; mirrors, poles and wheel
// arches are smaller than a texel.
// Scheduling (docs/MUNICIPAL.md, R2): at most one cascade renders per frame. Wanted
// cascades queue, oldest request first, nearest cascade on ties, so after load, a long camera jump or
// `invalidate('all')` the three maps arrive on three consecutive frames instead of one. Cascade 0 with
// moving content renders every frame and takes the frame's slot; then the oldest request that has
// waited `maxLagFrames` renders as well (one per frame), so other cascades are not starved. A deferred
// cascade keeps its old map *and* its old matrices (three.js updates a light's shadow matrix only when it renders), so a late
// map is still consistent, only placed one or two frames late: the slack and blend band cover that.
// Placement is decided when the cascade renders, from the camera of that frame; a re-centring that is no
// longer needed by then is dropped. With a static camera every queue drains and shadow work stays 0.
// renderer.shadowMap.autoUpdate stays false; per-light shadow.needsUpdate is driven from here.
import * as THREE from 'three';
import {quantizeSun} from './sun.js';

// Layer for vehicles and other moving content: only cascade 0 renders it into its shadow map.
export const MOVING_LAYER = 2;
// One layer per cascade (cascade i renders CASCADE_LAYERS[i]; the view camera none of them), for
// content that culls itself per cascade: shadow-only casters registered through
// `group.userData.beforeCascade` (vegetation.js).
export const CASCADE_LAYERS = [7, 8, 9];

const DEFAULTS = {
  splits: [150, 700, 3000], // far distance of each cascade, metres from the camera
  size: 2048, // shadow map texels per side
  slack: [0.1, 0.2, 0.25], // extra box half-extent, as a share of the slice radius, before re-centring
  blend: 0.03, // cross-fade band at a cascade edge, in shadow-map UV units
  marginTexels: 2, // texels at the map edge never sampled (PCF footprint)
  normalBiasTexels: 2, // normal offset in texels (2: double-sided city meshes self-shadow at 1; old map: 1.1 m)
  biasMetres: 0.03, // depth bias along the light, metres (converted per cascade depth range)
  casterReach: 1500, // metres towards the sun that casters are collected from
  movingLayer: MOVING_LAYER,
  transitCascades: 2, // cascades 1..transitCascades-1 render the transit box stand-ins
  transitHeight: 3.15, // stand-in height when a footprint has none (Urbino / Trollino bodies)
  maxLagFrames: 2, // a queued cascade renders at the latest this many frames after it was wanted
  // Layers per cascade, e.g. [[3, 4], [3, 4], [5]]: content on layer 3 casts only into cascades 0-1 and
  // content on layer 5 only into cascade 2 (vegetation.js TREE_CASCADE_LAYERS). The last entry repeats.
  // three.js tests shadow casters against the *view* camera's layers (WebGLShadowMap renderObject), not
  // the shadow camera's, so this wraps renderer.shadowMap.render: lights are rendered in groups, each
  // with the view camera's mask for the listed layers replaced by that cascade's set. Other layers,
  // movingLayer is always managed this way: cascade 0 only (cars are a few texels of cascade 1 at most).
  layersPerCascade: null,
  sunStepDeg: 0.25,
  snap: true, // disable only to demonstrate shimmer
};

let installed = null; // {count, chunk}

export function createCascades(renderer, scene, light = {}, options = {}) {
  const opts = {...DEFAULTS, ...options};
  const count = opts.splits.length;
  const perCascade = (value, i) => Array.isArray(value) ? value[Math.min(i, value.length - 1)] : value;
  installChunk(count, opts);

  const group = new THREE.Group();
  group.name = 'sun-cascades';
  const target = new THREE.Object3D();
  group.add(target);
  const cascades = [];
  for (let i = 0; i < count; i++) {
    const l = new THREE.DirectionalLight(light.color ?? 0xffffff, i === 0 ? light.intensity ?? 1 : 0);
    l.name = `sun-cascade-${i}`;
    l.target = target;
    l.castShadow = true;
    l.shadow.autoUpdate = false;
    l.shadow.needsUpdate = false;
    l.shadow.mapSize.set(opts.size, opts.size);
    const camera = l.shadow.camera;
    if (i === 0) camera.layers.enable(opts.movingLayer);
    l.shadow.updateMatrices = shadowMatricesFromCamera;
    group.add(l);
    cascades.push({
      index: i, light: l, camera,
      slack: perCascade(opts.slack, i),
      near: 0, far: 0, radius: 0, centre: 0, half: 0, core: 0, texel: 0, depth: 0,
      sun: null, basis: null, origin: null, // origin = snapped {u, v, w} of the box centre
      dirty: true, reasons: new Set(['init']), since: null, // since: frame of the oldest pending request
      fitPending: false, transitShown: false,
    });
  }
  scene.add(group);
  // Caster layers per cascade: the configured ones plus movingLayer for cascade 0.
  const casterLayers = cascades.map(c => [...(opts.layersPerCascade ? perCascade(opts.layersPerCascade, c.index) : []),
    ...(c.index === 0 ? [opts.movingLayer] : []), ...(c.index < CASCADE_LAYERS.length ? [CASCADE_LAYERS[c.index]] : [])]);
  casterLayers.managed = [opts.movingLayer, ...CASCADE_LAYERS];
  // Callbacks (index, shadowCamera) run just before a cascade's shadow map renders, so self-culling
  // casters can fill their instances for exactly that camera (see CASCADE_LAYERS).
  group.userData.beforeCascade = new Set();
  const restoreShadowRender = typeof renderer.shadowMap?.render === 'function'
    ? layeredShadowRender(renderer, cascades, casterLayers, group.userData.beforeCascade) : null;

  const sunTrue = new THREE.Vector3(0, 1, 0);
  let sunQuantized = null;
  let sunVisible = true;
  let moving = false;
  let movedOnce = false; // markMoved(): moving content changed for this frame only
  let transit = []; // [{x, y, z, r}] scheduled transit body sections (r: light-space half extent)
  let transitMoved = false;
  // Shadow-only box stand-ins for transit in cascades 1..transitCascades-1 (their CASCADE_LAYERS only).
  const transitBoxes = {mesh: null, geometry: null, material: null};
  const boxMatrix = new THREE.Matrix4(), boxQuat = new THREE.Quaternion(), boxScale = new THREE.Vector3(), boxPos = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  function writeTransitBoxes(footprints) {
    const n = footprints.length;
    let mesh = transitBoxes.mesh;
    if (!n && !mesh) return;
    if (!mesh || mesh.instanceMatrix.count < n) {
      if (mesh) { group.remove(mesh); mesh.dispose(); }
      transitBoxes.geometry ??= new THREE.BoxGeometry(1, 1, 1).translate(0, 0.5, 0);
      transitBoxes.material ??= new THREE.MeshBasicMaterial({colorWrite: false});
      mesh = transitBoxes.mesh = new THREE.InstancedMesh(transitBoxes.geometry, transitBoxes.material, Math.max(32, 2 ** Math.ceil(Math.log2(n))));
      mesh.name = 'transit shadow stand-ins';
      mesh.castShadow = true;
      mesh.receiveShadow = false;
      mesh.frustumCulled = false;
      mesh.userData.shadowOnly = true;
      mesh.layers.disableAll();
      for (let i = 1; i < Math.min(opts.transitCascades, CASCADE_LAYERS.length); i++) mesh.layers.enable(CASCADE_LAYERS[i]);
      group.add(mesh);
    }
    footprints.forEach((f, i) => {
      // Footprint axis (dx, dz) is the body direction: yaw = atan2(-dz, dx) as in transit-footprints.js.
      boxQuat.setFromAxisAngle(up, Math.atan2(-(f.dz ?? 0), f.dx ?? 1));
      boxScale.set(f.length ?? 12, f.height ?? opts.transitHeight, f.width ?? 2.55);
      boxPos.set(f.x, f.y ?? 0, f.z);
      mesh.setMatrixAt(i, boxMatrix.compose(boxPos, boxQuat, boxScale));
    });
    mesh.count = n;
    mesh.instanceMatrix.needsUpdate = true;
  }
  let fitKey = '';
  let frame = 0;
  let lastRendered = [];
  let lastReasons = {};
  let totalRenders = 0;
  const camPos = new THREE.Vector3(), camDir = new THREE.Vector3(), point = new THREE.Vector3();

  function fit(camera) {
    // Only the view angle shapes the slices. The streaming code moves near/far every frame, so the
    // slices start at the eye and end at the configured splits whatever the clip planes are.
    const key = [camera.fov, camera.aspect, camera.zoom].join();
    if (key === fitKey) return;
    fitKey = key;
    const halfY = Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) / (camera.zoom || 1);
    const k = Math.hypot(halfY, halfY * camera.aspect);
    let start = 0;
    for (const c of cascades) {
      const end = Math.max(start + 1, opts.splits[c.index]);
      const {centre, radius} = sliceSphere(k, start, end);
      Object.assign(c, {near: start, far: end, centre, radius});
      // Core holds the slice sphere plus its slack plus one texel of snapping offset.
      const usable = 1 - 2 * (opts.marginTexels / opts.size + opts.blend);
      c.core = radius * (1 + c.slack) / (1 - 2 / (opts.size * usable));
      c.half = c.core / usable;
      c.texel = 2 * c.half / opts.size;
      c.depth = opts.casterReach + 2.5 * c.half;
      // Projection and bias are applied when the cascade next renders (applyFit), so a cascade still
      // queued keeps a consistent map, matrix and bias.
      c.fitPending = true;
      markDirty(c, 'fit');
      start = end;
    }
  }

  // Requests made between updates (invalidate, setMoving) count from the next frame.
  let updating = false;
  function markDirty(c, reason) {
    if (!c.dirty || c.since == null) c.since = updating ? frame : frame + 1;
    c.dirty = true;
    c.reasons.add(reason);
  }

  function applyFit(c) {
    if (!c.fitPending) return;
    c.fitPending = false;
    c.light.shadow.normalBias = opts.normalBiasTexels * c.texel;
    c.light.shadow.bias = -opts.biasMetres / c.depth;
    Object.assign(c.camera, {left: -c.half, right: c.half, top: c.half, bottom: -c.half, near: 0, far: c.depth});
    c.camera.updateProjectionMatrix();
    c.origin = null;
  }

  // Snapped origin for slice centre `s` under c's sun basis, or null when the current one still holds.
  function nextOrigin(c, s, force) {
    const {u, v, w} = c.basis;
    const su = s.dot(u), sv = s.dot(v), sw = s.dot(w);
    const o = c.origin;
    const inside = o && Math.max(Math.abs(su - o.u), Math.abs(sv - o.v)) + c.radius <= c.core + 1e-6
      && Math.abs(sw - o.w) <= c.half / 4;
    if (inside && !force) return null;
    const step = opts.snap ? c.texel : 0;
    const snap = (x, q) => q ? Math.round(x / q) * q : x;
    const next = {u: snap(su, step), v: snap(sv, step), w: snap(sw, c.half / 2)};
    if (o && next.u === o.u && next.v === o.v && next.w === o.w && !force) return null;
    return next;
  }

  // Places cascade c for slice centre `s` under its current sun basis.
  function place(c, s) {
    const {u, v, w} = c.basis;
    const next = nextOrigin(c, s, true);
    c.origin = next;
    const back = next.w + c.half + opts.casterReach;
    c.camera.position.set(0, 0, 0).addScaledVector(u, next.u).addScaledVector(v, next.v).addScaledVector(w, back);
    c.camera.up.copy(v);
    point.copy(c.camera.position).sub(w);
    c.camera.lookAt(point);
    c.camera.updateMatrixWorld();
  }

  // True when a moved transit body lies where fragments sample cascade c: inside c's box, outside the
  // part of cascade 0's box that cascade 0 serves alone (its edge band blends into cascade 1). A ground
  // shadow has the same light-space position as its caster, so no shadow length enters.
  function transitIn(c) {
    if (!c.origin || !transit.length) return false;
    const {u, v} = c.basis;
    const c0 = cascades[0];
    // Cascade 0's map is sampled alone inside its box minus the margin and blend band (same basis only).
    const covered = c0 !== c && c0.origin && c0.sun === c.sun;
    const inner = covered ? c0.half * (1 - 2 * (opts.marginTexels / opts.size + opts.blend)) : 0;
    for (const t of transit) {
      const a = t.x * u.x + t.y * u.y + t.z * u.z, b = t.x * v.x + t.y * v.y + t.z * v.z;
      if (Math.max(Math.abs(a - c.origin.u), Math.abs(b - c.origin.v)) > c.half + t.r) continue;
      if (covered && Math.max(Math.abs(a - c0.origin.u), Math.abs(b - c0.origin.v)) + t.r <= inner) continue;
      return true;
    }
    return false;
  }

  function adoptSun(c) {
    c.sun = sunQuantized;
    c.basis = lightBasis(sunQuantized);
    c.origin = null;
  }

  // The bounding sphere can leave a map while the whole visible slice still fits.
  // Only borrow that spare frame on a traffic tick. Test both end rectangles in
  // light space, keeping the normal blend margin and the caster depth allowance.
  const corner = new THREE.Vector3();
  function stillCovered(c, camera) {
    if (!camera.isPerspectiveCamera || camera.view?.enabled || camera.filmOffset || !c.origin) return false;
    const {u, v, w} = c.basis, o = c.origin;
    const p = camera.projectionMatrix.elements;
    if (!(p[0] > 0 && p[5] > 0) || p[8] || p[9]) return false;
    point.copy(camPos).addScaledVector(camDir, c.centre);
    if (Math.abs(point.dot(w) - o.w) > c.half / 4) return false;
    for (const z of [c.near, c.far]) {
      for (let i = 0; i < 4; i++) {
        corner.set((i & 1 ? z : -z) / p[0], (i & 2 ? z : -z) / p[5], -z).applyMatrix4(camera.matrixWorld);
        if (Math.abs(corner.dot(u) - o.u) > c.core || Math.abs(corner.dot(v) - o.v) > c.core) return false;
      }
    }
    return true;
  }

  function update(camera, trafficTick = false) {
    frame++;
    updating = true;
    camera.updateMatrixWorld();
    fit(camera);
    camPos.setFromMatrixPosition(camera.matrixWorld);
    camDir.set(0, 0, -1).transformDirection(camera.matrixWorld);
    const rendered = [];
    const reasons = {};
    if (sunVisible && sunQuantized) {
      // 1. Collect what each cascade wants this frame.
      for (const c of cascades) {
        if (!c.basis) { adoptSun(c); markDirty(c, 'sun'); }
        if (c.sun !== sunQuantized) markDirty(c, 'sun');
        // Re-centring is re-evaluated every frame: a queued one that is no longer needed is dropped.
        c.reasons.delete('move');
        point.copy(camPos).addScaledVector(camDir, c.centre);
        if (c.origin && !c.fitPending && c.sun === sunQuantized && nextOrigin(c, point, false)) markDirty(c, 'move');
        if (transitMoved && c.index > 0 && c.index < opts.transitCascades && (c.transitShown || transitIn(c))) markDirty(c, 'transit');
        if (!c.reasons.size) { c.dirty = false; c.since = null; }
      }
      transitMoved = false;
      const live = moving || movedOnce;
      movedOnce = false;
      if (live) markDirty(cascades[0], 'moving');
      // 2. Choose: cascade 0 when moving content is live, else the oldest request (nearest on ties);
      //    with cascade 0 live, also the oldest request that has waited maxLagFrames. Without moving content
      //    oldest-first alone bounds the wait to cascades - 1 frames per request.
      const queue = cascades.filter(c => c.dirty).sort((a, b) => a.since - b.since || a.index - b.index);
      const chosen = new Set();
      // A refresh chosen earlier that no view render has drawn yet still holds the frame's slot.
      const undrawn = cascades.filter(c => c.light.shadow.needsUpdate);
      if (undrawn.length) {
        renderer.shadowMap.needsUpdate = true;
      } else if (live) {
        chosen.add(cascades[0]);
        const late = queue.find(c => c !== cascades[0] && frame - c.since >= opts.maxLagFrames);
        if (late) chosen.add(late);
      } else if (queue.length) {
        const first = queue[0];
        // Never delay an invalidation, a competing cascade or a second frame.
        // Leave the move queued so the next update can re-evaluate a reversal.
        const reuse = trafficTick && queue.length === 1 && opts.maxLagFrames > 0 &&
          first.since === frame && first.reasons.size === 1 && first.reasons.has('move') &&
          stillCovered(first, camera);
        if (!reuse) chosen.add(first);
      }
      // 3. Render the chosen cascades, placed for this frame's camera.
      for (const c of cascades) {
        if (!chosen.has(c)) continue;
        applyFit(c);
        if (c.sun !== sunQuantized) { adoptSun(c); c.reasons.add('sun'); }
        point.copy(camPos).addScaledVector(camDir, c.centre);
        if (!c.origin || c.reasons.has('move')) place(c, point);
        if (c.index > 0 && c.index < opts.transitCascades) c.transitShown = transitIn(c);
        c.light.shadow.needsUpdate = true;
        rendered.push(c.index);
        reasons[c.index] = [...c.reasons];
        c.dirty = false;
        c.since = null;
        c.reasons.clear();
      }
    }
    updating = false;
    if (rendered.length) renderer.shadowMap.needsUpdate = true;
    totalRenders += rendered.length;
    lastRendered = rendered;
    lastReasons = reasons;
    return pending() > 0 || moving;
  }

  function invalidateCascades(which = 'all') {
    for (const c of cascades) if (which === 'all' || which === c.index) markDirty(c, 'tiles');
  }
  // For modules that reach the cascades through the scene graph (vegetation.js): queue a refresh instead
  // of setting light.shadow.needsUpdate, which would render every cascade in the same frame.
  group.userData.invalidate = invalidateCascades;

  function pending() {
    if (!sunVisible || !sunQuantized) return 0;
    return cascades.filter(c => c.sun !== sunQuantized || c.dirty || c.light.shadow.needsUpdate).length;
  }

  return {
    group,
    lights: cascades.map(c => c.light),
    get layer() { return opts.movingLayer; },

    // dir: world vector towards the sun (need not be normalised). Lighting follows it every call;
    // shadows step when it has moved by sunStepDeg. Below the horizon (dir.y <= sin(offDeg)) the
    // sun light is switched off and no shadow work is done.
    setSun(dir, {offElevationDeg = -0.8} = {}) {
      sunTrue.set(dir.x, dir.y, dir.z).normalize();
      for (const c of cascades) c.light.position.copy(sunTrue).multiplyScalar(100);
      const visible = Math.asin(THREE.MathUtils.clamp(sunTrue.y, -1, 1)) * 180 / Math.PI > offElevationDeg;
      if (!visible) { sunVisible = false; return; }
      sunVisible = true;
      // Never cast from below the horizon band; keep the map direction a little above it.
      const shadowDir = sunTrue.y < 0.018 ? {x: sunTrue.x, y: 0.018, z: sunTrue.z} : sunTrue;
      sunQuantized = quantizeSun(shadowDir, sunQuantized, opts.sunStepDeg);
    },
    setLight({color, intensity} = {}) {
      if (color !== undefined) cascades[0].light.color.set(color);
      if (intensity !== undefined) cascades[0].light.intensity = intensity;
    },
    // Cascade 0 re-renders every frame while moving content is active, and once more when it stops
    // so the last vehicle shadows are cleared. For content that changes on some frames only (scheduled
    // transit steps every 40 ms), markMoved() instead: cascade 0 renders on exactly those frames, which
    // leaves the frames between free for other cascades (cascade 1 for transit, see setTransit).
    markMoved() { movedOnce = true; },
    setMoving(active) {
      if (moving && !active) markDirty(cascades[0], 'moving');
      moving = Boolean(active);
    },
    // Scheduled transit body sections: footprints [{x, z, y?, dx?, dz?, length?, width?, height?}] in world
    // metres (transit-footprints.js; all of them, an empty list when none is drawn), called when the list
    // may have changed. Returns true when a body moved, appeared or left; cascade 0 should then re-render
    // (markMoved) for the real meshes, and cascade 1 follows on a later frame with the box stand-ins. Cascade 1 re-renders while one lies in its own share of
    // the view, and once more after the last one left it.
    setTransit(footprints = []) {
      const next = footprints.map(f => ({x: f.x, y: f.y ?? 0, z: f.z, r: (f.length ?? 12) / 2 + (f.width ?? 2.6) / 2 + 4}));
      // Buses dwelling at stops give a new list with the same positions: nothing to redraw.
      const same = next.length === transit.length && next.every((t, i) => t.x === transit[i].x && t.y === transit[i].y && t.z === transit[i].z);
      transit = next;
      if (same) return false;
      transitMoved = true;
      writeTransitBoxes(footprints);
      return true;
    },
    invalidate: invalidateCascades,
    // Mark only the cascades whose current box overlaps a world-space THREE.Box3 (e.g. a tile).
    invalidateBox(box) {
      for (const c of cascades) if (!c.origin || boxTouches(c, box)) markDirty(c, 'tiles');
    },
    update,
    pending,
    stats() {
      return {
        frame, rendered: [...lastRendered], reasons: {...lastReasons}, totalRenders, pending: pending(),
        sunVisible, moving,
        cascades: cascades.map(c => ({index: c.index, near: c.near, far: c.far, radius: c.radius,
          halfExtent: c.half, texel: c.texel, waiting: c.since == null ? 0 : frame - c.since, normalBias: c.light.shadow.normalBias, bias: c.light.shadow.bias,
          origin: c.origin && {...c.origin}, sunCurrent: c.sun === sunQuantized})),
      };
    },
    dispose() {
      restoreShadowRender?.();
      transitBoxes.mesh?.dispose();
      transitBoxes.geometry?.dispose();
      transitBoxes.material?.dispose();
      scene.remove(group);
      for (const c of cascades) c.light.dispose();
    },
  };
}

// See DEFAULTS.layersPerCascade. Returns a function that removes the wrapper.
function layeredShadowRender(renderer, cascades, layersPerCascade, hooks = new Set()) {
  const shadowMap = renderer.shadowMap;
  const original = shadowMap.render;
  const masks = cascades.map(c => layersPerCascade[c.index].reduce((m, layer) => m | (1 << layer), 0));
  const managed = masks.reduce((a, b) => a | b, 0) | (layersPerCascade.managed ?? []).reduce((m, layer) => m | (1 << layer), 0);
  const index = new Map(cascades.map(c => [c.light, c.index]));
  shadowMap.render = function (lights, scene, camera) {
    // A render of another scene (GPU upload passes, impostor bakes) between cascades.update() and the
    // view render must not consume the pending refresh: three.js clears needsUpdate even when that
    // scene has no shadow lights, which would leave the chosen cascade to render with the next one.
    if (!lights.some(light => index.has(light))) {
      const pending = this.needsUpdate;
      try { return original.call(this, lights, scene, camera); } finally { this.needsUpdate = pending; }
    }
    const needs = this.needsUpdate;
    const saved = camera.layers.mask;
    const groups = new Map();
    for (const light of lights) {
      const i = index.get(light);
      const mask = i === undefined ? saved : (saved & ~managed) | masks[i];
      if (!groups.has(mask)) groups.set(mask, []);
      groups.get(mask).push(light);
    }
    try {
      for (const [mask, group] of groups) {
        // Skip groups with nothing to render, so an idle frame stays free.
        if (!this.autoUpdate && !group.some(light => light.shadow?.autoUpdate || light.shadow?.needsUpdate)) continue;
        this.needsUpdate = needs;
        camera.layers.mask = mask;
        for (const light of group) {
          const i = index.get(light);
          if (i !== undefined && (light.shadow.needsUpdate || light.shadow.autoUpdate)) for (const hook of hooks) hook(i, light.shadow.camera);
        }
        original.call(this, group, scene, camera);
      }
    } finally {
      camera.layers.mask = saved;
      this.needsUpdate = false;
    }
  };
  return () => { shadowMap.render = original; };
}

// Minimal sphere around a symmetric frustum slice [n, f]; k = tan of the half diagonal angle.
export function sliceSphere(k, n, f) {
  const centre = (f + n) * (1 + k * k) / 2;
  if (centre >= f) return {centre: f, radius: f * k};
  return {centre, radius: Math.hypot(f - centre, f * k)};
}

// Right-handed light basis: w towards the sun, u and v span the shadow map (u = camera x, v = up).
export function lightBasis(dir) {
  const w = new THREE.Vector3(dir.x, dir.y, dir.z).normalize();
  const u = Math.abs(w.y) > 0.999 ? new THREE.Vector3(1, 0, 0)
    : new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), w).normalize();
  const v = new THREE.Vector3().crossVectors(w, u).normalize();
  return {u, v, w};
}

function boxTouches(c, box) {
  const {u, v} = c.basis;
  let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
  const p = new THREE.Vector3();
  for (let i = 0; i < 8; i++) {
    p.set(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z);
    const a = p.dot(u), b = p.dot(v);
    minU = Math.min(minU, a); maxU = Math.max(maxU, a); minV = Math.min(minV, b); maxV = Math.max(maxV, b);
  }
  return maxU >= c.origin.u - c.half && minU <= c.origin.u + c.half
    && maxV >= c.origin.v - c.half && minV <= c.origin.v + c.half;
}

// Replaces LightShadow.updateMatrices: the shadow camera is posed by the cascade, not the light,
// so lighting can follow the true sun while each map keeps its own quantised direction.
const _proj = new THREE.Matrix4();
function shadowMatricesFromCamera() {
  const camera = this.camera;
  camera.updateMatrixWorld();
  _proj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  this._frustum.setFromProjectionMatrix(_proj, camera.coordinateSystem, camera.reversedDepth);
  if (camera.reversedDepth) this.matrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 1, 0, 0, 0, 0, 1);
  else this.matrix.set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1);
  this.matrix.multiply(_proj);
}

const BLOCK_START = '#if ( NUM_DIR_LIGHTS > 0 ) && defined( RE_Direct )';
const LOOP_END = '#pragma unroll_loop_end';

export function installChunk(count, {size = DEFAULTS.size, marginTexels = DEFAULTS.marginTexels, blend = DEFAULTS.blend} = {}) {
  if (installed) {
    if (installed.count !== count) throw new Error(`Cascade shader already installed for ${installed.count} cascades.`);
    return;
  }
  const original = THREE.ShaderChunk.lights_fragment_begin;
  const start = original.indexOf(BLOCK_START);
  const loopEnd = original.indexOf(LOOP_END, start);
  const end = original.indexOf('#endif', loopEnd) + '#endif'.length;
  if (start < 0 || loopEnd < 0) throw new Error('Unexpected three.js lights_fragment_begin chunk.');
  const block = original.slice(start, end);
  const loop = block.slice(block.indexOf('#pragma unroll_loop_start'), block.indexOf(LOOP_END) + LOOP_END.length);
  const tail = loop.replace('for ( int i = 0; i < NUM_DIR_LIGHTS; i ++ )', `for ( int i = ${count}; i < NUM_DIR_LIGHTS; i ++ )`);
  if (tail === loop) throw new Error('Unexpected directional light loop in three.js chunk.');
  const m = (marginTexels / size).toFixed(6), mb = (marginTexels / size + blend).toFixed(6);
  const patched = `${BLOCK_START}
	DirectionalLight directionalLight;
	#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS > 0
	DirectionalLightShadow directionalLightShadow;
	#endif
	#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS >= ${count}
	float cascadeShadow = 1.0;
	if ( receiveShadow ) {
		vec4 cascadeShadowCoord;
		#if defined( DOUBLE_SIDED ) && ! defined( FLAT_SHADED )
		// The vertex stage offsets receivers along the vertex normal. On the back face of a double-sided
		// surface that normal points into the surface (inward-wound walls), so move the sample to the
		// side that is actually lit: twice the offset along the visible normal.
		vec3 cascadeFlip = faceDirection < 0.0 ? inverseTransformDirection( - normalize( vNormal ), viewMatrix ) * 2.0 : vec3( 0.0 );
		#endif
		float cascadeRest = 1.0;
		float cascadeSum = 0.0;
		vec3 cascadeCoord;
		vec2 cascadeEdges;
		float cascadeEdge;
		float cascadeWeight;
		#pragma unroll_loop_start
		for ( int i = 0; i < ${count}; i ++ ) {
			cascadeShadowCoord = vDirectionalShadowCoord[ i ];
			#if defined( DOUBLE_SIDED ) && ! defined( FLAT_SHADED )
			cascadeShadowCoord.xyz += ( directionalShadowMatrix[ i ] * vec4( cascadeFlip * directionalLightShadows[ i ].shadowNormalBias, 0.0 ) ).xyz;
			#endif
			cascadeCoord = cascadeShadowCoord.xyz / cascadeShadowCoord.w;
			cascadeEdges = min( cascadeCoord.xy, 1.0 - cascadeCoord.xy );
			cascadeEdge = min( cascadeEdges.x, cascadeEdges.y );
			if ( cascadeRest > 0.0 && cascadeEdge > ${m} && cascadeCoord.z >= 0.0 && cascadeCoord.z <= 1.0 ) {
				cascadeWeight = cascadeRest * smoothstep( ${m}, ${mb}, cascadeEdge );
				directionalLightShadow = directionalLightShadows[ i ];
				cascadeSum += cascadeWeight * getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, cascadeShadowCoord );
				cascadeRest -= cascadeWeight;
			}
		}
		#pragma unroll_loop_end
		cascadeShadow = cascadeSum + cascadeRest;
	}
	directionalLight = directionalLights[ 0 ];
	getDirectionalLightInfo( directionalLight, directLight );
	directLight.color *= directLight.visible ? cascadeShadow : 1.0;
	RE_Direct( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	${tail}
	#else
	${loop}
	#endif
#endif`;
  THREE.ShaderChunk.lights_fragment_begin = original.slice(0, start) + patched + original.slice(end);
  // The fragment stage needs the shadow matrices for the double-sided correction above.
  THREE.ShaderChunk.shadowmap_pars_fragment += `
#if defined( USE_SHADOWMAP ) && NUM_DIR_LIGHT_SHADOWS >= ${count} && defined( DOUBLE_SIDED ) && ! defined( FLAT_SHADED )
	uniform mat4 directionalShadowMatrix[ NUM_DIR_LIGHT_SHADOWS ];
#endif
`;
  installed = {count, original};
}
