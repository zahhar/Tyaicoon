import * as THREE from 'three';

// Lamp parts have static transforms and no shadow pass. Keep every instance
// in the original buffers, with a visible prefix for the current view. An
// off-screen lamp still contributes its normal light pool to the street.
function swap(array, i, j, stride) {
  let a = i * stride, b = j * stride;
  for (let k = 0; k < stride; k++, a++, b++) {
    const value = array[a];
    array[a] = array[b];
    array[b] = value;
  }
}

function lampBatch(mesh) {
  const {instanceMatrix, instanceColor, count: size, boundingSphere: bounds} = mesh;
  const order = new Uint32Array(size);
  const featureAt = mesh.userData.featureAt;
  mesh.userData.featureAt = hit => featureAt({instanceId: order[hit.instanceId]});
  const matrices = instanceMatrix.array;
  const shape = mesh.geometry.boundingSphere;
  let scale2 = 0;
  for (let i = 0; i < size; i++) {
    order[i] = i;
    for (let k = 16 * i; k < 16 * i + 12; k += 4) {
      scale2 = Math.max(scale2, matrices[k] ** 2 + matrices[k + 1] ** 2 + matrices[k + 2] ** 2);
    }
  }
  // Each transform is a rotation with independent scales. Enclose the
  // largest part in the batch, including a margin for float rounding.
  const radius = (shape.radius + shape.center.length()) * Math.sqrt(scale2) + 0.1;
  const crossing = [];
  function inside(i) {
    const k = 16 * i, x = matrices[k + 12], y = matrices[k + 13], z = matrices[k + 14];
    for (let p = 0; p < crossing.length; p++) {
      const {normal, constant} = crossing[p];
      if (normal.x * x + normal.y * y + normal.z * z + constant < -radius) return false;
    }
    return true;
  }
  return planes => {
    crossing.length = 0;
    for (const plane of planes) {
      const d = plane.distanceToPoint(bounds.center);
      if (d < -bounds.radius - 0.1) { mesh.count = 0; return; }
      if (d < bounds.radius + 0.1) crossing.push(plane);
    }
    if (!crossing.length) { mesh.count = size; return; }
    let i = 0, j = size - 1, changed = false;
    while (i <= j) {
      if (inside(i)) { i++; continue; }
      while (i < j && !inside(j)) j--;
      if (i === j) break;
      swap(matrices, i, j, 16);
      if (instanceColor) swap(instanceColor.array, i, j, 3);
      swap(order, i, j, 1);
      changed = true;
      i++; j--;
    }
    mesh.count = i;
    if (changed) {
      instanceMatrix.needsUpdate = true;
      if (instanceColor) instanceColor.needsUpdate = true;
    }
  };
}

// A tile's lamps all use the same local frame. Cache the clip matrix per
// tile so that a newly displayed tile is culled even if the camera is idle.
export function lampCuller(meshes) {
  const batches = meshes.filter(m => !m.castShadow && m.count >= 16).map(lampBatch);
  if (!batches.length) return null;
  const clip = new THREE.Matrix4(), last = new THREE.Matrix4().multiplyScalar(0);
  const frustum = new THREE.Frustum();
  return camera => {
    if (!meshes[0].parent?.visible) return;
    clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(meshes[0].matrixWorld);
    if (last.equals(clip)) return;
    last.copy(clip);
    frustum.setFromProjectionMatrix(clip);
    for (const update of batches) update(frustum.planes);
  };
}
