// SPDX-License-Identifier: GPL-3.0-or-later
// Fog and haze of the viewer (loadViewer in main.js; game/README.md).
//
// One fog object for the whole session (docs/MUNICIPAL.md, shader warm-up): fog is part of every program key, so
// assigning or clearing scene.fog recompiled every material at once. Views without fog move it beyond any depth,
// where its factor is exactly 0. Streaming still sees `null` for those views.
// Survey views keep their fixed fog band (road, water and stop views, setFog). The game replaces it with haze that
// scales with the camera (updateHaze). Either way the same fog object is reused.
import * as THREE from 'three';
import {HAZE2, haze2Length} from './haze2.js';

/**
 * Creates the session's fog on `scene` (its colour is the background's) and returns
 * {setFog(on, near, far), fogOn(), updateHaze()}.
 *
 * context: {scene, params, surveyMode, hazeRange(d) -> {near, far}, haze2, haze2Cap,
 *           view() -> {camera, controls, experience, introRun}}; `view` is read only when the haze is updated.
 */
export function createHaze({scene, params, surveyMode, hazeRange, haze2, haze2Cap, view}) {
  scene.fog = new THREE.Fog(scene.background, 1e9, 2e9);
  let fogOn = false;
  const setFog = (on, near = 1e9, far = 2e9) => {
    fogOn = on;
    scene.fog.color.copy(scene.background);
    if (!surveyMode) return;
    scene.fog.near = on ? near : 1e9;
    scene.fog.far = on ? far : 2e9;
  };
  // Haze (game/README.md): near and far are multiples of the camera distance to the ground point under
  // the screen centre, so zooming out never greys the city; it fades toward top-down and is off in the
  // strategic view. Survey views keep their fixed band (setFog).
  const hazeAngle = THREE.MathUtils.degToRad(20), clearAngle = THREE.MathUtils.degToRad(55);
  const hazeOff = params.get('haze') === '0';
  function updateHaze() {
    if (surveyMode) return;
    const {camera, controls, experience, introRun} = view();
    // During the opening sequence the haze is that of the home view the sequence lands on (the shot looks across
    // the city at a low angle, and the city behind the landmark must stay visible).
    const introHaze = introRun?.active() ? introRun.streamView?.() : null;
    const d = introHaze ? introHaze.distance : camera.position.distanceTo(controls.target);
    const polar = introHaze ? introHaze.polar : controls.getPolarAngle();
    const tiltShare = THREE.MathUtils.smoothstep(polar, hazeAngle, clearAngle);
    const heightShare = 1 - THREE.MathUtils.smoothstep(d, experience.strategicDistance * 0.5, experience.strategicDistance);
    const strength = tiltShare * heightShare;
    const {near, far} = hazeRange(d);
    // ?haze=0: debug only, for judging far content without the haze (the traffic draw limits follow the fog).
    if (hazeOff) { scene.fog.near = 1e9; scene.fog.far = 2e9; return; }
    // Haze 2: −L selects the aerial-perspective formula (haze2.js). fogFar keeps today's far edge only for the car
    // and transit draw limits, so they stay exactly where they are today; no shader reads it under haze 2.
    if (haze2) {
      scene.fog.near = -haze2Length(d, HAZE2.target, haze2Cap);
      scene.fog.far = strength > 0.02 ? far / strength : 2e9;
      return;
    }
    scene.fog.near = strength > 0.02 ? near / strength : 1e9;
    scene.fog.far = strength > 0.02 ? far / strength : 2e9;
  }
  return {setFog, fogOn: () => fogOn, updateHaze};
}
