import * as THREE from 'three';
import {curbFrame, drawStop, stopGeometry, stopMaterial} from './transport-stops.js';
import {surface, streetTexture} from './terrain-palette.js';
import {entryIndexAt} from './feature-ranges.js';
import {clearedStreet} from './snow.js';

import overlays from '../../configs/terrain/overlays.json' with {type: 'json'};

// The city overlay catalogue owns local material choices.
const lightStoneIds = new Set(overlays.flatMap(config => config.light_stone_osm_ids ?? []).map(String));

// Colors, sett pattern, paving modules and dimensional defaults are artistic estimates.
const colors = {
  ...surface,
  stone: surface.setts,
  pavement: surface.paving,
  wire: '#454944',
  pole: '#6d7575',
  poleBlack: '#2b2c2e',  // signal supports in RAL 9004 (signal_supports.py colour)
  stopSign: '#526b7a',
  signalCase: '#343a35',
  signalLens: '#53564a',
  signBack: '#9caaa2',
  stopRib: '#324350', stopFrame: '#324350', stopConcrete: '#9b9b93', stopWall: '#887d70',
  stopSeat: '#8a6346', stopBin: '#515953', stopPaper: '#e1e3d8',
  shelterRoof: '#515d60',
};
const base = 0.62;
const key = (point, layer) => `${point[0].toFixed(2)},${point[1].toFixed(2)},${layer ?? 0}`;
const length = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const normal = (a, b) => {
  const d = length(a, b);
  return [(a[1] - b[1]) / d, (b[0] - a[0]) / d];
}; // right of way direction in X/Z
const lerp = THREE.MathUtils.lerp;
const belowGround = (p) => p.tunnel || p.indoor || p.location === 'underground';
function widthOf(p) {
  return (
    p.width ||
    p.width_m ||
    (p.kind === 'platform' ? 2 : p.kind === 'path' ? 1.8 : p.lanes ? p.lanes * 3.1 : 4.5)
  );
}
function surfaceMaterial(surface, fallback, cycling = false) {
  if (['sett', 'cobblestone', 'unhewn_cobblestone'].includes(surface)) return 'stone';
  if (['paving_stones', 'bricks', 'paved:stones'].includes(surface))
    return cycling ? 'cyclePavers' : 'pavement';
  if (['compacted', 'gravel', 'fine_gravel', 'pebblestone'].includes(surface)) return 'gravel';
  if (surface === 'sand') return 'sand';
  if (surface === 'grass') return 'lawn';
  if (['dirt', 'earth', 'ground', 'unpaved', 'mud', 'grass_paver'].includes(surface))
    return 'earth';
  if (surface?.startsWith('concrete')) return 'concrete';
  if (surface === 'asphalt') return cycling ? 'cycle' : 'asphalt';
  return fallback;
}
function profile(points) {
  const distances = [0];
  const normals = points.slice(1).map((b, i) => normal(points[i], b));
  const rows = points.map((p, i) => {
    if (i) distances.push(distances[i - 1] + length(points[i - 1], p));
    const a = normals[Math.max(0, i - 1)],
      b = normals[Math.min(i, normals.length - 1)];
    const denominator = Math.max(0.4, 1 + a[0] * b[0] + a[1] * b[1]);
    return [...p, (a[0] + b[0]) / denominator, (a[1] + b[1]) / denominator];
  });
  function at(d) {
    let lo = 0,
      hi = distances.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (distances[mid] <= d) lo = mid;
      else hi = mid;
    }
    const t = (d - distances[lo]) / (distances[hi] - distances[lo]);
    return rows[lo].map((v, i) => lerp(v, rows[hi][i], t));
  }
  return {distances, at, end: distances.at(-1)};
}
function signTexture(code) {
  const tile = document.createElement('canvas');
  tile.width = tile.height = 96;
  const ctx = tile.getContext('2d');
  ctx.translate(48,48);
  const stop = /^(stop|LT:204)$/i.test(code), yieldSign = /^(give_way|LT:203)$/i.test(code);
  const speed = /329\[(\d+)\]/.exec(code);
  if (speed || /^(LT:301|no_entry)$/i.test(code)) {
    ctx.fillStyle = '#b13e2d'; ctx.beginPath(); ctx.arc(0,0,45,0,2*Math.PI); ctx.fill();
    if (speed) {
      ctx.fillStyle = '#fffaf0'; ctx.beginPath(); ctx.arc(0,0,34,0,2*Math.PI); ctx.fill();
      ctx.fillStyle = '#252b27'; ctx.font = 'bold 36px sans-serif'; ctx.textAlign = 'center'; ctx.fillText(speed[1],0,13);
    } else {ctx.fillStyle = '#fffaf0';ctx.fillRect(-28,-7,56,14);}
  } else if (stop || yieldSign) {
    ctx.beginPath();
    const sides = stop ? 8 : 3, angle = stop ? Math.PI/8 : Math.PI/2;
    for (let i=0;i<sides;i++) {const a=angle+i*2*Math.PI/sides;ctx.lineTo(45*Math.cos(a),45*Math.sin(a));}
    ctx.closePath();ctx.fillStyle = stop ? '#a92f28' : '#fffaf0';ctx.fill();
    ctx.strokeStyle = stop ? '#fffaf0' : '#b13e2d';ctx.lineWidth=5;ctx.stroke();
    if (stop) {ctx.fillStyle='#fffaf0';ctx.font='bold 23px sans-serif';ctx.textAlign='center';ctx.fillText('STOP',0,8);}
  } else { ctx.fillStyle='#78898a';ctx.fillRect(-28,-35,56,70); }
  const map=new THREE.CanvasTexture(tile);map.colorSpace=THREE.SRGBColorSpace;return map;
}
// One material per surface or furniture kind. A street space built in one call shares one set; tiles share
// a set per scope (tile-build.js).
export function createStreetMaterials() {
  const materials = new Map();
  return function material(kind) {
    if (!materials.has(kind)) {
      if (kind === 'signalLens') materials.set(kind,new THREE.MeshBasicMaterial({color:0xffffff}));
      const stop = stopMaterial(kind);
      if (stop) materials.set(kind, stop);
    }
    if (kind === 'plazaWalk' && !materials.has(kind)) {
      // A pickable route over the visible plaza material.
      materials.set(kind, new THREE.MeshBasicMaterial({colorWrite: false, depthWrite: false, side: THREE.DoubleSide}));
    }
    if (!materials.has(kind)) {
      materials.set(
        kind,
        new THREE.MeshStandardMaterial({
          color: colors[kind] ?? '#ffffff',
          vertexColors: kind === 'unpaved',
          alphaTest: kind.startsWith('face:') ? .5 : 0,
          roughness: 1,
          side: THREE.DoubleSide,
          map: kind.startsWith('face:') ? signTexture(kind.slice(5)) : ['stone', 'lightSetts', 'pavement', 'cyclePavers', 'platform', 'asphalt', 'concrete', 'transit', 'cycle', 'gravel'].includes(kind) ? streetTexture(kind) : null,
        }),
      );
      if (cleared.has(kind)) materials.get(kind).onBeforeCompile = clearedStreet;
    }
    const layer = surfaceLayers[kind];
    if (layer && !materials.get(kind).polygonOffset) {
      const surface = materials.get(kind);
      surface.polygonOffset = true;
      surface.polygonOffsetFactor = 0;
      surface.polygonOffsetUnits = -2 * layer;
    }
    return materials.get(kind);
  };
}
// A batch can include paths and carriageways with the same finish. Keep their shared surface clear.
const cleared = new Set(['asphalt', 'stone', 'lightSetts', 'pavement', 'concrete', 'gravel', 'earth', 'sand', 'lawn', 'unpaved',
  'marking', 'transit', 'cycle', 'cyclePavers']);
// Street surfaces of different kinds overlap at the same height where mapped ways cross or run side by
// side (a cycleway over a footway, a footway over an earth path, light setts over setts). Their depths then
// differ only by rounding, so the visible surface flickered and depended on draw order. A depth-only offset
// of two depth-resolution units per layer decides it: the more specific surface wins. Units scale with the
// depth buffer's resolution at every distance (eye level and the 2 km overview alike) and move nothing in
// space; a real height difference of a few millimetres still decides as before. Documented layers keep
// their order (markings, kerbs and lanes above paving).
// Strips that only ever appear as thin lines (markings, kerbs, trolley wires).
const thinKinds = new Set(['marking', 'kerb', 'wire']);
// Distances along `line` at which a strip from `start` to `end` is sampled: the mapped vertices in between and at
// most `spacing` metres apart, evenly within each stretch. `locked[i]` marks a sample that is a junction node of the
// way (`line.junctions`), which a simplified strip keeps.
function stripSamples(line, start, end, spacing) {
  const knots = [start, ...line.distances.filter((d) => d > start && d < end), end];
  const distances = [start],
    locked = [true];
  for (let i = 1; i < knots.length; i++) {
    const steps = Math.ceil((knots[i] - knots[i - 1]) / spacing);
    const fixed = i < knots.length - 1 && Boolean(line.junctions?.has(knots[i]));
    for (let j = 1; j <= steps; j++) {
      distances.push(lerp(knots[i - 1], knots[i], j / steps));
      locked.push(j === steps && fixed);
    }
  }
  return {distances, locked};
}
// Distance of `p` from the chord a-b in plan, and its height off the chord at the point of the chord nearest to it
// (all three are [x, y, z]); the larger of the two.
function chordError(a, b, p) {
  const dx = b[0] - a[0],
    dz = b[2] - a[2],
    squared = dx * dx + dz * dz;
  if (squared < 1e-12) return Math.max(Math.hypot(p[0] - a[0], p[2] - a[2]), Math.abs(p[1] - a[1]));
  const t = THREE.MathUtils.clamp(((p[0] - a[0]) * dx + (p[2] - a[2]) * dz) / squared, 0, 1);
  const plan = Math.abs((p[0] - a[0]) * dz - (p[2] - a[2]) * dx) / Math.sqrt(squared);
  return Math.max(plan, Math.abs(p[1] - (a[1] + (b[1] - a[1]) * t)));
}
// Which samples of a thin strip stay (Uint8Array of 0 and 1). `edges[i]` is [left, right], the strip's two edge points at
// sample i. Douglas-Peucker on each edge in 3D with plan distance and height checked separately: a sample goes when both
// its edges lie within `tolerance` metres of the chord between the samples that stay beside it. The first and last
// samples and the locked ones (junction nodes) always stay, so nothing moves where a strip begins, ends or meets another.
function thinKeep(edges, locked, tolerance) {
  const n = edges.length,
    keep = new Uint8Array(n);
  keep[0] = keep[n - 1] = 1;
  for (let i = 0; i < n; i++) if (locked[i]) keep[i] = 1;
  const ranges = [];
  for (let i = 1, from = 0; i < n; i++)
    if (keep[i]) {
      if (i - from > 1) ranges.push([from, i]);
      from = i;
    }
  while (ranges.length) {
    const [from, to] = ranges.pop();
    let worst = -1,
      at = -1;
    for (let k = from + 1; k < to; k++) {
      let error = 0;
      for (const side of [0, 1]) error = Math.max(error, chordError(edges[from][side], edges[to][side], edges[k][side]));
      if (error > worst) {
        worst = error;
        at = k;
      }
    }
    if (worst > tolerance) {
      keep[at] = 1;
      if (at - from > 1) ranges.push([from, at]);
      if (to - at > 1) ranges.push([at, to]);
    }
  }
  return keep;
}
const surfaceLayers = {
  gravel: 1, concrete: 2, asphalt: 3, pavement: 4, stone: 5, cycle: 6, cyclePavers: 7,
  lightSetts: 8, transit: 8, platform: 8, kerb: 9, marking: 10,
};
// Geometry of an instanced furniture kind (unit size, scaled per instance).
export function streetInstanceGeometry(kind) {
  return stopGeometry(kind) ?? (kind.startsWith('face:') ? new THREE.PlaneGeometry(1,1) : kind === 'signalLens' ? new THREE.SphereGeometry(.5,8,6) : new THREE.BoxGeometry(1, 1, 1));
}

export function buildStreetSpace(features, project, elevation, roadDecks = new Map()) {
  return makeStreetSpace(computeStreetSpace(features, project, elevation, roadDecks));
}

// Only these surfaces have the same snow treatment, depth offset and visibility rules and use no map.
// Replace the unused UVs with linear colours. Keep each kind's triangle order and feature boundaries.
const unpavedKinds = new Set(['earth', 'sand', 'lawn']);
function unpavedSurface(parts) {
  const positions = new Float32Array(parts.reduce((sum, [, batch]) => sum + batch.pos.length, 0));
  const colours = new Float32Array(positions.length);
  const features = [], ends = [];
  let offset = 0;
  for (const [kind, batch] of parts) {
    positions.set(batch.pos, offset);
    const colour = new THREE.Color(colors[kind]);
    for (let i = offset; i < offset + batch.pos.length; i += 3) colour.toArray(colours, i);
    for (let i = 0; i < batch.ends.length; i++) {
      features.push(batch.features[i]);
      ends.push(offset / 9 + batch.ends[i]);
    }
    offset += batch.pos.length;
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colours, 3));
  geometry.computeVertexNormals();
  geometry.computeBoundingSphere();
  return {kind: 'unpaved', geometry, features, ends};
}

// Compute part (worker-safe). Features marked `context` (copies of neighbouring tiles' streets,
// docs/MUNICIPAL.md) take part in every query: junction degree, mapped-path sidewalk suppression,
// stop orientation, kerb frames and the paving index behind pavingAt. They emit no faces or instances.
// Returns triangle batches (geometry with normals and bounds, `features`/`ends` per batch), instance
// batches (`matrices` as Float32Array, `features` per instance), stats, stop frames and pavingAt.
// `uvOrigin` ([x, z] of the frame origin in the scene frame) keeps world-anchored texture phase per tile.
// `dropBelow` (metres, HLOD parents, docs/MUNICIPAL.md): thin elements narrower than this are left out;
// the level that uses it is only shown where they would be under one pixel wide.
// `stripTolerance` (metres, 0 = off; leaf tiles, manifest geometry.strip_tolerance_m, docs/GEOMETRY-AUDIT.md): a marking, kerb
// or wire strip drops the sample points that lie within this distance, in plan and in height, of the line through the
// points that stay (thinKeep); a kerb run is then one strip from one gap to the next instead of 4 m pieces. Ignored
// where dropBelow is set (parents).
export function computeStreetSpace(features, project, elevation, roadDecks = new Map(),
  {uvOrigin = [0, 0], dropBelow = 0, stripTolerance = 0, mergeUnpaved = false} = {}) {
  const tolerance = !dropBelow && stripTolerance > 0 ? stripTolerance : 0;
  const stats = {};
  const batches = new Map(),
    instances = new Map(),
    segmentNodes = new Map(),
    segments = new Map(),
    paving = new Map();
  function face(kind, feature, corners, textureCoordinates) {
    if (feature.context) return;
    if (!batches.has(kind)) batches.set(kind, {pos: [], uv: [], ends: [], features: []});
    const batch = batches.get(kind);
    for (const [x, y, z] of corners) {
      batch.pos.push(x, y, z);
      if (!textureCoordinates) batch.uv.push((x + uvOrigin[0]) / 1.5, (z + uvOrigin[1]) / 1.5);
    }
    if (textureCoordinates) batch.uv.push(...textureCoordinates);
    if (batch.features.at(-1) !== feature) {
      batch.features.push(feature);
      batch.ends.push(0);
    }
    batch.ends[batch.ends.length - 1] = batch.pos.length / 9;
  }
  // `keep`: a pole that stays in level-1 parents (dropBelow 0.5 m) although it is thinner (signal supports and wire
  // poles, docs/FIELDWORK.md, docs/MUNICIPAL.md); from level 2 on it goes like any thin element.
  function instance(kind, feature, x, y, z, sx, sy, sz, rotation = 0, keep = false) {
    if (feature.context || (dropBelow && Math.max(sx, sz) < dropBelow && !(keep && dropBelow <= 0.5))) return;
    if (!instances.has(kind)) instances.set(kind, {matrices: [], features: []});
    const transform = new THREE.Object3D();
    transform.position.set(x, y, z);
    transform.scale.set(sx, sy, sz);
    transform.rotation.y = rotation;
    transform.updateMatrix();
    instances.get(kind).matrices.push(transform.matrix);
    instances.get(kind).features.push(feature);
  }
  const lines = [];
  for (const f of features) {
    const p = f.properties;
    if (
      belowGround(p) ||
      p.architecture_target ||
      p.roof_access ||
      roadDecks.has(p.deck_outline_id) ||
      roadDecks.has(p.deck_stair?.target) ||
      !['path', 'road', 'platform'].includes(p.kind) ||
      f.geometry.type !== 'LineString'
    )
      continue;
    const raw = f.geometry.coordinates.map(project),
      pts = raw.filter((v, i) => !i || length(v, raw[i - 1]) > 0.001);
    if (pts.length < 2) continue;
    const line = profile(pts);
    lines.push({f, p, pts, line});
    if (p.kind === 'road')
      pts.forEach((v, i) => {
        const id = key(v, p.layer),
          node = segmentNodes.get(id) ?? {degree: 0, radius: 0, roads: []};
        node.degree += i === 0 || i === pts.length - 1 ? 1 : 2;
        node.radius = Math.max(node.radius, widthOf(p) / 2);
        node.roads.push(f);
        segmentNodes.set(id, node);
      });
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1],
        b = pts[i];
      indexSegment(segments, a, b, 24, {a, b, p});
    }
  }
  const localStonePaths = new Set(lines.filter(({f}) => {
    const match = /^osm-way-(\d+)-/.exec(f.id ?? '');
    return match && lightStoneIds.has(match[1]);
  }).map(({f}) => f));
  function indexSegment(grid, a, b, reach, entry) {
    for (
      let x = Math.floor((Math.min(a[0], b[0]) - reach) / 24);
      x <= Math.floor((Math.max(a[0], b[0]) + reach) / 24);
      x++
    ) {
      for (
        let z = Math.floor((Math.min(a[1], b[1]) - reach) / 24);
        z <= Math.floor((Math.max(a[1], b[1]) + reach) / 24);
        z++
      ) {
        const cell = x + ',' + z;
        if (!grid.has(cell)) grid.set(cell, []);
        grid.get(cell).push(entry);
      }
    }
  }
  const nearby = (grid, x, z) => grid.get(Math.floor(x / 24) + ',' + Math.floor(z / 24)) ?? [];
  function distanceTo(a, b, x, z) {
    const dx = b[0] - a[0],
      dz = b[1] - a[1];
    const t = THREE.MathUtils.clamp(((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz || 1), 0, 1);
    return Math.hypot(x - a[0] - t * dx, z - a[1] - t * dz);
  }
  function mappedPath(row, offset, layer) {
    const [x, z, nx, nz] = row,
      xx = x + nx * offset,
      zz = z + nz * offset;
    return nearby(segments, xx, zz).some(({a, b, p}) => {
      if (
        p.kind !== 'path' ||
        p.footway === 'crossing' ||
        p.highway === 'steps' ||
        Number(layer ?? 0) !== Number(p.layer ?? 0)
      )
        return false;
      const dx = b[0] - a[0],
        dz = b[1] - a[1],
        d = dx * dx + dz * dz;
      if (Math.abs(dx * nx + dz * nz) > Math.sqrt(d) * 0.46) return false;
      const t = THREE.MathUtils.clamp(((xx - a[0]) * dx + (zz - a[1]) * dz) / d, 0, 1);
      return Math.hypot(xx - a[0] - dx * t, zz - a[1] - dz * t) < 3.7;
    });
  }
  // `samples` ({distances, locked} of stripSamples, from `start` to `end`) replaces the strip's own sampling: a kerb run
  // made of several 4 m pieces passes the samples its pieces would have had.
  function strip(line, f, kind, left, right, height, start = 0, end = line.end, samples = null) {
    if (end - start < 0.01 || right <= left) return;
    if (dropBelow && thinKinds.has(kind) && right - left < dropBelow) return;
    const width = widthOf(f.properties);
    const joins = [];
    for (const [at, join] of [[0, f.properties.start_deck_join], [line.end, f.properties.end_deck_join]]) {
      const deck = roadDecks.get(join?.target);
      if (!deck) continue;
      const [x, z, nx, nz] = line.at(at);
      const mouth = join.edge?.map(project);
      if (mouth && (mouth[1][0] - mouth[0][0]) * nx + (mouth[1][1] - mouth[0][1]) * nz < 0) mouth.reverse();
      joins.push({at, join, deck, mouth, x, z, nx, nz});
    }
    function edge(distance) {
      const [x, z, nx, nz] = line.at(distance);
      return [left, right].map(v => {
        let xx = x + v * nx, zz = z + v * nz;
        let y = elevation(xx, zz) + height;
        for (const end of joins) {
          const reach = Math.min(20, line.end / joins.length);
          const blend = Math.max(0, 1 - Math.abs(distance - end.at) / reach);
          if (!blend) continue;
          if (end.mouth) {
            const [a, b] = end.mouth, t = v / width + 0.5;
            xx += blend * (lerp(a[0], b[0], t) - end.x - v * end.nx);
            zz += blend * (lerp(a[1], b[1], t) - end.z - v * end.nz);
          } else if (end.join.width_m) {
            xx += nx * v * blend * (end.join.width_m / width - 1);
            zz += nz * v * blend * (end.join.width_m / width - 1);
          }
          const pathRise = f.properties.footway === 'crossing' || f.properties.cycleway?.both === 'crossing' ? -0.07 : 0.09;
          const level = end.join.rise_m != null ? height + end.join.rise_m - pathRise : height;
          y = lerp(elevation(xx, zz) + height, end.deck(xx, zz) + level, blend);
        }
        return [xx, y, zz];
      });
    }
    const textured = ['lightSetts', 'stone', 'pavement', 'cyclePavers', 'platform'].includes(kind);
    // A mapped stone route crossing a plaza can wind along a steep slope. Finer
    // samples keep the strip close to the terrain between OSM vertices.
    const {distances, locked} = samples ?? stripSamples(line, start, end, localStonePaths.has(f) && kind === 'lightSetts' ? 1 : 3.5);
    let edges = null, keep = null;
    if (tolerance && thinKinds.has(kind) && distances.length > 2) {
      edges = distances.map(edge);
      keep = thinKeep(edges, locked, tolerance);
    }
    let a = edges ? edges[0] : edge(start),
      previous = start;
    for (let i = 1; i < distances.length; i++) {
      if (keep && !keep[i]) continue;
      const distance = distances[i];
      const b = edges ? edges[i] : edge(distance);
      if (kind === 'pavement' || (['stone', 'lightSetts'].includes(kind) && f.properties.kind === 'path')) {
        const center = ([left, right]) => [(left[0] + right[0]) / 2, (left[2] + right[2]) / 2];
        const from = center(a),
          to = center(b),
          radius = (right - left) / 2;
        indexSegment(paving, from, to, radius, {from, to, radius, height});
      }
      // Longitudinal UVs follow the curved street instead of a global cardinal grid.
      const u = left / 1.5,
        v = right / 1.5,
        s = previous / 1.5,
        t = distance / 1.5;
      face(
        kind,
        f,
        [a[0], a[1], b[0], a[1], b[1], b[0]],
        textured ? [u, s, v, s, u, t, v, s, v, t, u, t] : null,
      );
      // A raised landing has a visible retaining face where the bank drops away.
      if (joins.length && (kind === 'asphalt' || kind === 'pavement' || kind === 'cyclePavers'))
        for (const side of [0, 1]) {
          const topA = a[side], topB = b[side];
          const low = ([x, y, z]) => [x, Math.min(y, elevation(x, z) + base - 0.10), z];
          if (Math.max(topA[1] - low(topA)[1], topB[1] - low(topB)[1]) > 0.22)
            face('kerb', f, [topA, low(topA), topB, topB, low(topA), low(topB)]);
        }
      if (kind === 'kerb')
        for (const side of [0, 1]) {
          const topA = a[side],
            topB = b[side];
          const bottomA = [topA[0], topA[1] - 0.14, topA[2]],
            bottomB = [topB[0], topB[1] - 0.14, topB[2]];
          face(kind, f, [topA, bottomA, topB, topB, bottomA, bottomB]);
        }
      previous = distance;
      a = b;
    }
  }
  // Junction wedges below are drawn by the first of a node's widest roads. A tile also holds its neighbours'
  // roads as context: with a scene-wide `order` on the features the roads are taken in scene order, as in
  // the whole scene; without it a node that a context road touches goes to its widest road with the
  // smallest id, drawn by the tile that owns that road, so no wedge is drawn twice.
  const order = f => f.order ?? f.properties.order;
  if (lines.length && lines.every(({f}) => Number.isFinite(order(f)))) lines.sort((a, b) => order(a.f) - order(b.f));
  else if (lines.some(({f}) => f.context)) {
    {
      for (const node of segmentNodes.values()) {
        if (!node.roads.some(f => f.context)) continue;
        node.filler = node.roads.filter(f => widthOf(f.properties) / 2 >= node.radius)
          .reduce((best, f) => (best === undefined || String(f.id) < String(best.id) ? f : best), undefined);
      }
    }
  }
  for (const {f, p, pts, line} of lines) {
    const w = widthOf(p),
      half = w / 2;
    if (!f.context) stats[p.kind] = (stats[p.kind] ?? 0) + 1;
    if (p.kind !== 'road') {
      const cycling = p.highway === 'cycleway' || (p.bicycle === 'designated' && (p.segregated === 'yes' || p.foot === 'no'));
      const split = cycling && p.foot === 'designated' && p.segregated === 'yes';
      const type =
        p.kind === 'platform'
          ? 'platform'
          : cycling
            ? 'cycle'
            : p.highway === 'track'
              ? 'gravel'
              : 'pavement';
      const mappedSurface = (cycling ? p.cycleSurface : p.footSurface) ?? p.surface;
      // Setts adjoining a plaza retain their stone texture, with a lighter exposed-stone
      // swatch. The mapped surface tag remains available for inspection.
      const material = localStonePaths.has(f) && ['sett', 'cobblestone', 'unhewn_cobblestone'].includes(mappedSurface)
        ? 'lightSetts' : surfaceMaterial(mappedSurface, type, cycling);
      // A crossing connector remains continuous at the kerb, below its host road so the zebra is unobstructed.
      const crossing = p.footway === 'crossing' || p.cycleway?.both === 'crossing';
      const level = p.kind === 'platform' ? base + 0.23 : crossing ? base - 0.07 : base + 0.09;
      let start = 0;
      for (const [from, to] of p.plazaPavingSpans ?? []) {
        strip(line, f, material, -half, half, level, start, from * line.end);
        strip(line, f, 'plazaWalk', -half, half, level, from * line.end, to * line.end);
        start = to * line.end;
      }
      strip(line, f, material, -half, split ? 0 : half, level, start);
      if (split) {
        strip(line, f, surfaceMaterial(p.footSurface ?? p.surface, 'pavement'), 0, half, level);
        strip(line, f, 'marking', -0.045, 0.045, level + 0.02);
      }
      continue;
    }
    const roadMaterial = surfaceMaterial(p.surface, 'asphalt');
    // Junction nodes of the way stay in a simplified thin strip (thinKeep).
    if (tolerance) line.junctions = new Set(pts.flatMap((v, i) => (segmentNodes.get(key(v, p.layer)).degree > 2 ? [line.distances[i]] : [])));
    strip(line, f, roadMaterial, -half, half, base);
    // Fill the small wedges between the square ends of joining ways.
    pts.forEach((v, i) => {
      const node = segmentNodes.get(key(v, p.layer));
      if (node.degree < 3 || node.filled || half < node.radius || (node.filler && node.filler !== f)) return;
      node.filled = true;
      const center = [v[0], elevation(...v) + base - 0.012, v[1]];
      const rim = Array.from({length: 12}, (_, step) => {
        const angle = (step * Math.PI) / 6,
          x = v[0] + Math.cos(angle) * half,
          z = v[1] + Math.sin(angle) * half;
        return [x, elevation(x, z) + base - 0.012, z];
      });
      for (let j = 0; j < rim.length; j++) face(roadMaterial, f, [center, rim[(j + 1) % rim.length], rim[j]]);
    });
    const gaps = pts.flatMap((v, i) => {
      const n = segmentNodes.get(key(v, p.layer));
      return n.degree > 2 ? [[line.distances[i] - n.radius - 1, line.distances[i] + n.radius + 1]] : [];
    });
    const runs = [];
    let cursor = 0;
    for (const [a, b] of gaps) {
      if (a > cursor) runs.push([cursor, a]);
      cursor = Math.max(cursor, b);
    }
    if (cursor < line.end) runs.push([cursor, line.end]);
    const cycleSide = (side) => p.cycleway?.[side] === 'lane';
    const cycleWidth = Math.min(1.45, w * 0.16);
    const start = -half + (cycleSide('left') ? cycleWidth : 0),
      end = half - (cycleSide('right') ? cycleWidth : 0);
    const lane = (end - start) / (p.lanes || 1);
    for (const [a, b] of runs) {
      for (const index of p.transitLanes ?? [])
        strip(line, f, 'transit', start + lane * index, start + lane * (index + 1), base + 0.015, a, b);
      for (let i = 1; i < (p.lanes ?? 1); i++) {
        const transit = p.transitLanes ?? [];
        if (transit.includes(i) !== transit.includes(i - 1)) {
          strip(line, f, 'marking', start + lane * i - 0.11, start + lane * i + 0.11, base + 0.04, a, b);
          continue;
        }
        const x = start + lane * i;
        for (let d = Math.floor(a / 9) * 9; d < b; d += 9)
          strip(line, f, 'marking', x - 0.065, x + 0.065, base + 0.035, Math.max(a, d), Math.min(b, d + 3));
      }
      for (const [side, sign] of [
        ['left', -1],
        ['right', 1],
      ]) {
        if (cycleSide(side)) {
          const x = (half - cycleWidth) * sign;
          if (p.laneFinish === 'light-granite-setts') {
            strip(line, f, 'lightSetts', Math.min(x, half * sign), Math.max(x, half * sign), base + 0.014, a, b);
          }
          strip(line, f, 'marking', x - 0.07, x + 0.07, base + 0.035, a, b);
          // Generic cycle-lane stencil. Only the lane allocation is recorded.
          for (let d = a + 9; d < b - 2; d += 38) {
            const row = line.at(d),
              middle = (half - cycleWidth / 2) * sign;
            const symbol = (u, v) => [
              row[0] + (middle + u) * row[2] + v * row[3],
              row[1] + (middle + u) * row[3] - v * row[2],
            ];
            const stroke = (u, v, h, k) =>
              strip(profile([symbol(u, v), symbol(h, k)]), f, 'marking', -0.045, 0.045, base + 0.04);
            for (const hub of [-0.5, 0.5])
              for (let j = 0; j < 12; j++) {
                const t = (j * Math.PI) / 6,
                  next = ((j + 1) * Math.PI) / 6;
                stroke(
                  0.26 * Math.cos(t),
                  hub + 0.26 * Math.sin(t),
                  0.26 * Math.cos(next),
                  hub + 0.26 * Math.sin(next),
                );
              }
            stroke(0, -0.5, -0.23, -0.14);
            stroke(-0.23, -0.14, 0, 0.14);
            stroke(0, 0.14, 0, -0.5);
            stroke(-0.23, -0.14, -0.24, 0.39);
            stroke(-0.24, 0.39, 0, 0.5);
            stroke(-0.24, 0.39, -0.33, 0.54);
          }
        }
        if (!['yes', 'both', 'sidewalk'].includes(p.sidewalk?.[side])) continue;
        const offset = (half + 1.25) * sign;
        const k = (half + 0.09) * sign;
        // With a strip tolerance the 4 m pieces of an unbroken kerb are one strip, sampled where the pieces were.
        let run = null;
        const flushKerb = () => {
          if (run) strip(line, f, 'kerb', k - 0.09, k + 0.09, base + 0.135, run.start, run.end, run.samples);
          run = null;
        };
        for (let d = a; d < b; d += 4) {
          const e = Math.min(b, d + 4);
          if (mappedPath(line.at((d + e) / 2), offset, p.layer)) {
            flushKerb();
            continue;
          }
          strip(
            line,
            f,
            surfaceMaterial(p.sidewalkSurface?.[side], 'pavement'),
            offset - 1.25,
            offset + 1.25,
            base + 0.12,
            d,
            e,
          );
          if (!tolerance) strip(line, f, 'kerb', k - 0.09, k + 0.09, base + 0.135, d, e);
          else if (e - d >= 0.01) {
            const piece = stripSamples(line, d, e, 3.5);
            if (!run) run = {start: d, end: e, samples: piece};
            else {
              run.end = e;
              run.samples.distances.push(...piece.distances.slice(1));
              run.samples.locked.push(...piece.locked.slice(1));
            }
          }
        }
        flushKerb();
      }
    }
    if (p.trolleyWire) {
      // One pair per served direction (trolleyWireDirections, docs/MUNICIPAL.md) over that direction's
      // right-hand lane (a transit lane where one is on that side): forward is the way's direction, whose right is +.
      // Without the property, as before: a pair over each transit lane, else one centre pair.
      const directions = Array.isArray(p.trolleyWireDirections) ? p.trolleyWireDirections.filter(d => d === 'forward' || d === 'backward') : [];
      const lanes = p.lanes || 1, centreOf = i => start + (i + 0.5) * lane;
      const sideLane = d => {
        const transit = (p.transitLanes ?? []).filter(i => d === 'forward' ? centreOf(i) > 0 : centreOf(i) < 0);
        if (transit.length) return d === 'forward' ? Math.max(...transit) : Math.min(...transit);
        return d === 'forward' ? lanes - 1 : 0;
      };
      const tracks = directions.length ? [...new Set(directions.map(sideLane))].map(centreOf)
        : p.transitLanes?.length ? p.transitLanes.map((i) => start + (i + 0.5) * lane) : [0];
      for (const center of tracks)
        for (const offset of [-0.32, 0.32])
          strip(line, f, 'wire', center + offset - 0.027, center + offset + 0.027, base + 5.6);
    }
  }
  // Signal supports by their support id, for the heads in the loop below.
  const supports = new Map();
  for (const f of features)
    if (f.geometry.type === 'Point' && f.properties.kind === 'signalSupport' && f.properties.supportId != null) supports.set(f.properties.supportId, f);
  const stopFrames = new Map();
  const padOutlines = features.filter(f => f.properties.kind === 'platform' && f.geometry.type === 'Polygon')
    .map(f => f.geometry.coordinates[0].map(project));
  function insidePad(x,z) {
    return padOutlines.some(ring => {
      let inside = false;
      for (let i=1;i<ring.length;i++) {
        const [ax,az]=ring[i-1], [bx,bz]=ring[i];
        if ((az>z)!==(bz>z) && x<(bx-ax)*(z-az)/(bz-az)+ax) inside=!inside;
      }
      return inside;
    });
  }
  for (const f of features) {
    const p = f.properties;
    if (belowGround(p) || f.context) continue;
    if (f.geometry.type === 'Polygon' && p.kind === 'transitSweep') {
      // The paved sector a bus or trolleybus sweeps through a turn (docs/MUNICIPAL.md): carriageway, with a kerb
      // where it meets ground that is not carriageway.
      const ring = f.geometry.coordinates[0].slice(0, -1).map(project);
      const tri = THREE.ShapeUtils.triangulateShape(ring.map(([x, z]) => new THREE.Vector2(x, z)), []);
      for (const t of tri) face('asphalt', f, t.map(i => [ring[i][0], elevation(ring[i][0], ring[i][1]) + base, ring[i][1]]));
      // The kerb goes where the sector's edge meets ground that is not carriageway: along its ring, the runs of
      // points that no mapped road covers (the corner the sweep cuts into). An arc over an existing road gets none.
      const onRoad = ([x, z]) => nearby(segments, x, z).some(({a, b, p: road}) => road.kind === 'road' && distanceTo(a, b, x, z) < widthOf(road) / 2 - 0.3);
      const open = ring.map(point => !onRoad(point));
      let run = [];
      const flush = () => { if (run.length > 1) strip(profile(run), f, 'kerb', -0.09, 0.09, base + 0.135); run = []; };
      for (let i = 0; i <= ring.length; i++) {
        const j = i % ring.length;
        if (open[j] && i < ring.length) run.push(ring[j]); else flush();
      }
      flush();
      stats.transitSweep = (stats.transitSweep ?? 0) + 1;
      continue;
    }
    if (f.geometry.type === 'LineString' && p.kind === 'wireSpan') {
      // A cross wire between its anchors (docs/MUNICIPAL.md): from each anchor's height down to the contact
      // wires' height in the middle. Not in parents: 3 cm across, it is no more than noise at their distance.
      if (dropBelow) continue;
      const pts = f.geometry.coordinates.map(project), anchors = p.anchors ?? [], wireY = p.wireHeight_m ?? 5.6;
      // A rosette at its height; any other anchor with a height (a freestanding pole, a signal support of 6 m and
      // more) just under its top; a lamp column without one a little above the contact wires.
      const heightAt = a => a?.type === 'facade rosette' && Number.isFinite(a.height_m) ? a.height_m
        : Number.isFinite(a?.height_m) ? a.height_m - 0.3
          : a?.type === 'lamp column' ? wireY + 0.6 : wireY;
      for (let i = 1; i < pts.length; i++) {
        const [ax, az] = pts[i - 1], [bx, bz] = pts[i], d = Math.hypot(bx - ax, bz - az);
        if (d < 0.5) continue;
        const nx = -(bz - az) / d * 0.015, nz = (bx - ax) / d * 0.015;
        const mid = [(ax + bx) / 2, (az + bz) / 2];
        const ground = (x, z) => elevation(x, z) + base;
        const chain = [[ax, az, ground(ax, az) + heightAt(anchors[i - 1])], [mid[0], mid[1], ground(...mid) + wireY + 0.15], [bx, bz, ground(bx, bz) + heightAt(anchors[i])]];
        for (let k = 1; k < chain.length; k++) {
          const [x0, z0, y0] = chain[k - 1], [x1, z1, y1] = chain[k];
          face('wire', f, [[x0 - nx, y0, z0 - nz], [x0 + nx, y0, z0 + nz], [x1 - nx, y1, z1 - nz], [x0 + nx, y0, z0 + nz], [x1 + nx, y1, z1 + nz], [x1 - nx, y1, z1 - nz]]);
        }
      }
      stats.wireSpan = (stats.wireSpan ?? 0) + 1;
      continue;
    }
    if (f.geometry.type === 'Polygon' && p.kind === 'platform') {
      const rings = f.geometry.coordinates.map((r) =>
        r
          .slice(0, -1)
          .map(project)
          .map(([x, z]) => new THREE.Vector2(x, z)),
      );
      const triangles = THREE.ShapeUtils.triangulateShape(rings[0], rings.slice(1)),
        pts = rings.flat();
      for (const tri of triangles)
        face(
          'platform',
          f,
          tri.map((i) => [pts[i].x, elevation(pts[i].x, pts[i].y) + base + 0.23, pts[i].y]),
        );
      stats.platform = (stats.platform ?? 0) + 1;
      continue;
    }
    if (f.geometry.type !== 'Point' || !['platform', 'crossing', 'signal', 'sign', 'signalSupport', 'wirePole'].includes(p.kind)) continue;
    const [x, z] = project(f.geometry.coordinates),
      y = elevation(x, z) + base;
    stats[p.kind] = (stats[p.kind] ?? 0) + 1;
    if (p.kind === 'signalSupport') {
      // One pole per support (docs/FIELDWORK.md) in its colour, and its arm to armEnd. Kept in level-1 parents.
      const h = Number.isFinite(p.height_m) ? p.height_m : 3.9;
      const kind = /9004|black|juod/i.test(String(p.colour ?? '')) ? 'poleBlack' : 'pole';
      instance(kind, f, x, y + h / 2, z, .12, h, .12, 0, true);
      if (Array.isArray(p.armEnd) && !(dropBelow > 0.5)) {
        const [ex, ez] = project(p.armEnd), dx = ex - x, dz = ez - z, L = Math.hypot(dx, dz);
        if (L > 0.3) instance(kind, f, x + dx / 2, y + h - 0.15, z + dz / 2, L, .1, .1, Math.atan2(-dz, dx), true);
      }
      continue;
    }
    if (p.kind === 'wirePole') {
      const h = Number.isFinite(p.height_m) ? p.height_m : 8.5;
      instance('pole', f, x, y + h / 2, z, .22, h, .22, 0, true);
      continue;
    }
    if (p.kind === 'signal' || p.kind === 'sign') {
      const bearing = Number.isFinite(p.bearing) ? p.bearing * Math.PI / 180 : 0;
      const rotation = Math.PI - bearing;
      const dx = Math.sin(bearing), dz = -Math.cos(bearing);
      const h = p.kind === 'signal' && p.purpose === 'Vehicle' ? 3.9 : 2.45 + .72*(p.plateIndex ?? 0);
      // A head on a support (signal_supports.py) has no pole of its own: on the shaft it stacks down from the top by
      // stackIndex, on the arm it hangs at its own position under the arm.
      const support = p.kind === 'signal' && p.supportId != null ? supports.get(p.supportId) : null;
      let hx = x, hz = z, hy = y + h;
      if (support) {
        const sh = Number.isFinite(support.properties.height_m) ? support.properties.height_m : 3.9;
        const [sx, sz] = project(support.geometry.coordinates), sy = elevation(sx, sz) + base;
        if (p.mount === 'arm') hy = y + sh - 0.75;
        else { hx = sx + dx * .1; hz = sz + dz * .1; hy = sy + sh - 0.6 - 1.0 * (p.stackIndex ?? 0); }
      } else instance('pole',f,x,y+h/2,z,.085,h,.085);
      if (p.kind === 'signal') {
        const lenses = p.purpose === 'Pedestrian' ? 2 : 3;
        instance('signalCase',f,hx,hy,hz,.32,lenses*.29,.22,rotation);
        for (let i=0;i<lenses;i++) instance('signalLens',f,hx+dx*.117,hy+(i-(lenses-1)/2)*.28,hz+dz*.117,.20,.20,.03,rotation);
      } else {
        instance('signBack',f,x,y+h,z,.44,.44,.04,rotation);
        instance('face:'+p.code,f,x+.027*dx,y+h,z+.027*dz,.69,.69,1,rotation);
      }
    } else if (p.platformVersion === 1 && p.kind === 'platform') {
      const frameAt = ([x,z]) => curbFrame([x,z], nearby(segments,x,z));
      stopFrames.set(f.id, drawStop(f, {project, frameAt, elevation, instance, face, mappedPad: insidePad(x,z)}));
    } else if (p.kind === 'platform') {
      let theta = ((p.roadBearing ?? 0) * Math.PI) / 180,
        nearest = 24;
      if (p.roadBearing == null)
        for (const {a, b, p: road} of nearby(segments, x, z)) {
          if (road.kind !== 'road') continue;
          const distance = distanceTo(a, b, x, z);
          if (distance < nearest) {
            nearest = distance;
            theta = Math.atan2(b[0] - a[0], a[1] - b[1]);
          }
        }
      const stopPart = (kind, lateral, along, h, sx, sy, sz) =>
        instance(
          kind,
          f,
          x + lateral * Math.cos(theta) + along * Math.sin(theta),
          y + h,
          z + lateral * Math.sin(theta) - along * Math.cos(theta),
          sx,
          sy,
          sz,
          -theta,
        );
      stopPart('platform', 0, 0, 0.14, 1.65, 0.25, 5.6);
      stopPart('pole', 0, 2.1, 1.52, 0.085, 2.56, 0.085);
      stopPart('stopSign', 0, 2.1, 2.54, 0.4, 0.48, 0.07);
      if (p.shelter === 'yes') {
        stopPart('shelterRoof', 0, -0.55, 2.7, 1.8, 0.14, 3.35);
        for (const along of [-1.9, 0.8]) stopPart('pole', 0.58, along, 1.48, 0.085, 2.4, 0.085);
      }
    } else if (
      Number.isFinite(p.roadBearing) &&
      Number.isFinite(p.roadWidth) &&
      p.markings !== 'no' &&
      p.crossing !== 'unmarked'
    ) {
      const theta = (p.roadBearing * Math.PI) / 180,
        dx = Math.sin(theta),
        dz = -Math.cos(theta);
      const line = profile([
        [x - dx * 1.65, z - dz * 1.65],
        [x + dx * 1.65, z + dz * 1.65],
      ]);
      const count = Math.max(2, Math.floor(p.roadWidth / 0.95));
      for (let i = 0; i < count; i++) {
        const offset = (i - (count - 1) / 2) * 0.95;
        strip(line, f, 'marking', offset - 0.24, offset + 0.24, base + 0.065);
      }
    }
  }
  const surfaces = [];
  const unpaved = mergeUnpaved ? [...batches].filter(([kind]) => unpavedKinds.has(kind)) : [];
  for (const [kind, batch] of batches) {
    if (unpaved.length > 1 && unpavedKinds.has(kind)) {
      if (kind === unpaved[0][0]) surfaces.push(unpavedSurface(unpaved));
      continue;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(batch.pos, 3));
    geometry.setAttribute('uv', new THREE.Float32BufferAttribute(batch.uv, 2));
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    surfaces.push({kind, geometry, features: batch.features, ends: batch.ends});
  }
  const furniture = [];
  for (const [kind, batch] of instances) {
    const matrices = new Float32Array(batch.matrices.length * 16);
    batch.matrices.forEach((m, i) => m.toArray(matrices, i * 16));
    furniture.push({kind, matrices, features: batch.features});
  }
  const pavingAt = (x, z, margin = 0.15) => nearby(paving, x, z).find(
    ({from, to, radius}) => distanceTo(from, to, x, z) < radius - margin,
  );
  return {surfaces, furniture, stats, stopFrames, pavingAt};
}

// Make part: one mesh per surface kind and one instanced mesh per furniture kind, in compute order.
// `material(kind)` and `geometry(kind)` default to a fresh set, as each call made before tiles.
export function makeStreetSpace({surfaces, furniture, stats, stopFrames, pavingAt},
  {material = createStreetMaterials(), geometry = streetInstanceGeometry} = {}) {
  const group = new THREE.Group();
  group.name = 'Street space';
  group.userData.stats = stats;
  group.userData.stopFrames = stopFrames;
  for (const {kind, geometry: g, features, ends} of surfaces) {
    const mesh = new THREE.Mesh(g, material(kind));
    mesh.name = kind;
    mesh.receiveShadow = kind !== 'wire';
    mesh.userData.featureAt = (hit) => features[entryIndexAt(ends, hit.faceIndex)];
    group.add(mesh);
  }
  for (const {kind, matrices, features} of furniture) {
    const mesh = new THREE.InstancedMesh(geometry(kind), material(kind), matrices.length / 16);
    mesh.instanceMatrix.array.set(matrices);
    mesh.name = kind;
    if(kind==='signalLens'){
      const lenses=[];let previous,ordinal=0;
      for(let i=0;i<features.length;i++){
        const f=features[i];ordinal=f.id===previous?ordinal+1:0;previous=f.id;
        const pedestrian=f.properties.purpose==='Pedestrian';
        lenses.push({id:f.id,aspect:ordinal===0?'green':ordinal===1&&!pedestrian?'amber':'red'});
        mesh.setColorAt(i,new THREE.Color('#53564a'));
      }
      mesh.userData.signalLenses=lenses;
    }
    mesh.receiveShadow = true;
    mesh.userData.featureAt = (hit) => features[hit.instanceId];
    group.add(mesh);
  }
  group.userData.setNight = night => {
    for (const mesh of group.children) {
      if (mesh.name === 'stopGlow') mesh.visible = night;
      if (mesh.name === 'litPlatform') mesh.material.emissiveIntensity = night ? .64 : 0;
      if (mesh.name === 'stopDisplay' || mesh.name.startsWith('posterLit'))
        mesh.material.emissiveIntensity = night ? 1.3 : .14;
    }
  };
  group.userData.setNight(false);
  if (pavingAt) group.userData.pavingAt = pavingAt;
  return group;
}
