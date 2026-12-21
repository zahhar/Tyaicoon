// SPDX-License-Identifier: GPL-3.0-or-later
// When and on which terrain the viewer builds its water, the wet-bank walls and the fountains (loadViewer in
// main.js; hydrography.js and fountains.js build them).
//
// Water banks and fountains take their heights from the terrain loaded when they are built: they wait for every
// tile of the opening view (streaming.openingBuilt), which the game view no longer waits for before it opens
// (docs/MUNICIPAL.md R8). Built at once when those tiles are already there (Survey mode).
// Deferred, the water is built in slices (no long task after playable) on a snapshot of the terrain loaded when
// the opening tiles are in, so tiles arriving meanwhile do not change it. Fountains follow the live terrain
// (their tick re-grounds them).
import * as THREE from 'three';
import {installFountains, remeasureOnBase} from './fountains.js';
import {installWater, installWaterSliced, tileBankSkirt} from './hydrography.js';
import {flags as perfFlags, measureStream} from './perf.js';
import {pauseFrame} from './tile-build.js';
import {warmObjects} from './warmup.js';

/**
 * Starts the water and fountains of a scene. The returned object's `water` and `fountains` are the installed ones
 * once built (null before). The caller awaits `provisional` when it is set, then calls `installFinal`, whose promise
 * (also `installed`) resolves when the final water is in; when it returns null the caller runs `installNow` after
 * the base heights it needs.
 *
 * context: {data, model, scene, streaming, base, params, render, summer, summerDate, seasonButton}
 */
export function setupWater({data, model, scene, streaming, base, params, render, summer, summerDate, seasonButton}) {
  const hydro = data.hydrography;
  const datum = data.terrain?.datum_m ?? data.terrain?.elevations?.find(Number.isFinite) ?? 0;
  const state = {water: null, fountains: null, provisional: null, installed: null, installFinal, installNow, bankSkirts};
  function placeFountains() {
    state.fountains = installFountains(data.fountains, model, scene, {summer, fixedFrame: perfFlags.shots, waterElevation: state.water?.heightAt});
    if (state.fountains && summerDate) {
      seasonButton('fountain-season', 'Preview summer fountains', data.fountain_views?.[0]?.id);
      document.getElementById('fountain-panel').hidden = false;
    }
  }
  // Fountains measure their ground again only when it can have changed: a tile or the base layer arriving or leaving.
  streaming.onChange?.(() => state.fountains?.terrainChanged?.());
  if (base) remeasureOnBase(() => state.fountains, base.ready);
  const openingTiles = streaming.openingBuilt?.();
  // Meanwhile a provisional water on the terrain loaded so far (the near tiles, the base layer elsewhere), so the
  // rivers in the playable frame are not holes; replaced at once by the final water when that is built.
  // In slices of a few milliseconds (no long task before the first frame) on a snapshot of the terrain loaded now,
  // so tiles arriving meanwhile do not change it. `provisional` is that build (null without one): the caller awaits
  // it before the first frame, then calls `installFinal`.
  let provisionalWater = null;
  if (openingTiles && hydro) {
    provisionalWater = new THREE.Group();
    provisionalWater.name = 'Provisional water';
    scene.add(provisionalWater);
    const started = performance.now(), staged = new THREE.Group();
    state.provisional = installWaterSliced(hydro,model,staged,datum,summer,perfFlags.shots,
      {ground:model.elevationSnapshot?.() ?? model.elevation, provisional:true, pause:pauseFrame}).then(built => {
      state.water = built;
      for (const child of [...staged.children]) provisionalWater.add(child);
      performance.measure?.('provisional water', {start: started, end: performance.now()});
    });
  }
  // Until the base is ready, elevation outside the opening tiles comes from the nearest
  // loaded edge, possibly kilometres away. Never freeze that estimate into permanent river banks.
  // Returns the promise of the final water, or null when there are no deferred opening tiles (then `installNow`).
  function installFinal() {
    state.installed = openingTiles ? Promise.all([openingTiles, base?.ready.catch(() => false)]).then(async ([, baseReady]) => {
      const started = performance.now();
      const ground = model.elevationSnapshot?.() ?? model.elevation;
      const staged = new THREE.Group();
      const built = await installWaterSliced(hydro,model,staged,datum,summer,perfFlags.shots,{ground, provisional:baseReady === false});
      if (provisionalWater) {
        provisionalWater.removeFromParent();
        provisionalWater.traverse(object => object.geometry?.dispose());
      }
      for (const child of [...staged.children]) scene.add(child);
      state.water = built;
      placeFountains();
      performance.measure?.('water and fountains', {start: started, end: performance.now()});
      warmObjects(scene);
      render();
    }) : null;
    return state.installed;
  }
  // Without deferred opening tiles: built at once. baseReady is the base's readiness the caller awaited (the
  // opening set can already be complete while the base worker is still loading).
  function installNow(baseReady) {
    state.water = installWater(hydro,model,scene,datum,summer,perfFlags.shots,{provisional:baseReady === false});
    placeFountains();
  }
  // Wet-bank walls where a tile's ground stands above the water at a shoreline (hydrography.js tileBankSkirt,
  // REPORT.md section 35); ?bankSkirt=0 leaves them out, to compare. Made when a tile is added, and for the tiles
  // already in once the final water is built.
  function bankSkirts() {
    if (streaming.v1Scene || !hydro || params.get('bankSkirt') === '0') return;
    // By record, dropped when the tile goes: the mesh's parent is the tile group, which must not outlive the tile.
    const skirts = new Map();
    const skirtFor = record => {
      const group = record.result?.group;
      if (!state.water?.surfaces || !group || skirts.has(record) || !record.square) return;
      const started = performance.now();
      const mesh = tileBankSkirt(state.water.surfaces, record.square, record.result.elevation, [group.position.x, group.position.z]);
      measureStream(`bank ${record.key}`, {start: started, end: performance.now(), detail: {triangles: mesh ? mesh.geometry.attributes.position.count / 3 : 0}});
      skirts.set(record, mesh);
      if (mesh) group.add(mesh);
    };
    streaming.onChange(event => {
      if (event.type === 'added') skirtFor(event.record);
      if (event.type === 'removed' && skirts.has(event.record)) {
        const mesh = skirts.get(event.record);
        skirts.delete(event.record);
        if (mesh) { mesh.removeFromParent(); mesh.geometry.dispose(); }
      }
    });
    state.installed?.then(() => { for (const record of streaming.manager.loaded()) skirtFor(record); render(); });
  }
  return state;
}
