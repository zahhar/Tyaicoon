// The bodies of the station's trains (station-trains.js): cars drawn from the consist of the call (harness/rail_service.py
// `consists`), each car one vertex-coloured mesh plus one mesh of lamps. Every car faces +z, the way the train runs: the front
// car ends in a cab with a sloping windscreen, a destination sign and two white headlights, the rear car in a cab with red
// tail lights, and the cars between are joined by bellows. A rule's livery fields (`body`, `accent` stripe, `lower` skirt
// band, `door`, `roof`, `nose`, `windows`) and `style` choose the look:
//   dosto  double-deck coach (two window rows, 4.6 m): SBB IR/S-Bahn, DB IC 2
//   emu    single-deck multiple unit with a cab at each end
//   gtw    articulated unit: short low middle module under a roof pod (Stadler GTW)
//   dmu    diesel railcar
import * as THREE from 'three';

export const STYLES = new Set(['dosto', 'emu', 'gtw', 'dmu']);
const GLASS = '#1d2329', SKIRT = '#3b3f43', LAMP = '#fff4d6', TAIL = '#ff2b1f', SIGN = '#ffae2a', BELLOWS = '#2c2f33';

export const styleOf = consist => STYLES.has(consist.style) ? consist.style : (consist.height_m ?? 4) >= 4.4 ? 'dosto' : 'emu';

// Lengths of the cars along the train, front car first. The gaps between them are part of `length_m`.
export function carLengths(consist) {
  const count = Math.max(1, Math.round(consist.cars ?? 1));
  const gap = consist.gap_m ?? (styleOf(consist) === 'gtw' ? 0.5 : 0.8);
  const usable = Math.max(count * 4, (consist.length_m ?? 75) - gap * (count - 1));
  const weights = Array.from({length: count}, (_, i) => styleOf(consist) === 'gtw' && count >= 3 && i > 0 && i < count - 1 ? 0.62 : 1);
  const total = weights.reduce((a, b) => a + b, 0);
  return {gap, lengths: weights.map(w => usable * w / total)};
}

class Mesh {
  constructor() { this.position = []; this.normal = []; this.color = []; }
  // Four corners counter-clockwise seen from outside.
  quad(a, b, c, d, hex) {
    this.tri(a, b, c, hex);
    this.tri(a, c, d, hex);
  }
  tri(a, b, c, hex) {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
    let n = [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]];
    const length = Math.hypot(...n) || 1;
    n = n.map(x => x / length);
    const {r, g, b: blue} = new THREE.Color(hex);
    for (const p of [a, b, c]) { this.position.push(...p); this.normal.push(...n); this.color.push(r, g, blue); }
  }
  box(x0, x1, y0, y1, z0, z1, hex) {
    const P = (x, y, z) => [x, y, z];
    this.quad(P(x1, y0, z1), P(x1, y0, z0), P(x1, y1, z0), P(x1, y1, z1), hex);   // +x
    this.quad(P(x0, y0, z0), P(x0, y0, z1), P(x0, y1, z1), P(x0, y1, z0), hex);   // -x
    this.quad(P(x0, y1, z1), P(x1, y1, z1), P(x1, y1, z0), P(x0, y1, z0), hex);   // +y
    this.quad(P(x0, y0, z0), P(x1, y0, z0), P(x1, y0, z1), P(x0, y0, z1), hex);   // -y
    this.quad(P(x0, y0, z1), P(x1, y0, z1), P(x1, y1, z1), P(x0, y1, z1), hex);   // +z
    this.quad(P(x1, y0, z0), P(x0, y0, z0), P(x0, y1, z0), P(x1, y1, z0), hex);   // -z
  }
  geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.position, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.normal, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.color, 3));
    return g;
  }
}

const liveries = c => ({
  body: c.body ?? '#f2f2f2', accent: c.accent ?? null, lower: c.lower ?? null, door: c.door ?? c.accent ?? '#8a9094',
  roof: c.roof ?? '#8e9497', nose: c.nose ?? c.body ?? '#f2f2f2', glass: c.windows ?? GLASS, skirt: c.skirt ?? SKIRT,
});

// The cab: from the end of the box (z0) to the nose tip (z1 = z0 + depth) the sides, roof and floor taper to a front face.
// `dir` is +1 for the front cab and -1 for the rear one, which is the same shape turned round.
function cab(body, lamps, {w, h, z0, depth, dir, colors, front}) {
  const y = f => (f - 0.5) * h;
  const z1 = z0 + dir * depth;
  const half = w / 2, tip = w * 0.43;
  const yLow = y(0.15), yTop = y(0.94), fLow = y(0.22), fTop = y(0.66);
  const B = (x, yy, z) => [x, yy, z];
  const wind = dir > 0 ? (a, b, c, d, hex) => body.quad(a, b, c, d, hex) : (a, b, c, d, hex) => body.quad(d, c, b, a, hex);
  // sides (flip winding for the rear cab so that normals still face out)
  const side = (sgn) => {
    const x0 = sgn * half, x1 = sgn * tip;
    const a = B(x0, yLow, z0), b = B(x0, yTop, z0), c = B(x1, fTop, z1), d = B(x1, fLow, z1);
    const outward = sgn * dir > 0;
    if (outward) body.quad(a, d, c, b, colors.nose); else body.quad(a, b, c, d, colors.nose);
  };
  side(1); side(-1);
  // roof: slopes from the box top down to the top of the front face
  const roofA = B(-half, yTop, z0), roofB = B(half, yTop, z0), roofC = B(tip, fTop, z1), roofD = B(-tip, fTop, z1);
  if (dir > 0) body.quad(roofA, roofD, roofC, roofB, colors.nose); else body.quad(roofA, roofB, roofC, roofD, colors.nose);
  // floor
  const floorA = B(-half, yLow, z0), floorB = B(half, yLow, z0), floorC = B(tip, fLow, z1), floorD = B(-tip, fLow, z1);
  if (dir > 0) body.quad(floorA, floorB, floorC, floorD, colors.skirt); else body.quad(floorA, floorD, floorC, floorB, colors.skirt);
  // front face
  const frontQuad = (x0, x1, f0, f1, hex, dz = 0.01) => {
    const a = B(x0, y(f0), z1 + dir * dz), b = B(x1, y(f0), z1 + dir * dz), c = B(x1, y(f1), z1 + dir * dz), d = B(x0, y(f1), z1 + dir * dz);
    if (dir > 0) body.quad(a, b, c, d, hex); else body.quad(b, a, d, c, hex);
  };
  frontQuad(-tip, tip, 0.22, 0.66, colors.nose, 0);
  if (colors.lower) frontQuad(-tip, tip, 0.22, 0.34, colors.lower);
  frontQuad(-tip * 0.86, tip * 0.86, 0.43, 0.63, colors.glass, 0.015);
  // the windscreen continues up the sloping roof
  const slope = (f0, f1, hex) => {
    const at = f => [z0 + (z1 - z0) * f, yTop + (fTop - yTop) * f];
    const [za, ya] = at(f0), [zb, yb] = at(f1);
    const xa = half + (tip - half) * f0, xb = half + (tip - half) * f1;
    const lift = 0.015;
    const a = B(-xa * 0.86, ya + lift, za), b = B(xa * 0.86, ya + lift, za), c = B(xb * 0.86, yb + lift, zb), d = B(-xb * 0.86, yb + lift, zb);
    if (dir > 0) body.quad(a, d, c, b, hex); else body.quad(a, b, c, d, hex);
  };
  slope(0.35, 0.99, colors.glass);
  // lamps: head lights (white) at the front, tail lights (red) at the back, a destination sign above the windscreen
  const lamp = (x, f0, f1, width, hex) => {
    const a = B(x - width / 2, y(f0), z1 + dir * 0.03), b = B(x + width / 2, y(f0), z1 + dir * 0.03);
    const c = B(x + width / 2, y(f1), z1 + dir * 0.03), d = B(x - width / 2, y(f1), z1 + dir * 0.03);
    if (dir > 0) lamps.quad(a, b, c, d, hex); else lamps.quad(b, a, d, c, hex);
  };
  const lampHex = front ? LAMP : TAIL;
  const sideX = tip * 0.72, size = Math.min(0.36, w * 0.12);
  lamp(-sideX, 0.26, 0.26 + size / h, size, lampHex);
  lamp(sideX, 0.26, 0.26 + size / h, size, lampHex);
  if (front) {
    lamp(0, 0.255, 0.255 + size / h, size * 1.3, LAMP);
    const signA = B(-tip * 0.5, y(0.645), z1 + 0.05), signB = B(tip * 0.5, y(0.645), z1 + 0.05);
    const signC = B(tip * 0.5, y(0.665), z1 + 0.05), signD = B(-tip * 0.5, y(0.665), z1 + 0.05);
    lamps.quad(signA, signB, signC, signD, SIGN);
  }
}

function carGeometry({length, gap, w, h, style, colors, front, rear, last, middle}) {
  const body = new Mesh(), lamps = new Mesh();
  const y = f => (f - 0.5) * h;
  const cabDepth = style === 'gtw' ? 1.6 : style === 'dmu' ? 1.9 : 2.4;
  const zFront = front ? length / 2 - cabDepth : length / 2;
  const zRear = rear ? -length / 2 + cabDepth : -length / 2;
  // underframe, body, roof
  body.box(-w * 0.43, w * 0.43, y(0), y(0.17), zRear, zFront, colors.skirt);
  body.box(-w / 2, w / 2, y(0.15), y(0.94), zRear, zFront, colors.body);
  body.box(-w * 0.37, w * 0.37, y(0.94), y(1), zRear, zFront, colors.roof);
  if (colors.lower) for (const sgn of [-1, 1]) body.box(sgn * w / 2, sgn * (w / 2 + 0.012), y(0.15), y(0.31), zRear, zFront, colors.lower);
  if (colors.accent) for (const sgn of [-1, 1]) body.box(sgn * w / 2, sgn * (w / 2 + 0.012), y(0.34), y(0.385), zRear, zFront, colors.accent);
  // doors and windows between them
  const span = zFront - zRear;
  const doors = span > 9 ? [zRear + Math.min(2.6, span * 0.16), zFront - Math.min(2.6, span * 0.16)] : [(zRear + zFront) / 2];
  const doorW = 1.3;
  const rows = style === 'dosto' ? [[0.405, 0.52], [0.6, 0.84]] : [[0.5, 0.84]];
  const cuts = [zRear + 0.5, ...doors.flatMap(d => [d - doorW / 2 - 0.12, d + doorW / 2 + 0.12]), zFront - 0.5];
  for (const sgn of [-1, 1]) {
    for (let i = 0; i < cuts.length; i += 2) {
      const a = cuts[i], b = cuts[i + 1];
      if (b - a < 0.8) continue;
      for (const [f0, f1] of rows) body.box(sgn * (w / 2), sgn * (w / 2 + 0.018), y(f0), y(f1), a, b, colors.glass);
    }
    for (const d of doors) {
      body.box(sgn * w / 2, sgn * (w / 2 + 0.022), y(0.2), y(0.9), d - doorW / 2, d + doorW / 2, colors.door);
      body.box(sgn * (w / 2 + 0.022), sgn * (w / 2 + 0.03), y(0.58), y(0.84), d - doorW * 0.32, d + doorW * 0.32, colors.glass);
    }
  }
  // roof equipment
  if (style === 'dosto') {
    body.box(-w * 0.25, w * 0.25, y(1), y(1) + 0.28, -length * 0.3, -length * 0.3 + 2.6, colors.roof);
    body.box(-w * 0.25, w * 0.25, y(1), y(1) + 0.28, length * 0.12, length * 0.12 + 2.6, colors.roof);
  } else if (style === 'gtw' && middle) {
    body.box(-w * 0.34, w * 0.34, y(1), y(1) + 0.55, -length * 0.4, length * 0.4, colors.roof);
    for (const k of [-0.25, 0, 0.25]) body.box(-w * 0.2, w * 0.2, y(1) + 0.55, y(1) + 0.64, length * (k - 0.07), length * (k + 0.07), colors.skirt);
  } else {
    body.box(-w * 0.2, w * 0.2, y(1), y(1) + 0.3, -length * 0.15, length * 0.15, colors.roof);
  }
  // bellows to the next car behind this one
  if (!last) body.box(-w * 0.44, w * 0.44, y(0.18), y(0.9), -length / 2 - gap - 0.05, -length / 2 + 0.05, BELLOWS);
  if (front) cab(body, lamps, {w, h, z0: zFront, depth: cabDepth, dir: 1, colors, front: true});
  if (rear) cab(body, lamps, {w, h, z0: zRear, depth: cabDepth, dir: -1, colors, front: false});
  return {body: body.geometry(), lamps: lamps.geometry()};
}

let sharedMaterials = null;
const materials = () => sharedMaterials ??= {
  body: new THREE.MeshStandardMaterial({vertexColors: true, roughness: 0.55, metalness: 0.12, side: THREE.DoubleSide}),
  lamps: new THREE.MeshBasicMaterial({vertexColors: true, toneMapped: false, fog: false}),
};

// A train of `consist.cars` cars, the front car first (children[0]); each car's group carries userData.length. The train
// group's userData: gap (metres between cars) and dispose().
export function buildTrain(consist) {
  const style = styleOf(consist), colors = liveries(consist);
  const {gap, lengths} = carLengths(consist);
  const w = consist.width_m ?? 2.9, h = consist.height_m ?? 4;
  const group = new THREE.Group();
  const geometries = [];
  const {body: bodyMaterial, lamps: lampMaterial} = materials();
  lengths.forEach((length, i) => {
    const {body, lamps} = carGeometry({length, gap, w, h, style, colors, front: i === 0, rear: i === lengths.length - 1,
      last: i === lengths.length - 1, middle: i > 0 && i < lengths.length - 1});
    geometries.push(body, lamps);
    const car = new THREE.Group();
    const bodyMesh = new THREE.Mesh(body, bodyMaterial), lampMesh = new THREE.Mesh(lamps, lampMaterial);
    bodyMesh.castShadow = true;
    bodyMesh.receiveShadow = true;
    car.add(bodyMesh, lampMesh);
    car.userData.length = length;
    group.add(car);
  });
  group.userData.gap = gap;
  group.userData.style = style;
  group.userData.dispose = () => geometries.forEach(g => g.dispose());
  return group;
}
