// Sky, sun shadows and tree quality for the viewer (issue #37, step 3: moved out of loadViewer unchanged).
//
// - The hemisphere light: the opening light when a scene has one (docs/evidence/night-look), else the day defaults.
// - Tree quality (docs/MUNICIPAL.md): impostor level and far crossed-quad casters are the default (Class B, approved
//   2026-12-05); ?trees=two restores the near + mid pair; ?treeDetail=<m> moves the near-detail distance (default 70 m;
//   a device profile may set treeDetailMetres). ?treeA2C, ?treeFill and ?treeShadow tune the impostors for reviews.
// - Cached cascaded sun shadows (docs/MUNICIPAL.md Phase 4): the clock moves the sun; without a clock the sun keeps the
//   fixed survey direction. Vehicles live on cascades.layer (cascade 0 only); scheduled transit also casts into
//   cascade 1 through box stand-ins (cascades.setTransit, docs/MUNICIPAL.md section 11, R4).
// - The sky dome follows the sun the clock sets: sunVector is kept equal to the cascades' sun.
import * as THREE from 'three';
import {createCascades} from './cascades.js';
import {TREE_CASCADE_LAYERS, TREE_LAYERS, treeOptions} from './vegetation.js';
import {createSkyDome} from './sky-dome.js';

// The hemisphere light of the opening (or the day defaults). Also used by the early base frames (main.js startEarly).
export function createHemisphere(opening) {
  const hemisphere = new THREE.HemisphereLight('#eef2fa', '#78766e', 2.12);
  if (opening) {
    hemisphere.color.setHex(opening.hemisphere.sky);
    hemisphere.groundColor.setHex(opening.hemisphere.ground);
    hemisphere.intensity = opening.hemisphere.intensity;
  }
  return hemisphere;
}

/**
 * context: {scene, renderer, params, profile, opening, openingSun, shared, render}
 * shared: the tile builder's shared resources (streaming.builder.shared); their vegetation is set up here.
 * render: asks for a frame (the viewer's render; it may be defined after this call, so it is called lazily).
 * Returns {hemisphere, trees, vegetation, cascades, sunVector, sky(view), enableLayers(camera)}.
 */
export function setupSkyLight({scene, renderer, params, profile, opening, openingSun, shared, render}) {
  const hemisphere = createHemisphere(opening);
  scene.add(hemisphere);
  const vegetation = shared.vegetation();
  const trees = treeOptions(params);
  if (profile.treeDetailMetres && !params.has('treeDetail')) trees.detailDistance = profile.treeDetailMetres;
  vegetation.configureTrees({detailDistance: trees.detailDistance});
  if (trees.mode === 'impostor') vegetation.enableImpostors(renderer, {requestRender: () => render(),
    ...(params.has('treeA2C') ? {coverage: params.get('treeA2C') === '1'} : {}),
    ...(params.has('treeFill') ? {coverageFill: Number(params.get('treeFill'))} : {}),
    ...(params.has('treeShadow') ? {shadowNear: params.get('treeShadow')} : {})});
  const cascades = createCascades(renderer, scene, opening ? opening.sunLight : {color: '#fff6ea', intensity: 2.13},
    trees.mode === 'impostor' ? {layersPerCascade: TREE_CASCADE_LAYERS} : {});
  const sunVector = openingSun.clone();
  const setCascadeSun = cascades.setSun.bind(cascades);
  cascades.setSun = vector => { sunVector.copy(vector); return setCascadeSun(vector); };
  cascades.setSun(openingSun.clone());
  return {
    hemisphere, trees, vegetation, cascades, sunVector,
    // Game view only (Survey keeps the flat background); the early base frames may have made it already.
    sky: ({surveyMode, early}) => surveyMode ? null : early?.sky ?? createSkyDome(),
    // The camera sees the vehicles' shadow layer and, with impostors, the tree layers.
    enableLayers(camera) {
      camera.layers.enable(cascades.layer);
      if (trees.mode === 'impostor') for (const layer of [TREE_LAYERS.main, TREE_LAYERS.trunk]) camera.layers.enable(layer);
    },
  };
}
