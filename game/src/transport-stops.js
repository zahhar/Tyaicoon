import * as THREE from 'three';
import {creativePath, creativeTexture} from './outdoor-advertising.js';
import {t} from './i18n.js';

const posters = [
  ['#134746', '#ffbd55', 'NIGHT', 'GARDEN'],
  ['#53264b', '#ffbdab', 'RIVER', 'CINEMA'],
  ['#1a355a', '#b9eee1', 'CITY', 'SOUNDS'],
];

function artwork(kind) {
  const tile = document.createElement('canvas');
  tile.width = 256;
  tile.height = kind.startsWith('poster') ? 384 : 128;
  const g = tile.getContext('2d');
  if (kind === 'stopIcon') {
    g.fillStyle = '#164a94';
    g.fillRect(0, 0, 256, 128);
    g.fillStyle = '#fff';
    g.fillRect(12, 8, 232, 112);
    g.fillStyle = '#182637';
    g.fillRect(46, 34, 164, 60);
    for (let i = 0; i < 5; i++) {
      g.fillStyle = '#fff';
      g.fillRect(53 + i * 31, 40, 24, 25);
    }
    for (const x of [78, 177]) {
      g.fillStyle = '#182637';
      g.beginPath();
      g.arc(x, 92, 12, 0, Math.PI * 2);
      g.fill();
    }
  } else if (kind.startsWith('stopName:')) {
    g.fillStyle = '#194778';
    g.fillRect(0, 0, 256, 128);
    g.textAlign = 'center';
    g.fillStyle = '#fff';
    g.font = 'bold 34px sans-serif';
    g.fillText(kind.slice(9), 128, 77, 242);
  } else if (kind === 'stopDisplay') {
    g.fillStyle = '#131a1c';
    g.fillRect(0, 0, 256, 128);
    g.fillStyle = '#f6ba62';
    for (const y of [26, 56, 86]) {
      for (let x = 14; x < 207 - y / 4; x += 6) g.fillRect(x, y, 4, 5);
      g.fillRect(223, y, 15, 5);
    }
  } else {
    const [bg, accent, line1, line2] = posters[Number(kind.at(-1))];
    g.fillStyle = bg;
    g.fillRect(0, 0, 256, 384);
    g.fillStyle = accent;
    for (const [x, y, r] of [
      [85, 112, 60],
      [166, 87, 30],
      [196, 171, 13],
    ]) {
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
    }
    g.font = 'bold 48px sans-serif';
    g.fillText(line1, 21, 264, 214);
    g.fillText(line2, 21, 316, 214);
    g.fillRect(22, 349, 82, 4);
  }
  const map = new THREE.CanvasTexture(tile);
  map.colorSpace = THREE.SRGBColorSpace;
  return map;
}

export function stopMaterial(kind) {
  if (kind === 'stopGlow' || kind === 'litPlatform') {
    const pixels = new Uint8Array(64 * 64 * 4);
    for (let i = 0; i < 64 * 64; i++) {
      const r = Math.hypot((i % 64) - 31.5, Math.floor(i / 64) - 31.5) / 31.5;
      const fade = Math.max(0, 1 - r) ** 1.5;
      const rgb = kind === 'litPlatform' ? fade : 1;
      pixels.set([255 * rgb, 215 * rgb, 154 * rgb, Math.round(160 * fade)], i * 4);
    }
    const map = new THREE.DataTexture(pixels, 64, 64);
    map.magFilter = THREE.LinearFilter;
    map.needsUpdate = true;
    if (kind === 'litPlatform')
      return new THREE.MeshStandardMaterial({
        color: '#b0ada4',
        emissive: '#fff2d6',
        emissiveMap: map,
        emissiveIntensity: 0,
        roughness: 1,
      });
    return new THREE.MeshBasicMaterial({
      map,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
    });
  }
  if (kind === 'stopGlass' || kind === 'stopVault')
    return new THREE.MeshStandardMaterial({
      color: '#a5c5ce',
      transparent: true,
      opacity: 0.31,
      depthWrite: false,
      roughness: 0.32,
    });
  if (
    kind === 'stopIcon' ||
    kind.startsWith('stopName:') ||
    kind === 'stopDisplay' ||
    kind.startsWith('poster')
  ) {
    const separator = kind.indexOf(':');
    const path = kind.startsWith('poster') && separator >= 0 ? creativePath(kind.slice(separator + 1), 'portrait') : null;
    const map = path ? creativeTexture(path) : artwork(kind);
    return new THREE.MeshStandardMaterial({
      map,
      roughness: 0.74,
      emissiveMap: map,
      emissive: '#ffffff',
      emissiveIntensity: 0,
    });
  }
}

export function stopGeometry(kind) {
  if (kind !== 'stopVault' && kind !== 'stopRib') return null;
  const section = new THREE.Shape();
  section.moveTo(-0.5, -0.5);
  section.quadraticCurveTo(0, 1.5, 0.5, -0.5);
  section.lineTo(0.5, -0.63);
  section.quadraticCurveTo(0, 1.37, -0.5, -0.63);
  section.closePath();
  return new THREE.ExtrudeGeometry(section, {
    depth: 1,
    bevelEnabled: false,
    curveSegments: 12,
  }).translate(0, 0, -0.5);
}

// The right vector points away from the carriageway. Keep furniture clear of the modeled kerb.
export function curbFrame(xy, segments) {
  const [x, z] = xy;
  let best,
    nearest = 38;
  for (const {a, b, p} of segments) {
    if (p.kind !== 'road' || p.tunnel || p.indoor || p.bridge || p.layer > 0) continue;
    const dx = b[0] - a[0],
      dz = b[1] - a[1],
      length = Math.hypot(dx, dz);
    if (!length) continue;
    const t = THREE.MathUtils.clamp(((x - a[0]) * dx + (z - a[1]) * dz) / length ** 2, 0, 1);
    const vx = x - a[0] - t * dx,
      vz = z - a[1] - t * dz;
    const distance = Math.hypot(vx, vz);
    if (distance >= nearest) continue;
    nearest = distance;
    const side = -dz * vx + dx * vz >= 0 ? 1 : -1;
    const right = [(-dz / length) * side, (dx / length) * side];
    const clearance = Math.max(0, (p.width || p.width_m || 5) / 2 + 1.6 - distance);
    best = {
      x: x + right[0] * clearance,
      z: z + right[1] * clearance,
      theta: Math.atan2(right[1], right[0]),
    };
  }
  return best ?? {x, z, theta: 0};
}

export function drawStop(feature, context) {
  const p = feature.properties;
  const outlines = p.shelterOutlines?.length ? p.shelterOutlines : [null];
  const centers = outlines.map((outline) =>
    context.project(outline?.center ?? feature.geometry.coordinates),
  );
  const panels = outlines.map(() => []);
  for (const panel of p.adPanels ?? []) {
    const [x, z] = context.project(panel.xy);
    const distances = centers.map(([cx, cz]) => Math.hypot(x - cx, z - cz));
    panels[distances.indexOf(Math.min(...distances))].push(panel);
  }
  const frames = outlines.map((outline, i) =>
    drawStructure(feature, context, outline, panels[i], i === 0),
  );
  return frames[0];
}

function drawStructure(
  f,
  {project, frameAt, elevation, instance, face, mappedPad},
  outline,
  ads,
  primary,
) {
  const p = f.properties,
    eq = p.equipment;
  const anchor = project(outline?.center ?? ads[0]?.xy ?? f.geometry.coordinates);
  const frame = frameAt(anchor);
  if (outline) {
    // Mapped shelter dimensions and alignment take precedence over a curb offset.
    [frame.x, frame.z] = anchor;
    const ring = outline.ring.map(project);
    let longest = 0;
    for (let i = 1; i < ring.length; i++) {
      const dx = ring[i][0] - ring[i - 1][0],
        dz = ring[i][1] - ring[i - 1][1],
        len = Math.hypot(dx, dz);
      if (len <= longest) continue;
      longest = len;
      const theta = Math.atan2(dx, -dz);
      frame.outlineTheta = theta;
    }
    const rotation = frame.outlineTheta ?? frame.theta;
    frame.theta = rotation + (Math.cos(rotation - frame.theta) < 0 ? Math.PI : 0);
  }
  const sign = frameAt(project(f.geometry.coordinates));
  const near = Math.hypot(sign.x - frame.x, sign.z - frame.z) < 4;
  function ground(frame, lateral, along) {
    const {x, z, theta} = frame;
    const xx = x + lateral * Math.cos(theta) + along * Math.sin(theta);
    const zz = z + lateral * Math.sin(theta) - along * Math.cos(theta);
    return [xx, elevation(xx, zz) + 0.87, zz];
  }
  function part(frame, kind, lateral, along, h, width, height, length) {
    const [x, floor, z] = ground(frame, lateral, along);
    const level = elevation(frame.x, frame.z) + 0.87;
    const foot = h - height / 2 < 0.04 && height > 0.2;
    const top = level + h + height / 2;
    const lower = foot ? Math.min(floor - 0.08, top - 0.08) : level + h - height / 2;
    instance(kind, f, x, (top + lower) / 2, z, width, top - lower, length, -frame.theta);
  }
  // Sample the pad and pool along the slope so rigid boxes cannot cut through the kerb.
  function groundSurface(kind, width, length, offset) {
    const corners = (a, b) => [
      [-width / 2, a],
      [width / 2, a],
      [width / 2, b],
      [-width / 2, b],
    ];
    for (let segment = 0; segment < 4; segment++) {
      const a = length * (segment / 4 - 0.5),
        b = a + length / 4;
      const quad = corners(a, b);
      const pts = quad.map(([l, t]) => {
        const [x, y, z] = ground(frame, l, t);
        return [x, y + offset, z];
      });
      const order = [0, 1, 2, 0, 2, 3];
      face(
        kind,
        f,
        order.map((i) => pts[i]),
        kind === 'stopGlow' || kind === 'litPlatform'
          ? order.flatMap((i) => [quad[i][0] / width + 0.5, quad[i][1] / length + 0.5])
          : undefined,
      );
      if (kind !== 'stopGlow') {
        for (const [i, j] of [
          [1, 2],
          [3, 0],
          ...(segment === 0 ? [[0, 1]] : []),
          ...(segment === 3 ? [[2, 3]] : []),
        ]) {
          const down = (k) => [pts[k][0], pts[k][1] - 0.2, pts[k][2]];
          face('platform', f, [pts[i], down(i), down(j), pts[i], down(j), pts[j]]);
        }
      }
    }
  }
  const body = (...args) => part(frame, ...args);
  const marker = (...args) => part(sign, ...args);
  const hasRoof = eq.shelter === 'yes',
    narrow = p.shelterFamily === 'narrow';
  const depth = outline?.width ?? (narrow ? 1.0 : 1.65);
  const span = outline?.length ?? (p.shelterFamily === 'standard' ? 4.8 : 4.2);
  const along = near && hasRoof ? span / 2 + 0.75 : 0;
  const drawPad = eq.pad === 'yes' && !mappedPad;
  if (drawPad)
    groundSurface(eq.lighting === 'yes' ? 'litPlatform' : 'platform', depth + 1.15, span + 2.6, -0.015);
  if (primary) {
    marker('pole', -0.45, along, 1.36, 0.075, 2.72, 0.075);
    marker('stopIcon', -0.45, along, 2.87, 0.62, 0.52, 0.095);
    if (p.name) marker('stopName:' + p.name, -0.45, along, 2.49, 0.62, 0.21, 0.095);
    marker('stopPaper', -0.45, along, 1.55, 0.25, 0.39, 0.1);
  }
  if (hasRoof) {
    const opaque = ['concrete', 'opaque', 'mixed'].includes(p.shelterFamily);
    const back = p.shelterFamily === 'concrete' ? 'stopConcrete' : 'stopWall';
    const panels = Math.max(2, Math.round(span / 1.5));
    for (let i = 0; i <= panels; i++) {
      const along = span * (i / panels - 0.5);
      body('stopFrame', depth / 2, along, 1.22, 0.065, 2.44, 0.075);
      if (i < panels)
        body(
          opaque ? back : 'stopGlass',
          depth / 2,
          along + span / (panels * 2),
          1.26,
          opaque ? 0.11 : 0.04,
          2.18,
          span / panels - 0.07,
        );
    }
    body('stopFrame', -depth / 2, 0, 2.46, 0.06, 0.105, span + 0.18);
    body('stopFrame', depth / 2, 0, 2.46, 0.06, 0.105, span + 0.18);
    for (const side of [-1, 1]) {
      body('stopFrame', -depth / 2, (side * span) / 2, 1.22, 0.065, 2.44, 0.075);
      body('stopFrame', 0, (side * span) / 2, 2.46, depth, 0.1, 0.075);
    }
    if (p.roofProfile === 'arched') {
      body('stopVault', 0, 0, 2.62, depth + 0.15, 0.26, span + 0.18);
      for (let i = 0; i <= panels; i++)
        body('stopRib', 0, span * (i / panels - 0.5), 2.61, depth + 0.16, 0.26, 0.07);
    } else
      body(
        p.shelterFamily === 'glass' ? 'stopGlass' : 'shelterRoof',
        0,
        0,
        2.52,
        depth + 0.18,
        0.1,
        span + 0.2,
      );
    body(opaque ? back : 'stopGlass', 0.04, -span / 2, 1.24, depth - 0.15, 2.2, 0.055);
  }
  if (primary && eq.bench === 'yes') {
    body('stopSeat', 0.38, 0, 0.51, 0.42, 0.075, 2.1);
    body('stopSeat', 0.59, 0, 0.78, 0.075, 0.23, 2.1);
    for (const along of [-0.78, 0.78]) {
      body('stopFrame', 0.38, along, 0.24, 0.085, 0.48, 0.085);
      body('stopFrame', 0.58, along, 0.63, 0.065, 0.31, 0.06);
    }
  }
  if (primary && eq.bin === 'yes') body('stopBin', 0.38, -2.72, 0.4, 0.37, 0.8, 0.38);
  if (primary && eq.display === 'yes') {
    marker('stopFrame', -0.45, along + 0.75, 1.38, 0.09, 2.76, 0.09);
    marker('stopDisplay', -0.45, along + 0.75, 2.65, 1.0, 0.45, 0.11);
  }
  for (const ad of ads) {
    const panel = ad === ads[0] ? frame : frameAt(project(ad.xy));
    const hash = [...ad.code].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 0);
    const art = creativePath(ad.creativeId, 'portrait') ? ':' + ad.creativeId : hash % posters.length;
    part(panel, 'stopFrame', 0, span / 2, 1.24, 1.12, 2.25, 0.16);
    part(
      panel,
      (ad.lit ? 'posterLit' : 'poster') + art,
      0,
      span / 2,
      1.25,
      1.01,
      2.07,
      0.169,
    );
  }
  if (eq.lighting === 'yes' && !drawPad) groundSurface('stopGlow', depth + 3.1, span + 3.2, 0.025);
  const [signX, , signZ] = ground(sign, -0.45, along);
  return {...frame, signX, signZ, span};
}

export function platformPicker(entries, choose) {
  const panel = document.getElementById('stops-panel');
  if (!entries.length) return;
  const select = document.getElementById('platform-choice');
  const choices = entries.map(([id, name, code]) => [
    id,
    [name || t('Boarding platform'), code].filter(Boolean).join(' · '),
  ]);
  choices.sort((a, b) => a[1].localeCompare(b[1], 'lt') || a[0].localeCompare(b[0]));
  select.append(...choices.map(([id, text]) => new Option(text, id)));
  select.onchange = () => {
    if (select.value) choose(select.value);
  };
  panel.hidden = false;
}
