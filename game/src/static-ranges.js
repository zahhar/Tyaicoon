import {Box3, Frustum, Matrix4, StaticDrawUsage} from 'three';

// A merged tile can span several kilometres. Keep its single draw and the original face
// order for picking, but skip whole runs at either end that cannot touch the viewport.
const RUN = 128 * 3;
const installed = new WeakSet();
const pending = new Set();
let scheduled = false;

// Share one small idle budget across all arriving tiles. Until a mesh is ready it draws
// normally. Evicting a tile removes its unfinished work, including any partially built bounds.
function schedule() {
  if (scheduled || !pending.size) return;
  scheduled = true;
  if (typeof requestIdleCallback === 'function') requestIdleCallback(prepare, {timeout: 40});
  else setTimeout(prepare, 16);
}

function prepare(deadline) {
  scheduled = false;
  // A busy renderer may only receive timed-out callbacks with zero timeRemaining().
  const budget = deadline?.didTimeout ? 1 : Math.min(1.5, deadline?.timeRemaining() ?? 1.5);
  const end = performance.now() + budget;
  for (const job of pending) {
    do {
      if (job.next().done) {
        pending.delete(job);
        break;
      }
    } while (performance.now() < end);
    if (performance.now() >= end) break;
  }
  schedule();
}

function staticMaterial(material) {
  // The land-cover shader (extraUnits) can move ground vertices to match the base map.
  return material?.isMaterial && !material.isShaderMaterial && !material.displacementMap &&
    !material.wireframe && material.userData.extraUnits === undefined;
}

export function installStaticRanges(group) {
  group.traverse(mesh => {
    if (!mesh.isMesh || mesh.isInstancedMesh || mesh.isBatchedMesh || mesh.isSkinnedMesh ||
      installed.has(mesh) || !staticMaterial(mesh.material)) return;
    const geometry = mesh.geometry, position = geometry.attributes.position, index = geometry.index;
    if (geometry.morphAttributes.position || !position?.isBufferAttribute || position.itemSize !== 3 ||
      position.usage !== StaticDrawUsage || position.normalized || !(position.array instanceof Float32Array) ||
      (index && (!index.isBufferAttribute || index.usage !== StaticDrawUsage || !index.array))) return;
    const count = index?.count ?? position.count;
    if (count < 8 * RUN || count % 3) return;
    installed.add(mesh);
    const job = build(mesh, geometry, position, index, count);
    const cancel = () => {
      pending.delete(job);
      geometry.removeEventListener('dispose', cancel);
    };
    geometry.addEventListener('dispose', cancel);
    pending.add(job);
  });
  schedule();
}

function* build(mesh, geometry, position, index, count) {
  const xyz = position.array, indices = index?.array;
  if (!xyz?.length || (index && !indices?.length)) return;
  const version = position.version, indexVersion = index?.version;
  const bounds = new Float32Array(Math.ceil(count / RUN) * 6);
  for (let first = 0, offset = 0; first < count; first += RUN, offset += 6) {
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    const end = Math.min(first + RUN, count);
    for (let i = first; i < end; i++) {
      const j = (indices ? indices[i] : i) * 3;
      const x = xyz[j], y = xyz[j + 1], z = xyz[j + 2];
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); z0 = Math.min(z0, z);
      x1 = Math.max(x1, x); y1 = Math.max(y1, y); z1 = Math.max(z1, z);
    }
    // Pad the local boxes for GPU float rounding close to a clipping plane.
    bounds[offset] = x0 - .25; bounds[offset + 1] = y0 - .25; bounds[offset + 2] = z0 - .25;
    bounds[offset + 3] = x1 + .25; bounds[offset + 4] = y1 + .25; bounds[offset + 5] = z1 + .25;
    if (end % (16 * RUN) === 0) yield;
  }

  const before = mesh.onBeforeRender, after = mesh.onAfterRender;
  const range = {start: 0, count: 0};
  let original;
  mesh.onBeforeRender = function (renderer, scene, camera, shape, material, group) {
    before.call(this, renderer, scene, camera, shape, material, group);
    // Selection highlights can borrow the source mesh's callbacks. Other passes can
    // supply replacement materials or a partial draw range of their own.
    if (this !== mesh || shape !== geometry || !camera?.isCamera || !staticMaterial(material) || group ||
      shape.drawRange.start !== 0 || shape.drawRange.count !== Infinity ||
      shape.attributes.position !== position || shape.index !== index ||
      position.version !== version || index?.version !== indexVersion ||
      position.array !== xyz || index?.array !== indices) return;
    visibleSpan(bounds, count, camera, mesh.matrixWorld, range);
    original = shape.drawRange;
    shape.drawRange = range;
  };
  mesh.onAfterRender = function (renderer, scene, camera, shape, material, group) {
    if (this === mesh && original) {
      geometry.drawRange = original;
      original = null;
    }
    after.call(this, renderer, scene, camera, shape, material, group);
  };
}

const clip = new Matrix4(), frustum = new Frustum(), box = new Box3();
function intersects(bounds, offset) {
  box.min.fromArray(bounds, offset);
  box.max.fromArray(bounds, offset + 3);
  return frustum.intersectsBox(box);
}

function visibleSpan(bounds, count, camera, world, range) {
  clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(world);
  frustum.setFromProjectionMatrix(clip, camera.coordinateSystem, camera.reversedDepth);
  let low = 0, high = bounds.length;
  while (low < high && !intersects(bounds, low)) low += 6;
  while (high > low + 6 && !intersects(bounds, high - 6)) high -= 6;
  range.start = Math.min(count, low / 6 * RUN);
  range.count = Math.min(count, high / 6 * RUN) - range.start;
}
