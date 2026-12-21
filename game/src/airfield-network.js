// SPDX-License-Identifier: GPL-3.0-or-later
// The airfield network of the scene (harness/airfield_network.py, docs/SCENES.md "Airfield network"): routing over the taxi
// graph of an airfield, its stands, holding positions and runway exits, and the pose of an aircraft along a route.
//
// The rules are those of `Network` in the harness, and tests/fixtures/airfield-network-vectors.json (read by both test suites)
// keeps the two equal.
//
// FRAME. The block holds coordinates in its own frame (x east, z south, metres from `block.origin`), which is not the game's
// world: the world is the city frame of the manifest minus the bounding-box centre. Pass `{frame}` (the scene frame of the game,
// `streaming.sceneFrame`) or `{project: ([lon, lat]) => [x, z]}` and every point this module returns - route points, `poseAt`,
// stand stops, runway ends, exits, holds, nodes - is in game world metres: the block is converted once, at load. Without
// either option the frame is the block's own (what the shared test vectors use). Read stands, holds, exits and runways from
// the network (`network.stands` ...), never from the raw block.
//
// - Shortest path by length over directed edges, with a turn limit at a node (a Y junction taken backwards is not driven; the
//   limit does not apply onto or off a stand's lead-in) and penalties: a runway edge costs RUNWAY_PENALTY_M more, so a runway is
//   a taxi route only where nothing else connects (the route is then flagged `backtrack`), crossing a runway on taxiways costs
//   CROSSING_PENALTY_M more (flagged `crossesRunway`), and another stand's lead-in costs LEAD_IN_PENALTY_M more.
// - No allocation per search beyond the result: the work arrays are made once. Routes (and failures, with their reason) are
//   cached by their two nodes.
// - `poseAt` follows the route with its corners rounded by arcs of MIN_TURN_RADIUS_M (less where the legs are short), so the
//   heading turns at a bounded rate, and reads the heading from the chord 2 x HEADING_WINDOW_M long around the point.
//
// The debug view (airfield-network-debug.js) is the only importer besides tests: the normal entry never loads this file.

export const RUNWAY_PENALTY_M = 100000;
export const LEAD_IN_PENALTY_M = 10000;
export const CROSSING_PENALTY_M = 3000;
export const MAX_TURN_DEG = 135;
export const TURN_CHORD_M = 3;
export const HEADING_WINDOW_M = 2;
export const MIN_TURN_RADIUS_M = 10;
export const FILLET_MIN_DEG = 20;
export const FILLET_MAX_DEG = 170;
export const FILLET_STEP_DEG = 10;

export const KINDS = ['taxiway', 'taxilane', 'lead_in', 'runway'];
export const STATUSES = ['Observed', 'Derived', 'Estimated', 'Synthetic'];
const ENCODING = 'p1';
const METRES_LON_EQUATOR = 111320, METRES_LAT = 111132;

const KIND_RUNWAY = 1, KIND_LEAD_IN = 2;
const BACKTRACK = 1, CROSSES = 2;
const bearing = (dx, dz) => (Math.atan2(dx, -dz) * 180 / Math.PI + 360) % 360;
const angleBetween = (a, b) => Math.abs((a - b + 540) % 360 - 180);
const round2 = v => Math.round(v * 100) / 100 + 0;
const lengthOf = flat => {
  let sum = 0;
  for (let i = 2; i < flat.length; i += 2) sum += Math.sqrt((flat[i] - flat[i - 2]) ** 2 + (flat[i + 1] - flat[i - 1]) ** 2);
  return round2(sum);
};

// ------------------------------------------------------------------------------------------------ the shipped encoding

function table(packed, key, where) {
  const t = packed[key];
  if (!t || !Array.isArray(t.cols) || !Array.isArray(t.rows)) throw new Error(`${where}: ${key} must be {cols, rows}`);
  t.rows.forEach((row, n) => {
    if (!Array.isArray(row) || row.length < t.cols.length) throw new Error(`${where}: ${key} row ${n} has fewer values than the ${t.cols.length} columns`);
  });
  return t.rows.map(row => Object.fromEntries(t.cols.map((c, i) => [c, row[i]])));
}

// The expanded record of a packed airfield (the inverse of the harness's pack_airfield): nodes [[x, z]], edges
// [a, b, kind, name, length_m, oneway, flat inner shape, src], stands, holds and exits as objects. Block frame.
export function unpackAirfield(packed) {
  const where = `airfield_network ${JSON.stringify(packed?.id)}`;
  if (!packed || packed.enc !== ENCODING) throw new Error(`${where}: not a packed airfield (enc '${ENCODING}' expected)`);
  for (const key of ['runways', 'names', 'nodes', 'edges']) if (!Array.isArray(packed[key])) throw new Error(`${where}: ${key} must be a list`);
  if (packed.nodes.length % 2) throw new Error(`${where}: nodes must hold two integers per node`);
  const nodes = [];
  let px = 0, pz = 0;
  for (let i = 0; i < packed.nodes.length; i += 2) {
    px += packed.nodes[i]; pz += packed.nodes[i + 1];
    nodes.push([px / 100, pz / 100]);
  }
  const edges = packed.edges.map((row, n) => {
    if (!Array.isArray(row) || row.length < 5 || (row.length - 5) % 2) throw new Error(`${where}: edge ${n} is not [a, b, kind, name, oneway, dx, dz, ...]`);
    const [a, b, kind, nm, oneway] = row;
    if (!(a >= 0 && a < nodes.length && b >= 0 && b < nodes.length) || a === b) throw new Error(`${where}: edge ${n} joins nodes ${a} and ${b} of ${nodes.length}`);
    if (!(kind >= 0 && kind < KINDS.length) || !(nm >= 0 && nm < packed.names.length)) throw new Error(`${where}: edge ${n} has kind ${kind} or name ${nm} out of range`);
    const flat = [nodes[a][0], nodes[a][1]];
    let kx = 0, kz = 0;
    for (let i = 5; i < row.length; i += 2) {
      kx += row[i]; kz += row[i + 1];
      flat.push(round2(nodes[a][0] + kx / 10), round2(nodes[a][1] + kz / 10));
    }
    flat.push(nodes[b][0], nodes[b][1]);
    return [a, b, KINDS[kind], packed.names[nm], lengthOf(flat), oneway, flat.slice(2, -2), packed.srcs ? packed.srcs[packed.edge_src[n]] : ''];
  });
  const aprons = packed.aprons ?? [];
  const status = (v, d = 3) => STATUSES[v ?? d];
  const stands = table(packed, 'stands', where).map(d => ({
    id: d.id, ref: d.ref, stop: [d.x, d.z], heading_deg: d.heading_deg, size_class: d.size_class, bridge: !!d.bridge,
    apron: d.apron >= 0 ? aprons[d.apron] ?? null : null, status: status(d.status), node: d.node, lead: d.lead >= 0 ? d.lead : null,
    connected: !!d.connected, heading_ok: d.heading_ok === undefined ? true : !!d.heading_ok,
    heading_status: status(d.heading_status), size_status: status(d.size_status), lead_status: status(d.lead_status),
  }));
  const holds = table(packed, 'holds', where).map(d => ({
    id: d.id, node: d.node, runway: d.runway, end: d.end, ref: d.ref, distance_m: d.distance_m, status: status(d.status), full_length: !!d.full_length,
  }));
  const exits = table(packed, 'exits', where).map(d => ({
    id: d.id, node: d.node, runway: d.runway, end: d.end, ref: d.ref, distance_m: d.distance_m, kind: d.kind, usable: !!d.usable,
    angle_deg: d.angle_deg, reach: d.reach ?? 0, clear: d.clear ?? 0,
  }));
  for (const [key, rows] of [['stand', stands], ['hold', holds], ['exit', exits]]) {
    rows.forEach(r => { if (!(r.node >= 0 && r.node < nodes.length)) throw new Error(`${where}: ${key} ${JSON.stringify(r.id)} has node ${r.node} of ${nodes.length}`); });
  }
  const rec = {id: packed.id, id_source: packed.id_source ?? null, runways: JSON.parse(JSON.stringify(packed.runways)), stands, nodes, edges, holds, exits};
  if (packed.name) rec.name = packed.name;
  return rec;
}

// The record with every position converted by `world(x, z) -> [x, z]` (edge lengths recomputed from the converted shapes).
function convertRecord(rec, world) {
  const move = p => world(p[0], p[1]);
  const nodes = rec.nodes.map(move);
  const edges = rec.edges.map(e => {
    const flat = [];
    for (let i = 0; i < e[6].length; i += 2) flat.push(...world(e[6][i], e[6][i + 1]));
    const full = [...nodes[e[0]], ...flat, ...nodes[e[1]]];
    return [e[0], e[1], e[2], e[3], lengthOf(full), e[5], flat, e[7]];
  });
  const runways = rec.runways.map(r => ({...r, ends: r.ends.map(end => ({...end, threshold: move(end.threshold), end: move(end.end)}))}));
  return {...rec, nodes, edges, runways, stands: rec.stands.map(s => ({...s, stop: move(s.stop)}))};
}

// A function (x, z) of the block's frame to the world, from `{frame}` or `{project}` (lon/lat -> [x, z]); null for the identity.
export function worldOf(block, {frame, project} = {}) {
  const toWorld = project ?? (frame ? point => frame.project(point) : null);
  if (!toWorld) return null;
  const [lon0, lat0] = block.origin;
  const metresLon = METRES_LON_EQUATOR * Math.cos(lat0 * Math.PI / 180);
  return (x, z) => toWorld([lon0 + x / metresLon, lat0 - z / METRES_LAT]);
}

// The ids of the airfields of a block.
export const airfieldIds = block => (block?.airfields ?? []).map(f => f.id);

// ------------------------------------------------------------------------------------------------------------------ poses

// Heading of a polyline (flat x,z pairs) at its start (or end) over TURN_CHORD_M, in the direction of travel.
function chordHeading(flat, atStart) {
  const n = flat.length / 2;
  const at = atStart ? i => i : i => n - 1 - i;
  let run = 0;
  const ox = flat[2 * at(0)], oz = flat[2 * at(0) + 1];
  let tx = flat[2 * at(n - 1)], tz = flat[2 * at(n - 1) + 1];
  for (let i = 0; i < n - 1; i++) {
    const px = flat[2 * at(i)], pz = flat[2 * at(i) + 1], qx = flat[2 * at(i + 1)], qz = flat[2 * at(i + 1) + 1];
    const step = Math.hypot(qx - px, qz - pz);
    if (run + step >= TURN_CHORD_M && step > 0) {
      const t = (TURN_CHORD_M - run) / step;
      tx = px + (qx - px) * t; tz = pz + (qz - pz) * t;
      break;
    }
    run += step;
  }
  let dx = tx - ox, dz = tz - oz;
  if (!atStart) { dx = -dx; dz = -dz; }
  return dx || dz ? bearing(dx, dz) : 0;
}

// The polyline (array of [x, z]) with each corner of more than FILLET_MIN_DEG rounded by an arc of radius MIN_TURN_RADIUS_M, or
// less where the legs are short (a fillet takes at most half of each leg beside it); a turn of more than FILLET_MAX_DEG (a
// hairpin) is left as a corner. The same as `_fillets` of the harness.
function fillets(flat) {
  const pts = [[flat[0], flat[1]]];
  for (let i = 2; i < flat.length; i += 2) {
    const last = pts[pts.length - 1];
    if (Math.hypot(flat[i] - last[0], flat[i + 1] - last[1]) > 1e-9) pts.push([flat[i], flat[i + 1]]);
  }
  if (pts.length < 3) return pts;
  const legs = [];
  for (let i = 0; i < pts.length - 1; i++) legs.push(Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]));
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1], b = pts[i], c = pts[i + 1];
    const u = [(b[0] - a[0]) / legs[i - 1], (b[1] - a[1]) / legs[i - 1]];
    const v = [(c[0] - b[0]) / legs[i], (c[1] - b[1]) / legs[i]];
    const cross = u[0] * v[1] - u[1] * v[0];
    const theta = Math.atan2(Math.abs(cross), u[0] * v[0] + u[1] * v[1]);
    const deg = theta * 180 / Math.PI;
    if (deg < FILLET_MIN_DEG || deg > FILLET_MAX_DEG) { out.push(b); continue; }
    const tangent = Math.tan(theta / 2);
    const radius = Math.min(MIN_TURN_RADIUS_M, 0.5 * Math.min(legs[i - 1], legs[i]) / tangent);
    const t = radius * tangent;
    const p1 = [b[0] - u[0] * t, b[1] - u[1] * t];
    const sign = cross > 0 ? 1 : -1;
    const centre = [p1[0] - u[1] * radius * sign, p1[1] + u[0] * radius * sign];
    const start = Math.atan2(p1[1] - centre[1], p1[0] - centre[0]);
    const steps = Math.max(2, Math.ceil(deg / FILLET_STEP_DEG));
    for (let k = 0; k <= steps; k++) {
      const ang = start + sign * theta * k / steps;
      out.push([centre[0] + radius * Math.cos(ang), centre[1] + radius * Math.sin(ang)]);
    }
  }
  out.push(pts[pts.length - 1]);
  return out;
}

// The rounded path of a route or path, made once and kept on it: {pts, cum, raw}.
function smooth(route) {
  if (route.smooth) return route.smooth;
  const flat = route.flat ?? route.points;
  const pts = fillets(flat);
  const cum = new Float64Array(pts.length);
  for (let i = 1; i < pts.length; i++) cum[i] = cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  let raw = 0;
  for (let i = 2; i < flat.length; i += 2) raw += Math.hypot(flat[i] - flat[i - 2], flat[i + 1] - flat[i - 1]);
  route.smooth = {pts, cum, raw};
  return route.smooth;
}

function positionAt(pts, cum, d, out) {
  const n = cum.length;
  if (n === 1) { out[0] = pts[0][0]; out[1] = pts[0][1]; return; }
  d = Math.min(Math.max(d, 0), cum[n - 1]);
  let lo = 1, hi = n - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (cum[mid] >= d) hi = mid; else lo = mid + 1; }
  const span = cum[lo] - cum[lo - 1], t = span === 0 ? 0 : (d - cum[lo - 1]) / span;
  out[0] = pts[lo - 1][0] + (pts[lo][0] - pts[lo - 1][0]) * t;
  out[1] = pts[lo - 1][1] + (pts[lo][1] - pts[lo - 1][1]) * t;
}

const scratchA = [0, 0], scratchB = [0, 0];

// Position and heading at `distance` metres along a route or a push-back path: {x, z, heading}, written into `out`. The
// distance is clamped to 0 and the route length; NaN throws a RangeError (a NaN pose would move an aircraft off the map).
export function poseAt(route, distance, out = {x: 0, z: 0, heading: 0}) {
  if (Number.isNaN(distance)) throw new RangeError('poseAt: the distance is NaN');
  const {pts, cum, raw} = smooth(route);
  const total = cum[cum.length - 1];
  const d = Math.min(Math.max(distance, 0), raw) * (raw > 0 ? total / raw : 0);
  positionAt(pts, cum, d, scratchA);
  out.x = scratchA[0]; out.z = scratchA[1];
  positionAt(pts, cum, d - HEADING_WINDOW_M, scratchA);
  positionAt(pts, cum, d + HEADING_WINDOW_M, scratchB);
  const dx = scratchB[0] - scratchA[0], dz = scratchB[1] - scratchA[1];
  out.heading = dx || dz ? bearing(dx, dz) : 0;
  return out;
}

function makePath(flat) {
  return {points: Float32Array.from(flat), flat: Float64Array.from(flat)};
}

// ----------------------------------------------------------------------------------------------------------------- network

// The network of one airfield of a block (the first, or `{airfield: id}`), in the block's frame or, with `{frame}` or `{project}`,
// in game world metres (see the top of this file).
export function createAirfieldNetwork(block, options = {}) {
  const packedFields = block?.airfields ?? [];
  const packed = options.airfield ? packedFields.find(f => f.id === options.airfield) : packedFields[0];
  if (!packed) throw new Error(`airfield network: no airfield${options.airfield ? ` ${options.airfield}` : ''} in the block`);
  let data = unpackAirfield(packed);
  const world = worldOf(block, options);
  if (world) data = convertRecord(data, world);
  const nodes = data.nodes, edges = data.edges, N = nodes.length;
  const standById = new Map(data.stands.map(s => [s.id, s]));
  const holdById = new Map(data.holds.map(h => [h.id, h]));
  const exitById = new Map(data.exits.map(x => [x.id, x]));

  // Directed arcs: edge i forwards (a to b), and backwards unless one-way. Shapes include the two nodes.
  const shapes = edges.map(e => [...nodes[e[0]], ...e[6], ...nodes[e[1]]]);
  const reversed = flat => { const out = new Array(flat.length); const n = flat.length / 2; for (let i = 0; i < n; i++) { out[2 * i] = flat[2 * (n - 1 - i)]; out[2 * i + 1] = flat[2 * (n - 1 - i) + 1]; } return out; };
  const arcEdge = [], arcDir = [], arcFrom = [], arcTo = [], arcLen = [], arcKind = [], hStart = [], hEnd = [];
  const onRunway = new Uint8Array(N);
  edges.forEach((e, i) => {
    if (e[2] === 'runway') { onRunway[e[0]] = 1; onRunway[e[1]] = 1; }
    for (const dir of e[5] ? [0] : [0, 1]) {
      const flat = dir === 0 ? shapes[i] : reversed(shapes[i]);
      arcEdge.push(i); arcDir.push(dir);
      arcFrom.push(dir === 0 ? e[0] : e[1]); arcTo.push(dir === 0 ? e[1] : e[0]);
      arcLen.push(e[4]); arcKind.push(e[2] === 'runway' ? KIND_RUNWAY : e[2] === 'lead_in' ? KIND_LEAD_IN : 0);
      hStart.push(chordHeading(flat, true)); hEnd.push(chordHeading(flat, false));
    }
  });
  const A = arcEdge.length;
  const outStart = new Int32Array(N + 1), outList = new Int32Array(A);
  for (let a = 0; a < A; a++) outStart[arcFrom[a] + 1]++;
  for (let n = 0; n < N; n++) outStart[n + 1] += outStart[n];
  const fill = outStart.slice(0, N);
  for (let a = 0; a < A; a++) outList[fill[arcFrom[a]]++] = a;
  // Parts of the network, for the reason of a failed route.
  const comp = new Int32Array(N);
  for (let n = 0; n < N; n++) comp[n] = n;
  const find = i => { while (comp[i] !== i) { comp[i] = comp[comp[i]]; i = comp[i]; } return i; };
  for (const e of edges) { const ra = find(e[0]), rb = find(e[1]); if (ra !== rb) comp[Math.max(ra, rb)] = Math.min(ra, rb); }
  for (let n = 0; n < N; n++) comp[n] = find(n);

  // Work arrays, made once.
  const best = new Float64Array(A), prev = new Int32Array(A), flags = new Uint8Array(A);
  let heapCost = new Float64Array(Math.max(64, 4 * A)), heapArc = new Int32Array(Math.max(64, 4 * A)), heapSize = 0;
  const less = (i, j) => heapCost[i] < heapCost[j] || (heapCost[i] === heapCost[j] && heapArc[i] < heapArc[j]);
  const swap = (i, j) => {
    const c = heapCost[i], a = heapArc[i];
    heapCost[i] = heapCost[j]; heapArc[i] = heapArc[j]; heapCost[j] = c; heapArc[j] = a;
  };
  function push(cost, arc) {
    if (heapSize === heapCost.length) {
      const c = new Float64Array(heapSize * 2), a = new Int32Array(heapSize * 2);
      c.set(heapCost); a.set(heapArc); heapCost = c; heapArc = a;
    }
    let i = heapSize++;
    heapCost[i] = cost; heapArc[i] = arc;
    while (i > 0) { const p = (i - 1) >> 1; if (!less(i, p)) break; swap(i, p); i = p; }
  }
  function pop() {
    const cost = heapCost[0], arc = heapArc[0];
    heapSize--;
    if (heapSize > 0) {
      heapCost[0] = heapCost[heapSize]; heapArc[0] = heapArc[heapSize];
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < heapSize && less(l, m)) m = l;
        if (r < heapSize && less(r, m)) m = r;
        if (m === i) break;
        swap(i, m); i = m;
      }
    }
    popped.cost = cost; popped.arc = arc;
  }
  const popped = {cost: 0, arc: 0};

  const cache = new Map();
  const network = {
    id: data.id, data, field: data, nodes, edges, reason: '',
    runways: data.runways, stands: data.stands, holds: data.holds, exits: data.exits,
    stand: id => standById.get(id) ?? null,
    hold: id => holdById.get(id) ?? null,
    exit: id => exitById.get(id) ?? null,
  };

  // A node from a stand id, a number, or {stand|hold|exit|node}; sets network.reason and returns -1 when it cannot.
  function nodeOf(spec) {
    if (typeof spec === 'string') spec = {stand: spec};
    else if (Number.isInteger(spec)) spec = {node: spec};
    if (!spec || typeof spec !== 'object') return fail(`cannot read ${JSON.stringify(spec)} as a stand, hold, exit or node`);
    if ('stand' in spec) {
      const s = standById.get(spec.stand);
      return s ? s.node : fail(`unknown stand ${JSON.stringify(spec.stand)}`);
    }
    for (const [key, rows, byId] of [['hold', data.holds, holdById], ['exit', data.exits, exitById]]) {
      if (!(key in spec)) continue;
      const v = spec[key];
      if (v && typeof v === 'object') return v.node === undefined ? fail(`${key} has no node`) : v.node;
      if (typeof v === 'string') { const found = byId.get(v); return found ? found.node : fail(`unknown ${key} ${JSON.stringify(v)}`); }
      return Number.isInteger(v) && v >= 0 && v < rows.length ? rows[v].node : fail(`unknown ${key} ${JSON.stringify(v)}`);
    }
    if ('node' in spec) return Number.isInteger(spec.node) && spec.node >= 0 && spec.node < N ? spec.node : fail(`unknown node ${JSON.stringify(spec.node)}`);
    return fail(`cannot read ${JSON.stringify(spec)} as a stand, hold, exit or node`);
  }
  function fail(reason) { network.reason = reason; return -1; }

  const costOf = (a, source, goal) => {
    let c = arcLen[a];
    if (arcKind[a] === KIND_RUNWAY) c += RUNWAY_PENALTY_M;
    else if (arcKind[a] === KIND_LEAD_IN && arcFrom[a] !== source && arcFrom[a] !== goal && arcTo[a] !== source && arcTo[a] !== goal) c += LEAD_IN_PENALTY_M;
    return c;
  };
  // Whether an aircraft that drove arc a may drive arc b next: any turn onto or off a lead-in, else up to MAX_TURN_DEG.
  const turnOk = (a, b) => arcKind[a] === KIND_LEAD_IN || arcKind[b] === KIND_LEAD_IN || angleBetween(hEnd[a], hStart[b]) <= MAX_TURN_DEG;

  function search(source, goal) {
    network.reason = '';
    if (source === goal) {
      const [x, z] = nodes[source];
      return {points: Float32Array.of(x, z, x, z), flat: Float64Array.of(x, z, x, z), length: 0, edges: new Int32Array(0), nodes: Int32Array.of(source), backtrack: false, crossesRunway: false};
    }
    if (comp[source] !== comp[goal]) { network.reason = `no route: node ${source} and node ${goal} are in separate parts of the network`; return null; }
    best.fill(Infinity); prev.fill(-2); heapSize = 0;
    for (let k = outStart[source]; k < outStart[source + 1]; k++) {
      const a = outList[k], c = costOf(a, source, goal);
      best[a] = c; prev[a] = -1; flags[a] = arcKind[a] === KIND_RUNWAY ? BACKTRACK : 0; push(c, a);
    }
    let found = -1;
    while (heapSize > 0) {
      pop();
      const cost = popped.cost, a = popped.arc;
      if (cost > best[a]) continue;
      if (arcTo[a] === goal) { found = a; break; }
      const at = arcTo[a];
      for (let k = outStart[at]; k < outStart[at + 1]; k++) {
        const b = outList[k];
        if (arcEdge[b] === arcEdge[a] && arcDir[b] === 1 - arcDir[a]) continue;
        if (!turnOk(a, b)) continue;
        let total = cost + costOf(b, source, goal), f = flags[a];
        if (arcKind[b] === KIND_RUNWAY) f |= BACKTRACK;
        else if (onRunway[at] && arcKind[a] !== KIND_RUNWAY) { total += CROSSING_PENALTY_M; f |= CROSSES; }
        if (total < best[b]) { best[b] = total; prev[b] = a; flags[b] = f; push(total, b); }
      }
    }
    if (found < 0) { network.reason = `no route: node ${goal} cannot be reached from node ${source} within the turn limit of ${MAX_TURN_DEG} degrees`; return null; }
    const chain = [];
    for (let a = found; a !== -1; a = prev[a]) chain.push(a);
    chain.reverse();
    const flat = [];
    const edgeList = new Int32Array(chain.length), nodeList = new Int32Array(chain.length + 1);
    nodeList[0] = source;
    let length = 0;
    chain.forEach((a, k) => {
      const shape = arcDir[a] === 0 ? shapes[arcEdge[a]] : reversed(shapes[arcEdge[a]]);
      for (let i = k === 0 ? 0 : 2; i < shape.length; i++) flat.push(shape[i]);
      length += edges[arcEdge[a]][4];
      edgeList[k] = arcEdge[a]; nodeList[k + 1] = arcTo[a];
    });
    return {...makePath(flat), length: Math.round(length * 100) / 100, edges: edgeList, nodes: nodeList,
      backtrack: !!(flags[found] & BACKTRACK), crossesRunway: !!(flags[found] & CROSSES)};
  }

  // The shortest taxi route: {points: Float32Array of x,z pairs, length, edges, nodes, backtrack, crossesRunway}, or null with the
  // reason in `network.reason`. The same query gives the same (cached) object, and a failed one the same reason. A route from a
  // node to itself has length 0 and two equal points.
  network.route = (from, to) => {
    const source = nodeOf(from);
    if (source < 0) return null;
    const goal = nodeOf(to);
    if (goal < 0) return null;
    const key = source * N + goal;
    const hit = cache.get(key);
    if (hit) { network.reason = hit.reason; return hit.route; }
    const route = search(source, goal);
    if (cache.size > 2048) cache.clear();
    cache.set(key, {route, reason: network.reason});
    return route;
  };

  const endOf = (runwayId, end) => {
    const runway = data.runways.find(r => r.id === runwayId);
    if (!runway) return null;
    const found = runway.ends.find((e, i) => end === e.designator || end === i);
    return found ? found.designator : null;
  };

  // The exits of a landing on `end` (a designator or 0, 1) of a runway, nearest the threshold first; unusable ones with all.
  network.exitsFor = (runwayId, end, {all = false} = {}) => {
    const designator = endOf(runwayId, end);
    return designator === null ? [] : data.exits.filter(x => x.runway === runwayId && x.end === designator && (all || x.usable));
  };

  // The holding position for a departure from `end`: of the holds that protect it and (with `fromStandId`) can be routed to from that
  // stand, the one with the lowest `distance_m`: the full-length departure. With `{intersection: true}` the one with the shortest
  // route from the stand instead. null (with a reason) when there is none.
  network.holdFor = (runwayId, end, fromStandId, {intersection = false} = {}) => {
    const designator = endOf(runwayId, end);
    if (designator === null) { network.reason = `unknown runway end ${JSON.stringify(runwayId)} ${JSON.stringify(end)}`; return null; }
    const holds = data.holds.filter(h => h.runway === runwayId && h.end === designator)
      .sort((a, b) => a.distance_m - b.distance_m || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (!holds.length) { network.reason = `no holding position for runway ${designator} (${runwayId})`; return null; }
    if (fromStandId === undefined || fromStandId === null) return holds[0];
    let pick = null;
    for (const h of holds) {
      const r = network.route({stand: fromStandId}, {hold: h});
      if (!r) continue;
      const rank = intersection ? r.length : 0;
      if (!pick || rank < pick.rank) pick = {rank, hold: h};
    }
    if (!pick) { network.reason = `no route from stand ${JSON.stringify(fromStandId)} to a holding position of runway ${designator}`; return null; }
    return pick.hold;
  };

  // Push-back of a stand (Synthetic: the map has none): the straight reverse path from the stop point along its own lead-in to the
  // taxi line, the nose heading kept, then `headingAfter` toward the first leg of the route to `to`. {points, flat, length,
  // headingStart, headingAfter, node, status, route}. Light aircraft (class A) taxi out under their own power: null with a reason.
  network.pushback = (standId, to) => {
    const stand = standById.get(standId);
    if (!stand) { network.reason = `unknown stand ${JSON.stringify(standId)}`; return null; }
    if (stand.size_class === 'A') { network.reason = 'light aircraft taxi out under their own power'; return null; }
    let lead = -1;
    if (stand.lead !== null && stand.lead !== undefined) {
      for (let k = outStart[stand.node]; k < outStart[stand.node + 1]; k++) if (arcEdge[outList[k]] === stand.lead) { lead = outList[k]; break; }
    }
    if (lead < 0) { network.reason = `stand ${JSON.stringify(stand.ref)} has no lead-in edge`; return null; }
    const flat = arcDir[lead] === 0 ? shapes[arcEdge[lead]] : reversed(shapes[arcEdge[lead]]);
    const node = arcTo[lead];
    let route = null;
    if (to !== undefined && to !== null) {
      route = network.route({node}, to);
      if (!route) return null;
    }
    const headingAfter = route && route.length > 0 ? chordHeading(route.flat, true) : (stand.heading_deg + 180) % 360;
    return {...makePath(flat), length: edges[arcEdge[lead]][4], headingStart: stand.heading_deg, headingAfter: Math.round(headingAfter * 10) / 10,
      node, status: 'Synthetic', route};
  };

  network.poseAt = poseAt;
  return network;
}
