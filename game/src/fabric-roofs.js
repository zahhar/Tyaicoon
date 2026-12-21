import * as THREE from 'three';

// All operations take place in the footprint plane. Triangulation preserves interior rings.
function clip(poly, distance) {
  const result = [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[(i + poly.length - 1) % poly.length], b = poly[i];
    const da = distance(a), db = distance(b);
    if ((da < 0) !== (db < 0)) result.push(a.clone().lerp(b, da / (da - db)));
    if (db >= 0) result.push(b);
  }
  return result;
}

function strips(poly, coordinate, cuts) {
  const pieces = [];
  for (const cut of cuts) {
    const left = clip(poly, p => cut - coordinate(p));
    if (left.length >= 3) pieces.push(left);
    poly = clip(poly, p => coordinate(p) - cut);
    if (poly.length < 3) return pieces;
  }
  pieces.push(poly);
  return pieces;
}

const crossSections = {
  gabled: [[-1, 0], [0, 1], [1, 0]],
  shed: [[-1, 0], [1, 1]],
  gambrel: [[-1, 0], [-0.66, 0.72], [0, 1], [0.66, 0.72], [1, 0]],
  saltbox: [[-1, 0], [-0.32, 1], [1, 0]],
  'double saltbox': [[-1, 0], [-0.55, 1], [0, 0.28], [0.45, 1], [1, 0]],
  butterfly: [[-1, 1], [0, 0], [1, 1]],
  round: Array.from({length: 13}, (_, i) => [i / 6 - 1, Math.sqrt(1 - (i / 6 - 1) ** 2)]),
};

function roofFrame(ring) {
  const axis = new THREE.Vector2();
  for (let i = 0; i < ring.length; i++) {
    const edge = ring[(i + 1) % ring.length].clone().sub(ring[i]);
    if (edge.lengthSq() > axis.lengthSq()) axis.copy(edge);
  }
  axis.normalize();
  const across = new THREE.Vector2(-axis.y, axis.x);
  const bounds = new THREE.Box2().setFromPoints(ring.map(p => new THREE.Vector2(p.dot(axis), p.dot(across))));
  const c = bounds.getCenter(new THREE.Vector2()), size = bounds.getSize(new THREE.Vector2());
  return {
    along: p => (p.dot(axis) - c.x) / Math.max(0.01, size.x / 2),
    across: p => (p.dot(across) - c.y) / Math.max(0.01, size.y / 2),
    length: size.x, width: size.y, axis,
  };
}

function roofProfile(name, frame) {
  const {along, across, length, width} = frame;
  if (['hipped', 'pyramidal', 'half-hipped', 'mansard'].includes(name)) {
    const end = name === 'pyramidal' ? 1 : Math.max(1, length / Math.max(0.01, width));
    const lift = name === 'half-hipped' ? 0.45 : 0;
    const planes = [p => 1 + across(p), p => 1 - across(p),
      p => lift + end * (1 + along(p)), p => lift + end * (1 - along(p))];
    if (name === 'mansard') {
      const steep = planes.map(fn => p => 2 * fn(p));
      return envelope([...steep, ...planes.map(fn => p => 0.64 + 0.36 * fn(p))]);
    }
    return envelope(planes);
  }
  if (['dome', 'onion', 'conical'].includes(name)) {
    const cuts = [-0.8, -0.55, -0.3, 0, 0.3, 0.55, 0.8];
    return {
      faces: tri => strips(tri, across, cuts).flatMap(piece => strips(piece, along, cuts)),
      level(p) {
        const r = Math.min(1, Math.hypot(along(p), across(p)));
        if (name === 'conical') return 1 - r;
        if (name === 'onion') return (1 - r) ** 1.5;
        return Math.sqrt(1 - r * r);
      },
    };
  }
  const section = crossSections[name];
  if (!section) return {faces: tri => [tri], level: () => 0};
  return {
    faces: tri => strips(tri, across, section.slice(1, -1).map(([v]) => v)),
    level(p) {
      const x = THREE.MathUtils.clamp(across(p), -1, 1);
      const i = section.findIndex(([v], index) => index > 0 && v >= x);
      const [a, h] = section[i - 1], [b, k] = section[i];
      return h + (k - h) * (x - a) / (b - a);
    },
  };
}

function envelope(planes) {
  return {
    faces(triangle) {
      return planes.map(plane => {
        let face = triangle;
        for (const other of planes) {
          if (other !== plane) face = clip(face, p => other(p) - plane(p));
        }
        return face;
      }).filter(face => face.length >= 3);
    },
    level(p) {
      let lowest = Infinity;
      for (const fn of planes) lowest = Math.min(lowest, fn(p));
      return Math.max(0, lowest);
    },
  };
}

// Lossless merge of coplanar irregular-hip cells (REPORT.md sections 24 and 26, docs/FIELDWORK.md). The grid
// cuts each slope band and the plateau into many triangles that lie on one plane and carry one normal; height,
// planar UV and colour are linear there too, so a plane's cells can be drawn as one polygon without changing the
// picture. Triangles whose three vertex samples share a normal and a plane are grouped; each group's boundary
// (edges used by one triangle only) is walked into loops and triangulated again with every boundary vertex kept,
// so the edges the neighbouring groups see are unchanged and no crack opens. A group whose boundary cannot be walked
// into closed loops, or whose new triangles do not cover the same area, keeps its cells.
const signedArea = (a, b, c) => ((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / 2;
function insidePolygon(p, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}
// group: face indices; ids[3f + i]: the vertex id of corner i of face f; points[id]: its point. Walks the group's boundary
// into outer loops with the holes they own ({outers, owned, area, count}), or null to keep the cells.
function walkGroup(group, faces, ids, points, sign) {
  const edges = new Map();                     // directed edge a→b, numbered a * n + b
  const n = points.length;
  let area = 0;
  for (const f of group) {
    for (let i = 0; i < 3; i++) edges.set(ids[3 * f + i] * n + ids[3 * f + (i + 1) % 3], true);
    area += Math.abs(signedArea(...faces[f]));
  }
  const next = new Map();                      // vertex id → outgoing boundary targets
  for (const code of edges.keys()) {
    const a = Math.floor(code / n), b = code - a * n;
    if (a === b || edges.has(b * n + a)) continue;
    const out = next.get(a);
    if (out) out.push(b); else next.set(a, [b]);
  }
  // Walk the boundary into loops. Where the region touches itself at a vertex (cells meeting corner to corner
  // along a stepped edge), the loop takes the outgoing edge that keeps the region's corner closed: the first one
  // turning from the reversed incoming edge against the winding. The loops then touch only at such vertices.
  const angle = (from, to) => Math.atan2(points[to].y - points[from].y, points[to].x - points[from].x);
  const used = new Set();
  const loops = [];
  for (const [startId, targets] of next) {
    for (const firstTarget of targets) {
      if (used.has(startId * n + firstTarget)) continue;
      const loop = [];
      let from = startId, to = firstTarget, closed = false;
      for (let guard = 0; guard <= edges.size; guard++) {
        used.add(from * n + to);
        loop.push(from);
        if (to === startId) { closed = true; break; }
        const options = next.get(to)?.filter(id => !used.has(to * n + id));
        if (!options?.length) return null;
        let choice = options[0];
        if (options.length > 1) {
          const back = angle(to, from);
          const turn = id => {
            let t = sign * (back - angle(to, id));
            while (t <= 0) t += 2 * Math.PI;
            while (t > 2 * Math.PI) t -= 2 * Math.PI;
            return t;
          };
          for (const id of options) if (turn(id) < turn(choice)) choice = id;
        }
        from = to;
        to = choice;
      }
      if (!closed || loop.length < 3) return null;
      loops.push(loop);
    }
  }
  const ringArea = loop => loop.reduce((sum, id, i) => {
    const p = points[id], q = points[loop[(i + 1) % loop.length]];
    return sum + p.x * q.y - q.x * p.y;
  }, 0) / 2;
  const outers = loops.filter(loop => Math.sign(ringArea(loop)) === sign);
  const holes = loops.filter(loop => Math.sign(ringArea(loop)) !== sign);
  const owned = outers.map(() => []);
  for (const hole of holes) {
    const ring = loop => loop.map(id => points[id]);
    const owner = outers.findIndex(outer => insidePolygon(points[hole[0]], ring(outer)) ||
      insidePolygon(points[hole[Math.floor(hole.length / 2)]], ring(outer)));
    if (owner < 0) return null;
    owned[owner].push(hole);
  }
  return {outers, owned, area, count: group.length};
}
// Triangulates a walked group again with its boundary vertices. `skip` (leaf details): vertex ids left out of the loops. Returns
// new faces as triples of vertex ids, or null to keep the cells.
function fillGroup({outers, owned, area, count}, points, sign, skip = null) {
  const out = [];
  let merged = 0;
  const kept = loop => skip ? loop.filter(id => !skip.has(id)) : loop;
  for (let k = 0; k < outers.length; k++) {
    const outer = kept(outers[k]), holes = owned[k].map(kept);
    if (outer.length < 3 || holes.some(hole => hole.length < 3)) return null;
    const all = [outer, ...holes].flat();
    const contour = outer.map(id => points[id].clone()), holeRings = holes.map(loop => loop.map(id => points[id].clone()));
    for (const tri of THREE.ShapeUtils.triangulateShape(contour, holeRings)) {
      let corners = tri.map(i => all[i]);
      const a = signedArea(...corners.map(id => points[id]));
      if (Math.abs(a) < 1e-12) continue;
      if (Math.sign(a) !== sign) corners = [corners[0], corners[2], corners[1]];
      merged += Math.abs(a);
      out.push(corners);
    }
  }
  if (Math.abs(merged - area) > (skip ? 1e-5 : 1e-6) * Math.max(1, area) || out.length >= count) return null;
  return out;
}
const mergeGroup = (group, faces, ids, points, sign) => {
  const walked = walkGroup(group, faces, ids, points, sign);
  return walked && fillGroup(walked, points, sign);
};
// Vertices of walked groups that lie on a straight stretch of every boundary they are on (to 2 um), and on no kept cell. A
// merged plane needs a corner only where its boundary turns; the vertices between were cut by the grid or by neighbouring cells.
function straightVertices(walkedGroups, neededIds, points) {
  const needed = new Set(neededIds), straight = new Set();
  for (const {outers, owned} of walkedGroups) {
    for (const loop of [...outers, ...owned.flat()]) {
      loop.forEach((id, i) => {
        const a = points[loop[(i + loop.length - 1) % loop.length]], p = points[id], b = points[loop[(i + 1) % loop.length]];
        const dx = b.x - a.x, dy = b.y - a.y, length = Math.hypot(dx, dy);
        const between = length > 0 && (p.x - a.x) * dx + (p.y - a.y) * dy > 0 && (p.x - b.x) * dx + (p.y - b.y) * dy < 0;
        if (between && Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / length < 2e-6) straight.add(id); else needed.add(id);
      });
    }
  }
  for (const id of needed) straight.delete(id);
  return straight;
}
// ownSamples (detail exact): a merged corner takes the sample of its own plane's cells (by default the first sample seen at its
// coordinates, which for the full form's samples, one per coordinate, is the same value), and a vertex on a straight stretch of
// every boundary it is on is left out, except the `locked` points (the eave ring's own vertices, which the walls share).
export function mergeCoplanarCells(faces, samples, ownSamples = false, locked = []) {
  if (!faces.length) return {faces, samples};
  const sign = Math.sign(signedArea(...faces[0])) || 1;
  // Vertex ids by coordinates (rounded to 1 µm): grid cuts make a new point object for every face at a vertex.
  const idOf = new Map(), points = [], sampleOf = [];
  const ids = new Int32Array(faces.length * 3);
  faces.forEach((face, f) => face.forEach((p, i) => {
    const key = Math.round(p.x * 1e6) * 1e9 + Math.round(p.y * 1e6);
    let id = idOf.get(key);
    if (id === undefined) { id = points.length; idOf.set(key, id); points.push(p); sampleOf.push(samples[3 * f + i]); }
    ids[3 * f + i] = id;
  }));
  const groups = new Map(), keep = [];
  const r = (v, scale) => Math.round(v * scale);
  faces.forEach((face, f) => {
    const s0 = samples[3 * f], s1 = samples[3 * f + 1], s2 = samples[3 * f + 2], m = s0.normal;
    // Equal up to rounding (1e-9): the samples of one plane differ by ~1e-14 where the nearest-edge offset is not exact.
    const near = o => Math.abs(o.x - m.x) < 1e-9 && Math.abs(o.y - m.y) < 1e-9 && Math.abs(o.z - m.z) < 1e-9;
    if (!near(s1.normal) || !near(s2.normal) || Math.sign(signedArea(...face)) !== sign) { keep.push(f); return; }
    // The plane of the three lifted vertices: height = gx·x + gy·y + c. Cells of one plane share gx, gy and c.
    const [a, b, c] = face;
    const det = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    const gx = ((s1.height - s0.height) * (c.y - a.y) - (s2.height - s0.height) * (b.y - a.y)) / det;
    const gy = ((s2.height - s0.height) * (b.x - a.x) - (s1.height - s0.height) * (c.x - a.x)) / det;
    const key = `${r(m.x, 1e6)},${r(m.y, 1e6)},${r(m.z, 1e6)},${r(gx, 1e6)},${r(gy, 1e6)},${r(s0.height - gx * a.x - gy * a.y, 1e4)}`;
    const group = groups.get(key);
    if (group) group.push(f); else groups.set(key, [f]);
  });
  const outFaces = [], outSamples = [];
  const pushFace = f => { outFaces.push(faces[f]); outSamples.push(samples[3 * f], samples[3 * f + 1], samples[3 * f + 2]); };
  for (const f of keep) pushFace(f);
  // Leaf details walk every group first, so that vertices between corners of a plane can be left out of all its neighbours too.
  const walked = new Map();
  let skip = null;
  if (ownSamples) {
    const cellIds = locked.map(p => idOf.get(Math.round(p.x * 1e6) * 1e9 + Math.round(p.y * 1e6))).filter(id => id !== undefined);
    for (const f of keep) cellIds.push(ids[3 * f], ids[3 * f + 1], ids[3 * f + 2]);
    for (const group of groups.values()) {
      const walk = group.length > 1 ? walkGroup(group, faces, ids, points, sign) : null;
      if (walk) walked.set(group, walk);
      else for (const f of group) cellIds.push(ids[3 * f], ids[3 * f + 1], ids[3 * f + 2]);
    }
    skip = straightVertices(walked.values(), cellIds, points);
  }
  for (const group of groups.values()) {
    const merged = ownSamples ? (walked.has(group) ? fillGroup(walked.get(group), points, sign, skip) : null)
      : group.length > 1 ? mergeGroup(group, faces, ids, points, sign) : null;
    if (!merged) { for (const f of group) pushFace(f); continue; }
    let own = null;
    if (ownSamples) {
      own = new Map();
      for (const f of group) for (let i = 0; i < 3; i++) own.set(ids[3 * f + i], samples[3 * f + i]);
    }
    for (const corners of merged) {
      outFaces.push(corners.map(id => points[id]));
      for (const id of corners) outSamples.push(own ? own.get(id) : sampleOf[id]);
    }
  }
  return {faces: outFaces, samples: outSamples};
}

// Leaf roof detail (opt-in, manifest geometry.roof_detail, info.roofDetail; docs/GEOMETRY-AUDIT.md). Absent or unknown:
// the full form. Only irregular hips are affected, and the eave outline, eave height, rise and hipRun never change.
//   exact: cut along the real boundaries of the height field, one face per plane (see tryExact below).
export const ROOF_DETAILS = ['exact'];

// minGrid (metres): the smallest cell irregular hips are cut on; far HLOD parents pass a coarser one (hlod.js roofGrid).
// mergeCells (on by default): merge coplanar cells (mergeCoplanarCells), lossless; off only to compare.
// detail: a leaf roof detail (ROOF_DETAILS).
// coneTolerance (metres, exact only): how far under a reflex corner's cone the faceted fan may lie.
export function fabricRoof(shape, name, height, {minGrid = 0, mergeCells = true, detail = '', coneTolerance = 0.02} = {}) {
  const contour = shape.extractPoints(1);
  const rings = [contour.shape, ...contour.holes];
  const indices = THREE.ShapeUtils.triangulateShape(rings[0], rings.slice(1));
  const points = rings.flat();
  const frame = roofFrame(rings[0]);
  const rise = name === 'flat' ? 0 : Math.min(height * 0.36, Math.min(frame.width, frame.length) * 0.37, 7.5);
  const profile = roofProfile(name, frame);
  const faces = [], ends = [];
  const edgeKey = (a, b) => a < b ? a + ':' + b : b + ':' + a;
  const boundary = new Set(), edges = [];
  let start = 0;
  for (const ring of rings) {
    ring.forEach((p, i) => {
      const j = (i + 1) % ring.length;
      boundary.add(edgeKey(start + i, start + j));
      edges.push([p, ring[j]]);
    });
    start += ring.length;
  }
  const area = Math.abs(THREE.ShapeUtils.area(rings[0]));
  const irregularHip = name === 'hipped' && (rings.length > 1 || area < 0.74 * frame.length * frame.width);
  // faceSamples (irregular hips only): the hip sample ({height, normal}) of every face vertex, in face order.
  const faceSamples = irregularHip ? [] : null;
  // On bent wings, use distance to the nearest courtyard or street eave.
  // Clip to one common metre grid so neighbouring triangles share the same slopes.
  const grid = Math.max(0.95, minGrid, Math.max(frame.width, frame.length) / 85);
  const exact = irregularHip && detail === 'exact';
  const hipRun = Math.max(1.5, Math.min(7, frame.width * 0.45, frame.length * 0.45));
  function gridStrips(poly, coordinate, span, cell = grid) {
    const values = poly.map(coordinate), step = 2 * cell / span;
    const cuts = [];
    for (let k = Math.floor(Math.min(...values) / step) + 1; k * step < Math.max(...values); k++) {
      cuts.push(k * step);
    }
    return strips(poly, coordinate, cuts);
  }
  // Edge table for hipSample, 9 numbers per eave edge: start, direction, squared length as divided by
  // (0 -> 1) and bounding box.
  const EDGE = 9;
  const edgeData = irregularHip ? new Float64Array(edges.length * EDGE) : null;
  if (irregularHip) {
    edges.forEach(([a, b], k) => {
      const dx = b.x - a.x, dy = b.y - a.y, o = k * EDGE;
      edgeData[o] = a.x; edgeData[o + 1] = a.y; edgeData[o + 2] = dx; edgeData[o + 3] = dy;
      edgeData[o + 4] = dx * dx + dy * dy || 1;
      edgeData[o + 5] = Math.min(a.x, b.x); edgeData[o + 6] = Math.max(a.x, b.x);
      edgeData[o + 7] = Math.min(a.y, b.y); edgeData[o + 8] = Math.max(a.y, b.y);
    });
  }
  // The nearest edge of the previous sample: neighbouring samples usually share it, and its distance
  // bounds the search below.
  let hint = 0;
  // Nearest eave: the first edge (in ring order) with the smallest squared distance. An edge is skipped
  // when the squared distance to its bounding box, shrunk by 1 um per axis, already exceeds a distance
  // that some edge reaches; its exact distance is then larger than the minimum (rounding errors are
  // ~1e-11 m), so it could neither win nor tie and the result is unchanged.
  function hipSample(px, py) {
    let o = hint * EDGE;
    let rx = px - edgeData[o], ry = py - edgeData[o + 1], dx = edgeData[o + 2], dy = edgeData[o + 3];
    let t = Math.max(0, Math.min(1, (rx * dx + ry * dy) / edgeData[o + 4]));
    let x = rx - t * dx, y = ry - t * dy;
    const bound = x * x + y * y;
    let d = Infinity, nx = 0, ny = 0, best = hint, bestRaw = 0;
    for (let k = 0; k * EDGE < edgeData.length; k++) {
      o = k * EDGE;
      const gx = Math.max(edgeData[o + 5] - px, px - edgeData[o + 6]) - 1e-6;
      const gy = Math.max(edgeData[o + 7] - py, py - edgeData[o + 8]) - 1e-6;
      const gap = (gx > 0 ? gx * gx : 0) + (gy > 0 ? gy * gy : 0);
      if (gap > bound || gap > d) continue;
      rx = px - edgeData[o]; ry = py - edgeData[o + 1]; dx = edgeData[o + 2]; dy = edgeData[o + 3];
      const raw = (rx * dx + ry * dy) / edgeData[o + 4];
      t = Math.max(0, Math.min(1, raw));
      x = rx - t * dx; y = ry - t * dy;
      const squared = x * x + y * y;
      if (squared < d) {
        d = squared;
        nx = x;
        ny = y;
        best = k;
        bestRaw = raw;
      }
    }
    hint = best;
    const dist = Math.sqrt(d);
    const slope = dist > 0.001 && dist < hipRun ? rise / (dist * hipRun) : 0;
    const value = {height: rise * Math.min(1, dist / hipRun), normal: new THREE.Vector3(-nx * slope, 1, ny * slope).normalize()};
    // exact only: the nearest eave, and whether the foot of the perpendicular falls inside it (a plane) or beyond its end (a cone).
    if (exact) { value.dist = dist; value.edge = best; value.raw = bestRaw; }
    return value;
  }
  // Memo by exact coordinates: grid cuts create a new point object for every triangle sharing a vertex.
  // A zero coordinate is not memoised, since -0 and 0 are one Map key but can give normals of opposite zero sign.
  const samples = new Map();
  function sample(p) {
    const {x, y} = p;
    if (x === 0 || y === 0) return hipSample(x, y);
    let row = samples.get(x);
    if (!row) samples.set(x, row = new Map());
    let value = row.get(y);
    if (!value) row.set(y, value = hipSample(x, y));
    return value;
  }
  const aboveEave = irregularHip ? p => sample(p).height : p => rise * profile.level(p);
  const surfaceNormal = irregularHip ? p => sample(p).normal : null;
  // Exact detail (detail === 'exact'). The height field is rise * min(1, distance to the nearest eave / hipRun). Where the foot of
  // the perpendicular lies on the eave that is a plane per eave edge (their lower envelope has straight hip lines), the top is the
  // constant `rise`, and around a reflex corner, where the nearest point is the corner itself, the field is a cone. A cell is cut
  // along the lower envelope of the planes found at its probe points (corners, edge midpoints, centroid); a cone is a fan of
  // tangent planes, as many as keep the pyramid within `coneTolerance` below the cone, whose end planes are the corner's two eave
  // planes, so the fan joins them without a step. Every piece is then one plane. The cut is accepted
  // only if the field agrees with it at all probe points of every piece, else the cell is cut again on the next finer
  // lattice (8, 4, 2, 1 times `grid`, nested so neighbours' cuts agree); cells that never pass keep the full form's samples.
  const hip = rise / hipRun, planes = new Map();
  const top = {gx: 0, gy: 0, c: rise, normal: new THREE.Vector3(0, 1, 0)};
  // Within a micrometre of the eave or the top, the height is exactly that (planes are equal to ~1e-9 by canonical()).
  const planeHeight = (plane, p) => {
    const h = plane.gx * p.x + plane.gy * p.y + plane.c;
    return h < 1e-6 ? 0 : h > rise - 1e-6 ? rise : h;
  };
  const rounded = v => Math.round(v * 1e9);
  // Equal planes (collinear eave edges, or the same corner reached from two cells) are one object.
  function canonical(gx, gy, c) {
    const key = `${rounded(gx)},${rounded(gy)},${rounded(c)}`;
    let plane = planes.get(key);
    if (!plane) planes.set(key, plane = {gx, gy, c, normal: new THREE.Vector3(-gx, 1, gy).normalize()});
    return plane;
  }
  // Edge k belongs to ringSpan[k] = [first edge of its ring, edges in it]; its roof side is found once, by a probe 1 mm off it.
  const ringSpan = [], sides = new Map();
  if (exact) for (const ring of rings) for (let i = 0, first = ringSpan.length; i < ring.length; i++) ringSpan.push([first, ring.length]);
  // 0 for a zero-length edge (a duplicated footprint vertex): it has no side, and cells that need it stay sampled.
  function roofSide(k) {
    let side = sides.get(k);
    if (side === undefined) {
      const [a, b] = edges[k], length = a.distanceTo(b);
      if (length < 1e-9) { sides.set(k, 0); return 0; }
      const probe = new THREE.Vector2((a.x + b.x) / 2 - (b.y - a.y) / length * 1e-3, (a.y + b.y) / 2 + (b.x - a.x) / length * 1e-3);
      side = rings.reduce((count, ring) => count + insidePolygon(probe, ring), 0) % 2 ? 1 : -1;
      sides.set(k, side);
    }
    return side;
  }
  function inwardNormal(k) {
    const o = k * EDGE, length = Math.sqrt(edgeData[o + 4]), side = roofSide(k);
    if (!side) return new THREE.Vector2();
    return new THREE.Vector2(-side * edgeData[o + 3] / length, side * edgeData[o + 2] / length);
  }
  const planeOf = k => {
    const n = inwardNormal(k), o = k * EDGE, gx = hip * n.x, gy = hip * n.y;
    return canonical(gx, gy, -(gx * edgeData[o] + gy * edgeData[o + 1]));
  };
  // The planes around the reflex corner between eave edges `before` and `after`: the plane of each edge and, between their inward
  // normals, tangent planes of the cone every 2 acos(1 - tolerance / rise) radians, so the highest of them stays under the cone by
  // at most the tolerance. Null when the corner is not reflex (the roof does not wrap around it).
  const corners = new Map();
  function cornerPlanes(before, after) {
    if (corners.has(after)) return corners.get(after);
    if (!roofSide(before) || !roofSide(after)) return null;
    const [a, v] = edges[before], b = edges[after][1];
    const n1 = inwardNormal(before), n2 = inwardNormal(after);
    const turn = roofSide(before) * ((v.x - a.x) * (b.y - v.y) - (v.y - a.y) * (b.x - v.x));
    let planesOfCorner = null;
    if (turn < 0 && roofSide(before) === roofSide(after)) {
      const angle = Math.atan2(Math.abs(n1.cross(n2)), n1.dot(n2)), direction = Math.sign(n1.cross(n2));
      const steps = Math.max(1, Math.ceil(angle / (2 * Math.acos(Math.max(-1, 1 - coneTolerance / Math.max(rise, 1e-3))))));
      planesOfCorner = [planeOf(before)];
      for (let j = 1; j < steps; j++) {
        const u = n1.clone().rotateAround(new THREE.Vector2(), direction * angle * j / steps);
        planesOfCorner.push(canonical(hip * u.x, hip * u.y, -hip * (u.x * v.x + u.y * v.y)));
      }
      planesOfCorner.push(planeOf(after));
    }
    corners.set(after, planesOfCorner);
    return planesOfCorner;
  }
  const midpoint = (a, b) => new THREE.Vector2((a.x + b.x) / 2, (a.y + b.y) / 2);
  const centroid = poly => poly.reduce((sum, p) => sum.add(p), new THREE.Vector2()).divideScalar(poly.length);
  const polyArea = poly => Math.abs(THREE.ShapeUtils.area(poly));
  const next = (poly, i) => poly[(i + 1) % poly.length];
  // min(pieces, max(composite)): where the pieces' plane is the lower the piece stays; elsewhere the composite's highest plane
  // is the surface. Both sides are convex (half-plane cuts), as in the first case a plane is under a max of planes one at a time.
  function combine(pieces, composite) {
    const out = [];
    const difference = (plane, other, shift = 0) => p => (other.gx - plane.gx) * p.x + (other.gy - plane.gy) * p.y + other.c - plane.c - shift;
    for (const {poly, plane} of pieces) {
      let rest = poly;
      for (const other of composite) {
        const under = clip(rest, difference(plane, other));
        if (under.length >= 3) out.push({poly: under, plane});
        rest = clip(rest, p => -difference(plane, other, 1e-9)(p));
        if (rest.length < 3) break;
      }
      if (rest.length < 3) continue;
      for (const high of composite) {
        let face = rest;
        for (const other of composite) if (other !== high && face.length >= 3) face = clip(face, difference(other, high));
        if (face.length >= 3) out.push({poly: face, plane: high});
      }
    }
    return out.filter(({poly}) => polyArea(poly) >= 1e-9);
  }
  function tryExact(poly, cells) {
    const probes = [...poly, ...poly.map((p, i) => midpoint(p, next(poly, i))), centroid(poly)];
    const single = new Set(), fans = new Map();
    for (const p of probes) {
      const s = sample(p);
      if (s.dist <= 1e-6 || s.dist >= hipRun - 1e-6) continue;
      if (!roofSide(s.edge)) return false;
      if (s.raw >= -1e-9 && s.raw <= 1 + 1e-9) { single.add(planeOf(s.edge)); continue; }
      // Beyond an end of the nearest eave: the roof around the corner there.
      const [first, count] = ringSpan[s.edge];
      const after = s.raw < 0 ? s.edge : first + (s.edge - first + 1) % count;
      const around = cornerPlanes(first + (after - first + count - 1) % count, after);
      if (!around) return false;
      fans.set(after, around);
    }
    if (fans.size > 2) return false;
    for (const fan of fans.values()) for (const plane of fan) single.delete(plane);
    let found = [{poly, plane: top}];
    for (const plane of single) found = combine(found, [plane]);
    for (const fan of fans.values()) found = combine(found, fan);
    const covered = found.reduce((sum, piece) => sum + polyArea(piece.poly), 0);
    if (Math.abs(covered - polyArea(poly)) > 1e-6 * Math.max(1, covered)) return false;
    const limit = fans.size ? coneTolerance + 1e-5 : 1e-5;
    for (const {poly: face, plane} of found) {
      const c = centroid(face);
      for (const p of [...face, ...face.map((q, i) => midpoint(q, next(face, i))), c, ...face.map(q => midpoint(q, c))]) {
        if (Math.abs(planeHeight(plane, p) - sample(p).height) > limit) return false;
      }
    }
    cells.push(...found);
    return true;
  }
  const lattice = (poly, cell) => gridStrips(poly, frame.across, frame.width, cell)
    .flatMap(piece => gridStrips(piece, frame.along, frame.length, cell));
  function exactSplit(poly, level, tested, cells) {
    const pieces = lattice(poly, grid * 2 ** level);
    for (const piece of pieces) {
      if (polyArea(piece) < 1e-9) continue;
      const done = pieces.length === 1 && tested;
      if (!done && tryExact(piece, cells)) continue;
      if (level > 0) exactSplit(piece, level - 1, true, cells);
      else cells.push({poly: piece, plane: null});
    }
  }
  // Cells of different sizes meet at T junctions. Every vertex that lies on another cell's edge is inserted into it
  // (it is on the same plane or on the field, so nothing moves), then each cell is cut into n - 2 triangles by ear clipping,
  // which keeps collinear vertices as corners.
  function exactFaces(cells) {
    const size = 2 * grid, buckets = new Map();
    // Buckets of 2 grid cells; a clash of two numeric keys only adds candidates, which the distance test below rejects.
    const bucketKey = (gx, gy) => gx * 65599 + gy;
    const seen = new Set();
    for (const {poly} of cells) for (const p of poly) {
      const key = `${rounded(p.x)},${rounded(p.y)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const bucket = bucketKey(Math.floor(p.x / size), Math.floor(p.y / size));
      if (buckets.has(bucket)) buckets.get(bucket).push(p); else buckets.set(bucket, [p]);
    }
    const eps = 1e-6;
    function withJunctions(corners) {
      // A clipped cell can repeat a corner it was cut at (to within rounding); a repeated point has no edge and would stall the ear clipping.
      const poly = corners.filter((p, i) => Math.hypot(p.x - corners[(i + corners.length - 1) % corners.length].x,
        p.y - corners[(i + corners.length - 1) % corners.length].y) > 1e-6);
      const result = [];
      poly.forEach((a, i) => {
        const b = next(poly, i), dx = b.x - a.x, dy = b.y - a.y, length2 = dx * dx + dy * dy;
        result.push(a);
        if (length2 < 4 * eps * eps) return;
        const on = [], x1 = Math.floor((Math.max(a.x, b.x) + eps) / size), y1 = Math.floor((Math.max(a.y, b.y) + eps) / size);
        for (let gx = Math.floor((Math.min(a.x, b.x) - eps) / size); gx <= x1; gx++) {
          for (let gy = Math.floor((Math.min(a.y, b.y) - eps) / size); gy <= y1; gy++) {
            const bucket = buckets.get(bucketKey(gx, gy));
            if (!bucket) continue;
            for (const q of bucket) {
              const t = ((q.x - a.x) * dx + (q.y - a.y) * dy) / length2;
              if (t <= 0 || t >= 1) continue;
              const ox = q.x - a.x - t * dx, oy = q.y - a.y - t * dy;
              if (ox * ox + oy * oy > eps * eps) continue;
              const ax = q.x - a.x, ay = q.y - a.y, bx = q.x - b.x, by = q.y - b.y;
              if (ax * ax + ay * ay < 4 * eps * eps || bx * bx + by * by < 4 * eps * eps) continue;
              on.push([t, q]);
            }
          }
        }
        if (on.length > 1) on.sort((m, n) => m[0] - n[0]);
        for (const [, q] of on) {
          const last = result[result.length - 1];
          if ((q.x - last.x) ** 2 + (q.y - last.y) ** 2 >= 4 * eps * eps) result.push(q);
        }
      });
      return result;
    }
    for (const {poly, plane, sign} of cells) {
      const ring = withJunctions(poly), order = ring.map((_, i) => i);
      const triangles = [];
      const orient = (i, j, k) => signedArea(ring[i], ring[j], ring[k]) * sign;
      let left = polyArea(ring);
      while (order.length > 3) {
        // The widest ear whose removal leaves a polygon with area: a leftover of collinear vertices would drop them.
        let pick = -1, widest = 1e-12;
        for (let i = 0; i < order.length; i++) {
          const area = orient(order[(i + order.length - 1) % order.length], order[i], order[(i + 1) % order.length]);
          if (area > widest && left - area > 1e-9) { widest = area; pick = i; }
        }
        if (pick < 0) break;
        triangles.push([order[(pick + order.length - 1) % order.length], order[pick], order[(pick + 1) % order.length]]);
        order.splice(pick, 1);
        left -= widest;
      }
      if (order.length === 3 && orient(...order) > 1e-12) triangles.push([...order]);
      for (const triangle of triangles) {
        // Ear clipping keeps the winding of the cell, whichever way the footprint triangle was wound.
        const [a, b, c] = triangle.map(i => ring[i]);
        faces.push([a, b, c]);
        for (const p of [a, b, c]) faceSamples.push(plane ? {height: planeHeight(plane, p), normal: plane.normal} : sample(p));
      }
    }
  }
  let interior = null;
  let clearance = 0;
  const cells = [];
  for (const ids of indices) {
    const tri = ids.map(i => points[i]);
    const [a, b, c] = tri;
    const ab = a.distanceTo(b), bc = b.distanceTo(c), ca = c.distanceTo(a);
    const perimeter = ab + bc + ca;
    const radius = Math.abs((b.x-a.x)*(c.y-a.y) - (b.y-a.y)*(c.x-a.x)) / perimeter;
    if (radius > clearance) {
      clearance = radius;
      interior = a.clone().multiplyScalar(bc).addScaledVector(b, ca).addScaledVector(c, ab).divideScalar(perimeter);
    }
    if (exact) {
      const before = cells.length;
      exactSplit(tri, 3, false, cells);
      const sign = Math.sign(signedArea(a, b, c)) || 1;
      for (let i = before; i < cells.length; i++) cells[i].sign = sign;
      continue;
    }
    const pieces = irregularHip
      ? gridStrips(tri, frame.across, frame.width).flatMap(piece => gridStrips(piece, frame.along, frame.length))
      : profile.faces(tri);
    for (const face of pieces) {
      if (irregularHip) {
        const values = face.map(sample);
        for (let i = 2; i < face.length; i++) {
          faces.push([face[0], face[i - 1], face[i]]);
          faceSamples.push(values[0], values[i - 1], values[i]);
        }
        continue;
      }
      for (let i = 2; i < face.length; i++) faces.push([face[0], face[i - 1], face[i]]);
      if (!rise) continue;
      for (let i = 0; i < 3; i++) {
        const j = (i + 1) % 3;
        if (!boundary.has(edgeKey(ids[i], ids[j]))) continue;
        const a = tri[i], b = tri[j];
        const onEdge = p => Math.abs((b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x)) < 1e-6;
        face.forEach((p, k) => {
          const q = face[(k + 1) % face.length];
          if (onEdge(p) && onEdge(q) && p.distanceToSquared(q) > 1e-10) ends.push([p, q]);
        });
      }
    }
  }
  if (exact) exactFaces(cells);
  if (irregularHip && mergeCells) {
    const merged = mergeCoplanarCells(faces, faceSamples, exact, rings.flat());
    faces.length = 0;
    for (const face of merged.faces) faces.push(face);
    faceSamples.length = 0;
    for (const value of merged.samples) faceSamples.push(value);
  }
  // `exact` drops zero-area triangles (a clipped corner repeats a point; the merge emits collinear ones to carry the boundary
  // vertices, which lie on a straight edge of one plane anyway). The full form keeps them for bit-identical output.
  if (exact) {
    let kept = 0;
    faces.forEach((face, f) => {
      if (polyArea(face) < 1e-6) return;
      faces[kept] = face;
      for (let k = 0; k < 3; k++) faceSamples[3 * kept + k] = faceSamples[3 * f + k];
      kept++;
    });
    faces.length = kept;
    faceSamples.length = 3 * kept;
  }
  return {rings, faces, faceSamples, ends, rise, axis: frame.axis, aboveEave, surfaceNormal, interior, clearance};
}
