// The things a construction site is made of, as low-poly models (parts.js). Each builder returns a THREE.Group; those with moving parts
// carry an `animate(seconds, busy)`. The models are fictional: yellow and orange machines of the usual kinds, not any contractor's.
import * as THREE from 'three';
import {MATERIAL, Parts} from './parts.js';

const YELLOW = 0xf2b705, DARK = 0x2b2f33, STEEL = 0x8a9096, GLASS = 0x34505f, ORANGE = 0xe8661a, WHITE = 0xeeeeee, RED = 0xc6281f, CONCRETE = 0xb3b0a8;
const mesh = (geometry, shadow = true) => { const m = new THREE.Mesh(geometry, MATERIAL); m.castShadow = shadow; m.receiveShadow = true; return m; };
const group = (...children) => { const g = new THREE.Group(); g.add(...children); return g; };

function tracks(p, length, width, gauge, height = 0.9) {
  for (const s of [-1, 1]) {
    p.box(0, height / 2, s * gauge / 2, length, height, width, DARK);
    p.box(0, height + 0.05, s * gauge / 2, length * 0.96, 0.12, width * 0.9, STEEL);
  }
  p.box(0, height * 0.8, 0, length * 0.7, height * 0.6, gauge, DARK);
}

// A tracked excavator: the turret and its boom swing as it digs.
export function excavator(color = YELLOW) {
  const base = new Parts();
  tracks(base, 4.2, 0.9, 2.2);
  base.cyl(0, 1.25, 0, 1.0, 1.1, 0.35, DARK, {segments: 14});
  const turret = new Parts();
  turret.box(0, 0.65, 0, 3.0, 1.05, 2.5, color);
  turret.box(-1.45, 0.75, 0, 0.9, 1.1, 2.4, DARK);          // counterweight
  turret.box(0.55, 1.65, -0.55, 1.5, 1.35, 1.2, color);      // cab
  turret.box(0.95, 1.7, -0.55, 0.8, 1.0, 1.1, GLASS);
  turret.box(1.0, 0.6, 0.85, 1.4, 0.5, 0.5, DARK);           // boom foot
  const boom = new Parts();
  boom.push(0, 0, 0, 0, 0.5);
  boom.box(1.9, 0, 0, 4.0, 0.55, 0.5, color);
  boom.pop().push(3.9, 1.65, 0, 0, -0.65);
  boom.box(1.25, 0, 0, 2.5, 0.38, 0.4, color);
  boom.push(2.5, 0, 0, 0, -0.9).box(0.4, -0.15, 0, 0.8, 0.7, 0.9, DARK).box(0.8, -0.5, 0, 0.3, 0.2, 0.9, STEEL).pop().pop();
  const boomMesh = mesh(boom.build()), turretMesh = mesh(turret.build());
  boomMesh.position.set(1.0, 1.0, 0.85);
  const turretGroup = group(turretMesh, boomMesh);
  turretGroup.position.y = 1.45;
  const g = group(mesh(base.build()), turretGroup);
  g.animate = (t, busy) => {
    const s = busy ? 1 : 0;
    boomMesh.rotation.z = -0.05 + s * 0.28 * Math.sin(t * 0.8);
    turretGroup.rotation.y = s * 0.55 * Math.sin(t * 0.35);
  };
  return g;
}

export function bulldozer() {
  const p = new Parts();
  tracks(p, 3.6, 0.8, 2.0, 0.85);
  p.box(0.1, 1.45, 0, 2.6, 1.0, 1.7, YELLOW);
  p.box(-0.3, 2.35, 0, 1.2, 1.2, 1.5, YELLOW);
  p.box(-0.1, 2.35, 0, 0.1, 0.9, 1.3, GLASS);
  p.box(-1.7, 1.2, 0, 0.9, 0.5, 1.2, DARK);                   // ripper
  p.box(2.5, 1.0, 0, 0.35, 1.25, 3.4, 0xd7a50a);              // blade
  p.box(2.35, 0.45, 0, 0.35, 0.18, 3.4, STEEL);
  for (const s of [-1, 1]) p.box(1.5, 1.0, s * 1.55, 1.8, 0.2, 0.2, DARK);
  p.cyl(0.6, 2.35, 0.6, 0.06, 0.06, 0.5, DARK, {segments: 6});
  return group(mesh(p.build()));
}

export function dumpTruck() {
  const p = new Parts(), bed = new Parts();
  p.box(0, 0.75, 0, 7.2, 0.5, 2.4, DARK);
  p.box(2.7, 1.9, 0, 1.9, 1.8, 2.3, YELLOW);
  p.box(3.25, 2.2, 0, 0.5, 0.9, 2.1, GLASS);
  for (const x of [-2.2, -0.9, 2.6]) for (const s of [-1, 1]) p.cyl(x, 0.55, s * 1.2, 0.55, 0.55, 0.45, 0x16181a, {axis: 'z', segments: 12});
  bed.box(0, 0.95, 0, 4.6, 1.2, 2.4, 0xc9a40a);
  bed.box(0, 1.65, 0, 4.4, 0.18, 2.5, 0x8d7507);
  const bedMesh = mesh(bed.build());
  bedMesh.position.set(-1.6, 0.8, 0);
  const g = group(mesh(p.build()), bedMesh);
  g.animate = (t, busy) => { bedMesh.rotation.z = busy ? Math.max(0, Math.sin(t * 0.25)) * 0.5 : 0; };
  return g;
}

export function roller() {
  const p = new Parts();
  p.box(0, 1.2, 0, 3.4, 1.0, 1.7, YELLOW);
  p.box(-0.3, 2.2, 0, 1.2, 1.1, 1.5, YELLOW);
  p.cyl(1.3, 0.75, 0, 0.75, 0.75, 1.9, 0x6b6f73, {axis: 'z', segments: 14});
  p.cyl(-1.3, 0.75, 0, 0.75, 0.75, 1.9, 0x6b6f73, {axis: 'z', segments: 14});
  return group(mesh(p.build()));
}

// A tower crane: mast and jib stand on a block; the jib turns slowly while people work.
export function towerCrane(height = 24, reach = 26) {
  const mast = new Parts(), top = new Parts();
  mast.box(0, 0.5, 0, 3.4, 1.0, 3.4, CONCRETE);
  for (let y = 1; y < height; y += 3) {
    for (const [x, z] of [[-0.6, -0.6], [0.6, -0.6], [-0.6, 0.6], [0.6, 0.6]]) mast.box(x, y + 1.5, z, 0.14, 3.0, 0.14, YELLOW);
    mast.box(0, y + 0.1, 0, 1.4, 0.1, 0.1, YELLOW);
    mast.push(0, y + 1.5, 0, 0, 0, 0).box(0, 0, 0, 1.45, 0.08, 0.08, YELLOW).pop();
  }
  top.box(0, 0.6, 0, 1.6, 1.2, 1.6, ORANGE);
  top.box(0, 1.6, 0, 1.6, 1.0, 1.6, ORANGE);                       // cab
  top.box(0.4, 1.6, 0, 0.1, 0.7, 1.3, GLASS);
  top.box(reach / 2 - 4, 3.2, 0, reach + 8, 0.4, 0.5, YELLOW);     // jib
  top.box(reach / 2 - 4, 3.0, 0, reach + 8, 0.12, 1.1, YELLOW);
  top.box(-6.5, 3.0, 0, 1.8, 1.4, 1.6, 0x5a5d60);                  // counterweight
  top.box(-2.2, 4.6, 0, 0.18, 3.0, 0.18, YELLOW);                  // tower head
  top.box(0, 4.4, 0, 1.6, 0.14, 0.14, YELLOW);
  const trolley = new Parts();
  trolley.box(0, 3.0, 0, 1.0, 0.45, 0.8, DARK).box(0, -1.5, 0, 0.05, 6.0, 0.05, DARK).box(0, -4.6, 0, 0.5, 0.3, 0.5, RED);
  const trolleyMesh = mesh(trolley.build());
  const topMesh = mesh(top.build());
  const turret = group(topMesh, trolleyMesh);
  turret.position.y = height;
  trolleyMesh.position.x = reach * 0.6;
  const g = group(mesh(mast.build()), turret);
  g.animate = (t, busy) => { turret.rotation.y = busy ? 0.8 * Math.sin(t * 0.07) + 0.3 : turret.rotation.y; trolleyMesh.position.x = reach * (0.55 + (busy ? 0.18 * Math.sin(t * 0.2) : 0)); };
  g.userData.top = height + 5;
  return g;
}

export function mixerTruck() {
  const p = new Parts(), drum = new Parts();
  p.box(0, 0.8, 0, 7.4, 0.5, 2.4, DARK);
  p.box(2.9, 1.9, 0, 1.8, 1.8, 2.3, ORANGE);
  p.box(3.45, 2.2, 0, 0.5, 0.9, 2.1, GLASS);
  for (const x of [-2.4, -1.2, 2.7]) for (const s of [-1, 1]) p.cyl(x, 0.55, s * 1.2, 0.55, 0.55, 0.45, 0x16181a, {axis: 'z', segments: 12});
  drum.cyl(0, 0, 0, 1.2, 0.5, 4.8, 0xd9d9d6, {axis: 'x', segments: 14});
  for (let i = -1; i <= 2; i++) drum.box(i * 1.1 - 0.5, 0, 0, 0.9, 2.5, 0.06, 0x9a9a96);
  const drumMesh = mesh(drum.build());
  drumMesh.position.set(-1.0, 2.2, 0);
  drumMesh.rotation.z = 0.12;
  return group(mesh(p.build()), drumMesh);
}

export function telehandler() {
  const p = new Parts();
  p.box(0, 0.85, 0, 4.0, 0.9, 1.9, ORANGE);
  p.box(0.9, 1.9, -0.45, 1.4, 1.3, 1.0, ORANGE);
  p.box(1.3, 1.95, -0.45, 0.4, 0.9, 0.9, GLASS);
  p.push(-0.8, 1.2, 0.5, 0, 0.35).box(2.4, 0.5, 0, 5.2, 0.45, 0.5, 0xc9540f).pop();
  p.box(4.4, 2.4, 0.5, 0.2, 0.2, 1.8, DARK);
  for (const [x, s] of [[1.4, 1], [1.4, -1], [-1.4, 1], [-1.4, -1]]) p.cyl(x, 0.62, s * 1.0, 0.62, 0.62, 0.45, 0x16181a, {axis: 'z', segments: 12});
  return group(mesh(p.build()));
}

export function container(color = 0x2f6fa8) {
  const p = new Parts();
  p.box(0, 1.3, 0, 6.0, 2.6, 2.4, color);
  for (let i = -2; i <= 2; i++) p.box(i * 1.1, 1.3, 1.22, 0.05, 2.5, 0.06, 0x1e4668);
  p.box(0.4, 1.4, 1.22, 1.1, 1.0, 0.05, 0xdfe7ee);
  p.box(-1.4, 1.4, 1.22, 1.1, 1.0, 0.05, 0xdfe7ee);
  p.box(0, 2.62, 0, 6.1, 0.1, 2.5, 0x8f9aa3);
  return group(mesh(p.build()));
}

export function pallets() {
  const p = new Parts();
  p.box(0, 0.08, 0, 2.2, 0.16, 1.4, 0x9a7b4f);
  p.box(0, 0.65, 0, 2.0, 1.0, 1.2, 0xb4553a);
  p.box(0, 0.72, 0.0, 2.02, 0.05, 1.22, 0xa04a32);
  const q = new Parts();
  q.box(0, 0.4, 0, 1.4, 0.8, 1.2, 0x7f7f7a);
  const second = mesh(q.build());
  second.position.set(2.5, 0, 0.2);
  return group(mesh(p.build()), second);
}

export function skip() {
  const p = new Parts();
  p.box(0, 0.7, 0, 3.4, 1.2, 1.7, 0xd6641f);
  p.box(0, 1.35, 0, 3.0, 0.2, 1.3, 0x5b4a3a);
  return group(mesh(p.build()));
}

export function concretePump() {
  const p = new Parts();
  p.box(0, 0.85, 0, 8.0, 0.5, 2.5, DARK);
  p.box(3.3, 2.0, 0, 2.0, 1.9, 2.4, RED);
  p.box(3.9, 2.35, 0, 0.5, 0.9, 2.2, GLASS);
  p.box(-1.0, 1.6, 0, 3.6, 1.1, 2.2, 0xd9d9d6);
  p.push(-0.4, 2.2, 0, 0, 0.4).box(2.0, 0, 0, 5.0, 0.35, 0.4, RED).pop();
  for (const x of [-2.8, -1.6, 3.0]) for (const s of [-1, 1]) p.cyl(x, 0.6, s * 1.25, 0.6, 0.6, 0.45, 0x16181a, {axis: 'z', segments: 12});
  return group(mesh(p.build()));
}

// Pipe sections, a stack of sleepers and a trench box: what lies in or beside a trench.
export function pipes(length = 6) {
  const p = new Parts();
  for (let i = 0; i < 3; i++) p.cyl(0, 0.45, (i - 1) * 1.0, 0.45, 0.45, length, i === 1 ? 0xe8661a : 0x6d7378, {axis: 'x', segments: 12});
  return group(mesh(p.build()));
}

export function spoilHeap(size = 3) {
  const p = new Parts();
  p.cyl(0, size * 0.4, 0, size * 0.18, size, size * 0.8, 0x7c5d3d, {segments: 9});
  p.cyl(size * 0.6, size * 0.25, size * 0.3, size * 0.1, size * 0.55, size * 0.5, 0x6d5233, {segments: 8});
  return group(mesh(p.build()));
}

// A person in a helmet and a high-visibility vest. `tone` varies the vest and the trousers.
export function worker(tone = 0) {
  const vest = [0xff7a00, 0xf2d200, 0xff5a1f][tone % 3], trousers = [0x2c3e57, 0x3b3f46, 0x4a5a3c][tone % 3];
  const p = new Parts();
  p.box(0, 0.42, -0.1, 0.2, 0.84, 0.18, trousers); p.box(0, 0.42, 0.1, 0.2, 0.84, 0.18, trousers);
  p.box(0, 1.14, 0, 0.26, 0.6, 0.42, vest);
  p.box(0, 1.2, 0, 0.28, 0.08, 0.44, 0xd9d9d0);
  p.box(0, 1.2, 0, 0.28, 0.54, 0.3, vest);
  p.box(0.02, 1.0, -0.28, 0.12, 0.5, 0.12, 0x34404f); p.box(0.02, 1.0, 0.28, 0.12, 0.5, 0.12, 0x34404f);
  p.sphere(0, 1.6, 0, 0.12, 0xd9a47c);
  p.sphere(0, 1.65, 0, 0.14, tone % 2 ? 0xf5f5f0 : 0xf2c200);
  p.box(0.06, 1.62, 0, 0.18, 0.04, 0.3, tone % 2 ? 0xf5f5f0 : 0xf2c200);
  return group(mesh(p.build(), false));
}
