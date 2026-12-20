// Letters in the windows of a building: after dark the windows of one wall light up in the shape of a word ("SH" on a corner block). The wall's
// own windows are covered by panels in the same place, so the other windows stay dark and the letters read at a glance; by day all the panels look
// like ordinary windows. The word, the building and the wall come from the city profile (`window_art`, harness/window_art.py).
import * as THREE from 'three';
import {darkness} from './building-light.js';
import {buildingAt} from './events/agenda.js';

// 3 columns by 5 rows, rows from the top.
export const FONT = {
  A: ['.X.', 'X.X', 'XXX', 'X.X', 'X.X'], B: ['XX.', 'X.X', 'XX.', 'X.X', 'XX.'], C: ['.XX', 'X..', 'X..', 'X..', '.XX'], D: ['XX.', 'X.X', 'X.X', 'X.X', 'XX.'],
  E: ['XXX', 'X..', 'XX.', 'X..', 'XXX'], F: ['XXX', 'X..', 'XX.', 'X..', 'X..'], G: ['.XX', 'X..', 'X.X', 'X.X', '.XX'], H: ['X.X', 'X.X', 'XXX', 'X.X', 'X.X'],
  I: ['XXX', '.X.', '.X.', '.X.', 'XXX'], J: ['..X', '..X', '..X', 'X.X', '.X.'], K: ['X.X', 'X.X', 'XX.', 'X.X', 'X.X'], L: ['X..', 'X..', 'X..', 'X..', 'XXX'],
  M: ['X.X', 'XXX', 'XXX', 'X.X', 'X.X'], N: ['XX.', 'X.X', 'X.X', 'X.X', 'X.X'], O: ['.X.', 'X.X', 'X.X', 'X.X', '.X.'], P: ['XX.', 'X.X', 'XX.', 'X..', 'X..'],
  Q: ['.X.', 'X.X', 'X.X', 'XXX', '..X'], R: ['XX.', 'X.X', 'XX.', 'X.X', 'X.X'], S: ['XXX', 'X..', 'XXX', '..X', 'XXX'], T: ['XXX', '.X.', '.X.', '.X.', '.X.'],
  U: ['X.X', 'X.X', 'X.X', 'X.X', 'XXX'], V: ['X.X', 'X.X', 'X.X', 'X.X', '.X.'], W: ['X.X', 'X.X', 'XXX', 'XXX', 'X.X'], X: ['X.X', 'X.X', '.X.', 'X.X', 'X.X'],
  Y: ['X.X', 'X.X', '.X.', '.X.', '.X.'], Z: ['XXX', '..X', '.X.', 'X..', 'XXX'],
};

// The lit cells of a word as [column, row] pairs on a grid of `letters * 4 - 1` columns by 5 rows (one empty column between letters).
export function wordCells(word) {
  const cells = [];
  [...word.toUpperCase()].forEach((letter, k) => {
    (FONT[letter] ?? FONT.I).forEach((row, y) => [...row].forEach((c, x) => { if (c === 'X') cells.push([k * 4 + x, y]); }));
  });
  return cells;
}
export const wordWidth = word => [...word].length * 4 - 1;

// The wall nearest to a point: the ring edge (lon/lat ring in metres [x, z]) closest to it that is at least `min` metres long.
export function nearestWall(ring, x, z, min = 14) {
  let best = null;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i], b = ring[(i + 1) % ring.length], dx = b[0] - a[0], dz = b[1] - a[1], length = Math.hypot(dx, dz);
    if (length < min) continue;
    const f = Math.max(0, Math.min(1, ((x - a[0]) * dx + (z - a[1]) * dz) / (length * length)));
    const d = Math.hypot(x - (a[0] + dx * f), z - (a[1] + dz * f));
    if (!best || d < best.distance) best = {a, b, length, distance: d};
  }
  return best;
}

// Positions of the panels of one wall: for each bay and storey the centre (x, y above the ground, z), with `lit` for the letter cells.
// `outward` is the unit normal pointing away from the building; the word reads left to right for someone standing there.
export function wallPanels({a, b, length}, outward, {storeys, storeyHeight, word, bay = 3.2, sill = 0}) {
  const bays = Math.max(1, Math.round(length / bay)), width = length / bays;
  const dx = (b[0] - a[0]) / length, dz = (b[1] - a[1]) / length;
  const rightX = outward[1], rightZ = -outward[0];                       // the viewer's right: (nz, -nx)
  const forward = dx * rightX + dz * rightZ > 0;                          // does the ring run left to right for that viewer
  const columns = wordWidth(word), first = Math.floor((bays - columns) / 2);
  const lit = new Set(wordCells(word).map(([c, r]) => `${c},${r}`));
  const panels = [];
  for (let k = 0; k < bays; k++) {
    const along = (k + 0.5) * width, x = a[0] + dx * along, z = a[1] + dz * along;
    const column = (forward ? k : bays - 1 - k) - first;
    for (let s = 0; s < storeys; s++) {
      const row = storeys - 1 - s;                                         // storey 0 is the lowest; the word's first row is the top one
      const wordRow = row - Math.floor((storeys - 5) / 2);
      panels.push({x, z, y: sill + (s + 0.8) * storeyHeight, width, lit: column >= 0 && column < columns && wordRow >= 0 && wordRow < 5 && lit.has(`${column},${wordRow}`)});
    }
  }
  return panels;
}

const GLASS_DAY = new THREE.Color(0x5d7586), GLASS_NIGHT = new THREE.Color(0x1a2530);   // the glass of the ordinary windows: sky by day, dark by night

export function createWindowArt({scene, model, streaming, data, render}) {
  const specs = data.windowArt?.entries;
  if (!specs?.length) return null;
  const glass = new THREE.MeshStandardMaterial({color: GLASS_DAY.clone(), roughness: 0.3, metalness: 0.15, emissive: 0x000000});
  const lamp = new THREE.MeshStandardMaterial({color: GLASS_DAY.clone(), roughness: 0.3, metalness: 0.15, emissive: 0xffd08a, emissiveIntensity: 0});
  const group = new THREE.Group();
  group.name = 'Window art';
  scene.add(group);
  let done = new Set(), timer = null, stopped = false, shown = -1;

  function quad(positions, c, right, up, w, h, n) {
    const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => [c[0] + right[0] * sx * w / 2 + up[0] * sy * h / 2 + n[0] * 0.07, c[1] + sy * h / 2, c[2] + right[2] * sx * w / 2 + n[2] * 0.07]);
    const [p0, p1, p2, p3] = corners;
    positions.push(...p0, ...p1, ...p2, ...p0, ...p2, ...p3);
  }
  function build(spec, index) {
    const features = [...model.features('buildings')];
    const hit = buildingAt(features, spec.lon, spec.lat, 0.00016);
    if (!hit) return false;
    const g = hit.feature.geometry, outer = g?.type === 'Polygon' ? g.coordinates[0] : g?.type === 'MultiPolygon' ? g.coordinates[0]?.[0] : null;
    if (!outer) return false;
    const ring = outer.slice(0, outer.length - (outer[0][0] === outer.at(-1)[0] && outer[0][1] === outer.at(-1)[1] ? 1 : 0)).map(p => model.project(p));
    const [px, pz] = model.project([spec.lon, spec.lat]);
    const wall = nearestWall(ring, px, pz, spec.min_wall_m ?? 14);
    if (!wall) return false;
    // which side is outside: step off the wall's middle and test against the ring
    const dx = (wall.b[0] - wall.a[0]) / wall.length, dz = (wall.b[1] - wall.a[1]) / wall.length, mx = (wall.a[0] + wall.b[0]) / 2, mz = (wall.a[1] + wall.b[1]) / 2;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, zi] = ring[i], [xj, zj] = ring[j], tx = mx - dz * 0.5, tz = mz + dx * 0.5;
      if (zi > tz !== zj > tz && tx < (xj - xi) * (tz - zi) / (zj - zi) + xi) inside = !inside;
    }
    const outward = inside ? [dz, -dx] : [-dz, dx];
    // the storeys as the facade fabric lays them out (building-fabric.js): the feature's floors, else cells of about 3.25 m from the sill to the parapet
    const height = Math.max(6, Number(hit.feature.properties?.height_m) || 12), sill = Math.min(height * 0.08, 0.48), top = height - Math.min(0.25, height * 0.06);
    const floors = Number(hit.feature.properties?.floors) || 0;
    const storeys = spec.storeys ?? Math.max(1, floors || Math.round((top - sill) / 3.25)), cell = (top - sill) / storeys;
    const panels = wallPanels(wall, outward, {storeys, storeyHeight: cell, word: spec.text, bay: spec.bay_m ?? 3.2, sill});
    const ground = model.elevation(mx, mz) ?? 0, right = [outward[1], 0, -outward[0]], up = [0, 1, 0];
    const dark = [], bright = [];
    for (const p of panels) quad(p.lit ? bright : dark, [p.x, ground + p.y, p.z], right, up, Math.min(1.5, p.width * 0.46), 2.3, [outward[0], 0, outward[1]]);
    for (const [positions, material] of [[dark, glass], [bright, lamp]]) {
      if (!positions.length) continue;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry, material);
      mesh.frustumCulled = false;
      group.add(mesh);
    }
    done.add(index);
    render();
    return true;
  }
  function resolve() {
    timer = null;
    if (stopped) return;
    specs.forEach((spec, i) => { if (!done.has(i)) build(spec, i); });
    if (done.size < specs.length) timer = setTimeout(resolve, 1500);
  }
  streaming?.onChange?.(event => { if (event.type === 'added' && timer === null && done.size < specs.length) timer = setTimeout(resolve, 900); });
  timer = setTimeout(resolve, 900);

  return {
    tick() {
      const night = Math.round(darkness.value * 50) / 50;
      if (night === shown) return false;
      shown = night;
      lamp.emissiveIntensity = night * 1.6;
      glass.color.lerpColors(GLASS_DAY, GLASS_NIGHT, Math.min(1, night * 1.4));
      lamp.color.copy(glass.color);
      return true;
    },
    get built() { return done.size; },
    get group() { return group; },
    dispose() { stopped = true; clearTimeout(timer); scene.remove(group); },
  };
}
