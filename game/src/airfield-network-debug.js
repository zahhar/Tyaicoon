// SPDX-License-Identifier: GPL-3.0-or-later
// Debug view of the airfield network (?airfieldNetwork=1): nodes, edges by kind, stands with refs, holds and exits; a click on two
// points draws the route between the nearest nodes. A human and the planner of the flights check the network with it.
// Loaded on demand by main.js behind the flag, so an ordinary visit downloads none of it (nor airfield-network.js).
//
//   ?airfieldNetwork=1                       the whole graph
//   &anRoutes=exit:ID>stand:ID;stand:ID>hold:ID   routes drawn at once (specs: stand:, hold:, exit: by id, node: by index)
//   &anAirfield=ID                           the airfield to show when a scene has several (default the first)
// window.__airfieldNetwork: {network, world(x, z), route(from, to), refresh(), clear(), focus(), dispose()} for scripts and captures. The
// network is built in game world metres (createAirfieldNetwork with the game's own projection), so what the view draws is what a
// consumer of the network gets; `dispose()` removes the view (timers, listeners, panel, meshes).

import * as THREE from 'three';
import {createAirfieldNetwork} from './airfield-network.js';

const COLOURS = {taxiway: 0xff2a55, taxilane: 0x1fa2ff, lead_in: 0xff3df0, runway: 0x22e07a};
const ROUTE_COLOURS = [0x00f0ff, 0xff9a00, 0xffffff, 0xb36bff];
const RIBBON_M = 1.6, ROUTE_M = 1.5, LIFT_M = 1.2;

function label(text, scale, colour = '#ffffff') {
  const canvas = document.createElement('canvas');
  canvas.width = 128; canvas.height = 48;
  const g = canvas.getContext('2d');
  g.font = 'bold 30px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  g.lineWidth = 6; g.strokeStyle = '#000000'; g.strokeText(text, 64, 24);
  g.fillStyle = colour; g.fillText(text, 64, 24);
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({map: new THREE.CanvasTexture(canvas), depthTest: false, transparent: true}));
  sprite.scale.set(scale, scale * 48 / 128, 1);
  sprite.renderOrder = 1002;
  return sprite;
}

// A ribbon of constant width along a polyline of world points [[x, y, z], ...], as one triangle strip written into arrays.
function ribbon(points, width, positions) {
  const half = width / 2;
  for (let i = 0; i < points.length - 1; i++) {
    const [x0, y0, z0] = points[i], [x1, y1, z1] = points[i + 1];
    const dx = x1 - x0, dz = z1 - z0, length = Math.hypot(dx, dz);
    if (length < 1e-6) continue;
    const nx = -dz / length * half, nz = dx / length * half;
    positions.push(x0 - nx, y0, z0 - nz, x0 + nx, y0, z0 + nz, x1 - nx, y1, z1 - nz,
      x0 + nx, y0, z0 + nz, x1 + nx, y1, z1 + nz, x1 - nx, y1, z1 - nz);
  }
}

function ribbonMesh(positions, colour, order) {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({color: colour, side: THREE.DoubleSide, depthTest: false, transparent: true, opacity: 0.95, toneMapped: false, fog: false}));
  mesh.renderOrder = order;
  mesh.frustumCulled = false;
  return mesh;
}

export function installAirfieldNetworkDebug({block, model, scene, camera, canvas, render, params, controls}) {
  // The network in game world metres: the block's coordinates are converted once, by the projection the rest of the game uses.
  const network = createAirfieldNetwork(block, {airfield: params.get('anAirfield') || undefined, project: point => model.project(point)});
  const data = network.data;
  const world = (x, z) => [x, z];
  const ground = (x, z) => (model.elevation(x, z) ?? 0) + LIFT_M;
  const root = new THREE.Group();
  root.name = 'airfield-network-debug';
  scene.add(root);
  const hud = document.createElement('div');
  hud.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:20;padding:6px 9px;font:12px/1.35 ui-monospace,monospace;color:#fff;background:#000a;border-radius:4px;max-width:46ch;pointer-events:none;white-space:pre-line';
  document.body.appendChild(hud);

  const lift = point => [point[0], ground(point[0], point[1]), point[1]];
  const edgePoints = edge => {
    const flat = [data.nodes[edge[0]][0], data.nodes[edge[0]][1], ...edge[6], data.nodes[edge[1]][0], data.nodes[edge[1]][1]];
    const out = [];
    for (let i = 0; i < flat.length; i += 2) out.push(lift([flat[i], flat[i + 1]]));
    return out;
  };

  let graph = null, routeGroup = null, picks = [], routes = [], disposed = false;
  const nodeWorld = [];

  function rebuild() {
    if (disposed) return;
    if (graph) { root.remove(graph); graph.traverse(o => { o.geometry?.dispose(); o.material?.map?.dispose(); o.material?.dispose(); }); }
    graph = new THREE.Group();
    nodeWorld.length = 0;
    for (const n of data.nodes) nodeWorld.push(lift(n));
    for (const kind of Object.keys(COLOURS)) {
      const positions = [];
      for (const edge of data.edges) if (edge[2] === kind) ribbon(edgePoints(edge), RIBBON_M, positions);
      if (positions.length) graph.add(ribbonMesh(positions, COLOURS[kind], 1000));
    }
    const dots = new THREE.Points(new THREE.BufferGeometry().setAttribute('position', new THREE.Float32BufferAttribute(nodeWorld.flat(), 3)),
      new THREE.PointsMaterial({color: 0xffffff, size: 5, sizeAttenuation: false, depthTest: false, toneMapped: false}));
    dots.renderOrder = 1001; dots.frustumCulled = false;
    graph.add(dots);
    for (const s of data.stands) {
      const [x, y, z] = lift(s.stop);
      const mark = label(`${s.ref}${s.bridge ? '*' : ''}${s.connected ? '' : '!'}`, 44, s.connected ? '#ffd24a' : '#ff6060');
      mark.position.set(x, y + 8, z);
      graph.add(mark);
      // the nose direction: a short bar from the stop point along the heading
      const a = s.heading_deg * Math.PI / 180, bar = [];
      const [bx, bz] = [Math.sin(a) * 9, -Math.cos(a) * 9];
      ribbon([[x, y, z], [x + bx, y, z + bz]], 1.1, bar);
      graph.add(ribbonMesh(bar, 0xffd24a, 1001));
    }
    for (const h of data.holds) {
      const [x, y, z] = nodeWorld[h.node];
      const mark = label(`H ${h.ref ?? ''}${h.status === 'Synthetic' ? '~' : ''}`, 44, '#ff9a3c');
      mark.position.set(x, y + 8, z);
      graph.add(mark);
    }
    for (const e of data.exits) {
      if (!e.usable) continue;
      const [x, y, z] = nodeWorld[e.node];
      const mark = label(`${e.kind === 'rapid' ? 'R' : 'X'}${e.end} ${Math.round(e.distance_m)}`, 52, e.kind === 'rapid' ? '#7dffb0' : '#b6ffcf');
      mark.position.set(x, y + 18, z);
      graph.add(mark);
    }
    root.add(graph);
    drawRoutes();
    render();
  }

  function drawRoutes() {
    if (routeGroup) { root.remove(routeGroup); routeGroup.traverse(o => { o.geometry?.dispose(); o.material?.dispose(); }); }
    routeGroup = new THREE.Group();
    routes.forEach((r, i) => {
      const points = [];
      for (let k = 0; k < r.points.length; k += 2) points.push(lift([r.points[k], r.points[k + 1]]));
      const positions = [];
      ribbon(points, ROUTE_M, positions);
      routeGroup.add(ribbonMesh(positions, ROUTE_COLOURS[i % ROUTE_COLOURS.length], 1003));
    });
    root.add(routeGroup);
  }

  function spec(text) {
    const [kind, value] = text.split(':');
    if (kind === 'node') return {node: Number(value)};
    return {[kind]: value};
  }

  function route(from, to) {
    const r = network.route(from, to);
    if (!r) { hud.textContent = `no route: ${network.reason}`; return null; }
    routes.push(r);
    if (routes.length > ROUTE_COLOURS.length) routes.shift();
    drawRoutes();
    hud.textContent = `route ${r.length.toFixed(1)} m${r.backtrack ? ', BACKTRACK on the runway' : ''}, ${r.edges.length} edges`;
    render();
    return r;
  }

  for (const pair of (params.get('anRoutes') ?? '').split(';').filter(Boolean)) {
    const [a, b] = pair.split('>');
    if (a && b) route(spec(a), spec(b));
  }

  // Click two places: the nearest nodes (within 60 m on the ground, any node otherwise) are the ends of a route.
  const ray = new THREE.Raycaster(), ndc = new THREE.Vector2(), plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
  const hit = new THREE.Vector3();
  let down = null;
  const onDown = event => { down = [event.clientX, event.clientY]; };
  const onUp = event => {
    if (!down || Math.hypot(event.clientX - down[0], event.clientY - down[1]) > 4) return;
    const box = canvas.getBoundingClientRect();
    ndc.set((event.clientX - box.left) / box.width * 2 - 1, -((event.clientY - box.top) / box.height) * 2 + 1);
    ray.setFromCamera(ndc, camera);
    plane.constant = -(nodeWorld[0]?.[1] ?? 0);
    if (!ray.ray.intersectPlane(plane, hit)) return;
    let best = -1, bestD = Infinity;
    nodeWorld.forEach((p, i) => { const d = Math.hypot(p[0] - hit.x, p[2] - hit.z); if (d < bestD) { bestD = d; best = i; } });
    if (best < 0) return;
    picks.push(best);
    if (picks.length === 2) { route({node: picks[0]}, {node: picks[1]}); picks = []; }
    else { routes = []; drawRoutes(); hud.textContent = `from node ${best}: click the second place`; render(); }
  };
  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointerup', onUp);

  const stats = data.stands.filter(s => s.connected).length;
  hud.textContent = `airfield ${data.id}: ${data.nodes.length} nodes, ${data.edges.length} edges, ${stats}/${data.stands.length} stands connected, ${data.holds.length} holds, ${data.exits.length} exits\n`
    + 'red taxiway, blue taxilane, magenta lead-in, green runway; click two places for a route';
  rebuild();
  // The terrain under the airfield may load after this: sample the ground again a few times.
  const timers = [1500, 4000, 9000].map(wait => setTimeout(rebuild, wait));
  const view = {network, world, route: (a, b) => route(typeof a === 'string' ? spec(a) : a, typeof b === 'string' ? spec(b) : b),
    refresh: rebuild, clear: () => { routes = []; drawRoutes(); render(); }, focus: () => {
      const p = nodeWorld[Math.floor(nodeWorld.length / 2)];
      return p ? {x: p[0], z: p[2]} : null;
    },
    // Takes the view away: the rebuild timers, the pointer listeners, the panel and every mesh, texture and material.
    dispose: () => {
      if (disposed) return;
      disposed = true;
      timers.forEach(clearTimeout);
      canvas.removeEventListener('pointerdown', onDown);
      canvas.removeEventListener('pointerup', onUp);
      scene.remove(root);
      root.traverse(o => { o.geometry?.dispose(); o.material?.map?.dispose(); o.material?.dispose(); });
      root.clear();
      graph = routeGroup = null;
      hud.remove();
      if (globalThis.__airfieldNetwork === view) delete globalThis.__airfieldNetwork;
      render();
    }};
  globalThis.__airfieldNetwork = view;
  return view;
}
