// SPDX-License-Identifier: GPL-3.0-or-later
// The meshes of the things that stand on an airfield (airfield-objects.js, harness/airfield_objects.py): control tower,
// windsock, jet bridge, floodlight mast, fence, and the ground vehicles. Low-poly, built here from boxes, prisms and
// frusta: no downloaded models. Every part is one non-indexed geometry with flat normals, a colour per vertex and a
// `aGlow` per vertex (1 where the part is lit at night: tower cab windows, mast lamps, beacons).
//
// Frame of a part: x across, y up, the front at -z (heading 0 is north, which is -z in the scene), the origin on the
// ground at the centre of the footprint (the tower cab and the mast head: at the top of the shaft or pole). A part that
// is stretched per instance says so: `stretch` names the axes the row's size parameters scale.
//
// The colours are one neutral airport palette: white, yellow, high-visibility orange and lime, steel and dark rubber. No
// operator branding.
import * as THREE from 'three';

export const PALETTE = {
  white: '#eceeec', yellow: '#f0c000', orange: '#f26a00', lime: '#c8e600', steel: '#aab2b6', grey: '#6b7377', dark: '#2a2e32',
  rubber: '#1d1f21', tyre: '#3d4246', glass: '#2c4659', red: '#bf1e1b', concrete: '#a8a59d', amber: '#ffb000', blue: '#2a5db0', sock: '#ff6a00',
  bag: '#4b4339', bagLight: '#8b7a62',
};
const colours = new Map();
const rgb = name => {
  if (!colours.has(name)) { const c = new THREE.Color(PALETTE[name] ?? name); colours.set(name, [c.r, c.g, c.b]); }
  return colours.get(name);
};

export const WHEEL_SCALE = 0.78, WHEEL_INSET_M = 0.06;
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

// Convex solids, each face a polygon oriented away from the solid's centre, so winding never depends on how the
// points were listed.
export class Shape {
  constructor() { this.pos = []; this.col = []; this.glow = []; }
  get triangles() { return this.pos.length / 9; }
  poly(points, colour, glow, centre) {
    const c = rgb(colour);
    for (let i = 1; i < points.length - 1; i++) {
      let a = points[0], b = points[i], d = points[i + 1];
      const centroid = [(a[0] + b[0] + d[0]) / 3, (a[1] + b[1] + d[1]) / 3, (a[2] + b[2] + d[2]) / 3];
      if (dot(cross(sub(b, a), sub(d, a)), sub(centroid, centre)) < 0) [b, d] = [d, b];
      this.pos.push(...a, ...b, ...d);
      for (let k = 0; k < 3; k++) { this.col.push(...c); this.glow.push(glow); }
    }
    return this;
  }
  // x0..x1 across, y0..y1 up, z0..z1 along (front at z0). `faces` recolours sides: top, bottom, front, back, left, right.
  box([x0, y0, z0], [x1, y1, z1], colour, glow = 0, faces = {}) {
    const centre = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
    const p = (x, y, z) => [x, y, z];
    const sides = {
      top: [p(x0, y1, z0), p(x1, y1, z0), p(x1, y1, z1), p(x0, y1, z1)],
      bottom: [p(x0, y0, z0), p(x1, y0, z0), p(x1, y0, z1), p(x0, y0, z1)],
      front: [p(x0, y0, z0), p(x1, y0, z0), p(x1, y1, z0), p(x0, y1, z0)],
      back: [p(x0, y0, z1), p(x1, y0, z1), p(x1, y1, z1), p(x0, y1, z1)],
      left: [p(x0, y0, z0), p(x0, y1, z0), p(x0, y1, z1), p(x0, y0, z1)],
      right: [p(x1, y0, z0), p(x1, y1, z0), p(x1, y1, z1), p(x1, y0, z1)],
    };
    for (const [name, points] of Object.entries(sides)) {
      const face = faces[name];
      this.poly(points, face?.colour ?? face ?? colour, face?.glow ?? glow, centre);
    }
    return this;
  }
  // A convex profile [[z, y], ...] extruded across from x0 to x1 (a ramp, a bonnet, a cab).
  extrude(profile, x0, x1, colour, glow = 0) {
    const centre = [(x0 + x1) / 2, profile.reduce((s, q) => s + q[1], 0) / profile.length, profile.reduce((s, q) => s + q[0], 0) / profile.length];
    const at = (x, [z, y]) => [x, y, z];
    const n = profile.length;
    this.poly(profile.map(q => at(x0, q)), colour, glow, centre);
    this.poly(profile.map(q => at(x1, q)), colour, glow, centre);
    for (let i = 0; i < n; i++) {
      const a = profile[i], b = profile[(i + 1) % n];
      this.poly([at(x0, a), at(x1, a), at(x1, b), at(x0, b)], colour, glow, centre);
    }
    return this;
  }
  // A frustum of `seg` sides along an axis from t0 to t1 about the centre line through (a, b) (the two other
  // coordinates): radii r0 at t0 and r1 at t1; `caps` 'both', 'start', 'end' or 'none'.
  frustum(axis, a, b, t0, t1, r0, r1, seg, colour, glow = 0, caps = 'both', turn = 0.5) {
    const at = (t, r, i) => {
      const angle = 2 * Math.PI * (i + turn) / seg, u = Math.cos(angle) * r, v = Math.sin(angle) * r;
      return axis === 'y' ? [a + u, t, b + v] : axis === 'x' ? [t, a + u, b + v] : [a + u, b + v, t];
    };
    const mid = axis === 'y' ? [a, (t0 + t1) / 2, b] : axis === 'x' ? [(t0 + t1) / 2, a, b] : [a, b, (t0 + t1) / 2];
    for (let i = 0; i < seg; i++) {
      const j = (i + 1) % seg;
      this.poly([at(t0, r0, i), at(t0, r0, j), at(t1, r1, j), at(t1, r1, i)], colour, glow, mid);
    }
    if (caps === 'both' || caps === 'start') this.poly(Array.from({length: seg}, (_, i) => at(t0, r0, i)), colour, glow, mid);
    if (caps === 'both' || caps === 'end') this.poly(Array.from({length: seg}, (_, i) => at(t1, r1, i)), colour, glow, mid);
    return this;
  }
  // A wheel on the axle at height r: centre (x, r, z), width w, with the outer cap towards `side` (1 right, -1 left).
  wheel(x, z, r, w, side, colour = 'tyre', seg = 6) {
    const inner = x - side * w / 2, outer = x + side * w / 2;
    return this.frustum('x', r, z, Math.min(inner, outer), Math.max(inner, outer), r, r, seg, colour, 0, side > 0 ? 'end' : 'start', 0);
  }
  // Wheels at the given z on both sides. The numbers are the ones drawn for the body: the wheels are WHEEL_SCALE of that
  // radius and width, dark grey, and their outer faces sit WHEEL_INSET_M inside the line the old track gave, under the
  // body's overhang, so the body and not the tyres makes the silhouette.
  wheels(positions, r, w, halfTrack, colour = 'tyre') {
    const rr = r * WHEEL_SCALE, ww = w * WHEEL_SCALE, centre = halfTrack - w / 2 - WHEEL_INSET_M + ww / 2;
    for (const z of positions) for (const side of [-1, 1]) this.wheel(side * centre, z, rr, ww, side, colour);
    return this;
  }
  geometry() {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    geometry.setAttribute('aGlow', new THREE.Float32BufferAttribute(this.glow, 1));
    geometry.computeVertexNormals();            // non-indexed: one normal per face
    geometry.userData.triangles = this.triangles;
    return geometry;
  }
}

const shape = fn => { const s = new Shape(); fn(s); return s; };

// ----------------------------------------------------------------------------------------------------------- structures
// Tapered tower shaft, unit height and diameter at the foot: the row stretches it to (diameter, height, diameter).
export const SHAFT_TOP_RATIO = 0.62;
const towerShaft = () => shape(s => {
  s.frustum('y', 0, 0, 0, 1, 0.5, 0.5 * SHAFT_TOP_RATIO, 10, 'concrete', 0, 'end');
});
// The cab, 10 m wide at the reference, origin at the top of the shaft: a skirt, a glazed band leaning out, a roof with
// an overhang, antennas on the roof. Stretched uniformly by cab width / 10.
export const CAB_REFERENCE_M = 10;
const towerCab = () => shape(s => {
  s.frustum('y', 0, 0, 0, 1.2, 2.2, 4.4, 8, 'concrete', 0, 'none');                       // skirt from the shaft top to the floor of the cab
  s.frustum('y', 0, 0, 1.2, 1.6, 4.4, 4.7, 8, 'dark', 0, 'none');                         // floor slab edge
  s.frustum('y', 0, 0, 1.6, 4.0, 4.7, 5.5, 8, 'glass', 1, 'none');                        // glazing, leaning out
  s.frustum('y', 0, 0, 4.0, 4.6, 5.9, 5.9, 8, 'white', 0, 'both');                        // roof slab with overhang
  s.box([-0.15, 4.6, -0.15], [0.15, 8.0, 0.15], 'steel');                                 // antenna mast
  s.box([-1.1, 6.6, -0.08], [1.1, 6.7, 0.08], 'steel');                                   // yardarm
  s.box([-1.6, 4.6, 1.4], [-0.6, 5.2, 2.4], 'grey');                                      // radar / equipment box
  s.box([-0.2, 8.0, -0.2], [0.2, 8.4, 0.2], 'red', 1);                                    // obstruction light
});
const windsockPole = () => shape(s => { s.frustum('y', 0, 0, 0, 1, 0.07, 0.04, 6, 'white', 0, 'end'); });  // unit height: stretched by pole height
// The sock hangs from the top of the pole, points along -z and droops: bands alternate orange and white.
export const SOCK_DROOP_DEG = 25, SOCK_LENGTH_M = 3.6;
const windsockSock = () => shape(s => {
  const bands = 6, step = SOCK_LENGTH_M / bands, droop = SOCK_DROOP_DEG * Math.PI / 180;
  s.box([-0.04, -0.07, -0.04], [0.04, 0.07, 0.04], 'steel');                              // swivel
  for (let i = 0; i < bands; i++) {
    const t0 = i * step, t1 = (i + 1) * step;
    const r0 = 0.44 - 0.26 * (t0 / SOCK_LENGTH_M), r1 = 0.44 - 0.26 * (t1 / SOCK_LENGTH_M);
    // a frustum along z, then pitched down by the droop about the pole top
    const band = new Shape().frustum('z', 0, 0, -t0, -t1, r0, r1, 6, i % 2 ? 'white' : 'sock', 0, 'none');
    for (let k = 0; k < band.pos.length; k += 3) {
      const y = band.pos[k + 1], z = band.pos[k + 2];
      band.pos[k + 1] = y * Math.cos(droop) + z * Math.sin(droop);                          // rotate (y, z) about x by -droop: the tip falls
      band.pos[k + 2] = -y * Math.sin(droop) + z * Math.cos(droop);
    }
    s.pos.push(...band.pos); s.col.push(...band.col); s.glow.push(...band.glow);
  }
});
// Jet bridge, rotunda at the origin, the cab end at +length towards -z. Floor level 3.2 m: a door sill of a narrow-body.
export const BRIDGE = {floor: 3.2, height: 2.4, width: 2.7, cabLength: 3.2, rotundaRadius: 1.9};
const bridgeTunnel = () => shape(s => {                // unit length along -z: stretched to the tunnel length
  const {floor, height, width} = BRIDGE;
  s.box([-width / 2, floor - 0.25, -1], [width / 2, floor + height, 0], 'steel', 0, {bottom: 'grey', top: 'white'});
  s.box([-width / 2 - 0.03, floor + 0.7, -1], [-width / 2 + 0.03, floor + height - 0.35, 0], 'glass');
  s.box([width / 2 - 0.03, floor + 0.7, -1], [width / 2 + 0.03, floor + height - 0.35, 0], 'glass');
});
const bridgeRotunda = () => shape(s => {
  const {floor, height, rotundaRadius: r} = BRIDGE;
  s.frustum('y', 0, 0, floor - 0.25, floor + height + 0.15, r, r, 10, 'white', 0, 'both');
  s.frustum('y', 0, 0, 0, floor - 0.25, 0.45, 0.45, 8, 'grey', 0, 'end');
});
const bridgeCab = () => shape(s => {                   // origin at the centre of the cab, front at -z
  const {floor, height, width, cabLength: l} = BRIDGE, w = width + 0.5;
  s.box([-w / 2, floor - 0.35, -l / 2], [w / 2, floor + height + 0.1, l / 2], 'white', 0, {bottom: 'grey'});
  s.box([-w / 2 - 0.02, floor + 0.55, -l / 2 - 0.02], [w / 2 + 0.02, floor + height - 0.3, -l / 2 + 1.1], 'glass');   // windscreen
  s.box([-w / 2 + 0.1, floor - 0.1, -l / 2 - 0.3], [w / 2 - 0.1, floor + height - 0.1, -l / 2], 'rubber');           // the rubber canopy at the door
  s.box([-0.3, 0, -0.3], [0.3, floor - 0.35, 0.3], 'yellow');                                                         // column
  s.box([-1.0, 0.55, -0.25], [1.0, 0.85, 0.25], 'grey');                                                              // bogie
  s.wheel(-0.9, 0, 0.36, 0.24, -1); s.wheel(0.9, 0, 0.36, 0.24, 1);
});
export const MAST_BASE_RADIUS_M = 0.4, MAST_TOP_RADIUS_M = 0.2;
const mastPole = () => shape(s => { s.frustum('y', 0, 0, 0, 1, MAST_BASE_RADIUS_M, MAST_TOP_RADIUS_M, 8, 'steel', 0, 'end'); });
// A mast head with `heads` lamp banks round its ring (airfield_objects `p2`, the lamp heads of the row).
export const MAST_HEADS_MIN = 2, MAST_HEADS_MAX = 8, MAST_HEADS_DEFAULT = 4;
const mastHead = heads => () => shape(s => {           // origin at the top of the pole: a ring platform and the lamp banks
  s.frustum('y', 0, 0, 0, 0.35, 1.3, 1.9, 8, 'grey', 0, 'both');
  for (let i = 0; i < heads; i++) {
    const angle = 2 * Math.PI * i / heads, x = Math.sin(angle) * 1.55, z = -Math.cos(angle) * 1.55;
    const bank = new Shape().box([-0.55, 0.35, -0.12], [0.55, 1.15, 0.12], 'dark', 0, {front: {colour: 'white', glow: 1}});
    for (let k = 0; k < bank.pos.length; k += 3) {      // turn the bank outward (about y by `angle`) and move it to the ring
      const px = bank.pos[k], pz = bank.pos[k + 2];
      bank.pos[k] = x + px * Math.cos(angle) - pz * Math.sin(angle);               // the bank's front (-z) turns to point away from the pole
      bank.pos[k + 2] = z + px * Math.sin(angle) + pz * Math.cos(angle);
    }
    s.pos.push(...bank.pos); s.col.push(...bank.col); s.glow.push(...bank.glow);
  }
});
const MAST_HEAD_PARTS = Object.fromEntries(Array.from({length: MAST_HEADS_MAX - MAST_HEADS_MIN + 1}, (_, i) => {
  const n = MAST_HEADS_MIN + i;
  return [`mastHead${n}`, {build: mastHead(n), tris: 28 + 12 * n}];
}));
// A fence panel: a double-sided quad, unit height and length along z; the material draws the wire (airfield-objects.js).
const fencePanel = () => {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, -1, 0, 0, 0, 0, 1, 0, 0, 0, -1, 0, 1, 0, 0, 1, -1], 3));
  geometry.setAttribute('normal', new THREE.Float32BufferAttribute([1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0], 3));
  geometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1], 2));
  geometry.setAttribute('color', new THREE.Float32BufferAttribute(new Array(18).fill(0.55), 3));
  geometry.setAttribute('aGlow', new THREE.Float32BufferAttribute(new Array(6).fill(0), 1));
  geometry.userData.triangles = 2;
  return geometry;
};

// ---------------------------------------------------------------------------------------------------- ground vehicles
// The footprints are the Python side's (harness/airfield_objects.py VEHICLES, length along the front x width).
const gpu = () => shape(s => {
  s.box([-0.6, 0.4, -1.0], [0.6, 1.4, 1.1], 'yellow', 0, {top: 'steel'});
  s.box([-0.62, 0.95, -0.9], [0.62, 1.05, 0.95], 'dark');                                  // louvre band
  s.box([-0.06, 0.35, -1.3], [0.06, 0.45, -1.0], 'grey');                                  // tow bar
  s.wheels([-0.6, 0.7], 0.3, 0.2, 0.55, 'tyre');
});
const tug = () => shape(s => {
  s.box([-0.7, 0.3, -1.4], [0.7, 0.8, 1.4], 'yellow');
  s.box([-0.62, 0.8, -1.4], [0.62, 1.3, -0.15], 'yellow');                                 // bonnet
  s.box([-0.65, 1.3, -0.1], [0.65, 1.75, 1.1], 'glass');                                   // cab glazing
  s.box([-0.7, 1.75, -0.2], [0.7, 1.85, 1.2], 'white');                                    // roof
  s.box([-0.1, 1.85, 0.5], [0.1, 2.05, 0.7], 'amber', 1);                                  // beacon
  s.wheels([-0.85, 0.9], 0.38, 0.26, 0.65, 'tyre');
});
const cart = () => shape(s => {
  s.box([-0.95, 0.38, -1.5], [0.95, 0.52, 1.5], 'steel');
  s.box([-0.95, 0.52, -1.5], [-0.88, 1.15, 1.5], 'grey');                                  // side boards
  s.box([0.88, 0.52, -1.5], [0.95, 1.15, 1.5], 'grey');
  s.box([-0.88, 0.52, 1.43], [0.88, 1.15, 1.5], 'grey');
  s.box([-0.8, 0.52, -1.3], [-0.05, 1.0, -0.2], 'bag');                                    // bags
  s.box([0.1, 0.52, -1.2], [0.82, 1.1, 0.1], 'bagLight');
  s.box([-0.7, 0.52, 0.3], [0.5, 0.95, 1.35], 'bag');
  s.box([-0.06, 0.3, -2.1], [0.06, 0.4, -1.5], 'grey');                                    // draw bar to the vehicle in front
  s.wheels([-1.05, 1.05], 0.25, 0.18, 0.88, 'tyre');
});
const stairs = () => shape(s => {                       // platform at the front (-z), steps down to the back
  s.box([-1.1, 0.5, -3.4], [1.1, 1.2, 1.7], 'white');                                     // chassis
  s.box([-1.1, 1.2, -3.4], [1.1, 2.3, -1.85], 'white', 0, {front: 'glass'});                // cab
  s.box([-0.95, 2.3, -3.4], [0.95, 2.7, -1.5], 'yellow', 0, {top: 'steel'});               // platform
  for (const x of [-0.93, 0.93]) {                                                         // open platform rails: two posts and a top rail a side
    s.box([x - 0.03, 2.7, -3.3], [x + 0.03, 3.5, -3.24], 'yellow');
    s.box([x - 0.03, 2.7, -1.6], [x + 0.03, 3.5, -1.54], 'yellow');
    s.box([x - 0.03, 3.44, -3.3], [x + 0.03, 3.5, -1.54], 'yellow');
  }
  for (let i = 0; i < 6; i++) {                          // sawtooth steps: tread i from z = -1.5 + 0.8 i
    const z0 = -1.5 + 0.82 * i;
    s.box([-0.7, 0.45, z0], [0.7, 2.7 - 0.36 * (i + 1), z0 + 0.82], i % 2 ? 'steel' : 'white', 0, {top: 'steel'});
  }
  s.extrude([[-1.5, 3.5], [-1.5, 3.4], [3.4, 1.3], [3.4, 1.4]], -0.98, -0.9, 'yellow');   // handrails along the stairs
  s.extrude([[-1.5, 3.5], [-1.5, 3.4], [3.4, 1.3], [3.4, 1.4]], 0.9, 0.98, 'yellow');
  s.wheels([-2.4, 0.9], 0.45, 0.3, 1.0, 'tyre');
});
const beltLoader = () => shape(s => {                   // the belt rises towards the front (-z), the aircraft's hold
  s.box([-1.0, 0.45, -1.2], [1.0, 1.3, 3.3], 'white');
  s.box([-1.0, 1.3, 1.9], [1.0, 2.6, 3.3], 'white', 0, {back: 'glass'});                    // cab at the back
  s.extrude([[2.1, 1.4], [-3.2, 3.5], [-3.3, 3.7], [2.1, 1.7]], -0.45, 0.45, 'dark');       // the belt
  s.extrude([[2.1, 1.4], [-3.2, 3.5], [-3.2, 3.3]], -0.6, -0.5, 'yellow');                  // side rails and frame
  s.extrude([[2.1, 1.4], [-3.2, 3.5], [-3.2, 3.3]], 0.5, 0.6, 'yellow');
  s.extrude([[0.3, 1.3], [-1.2, 1.3], [-1.2, 2.1]], -0.3, 0.3, 'grey');                     // support strut
  s.wheels([-0.6, 2.4], 0.42, 0.28, 0.95, 'tyre');
});
const bowser = () => shape(s => {
  s.box([-1.0, 0.55, -4.5], [1.0, 1.0, 4.5], 'dark');                                      // chassis
  s.box([-1.1, 1.0, -4.5], [1.1, 3.0, -2.9], 'white', 0, {front: 'white'});                 // cab
  s.box([-1.04, 1.75, -4.53], [1.04, 2.75, -4.47], 'glass');                                // windscreen
  for (const x of [-1.1, 1.1]) s.box([x - (x < 0 ? 0.05 : 0), 1.75, -4.2], [x + (x < 0 ? 0 : 0.05), 2.75, -3.2], 'glass');   // side windows
  s.box([-1.1, 1.0, -4.5], [1.1, 1.25, -2.9], 'yellow', 0, {top: 'yellow'});               // bumper band
  s.frustum('z', 0, 2.15, -2.6, 4.2, 1.1, 1.1, 8, 'white', 0, 'both');                      // tank
  s.frustum('z', 0, 2.15, -0.5, 0.5, 1.13, 1.13, 8, 'red', 0, 'none');                      // band
  s.frustum('z', 0, 2.15, 1.7, 2.7, 1.13, 1.13, 8, 'yellow', 0, 'none');
  s.box([-1.1, 1.0, 2.9], [1.1, 2.0, 4.5], 'grey');                                        // pump cabinet at the back
  s.box([-0.25, 3.25, -0.2], [0.25, 3.35, 1.4], 'steel');                                  // walkway on the tank
  s.wheels([-3.3, 1.3, 3.3], 0.52, 0.3, 1.0, 'tyre');
});
const bus = () => shape(s => {
  s.box([-1.27, 0.4, -6.0], [1.27, 1.5, 6.0], 'yellow');
  s.box([-1.27, 1.5, -6.0], [1.27, 3.0, 6.0], 'white');
  for (const x of [-1.27, 1.27]) {                                                        // a continuous dark window band along each side, broken by doors
    const x0 = x < 0 ? x - 0.07 : x, x1 = x < 0 ? x : x + 0.07;
    s.box([x0, 1.65, -5.6], [x1, 2.85, -2.4], 'glass');
    s.box([x0, 1.65, 2.2], [x1, 2.85, 5.6], 'glass');
    s.box([x0, 0.55, -1.7], [x1, 2.8, -0.1], 'grey');                                     // door leaf (the bus is boarded on one side only, drawn on both)
  }
  s.box([-1.15, 1.65, -6.07], [1.15, 2.9, -5.98], 'glass');                                // windscreen
  s.box([-1.15, 1.65, 5.98], [1.15, 2.85, 6.05], 'glass');                                 // rear window
  s.box([-1.1, 3.0, -2.0], [1.1, 3.35, 2.2], 'grey');                                      // roof unit
  s.wheels([-4.1, 0.0, 4.1], 0.5, 0.3, 1.2, 'tyre');
});
const followMe = () => shape(s => {
  s.box([-0.93, 0.3, -2.3], [0.93, 0.95, 2.3], 'yellow');
  s.extrude([[-0.9, 0.95], [-0.3, 1.5], [1.3, 1.5], [1.9, 0.95]], -0.85, 0.85, 'glass');
  s.box([-0.5, 1.5, -0.2], [0.5, 1.58, 1.1], 'white');                                      // roof
  s.box([-0.5, 1.58, 0.2], [0.5, 1.7, 0.45], 'amber', 1);                                   // light bar
  s.box([-0.55, 1.7, 0.05], [0.55, 2.15, 0.12], 'yellow', 0, {front: 'white', back: 'white'}); // the sign board on the roof
  s.wheels([-1.45, 1.45], 0.33, 0.22, 0.82, 'tyre');
});
const deicer = () => shape(s => {
  s.box([-1.0, 0.55, -4.75], [1.0, 1.0, 4.75], 'dark');
  s.box([-1.1, 1.0, -4.75], [1.1, 3.0, -3.1], 'orange', 0, {front: 'glass'});
  s.box([-1.1, 1.0, -2.8], [1.1, 2.4, 4.75], 'orange');                                    // tank body
  s.extrude([[2.5, 2.4], [-1.5, 3.1], [-4.7, 4.3], [-4.7, 4.6], [-1.4, 3.4], [2.5, 2.7]], -0.18, 0.18, 'steel');   // boom
  s.box([-0.85, 4.1, -5.5], [0.85, 5.3, -4.3], 'orange', 0, {front: 'glass'});             // basket
  s.box([-0.12, 2.4, 2.2], [0.12, 2.9, 2.7], 'grey');                                      // pivot
  s.wheels([-3.4, 1.4, 3.6], 0.52, 0.3, 1.1, 'tyre');
});
const fireTruck = () => shape(s => {
  s.box([-1.1, 0.55, -5.25], [1.1, 1.0, 5.25], 'dark');
  s.box([-1.3, 1.0, -5.25], [1.3, 3.1, -2.9], 'red', 0, {front: 'glass'});                  // crew cab
  s.box([-1.3, 1.0, -2.8], [1.3, 3.0, 5.25], 'red');                                       // body
  s.box([-1.32, 1.5, -2.0], [1.32, 1.75, 4.8], 'white');                                   // stripe
  s.frustum('y', 0, -2.2, 3.0, 3.35, 0.45, 0.45, 6, 'grey', 0, 'both');                    // roof turret
  s.box([-0.08, 3.12, -4.1], [0.08, 3.28, -2.2], 'grey');                                  // turret barrel
  s.box([-0.7, 3.0, 1.4], [0.7, 3.4, 4.6], 'steel');                                       // ladder on the roof
  s.box([-0.9, 3.1, -3.3], [0.9, 3.25, -3.0], 'blue', 1);                                  // light bar
  s.wheels([-3.6, 1.7, 3.9], 0.55, 0.32, 1.22, 'tyre');
});

// What the far level of detail of a vehicle looks like: a box of the footprint and height, in the vehicle's colour.
export const FAR_BOXES = {
  gpu: {size: [1.3, 1.4, 2.6], colour: 'yellow'}, tug: {size: [1.5, 1.8, 2.8], colour: 'yellow'},
  cart: {size: [1.9, 1.15, 3.0], colour: 'grey'}, stairs: {size: [2.4, 3.2, 6.8], colour: 'white'},
  beltloader: {size: [2.2, 3.3, 6.6], colour: 'white'}, bowser: {size: [2.5, 3.2, 9.0], colour: 'white'},
  bus: {size: [2.55, 3.1, 12.0], colour: 'yellow'}, followme: {size: [1.9, 1.5, 4.6], colour: 'yellow'},
  deicer: {size: [2.6, 4.8, 9.5], colour: 'orange'}, firetruck: {size: [2.6, 3.2, 10.5], colour: 'red'},
};

// name -> {build, tris (the budget per part in triangles)}. The budgets are the contract of docs/BUILD.md and are checked
// by tests/airfield-objects.test.js.
export const PARTS = {
  towerShaft: {build: towerShaft, tris: 40}, towerCab: {build: towerCab, tris: 130},
  windsockPole: {build: windsockPole, tris: 24}, windsockSock: {build: windsockSock, tris: 100},
  bridgeTunnel: {build: bridgeTunnel, tris: 48}, bridgeRotunda: {build: bridgeRotunda, tris: 90}, bridgeCab: {build: bridgeCab, tris: 130},
  mastPole: {build: mastPole, tris: 32}, ...MAST_HEAD_PARTS,
  fence: {build: fencePanel, tris: 2},
  gpu: {build: gpu, tris: 160}, tug: {build: tug, tris: 190}, cart: {build: cart, tris: 220},
  stairs: {build: stairs, tris: 300}, beltloader: {build: beltLoader, tris: 220}, bowser: {build: bowser, tris: 300},
  bus: {build: bus, tris: 240}, followme: {build: followMe, tris: 170}, deicer: {build: deicer, tris: 260}, firetruck: {build: fireTruck, tris: 280},
};
// A kind is a row of the scene: the parts it draws, the most it draws in triangles, and its far level of detail.
export const KIND_BUDGET = {
  tower: 170, windsock: 124, jetbridge: 268, mast: 32 + 28 + 12 * MAST_HEADS_MAX, fence: 2, stairs: 300, baggage: 190 + 3 * 220, beltloader: 220, gpu: 160,
  bowser: 300, bus: 240, followme: 170, deicer: 260, firetruck: 280,
};
export const FAR_BOX_TRIANGLES = 12;
// The geometry of a part (built on each call: the caller owns and disposes it).
export function buildPart(name) {
  const built = PARTS[name].build();
  return built instanceof Shape ? built.geometry() : built;
}
