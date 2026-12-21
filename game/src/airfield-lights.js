// SPDX-License-Identifier: GPL-3.0-or-later
// Airfield lights and PAPI (harness/airfield_lights.py, docs/SCENES.md `airfield_lights`).
//
// Every light of every loaded leaf tile is one point of one THREE.Points object: one draw call and one shader
// whatever the airfield, capped per device profile (`profile.airfieldLights`). A light has an axis and a colour
// toward each side of it; the vertex shader picks the side from where the camera stands. A PAPI unit shows white
// when the camera is higher than its transition angle and red when lower, inside a beam of 10 degrees either side
// of the approach course. The light follows the night of the city clock (setNight): off by day.
//
// The colour decision is `lightLook` below, a pure function; VERTEX_SHADER is the same decision in GLSL, built from
// the same constants, and tests/airfield-lights.test.js checks the function.
import * as THREE from 'three';

export const KIND_ORDER = ['rwe', 'rwc', 'rwt', 'tdz', 'txe', 'txc', 'als', 'papi'];
export const PAPI_KIND = KIND_ORDER.indexOf('papi');
export const PAPI_TRANSITION_DEG = 0.05;     // the white-to-red change of a unit takes this much elevation angle
export const PAPI_BEAM_DEG = 10;             // a unit is seen within this many degrees either side of the approach course
export const PAPI_BEAM_EDGE_DEG = 1;         // and fades out over the last degree
export const NIGHT_ON = [0.08, 0.7];         // the light follows the clock's night factor between these

// Colour codes of the scene's `colours` (none, white, yellow, red, green, blue), as display colours (the shader
// writes them as they are), and the two colours of a PAPI unit.
export const PALETTE = [
  [0, 0, 0], [1.0, 0.95, 0.82], [1.0, 0.7, 0.1], [1.0, 0.07, 0.05], [0.1, 1.0, 0.32], [0.14, 0.3, 1.0],
];
export const PAPI_WHITE = [1.0, 0.97, 0.9], PAPI_RED = [1.0, 0.05, 0.03];

// By kind (KIND_ORDER): height of the light above the ground (m), glow diameter (m), the smallest and largest drawn
// diameter in pixels. A far light stays at least MIN px so it reads; a near one stops at MAX px so it does not
// swamp the view. A PAPI unit is a bank of lamps: larger and brighter.
export const HEIGHT_M = [0.45, 0.12, 0.4, 0.12, 0.45, 0.12, 1.6, 1.0];
export const GLOW_M = [1.8, 1.4, 2.4, 1.4, 1.6, 1.2, 2.6, 4.0];
export const MIN_PX = [2.4, 2, 2.4, 2, 2.2, 2, 2.4, 4];
export const MAX_PX = [14, 11, 16, 11, 13, 10, 17, 24];
export const GAIN = [1, 0.9, 1.05, 0.9, 1, 0.9, 1.1, 1.6];
// Which lights stay when a device cannot draw them all: kinds in order of importance, the first tier last to go.
export const TIERS = [[PAPI_KIND], [2], [0], [6], [4, 5], [1], [3]];
const TIER_OF = new Uint8Array(KIND_ORDER.length);
TIERS.forEach((kinds, tier) => kinds.forEach(kind => { TIER_OF[kind] = tier; }));

const smoothstep = (lo, hi, x) => {
  const t = Math.min(1, Math.max(0, (x - lo) / (hi - lo)));
  return t * t * (3 - 2 * t);
};
const degrees = radians => radians * 180 / Math.PI;

// 1 for a pilot above the unit's transition angle (white), 0 below it (red), blended over `transition` degrees.
export function papiWhite(elevationDeg, angleDeg, transition = PAPI_TRANSITION_DEG) {
  return smoothstep(angleDeg - transition / 2, angleDeg + transition / 2, elevationDeg);
}

// 1 on the approach course, 0 outside the beam: `offCourseDeg` is the angle between the direction from the unit to
// the camera and the direction back along the approach (the runway centre line extended).
export function papiBeam(offCourseDeg) {
  return 1 - smoothstep(PAPI_BEAM_DEG - PAPI_BEAM_EDGE_DEG, PAPI_BEAM_DEG, offCourseDeg);
}

// The white and red units a pilot sees: `angles` are the unit transition angles of one row.
export function papiAspect(elevationDeg, angles, transition = PAPI_TRANSITION_DEG) {
  const white = angles.filter(angle => papiWhite(elevationDeg, angle, transition) >= 0.5).length;
  return {white, red: angles.length - white};
}

// What the camera sees of one light: {code, rgb, seen}. `light`: {x, y, z, ax, az (unit axis, x and z), fwd, back,
// kind, angle}; `camera`: {x, y, z}. Mirrors the vertex shader.
export function lightLook(light, camera) {
  const dx = camera.x - light.x, dy = camera.y - light.y, dz = camera.z - light.z;
  const side = dx * light.ax + dz * light.az;
  const code = side >= 0 ? light.fwd : light.back;
  let rgb = PALETTE[code], seen = code > 0 ? 1 : 0;
  if (light.kind === PAPI_KIND) {
    const flat = Math.max(Math.hypot(dx, dz), 1e-3);
    const white = papiWhite(degrees(Math.atan2(dy, flat)), light.angle);
    rgb = PAPI_RED.map((red, i) => red + (PAPI_WHITE[i] - red) * white);
    const behind = -(dx * light.ax + dz * light.az) / flat;
    seen *= papiBeam(degrees(Math.acos(Math.min(1, Math.max(-1, behind)))));
  }
  return {code, rgb, seen};
}

// The scene's column legend, as indexes (`columns` from the manifest), for reading a row.
export function columnIndex(columns) {
  const index = Object.fromEntries(columns.map((name, i) => [name, i]));
  for (const name of ['id', 'lon', 'lat', 'kind', 'bearing', 'fwd', 'back', 'angle']) {
    if (index[name] === undefined) throw new Error(`airfield_lights: no column ${name}`);
  }
  return index;
}

// Rows of one tile as typed arrays in the scene frame: position (x, ground + height, z), axis and colours, kind
// and angle. `project(lon, lat)` gives [x, z]; `ground(x, z)` the terrain height there.
export function lightArrays(rows, columns, project, ground) {
  const c = columnIndex(columns);
  const n = rows.length;
  const out = {count: n, position: new Float32Array(3 * n), axis: new Float32Array(4 * n), spec: new Float32Array(2 * n),
    tier: new Uint8Array(n), along: new Float32Array(n), row: new Array(n), ids: new Array(n)};
  rows.forEach((row, i) => {
    const kind = row[c.kind];
    const [x, z] = project([row[c.lon], row[c.lat]]);
    const bearing = row[c.bearing] * Math.PI / 180;
    out.position.set([x, ground(x, z) + HEIGHT_M[kind], z], 3 * i);
    out.axis.set([Math.sin(bearing), -Math.cos(bearing), row[c.fwd], row[c.back]], 4 * i);   // z points south
    out.spec.set([kind, row[c.angle] ?? 0], 2 * i);
    out.tier[i] = TIER_OF[kind];
    const ax = Math.sin(bearing), az = -Math.cos(bearing);
    out.along[i] = x * ax + z * az;
    out.row[i] = `${kind}|${Math.round(row[c.bearing] / ROW_BEARING_DEG) % (360 / ROW_BEARING_DEG)}|${Math.floor((-x * az + z * ax) / ROW_STRIP_M)}`;
    out.ids[i] = row[c.id];
  });
  return out;
}

// Thinning a tier that does not fit the device: the lights of a tier are grouped into rows (one kind, one axis
// direction to 5 degrees, one lateral strip of 20 m across it: the two edges of a runway and of a taxiway are two
// rows, the three lights of a touchdown barrette three), each row ordered along its axis, and every k-th light of each
// row stays, the last one too. Both sides of a runway thin alike and the gaps stay even. `rows` is the number of
// lights per row; `keptAt` the lights k keeps of a row of n; `strideFor` the smallest k that fits `room`.
export const ROW_BEARING_DEG = 5, ROW_STRIP_M = 20;
export const keptAt = (n, k) => (n ? Math.ceil(n / k) + ((n - 1) % k ? 1 : 0) : 0);
export function strideFor(rows, room) {
  const total = rows.reduce((sum, n) => sum + n, 0);
  if (total <= room) return 1;
  if (room <= 0) return 0;
  for (let k = Math.max(2, Math.floor(total / room)); k <= total; k++) {
    if (rows.reduce((sum, n) => sum + keptAt(n, k), 0) <= room) return k;
  }
  return 0;
}

// Which lights of `tiles` a device with room for `cap` keeps: every light of a tier, tiers in order (TIERS), until one
// does not fit; that tier is thinned by rows (above) and the later tiers go. Returns one Uint8Array of 0/1 per tile.
export function selectLights(tiles, cap) {
  const keep = tiles.map(tile => new Uint8Array(tile.count));
  const counts = TIERS.map(() => 0);
  for (const tile of tiles) for (let i = 0; i < tile.count; i++) counts[tile.tier[i]]++;
  let room = cap;
  for (let tier = 0; tier < TIERS.length; tier++) {
    if (!counts[tier]) continue;
    if (counts[tier] <= room) {
      tiles.forEach((tile, t) => { for (let i = 0; i < tile.count; i++) if (tile.tier[i] === tier) keep[t][i] = 1; });
      room -= counts[tier];
      continue;
    }
    const rows = new Map();
    tiles.forEach((tile, t) => {
      for (let i = 0; i < tile.count; i++) {
        if (tile.tier[i] !== tier) continue;
        const row = rows.get(tile.row[i]) ?? rows.set(tile.row[i], []).get(tile.row[i]);
        row.push([tile.along[i], t, i]);
      }
    });
    const stride = strideFor([...rows.values()].map(row => row.length), room);
    if (!stride) break;
    for (const row of rows.values()) {
      row.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]);
      row.forEach(([, t, i], index) => { if (index % stride === 0 || index === row.length - 1) keep[t][i] = 1; });
    }
    break;
  }
  return keep;
}

// All loaded tiles (arrays of lightArrays, in a fixed order) into the buffers of a Points geometry. Returns the
// number of lights written. `into`: {position, axis, spec} typed arrays of at least `cap` lights.
export function mergeLights(tiles, cap, into) {
  const keep = selectLights(tiles, cap);
  let n = 0;
  for (let t = 0; t < tiles.length; t++) {
    const tile = tiles[t];
    for (let i = 0; i < tile.count; i++) {
      if (!keep[t][i]) continue;
      if (n >= cap) return n;
      into.position.set(tile.position.subarray(3 * i, 3 * i + 3), 3 * n);
      into.axis.set(tile.axis.subarray(4 * i, 4 * i + 4), 4 * n);
      into.spec.set(tile.spec.subarray(2 * i, 2 * i + 2), 2 * n);
      n++;
    }
  }
  return n;
}

// The device's budget: `profile.airfieldLights` lights, `?airfieldLights=N` overrides (0 turns the layer off), at
// most MAX_BUDGET: the buffers are allocated for the budget.
export const MAX_BUDGET = 50000;
export function lightBudget(search = globalThis.location?.search ?? '', profile = null) {
  const value = new URLSearchParams(search).get('airfieldLights');
  if (value !== null && /^\d+$/.test(value)) return Math.min(Number(value), MAX_BUDGET);
  return profile?.airfieldLights ?? 12000;
}

const glslArray = values => values.map(v => (Number.isInteger(v) ? v.toFixed(1) : String(v))).join(', ');
const glslColour = rgb => `vec3(${glslArray(rgb)})`;

export const VERTEX_SHADER = `
attribute vec4 aAxis;   // axis x, axis z (unit, scene frame), colour code toward +axis, toward -axis
attribute vec2 aSpec;   // kind, PAPI transition angle (degrees)
uniform float night, viewportHeight;
uniform vec3 palette[${PALETTE.length}];
varying vec4 vColour;
const float PAPI = ${PAPI_KIND}.;
const float TRANSITION = ${PAPI_TRANSITION_DEG};
const float BEAM = ${PAPI_BEAM_DEG}.;
const float BEAM_EDGE = ${PAPI_BEAM_EDGE_DEG}.;
const vec3 PAPI_WHITE = ${glslColour(PAPI_WHITE)};
const vec3 PAPI_RED = ${glslColour(PAPI_RED)};
const float GLOW[${KIND_ORDER.length}] = float[](${glslArray(GLOW_M)});
const float MIN_PX[${KIND_ORDER.length}] = float[](${glslArray(MIN_PX)});
const float MAX_PX[${KIND_ORDER.length}] = float[](${glslArray(MAX_PX)});
const float GAIN[${KIND_ORDER.length}] = float[](${glslArray(GAIN)});
void main() {
  int kind = int(aSpec.x + .5);
  vec3 toCamera = cameraPosition - position;
  float side = dot(toCamera.xz, aAxis.xy);
  float code = side >= 0. ? aAxis.z : aAxis.w;
  vec3 colour = palette[int(code + .5)];
  float seen = code > .5 ? 1. : 0.;
  if (kind == int(PAPI)) {
    float flat_ = max(length(toCamera.xz), 1e-3);
    float elevation = degrees(atan(toCamera.y, flat_));
    colour = mix(PAPI_RED, PAPI_WHITE, smoothstep(aSpec.y - .5 * TRANSITION, aSpec.y + .5 * TRANSITION, elevation));
    float behind = -dot(toCamera.xz, aAxis.xy) / flat_;
    seen *= 1. - smoothstep(BEAM - BEAM_EDGE, BEAM, degrees(acos(clamp(behind, -1., 1.))));
  }
  vec4 view = modelViewMatrix * vec4(position, 1.);
  float dist = length(view.xyz);
  // A point is one depth for all its pixels: pull it toward the camera by more than the depth resolution of the
  // ground it stands on, so a light never sinks into the pavement at a grazing angle.
  view.xyz -= normalize(view.xyz) * (.4 + .0015 * dist);
  float px = GLOW[kind] * projectionMatrix[1][1] * viewportHeight * .5 / max(dist, 1.);
  gl_PointSize = clamp(px, MIN_PX[kind], MAX_PX[kind]);
  float distant = .55 + .45 * smoothstep(.4, 3., px);
  float close = mix(1., .5, smoothstep(MAX_PX[kind], 4. * MAX_PX[kind], px));
  float on = smoothstep(${NIGHT_ON[0]}, ${NIGHT_ON[1]}, night);
  // A light of 2 px is covered by the soft edge of its glow: lift the small ones so a far row still reads as a row.
  float small = 1. - smoothstep(2., 8., gl_PointSize);
  vColour = vec4(colour * GAIN[kind], seen * on * distant * close * (1. + 3. * small));
  gl_Position = vColour.a > .002 ? projectionMatrix * view : vec4(0., 0., 2., 1.);
}`;

export const FRAGMENT_SHADER = `
varying vec4 vColour;
void main() {
  vec2 uv = gl_PointCoord * 2. - 1.;
  float r2 = dot(uv, uv);
  if (r2 > 1.) discard;
  float glow = 1.15 * exp(-3.5 * r2) + .22 * (1. - r2);
  gl_FragColor = vec4(vColour.rgb, min(1., vColour.a * glow));
}`;

// The layer of a streamed scene: add and remove tile records as they arrive and leave (tiles.js onChange), setNight
// from the clock, one Points object in `scene`. The lights of the leaf tiles come and go with them (a parent keeps
// none); the far set of each airfield (`manifest.airfield_lights.far`: PAPI, thresholds, approach lights, every edge
// light, every 2nd centre line and 3rd taxiway edge light) is in the manifest and always there, and the leaf tiles
// carry only the rows not in it. `elevation(x, z)` is the model's ground height, for the far set, whose tiles may
// be parents (or not loaded) when it is drawn.
const FAR = 'far';
export function createAirfieldLights({scene, manifest, project, render = () => {}, profile = null, search, elevation = null}) {
  const legend = manifest?.airfield_lights;
  const cap = lightBudget(search, profile);
  const tiles = new Map();
  if (!legend || !cap) {
    return {add() {}, remove() {}, setNight() {}, stats: () => ({enabled: false, loaded: 0, drawn: 0, cap, drawCalls: 0}),
      dispose() {}, object: null};
  }
  const geometry = new THREE.BufferGeometry();
  const buffers = {position: new Float32Array(3 * cap), axis: new Float32Array(4 * cap), spec: new Float32Array(2 * cap)};
  const attributes = {
    position: new THREE.BufferAttribute(buffers.position, 3), aAxis: new THREE.BufferAttribute(buffers.axis, 4),
    aSpec: new THREE.BufferAttribute(buffers.spec, 2),
  };
  for (const [name, attribute] of Object.entries(attributes)) {
    attribute.setUsage(THREE.DynamicDrawUsage);
    geometry.setAttribute(name, attribute);
  }
  geometry.setDrawRange(0, 0);
  const size = new THREE.Vector2();
  const uniforms = {
    night: {value: 0}, viewportHeight: {value: 1000}, palette: {value: PALETTE.map(rgb => new THREE.Vector3(...rgb))},
  };
  const material = new THREE.ShaderMaterial({
    uniforms, vertexShader: VERTEX_SHADER, fragmentShader: FRAGMENT_SHADER,
    transparent: true, depthWrite: false, depthTest: true, blending: THREE.AdditiveBlending, toneMapped: false, fog: false,
  });
  const points = new THREE.Points(geometry, material);
  points.name = 'Airfield lights';
  points.frustumCulled = false;     // the buffer holds every loaded tile's lights, at scene coordinates
  points.renderOrder = 20;
  points.visible = false;
  points.raycast = () => {};
  points.onBeforeRender = renderer => {
    const target = renderer.getRenderTarget();
    uniforms.viewportHeight.value = target ? target.height : renderer.getDrawingBufferSize(size).y;
  };
  scene.add(points);
  const far = legend.far?.length ? legend.far : null;
  let night = 0, pending = false, drawn = 0, total = 0;     // `drawn` is what the last rebuild wrote
  // Tiles arrive in bursts: one rebuild after them, before the next frame (three.js uploads the attributes when it
  // collects the frame's objects, before onBeforeRender, so a rebuild there would show a frame late, or never in a
  // viewer that renders on demand), and then the frame is asked for.
  function schedule() {
    refresh();
    if (pending) return;
    pending = true;
    queueMicrotask(() => { pending = false; rebuild(); render(); });
  }
  function placeFar() {
    if (!far) return;
    tiles.set(FAR, lightArrays(far, legend.columns, project, (x, z) => (elevation ? elevation(x, z) ?? 0 : 0)));
  }
  function rebuild() {
    placeFar();
    const ordered = [...tiles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, tile]) => tile);
    drawn = mergeLights(ordered, cap, buffers);
    geometry.setDrawRange(0, drawn);
    for (const attribute of Object.values(attributes)) attribute.needsUpdate = true;
    // Upload only the lights written, not the whole buffer of `cap` lights.
    for (const [attribute, width] of [[attributes.position, 3], [attributes.aAxis, 4], [attributes.aSpec, 2]]) {
      attribute.clearUpdateRanges();
      attribute.addUpdateRange(0, width * drawn);
    }
  }
  const refresh = () => { points.visible = night > NIGHT_ON[0] / 2 && (tiles.size > 0 || Boolean(far)); };
  if (far) schedule();                                      // the far set is there from the start
  const rowsOf = record => record.render?.airfield_lights ?? record.render?.manifest?.airfield_lights?.rows;
  return {
    add(record) {
      if (record.entry?.parent || record.key === FAR || tiles.has(record.key)) return;
      const rows = rowsOf(record);
      if (!rows?.length) return;
      const {elevation} = record.result ?? {};
      const ground = (x, z) => (elevation ? elevation(x, z) : 0);       // scene coordinates, like the tile's own elevation
      const arrays = lightArrays(rows, legend.columns, project, ground);
      tiles.set(record.key, arrays);
      total += arrays.count;
      schedule();
    },
    remove(record) {
      const gone = tiles.get(record.key);
      if (!gone) return;
      tiles.delete(record.key);
      total -= gone.count;
      schedule();
    },
    // The city clock's night factor, 0 by day to 1 at night.
    setNight(value) {
      night = value;
      uniforms.night.value = value;
      refresh();
    },
    stats: () => ({enabled: true, loaded: total + (far?.length ?? 0), tiles: tiles.size - (tiles.has(FAR) ? 1 : 0), far: far?.length ?? 0,
      drawn, cap, drawCalls: points.visible ? 1 : 0, night}),
    dispose() {
      scene.remove(points);
      geometry.dispose();
      material.dispose();
      tiles.clear();
      total = 0;
    },
    object: points,
  };
}
