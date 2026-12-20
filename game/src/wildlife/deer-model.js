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

export function createDeer({stag = false, scale = 1} = {}) {
  const root = new THREE.Group();
  const body = new THREE.Group();
  root.add(body);
  const s = stag ? 1.14 : 1;
  body.scale.setScalar(scale * s);
  const hip = 0.66;
  part(body, box(0.4, 0.4, 0.62, 0, 0.3), 'coat', 0, 0.82, 0);          // chest and shoulders
  part(body, box(0.38, 0.38, 0.6, -0.01, -0.28), 'coat', 0, 0.8, 0);   // hindquarters
  part(body, box(0.36, 0.1, 0.9), 'belly', 0, 0.64, 0.02);
  part(body, box(0.28, 0.07, 1.0), 'back', 0, 1.04, -0.02);
  part(body, box(0.3, 0.3, 0.06), 'rump', 0, 0.86, -0.6);
  const tail = part(body, box(0.05, 0.2, 0.05, -0.1, 0), 'tail', 0, 0.98, -0.62);
  tail.rotation.x = 0.35;
  const legs = [];
  for (const [x, z, front] of [[0.12, 0.38, true], [-0.12, 0.38, true], [0.12, -0.4, false], [-0.12, -0.4, false]]) {
    const joint = new THREE.Group();
    joint.position.set(x, hip, z);
    part(joint, box(0.085, hip * 0.82, 0.085, -hip * 0.41), 'coat', 0, 0, 0);
    part(joint, box(0.08, 0.05, 0.1, 0, 0.01), 'hoof', 0, -hip * 0.82 - 0.02, 0);
    body.add(joint);
    legs.push({joint, front, side: x > 0 ? 1 : -1});
  }
  const neck = new THREE.Group();
  neck.position.set(0, 0.96, 0.46);
  part(neck, box(0.16, 0.17, 0.48, 0, 0.24), 'coat', 0, 0, 0);
  const head = new THREE.Group();
  head.position.set(0, 0, 0.5);
  part(head, box(0.14, 0.16, 0.3, 0, 0.08), 'head', 0, 0, 0);
  part(head, box(0.1, 0.09, 0.1, 0, 0.0), 'hoof', 0, -0.02, 0.2);
  for (const side of [-1, 1]) {
    const ear = part(head, box(0.04, 0.15, 0.07), 'head', side * 0.1, 0.12, -0.02);
    ear.rotation.z = -side * 0.5;
    if (stag) {
      const antler = new THREE.Group();
      antler.position.set(side * 0.06, 0.12, -0.04);
      antler.rotation.set(-0.35, 0, -side * 0.35);
      part(antler, box(0.025, 0.4, 0.025, 0.2), 'antler', 0, 0, 0);
      const flat = part(antler, palm(), 'antler', 0, 0.38, 0);
      flat.rotation.y = side > 0 ? 0 : Math.PI;
      flat.scale.set(side * 1.0, 1, 1);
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
