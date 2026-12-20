// A fallow deer drawn from boxes: a body, four legs that swing from the hip, a neck that lifts or lowers the head, ears, a pale
// rump and a short tail; the stags also carry broad antlers. Faces +z, standing on y = 0. `pose(animal)` sets the joints from the
// state of the herd (herd.js): the gait ('idle', 'walk' or 'bound'), the leg phase and how far the head is down.
import * as THREE from 'three';

const COLORS = {coat: '#8e7254', back: '#6d563e', belly: '#d3c7ab', rump: '#f0e8d3', head: '#7a6248', hoof: '#2a2420', antler: '#d9ceb1', tail: '#2d2620'};
const materials = new Map();
const material = key => {
  if (!materials.has(key)) materials.set(key, new THREE.MeshStandardMaterial({color: COLORS[key], roughness: 0.92, metalness: 0}));
  return materials.get(key);
};
const geometries = new Map();
const box = (w, h, d, dy = 0, dz = 0) => {
  const key = [w, h, d, dy, dz].join('/');
  if (!geometries.has(key)) { const g = new THREE.BoxGeometry(w, h, d); g.translate(0, dy, dz); geometries.set(key, g); }
  return geometries.get(key);
};
function palm() {
  if (!geometries.has('palm')) {
    const shape = new THREE.Shape();
    shape.moveTo(0, 0); shape.lineTo(0.05, 0.2); shape.lineTo(0.2, 0.34); shape.lineTo(0.14, 0.2); shape.lineTo(0.3, 0.2);
    shape.lineTo(0.2, 0.08); shape.lineTo(0.12, 0);
    const g = new THREE.ExtrudeGeometry(shape, {depth: 0.025, bevelEnabled: false});
    g.translate(-0.05, 0, -0.012);
    geometries.set('palm', g);
  }
  return geometries.get('palm');
}

function part(parent, geometry, key, x = 0, y = 0, z = 0, shadow = true) {
  const mesh = new THREE.Mesh(geometry, material(key));
  mesh.position.set(x, y, z);
  mesh.castShadow = shadow;
  mesh.raycast = () => {};
  parent.add(mesh);
  return mesh;
}

const unitSphere = () => {
  if (!geometries.has('sphere')) geometries.set('sphere', new THREE.SphereGeometry(1, 12, 9));
  return geometries.get('sphere');
};
function ellipsoid(parent, key, rx, ry, rz, x, y, z) {
  const mesh = part(parent, unitSphere(), key, x, y, z);
  mesh.scale.set(rx, ry, rz);
  return mesh;
}
// A tapered cylinder hanging from its top (legs) or lying along +z from its start (the neck).
function taper(parent, key, top, bottom, length, along, x, y, z) {
  const id = ['taper', top, bottom, length, along].join('/');
  if (!geometries.has(id)) {
    const g = new THREE.CylinderGeometry(top, bottom, length, 8);
    if (along) { g.rotateX(Math.PI / 2); g.translate(0, 0, length / 2); } else g.translate(0, -length / 2, 0);
    geometries.set(id, g);
  }
  return part(parent, geometries.get(id), key, x, y, z);
}

export function createDeer({stag = false, scale = 1} = {}) {
  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);
  body.scale.setScalar(scale * (stag ? 1.14 : 1));
  const hip = 0.68;
  ellipsoid(body, 'coat', 0.2, 0.22, 0.36, 0, 0.88, 0.26);            // chest and shoulders
  ellipsoid(body, 'coat', 0.2, 0.21, 0.34, 0, 0.86, -0.26);           // hindquarters
  ellipsoid(body, 'coat', 0.19, 0.2, 0.42, 0, 0.86, 0);               // the middle
  ellipsoid(body, 'belly', 0.17, 0.1, 0.46, 0, 0.72, 0.02);
  ellipsoid(body, 'back', 0.1, 0.05, 0.5, 0, 1.04, -0.02);
  ellipsoid(body, 'rump', 0.15, 0.17, 0.05, 0, 0.86, -0.58);
  const tail = taper(body, 'tail', 0.03, 0.015, 0.2, false, 0, 0.98, -0.6);
  tail.rotation.x = -0.25;
  const legs = [];
  for (const [x, z, front] of [[0.11, 0.34, true], [-0.11, 0.34, true], [0.11, -0.38, false], [-0.11, -0.38, false]]) {
    const joint = new THREE.Group();
    joint.position.set(x, hip, z);
    taper(joint, 'coat', 0.06, 0.028, hip - 0.04, false, 0, 0, 0);
    ellipsoid(joint, 'hoof', 0.033, 0.035, 0.05, 0, -hip + 0.02, 0.01);
    body.add(joint);
    legs.push({joint, front, side: x > 0 ? 1 : -1});
  }
  const neck = new THREE.Group();
  neck.position.set(0, 0.96, 0.46);
  taper(neck, 'coat', 0.065, 0.11, 0.5, true, 0, 0, 0);
  const head = new THREE.Group();
  head.position.set(0, 0, 0.52);
  ellipsoid(head, 'head', 0.075, 0.085, 0.16, 0, 0, 0.08);
  ellipsoid(head, 'hoof', 0.04, 0.035, 0.05, 0, -0.02, 0.24);
  for (const side of [-1, 1]) {
    const ear = ellipsoid(head, 'head', 0.025, 0.09, 0.04, side * 0.09, 0.08, -0.03);
    ear.rotation.z = -side * 0.6;
    if (stag) {
      const antler = new THREE.Group();
      antler.position.set(side * 0.06, 0.1, -0.02);
      antler.rotation.set(-0.35, 0, -side * 0.35);
      part(antler, box(0.025, 0.4, 0.025, 0.2), 'antler', 0, 0, 0);
      const flat = part(antler, palm(), 'antler', 0, 0.36, 0);
      flat.scale.set(side * 1.1, 1.1, 1);
      head.add(antler);
    }
  }
  neck.add(head);
  body.add(neck);
  root.userData = {legs, neck, head, body};

  function pose(a) {
    const {legs: legList} = root.userData;
    body.position.y = a.lift;
    const bound = a.gait === 'bound', walk = a.gait === 'walk';
    const phase = a.leg;
    for (const leg of legList) {
      let angle = 0;
      if (bound) angle = leg.front ? 0.5 - 1.3 * Math.sin(Math.PI * phase) : -0.5 + 1.3 * Math.sin(Math.PI * phase);
      else if (walk) angle = 0.45 * Math.sin(2 * Math.PI * (phase + (leg.front === (leg.side > 0) ? 0 : 0.5)));
      leg.joint.rotation.x = angle;
    }
    body.rotation.x = bound ? -0.3 * Math.cos(Math.PI * phase) : walk ? 0.02 * Math.sin(4 * Math.PI * phase) : 0;
    neck.rotation.x = -0.75 + 1.65 * a.head + (bound ? 0.2 : 0);
    head.rotation.x = 0.35 - 0.5 * a.head;
    root.position.set(a.x, a.y, a.z);
    root.rotation.set(0, a.yaw, 0);
    body.rotation.x += a.pitch * 0.8;
  }
  return {group: root, pose, dispose() {}};
}
