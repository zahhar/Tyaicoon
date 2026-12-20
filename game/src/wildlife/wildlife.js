// Herds of animals in a mapped enclosure (the `wildlife` section of the scene, harness/wildlife.py): fallow deer that graze, walk and
// bound across the Hirschgraben below the Munot. They are decoration. The animals avoid the buildings of the loaded tiles; the
// herd is made when the first buildings near the enclosure have loaded, and it is drawn and moved only while the camera is within
// `NEAR_M` of it, so a distant view costs nothing.
import * as THREE from 'three';
import {indexBuildings} from '../christmas/spans.js';
import {createDeer} from './deer-model.js';
import {createHerd, pointInRing} from './herd.js';

const NEAR_M = 420;
const FRAME_MS = 33;

function edgeDistance(index, x, z, r) {
  let best = Infinity;
  for (const e of index.edgesNear(x, z, r)) {
    const dx = e.bx - e.ax, dz = e.bz - e.az, l2 = dx * dx + dz * dz;
    const f = l2 ? Math.max(0, Math.min(1, ((x - e.ax) * dx + (z - e.az) * dz) / l2)) : 0;
    best = Math.min(best, Math.hypot(x - (e.ax + dx * f), z - (e.az + dz * f)));
  }
  return best;
}

export function createWildlife({scene, camera, model, streaming, data, render}) {
  const config = data.wildlife;
  if (!config?.herds?.length) return null;
  const group = new THREE.Group();
  group.name = 'Wildlife';
  scene.add(group);
  const herds = config.herds.map((spec, number) => ({spec, number, ring: spec.enclosure.map(p => model.project(p)), herd: null, deer: [], index: null, blocks: [], seen: 0}));
  let last = performance.now(), lastFrame = 0, timer = null;

  function refresh() {
    timer = null;
    const buildings = [];
    for (const feature of model.features('buildings')) {
      const g = feature.geometry;
      const polygons = g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : [];
      for (const polygon of polygons) if (polygon[0]?.length > 2) buildings.push({ring: polygon[0].map(p => model.project(p)), height: 8});
    }
    for (const h of herds) {
      const near = buildings.filter(b => b.ring.some(([x, z]) => h.ring.some(([rx, rz]) => Math.abs(rx - x) < 60 && Math.abs(rz - z) < 60)));
      if (!near.length || near.length < h.seen) continue;
      h.seen = near.length;
      h.index = indexBuildings(near);
      h.blocks = near.map(b => ({ring: b.ring, box: [Math.min(...b.ring.map(p => p[0])), Math.max(...b.ring.map(p => p[0])), Math.min(...b.ring.map(p => p[1])), Math.max(...b.ring.map(p => p[1]))]}));
      if (!h.herd) make(h);
    }
  }
  function make(h) {
    const inBuilding = (x, z) => h.blocks.some(b => x >= b.box[0] && x <= b.box[1] && z >= b.box[2] && z <= b.box[3] && pointInRing(b.ring, x, z));
    const valid = (x, z) => !inBuilding(x, z) && edgeDistance(h.index, x, z, 4) > 2.2;
    h.herd = createHerd({ring: h.ring, count: h.spec.count, stags: h.spec.stags ?? 0, seed: 1234 + h.number, valid, elevation: model.elevation});
    for (const animal of h.herd.animals) {
      const deer = createDeer({stag: animal.stag, scale: animal.scale * 1.15});
      deer.group.userData.animal = animal;
      group.add(deer.group);
      h.deer.push(deer);
      deer.pose(animal);
    }
    render();
  }
  const schedule = () => { if (timer === null) timer = setTimeout(refresh, 400); };
  streaming.onChange(event => { if (event.type === 'added') schedule(); });
  schedule();

  const centre = new THREE.Vector3();
  function tick(now) {
    const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    let visible = false;
    for (const h of herds) {
      if (!h.herd) continue;
      const xs = h.herd.box;
      centre.set((xs[0] + xs[1]) / 2, 0, (xs[2] + xs[3]) / 2);
      const near = camera.position.distanceTo(centre) < NEAR_M + (xs[1] - xs[0]);
      for (const deer of h.deer) deer.group.visible = near;
      visible ||= near;
    }
    group.visible = visible;
    if (!visible || now - lastFrame < FRAME_MS) return false;
    const step = Math.min(0.25, (now - lastFrame) / 1000);
    lastFrame = now;
    for (const h of herds) {
      if (!h.herd) continue;
      h.herd.update(step);
      h.deer.forEach((deer, i) => deer.pose(h.herd.animals[i]));
    }
    return true;
  }
  return {tick, group, herds: () => herds.map(h => h.herd), stats: () => herds.map(h => ({id: h.spec.id, animals: h.herd?.animals.length ?? 0}))};
}
