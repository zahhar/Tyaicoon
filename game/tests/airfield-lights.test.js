import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {
  GLOW_M, KIND_ORDER, MAX_PX, MIN_PX, PALETTE, PAPI_KIND, PAPI_RED, PAPI_WHITE, TIERS, VERTEX_SHADER,
  MAX_BUDGET, columnIndex, createAirfieldLights, keptAt, lightArrays, lightBudget, lightLook, mergeLights, papiAspect, papiBeam,
  papiWhite, selectLights, strideFor,
} from '../src/airfield-lights.js';
import {PROFILES} from '../src/device-profile.js';

const COLUMNS = ['id', 'lon', 'lat', 'kind', 'bearing', 'fwd', 'back', 'angle', 'status', 'angleStatus'];
const [NONE, WHITE, YELLOW, RED, GREEN, BLUE] = [0, 1, 2, 3, 4, 5];
const kind = name => KIND_ORDER.indexOf(name);
const row = (id, lon, lat, name, bearing, fwd, back, angle = null) => [id, lon, lat, kind(name), bearing, fwd, back, angle, 2, null];
// A flat world where x = lon and z = -lat (metres), so a bearing of 0 (north) is -z.
const project = ([lon, lat]) => [lon, -lat];
const flat = () => 0;

// The standard setting of the four units of a 3.00 degree path, the unit nearest the runway first.
const ANGLES = [3.5, 3.167, 2.833, 2.5];

test('a PAPI unit is white above its angle and red below, over a transition of 0.05 degrees', () => {
  assert.equal(papiWhite(3.0, 2.5), 1);
  assert.equal(papiWhite(2.4, 2.5), 0);
  assert.equal(papiWhite(2.5, 2.5), 0.5);
  assert.ok(papiWhite(2.51, 2.5) > 0.5 && papiWhite(2.51, 2.5) < 1);
  assert.equal(papiWhite(2.526, 2.5), 1);
  assert.equal(papiWhite(2.474, 2.5), 0);
  assert.ok(papiWhite(2.49, 2.5) > 0 && papiWhite(2.49, 2.5) < 0.5);
});

test('the four units show 2 white and 2 red on the path, 4 white high and 4 red low', () => {
  const pattern = degrees => { const {white, red} = papiAspect(degrees, ANGLES); return `${white}/${red}`; };
  assert.equal(pattern(3.0), '2/2');      // on the glide path
  assert.equal(pattern(3.6), '4/0');      // high
  assert.equal(pattern(2.4), '0/4');      // low
  assert.equal(pattern(2.9), '2/2');      // 2.83 < 2.9 < 3.17: still on the slope band
  assert.equal(pattern(3.1), '2/2');
  assert.equal(pattern(3.3), '3/1');      // slightly high: 3.17 < 3.3 < 3.5
  assert.equal(pattern(2.7), '1/3');      // slightly low: 2.5 < 2.7 < 2.83
  assert.equal(pattern(3.5 + 0.03), '4/0');
  assert.equal(pattern(2.5 - 0.03), '0/4');
});

test('a PAPI unit is seen within 10 degrees of the approach course and fades out at its edge', () => {
  assert.equal(papiBeam(0), 1);
  assert.equal(papiBeam(8.9), 1);
  assert.ok(papiBeam(9.5) > 0 && papiBeam(9.5) < 1);
  assert.equal(papiBeam(10), 0);
  assert.equal(papiBeam(25), 0);
});

// One unit at the origin, its axis the direction of a landing aircraft: flying north, bearing 0, axis (0, -1).
const unit = angle => ({x: 0, y: 1, z: 0, ax: 0, az: -1, fwd: NONE, back: WHITE, kind: PAPI_KIND, angle});
// The camera on the approach: `distance` m south of the unit (behind it, as an aircraft that flies north), `degrees`
// of elevation above the unit.
const onApproach = (distance, degrees, aside = 0) => ({x: aside, y: 1 + distance * Math.tan(degrees * Math.PI / 180), z: distance});

test('lightLook: the camera at a given elevation sees white or red and the unit shows from behind only', () => {
  const white = PAPI_WHITE, red = PAPI_RED;
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-6);
  assert.ok(near(lightLook(unit(2.5), onApproach(3000, 3.0)).rgb, white));
  assert.ok(near(lightLook(unit(3.5), onApproach(3000, 3.0)).rgb, red));
  // the same camera sees all four units of the row: two white, two red
  const seen = ANGLES.map(angle => lightLook(unit(angle), onApproach(3000, 3.0)).rgb[1] > 0.5);
  assert.deepEqual(seen, [false, false, true, true]);
  assert.equal(lightLook(unit(2.5), onApproach(3000, 3.0)).seen, 1);
  // from the far side (the camera is ahead of the unit along its axis) nothing shows
  assert.equal(lightLook(unit(2.5), {x: 0, y: 40, z: -3000}).seen, 0);
  // off the course: inside the beam still seen, outside not (a unit 3 km away, camera 600 m to the side is 11 degrees)
  assert.equal(lightLook(unit(2.5), onApproach(3000, 3.0, 300)).seen, 1);
  assert.equal(lightLook(unit(2.5), onApproach(3000, 3.0, 600)).seen, 0);
});

test('lightLook: a runway light shows each side its own colour, a taxiway light the same colour to both', () => {
  // runway edge light, axis along the runway start to end (north): yellow to the far end's side, white to the start's
  const edge = {x: 0, y: 0.4, z: 0, ax: 0, az: -1, fwd: YELLOW, back: WHITE, kind: kind('rwe'), angle: 0};
  assert.equal(lightLook(edge, {x: 0, y: 50, z: -2000}).code, YELLOW);     // north of it, ahead along the axis
  assert.equal(lightLook(edge, {x: 0, y: 50, z: 2000}).code, WHITE);
  const threshold = {...edge, kind: kind('rwt'), fwd: RED, back: GREEN};
  assert.deepEqual(lightLook(threshold, {x: 0, y: 50, z: 2000}).rgb, PALETTE[GREEN]);   // the approach side
  assert.deepEqual(lightLook(threshold, {x: 0, y: 50, z: -2000}).rgb, PALETTE[RED]);
  const approach = {...edge, kind: kind('als'), fwd: NONE, back: WHITE};
  assert.equal(lightLook(approach, {x: 0, y: 50, z: -500}).seen, 0);
  assert.equal(lightLook(approach, {x: 0, y: 50, z: 500}).seen, 1);
  const taxi = {...edge, kind: kind('txe'), fwd: BLUE, back: BLUE};
  assert.equal(lightLook(taxi, {x: 300, y: 50, z: -300}).code, BLUE);
  assert.equal(lightLook(taxi, {x: -300, y: 50, z: 300}).code, BLUE);
});

test('lightArrays reads a tile of rows into scene-frame arrays', () => {
  const rows = [row('rwe-1', 10, -20, 'rwe', 90, YELLOW, WHITE), row('papi-1', -5, 30, 'papi', 0, NONE, WHITE, 3.167)];
  const a = lightArrays(rows, COLUMNS, project, (x, z) => 100 + x);
  assert.equal(a.count, 2);
  assert.deepEqual([...a.position.subarray(0, 3)].map(v => +v.toFixed(3)), [10, 110.45, 20]);   // z = -lat
  const [ax, az, fwd, back] = a.axis.subarray(0, 4);
  assert.ok(Math.abs(ax - 1) < 1e-6 && Math.abs(az) < 1e-6 && fwd === YELLOW && back === WHITE);   // bearing 90 = east
  assert.deepEqual([...a.axis.subarray(4, 8)].map(v => +v.toFixed(6)), [0, -1, NONE, WHITE]);        // bearing 0 = north = -z
  assert.deepEqual([...a.spec], [kind('rwe'), 0, PAPI_KIND, Math.fround(3.167)]);
  assert.deepEqual(a.ids, ['rwe-1', 'papi-1']);
  assert.throws(() => columnIndex(['id', 'lon']), /no column/);
});

test('strideFor is the smallest stride that fits, keptAt counts the lights of a row it keeps (the last one too)', () => {
  assert.equal(strideFor([10, 10], 20), 1);
  assert.equal(keptAt(10, 3), 4);          // 0, 3, 6, 9
  assert.equal(keptAt(10, 4), 4);          // 0, 4, 8 and the last, 9
  assert.equal(strideFor([10, 10], 10), 3);
  assert.equal(strideFor([8, 10], 0), 0);
  assert.ok([100, 37, 5].reduce((sum, n) => sum + keptAt(n, strideFor([100, 37, 5], 40)), 0) <= 40);
});

// Two runway edges 48 m apart, a light every 60 m along a runway that runs north, and the same for a taxiway.
const edge = (prefix, x, count, kindName = 'rwe', bearing = 0) =>
  Array.from({length: count}, (_, i) => row(`${prefix}${i}`, x, -60 * i, kindName, bearing, WHITE, WHITE));
const gaps = values => values.slice(1).map((v, i) => v - values[i]);

test('a tier over the budget thins every row evenly, both edges alike, first and last light kept', () => {
  // ids in an order that would defeat a stride over the ids: the left edge, the right edge, interleaved by name
  const rows = [...edge('a', -24, 40), ...edge('b', 24, 40)].sort((p, q) => (p[0] < q[0] ? 1 : -1));
  const tile = lightArrays(rows, COLUMNS, project, flat);
  const cap = 30;
  const into = {position: new Float32Array(3 * cap), axis: new Float32Array(4 * cap), spec: new Float32Array(2 * cap)};
  const n = mergeLights([tile], cap, into);
  assert.ok(n <= cap && n >= cap - 4);
  const left = [], right = [];
  for (let i = 0; i < n; i++) (into.position[3 * i] < 0 ? left : right).push(into.position[3 * i + 2]);
  assert.ok(Math.abs(left.length - right.length) <= 1 && left.length >= 12);          // neither side is lost
  for (const side of [left, right]) {
    side.sort((a, b) => a - b);
    assert.equal(side[0], 0);                                                         // the ends stay
    assert.equal(side[side.length - 1], 60 * 39);
    const g = gaps(side);
    assert.ok(Math.max(...g) <= 2 * Math.min(...g), g.join());                        // even gaps, within one step
  }
});

test('PAPI and threshold rows stay whole while the lights of other tiers thin', () => {
  const rows = [...Array.from({length: 8}, (_, i) => row(`papi-${i}`, 40 + 9 * i, 0, 'papi', 0, NONE, WHITE, 3)),
    ...Array.from({length: 20}, (_, i) => row(`rwt-${i}`, -30 + 3 * i, 100, 'rwt', 0, RED, GREEN)),
    ...edge('e', -24, 60), ...edge('f', 24, 60)];
  const tile = lightArrays(rows, COLUMNS, project, flat);
  const keep = selectLights([tile], 70)[0];
  const kept = kind => rows.filter((r, i) => keep[i] && r[3] === kind).length;
  assert.equal(kept(PAPI_KIND), 8);
  assert.equal(kept(kind('rwt')), 20);
  assert.ok(kept(kind('rwe')) <= 42 && kept(kind('rwe')) >= 38);
});

test('mergeLights never writes more than the cap and drops the later tiers first', () => {
  const rows = [];
  for (let i = 0; i < 30; i++) rows.push(row(`tdz-${i}`, i, 0, 'tdz', 0, NONE, WHITE));
  for (let i = 0; i < 30; i++) rows.push(row(`rwe-${i}`, i, 5, 'rwe', 0, WHITE, WHITE));
  for (let i = 0; i < 8; i++) rows.push(row(`papi-${i}`, i, 9, 'papi', 0, NONE, WHITE, 3));
  const tile = lightArrays(rows, COLUMNS, project, flat);
  const cap = 25;
  const into = {position: new Float32Array(3 * cap), axis: new Float32Array(4 * cap), spec: new Float32Array(2 * cap)};
  const n = mergeLights([tile], cap, into);
  assert.ok(n <= cap && n >= cap - 4);
  const kinds = Array.from({length: n}, (_, i) => into.spec[2 * i]);
  assert.equal(kinds.filter(k => k === PAPI_KIND).length, 8);                       // all the PAPI units
  assert.equal(kinds.filter(k => k === kind('tdz')).length, 0);                     // the least important kind goes first
  assert.ok(kinds.filter(k => k === kind('rwe')).length > 0);
  // everything fits: everything is drawn
  const big = {position: new Float32Array(3 * 100), axis: new Float32Array(400), spec: new Float32Array(200)};
  assert.equal(mergeLights([tile], 100, big), 68);
  assert.equal(TIERS.flat().length, KIND_ORDER.length);
});

test('the budget comes from the device profile and the URL', () => {
  assert.equal(lightBudget('', PROFILES.high), 12000);
  assert.equal(lightBudget('', PROFILES.low), 4000);
  assert.equal(lightBudget('', PROFILES.minimal), 1500);
  assert.equal(lightBudget('?airfieldLights=0', PROFILES.high), 0);
  assert.equal(lightBudget('?airfieldLights=250', PROFILES.low), 250);
  assert.equal(lightBudget('?airfieldLights=99999999999', PROFILES.high), MAX_BUDGET);   // buffers are allocated for it
  assert.ok(PROFILES.minimal.airfieldLights < PROFILES.low.airfieldLights && PROFILES.low.airfieldLights < PROFILES.high.airfieldLights);
});

test('the vertex shader is built from the same constants as the function', () => {
  assert.match(VERTEX_SHADER, new RegExp(`const float PAPI = ${PAPI_KIND}\\.;`));
  assert.match(VERTEX_SHADER, /const float TRANSITION = 0\.05;/);
  assert.match(VERTEX_SHADER, /const float BEAM = 10\.;/);
  const glsl = values => values.map(v => (Number.isInteger(v) ? v.toFixed(1) : String(v))).join(', ');
  assert.ok(VERTEX_SHADER.includes(`MIN_PX[${KIND_ORDER.length}] = float[](${glsl(MIN_PX)})`));
  assert.ok(VERTEX_SHADER.includes(`MAX_PX[${KIND_ORDER.length}] = float[](${glsl(MAX_PX)})`));
  assert.ok(VERTEX_SHADER.includes(`PAPI_RED = vec3(${glsl(PAPI_RED)})`));
  assert.ok(VERTEX_SHADER.includes(`PAPI_WHITE = vec3(${glsl(PAPI_WHITE)})`));
  assert.ok(MIN_PX.every(v => v >= 1.5) && MIN_PX[PAPI_KIND] > Math.max(...MIN_PX.slice(0, PAPI_KIND)));
  assert.ok(MAX_PX.every((v, i) => v > MIN_PX[i]) && GLOW_M[PAPI_KIND] > Math.max(...GLOW_M.slice(0, PAPI_KIND)));
  assert.equal(KIND_ORDER.join(), 'rwe,rwc,rwt,tdz,txe,txc,als,papi');
});

function record(key, rows, extra = {}) {
  return {key, entry: {}, render: {airfield_lights: rows}, result: {group: {position: {x: 0, z: 0}}, elevation: () => 0}, ...extra};
}

const tick = () => new Promise(resolve => queueMicrotask(resolve));

test('the layer is one Points object that follows the clock and the tiles', async () => {
  const scene = new THREE.Scene();
  let renders = 0;
  const layer = createAirfieldLights({scene, manifest: {airfield_lights: {columns: COLUMNS}}, project, render: () => { renders++; },
    profile: PROFILES.low, search: ''});
  assert.equal(scene.children.length, 1);
  const points = layer.object;
  assert.equal(points.isPoints, true);
  assert.equal(points.visible, false);                            // by day, and with no tiles: nothing is drawn
  layer.add(record('1,0', [row('a', 0, 0, 'rwe', 0, WHITE, WHITE), row('b', 5, 0, 'rwe', 0, WHITE, WHITE)]));
  layer.add(record('2,0', [row('c', 10, 0, 'papi', 0, NONE, WHITE, 3)]));
  layer.add({...record('parent', [row('d', 0, 0, 'rwe', 0, 1, 1)]), entry: {parent: true}});   // parents carry no lights
  assert.equal(renders, 0);
  await tick();                                                   // one rebuild for the burst, then the frame is asked for
  assert.equal(renders, 1);
  assert.equal(points.visible, false);
  layer.setNight(0.02);
  assert.equal(points.visible, false);                            // dusk has not begun
  layer.setNight(1);
  assert.equal(points.visible, true);
  points.onBeforeRender({getRenderTarget: () => null, getDrawingBufferSize: v => v.set(1920, 1080)});
  assert.equal(points.material.uniforms.viewportHeight.value, 1080);
  assert.deepEqual(layer.stats(), {enabled: true, loaded: 3, tiles: 2, far: 0, drawn: 3, cap: 4000, drawCalls: 1, night: 1});
  assert.equal(points.geometry.drawRange.count, 3);
  assert.deepEqual([...points.geometry.getAttribute('aSpec').array.subarray(0, 6)], [0, 0, 0, 0, PAPI_KIND, 3]);
  layer.remove(record('1,0', []));
  await tick();
  assert.equal(renders, 2);
  assert.equal(layer.stats().drawn, 1);
  layer.setNight(0);
  assert.equal(points.visible, false);                            // off by day
  layer.dispose();
  assert.equal(scene.children.length, 0);
});

test('a tile that arrives is in the buffers before the next frame, not one frame later', async () => {
  const scene = new THREE.Scene();
  const layer = createAirfieldLights({scene, manifest: {airfield_lights: {columns: COLUMNS}}, project, search: ''});
  layer.setNight(1);
  layer.add(record('1,0', [row('a', 0, 0, 'rwe', 0, WHITE, WHITE)]));
  await tick();
  assert.equal(layer.object.geometry.drawRange.count, 1);        // nothing waits for onBeforeRender
  assert.equal(layer.stats().drawn, 1);
});

test('a light stands on the terrain the game draws, whatever the tile origin', async () => {
  // result.elevation takes scene coordinates (tile-build.js offsetBy applies the tile origin itself): a slope of 10 %
  // and a tile whose group sits 1000 m east of the scene origin
  const slope = {key: '5,0', entry: {}, render: {airfield_lights: [row('a', 5, 0, 'rwe', 0, WHITE, WHITE)]},
    result: {group: {position: {x: 1000, z: 0}}, elevation: (x, z) => 0.1 * x}};
  const scene = new THREE.Scene();
  const layer = createAirfieldLights({scene, manifest: {airfield_lights: {columns: COLUMNS}}, project, search: ''});
  layer.add(slope);
  await tick();
  const y = layer.object.geometry.getAttribute('position').array[1];
  assert.ok(Math.abs(y - (0.5 + 0.45)) < 1e-4, `y ${y}`);        // 10 % of 5 m, plus the height of an edge light
});

test('the far set is drawn from the start, stands on the model ground, and leaf rows add to it without repeating it', async () => {
  const far = [row('papi-n1-x0', 10, 0, 'papi', 0, NONE, WHITE, 3.5), row('rwe-n1', 0, 20, 'rwe', 0, WHITE, WHITE)];
  const scene = new THREE.Scene();
  let renders = 0;
  const layer = createAirfieldLights({scene, manifest: {airfield_lights: {columns: COLUMNS, far}}, project, search: '',
    render: () => { renders++; }, elevation: (x, z) => 0.1 * x});
  layer.setNight(1);
  assert.equal(layer.object.visible, true);                       // no leaf tile has loaded
  await tick();
  assert.equal(renders, 1);
  assert.deepEqual(layer.stats(), {enabled: true, loaded: 2, tiles: 0, far: 2, drawn: 2, cap: 12000, drawCalls: 1, night: 1});
  const position = layer.object.geometry.getAttribute('position').array;
  assert.ok(Math.abs(position[1] - (1.0 + 1.0)) < 1e-4, `y ${position[1]}`);   // 10 % of 10 m plus the unit's height
  layer.add(record('1,0', [row('tdz-1', 5, 5, 'tdz', 0, NONE, WHITE)]));         // the leaf rows are the rest of the set
  layer.add({...record('far', [row('x', 0, 0, 'rwe', 0, 1, 1)])});                // a tile can not be called 'far'
  await tick();
  assert.equal(layer.stats().drawn, 3);
  assert.equal(layer.stats().drawCalls, 1);
  layer.remove(record('1,0', []));                                                // a leaf leaves, the far set stays
  await tick();
  assert.equal(layer.stats().drawn, 2);
  assert.equal(layer.object.geometry.drawRange.count, 2);
  layer.setNight(0);
  assert.equal(layer.object.visible, false);                                      // off by day, far set included
});

test('a scene without lights, a budget of 0 and a v1 scene', async () => {
  const scene = new THREE.Scene();
  const off = createAirfieldLights({scene, manifest: {}, project});
  off.add(record('1,0', [row('a', 0, 0, 'rwe', 0, 1, 1)]));
  off.setNight(1);
  assert.equal(off.stats().drawCalls, 0);
  assert.equal(scene.children.length, 0);
  const none = createAirfieldLights({scene, manifest: {airfield_lights: {columns: COLUMNS}}, project, search: '?airfieldLights=0'});
  assert.equal(none.object, null);
  const single = createAirfieldLights({scene, manifest: {airfield_lights: {columns: COLUMNS}}, project});
  single.add({key: '0,0', entry: {}, render: {manifest: {airfield_lights: {rows: [row('a', 0, 0, 'rwe', 0, 1, 1)]}}},
    result: {group: {position: {x: 0, z: 0}}, elevation: () => 0}});
  single.setNight(1);
  await tick();
  assert.equal(single.stats().drawn, 1);
});
