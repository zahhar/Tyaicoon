import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {createCameraRig} from '../src/camera-rig.js';
import {decodePhoto, encodePhoto, photoOf, shareUrl} from '../src/hud/share.js';

const rad = Math.PI / 180;
const near = (a, b, e = 1e-6) => assert.ok(Math.abs(a - b) < e, `${a} is not ${b}`);
function rigOn(options = {}) {
  const element = {addEventListener() {}, removeEventListener() {}, getBoundingClientRect: () => ({left: 0, top: 0, width: 800, height: 600})};
  const camera = new THREE.PerspectiveCamera(42, 4 / 3, 1, 5000);
  camera.position.set(0, 100, 100);
  const rig = createCameraRig(camera, element, {keyboard: null, collide: true, reground: true, reducedMotion: true, surfaceHeight: () => 50, ...options});
  Object.assign(rig, {minDistance: 35, maxDistance: 4000, maxPolarAngle: Math.PI * 0.49});
  return {camera, rig};
}

test('a photo link keeps the place, the lens and the roll', () => {
  const photo = {lon: 10.012541, lat: 50.003834, height: 14.5, heading: 271.25 * rad, tilt: -3.5 * rad, fov: 16.2, roll: 0.75 * rad};
  const back = decodePhoto(encodePhoto(photo));
  for (const key of Object.keys(photo)) near(back[key], photo[key], 1e-4);
  assert.equal(decodePhoto('1,2,3,4,5,40').roll, 0);
  for (const bad of ['', '1,2,3', '1,2,3,4,5,0', '1,2,-3,4,5,40', '1,2,3,4,89,40', '1,2,3,4,,40', 'a,2,3,4,5,40', null]) assert.equal(decodePhoto(bad), null);
});

test('a photo replaces cam in the address and leaves with it', () => {
  const camera = {lon: 1, lat: 2, distance: 100, azimuth: 0, polar: 1};
  const url = shareUrl('http://x/?cam=1,2,3,4,5', {camera, photo: {lon: 1, lat: 2, height: 3, heading: 0, tilt: 0, fov: 20}});
  assert.ok(url.searchParams.has('photo') && !url.searchParams.has('cam'));
  const plain = shareUrl(url.href, {camera});
  assert.ok(!plain.searchParams.has('photo') && plain.searchParams.has('cam'));
});

test('a held camera stands where it is put and may look above the horizon', () => {
  const {camera, rig} = rigOn();
  rig.hold({position: {x: 10, y: 3, z: 20}, heading: 90 * rad, tilt: 30 * rad, roll: 5 * rad, fov: 16});
  rig.update(); rig.update();
  near(camera.position.x, 10); near(camera.position.y, 3); near(camera.position.z, 20);
  const look = camera.getWorldDirection(new THREE.Vector3());
  near(look.x, Math.cos(30 * rad)); near(look.y, 0.5); near(look.z, 0);
  assert.equal(camera.fov, 16);
  const held = rig.held();
  near(held.heading, 90 * rad); near(held.tilt, 30 * rad); near(held.roll, 5 * rad);
  // A camera that leans clockwise: its right side points below the horizon.
  assert.ok(new THREE.Vector3(1, 0, 0).applyQuaternion(camera.quaternion).y < 0);
});

test('a held camera never goes under the ground', () => {
  const {camera, rig} = rigOn({groundHeight: x => x / 10, collide: false});
  rig.hold({position: {x: 100, y: -20, z: 0}, tilt: -0.1, fov: 40});
  near(camera.position.y, 10.4);
  const model = {unproject: (x, z) => [x, z], elevation: x => x / 10};
  const photo = photoOf(rig.held(), model);
  near(photo.height, 0.4);
  assert.equal(decodePhoto(encodePhoto(photo)).height, 0.4);
  assert.equal(photoOf(null, model), null);
});

test('release returns to a map view centred on where the photographer stood', () => {
  for (const tilt of [0, 0.5, -0.3]) {
    const {rig} = rigOn({groundHeight: () => 7, surfaceHeight: () => 7});
    rig.hold({position: {x: 120, y: 13, z: -40}, heading: 2 * rad, tilt, fov: 60});
    rig.release();
    near(rig.target.x, 120); near(rig.target.y, 7); near(rig.target.z, -40);
    near(rig.getAzimuthalAngle(), -2 * rad); near(rig.getPolarAngle(), 50 * rad); near(rig.getDistance(), 400);
  }
});

test('a flight or release returns the lens and the limits of the map view', async () => {
  const {camera, rig} = rigOn();
  rig.hold({position: {x: 0, y: 3, z: 0}, tilt: 0.4, fov: 20});
  await rig.flyTo({target: {x: 0, y: 0, z: 0}, distance: 200, azimuth: 0, polar: 1}, {instant: true});
  assert.equal(rig.held(), null);
  assert.equal(camera.fov, 42);
  rig.hold({position: {x: 0, y: 3, z: 0}, tilt: 0.4, fov: 20});
  rig.release();
  assert.equal(camera.fov, 42);
  assert.ok(rig.getPolarAngle() <= Math.PI * 0.49 + 1e-9 && camera.position.y >= 50);
});
