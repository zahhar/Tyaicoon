// The small things of a site: fences, cones, road signs, flashing lamps, scaffolds. Positions are in scene metres; the builders return
// geometry or meshes ready to add. Sign faces are drawn on canvases, so no image is loaded.
import * as THREE from 'three';
import {MATERIAL, Parts} from './parts.js';

const GREY = 0xa4abb2, ORANGE = 0xf0701a, WHITE = 0xf1f1ee, RED = 0xc6281f;

// A fence along a line of points: posts and rails with a net between them, in concrete feet.
export function fenceGeometry(points, {height = 1.2, panel = 3.2, net = 0xf0701a, post = GREY, ground}) {
  const p = new Parts();
  for (let i = 0; i < points.length; i++) {
    const a = points[i], b = points[(i + 1) % points.length];
    const length = Math.hypot(b.x - a.x, b.z - a.z);
    if (length < 0.3) continue;
    const yaw = -Math.atan2(b.z - a.z, b.x - a.x), pieces = Math.max(1, Math.round(length / panel));
    for (let k = 0; k < pieces; k++) {
      const mx = a.x + (b.x - a.x) * (k + 0.5) / pieces, mz = a.z + (b.z - a.z) * (k + 0.5) / pieces, w = length / pieces;
      const y = ground(mx, mz);
      p.push(mx, y, mz, yaw);
      p.box(0, height / 2, 0, w - 0.1, height * 0.82, 0.03, net);
      p.box(0, height, 0, w, 0.06, 0.06, post);
      p.box(0, 0.12, 0, w, 0.05, 0.05, post);
      for (const s of [-1, 1]) { p.box(s * (w / 2 - 0.05), height / 2, 0, 0.06, height, 0.06, post); p.box(s * (w / 2 - 0.05), 0.07, 0, 0.5, 0.14, 0.35, 0x8d8d88); }
      p.pop();
    }
  }
  return p.build();
}

// Red and white barrier boards, the kind that stand in front of a trench.
export function barrierGeometry(points, {ground, spacing = 4}) {
  const p = new Parts();
  for (const q of points) {
    const y = ground(q.x, q.z);
    p.push(q.x, y, q.z, -Math.atan2(q.dz, q.dx));
    p.box(0, 0.85, 0, 2.2, 0.28, 0.05, WHITE);
    for (const s of [-0.9, -0.3, 0.3, 0.9]) p.box(s, 0.85, 0.03, 0.3, 0.28, 0.02, RED);
    p.box(0, 0.5, 0, 2.2, 0.28, 0.05, WHITE);
    for (const s of [-0.6, 0, 0.6, 1.2]) p.box(s - 0.3, 0.5, 0.03, 0.3, 0.28, 0.02, RED);
    for (const s of [-1, 1]) p.box(s * 1.0, 0.4, 0, 0.07, 0.8, 0.07, GREY);
    p.pop();
  }
  void spacing;
  return p.build();
}

export function coneGeometry(points, {ground}) {
  const p = new Parts();
  for (const q of points) {
    const y = ground(q.x, q.z);
    p.cyl(q.x, y + 0.3, q.z, 0.04, 0.17, 0.6, ORANGE, {segments: 8});
    p.cyl(q.x, y + 0.32, q.z, 0.07, 0.11, 0.1, WHITE, {segments: 8});
    p.box(q.x, y + 0.02, q.z, 0.4, 0.04, 0.4, 0x2b2b2b);
  }
  return p.build();
}

const textures = new Map();
function drawSign(kind) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 128;
  const g = canvas.getContext('2d');
  g.clearRect(0, 0, 128, 128);
  if (kind === 'warning') {
    g.fillStyle = '#c6281f'; g.beginPath(); g.moveTo(64, 6); g.lineTo(122, 112); g.lineTo(6, 112); g.closePath(); g.fill();
    g.fillStyle = '#fff'; g.beginPath(); g.moveTo(64, 26); g.lineTo(104, 102); g.lineTo(24, 102); g.closePath(); g.fill();
    g.fillStyle = '#111'; g.beginPath(); g.arc(60, 56, 6, 0, 7); g.fill();       // a person digging
    g.fillRect(54, 62, 12, 22); g.fillRect(48, 82, 10, 14); g.fillRect(62, 82, 10, 14);
    g.save(); g.translate(72, 72); g.rotate(-0.6); g.fillRect(-2, -18, 4, 30); g.restore();
    g.beginPath(); g.moveTo(74, 88); g.lineTo(92, 92); g.lineTo(78, 96); g.closePath(); g.fill();
  } else if (kind === 'limit') {
    g.fillStyle = '#fff'; g.beginPath(); g.arc(64, 64, 58, 0, 7); g.fill();
    g.strokeStyle = '#c6281f'; g.lineWidth = 14; g.beginPath(); g.arc(64, 64, 52, 0, 7); g.stroke();
    g.fillStyle = '#111'; g.font = 'bold 54px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('30', 64, 68);
  } else {
    g.fillStyle = '#f2c200'; g.fillRect(4, 24, 120, 80);
    g.strokeStyle = '#111'; g.lineWidth = 6; g.strokeRect(7, 27, 114, 74);
    g.fillStyle = '#111'; g.font = 'bold 19px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText('BAUSTELLE', 64, 52);
    g.fillRect(24, 74, 80, 8); g.beginPath(); g.moveTo(104, 66); g.lineTo(118, 78); g.lineTo(104, 90); g.closePath(); g.fill();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}
const signTexture = kind => { if (!textures.has(kind)) textures.set(kind, drawSign(kind)); return textures.get(kind); };
const signMaterials = new Map();
function signMaterial(kind) {
  if (!signMaterials.has(kind)) signMaterials.set(kind, (m => { m.userData.snow = 0; return m; })(new THREE.MeshStandardMaterial({map: signTexture(kind), transparent: true, alphaTest: 0.4, side: THREE.DoubleSide, roughness: 0.8, metalness: 0})));
  return signMaterials.get(kind);
}

// A road sign on a post, its face turned along `yaw` (the way the sign looks).
export function signPost(kind, yaw = 0) {
  const post = new Parts();
  post.cyl(0, 1.2, 0, 0.035, 0.035, 2.4, 0x55595d, {segments: 6});
  const g = new THREE.Group();
  const stand = new THREE.Mesh(post.build(), MATERIAL);
  stand.castShadow = true;
  const size = kind === 'baustelle' ? 1.1 : 0.9;
  const face = new THREE.Mesh(new THREE.PlaneGeometry(size, size), signMaterial(kind));
  face.position.set(0.04, 2.05, 0);
  face.rotation.y = Math.PI / 2;
  face.castShadow = true;
  g.add(stand, face);
  g.rotation.y = yaw;
  return g;
}

// Flashing amber lamps: two shared materials that take turns, so a row of lamps flashes in alternation.
export const lampMaterials = [0, 1].map(() => new THREE.MeshBasicMaterial({color: 0xffb000, toneMapped: false}));
export function lampPost(phase = 0) {
  const g = new THREE.Group(), post = new Parts();
  post.cyl(0, 0.7, 0, 0.03, 0.03, 1.4, 0x55595d, {segments: 6});
  post.box(0, 1.55, 0, 0.3, 0.1, 0.3, 0x2b2b2b);
  g.add(new THREE.Mesh(post.build(), MATERIAL));
  const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.15, 10, 8), lampMaterials[phase % 2]);
  bulb.position.y = 1.75;
  g.add(bulb);
  return g;
}

// Scaffolding along a wall from `a` to `b` (x, z), standing out from it on the side of `out` (a unit normal), `height` metres high.
export function scaffoldGeometry(a, b, out, {ground, height}) {
  const p = new Parts();
  const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (length < 2) return null;
  const dx = (b[0] - a[0]) / length, dz = (b[1] - a[1]) / length, bays = Math.max(1, Math.round(length / 2.4)), w = length / bays;
  const y0 = ground((a[0] + b[0]) / 2, (a[1] + b[1]) / 2), lift = 2.0, levels = Math.max(1, Math.floor(height / lift));
  const at = (s, o) => [a[0] + dx * s + out[0] * o, a[1] + dz * s + out[1] * o];
  p.push(a[0], y0 - 0.5, a[1], -Math.atan2(dz, dx));
  // local frame: x along the wall, z towards the outside when `out` is to the left of the walking direction; mirrored otherwise
  const flip = (out[0] * -dz + out[1] * dx) >= 0 ? 1 : -1;
  const top = levels * lift + 0.5;
  for (let i = 0; i <= bays; i++) for (const o of [0.25, 1.15]) p.box(i * w, top / 2, flip * o, 0.06, top, 0.06, GREY);
  for (let l = 0; l <= levels; l++) {
    const y = 0.5 + l * lift;
    p.box(length / 2, y, flip * 0.25, length, 0.06, 0.06, GREY);
    p.box(length / 2, y, flip * 1.15, length, 0.06, 0.06, GREY);
    if (l > 0) {
      p.box(length / 2, y + 0.04, flip * 0.7, length, 0.05, 0.9, 0xa98458);          // the deck of planks
      p.box(length / 2, y + 0.5, flip * 1.15, length, 0.05, 0.05, GREY);              // the guard rail
      p.box(length / 2, y + 1.0, flip * 1.15, length, 0.05, 0.05, GREY);
    }
  }
  for (let i = 0; i < bays; i += 2) for (let l = 0; l < levels; l++) {                    // diagonal braces on the outside
    const y = 0.5 + l * lift + lift / 2, run = Math.min(w, 2.4);
    p.push(i * w + run / 2, y, flip * 1.15, 0, 0, (l % 2 ? -1 : 1) * Math.atan2(lift, run)).box(0, 0, 0, Math.hypot(lift, run), 0.04, 0.04, GREY).pop();
  }
  p.pop();
  void at;
  const net = new Parts();
  net.push(a[0], y0 - 0.5, a[1], -Math.atan2(dz, dx)).box(length / 2, top / 2 + 0.5, flip * 1.2, length, top - 0.5, 0.02, 0x4d7a54).pop();
  return {frame: p.build(), net: net.build()};
}
export const netMaterial = new THREE.MeshStandardMaterial({vertexColors: true, transparent: true, opacity: 0.55, roughness: 1, side: THREE.DoubleSide, depthWrite: false});
netMaterial.userData.snow = 0;
