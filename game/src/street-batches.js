import {DynamicDrawUsage, Frustum, Group, InstancedMesh, Matrix4, Sphere, Vector3} from 'three';

// A stop can have a dozen tiny meshes per tile. The same part in another tile
// already shares its geometry and material. Draw their visible instances together
// while retaining the original objects and instance IDs for selection.
function eligible(mesh) {
  return mesh.isInstancedMesh && !mesh.instanceColor && !mesh.morphTexture &&
    !mesh.castShadow && mesh.receiveShadow && mesh.layers.mask === 1 && !mesh.renderOrder &&
    mesh.material.isMaterial && !mesh.material.transparent && !mesh.material.userData.hlodFade;
}

function translationOnly(m) {
  return m[0] === 1 && m[5] === 1 && m[10] === 1 &&
    !m[1] && !m[2] && !m[4] && !m[6] && !m[8] && !m[9];
}

function dispose(batch) {
  if (!batch.mesh) return;
  batch.mesh.removeFromParent();
  batch.mesh.dispose(); // The geometry and material belong to the street or ad catalogue.
  batch.mesh = null;
}

const shift = new Vector3(), sphere = new Sphere();
function pack(batch, parent) {
  const {sources, count} = batch;
  let mesh = batch.mesh;
  if (!mesh || mesh.instanceMatrix.count < count) {
    dispose(batch);
    mesh = batch.mesh = new InstancedMesh(batch.geometry, batch.material, 2 ** Math.ceil(Math.log2(count)));
    mesh.name = sources[0].name;
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.receiveShadow = true;
    mesh.frustumCulled = false; // Tested each source against this camera before collecting it.
    mesh.matrixAutoUpdate = false;
    mesh.matrixWorldAutoUpdate = false;
    mesh.boundingSphere = new Sphere();
    mesh.raycast = () => {};
    parent.add(mesh);
    batch.ids.length = 0;
  }
  mesh.visible = true;
  // Keep the first tile's local frame to preserve precision close to the camera.
  const ids = batch.ids;
  if (!batch.dirty && ids.length === sources.length && sources.every((source, i) => ids[i] === source.id)) return;
  batch.dirty = false;
  mesh.matrixWorld.copy(sources[0].matrixWorld);
  const origin = mesh.matrixWorld.elements;
  mesh.boundingSphere.makeEmpty();
  ids.length = sources.length;
  const array = mesh.instanceMatrix.array;
  let offset = 0;
  for (let i = 0; i < sources.length; i++) {
    const source = sources[i], world = source.matrixWorld.elements;
    ids[i] = source.id;
    shift.set(world[12] - origin[12], world[13] - origin[13], world[14] - origin[14]);
    mesh.boundingSphere.union(sphere.copy(source.boundingSphere).translate(shift));
    // Street and advertising groups use tile-local translations. Keep each
    // instance's rotation and non-uniform scale exactly as supplied.
    array.set(source.instanceMatrix.array, offset);
    const end = offset + 16 * source.count;
    for (; offset < end; offset += 16) {
      array[offset + 12] += shift.x;
      array[offset + 13] += shift.y;
      array[offset + 14] += shift.z;
    }
  }
  mesh.count = count;
  mesh.instanceMatrix.clearUpdateRanges();
  mesh.instanceMatrix.addUpdateRange(0, offset);
  mesh.instanceMatrix.needsUpdate = true;
}

export function streetBatches(scene) {
  const tiles = new Map(), batches = new Map(), active = [];
  const group = new Group();
  group.name = 'Street batches';
  group.visible = false;
  scene.add(group);

  function add(record) {
    const {group: tile, streetSpace} = record.result;
    const entries = [];
    // Only the ground street and directly attached ads. Decks have their own transforms.
    for (const root of tile.children) {
      if (root !== streetSpace && root.name !== 'Outdoor advertising') continue;
      for (const source of root.children) {
        if (!eligible(source)) continue;
        const {geometry, material} = source;
        const key = geometry.id + '/' + material.id;
        let batch = batches.get(key);
        if (!batch) {
          batch = {key, geometry, material, refs: 0, ids: [], sources: [], count: 0};
          batches.set(key, batch);
        }
        batch.refs++;
        entries.push({source, batch, x: NaN, y: NaN, z: NaN, version: -1});
      }
    }
    if (entries.length) tiles.set(record, {tile, entries});
  }

  function remove(record) {
    if (active.length) end();
    const state = tiles.get(record);
    if (!state) return;
    tiles.delete(record);
    for (const {batch} of state.entries) {
      if (--batch.refs < 2) dispose(batch);
      if (!batch.refs) batches.delete(batch.key);
    }
  }

  const clip = new Matrix4(), frustum = new Frustum();
  function begin(camera) {
    // A failed WebGL render can skip the scene's after-render callback.
    if (active.length) end();
    if (!camera.layers.isEnabled(0) || camera.isArrayCamera || scene.overrideMaterial) return;
    clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    frustum.setFromProjectionMatrix(clip, camera.coordinateSystem, camera.reversedDepth);
    for (const {tile, entries} of tiles.values()) {
      if (!tile.visible || !tile.parent?.visible) continue;
      for (const entry of entries) {
        const {source, batch} = entry;
        // Fade twins and selection overrides stay on their original draw path.
        if (batch.refs < 2 || !source.visible || !source.parent.visible ||
            source.material !== batch.material || !source.material.visible || !eligible(source) ||
            !source.count || source.count !== source.instanceMatrix.count || !source.frustumCulled ||
            !translationOnly(source.matrixWorld.elements) || !frustum.intersectsObject(source)) continue;
        const m = source.matrixWorld.elements;
        if (entry.x !== m[12] || entry.y !== m[13] || entry.z !== m[14] || entry.version !== source.instanceMatrix.version) {
          entry.x = m[12]; entry.y = m[13]; entry.z = m[14];
          entry.version = source.instanceMatrix.version;
          batch.dirty = true;
        }
        if (!batch.count) active.push(batch);
        batch.sources.push(source);
        batch.count += source.count;
      }
    }
    for (const batch of active) {
      if (batch.sources.length < 2) continue;
      pack(batch, group);
      group.visible = true;
      for (const source of batch.sources) source.visible = false;
    }
  }
  function end() {
    group.visible = false;
    for (const batch of active) {
      if (batch.sources.length >= 2) {
        for (const source of batch.sources) source.visible = true;
        if (batch.mesh) batch.mesh.visible = false;
      }
      batch.sources.length = batch.count = 0;
    }
    active.length = 0;
  }

  const before = scene.onBeforeRender, after = scene.onAfterRender;
  scene.onBeforeRender = function (renderer, root, camera, target) {
    before.call(this, renderer, root, camera, target);
    begin(camera);
  };
  scene.onAfterRender = function (renderer, root, camera) {
    end();
    after.call(this, renderer, root, camera);
  };
  return {add, remove};
}
