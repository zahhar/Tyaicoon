// Camera rig for the game camera (game/README.md, game/README.md "Camera").
//
// A map-application camera for the mouse and trackpad and a tycoon camera for the keyboard:
//   left-drag (or right-drag, one-finger touch) grabs the ground; the wheel and trackpad pinch zoom toward the
//   cursor; two-finger trackpad scroll moves; middle-drag or Alt+drag rotates and tilts; WASD / arrows move,
//   Q / E rotate, R / F tilt, + / − zoom, N turns north up, Home returns to the home view; double-click flies to
//   the point. Every programmatic move is an eased flight (flyTo / moveTo), and any input cancels it.
//
// Why not three.js OrbitControls or the camera-controls library (decision of 2026-12-05, docs/MUNICIPAL.md
// "Libraries"): both pan in the screen plane scaled by the distance to the orbit target, so the ground point
// under the cursor drifts as soon as the view is tilted; exact ground-grab needs the ray-plane construction
// below anyway. camera-controls also owns the camera state and overwrites direct writes to camera.position,
// which the transit follow, the fleet yard, platform views and the benchmark rely on.
//
// Compatibility with OrbitControls, which the viewer used before: `target` (a Vector3 readers may mutate),
// `object`, `domElement`, `enabled`, `minDistance`, `maxDistance`, `minPolarAngle`, `maxPolarAngle`,
// `update()`, `getAzimuthalAngle()`, `getPolarAngle()`, `getDistance()` and the `change` event. Code that writes
// camera.position and target directly and then calls update() is adopted as a jump (as OrbitControls did,
// including its distance and polar clamps), and cancels any flight or inertia.
//
// Nothing here is specific to a city: bounds, distances and the ground come from the caller (experience.js).

import {EventDispatcher, MathUtils, Raycaster, Vector2, Vector3} from 'three';
import {approach, classifyWheel, clampToBounds, groundHit, offsetFrom, planFlight, planeHit, rubberBand,
  shortestAngle, sphericalOf, tiltForDistance, zoomFactor} from './camera-math.js';

const KEYS = {
  forward: ['KeyW', 'ArrowUp'], back: ['KeyS', 'ArrowDown'], left: ['KeyA', 'ArrowLeft'], right: ['KeyD', 'ArrowRight'],
  rotateLeft: ['KeyQ'], rotateRight: ['KeyE'], tiltUp: ['KeyR'], tiltDown: ['KeyF'],
  zoomIn: ['Equal', 'NumpadAdd'], zoomOut: ['Minus', 'NumpadSubtract'],
};
const editable = element => element && (element.isContentEditable || /^(INPUT|SELECT|TEXTAREA)$/.test(element.tagName));

export function createCameraRig(camera, domElement, options = {}) {
  const rig = new EventDispatcher();
  const settings = {
    groundHeight: () => 0,          // terrain height at (x, z)
    surfaceHeight: null,            // highest surface at (x, z), with an optional minimum height for collisions
    bounds: null,                   // {minX, maxX, minZ, maxZ} for the target
    boundsMargin: 400,              // how far past the bounds the rubber band can stretch
    autoTilt: false,                // tilt follows zoom
    strategicDistance: 12000,       // distance at which the view is fully top-down (autoTilt)
    collide: false,                 // keep the camera above terrain and roofs during input and flights
    reground: false,                // after input, slide the target along the view axis onto the terrain
    clearance: 1.6,                 // metres above the surface
    settle: 0.2,                    // seconds for damped moves to settle (game/README.md)
    inertia: 0.35,                  // seconds of glide after a released drag
    keySpeed: 1.1,                  // keyboard movement, multiples of the distance per second
    scroll: 'auto',                 // wheel without ctrlKey: 'auto' guesses, 'zoom' or 'move' forces
    reducedMotion: false,           // flights become jumps
    keyboard: typeof window !== 'undefined' ? window : null,
    ...options,
  };
  const target = new Vector3();
  const raycaster = new Raycaster();
  const ndc = new Vector2();
  const lastPosition = new Vector3(NaN, NaN, NaN), lastTarget = new Vector3(NaN, NaN, NaN);
  const lastQuaternion = camera.quaternion.clone();
  let changed = true;
  let distance = 1, azimuth = 0, polar = 0;
  let flight = null, zoom = null, inertia = null;
  let manualTilt = false, manualTiltDistance = 0;
  let lastTime = null, lastCollideCheck = 0;
  const pressed = new Set();
  const pointers = new Map();
  let gesture = null;
  let wheelKind = null, wheelTime = 0;
  let held = null;                  // a camera on a tripod (rig.hold): {roll, fov: the lens to return to}

  Object.assign(rig, {
    object: camera, domElement, target, enabled: true, enableDamping: true,
    minDistance: 0, maxDistance: Infinity, minPolarAngle: 0, maxPolarAngle: Math.PI,
  });

  // ------------------------------------------------------------------------------------------ pose state

  function readCamera() {
    const s = sphericalOf({x: camera.position.x - target.x, y: camera.position.y - target.y, z: camera.position.z - target.z});
    distance = s.distance || distance;
    azimuth = s.azimuth;
    polar = s.polar;
  }
  // Write camera.position from (target, distance, azimuth, polar) and aim the camera at the target.
  function writeCamera() {
    const o = offsetFrom(distance, azimuth, polar);
    camera.position.set(target.x + o.x, target.y + o.y, target.z + o.z);
    camera.lookAt(target);
    if (held?.roll) camera.rotateZ(-held.roll);
    camera.updateMatrixWorld();
    lastPosition.copy(camera.position);
    lastTarget.copy(target);
    changed = true;
  }
  function clampLimits() {
    if (held) {
      polar = MathUtils.clamp(polar, 0.05, Math.PI - 0.05);
      return;
    }
    polar = MathUtils.clamp(polar, Math.max(0, rig.minPolarAngle), Math.min(Math.PI, rig.maxPolarAngle));
    polar = MathUtils.clamp(polar, 1e-6, Math.PI - 1e-6);
    distance = MathUtils.clamp(distance, rig.minDistance, rig.maxDistance);
  }
  // Collision (game/README.md "Camera"): the camera keeps its viewing angle near the ground and buildings.
  //   - Terrain rising under the camera lifts camera and target together (a vertical translation keeps the
  //     view direction), so walking up a hill does not turn the view.
  //   - A roof in the way of a move (drag, glide, keys, scroll, rotate, tilt, zoom) stops that move: the
  //     caller gets `false` and reverts or slides. The camera is never lifted alone, which would tip the view
  //     down onto the roofs.
  //   - Without a move to revert (a flight landing, a building that streamed in under a still camera), the
  //     whole rig is lifted above the roof, again keeping the angle.
  const ROOF = 0.5;  // metres above the terrain that make a surface a structure rather than ground
  function floorAt(x, z) {
    const ground = settings.groundHeight(x, z);
    const top = settings.surfaceHeight?.(x, z, camera.position.y - settings.clearance) ?? ground;
    return {floor: Math.max(ground, top) + settings.clearance, roof: top - ground > ROOF};
  }
  function lift(by) {
    target.y += by;
    camera.position.y += by;
    camera.updateMatrixWorld();
    lastPosition.copy(camera.position);
    lastTarget.copy(target);
    changed = true;
  }
  // After a change of pose. Returns true when the camera is clear (possibly lifted over terrain); false when a
  // roof is in the way and `revert` was given (the pose is then restored).
  function resolve(revert = null) {
    if (!settings.collide || held) return true;
    const {floor, roof} = floorAt(camera.position.x, camera.position.z);
    if (!(camera.position.y < floor)) return true;
    if (roof && revert) {
      apply(revert);
      return false;
    }
    lift(floor - camera.position.y);
    return true;
  }
  // Horizontal move of the whole rig that respects roofs: slides along one axis when the move is blocked.
  // Returns the share of the move made ({x, z}).
  function moveBy(dx, dz) {
    if (!settings.collide) { translate(dx, dz); return {x: dx, z: dz}; }
    // The camera keeps `clearance` from walls as well as from roofs: probe its position and four points around.
    const c = settings.clearance;
    const clear = (x, z) => [[0, 0], [c, 0], [-c, 0], [0, c], [0, -c]].every(([ox, oz]) => {
      const {floor, roof} = floorAt(camera.position.x + x + ox, camera.position.z + z + oz);
      return !roof || camera.position.y >= floor;
    });
    // Already too close (a flight or streaming put it there): any move may lead out.
    if (!clear(0, 0)) { translate(dx, dz); resolve(); return {x: dx, z: dz}; }
    for (const [x, z] of [[dx, dz], [dx, 0], [0, dz]]) {
      if ((x || z) && clear(x, z)) {
        translate(x, z);
        resolve();  // terrain only
        return {x, z};
      }
    }
    return {x: 0, z: 0};
  }
  function snapshot() {
    return {target: target.clone(), distance, azimuth, polar};
  }
  // Move the target along the view axis onto the terrain. The view does not change (same camera position and
  // direction), only the orbit pivot and the distance, so it can run at any time.
  function reground() {
    if (!settings.reground || held) return;
    const dir = {x: target.x - camera.position.x, y: target.y - camera.position.y, z: target.z - camera.position.z};
    const length = Math.hypot(dir.x, dir.y, dir.z);
    if (!length) return;
    dir.x /= length; dir.y /= length; dir.z /= length;
    const hit = groundHit(camera.position, dir, settings.groundHeight, {maxDistance: length * 4, startHeight: target.y});
    if (!hit || hit.clamped || Math.abs(hit.distance - length) < 0.01) return;
    if (hit.distance < rig.minDistance) return;
    target.set(hit.x, hit.y, hit.z);
    distance = hit.distance;
    lastTarget.copy(target);
    changed = true;
  }
  function translate(dx, dz) {
    target.x += dx;
    target.z += dz;
    camera.position.x += dx;
    camera.position.z += dz;
    camera.updateMatrixWorld();
    lastPosition.copy(camera.position);
    lastTarget.copy(target);
    changed = true;
  }

  // Ray through a client (CSS pixel) position.
  function rayAt(clientX, clientY) {
    const rect = domElement.getBoundingClientRect();
    ndc.set((clientX - rect.left) / rect.width * 2 - 1, 1 - (clientY - rect.top) / rect.height * 2);
    camera.updateMatrixWorld();
    raycaster.setFromCamera(ndc, camera);
    return raycaster.ray;
  }
  function grabLimit() {
    return Math.max(2000, distance * 25);
  }
  // Terrain point under a client position (clamped near the horizon).
  function groundAt(clientX, clientY) {
    const ray = rayAt(clientX, clientY);
    return groundHit(ray.origin, ray.direction, settings.groundHeight, {maxDistance: grabLimit(), startHeight: target.y});
  }
  // Translation that brings the world point `anchor` back under the client position (exact for a horizontal
  // plane through the anchor: after a pure horizontal move the cursor ray hits the plane at the anchor).
  function anchorShift(anchor, clientX, clientY) {
    const ray = rayAt(clientX, clientY);
    const hit = planeHit(ray.origin, ray.direction, anchor.y);
    if (!hit || hit.distance > grabLimit() * 1.5) return null;
    return {x: anchor.x - hit.x, z: anchor.z - hit.z};
  }
  function projectToClient(point) {
    const rect = domElement.getBoundingClientRect();
    camera.updateMatrixWorld();
    const v = new Vector3(point.x, point.y, point.z).project(camera);
    return {x: rect.left + (v.x + 1) / 2 * rect.width, y: rect.top + (1 - v.y) / 2 * rect.height, behind: v.z > 1};
  }

  // Soft bounds: the translation the target may make toward (dx, dz), with friction past the edges.
  function boundedShift(dx, dz, raw) {
    const b = settings.bounds;
    if (!b) return {x: dx, z: dz};
    if (raw) {
      raw.x += dx;
      raw.z += dz;
      const m = settings.boundsMargin;
      return {x: rubberBand(raw.x, b.minX, b.maxX, m) - target.x, z: rubberBand(raw.z, b.minZ, b.maxZ, m) - target.z};
    }
    const nx = target.x + dx, nz = target.z + dz;
    const fx = nx < b.minX || nx > b.maxX ? 0.25 : 1, fz = nz < b.minZ || nz > b.maxZ ? 0.25 : 1;
    return {x: dx * fx, z: dz * fz};
  }

  // ------------------------------------------------------------------------------------------ a camera on a tripod

  // Stand at a point and look in any direction through any lens, as a photographer does: `position` {x, y, z} in
  // scene metres, `heading` (clockwise from north), `tilt` (above the horizon, negative looks down) and `roll`
  // (the camera leans clockwise) in radians, `fov` the vertical angle of view in degrees. The limits of the map view
  // (nearest distance, no look above the horizon, no roll, collisions, bounds) do not hold here. Dragging turns the
  // head, the wheel and + / - change the lens, WASD walk, Page Up / Page Down rise and sink. Escape or any flight leaves.
  const LENS = [2, 110];
  const EYE = 0.4;                  // the lowest a held camera stands above the terrain, metres
  const RETURN = {distance: 400, polar: MathUtils.degToRad(50)};   // the map view that release() returns to
  function setLens(fov) {
    camera.fov = MathUtils.clamp(fov, LENS[0], LENS[1]);
    camera.updateProjectionMatrix();
    changed = true;
  }
  // The target is the ground point in the middle of the picture, or a point ahead when the sky is there: streaming,
  // haze and shadows read it.
  function aim({x, y, z}) {
    const ground = settings.groundHeight(x, z), position = {x, y: Math.max(y, ground + EYE), z};
    const forward = offsetFrom(-1, azimuth, polar);
    const hit = groundHit(position, forward, settings.groundHeight, {maxDistance: 3000, startHeight: ground});
    distance = MathUtils.clamp(hit && !hit.clamped ? hit.distance : 600, 5, 3000);
    target.set(position.x + forward.x * distance, position.y + forward.y * distance, position.z + forward.z * distance);
    writeCamera();
  }
  function hold({position, heading = 0, tilt = 0, roll = 0, fov = camera.fov}) {
    cancelMotion();
    pressed.clear();
    held = {roll, fov: held?.fov ?? camera.fov};
    azimuth = -heading;
    polar = Math.PI / 2 + tilt;
    clampLimits();
    setLens(fov);
    aim({x: position.x, y: position.y, z: position.z});
    rig.dispatchEvent({type: 'hold', held: true});
  }
  // Leave for the map view, centred on the ground where the photographer stood and turned the same way. A flight
  // (`place` false) sets its own pose.
  function release(place = true) {
    if (!held) return;
    const {fov} = held;
    held = null;
    camera.fov = fov;
    camera.updateProjectionMatrix();
    if (place) {
      const {x, z} = camera.position;
      target.set(x, settings.groundHeight(x, z), z);
      ({distance, polar} = RETURN);
      clampLimits();
      writeCamera();
      resolve();
    }
    rig.dispatchEvent({type: 'hold', held: false});
  }
  function heldPose() {
    if (!held) return null;
    return {position: {x: camera.position.x, y: camera.position.y, z: camera.position.z}, heading: -azimuth, tilt: polar - Math.PI / 2, roll: held.roll, fov: camera.fov};
  }
  function heldKeys(dt) {
    if (!pressed.size || !rig.enabled) return;
    const has = name => KEYS[name].some(code => pressed.has(code));
    const axis = (up, down) => (has(up) ? 1 : 0) - (has(down) ? 1 : 0);
    const forward = axis('forward', 'back'), strafe = axis('right', 'left');
    const rise = (pressed.has('PageUp') ? 1 : 0) - (pressed.has('PageDown') ? 1 : 0);
    const slow = camera.fov / held.fov;   // a long lens turns in small steps
    const lens = axis('zoomOut', 'zoomIn');
    if (lens) setLens(camera.fov * Math.exp(lens * dt));
    azimuth -= axis('rotateRight', 'rotateLeft') * 0.8 * slow * dt;
    polar += axis('tiltUp', 'tiltDown') * 0.6 * slow * dt;
    clampLimits();
    const step = 12 * dt / Math.max(1, Math.hypot(forward, strafe)), sin = Math.sin(azimuth), cos = Math.cos(azimuth);
    aim({x: camera.position.x + (-sin * forward + cos * strafe) * step, y: camera.position.y + rise * 6 * dt, z: camera.position.z + (-cos * forward - sin * strafe) * step});
    input('look', 'keys');
  }

  function cancelMotion() {
    if (flight) { const done = flight.resolve; flight = null; done(false); }
    zoom = null;
    inertia = null;
  }
  function input(kind, detail) {
    rig.dispatchEvent({type: 'input', kind, detail});
  }

  // ------------------------------------------------------------------------------------------ zoom

  // Zoom by `factor` (< 1 closer) toward a client position (the screen centre without one). Damped; the
  // anchor stays under the cursor in every frame of the settle.
  function zoomAt(factor, clientX, clientY, instant = false) {
    if (flight) cancelMotion();
    inertia = null;
    let anchor = null;
    if (clientX != null) {
      const hit = groundAt(clientX, clientY);
      if (hit && !hit.clamped) anchor = {point: new Vector3(hit.x, hit.y, hit.z), clientX, clientY};
    }
    const base = zoom ? zoom.goal : distance;
    const goal = MathUtils.clamp(base * factor, rig.minDistance, rig.maxDistance);
    if (manualTilt && (goal > manualTiltDistance * 2 || goal < manualTiltDistance / 2)) manualTilt = false;
    zoom = {goal, anchor};
    if (instant || settings.reducedMotion) stepZoom(1);
  }
  function stepZoom(share) {
    if (!zoom) return;
    const previous = snapshot();
    const anchorBefore = zoom.anchor;
    const next = Math.exp(Math.log(distance) + (Math.log(zoom.goal) - Math.log(distance)) * share);
    distance = MathUtils.clamp(next, rig.minDistance, rig.maxDistance);
    if (settings.autoTilt && !manualTilt) {
      const want = tiltForDistance(distance, settings.strategicDistance);
      polar += (want - polar) * share;
    }
    clampLimits();
    writeCamera();
    if (anchorBefore) {
      const shift = anchorShift(anchorBefore.point, anchorBefore.clientX, anchorBefore.clientY);
      if (shift) {
        const s = boundedShift(shift.x, shift.z, null);
        translate(s.x, s.z);
      }
    }
    // A zoom that would put the camera into a building stops in front of it; terrain lifts the rig.
    if (!resolve(previous)) {
      zoom = null;
      reground();
      return;
    }
    zoom.frames = (zoom.frames ?? 0) + 1;
    const settled = Math.abs(Math.log(distance) - Math.log(zoom.goal)) < 1e-4 &&
      (!settings.autoTilt || manualTilt || Math.abs(polar - tiltForDistance(distance, settings.strategicDistance)) < 1e-3);
    if (settled || zoom.frames > 240) {
      zoom = null;
      reground();
    }
  }

  // ------------------------------------------------------------------------------------------ flights

  function poseNow() {
    return {target: {x: target.x, y: target.y, z: target.z}, distance, azimuth, polar};
  }
  // Fly to {target: {x, y, z}, distance, azimuth, polar}; missing fields keep their present value. Resolves
  // true when the flight lands, false when input or another move interrupted it.
  function flyTo(pose, {instant = false, duration} = {}) {
    cancelMotion();
    release(false);
    const from = poseNow();
    const goal = {...from.target, ...(pose.target ?? {})};
    // Programmatic moves land inside the camera bounds.
    const inside = clampToBounds(goal, settings.bounds);
    const to = {
      target: {x: inside.x, y: goal.y, z: inside.z},
      distance: MathUtils.clamp(pose.distance ?? from.distance, rig.minDistance, rig.maxDistance),
      azimuth: pose.azimuth ?? from.azimuth,
      polar: MathUtils.clamp(pose.polar ?? from.polar, Math.max(1e-6, rig.minPolarAngle), Math.min(Math.PI - 1e-6, rig.maxPolarAngle)),
    };
    if (instant || settings.reducedMotion) {
      apply(to);
      return Promise.resolve(true);
    }
    const plan = planFlight(from, to);
    return new Promise(resolve => {
      flight = {plan, start: null, duration: duration ?? plan.duration, resolve, to};
      changed = true;
    });
  }
  function apply(pose) {
    target.set(pose.target.x, pose.target.y, pose.target.z);
    distance = pose.distance;
    azimuth = pose.azimuth;
    polar = pose.polar;
    writeCamera();
  }
  // A camera position and look-at point, as the presets give them.
  function moveTo(position, lookAt, opts) {
    const s = sphericalOf({x: position.x - lookAt.x, y: position.y - lookAt.y, z: position.z - lookAt.z});
    return flyTo({target: {x: lookAt.x, y: lookAt.y, z: lookAt.z}, ...s}, opts);
  }

  // ------------------------------------------------------------------------------------------ update

  rig.update = function update() {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const dt = lastTime == null ? 1 / 60 : MathUtils.clamp((now - lastTime) / 1000, 0, 0.1);
    lastTime = now;
    // Direct writes to camera.position or target since the last update: adopt them (OrbitControls semantics).
    if (!camera.position.equals(lastPosition) || !target.equals(lastTarget)) {
      if (gesture || flight || zoom || inertia) {
        if (flight) { const done = flight.resolve; flight = null; done(false); }
        zoom = null; inertia = null;
      }
      release(false);
      readCamera();
      clampLimits();
      writeCamera();
    }
    if (flight) {
      if (flight.start == null) flight.start = now;
      const t = Math.min(1, (now - flight.start) / 1000 / flight.duration);
      const pose = t >= 1 ? flight.to : flight.plan.at(t);
      apply(pose);
      resolve();
      if (t >= 1) { const done = flight.resolve; flight = null; done(true); }
    }
    if (zoom) stepZoom(approach(dt, settings.settle));
    if (inertia) {
      const decay = Math.pow(0.05, dt / settings.inertia);
      const s = boundedShift(inertia.vx * dt, inertia.vz * dt, null);
      const made = moveBy(s.x, s.z);
      inertia.vx *= decay * (made.x === s.x ? 1 : 0);
      inertia.vz *= decay * (made.z === s.z ? 1 : 0);
      if (Math.hypot(inertia.vx, inertia.vz) < distance * 0.02) { inertia = null; reground(); }
    }
    if (held) heldKeys(dt);
    else keyboardStep(dt);
    // Roofs can arrive after the camera stopped (tiles stream in): check a few times a second while idle.
    if (settings.collide && !held && !gesture && !flight && now - lastCollideCheck > 250) {
      lastCollideCheck = now;
      const before = camera.position.y;
      resolve();
      if (camera.position.y !== before) reground();
    }
    // Spring back inside the bounds when nothing holds the camera outside.
    const b = settings.bounds;
    if (b && !held && !gesture && !flight) {
      const inside = clampToBounds(target, b);
      const dx = inside.x - target.x, dz = inside.z - target.z;
      if (dx || dz) {
        const share = Math.hypot(dx, dz) < 0.05 ? 1 : approach(dt, 0.35);
        translate(dx * share, dz * share);
      }
    }
    if (changed || !camera.quaternion.equals(lastQuaternion)) {
      changed = false;
      lastQuaternion.copy(camera.quaternion);
      rig.dispatchEvent({type: 'change'});
      return true;
    }
    return false;
  };

  function keyboardStep(dt) {
    if (!pressed.size || !rig.enabled) return;
    const has = name => KEYS[name].some(code => pressed.has(code));
    const forward = (has('forward') ? 1 : 0) - (has('back') ? 1 : 0);
    const strafe = (has('right') ? 1 : 0) - (has('left') ? 1 : 0);
    if (forward || strafe) {
      const speed = settings.keySpeed * Math.max(distance, 20) * dt;
      // Forward is the horizontal view direction: from the camera toward the target.
      const fx = -Math.sin(azimuth), fz = -Math.cos(azimuth);
      const rx = -fz, rz = fx;
      const len = Math.hypot(forward, strafe);
      const s = boundedShift((fx * forward + rx * strafe) / len * speed, (fz * forward + rz * strafe) / len * speed, null);
      moveBy(s.x, s.z);
      reground();
      input('move', 'keys');
    }
    const turn = (has('rotateRight') ? 1 : 0) - (has('rotateLeft') ? 1 : 0);
    const tilt = (has('tiltUp') ? 1 : 0) - (has('tiltDown') ? 1 : 0);
    if (turn || tilt) {
      const previous = snapshot();
      azimuth += turn * 1.4 * dt;
      if (tilt) {
        polar += tilt * 0.9 * dt;
        manualTilt = true;
        manualTiltDistance = distance;
      }
      clampLimits();
      writeCamera();
      resolve(previous);
      input(turn ? 'rotate' : 'tilt', 'keys');
    }
    const zoomKey = (has('zoomOut') ? 1 : 0) - (has('zoomIn') ? 1 : 0);
    if (zoomKey) {
      const previous = snapshot();
      distance = MathUtils.clamp(distance * Math.exp(zoomKey * 1.6 * dt), rig.minDistance, rig.maxDistance);
      if (settings.autoTilt && !manualTilt) polar += (tiltForDistance(distance, settings.strategicDistance) - polar) * approach(dt);
      clampLimits();
      writeCamera();
      resolve(previous);
      input('zoom', 'keys');
    }
  }

  // ------------------------------------------------------------------------------------------ pointer input

  function onPointerDown(event) {
    if (!rig.enabled) return;
    if (event.pointerType === 'mouse' && ![0, 1, 2].includes(event.button)) return;
    pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
    domElement.setPointerCapture?.(event.pointerId);
    cancelMotion();
    if (pointers.size === 1) {
      const orbit = event.button === 1 || (event.button === 0 && (event.altKey || event.shiftKey));
      startGesture(orbit ? 'orbit' : 'pan', event.clientX, event.clientY);
    } else if (pointers.size === 2) {
      startTwoFinger();
    }
  }
  function startGesture(kind, clientX, clientY) {
    gesture = {kind, lastX: clientX, lastY: clientY, samples: [], moved: 0};
    if (kind === 'pan') {
      const hit = groundAt(clientX, clientY);
      gesture.anchor = hit ? new Vector3(hit.x, hit.y, hit.z) : null;
      gesture.raw = {x: target.x, z: target.z};
    }
  }
  function startTwoFinger() {
    const [a, b] = [...pointers.values()];
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    const hit = groundAt(cx, cy);
    gesture = {kind: 'pinch', anchor: hit ? new Vector3(hit.x, hit.y, hit.z) : null,
      span: Math.hypot(a.x - b.x, a.y - b.y), angle: Math.atan2(b.y - a.y, b.x - a.x), cy, raw: {x: target.x, z: target.z}, samples: [], moved: 0};
  }
  // Cost of pointer moves (check-camera.mjs reads it through stats()): count, total and worst milliseconds.
  const moveStats = {events: 0, totalMs: 0, worstMs: 0};
  function onPointerMove(event) {
    if (!pointers.has(event.pointerId) || !gesture) return;
    const started = performance.now();
    pointerMove(event);
    const spent = performance.now() - started;
    moveStats.events++;
    moveStats.totalMs += spent;
    moveStats.worstMs = Math.max(moveStats.worstMs, spent);
  }
  function pointerMove(event) {
    pointers.set(event.pointerId, {x: event.clientX, y: event.clientY});
    if (gesture.kind === 'pinch' && pointers.size >= 2) return held ? pinchLens() : pinchMove();
    const dx = event.clientX - gesture.lastX, dy = event.clientY - gesture.lastY;
    gesture.lastX = event.clientX;
    gesture.lastY = event.clientY;
    gesture.moved += Math.hypot(dx, dy);
    if (held) {
      const turn = MathUtils.degToRad(camera.fov) / domElement.getBoundingClientRect().height;   // the picture follows the hand
      azimuth += dx * turn;
      polar += dy * turn;
      clampLimits();
      aim(camera.position.clone());
      input('look', 'drag');
      return;
    }
    if (gesture.kind === 'pan') {
      if (!gesture.anchor) return;
      const shift = anchorShift(gesture.anchor, event.clientX, event.clientY);
      if (!shift) return;
      const s = boundedShift(shift.x, shift.z, gesture.raw);
      const made = moveBy(s.x, s.z);
      // A blocked share of the drag is not owed to the rubber band either.
      gesture.raw.x -= s.x - made.x;
      gesture.raw.z -= s.z - made.z;
      const now = performance.now();
      gesture.samples.push({t: now, x: made.x, z: made.z});
      while (gesture.samples.length && now - gesture.samples[0].t > 90) gesture.samples.shift();
      if (gesture.moved > 4) input('move', 'drag');
    } else {
      const rect = domElement.getBoundingClientRect();
      const previous = snapshot();
      azimuth -= dx / rect.height * Math.PI * 1.2;
      polar -= dy / rect.height * Math.PI * 0.8;
      if (dy) { manualTilt = true; manualTiltDistance = distance; }
      clampLimits();
      writeCamera();
      resolve(previous);
      input(Math.abs(dx) >= Math.abs(dy) ? 'rotate' : 'tilt', 'drag');
    }
  }
  function pinchLens() {
    const [a, b] = [...pointers.values()];
    const span = Math.hypot(a.x - b.x, a.y - b.y);
    if (gesture.span > 0 && span > 0) setLens(camera.fov * gesture.span / span);
    gesture.span = span;
    input('look', 'pinch');
  }
  function pinchMove() {
    const [a, b] = [...pointers.values()];
    const span = Math.hypot(a.x - b.x, a.y - b.y), angle = Math.atan2(b.y - a.y, b.x - a.x);
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    const previous = snapshot();
    if (gesture.span > 0 && span > 0) {
      distance = MathUtils.clamp(distance * gesture.span / span, rig.minDistance, rig.maxDistance);
      if (settings.autoTilt && !manualTilt) polar = tiltForDistance(distance, settings.strategicDistance);
      input('zoom', 'pinch');
    }
    azimuth -= shortestAngle(gesture.angle, angle);
    // Two fingers moving up or down together tilt.
    const rect = domElement.getBoundingClientRect();
    const lift = cy - gesture.cy;
    if (Math.abs(span - gesture.span) < 2 && Math.abs(lift) > 1) {
      polar -= lift / rect.height * Math.PI * 0.6;
      manualTilt = true;
      manualTiltDistance = distance;
    }
    clampLimits();
    writeCamera();
    if (gesture.anchor) {
      const shift = anchorShift(gesture.anchor, cx, cy);
      if (shift) { const s = boundedShift(shift.x, shift.z, gesture.raw); translate(s.x, s.z); }
    }
    resolve(previous);
    Object.assign(gesture, {span, angle, cy});
  }
  function onPointerUp(event) {
    if (!pointers.has(event.pointerId)) return;
    pointers.delete(event.pointerId);
    domElement.releasePointerCapture?.(event.pointerId);
    if (gesture?.kind === 'pan' && pointers.size === 0) {
      const samples = gesture.samples;
      const now = performance.now();
      if (samples.length > 1 && now - samples.at(-1).t < 50 && settings.inertia > 0 && !settings.reducedMotion) {
        const span = Math.max(16, now - samples[0].t) / 1000;
        const vx = samples.reduce((sum, s) => sum + s.x, 0) / span, vz = samples.reduce((sum, s) => sum + s.z, 0) / span;
        if (Math.hypot(vx, vz) > distance * 0.15) inertia = {vx, vz};
      }
    }
    if (pointers.size === 1) {
      const [p] = [...pointers.values()];
      startGesture('pan', p.x, p.y);
    } else if (pointers.size === 0) {
      gesture = null;
      changed = true;
      if (!inertia) reground();
    }
  }

  // ------------------------------------------------------------------------------------------ wheel, keys, double-click

  function onWheel(event) {
    if (!rig.enabled) return;
    event.preventDefault();
    const now = performance.now();
    const previous = now - wheelTime < 220 ? wheelKind : null;
    const kind = classifyWheel(event, settings.scroll, previous);
    wheelKind = kind;
    wheelTime = now;
    const scale = event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1;
    if (held) {
      setLens(camera.fov * zoomFactor(event.deltaY * scale, kind));
      input('look', 'wheel');
      return;
    }
    if (kind === 'scroll') {
      cancelMotion();
      const hit = groundAt(event.clientX, event.clientY);
      if (!hit || hit.clamped) return;
      // The content follows the fingers: the point under the cursor moves to the cursor minus the delta.
      const shift = anchorShift(new Vector3(hit.x, hit.y, hit.z), event.clientX - event.deltaX * scale, event.clientY - event.deltaY * scale);
      if (!shift) return;
      const s = boundedShift(shift.x, shift.z, null);
      moveBy(s.x, s.z);
      input('move', 'scroll');
      return;
    }
    zoomAt(zoomFactor(event.deltaY * scale, kind), event.clientX, event.clientY);
    input('zoom', kind);
  }
  function onKeyDown(event) {
    if (!rig.enabled || event.metaKey || event.ctrlKey || event.altKey || editable(event.target)) return;
    const code = event.code;
    if (held && (code === 'Escape' || code === 'PageUp' || code === 'PageDown')) {
      event.preventDefault();
      if (code === 'Escape') release();
      else pressed.add(code);
      return;
    }
    if (Object.values(KEYS).some(list => list.includes(code))) {
      if (code.startsWith('Arrow') && event.target?.closest?.('nav,select,[role=listbox]')) return;
      event.preventDefault();
      if (!pressed.has(code)) cancelMotion();
      pressed.add(code);
    } else if (code === 'KeyN') {
      flyTo({azimuth: 0});
      input('rotate', 'north');
    } else if (code === 'Home') {
      event.preventDefault();
      rig.dispatchEvent({type: 'home'});
    }
  }
  function onKeyUp(event) {
    pressed.delete(event.code);
  }
  function onBlur() {
    pressed.clear();
  }
  function onDoubleClick(event) {
    if (!rig.enabled) return;
    const hit = groundAt(event.clientX, event.clientY);
    if (!hit || hit.clamped) return;
    const goal = Math.max(rig.minDistance, distance * 0.4);
    const pose = {target: {x: hit.x, y: hit.y, z: hit.z}, distance: goal};
    if (settings.autoTilt && !manualTilt) pose.polar = tiltForDistance(goal, settings.strategicDistance);
    const inside = clampToBounds(pose.target, settings.bounds);
    pose.target.x = inside.x;
    pose.target.z = inside.z;
    flyTo(pose);
    input('focus', 'double-click');
  }
  const preventMenu = event => event.preventDefault();

  domElement.addEventListener('pointerdown', onPointerDown);
  domElement.addEventListener('pointermove', onPointerMove);
  domElement.addEventListener('pointerup', onPointerUp);
  domElement.addEventListener('pointercancel', onPointerUp);
  domElement.addEventListener('wheel', onWheel, {passive: false});
  domElement.addEventListener('dblclick', onDoubleClick);
  domElement.addEventListener('contextmenu', preventMenu);
  settings.keyboard?.addEventListener('keydown', onKeyDown);
  settings.keyboard?.addEventListener('keyup', onKeyUp);
  settings.keyboard?.addEventListener('blur', onBlur);

  // ------------------------------------------------------------------------------------------ public API

  Object.assign(rig, {
    getAzimuthalAngle: () => azimuth,
    getPolarAngle: () => polar,
    getDistance: () => distance,
    pose: poseNow,
    flightGoal: () => flight?.to ?? null,
    cancelMotion,
    flyTo,
    moveTo,
    hold,
    release: () => release(),
    held: heldPose,
    zoomBy: (factor, clientX, clientY, instant) => { if (held) setLens(camera.fov * factor); else zoomAt(factor, clientX, clientY, instant); input('zoom', 'button'); },
    groundAt,
    projectToClient,
    busy: () => Boolean(flight || zoom || inertia || gesture),
    // Promise that resolves when no flight, zoom settle or glide is running.
    async idle() {
      const until = performance.now() + 10000;
      while ((flight || zoom || inertia) && performance.now() < until) await new Promise(resolve => requestAnimationFrame(resolve));
    },
    configure(next) {
      Object.assign(settings, next);
      changed = true;
    },
    settings: () => ({...settings}),
    stats: () => ({...moveStats}),
    resetStats: () => Object.assign(moveStats, {events: 0, totalMs: 0, worstMs: 0}),
    dispose() {
      domElement.removeEventListener('pointerdown', onPointerDown);
      domElement.removeEventListener('pointermove', onPointerMove);
      domElement.removeEventListener('pointerup', onPointerUp);
      domElement.removeEventListener('pointercancel', onPointerUp);
      domElement.removeEventListener('wheel', onWheel);
      domElement.removeEventListener('dblclick', onDoubleClick);
      domElement.removeEventListener('contextmenu', preventMenu);
      settings.keyboard?.removeEventListener('keydown', onKeyDown);
      settings.keyboard?.removeEventListener('keyup', onKeyUp);
      settings.keyboard?.removeEventListener('blur', onBlur);
    },
  });
  readCamera();
  return rig;
}
