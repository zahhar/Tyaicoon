// The fictional Christmas decorations of a district: strings of lights across the streets from house to house with a
// star hanging from some, lit Christmas trees, a small market of wooden stalls, snowmen and an ice rink. Everything is
// drawn from a handful of shared geometries and a few instanced meshes, and rebuilt from the loaded tiles when they change.
// Lamps glow as additive points whose strength follows the night; the bulbs themselves are plain unlit beads.
import * as THREE from 'three';
import {festoon} from './spans.js';

const WARM = ['#ffd9a0', '#ffcf8a', '#fff0cf', '#ffe0b0'];
const PARTY = ['#ff5148', '#5fe06c', '#ffd23f', '#6db8ff', '#ff8fd0'];

function random(seed) {
  let state = (Math.imul(Math.floor(seed * 1000) | 0, 2654435761) ^ 0x9e3779b9) >>> 0 || 1;
  return () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
}
const seedOf = (x, z) => Math.abs(Math.sin(x * 12.9898 + z * 78.233) * 43758.5453) % 1000;

function star(points = 5, outer = 1, inner = 0.45) {
  const shape = new THREE.Shape();
  for (let i = 0; i < points * 2; i++) {
    const angle = Math.PI / 2 + i * Math.PI / points, radius = i % 2 ? inner : outer;
    const x = Math.cos(angle) * radius, y = Math.sin(angle) * radius;
    if (i) shape.lineTo(x, y); else shape.moveTo(x, y);
  }
  return new THREE.ShapeGeometry(shape);
}

// A triangular prism: base width `w` along x, apex `h` above, running `d` along z. Flat shaded.
function prism(w, h, d) {
  const a = [-w / 2, 0], b = [w / 2, 0], c = [0, h];
  const front = [[...a, d / 2], [...b, d / 2], [...c, d / 2]], back = [[...b, -d / 2], [...a, -d / 2], [...c, -d / 2]];
  const quad = (p, q, r, s) => [p, q, r, p, r, s];
  const v = [...front, ...back,
    ...quad([a[0], a[1], -d / 2], [a[0], a[1], d / 2], [c[0], c[1], d / 2], [c[0], c[1], -d / 2]),
    ...quad([b[0], b[1], d / 2], [b[0], b[1], -d / 2], [c[0], c[1], -d / 2], [c[0], c[1], d / 2]),
    ...quad([b[0], b[1], -d / 2], [b[0], b[1], d / 2], [a[0], a[1], d / 2], [a[0], a[1], -d / 2])];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(v.flat(), 3));
  geometry.computeVertexNormals();
  return geometry;
}

function merge(parts) {
  const positions = [], normals = [];
  for (const {geometry, matrix} of parts) {
    const g = geometry.index ? geometry.toNonIndexed() : geometry.clone();
    g.applyMatrix4(matrix);
    positions.push(...g.attributes.position.array);
    normals.push(...g.attributes.normal.array);
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  out.setAttribute('normal', new THREE.Float32BufferAttribute(normals, 3));
  return out;
}
const at = (x, y, z, sx = 1, sy = sx, sz = sx) => new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion(), new THREE.Vector3(sx, sy, sz));

const TIERS = [{y: 1.0, h: 3.0, r: 2.0}, {y: 2.7, h: 2.8, r: 1.6}, {y: 4.4, h: 2.7, r: 1.15}];
export const TREE_HEIGHT = 7;
// radius of the tree's outline at height y (metres on a 7 m tree)
const outline = y => Math.max(0.05, 2.0 * (1 - (y - 1.0) / 6.2));

const GLOW_VERTEX = /* glsl */`
  attribute float size;
  attribute vec3 color;
  uniform float uScale;
  uniform float uNight;
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec4 view = modelViewMatrix * vec4(position, 1.0);
    float depth = -view.z;
    gl_PointSize = clamp(size * uScale / max(depth, 1.0), 2.0, 56.0);
    vColor = color;
    vAlpha = (0.08 + 0.92 * uNight) * (1.0 - smoothstep(160.0, 380.0, depth));
    gl_Position = projectionMatrix * view;
  }`;
const GLOW_FRAGMENT = /* glsl */`
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    float r = clamp(length(gl_PointCoord - 0.5) * 2.0, 0.0, 1.0);
    float a = pow(1.0 - r, 2.4) * vAlpha;
    if (a < 0.004) discard;
    gl_FragColor = vec4(vColor * 1.5, a);
  }`;

// A sheet of ice: pale blue with the white scratches of skates, drawn once on a canvas.
function iceTexture() {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 512;
  const g = canvas.getContext('2d');
  const rand = random(3.7);
  const base = g.createRadialGradient(256, 256, 40, 256, 256, 360);
  base.addColorStop(0, '#a9cde0');
  base.addColorStop(1, '#8fb8cf');
  g.fillStyle = base;
  g.fillRect(0, 0, 512, 512);
  for (let i = 0; i < 90; i++) {
    g.strokeStyle = `rgba(255,255,255,${0.1 + 0.3 * rand()})`;
    g.lineWidth = 0.6 + rand() * 1.5;
    const start = rand() * Math.PI * 2;
    g.beginPath();
    g.arc(rand() * 512, rand() * 512, 50 + rand() * 280, start, start + 0.5 + rand() * 1.8);
    g.stroke();
  }
  for (let i = 0; i < 12; i++) {
    g.strokeStyle = 'rgba(70,110,140,0.22)';
    g.lineWidth = 0.8;
    g.beginPath();
    let x = rand() * 512, y = rand() * 512;
    g.moveTo(x, y);
    for (let k = 0; k < 6; k++) g.lineTo(x += (rand() - 0.5) * 90, y += (rand() - 0.5) * 90);
    g.stroke();
  }
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

export function createDecorations({scene}) {
  const group = new THREE.Group();
  group.name = 'Christmas decorations';
  group.visible = false;
  scene.add(group);

  const glowUniforms = {uScale: {value: 800}, uNight: {value: 0}};
  const glowMaterial = new THREE.ShaderMaterial({
    uniforms: glowUniforms, vertexShader: GLOW_VERTEX, fragmentShader: GLOW_FRAGMENT,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false,
  });
  const bulbMaterial = new THREE.MeshBasicMaterial({color: 0xffffff, toneMapped: false, fog: false});
  const cableMaterial = new THREE.LineBasicMaterial({color: 0x2a2622});
  const starMaterial = new THREE.MeshBasicMaterial({color: 0xffe7a3, toneMapped: false, side: THREE.DoubleSide, fog: false});
  const foliageMaterial = new THREE.MeshStandardMaterial({color: '#1f4d33', roughness: 0.95});
  const trunkMaterial = new THREE.MeshStandardMaterial({color: '#4a3425', roughness: 1});
  const baubleMaterial = new THREE.MeshStandardMaterial({color: 0xffffff, roughness: 0.25, metalness: 0.6});
  const woodMaterial = new THREE.MeshStandardMaterial({color: 0xffffff, roughness: 0.9});
  const roofMaterial = new THREE.MeshStandardMaterial({color: 0xffffff, roughness: 0.85, side: THREE.DoubleSide});
  const counterMaterial = new THREE.MeshBasicMaterial({color: 0xffbf70, toneMapped: false, side: THREE.DoubleSide, fog: false});
  const snowMaterial = new THREE.MeshStandardMaterial({color: '#f1f5fa', roughness: 0.9});
  const carrotMaterial = new THREE.MeshStandardMaterial({color: '#e8731c', roughness: 0.8});
  // polygonOffset: the sheet lies on a street surface, which the engine's own surfaces pull forward (street-space.js surfaceLayers)
  const iceMap = iceTexture();
  const iceMaterial = new THREE.MeshStandardMaterial({color: 0xffffff, map: iceMap, roughness: 0.16, metalness: 0.12, emissive: '#0d1a22',
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -14});
  iceMaterial.userData.snow = 0;  // swept clean: christmas/snow-cover.js leaves it alone
  const boardMaterial = new THREE.MeshStandardMaterial({color: 0xffffff, roughness: 0.7});

  const bulbGeometry = new THREE.IcosahedronGeometry(0.075, 0);
  const starGeometry = star();
  const foliageGeometry = merge(TIERS.map(t => ({geometry: new THREE.ConeGeometry(t.r, t.h, 12), matrix: at(0, t.y + t.h / 2, 0)})));
  const trunkGeometry = new THREE.CylinderGeometry(0.22, 0.3, 1.9, 8).translate(0, 0.95, 0);
  const baubleGeometry = new THREE.SphereGeometry(0.13, 8, 6);
  const stallBody = new THREE.BoxGeometry(3.0, 2.3, 2.2).translate(0, 1.15, 0);
  const stallRoof = prism(3.5, 1.05, 2.8).translate(0, 2.3, 0);
  const counterGeometry = new THREE.PlaneGeometry(2.5, 1.0);
  const snowmanGeometry = merge([
    {geometry: new THREE.SphereGeometry(0.55, 12, 9), matrix: at(0, 0.5, 0)},
    {geometry: new THREE.SphereGeometry(0.4, 12, 9), matrix: at(0, 1.3, 0)},
    {geometry: new THREE.SphereGeometry(0.28, 12, 9), matrix: at(0, 1.89, 0)},
  ]);
  const carrotGeometry = new THREE.ConeGeometry(0.05, 0.3, 6).rotateX(Math.PI / 2).translate(0, 1.9, 0.38);
  const boardGeometry = new THREE.BoxGeometry(1.3, 0.9, 0.12).translate(0, 0.45, 0);

  let built = [];
  const dispose = () => {
    for (const object of built) {
      group.remove(object);
      if (object.isInstancedMesh) object.dispose();
      else object.geometry?.dispose();
    }
    built = [];
  };
  const keep = object => { object.frustumCulled = false; group.add(object); built.push(object); return object; };

  function instances(geometry, material, items, {shadow = false, colors = true} = {}) {
    if (!items.length) return null;
    const mesh = new THREE.InstancedMesh(geometry, material, items.length);
    const dummy = new THREE.Object3D(), color = new THREE.Color();
    items.forEach((item, i) => {
      dummy.position.set(item.x, item.y, item.z);
      dummy.rotation.set(0, item.yaw ?? 0, 0);
      dummy.scale.set(item.sx ?? item.s ?? 1, item.sy ?? item.s ?? 1, item.sz ?? item.s ?? 1);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      if (colors) mesh.setColorAt(i, color.set(item.color ?? '#ffffff'));
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.castShadow = shadow;
    mesh.receiveShadow = true;
    return keep(mesh);
  }

  // `spans`: spans.js findSpans(); `places`: [{kind, x, z, ...}] already in scene metres; `elevation(x, z)` ground height;
  // `clearAt(x, z, radius)` whether a stall, tree or rink fits there.
  function build({spans = [], places = [], elevation, clearAt}) {
    dispose();
    const lights = [];       // {x, y, z, color, glow}
    const stars = [], segments = [];
    const bulb = (x, y, z, color, glow = 0.8) => lights.push({x, y, z, color, glow});

    for (const span of spans) {
      const rand = random(seedOf(span.mid.x, span.mid.z));
      const ya = elevation(span.a.x, span.a.z) + span.hang, yb = elevation(span.b.x, span.b.z) + span.hang;
      const sag = THREE.MathUtils.clamp(span.length * 0.055, 0.35, 1.1);
      const points = festoon(span.a, span.b, ya, yb, sag);
      const party = rand() < 0.3;
      for (let i = 1; i < points.length; i++) segments.push(...points[i - 1], ...points[i]);
      for (let i = 1; i < points.length - 1; i++) {
        const [x, y, z] = points[i];
        bulb(x, y - 0.07, z, party && i % 2 ? PARTY[Math.floor(rand() * PARTY.length)] : WARM[Math.floor(rand() * WARM.length)]);
      }
      if (span.star) {
        const middle = points[Math.floor(points.length / 2)];
        const drop = 1.1;
        segments.push(middle[0], middle[1], middle[2], middle[0], middle[1] - drop + 0.5, middle[2]);
        const y = middle[1] - drop;
        stars.push({x: middle[0], y, z: middle[2], yaw: Math.atan2(span.tangent[0], span.tangent[1]), s: 0.55});
        bulb(middle[0], y, middle[2], '#ffe9b0', 2.4);
      }
    }

    const trees = [], trunks = [], baubles = [], stalls = [], counters = [], snowmen = [], boards = [];
    const ice = [];
    for (const place of places) {
      const ground = elevation(place.x, place.z);
      if (place.kind === 'tree' || place.kind === 'market') {
        const height = place.height_m ?? (place.kind === 'market' ? 9 : TREE_HEIGHT);
        const s = height / TREE_HEIGHT, rand = random(seedOf(place.x, place.z));
        trees.push({x: place.x, y: ground + 0.5 * s, z: place.z, yaw: rand() * 6.28, s});
        trunks.push({x: place.x, y: ground, z: place.z, s});
        const turns = 9, count = Math.round(80 * s);
        for (let i = 0; i < count; i++) {
          const f = i / count, y = (1.4 + f * 5.4) * s;
          const radius = outline(y / s) * s * 1.02 + 0.05, angle = f * turns * Math.PI * 2;
          const x = place.x + Math.cos(angle) * radius, z = place.z + Math.sin(angle) * radius;
          bulb(x, ground + y + 0.5 * s, z, i % 5 === 0 ? PARTY[i % PARTY.length] : WARM[i % WARM.length], 0.7);
          if (i % 4 === 1) {
            const a2 = angle + 1.3, r2 = outline(y / s) * s * 1.0 + 0.1;
            baubles.push({x: place.x + Math.cos(a2) * r2, y: ground + y + 0.35 * s, z: place.z + Math.sin(a2) * r2, s,
              color: ['#c8202b', '#d9b13b', '#dfe6ea', '#2c6fb5'][i % 4]});
          }
        }
        stars.push({x: place.x, y: ground + (TREE_HEIGHT + 0.55) * s, z: place.z, yaw: rand() * 6.28, s: 0.7 * s});
        bulb(place.x, ground + (TREE_HEIGHT + 0.55) * s, place.z, '#fff0c0', 4.5 * s);
        // a snowman by the tree
        for (let attempt = 0; attempt < 6; attempt++) {
          const angle = rand() * 6.28, distance = 3.2 * s + attempt * 0.6;
          const x = place.x + Math.cos(angle) * distance, z = place.z + Math.sin(angle) * distance;
          if (clearAt && !clearAt(x, z, 0.9)) continue;
          snowmen.push({x, y: elevation(x, z), z, yaw: angle + Math.PI, s: 1});
          break;
        }
      }
      if (place.kind === 'market') {
        const count = place.count ?? 10, radius = place.radius_m ?? 14;
        const rand = random(seedOf(place.z, place.x));
        for (let i = 0; i < count; i++) {
          const angle = (i / count) * Math.PI * 2 + 0.2;
          let placed = false;
          for (let ring = 0; ring < 3 && !placed; ring++) {
            const r = radius * (0.85 + ring * 0.2) * (ring === 2 ? 0.7 : 1);
            const x = place.x + Math.cos(angle) * r, z = place.z + Math.sin(angle) * r;
            if (clearAt && !clearAt(x, z, 2.4)) continue;
            const y = elevation(x, z), yaw = Math.atan2(place.x - x, place.z - z);
            stalls.push({x, y, z, yaw, color: ['#8a6845', '#7b5a3a', '#94734c'][i % 3], roof: ['#b3342b', '#e9e4d8', '#2f6b45', '#b3342b'][Math.floor(rand() * 4)]});
            const front = 1.14, cx = x + Math.sin(yaw) * front, cz = z + Math.cos(yaw) * front;
            counters.push({x: cx, y: y + 1.5, z: cz, yaw});
            for (let k = -3; k <= 3; k++) {
              const lateral = k * 0.5, ex = x + Math.sin(yaw) * 1.5 + Math.cos(yaw) * lateral, ez = z + Math.cos(yaw) * 1.5 - Math.sin(yaw) * lateral;
              bulb(ex, y + 2.28, ez, k % 2 ? '#ffd9a0' : PARTY[Math.abs(k) % PARTY.length], 0.5);
            }
            bulb(cx, y + 1.7, cz, '#ffc070', 3.2);
            placed = true;
          }
        }
      }
      if (place.kind === 'tower_lights') {
        // A tower wrapped in lights: a rectangle of bulbs every few metres up the walls, a string down each corner, a crown and a star on the roof.
        const hw = (place.width_m ?? 10) / 2 + 0.35, hd = (place.depth_m ?? 10) / 2 + 0.35, top = place.height_m ?? 25, roof = place.roof_m ?? top + 8;
        const cos = Math.cos(place.yaw ?? 0), sin = Math.sin(place.yaw ?? 0);
        const corner = (i, y) => {
          const sx = (i === 0 || i === 3) ? -1 : 1, sz = i < 2 ? -1 : 1, lx = sx * hw, lz = sz * hd;
          return [place.x + lx * cos - lz * sin, y, place.z + lx * sin + lz * cos];
        };
        const string = (a, b, color, step = 0.85, sag = 0) => {
          const length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), n = Math.max(1, Math.round(length / step));
          let previous = a;
          for (let k = 1; k <= n; k++) {
            const f = k / n, point = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f - sag * Math.sin(Math.PI * f), a[2] + (b[2] - a[2]) * f];
            segments.push(...previous, ...point);
            if (k < n) bulb(point[0], point[1], point[2], color(k), 0.8);
            previous = point;
          }
        };
        const warm = k => WARM[k % WARM.length];
        for (let h = 4.5; h <= top - 1; h += 5.5) for (let i = 0; i < 4; i++) {
          const a = corner(i, ground + h), b = corner((i + 1) % 4, ground + h);
          string(a, b, k => (k % 6 === 0 ? PARTY[(k + i) % PARTY.length] : warm(k)), 0.85, 0.35);
        }
        for (let i = 0; i < 4; i++) string(corner(i, ground + 2.6), corner(i, ground + top), k => (k % 5 === 0 ? PARTY[(k + i) % PARTY.length] : warm(k)), 0.9);
        for (let i = 0; i < 4; i++) string(corner(i, ground + top), [place.x, ground + roof, place.z], warm, 0.9, 0);   // from the parapet up to the finial
        stars.push({x: place.x, y: ground + roof + 1.3, z: place.z, yaw: place.yaw ?? 0, s: 1.4});
        bulb(place.x, ground + roof + 1.3, place.z, '#fff0c0', 7);
        bulb(place.x, ground + roof + 1.3, place.z, '#ffd27a', 3.5);
      }
      if (place.kind === 'rink') {
        const rx = place.radius_m ?? 14, rz = (place.depth_m ?? rx * 0.6);
        let low = Infinity, high = -Infinity;
        for (let i = 0; i < 12; i++) {
          const e = elevation(place.x + Math.cos(i / 12 * 6.283) * rx, place.z + Math.sin(i / 12 * 6.283) * rz);
          low = Math.min(low, e); high = Math.max(high, e);
        }
        if (high - low < 1.6 && (!clearAt || place.exact || clearAt(place.x, place.z, Math.min(rx, rz)))) {
          ice.push({x: place.x, y: Math.max(ground, high) + 0.1, z: place.z, rx, rz});
          const posts = Math.round(Math.PI * 2 * Math.max(rx, rz) / 1.4);
          for (let i = 0; i < posts; i++) {
            const angle = i / posts * Math.PI * 2, x = place.x + Math.cos(angle) * rx, z = place.z + Math.sin(angle) * rz;
            const yaw = Math.atan2(-Math.cos(angle) * rz, -Math.sin(angle) * rx);
            boards.push({x, y: Math.max(ground, high), z, yaw, color: i % 2 ? '#f2f2f2' : '#c43030'});
            if (i % 3 === 0) bulb(x, Math.max(ground, high) + 1.15, z, i % 2 ? '#ffe3b0' : '#9fd0ff', 0.7);
          }
        }
      }
    }

    // meshes
    if (segments.length) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(segments, 3));
      keep(new THREE.LineSegments(geometry, cableMaterial));
    }
    instances(bulbGeometry, bulbMaterial, lights.filter(l => l.glow < 2).map(l => ({x: l.x, y: l.y, z: l.z, color: l.color})));
    instances(starGeometry, starMaterial, stars.map(s => ({...s, sx: s.s, sy: s.s, sz: s.s})), {colors: false});
    instances(foliageGeometry, foliageMaterial, trees, {shadow: true, colors: false});
    instances(trunkGeometry, trunkMaterial, trunks, {shadow: true, colors: false});
    instances(baubleGeometry, baubleMaterial, baubles);
    instances(stallBody, woodMaterial, stalls.map(s => ({...s})), {shadow: true});
    instances(stallRoof, roofMaterial, stalls.map(s => ({...s, color: s.roof})), {shadow: true});
    instances(counterGeometry, counterMaterial, counters, {colors: false});
    instances(snowmanGeometry, snowMaterial, snowmen, {shadow: true, colors: false});
    instances(carrotGeometry, carrotMaterial, snowmen, {colors: false});
    instances(boardGeometry, boardMaterial, boards);
    for (const sheet of ice) {
      const geometry = new THREE.CircleGeometry(1, 48).rotateX(-Math.PI / 2).scale(sheet.rx, 1, sheet.rz);
      const mesh = new THREE.Mesh(geometry, iceMaterial);
      mesh.position.set(sheet.x, sheet.y, sheet.z);
      mesh.receiveShadow = true;
      keep(mesh);
    }
    if (lights.length) {
      const positions = new Float32Array(lights.length * 3), colors = new Float32Array(lights.length * 3), sizes = new Float32Array(lights.length);
      const color = new THREE.Color();
      lights.forEach((l, i) => {
        positions.set([l.x, l.y, l.z], i * 3);
        color.set(l.color);
        colors.set([color.r, color.g, color.b], i * 3);
        sizes[i] = l.glow;
      });
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
      geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      geometry.setAttribute('size', new THREE.BufferAttribute(sizes, 1));
      const points = keep(new THREE.Points(geometry, glowMaterial));
      points.renderOrder = 19;
    }
    return {spans: spans.length, lights: lights.length, trees: trees.length, stalls: stalls.length, snowmen: snowmen.length, rinks: ice.length, stars: stars.length,
      sheets: ice.map(sheet => ({x: sheet.x, y: sheet.y, z: sheet.z, rx: sheet.rx, rz: sheet.rz}))};
  }

  return {
    group, build,
    setVisible(on) { group.visible = on; },
    setNight(night) {
      glowUniforms.uNight.value = night;
      bulbMaterial.color.setScalar(0.6 + 0.4 * night);
    },
    setScale(pixelsPerMetreAtOne) { glowUniforms.uScale.value = pixelsPerMetreAtOne; },
    dispose() {
      dispose();
      scene.remove(group);
      for (const item of [glowMaterial, bulbMaterial, cableMaterial, starMaterial, foliageMaterial, trunkMaterial, baubleMaterial, woodMaterial,
        roofMaterial, counterMaterial, snowMaterial, carrotMaterial, iceMaterial, boardMaterial, ...(iceMap ? [iceMap] : []), bulbGeometry, starGeometry, foliageGeometry,
        trunkGeometry, baubleGeometry, stallBody, stallRoof, counterGeometry, snowmanGeometry, carrotGeometry, boardGeometry]) item.dispose();
    },
  };
}
