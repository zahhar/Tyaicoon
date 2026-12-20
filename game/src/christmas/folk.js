// People in winter: children skating on the rink, someone shovelling snow, a family building a snowman, carol singers with lanterns.
// Fictional and small, drawn from the same low-poly parts as the construction sites; they move only while the camera is near them.
import * as THREE from 'three';
import {Parts} from '../sites/parts.js';

const COATS = [0xc8202b, 0x2c6fb5, 0x2f8f5b, 0xe8a317, 0x7b4fa3, 0xe0e0dc, 0xd9552b, 0x1f9aa8];
const HATS = [0xc8202b, 0xf2f2ee, 0x2c6fb5, 0xe8a317, 0x2f8f5b];
const TROUSERS = [0x2b3445, 0x3a3f46, 0x4a3d33];
const SKIN = [0xd9a47c, 0xc58c63, 0xe8bd9a];

const material = new THREE.MeshStandardMaterial({vertexColors: true, roughness: 0.9});
const snowMaterial = new THREE.MeshStandardMaterial({color: '#f4f7fb', roughness: 0.92});
const lanternMaterial = new THREE.MeshBasicMaterial({color: 0xffc46b, toneMapped: false});

function rand(seed) {
  let s = Math.floor(Math.abs(seed) * 1000 + 7) % 2147483646 + 1;
  return () => (s = s * 48271 % 2147483647) / 2147483647;
}

// One person facing +x, `scale` 1 for an adult (1.75 m) and about 0.68 for a child.
export function person({coat = COATS[0], hat = HATS[0], trousers = TROUSERS[0], skin = SKIN[0], scarf = HATS[1], scale = 1, skates = false} = {}) {
  const p = new Parts();
  p.box(0, 0.42, -0.1, 0.2, 0.84, 0.18, trousers); p.box(0, 0.42, 0.1, 0.2, 0.84, 0.18, trousers);
  p.box(0, 0.06, -0.1, 0.34, 0.1, 0.17, skates ? 0xd9dce0 : 0x2a2420); p.box(0, 0.06, 0.1, 0.34, 0.1, 0.17, skates ? 0xd9dce0 : 0x2a2420);
  if (skates) { p.box(0, -0.02, -0.1, 0.4, 0.03, 0.03, 0x9aa1a8); p.box(0, -0.02, 0.1, 0.4, 0.03, 0.03, 0x9aa1a8); }
  p.box(0, 1.14, 0, 0.3, 0.62, 0.44, coat);
  p.box(0.03, 1.02, -0.29, 0.13, 0.5, 0.13, coat); p.box(0.03, 1.02, 0.29, 0.13, 0.5, 0.13, coat);
  p.box(0.06, 0.78, -0.29, 0.12, 0.12, 0.12, 0x3a2f2a); p.box(0.06, 0.78, 0.29, 0.12, 0.12, 0.12, 0x3a2f2a);
  p.box(0, 1.5, 0, 0.2, 0.1, 0.26, scarf);
  p.sphere(0, 1.62, 0, 0.13, skin);
  p.sphere(0, 1.7, 0, 0.145, hat);
  p.sphere(0, 1.86, 0, 0.05, 0xf4f4f0);
  const mesh = new THREE.Mesh(p.build(), material);
  mesh.castShadow = true;
  mesh.scale.setScalar(scale);
  return mesh;
}

function shovel() {
  const p = new Parts();
  p.box(0, 0.7, 0, 0.04, 1.4, 0.04, 0x8a6a3c);
  p.box(0.08, 0.05, 0, 0.3, 0.04, 0.36, 0xc8202b);
  p.box(0, 1.4, 0, 0.04, 0.04, 0.22, 0x8a6a3c);
  const mesh = new THREE.Mesh(p.build(), material);
  mesh.castShadow = true;
  return mesh;
}

export function createFolk({scene}) {
  const group = new THREE.Group();
  group.name = 'Winter folk';
  group.visible = false;
  scene.add(group);
  let actors = [], extras = [];
  const keep = object => { group.add(object); extras.push(object); return object; };
  const ball = (r, x, y, z) => { const m = new THREE.Mesh(new THREE.SphereGeometry(r, 12, 9), snowMaterial); m.position.set(x, y, z); m.castShadow = true; m.receiveShadow = true; return keep(m); };

  function dispose() {
    for (const child of [...group.children]) {
      group.remove(child);
      child.traverse(o => o.geometry?.dispose?.());
    }
    extras = []; actors = [];
  }

  // `rinks`: [{x, y, z, rx, rz}] from the decorations; `places`: [{kind: 'folk', activity, x, z}] settled on free ground.
  function build({rinks = [], places = [], elevation}) {
    dispose();
    for (const [index, rink] of rinks.entries()) {
      const r = rand(rink.x + rink.z + index), count = Math.max(4, Math.min(16, Math.round(rink.rx * rink.rz / 14)));
      for (let i = 0; i < count; i++) {
        const child = i % 3 !== 2;
        const figure = person({coat: COATS[Math.floor(r() * COATS.length)], hat: HATS[Math.floor(r() * HATS.length)], trousers: TROUSERS[i % 3],
          skin: SKIN[i % 3], scarf: HATS[(i + 2) % HATS.length], scale: child ? 0.66 : 0.97, skates: true});
        group.add(figure);
        actors.push({kind: 'skate', object: figure, rink, phase: r() * 6.28, speed: (0.16 + r() * 0.16) * (i % 2 ? 1 : -1), lane: 0.35 + r() * 0.5, wobble: r() * 6.28});
      }
    }
    for (const place of places) {
      const y = elevation(place.x, place.z), r = rand(place.x * 3 + place.z);
      if (place.activity === 'shovel') {
        const worker = person({coat: 0xe8661a, hat: 0xf2c200, trousers: 0x2b3445, scarf: 0x2a2a2a}), tool = shovel();
        worker.add(tool);
        tool.position.set(0.28, 0.05, 0.16);
        tool.scale.setScalar(1);
        group.add(worker);
        const yaw = place.yaw ?? r() * 6.28;
        // the cleared lane and the banks of pushed snow on both sides of it
        for (const side of [-1, 1]) for (let k = 0; k < 4; k++) {
          const bank = ball(0.35 + r() * 0.15, place.x + Math.cos(yaw) * (k - 1.5) * 1.1 - Math.sin(yaw) * side * 0.95, y + 0.2, place.z - Math.sin(yaw) * (k - 1.5) * 1.1 - Math.cos(yaw) * side * 0.95);
          bank.scale.set(1.5, 0.6, 1);
          bank.rotation.y = yaw;
        }
        actors.push({kind: 'shovel', object: worker, tool, x: place.x, z: place.z, y, yaw, phase: r() * 6.28});
      } else if (place.activity === 'snowman') {
        // a snowman of two balls, a head being lifted on, a child rolling a third ball and one fetching a carrot
        ball(0.55, place.x, y + 0.5, place.z); ball(0.4, place.x, y + 1.3, place.z);
        const head = ball(0.28, place.x, y + 1.9, place.z);
        const parent = person({coat: COATS[1], hat: HATS[2], scale: 1}), kid = person({coat: COATS[0], hat: HATS[0], scale: 0.66}), small = person({coat: COATS[3], hat: HATS[1], scale: 0.58});
        group.add(parent, kid, small);
        const rolled = ball(0.34, place.x + 2.2, y + 0.34, place.z + 1.2);
        actors.push({kind: 'snowman', parent, kid, small, head, rolled, x: place.x, z: place.z, y, phase: r() * 6.28});
      } else if (place.activity === 'carol') {
        const count = 5;
        for (let i = 0; i < count; i++) {
          const angle = i / count * Math.PI * 2 + 0.3, x = place.x + Math.cos(angle) * 1.5, z = place.z + Math.sin(angle) * 1.5;
          const singer = person({coat: COATS[(i * 3) % COATS.length], hat: HATS[i % HATS.length], scale: i === 3 ? 0.7 : 1, scarf: HATS[(i + 1) % HATS.length]});
          singer.position.set(x, elevation(x, z), z);
          singer.rotation.y = -angle - Math.PI / 2 + Math.PI;
          group.add(singer);
          const lantern = new THREE.Mesh(new THREE.SphereGeometry(0.08, 8, 6), lanternMaterial);
          lantern.position.set(0.34, 1.05, 0.0);
          singer.add(lantern);
          actors.push({kind: 'carol', object: singer, phase: r() * 6.28, base: singer.rotation.y, x, z});
        }
      }
    }
    return {skaters: actors.filter(a => a.kind === 'skate').length, activities: places.length};
  }

  const heading = (object, dx, dz) => { object.rotation.y = -Math.atan2(dz, dx); };

  // `near`: whether the camera is close enough for the people to be worth moving.
  function update(time, elevation) {
    const t = time / 1000;
    for (const a of actors) {
      if (a.kind === 'skate') {
        const {rink} = a, angle = a.phase + t * a.speed, px = Math.cos(angle) * rink.rx * a.lane, pz = Math.sin(angle) * rink.rz * a.lane;
        const tx = -Math.sin(angle) * rink.rx * a.lane * Math.sign(a.speed), tz = Math.cos(angle) * rink.rz * a.lane * Math.sign(a.speed);
        a.object.position.set(rink.x + px, rink.y, rink.z + pz);
        heading(a.object, tx, tz);
        a.object.rotation.x = -0.18 * Math.sign(a.speed) + Math.sin(t * 1.3 + a.wobble) * 0.05;
      } else if (a.kind === 'shovel') {
        const s = Math.sin(t * 0.45 + a.phase) * 2.2, push = Math.sin(t * 2.2 + a.phase);
        a.object.position.set(a.x + Math.cos(a.yaw) * s, a.y, a.z - Math.sin(a.yaw) * s);
        a.object.rotation.y = a.yaw ? -a.yaw + (Math.cos(t * 0.45 + a.phase) > 0 ? 0 : Math.PI) : (Math.cos(t * 0.45 + a.phase) > 0 ? 0 : Math.PI);
        a.object.rotation.z = 0.12 + 0.08 * push;
        a.tool.rotation.z = -0.9 + 0.25 * push;
      } else if (a.kind === 'snowman') {
        const roll = Math.sin(t * 0.4 + a.phase);
        a.kid.position.set(a.x + 2.2 - 0.7 + roll * 0.9, a.y, a.z + 1.2);
        a.kid.rotation.y = roll > 0 ? Math.PI : 0; a.kid.rotation.x = 0.35;
        a.rolled.position.set(a.x + 2.2 + roll * 0.9, a.y + 0.34, a.z + 1.2);
        a.rolled.rotation.z = -roll * 2;
        a.parent.position.set(a.x - 1.1, a.y, a.z + 0.2);
        a.parent.rotation.y = 0; a.parent.rotation.x = 0.08 * Math.sin(t * 1.4 + a.phase);
        a.small.position.set(a.x + 0.2, a.y, a.z - 1.3);
        a.small.rotation.y = Math.PI / 2; a.small.position.y = a.y + Math.max(0, Math.sin(t * 3 + a.phase)) * 0.06;
        a.head.position.y = a.y + 1.9 + Math.sin(t * 0.7 + a.phase) * 0.03;
      } else if (a.kind === 'carol') {
        a.object.position.y = elevation(a.x, a.z);
        a.object.rotation.z = Math.sin(t * 1.6 + a.phase) * 0.05;
        a.object.rotation.x = Math.sin(t * 1.1 + a.phase) * 0.03;
      }
    }
  }

  return {
    group, build, update,
    setVisible(on) { group.visible = on; },
    get count() { return actors.length; },
    get actors() { return actors; },
    dispose() { dispose(); scene.remove(group); },
  };
}
