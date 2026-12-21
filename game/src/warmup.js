// Shader warm-up (docs/MUNICIPAL.md, "Shader warm-up"). three.js compiles a program the first time a
// material is drawn, and the first draw then blocks until the driver has linked it (50–300 ms per batch of
// programs). renderer.compileAsync() issues the same compile and link calls without waiting
// (KHR_parallel_shader_compile) and resolves when the driver reports them done, so the first draw finds a
// linked program. Pixels do not change: the programs are the ones the draw would have built.
//
// - warmObjects(root): objects already in the scene (tiles, feature batches). The main-pass program and the
//   shadow-pass depth program of every new (material, object variant) pair.
// - registerWarmup(label, make): template objects for kinds that appear later (one per vehicle spec, traffic
//   LOD family, transit paint and sign), built and compiled one per task in idle time. Their materials are
//   kept, so the programs stay referenced while real objects come and go; geometries are disposed.
// - three.js checks every program for link errors on its first draw (renderer.debug.checkShaderErrors). Those
//   calls wait for the GPU process, which is busy with the frame's other new pipelines, and made up most of
//   the remaining first-use stalls. The check runs here instead, in idle time, with the same console error.
import {BackSide, DoubleSide, FrontSide, MeshDepthMaterial, RGBADepthPacking, Scene, WebGLRenderTarget} from 'three';

const jobs = [];
const kept = [];
let target = null, running = false, settle = null, settled = null;

// make() returns an Object3D whose materials, object type (instanced or not), geometry attributes and
// shadow flags match the objects that will be drawn. It must not add anything to the scene.
export function registerWarmup(label, make) {
  jobs.push({label, make});
  schedule();
}

// alternates(object): materials the object may be switched to later (e.g. height colours); compiled with
// the object's variant alongside its current material.
export function installWarmup({renderer, scene, camera, alternates = () => null}) {
  target = {renderer, scene, camera, alternates, shadowScene: new Scene(), shadowTarget: new WebGLRenderTarget(1, 1)};
  renderer.debug.checkShaderErrors = false;
  checkLater();
  schedule();
}

// The object properties that, besides the material, select a program variant (instancing, shadows received,
// vertex colours, uv1, tangents, morphs, skinning).
const variant = object => {
  const a = object.geometry?.attributes ?? {};
  return [object.isInstancedMesh, object.instanceColor, object.isBatchedMesh, object.isSkinnedMesh,
    object.receiveShadow, object.castShadow, a.color, a.uv1, a.uv2, a.uv3, a.tangent,
    object.geometry?.morphAttributes?.position, object.geometry?.morphAttributes?.normal].map(v => v ? 1 : 0).join('');
};
const seen = new WeakMap();  // material -> Set of variants already passed to compile()

// The depth material WebGLShadowMap.getDepthMaterial() would draw `object` with (directional lights,
// PCF soft shadows). Programs are shared by cache key, so an equal material warms the same program.
const shadowSide = {[FrontSide]: BackSide, [BackSide]: FrontSide, [DoubleSide]: DoubleSide};
const depthMaterials = new Map();
// Depth programs are shared by texture id. A disposed texture is never
// needed for warm-up again. Do not retain the caster or its tile here.
function cacheDepth(key, depth) {
  depthMaterials.set(key, depth);
  const maps = new Set([depth.map, depth.alphaMap, depth.displacementMap].filter(Boolean));
  function release() {
    for (const map of maps) map.removeEventListener('dispose', release);
    depthMaterials.delete(key);
    depth.dispose();
  }
  for (const map of maps) map.addEventListener('dispose', release);
}
export function depthMaterial(object, material) {
  if (object.customDepthMaterial) return object.customDepthMaterial;
  const fields = {
    side: material.shadowSide ?? shadowSide[material.side], alphaMap: material.alphaMap,
    alphaTest: material.alphaToCoverage === true ? 0.5 : material.alphaTest, map: material.map,
    displacementMap: material.displacementMap, displacementScale: material.displacementScale,
    clipShadows: material.clipShadows, clippingPlanes: material.clippingPlanes, wireframe: material.wireframe,
  };
  const key = [fields.side, fields.alphaMap?.uuid, fields.alphaTest > 0, fields.map?.uuid, fields.displacementMap?.uuid,
    fields.displacementScale !== 0, fields.clipShadows, fields.clippingPlanes?.length ?? 0, fields.wireframe].join('|');
  let depth = depthMaterials.get(key);
  if (!depth) {
    depth = new MeshDepthMaterial({depthPacking: RGBADepthPacking});
    Object.assign(depth, fields);
    cacheDepth(key, depth);
  }
  return depth;
}

// Compile the programs of objects just added to the scene (a tile, a feature batch) now, without blocking.
// Only the first object of each new (material, variant) pair is passed on, so a call costs one traversal.
export function warmObjects(root) {
  if (!target || !root) return Promise.resolve();
  const {renderer, scene, camera, alternates, shadowScene, shadowTarget} = target;
  const fresh = [], casters = [];
  root.traverse(object => {
    if (!(object.isMesh || object.isLine || object.isPoints || object.isSprite) || !object.material) return;
    const key = variant(object);
    const extra = alternates(object);
    for (const material of [object.material, extra].flat()) {
      if (!material) continue;
      let variants = seen.get(material);
      if (!variants) seen.set(material, variants = new Set());
      if (variants.has(key)) continue;
      variants.add(key);
      // Shadow-only objects (vegetation cascade copies on CASCADE_LAYERS) are never drawn by the view camera:
      // only their depth program is needed.
      if (object.layers.test(camera.layers) || object.userData?.warmWhenHidden) {
        fresh.push(material === object.material ? object : proxy(object, material));
      }
      if (object.castShadow && object.isMesh) casters.push(proxy(object, depthMaterial(object, material)));
    }
  });
  if (!fresh.length && !casters.length) return Promise.resolve();
  // compile() walks `scene.traverse` of its first argument (and `traverseVisible` for extra lights): hand
  // it just the fresh objects.
  const main = fresh.length
    ? renderer.compileAsync({traverse: callback => fresh.forEach(callback), traverseVisible() {}}, camera, scene)
    : Promise.resolve();
  if (!casters.length) return main;
  // Shadow pass: drawn into a render target (no tone mapping, linear output) with an empty scene (no fog),
  // and the lights of the real scene.
  const previous = renderer.getRenderTarget();
  renderer.setRenderTarget(shadowTarget);
  const depth = renderer.compileAsync({traverse: callback => casters.forEach(callback),
    traverseVisible: callback => scene.traverseVisible(object => { if (object.isLight) callback(object); })}, camera, shadowScene);
  renderer.setRenderTarget(previous);
  return Promise.all([main, depth]);
}

// The object as compile() sees it, drawn with another material.
function proxy(object, material) {
  const view = Object.create(object);
  view.material = material;
  return view;
}

// Resolves when every registered template has been compiled (tests, probes).
export function warmupSettled() {
  if (!jobs.length && !running) return Promise.resolve();
  settled ??= new Promise(resolve => { settle = resolve; });
  return settled;
}

// Resolves with the time left in the idle period (ms); after `timeout` ms it resolves anyway, with 0, so
// templates are still built (one per task) while the viewer renders continuously.
const idle = (timeout = 20) => new Promise(resolve => {
  if (typeof requestIdleCallback === 'function') requestIdleCallback(deadline => resolve(deadline.timeRemaining()), {timeout});
  else setTimeout(() => resolve(0), 16);
});

async function schedule() {
  if (running || !target || !jobs.length) return;
  running = true;
  let budget = 0;
  while (jobs.length) {
    // Several templates per idle period while it lasts, else one per task.
    if (budget < 10) budget = await idle();
    const started = performance.now();
    const {label, make} = jobs.shift();
    try {
      const root = make();
      if (!root) continue;
      await warmObjects(root);
      root.traverse(object => {
        if (!object.material) return;
        kept.push(object.material);
        object.geometry?.dispose();
        if (object.isInstancedMesh) object.dispose();
      });
    } catch (error) {
      console.warn('Shader warm-up failed for', label, error);
    }
    budget -= performance.now() - started;
  }
  running = false;
  settle?.();
  settle = settled = null;
}

// Link errors, reported as three.js would on first use (renderer.debug.checkShaderErrors), in idle time.
const checked = new WeakSet();
async function checkLater() {
  for (;;) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    await idle(1000);
    const {renderer} = target;
    const gl = renderer.getContext();
    if (gl.isContextLost()) continue;
    for (const program of renderer.info.programs) {
      if (checked.has(program) || !program.program || !program.isReady()) continue;
      checked.add(program);
      if (gl.getProgramParameter(program.program, gl.LINK_STATUS)) continue;
      console.error(`THREE.WebGLProgram: Shader Error ${gl.getError()} - VALIDATE_STATUS ` +
        `${gl.getProgramParameter(program.program, gl.VALIDATE_STATUS)}\n\nProgram: ${program.name}\n` +
        `Program Info Log: ${gl.getProgramInfoLog(program.program)}`);
    }
  }
}
