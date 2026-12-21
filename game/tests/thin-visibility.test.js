import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {PROFILES} from '../src/device-profile.js';
import {pixelScale} from '../src/hlod.js';
import {createTileModel} from '../src/tiles.js';
import {THIN_HYSTERESIS, THIN_WIDTHS, applyThinVisibility, thinHideDistance, thinMeshesOf, thinPixels, thinShowDistance, thinVisible} from '../src/thin-visibility.js';

// Thin street kinds hidden by projected width (device profile thinStreetMinPixels).
const FOV = 42, PHONE = 1278, DESKTOP = 1800;

test('projected width follows the screen size of an element at a distance', () => {
  // 1278 px over 2 tan(21 degrees) is 1664 px per metre at one metre.
  assert.ok(Math.abs(pixelScale(PHONE, FOV) - 1664.4) < 0.5);
  assert.ok(Math.abs(thinPixels(0.18, 900, PHONE, FOV) - 0.18 * pixelScale(PHONE, FOV) / 900) < 1e-12);
  assert.ok(Math.abs(thinPixels(0.18, 900, PHONE, FOV) - 0.333) < 0.001);
  // Twice the distance, half the width in pixels; a taller viewport, proportionally more.
  assert.ok(Math.abs(thinPixels(0.18, 1800, PHONE, FOV) * 2 - thinPixels(0.18, 900, PHONE, FOV)) < 1e-12);
  assert.ok(Math.abs(thinPixels(0.18, 900, DESKTOP, FOV) / thinPixels(0.18, 900, PHONE, FOV) - DESKTOP / PHONE) < 1e-12);
  // A wider field of view shrinks everything.
  assert.ok(thinPixels(0.18, 900, PHONE, 60) < thinPixels(0.18, 900, PHONE, 42));
});

test('a mesh is hidden below the limit, comes back with a margin and keeps its state in between', () => {
  const view = {viewportHeight: PHONE, fovDegrees: FOV, widthM: THIN_WIDTHS.kerb, minPixels: 0.5};
  const hide = thinHideDistance(view.widthM, view.minPixels, PHONE, FOV), show = thinShowDistance(view.widthM, view.minPixels, PHONE, FOV);
  assert.ok(Math.abs(hide - 599.2) < 0.2, String(hide));
  assert.ok(Math.abs(show * (1 + THIN_HYSTERESIS) - hide) < 1e-9);
  // Visible: drawn up to the hide distance, hidden just beyond it.
  assert.equal(thinVisible({...view, distance: hide - 0.1, visible: true}), true);
  assert.equal(thinVisible({...view, distance: hide + 0.1, visible: true}), false);
  // Hidden: stays hidden until it is inside the show distance, which is nearer by the margin.
  assert.equal(thinVisible({...view, distance: hide - 0.1, visible: false}), false);
  assert.equal(thinVisible({...view, distance: show + 0.1, visible: false}), false);
  assert.equal(thinVisible({...view, distance: show - 0.1, visible: false}), true);
  // A camera that wobbles between the two distances (the margin) changes nothing, whichever state it started in.
  for (const start of [true, false]) {
    let visible = start;
    for (const distance of [hide - 1, show + 1, (show + hide) / 2, hide - 0.5, show + 0.5]) visible = thinVisible({...view, distance, visible});
    assert.equal(visible, start);
  }
  // The default is a mesh that is drawn.
  assert.equal(thinVisible({...view, distance: hide - 1}), true);
});

test('every kind has its own width, and the profile decides the limit', () => {
  const at = (widthM, distance, extra = {}) => thinVisible({distance, viewportHeight: PHONE, fovDegrees: FOV, widthM, minPixels: 0.75, ...extra});
  // At 300 m the kerb (0.18 m) is 1.0 px and drawn; the marking (0.13 m) is 0.72 px and the wire (0.054 m) 0.3 px: hidden.
  assert.deepEqual([THIN_WIDTHS.kerb, THIN_WIDTHS.marking, THIN_WIDTHS.wire].map(width => at(width, 300)), [true, false, false]);
  // A taller viewport projects the same width larger, so the same view hides less.
  assert.equal(thinVisible({distance: 500, viewportHeight: PHONE, fovDegrees: FOV, widthM: 0.18, minPixels: 0.75}), false);
  assert.equal(thinVisible({distance: 500, viewportHeight: DESKTOP, fovDegrees: FOV, widthM: 0.18, minPixels: 0.75}), true);
  // Off, or without a usable view: everything stays.
  for (const minPixels of [0, -1, undefined, NaN]) assert.equal(thinVisible({distance: 1e6, viewportHeight: PHONE, fovDegrees: FOV, widthM: 0.18, minPixels}), true, String(minPixels));
  assert.equal(thinVisible({distance: 1e6, viewportHeight: 0, fovDegrees: FOV, widthM: 0.18, minPixels: 1}), true);
  // Desktop draws every strip; the phone profiles hide what is thinner than three quarters of a pixel.
  for (const profile of Object.values(PROFILES)) assert.equal(profile.thinStreetMinPixels, profile.name === 'high' ? 0 : 0.75, profile.name);
});

const mesh = (name, visible = true) => ({isMesh: true, name, visible});
test('only the three thin kinds are touched, nested deck streets included', () => {
  const kerb = mesh('kerb'), marking = mesh('marking'), wire = mesh('wire'), asphalt = mesh('asphalt'), pavement = mesh('pavement');
  const meshes = [kerb, marking, wire, asphalt, pavement];
  const deckKerb = mesh('kerb');
  const group = new THREE.Group();
  for (const m of meshes) group.add(Object.assign(new THREE.Mesh(), {name: m.name}));
  const deck = new THREE.Group();
  deck.add(Object.assign(new THREE.Mesh(), {name: 'kerb'}), Object.assign(new THREE.Mesh(), {name: 'wire'}));
  group.add(deck);
  assert.deepEqual(thinMeshesOf(group).map(object => object.name), ['kerb', 'marking', 'wire', 'kerb', 'wire']);
  assert.deepEqual(thinMeshesOf(null), []);
  const view = {distance: 5000, viewportHeight: PHONE, fovDegrees: FOV, minPixels: 0.5};
  assert.equal(applyThinVisibility([kerb, marking, wire, deckKerb], view), 4);
  assert.deepEqual([kerb, marking, wire, deckKerb].map(m => m.visible), [false, false, false, false]);
  assert.equal(applyThinVisibility([kerb, marking, wire, deckKerb], view), 0);
  assert.equal(applyThinVisibility([kerb, marking, wire, deckKerb], {...view, distance: 50}), 4);
  assert.deepEqual([kerb, marking, wire, deckKerb].map(m => m.visible), [true, true, true, true]);
});

// The tile model applies it to drawn leaves from their bounds and never to parents.
test('the tile model hides each leaf by its own distance and restores them when the rule is off', () => {
  const street = () => {
    const group = new THREE.Group();
    for (const name of ['kerb', 'marking', 'wire', 'asphalt']) group.add(Object.assign(new THREE.Mesh(), {name}));
    return group;
  };
  const record = (x0, parent = false) => ({
    entry: {parent}, result: {streetSpace: street()}, box: new THREE.Box3(new THREE.Vector3(x0, 0, 0), new THREE.Vector3(x0 + 500, 40, 500)),
  });
  const near = record(0), far = record(3000), parent = record(6000, true);
  const loaded = [near, far, parent];
  const model = createTileModel({frame: {}, loaded: () => loaded}, {});
  const camera = new THREE.PerspectiveCamera(42, 1, 1, 1e5);
  camera.position.set(-100, 300, 0);
  const visible = record => thinMeshesOf(record.result.streetSpace).map(m => m.visible);
  // 279 m from the near leaf's nearest point, 3.1 km from the far one. At 0.25 px only the far leaf loses its meshes; at 0.5 px
  // the near leaf's wire (0.054 m, 0.32 px there) goes too, its kerb (1.07 px) and markings (0.78 px) stay.
  assert.equal(model.updateThinStreet(camera, 0.25, PHONE), 3);
  assert.deepEqual(visible(near), [true, true, true]);
  assert.deepEqual(visible(far), [false, false, false]);
  assert.deepEqual(visible(parent), [true, true, true]);
  assert.equal(model.updateThinStreet(camera, 0.25, PHONE), 0);
  assert.equal(model.updateThinStreet(camera, 0.5, PHONE), 1);
  assert.deepEqual(visible(near), [true, true, false]);
  // Moving the camera next to the near leaf brings its wire back; the surfaces that are not thin were never touched.
  camera.position.set(100, 100, 100);
  model.updateThinStreet(camera, 0.5, PHONE);
  assert.deepEqual(visible(near), [true, true, true]);
  const surface = record => record.result.streetSpace.children.find(child => child.name === 'asphalt');
  assert.equal(surface(far).visible, true);
  // The rule off puts everything back, once.
  assert.equal(model.updateThinStreet(camera, 0, PHONE), 0);
  assert.deepEqual(visible(far), [true, true, true]);
});
