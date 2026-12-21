import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {CASCADE_LAYERS, createCascades, lightBasis, MOVING_LAYER, sliceSphere} from '../src/cascades.js';

function setup(options = {}) {
  const renderer = {shadowMap: {autoUpdate: false, needsUpdate: false}};
  const scene = new THREE.Scene();
  const cascades = createCascades(renderer, scene, {color: 0xfff6ea, intensity: 2.13}, options);
  const camera = new THREE.PerspectiveCamera(42, 1360 / 840, 1, 20000);
  camera.position.set(120, 180, 260);
  camera.lookAt(0, 0, 0);
  cascades.setSun(new THREE.Vector3(-0.65, 0.9, -0.38));
  return {renderer, scene, cascades, camera};
}

// Simulates the renderer clearing the flags after a shadow pass.
function frame({renderer, cascades, camera}, trafficTick = false) {
  cascades.update(camera, trafficTick);
  for (const light of cascades.lights) light.shadow.needsUpdate = false;
  renderer.shadowMap.needsUpdate = false;
  return cascades.stats();
}

test('a busy road frame can reuse a covered slice only once, without changing its resolution', () => {
  const s = setup();
  settle(s);
  const before = s.cascades.stats().cascades[0];
  const {u} = lightBasis({x: -0.65, y: 0.9, z: -0.38});
  s.camera.position.addScaledVector(u, 17);
  const busy = frame(s, true);
  assert.deepEqual(busy.rendered, []);
  assert.equal(busy.pending, 1);
  assert.deepEqual(busy.cascades[0].origin, before.origin);
  const next = frame(s, true);
  assert.deepEqual(next.rendered, [0]);
  assert.equal(next.cascades[0].texel, before.texel);
  assert.equal(next.pending, 0);
});

test('a road tick never defers changed contents or an exposed frustum corner', () => {
  const s = setup();
  settle(s);
  s.cascades.invalidate(1);
  assert.deepEqual(frame(s, true).rendered, [1]);
  s.camera.position.x += 120;
  const f = frame(s, true);
  assert.deepEqual(f.rendered, [0]);
  assert.ok(f.reasons[0].includes('move'));
});

// Runs frames until no cascade is pending; returns the cascades rendered per frame.
function settle(s, limit = 12) {
  const frames = [];
  do frames.push(frame(s).rendered); while (s.cascades.pending() && frames.length < limit);
  return frames;
}

test('slice spheres contain the frustum slice corners', () => {
  const k = Math.hypot(Math.tan(21 * Math.PI / 180), Math.tan(21 * Math.PI / 180) * 1.62);
  for (const [n, f] of [[1, 150], [150, 700], [700, 3000], [1, 3]]) {
    const {centre, radius} = sliceSphere(k, n, f);
    for (const d of [n, f]) assert.ok(Math.hypot(d - centre, d * k) <= radius + 1e-9);
  }
});

test('light basis is right-handed and matches the shadow camera axes', () => {
  const {u, v, w} = lightBasis({x: -0.65, y: 0.9, z: -0.38});
  assert.ok(new THREE.Vector3().crossVectors(u, v).distanceTo(w) < 1e-12);
  const camera = new THREE.OrthographicCamera();
  camera.up.copy(v);
  camera.position.copy(w);
  camera.lookAt(0, 0, 0);
  camera.updateMatrix();
  const x = new THREE.Vector3().setFromMatrixColumn(camera.matrix, 0);
  assert.ok(x.distanceTo(u) < 1e-9);
});

test('texel sizes and per-cascade bias follow the splits', () => {
  const s = setup();
  settle(s);
  const stats = s.cascades.stats();
  const texels = stats.cascades.map(c => c.texel);
  assert.ok(texels[0] < 0.15, `near texel ${texels[0]}`);
  assert.ok(texels[0] < texels[1] && texels[1] < texels[2]);
  for (const c of stats.cascades) assert.ok(Math.abs(c.normalBias - 2 * c.texel) < 1e-12);
  assert.deepEqual(stats.cascades.map(c => c.far), [150, 700, 3000]);
});

test('static camera: after load the cascades render one per frame, nearest first, then zero shadow renders', () => {
  const s = setup();
  assert.deepEqual(settle(s), [[0], [1], [2]]);
  assert.equal(s.renderer.shadowMap.needsUpdate, false);
  for (let i = 0; i < 50; i++) assert.deepEqual(frame(s).rendered, []);
  assert.equal(s.cascades.stats().totalRenders, 3);
  assert.equal(s.cascades.pending(), 0);
});

test('sub-texel camera moves do not move any snapped origin', () => {
  const s = setup({slack: 0});
  settle(s);
  const before = s.cascades.stats().cascades.map(c => c.origin);
  const texel = s.cascades.stats().cascades[0].texel;
  // Small enough that even cascade 0 (no slack here) keeps its origin: < half a texel in total.
  for (let i = 0; i < 6; i++) {
    s.camera.position.x += texel * 0.05;
    s.camera.position.z -= texel * 0.03;
    s.camera.updateMatrixWorld();
    const stats = frame(s);
    assert.deepEqual(stats.rendered, [], `frame ${i}`);
  }
  assert.deepEqual(s.cascades.stats().cascades.map(c => c.origin), before);
});

test('larger moves re-render only the cascades whose core was left; origins stay on the texel grid', () => {
  const s = setup();
  settle(s);
  const stats0 = s.cascades.stats();
  // 20 m: outside cascade 0's 10% slack (~11 m) but inside the far cascades' slack.
  s.camera.position.x += 20;
  const moved = frame(s);
  assert.deepEqual(moved.rendered, [0]);
  assert.deepEqual(moved.reasons[0], ['move']);
  const c0 = moved.cascades[0];
  for (const key of ['u', 'v']) {
    const cells = c0.origin[key] / c0.texel;
    assert.ok(Math.abs(cells - Math.round(cells)) < 1e-6, `${key} on grid`);
  }
  assert.deepEqual(moved.cascades[2].origin, stats0.cascades[2].origin);
});

test('a sun step refreshes one cascade per frame, nearest first', () => {
  const s = setup();
  settle(s);
  const basis = lightBasis({x: -0.65, y: 0.9, z: -0.38});
  // Rotate the sun by 0.5° of azimuth (0.32° of arc at 50° elevation).
  const turned = new THREE.Vector3(-0.65, 0.9, -0.38).applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.5 * Math.PI / 180);
  s.cascades.setSun(turned);
  assert.ok(basis.w.angleTo(turned.clone().normalize()) > 0.25 * Math.PI / 180);
  assert.deepEqual(frame(s).rendered, [0]);
  assert.deepEqual(frame(s).rendered, [1]);
  assert.deepEqual(frame(s).rendered, [2]);
  assert.deepEqual(frame(s).rendered, []);
  // Below the step: nothing.
  s.cascades.setSun(turned.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.1 * Math.PI / 180));
  assert.deepEqual(frame(s).rendered, []);
});

test('a camera move during a sun step: the re-centring cascade adopts the new sun; still one cascade per frame', () => {
  const s = setup();
  settle(s);
  s.cascades.setSun(new THREE.Vector3(-0.65, 0.9, -0.38).applyAxisAngle(new THREE.Vector3(0, 1, 0), 0.01));
  s.camera.position.x += 20; // cascade 0 must re-centre anyway
  const f = frame(s);
  assert.deepEqual(f.rendered, [0]);
  assert.ok(f.reasons[0].includes('sun') && f.cascades[0].sunCurrent);
  assert.deepEqual(settle(s), [[1], [2]]);
  assert.deepEqual(frame(s).rendered, []);
});

test('sun below the horizon: light off, no shadow work; refresh resumes at sunrise', () => {
  const s = setup();
  settle(s);
  s.cascades.setSun({x: 0, y: -0.3, z: 1});
  for (let i = 0; i < 5; i++) assert.deepEqual(frame(s).rendered, []);
  assert.equal(s.cascades.stats().sunVisible, false);
  s.cascades.setSun({x: 1, y: 0.05, z: 0});
  assert.deepEqual(frame(s).rendered, [0]);
});

test('invalidate, invalidateBox and moving content', () => {
  const s = setup();
  settle(s);
  s.cascades.invalidate(1);
  assert.deepEqual(frame(s).rendered, [1]);
  s.cascades.invalidate('all');
  assert.deepEqual(settle(s), [[0], [1], [2]]);
  // A tile 1.5 km away from the view centre only touches the far cascade.
  s.cascades.invalidateBox(new THREE.Box3(new THREE.Vector3(-1700, 0, -1700), new THREE.Vector3(-1500, 40, -1500)));
  assert.deepEqual(frame(s).rendered, [2]);
  s.cascades.setMoving(true);
  for (let i = 0; i < 3; i++) assert.deepEqual(frame(s).rendered, [0]);
  s.cascades.setMoving(false);
  assert.deepEqual(frame(s).rendered, [0], 'one more render clears the last vehicle shadows');
  assert.deepEqual(frame(s).rendered, []);
  // Only cascade 0's shadow camera sees the moving layer.
  const layer = s.cascades.layer;
  const probe = new THREE.Layers();
  probe.set(layer);
  assert.deepEqual(s.cascades.lights.map(l => l.shadow.camera.layers.test(probe)), [true, false, false]);
  assert.equal(layer, MOVING_LAYER);
});

test('lighting is carried by cascade 0 only and follows the true sun', () => {
  const s = setup();
  assert.deepEqual(s.cascades.lights.map(l => l.intensity), [2.13, 0, 0]);
  s.cascades.setLight({intensity: 1.5, color: 0xff0000});
  assert.equal(s.cascades.lights[0].intensity, 1.5);
  s.cascades.setSun({x: 0, y: 1, z: 1});
  assert.ok(s.cascades.lights[0].position.clone().normalize().distanceTo(new THREE.Vector3(0, 1, 1).normalize()) < 1e-9);
});

test('shader chunk is patched once for the cascade count', () => {
  const chunk = THREE.ShaderChunk.lights_fragment_begin;
  assert.match(chunk, /NUM_DIR_LIGHT_SHADOWS >= 3/);
  assert.match(chunk, /for \( int i = 3; i < NUM_DIR_LIGHTS; i \+\+ \)/);
  assert.throws(() => createCascades({shadowMap: {}}, new THREE.Scene(), {}, {splits: [100, 400]}));
});

test('a long camera jump spreads re-centring over frames: one cascade per frame, nearest first', () => {
  const s = setup();
  settle(s);
  s.camera.position.x += 2500;
  s.camera.updateMatrixWorld();
  assert.deepEqual(settle(s), [[0], [1], [2]]);
  assert.deepEqual(frame(s).rendered, []);
});

test('clip planes moved by tile streaming do not refit or re-render the cascades', () => {
  const s = setup();
  settle(s);
  for (const [near, far] of [[0.3, 2400], [2, 9000], [1, 20000]]) {
    Object.assign(s.camera, {near, far});
    s.camera.updateProjectionMatrix();
    assert.deepEqual(frame(s).rendered, []);
  }
});

test('layersPerCascade renders each cascade with its own caster layers in the view camera mask', () => {
  const calls = [];
  const renderer = {shadowMap: {autoUpdate: false, needsUpdate: false,
    render(lights, scene, camera) { calls.push({lights: lights.map(l => l.name), mask: camera.layers.mask, needs: this.needsUpdate}); }}};
  const scene = new THREE.Scene();
  const cascades = createCascades(renderer, scene, {}, {layersPerCascade: [[3, 4], [3, 4], [5]]});
  const camera = new THREE.PerspectiveCamera();
  camera.layers.enable(2);
  camera.layers.enable(3);
  const before = camera.layers.mask;
  for (const light of cascades.lights) light.shadow.needsUpdate = true;
  renderer.shadowMap.needsUpdate = true;
  renderer.shadowMap.render(cascades.lights, scene, camera);
  assert.deepEqual(calls.map(c => c.lights), [['sun-cascade-0'], ['sun-cascade-1'], ['sun-cascade-2']]);
  // Layer 0 stays; 3/4 for cascades 0-1, 5 for cascade 2; moving layer 2 for cascade 0 only; and each
  // cascade's own CASCADE_LAYERS entry (7, 8, 9).
  assert.deepEqual(calls.map(c => c.mask), [0b11101 | 1 << 7, 0b11001 | 1 << 8, 0b100001 | 1 << 9]);
  assert.ok(calls.every(c => c.needs));
  assert.equal(camera.layers.mask, before);
  // A group whose lights need no update is skipped.
  calls.length = 0;
  cascades.lights[2].shadow.needsUpdate = false;
  cascades.lights[0].shadow.needsUpdate = cascades.lights[1].shadow.needsUpdate = true;
  renderer.shadowMap.render(cascades.lights, scene, camera);
  assert.equal(calls.length, 2);
  cascades.dispose();
});

test('by default moving content (layer 2) casts into cascade 0 only', () => {
  const calls = [];
  const renderer = {shadowMap: {autoUpdate: false, needsUpdate: true,
    render(lights, scene, camera) { calls.push({lights: lights.map(l => l.name), mask: camera.layers.mask}); }}};
  const cascades = createCascades(renderer, new THREE.Scene(), {});
  const camera = new THREE.PerspectiveCamera();
  camera.layers.enable(cascades.layer);
  for (const light of cascades.lights) light.shadow.needsUpdate = true;
  renderer.shadowMap.render(cascades.lights, new THREE.Scene(), camera);
  assert.deepEqual(calls, [{lights: ['sun-cascade-0'], mask: 0b101 | 1 << 7}, {lights: ['sun-cascade-1'], mask: 0b1 | 1 << 8},
    {lights: ['sun-cascade-2'], mask: 0b1 | 1 << 9}]);
  assert.equal(camera.layers.mask, 0b101);
  // Hooks run before each cascade that renders, with that cascade's shadow camera.
  const seen = [];
  cascades.group.userData.beforeCascade.add((i, shadowCamera) => seen.push([i, shadowCamera === cascades.lights[i].shadow.camera]));
  for (const light of cascades.lights) light.shadow.needsUpdate = false;
  cascades.lights[1].shadow.needsUpdate = true;
  renderer.shadowMap.needsUpdate = true;
  renderer.shadowMap.render(cascades.lights, new THREE.Scene(), camera);
  assert.deepEqual(seen, [[1, true]]);
  cascades.dispose();
});

// Scheduling (docs/PERFORMANCE.md section 11, R2).

test('a queued cascade keeps its old origin and map until it renders; one cascade per frame under contention', () => {
  const s = setup();
  settle(s);
  const before = s.cascades.stats().cascades.map(c => c.origin);
  s.cascades.invalidate('all');
  s.camera.position.x += 2500;
  s.camera.updateMatrixWorld();
  const first = frame(s);
  assert.deepEqual(first.rendered, [0]);
  // Cascades 1 and 2 are queued: their boxes have not moved, so their maps and matrices still agree.
  assert.deepEqual(first.cascades.slice(1).map(c => c.origin), before.slice(1));
  assert.equal(s.cascades.pending(), 2);
  assert.deepEqual(settle(s), [[1], [2]]);
  assert.notDeepEqual(s.cascades.stats().cascades[2].origin, before[2]);
});

test('continuous camera travel: never more than one cascade per frame, no request waits longer than two frames', () => {
  const s = setup();
  settle(s);
  let total = 0;
  for (let i = 0; i < 200; i++) {
    s.camera.position.x += 9; // fast enough that cascade 0 re-centres every few frames
    if (i % 7 === 0) s.cascades.invalidate('all'); // tiles arriving
    s.camera.updateMatrixWorld();
    const f = frame(s);
    assert.ok(f.rendered.length <= 1, `frame ${i}: ${f.rendered}`);
    for (const c of f.cascades) assert.ok(c.waiting <= 2, `frame ${i}, cascade ${c.index} waited ${c.waiting}`);
    total += f.rendered.length;
  }
  assert.ok(total > 60);
  settle(s);
  for (let i = 0; i < 10; i++) assert.deepEqual(frame(s).rendered, [], 'static camera: zero shadow work');
});

test('a re-centring that is no longer needed when its turn comes is dropped', () => {
  const s = setup();
  settle(s);
  s.cascades.invalidate(0);
  s.cascades.invalidate(2);
  assert.deepEqual(frame(s).rendered, [0]);
  s.camera.position.x += 150; // cascades 0 and 1 leave their cores; cascade 2 has the older request
  s.camera.updateMatrixWorld();
  const f = frame(s);
  assert.deepEqual(f.rendered, [2]);
  assert.ok(s.cascades.pending() >= 1, 'cascade 0 queued a re-centring');
  s.camera.position.x -= 150; // back inside: both queued re-centrings are dropped
  s.camera.updateMatrixWorld();
  assert.deepEqual(settle(s), [[]]);
});

test('static camera ends with the same boxes whether the refresh was staggered or not', () => {
  const staggered = setup();
  settle(staggered);
  // A preset jump (beyond every cascade's slack), as screenshots and view buttons do.
  staggered.camera.position.set(6900, 160, -4300);
  staggered.camera.lookAt(6700, 0, -4500);
  staggered.camera.updateMatrixWorld();
  settle(staggered);
  const fresh = setup();
  fresh.camera.position.copy(staggered.camera.position);
  fresh.camera.quaternion.copy(staggered.camera.quaternion);
  fresh.camera.updateMatrixWorld();
  settle(fresh);
  const pose = x => x.cascades.lights.map(l => l.shadow.camera.matrixWorld.toArray().map(v => Math.round(v * 1e6)));
  assert.deepEqual(pose(staggered), pose(fresh));
});

test('a viewport change refits all cascades over three frames; queued ones keep their old projection', () => {
  const s = setup();
  settle(s);
  const right = s.cascades.lights.map(l => l.shadow.camera.right);
  s.camera.aspect = 0.6;
  s.camera.updateProjectionMatrix();
  assert.deepEqual(frame(s).rendered, [0]);
  assert.notEqual(s.cascades.lights[0].shadow.camera.right, right[0]);
  assert.deepEqual(s.cascades.lights.slice(1).map(l => l.shadow.camera.right), right.slice(1));
  assert.deepEqual(settle(s), [[1], [2]]);
});

test('moving content: cascade 0 every frame takes the slot; other requests still render within two frames', () => {
  const s = setup();
  settle(s);
  s.cascades.setMoving(true);
  s.cascades.invalidate('all');
  const seen = [];
  for (let i = 0; i < 4; i++) seen.push(frame(s).rendered);
  // Cascade 0 every frame; cascades 1 and 2 wait two frames, then render one per frame after it.
  assert.deepEqual(seen, [[0], [0], [0, 1], [0, 2]]);
});

// Scheduled transit (section 11, R4): cascades 0 and 1.

function lightPoint(s, a, b) {
  const stats = s.cascades.stats();
  const {u, v, w} = lightBasis({x: -0.65, y: 0.9, z: -0.38});
  // Put the point on the ground plane (y = 0) along the light direction.
  const p = u.clone().multiplyScalar(a).addScaledVector(v, b);
  return {p: p.addScaledVector(w, -p.y / w.y), stats};
}

test('transit: real meshes cast into cascade 0 only; cascade 1 gets one box stand-in per body section', () => {
  const s = setup();
  settle(s);
  const probe = layer => { const l = new THREE.Layers(); l.set(layer); return s.cascades.lights.map(x => x.shadow.camera.layers.test(l)); };
  assert.deepEqual(probe(MOVING_LAYER), [true, false, false]);
  assert.equal(s.cascades.group.getObjectByName('transit shadow stand-ins'), undefined, 'no mesh before transit');
  // An articulated bus: two sections, yaw 30 degrees (dx = cos, dz = -sin as transit-footprints.js).
  const yaw = Math.PI / 6;
  const sections = [{x: 100, y: 2, z: -40, dx: Math.cos(yaw), dz: -Math.sin(yaw), length: 10, width: 2.55},
    {x: 92, y: 2, z: -35, dx: Math.cos(yaw), dz: -Math.sin(yaw), length: 8, width: 2.55}];
  assert.equal(s.cascades.setTransit(sections), true);
  const mesh = s.cascades.group.getObjectByName('transit shadow stand-ins');
  assert.equal(mesh.count, 2);
  assert.ok(mesh.castShadow && !mesh.receiveShadow);
  // Only cascade 1's own layer: never drawn by the view camera (layer 0) or by cascades 0 and 2.
  const own = new THREE.Layers(); own.set(CASCADE_LAYERS[1]);
  assert.equal(mesh.layers.mask, own.mask);
  const m = new THREE.Matrix4(); mesh.getMatrixAt(0, m);
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), k = new THREE.Vector3();
  m.decompose(p, q, k);
  assert.ok(p.distanceTo(new THREE.Vector3(100, 2, -40)) < 1e-5);
  assert.ok(k.distanceTo(new THREE.Vector3(10, 3.15, 2.55)) < 1e-5);
  // The box's long axis (local x) follows the footprint direction.
  const axis = new THREE.Vector3(1, 0, 0).applyQuaternion(q);
  assert.ok(axis.distanceTo(new THREE.Vector3(sections[0].dx, 0, sections[0].dz)) < 1e-5);
  // Box base on the ground: the unit box spans y 0..1 before scaling.
  const g = mesh.geometry; g.computeBoundingBox();
  assert.deepEqual([g.boundingBox.min.y, g.boundingBox.max.y], [0, 1]);
  // More bodies than the first buffer holds: it grows.
  s.cascades.setTransit(Array.from({length: 70}, (_, i) => ({...sections[0], x: i * 20})));
  assert.equal(s.cascades.group.getObjectByName('transit shadow stand-ins').count, 70);
  s.cascades.setTransit([]);
  assert.equal(s.cascades.group.getObjectByName('transit shadow stand-ins').count, 0);
  s.cascades.dispose();
});

test('transit moving in cascade 1\'s share re-renders cascade 1 after cascade 0, and once more when it leaves', () => {
  const s = setup();
  settle(s);
  const c = s.cascades.stats().cascades;
  // A bus beyond cascade 0's box but inside cascade 1's.
  const {p} = lightPoint(s, c[0].origin.u + 1.6 * c[0].halfExtent, c[0].origin.v);
  assert.ok(Math.abs(c[0].origin.u + 1.6 * c[0].halfExtent - c[1].origin.u) < c[1].halfExtent);
  const bus = x => [{x: p.x + x, y: 0, z: p.z, length: 12, width: 2.55}];
  const seen = [];
  for (let i = 0; i < 6; i++) {
    // Vehicles move on every second frame (road ticks are 40 ms).
    if (i % 2 === 0) { s.cascades.markMoved(); s.cascades.setTransit(bus(i * 0.4)); }
    seen.push(frame(s).rendered);
  }
  // Cascade 0 renders on movement frames, cascade 1 on the frame after: never both at once.
  assert.deepEqual(seen, [[0], [1], [0], [1], [0], [1]]);
  // The bus leaves the view: cascade 0 and one more cascade 1 render clear its shadow, then nothing.
  s.cascades.markMoved();
  s.cascades.setTransit([]);
  const after = settle(s);
  assert.ok(after.flat().includes(1), JSON.stringify(after));
  s.cascades.setTransit([]);
  assert.deepEqual(settle(s).flat(), []);
});

test('transit well inside cascade 0\'s box does not re-render cascade 1', () => {
  const s = setup();
  settle(s);
  const c = s.cascades.stats().cascades;
  const {p} = lightPoint(s, c[0].origin.u, c[0].origin.v);
  for (let i = 0; i < 6; i++) {
    s.cascades.markMoved();
    s.cascades.setTransit([{x: p.x + i * 0.4, y: 0, z: p.z, length: 18, width: 2.55}]);
    assert.deepEqual(frame(s).rendered, [0]);
  }
});

test('a render of another scene between update and the view render does not merge two refreshes', () => {
  const drawn = [];
  const renderer = {shadowMap: {autoUpdate: false, needsUpdate: false,
    render(lights) {
      // three.js WebGLShadowMap: nothing to do without needsUpdate; clears it after any call.
      if (this.needsUpdate) for (const light of lights) if (light.shadow.needsUpdate) { drawn.push(light.name); light.shadow.needsUpdate = false; }
      this.needsUpdate = false;
    }}};
  const scene = new THREE.Scene();
  const cascades = createCascades(renderer, scene, {});
  const camera = new THREE.PerspectiveCamera(42, 1.6, 1, 20000);
  camera.position.set(120, 180, 260);
  camera.lookAt(0, 0, 0);
  cascades.setSun(new THREE.Vector3(-0.65, 0.9, -0.38));
  const perFrame = [];
  for (let i = 0; i < 4; i++) {
    cascades.update(camera);
    renderer.shadowMap.render([], new THREE.Scene(), camera); // e.g. a GPU upload pass, no lights
    drawn.length = 0;
    renderer.shadowMap.render(cascades.lights, scene, camera); // the view render
    perFrame.push([...drawn]);
  }
  assert.deepEqual(perFrame, [['sun-cascade-0'], ['sun-cascade-1'], ['sun-cascade-2'], []]);
  // A chosen refresh that was never drawn keeps the slot: no second cascade joins it.
  cascades.invalidate('all');
  cascades.update(camera); // chooses cascade 0, but no view render follows
  cascades.update(camera);
  assert.deepEqual(cascades.lights.map(l => l.shadow.needsUpdate), [true, false, false]);
  assert.ok(cascades.pending() > 0);
  cascades.dispose();
});

test('markMoved re-renders cascade 0 on that frame only, leaving the next frames to the queue', () => {
  const s = setup();
  settle(s);
  s.cascades.markMoved();
  assert.deepEqual(frame(s).rendered, [0]);
  assert.deepEqual(frame(s).rendered, [], 'no trailing render: the map already holds the moved content');
  s.cascades.markMoved();
  s.cascades.invalidate(2);
  assert.deepEqual(frame(s).rendered, [0]);
  assert.deepEqual(frame(s).rendered, [2]);
});

test('transit standing still (same footprints) does not re-render cascade 1', () => {
  const s = setup();
  settle(s);
  const c = s.cascades.stats().cascades;
  const {p} = lightPoint(s, c[0].origin.u + 1.6 * c[0].halfExtent, c[0].origin.v);
  assert.equal(s.cascades.setTransit([{x: p.x, y: 0, z: p.z, length: 12}]), true);
  assert.deepEqual(settle(s), [[1]]);
  for (let i = 0; i < 3; i++) {
    assert.equal(s.cascades.setTransit([{x: p.x, y: 0, z: p.z, length: 12}]), false);
    assert.deepEqual(frame(s).rendered, []);
  }
});
