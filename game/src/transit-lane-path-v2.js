import {clamp} from './traffic-network.js';
import {pointAlong} from './transit-service.js';
import {shapeHash} from './transit-lane-path.js';

const tolerance = .05, handoverM = 20, jointM = 4;
const smooth = t => t * t * (3 - 2 * t);
const distance = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const mix = (a, b, f) => [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];

export function laneSequenceMismatch(file, {network, timetable} = {}) {
  if (file?.version !== 2 || !file.laneSequences || !Array.isArray(file.connectors)) return 'unsupported lane sequence';
  if (!timetable || file.timetable !== timetable) return 'the file was computed for another timetable';
  if (!network?.file || !network.sha256 || file.network?.file !== network.file || file.network?.sha256 !== network.sha256)
    return 'the file was computed for another traffic network';
  return null;
}

function polyline(points) {
  function at(meter) {
    let lo = 0, hi = points.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (points[mid][2] <= meter) lo = mid; else hi = mid;
    }
    const a = points[lo], b = points[hi];
    return mix(a, b, clamp((meter - a[2]) / (b[2] - a[2]), 0, 1));
  }
  return {at, length: points.at(-1)[2]};
}

// The harness measures along the offset centreline, including the link between offset segments at a bend.
function laneLine(lane) {
  const points = [];
  function add(x, z, threshold) {
    const previous = points.at(-1), step = previous ? distance(previous, [x, z]) : 0;
    if (!previous || step > threshold) points.push([x, z, (previous?.[2] ?? 0) + step]);
  }
  for (const part of lane.parts) {
    const x = part.x - part.dz * lane.offsetM, z = part.z + part.dx * lane.offsetM;
    add(x, z, .01);
    add(x + part.length * part.dx, z + part.length * part.dz, 0);
  }
  return polyline(points);
}

export function compileLaneSequences(file, net, inputs) {
  const refused = laneSequenceMismatch(file, inputs);
  const report = {version: 2, refused, shapes: {}};
  const paths = new Map(), lanes = new Map(), connectors = new Map();
  if (refused) return {pathFor: () => null, report};
  const source = new Map(file.connectors.filter(Boolean).map(c => [c.id, c]));
  function lane(id) {
    if (!lanes.has(id)) {
      const road = net.lanes.get(id);
      // The covered lane list omits some lanes that only appear as a lane-change origin.
      const expected = file.lanes?.[id]?.lengthM;
      if (!road?.parts?.length || (expected != null && Math.abs(road.lengthM - expected) > tolerance))
        throw Error('missing or changed lane ' + id);
      lanes.set(id, {...laneLine(road), road});
    }
    return lanes.get(id);
  }
  function connector(id) {
    if (!connectors.has(id)) {
      const entry = source.get(id);
      if (!Array.isArray(entry?.points) || entry.points.length < 2) throw Error('missing connector ' + id);
      const points = [];
      for (const p of entry.points) {
        if (!Array.isArray(p) || p.length < 3 || !p.slice(0, 3).every(Number.isFinite) ||
            p[2] < (points.at(-1)?.[2] ?? 0)) throw Error('invalid connector ' + id);
        if (p[2] !== points.at(-1)?.[2]) points.push([...net.project(p), p[2]]);
      }
      if (points.length < 2) throw Error('empty connector ' + id);
      connectors.set(id, {...polyline(points), from: lane(entry.from).road, to: lane(entry.to).road});
    }
    return connectors.get(id);
  }
  const calls = new Map();
  function setStops(patterns) {
    calls.clear();
    paths.clear();
    for (const pattern of Object.values(patterns)) {
      if (!pattern?.matches) continue;
      const key = String(pattern.shape);
      if (!calls.has(key)) calls.set(key, new Set());
      for (const match of pattern.matches) if (match) calls.get(key).add(match[0]);
    }
  }
  function pathFor(id, shape, side = 1.75) {
    const key = id + '/' + side;
    if (paths.has(key)) return paths.get(key);
    const sequence = file.laneSequences[id];
    let path = null;
    if (sequence) {
      try {
        if (shapeHash(shape) !== sequence.shapeHash) throw Error('the shape geometry differs from the file');
        path = compileShape(sequence, shape, net, lane, connector, side, calls.get(id));
        report.shapes[id] = {path: 'composite', pieces: path.pieces, joints: path.joints, stops: path.stops, timing:path.timing};
      } catch (error) {
        report.shapes[id] = {path: 'timetable', reason: error.message};
      }
    }
    paths.set(key, path);
    return path;
  }
  return {pathFor, report, setStops};
}

function compileShape(sequence, shape, net, lane, connector, side, calls) {
  const end = shape.at(-1)[2];
  if (!Array.isArray(sequence.pieces) || !sequence.pieces.length) throw Error('empty lane sequence');
  // Two published changes round down to a single shape metre. The neighbouring pieces share that boundary.
  const source = sequence.pieces.filter(p => p[0] !== 'change' || p[5] !== p[6]);
  let cursor = source[0]?.[5];
  const pieces = source.map(([kind, id, toId, m0, m1, from, to, , note]) => {
    if (![from, to].every(Number.isFinite) || from < -tolerance || to > end + tolerance ||
        to <= from || Math.abs(from - cursor) > tolerance) throw Error('invalid shape metre range');
    from = cursor;
    cursor = to;
    const piece = {kind, id, toId, from, to};
    if (kind === 'off' || kind === 'join') return piece;
    if (![m0, m1].every(Number.isFinite)) throw Error('invalid lane metre range');
    const line = kind === 'conn' ? connector(id) : lane(id);
    const target = kind === 'change' ? lane(toId) : line;
    // The generator sometimes uses the reference network length at the last lane position. Allow rounding or
    // projection differences at the ends. For lane changes, the two positions belong to different centrelines.
    if (m0 < -.3 || m1 < -.3 || m0 > Math.max(line.length, line.road?.lengthM ?? 0) + .3 ||
        m1 > Math.max(target.length, target.road?.lengthM ?? 0) + .3)
      throw Error('lane metres outside geometry: ' + id);
    piece.metres = Math.abs(m1 - m0);
    piece.raw = f => line.at(m0 + (m1 - m0) * f);
    piece.lane = f => line.road ?? (f < .5 ? line.from : line.to);
    if (kind === 'change') {
      if (line.road.from !== target.road.from || line.road.to !== target.road.to) {
        // At an OSM split the two metres have different origins. Subtracting
        // them can turn a one-metre join into a backwards sprint and reject
        // a kilometre of valid lane guidance between the surrounding stops.
        const a = line.at(m0), b = target.at(m1);
        piece.metres = distance(a,b);
        if (piece.metres < .01 || piece.metres > 2*(to-from) ||
            line.road.to !== target.road.from) return {kind:'off',from,to};
        piece.raw = f => mix(a,b,f);
      } else {
        piece.raw = f => mix(line.at(m0 + (m1 - m0) * f), target.at(m0 + (m1 - m0) * f), smooth(f));
      }
      piece.lane = f => f < .5 ? line.road : target.road;
      piece.indicator = note?.split(';')[0];
    } else if (kind !== 'lane' && kind !== 'conn') throw Error('unknown lane piece ' + kind);
    return piece;
  });

  if (!pieces.length) throw Error('empty lane sequence after rounding');
  for (let i = 0; i < pieces.length; i++) {
    const p = pieces[i];
    if (p.kind !== 'join') continue;
    const a = pieces[i - 1], b = pieces[i + 1];
    if (a?.kind !== 'lane' || b?.kind !== 'lane' || a.id !== p.id || b.id !== p.toId)
      throw Error('invalid bridged gap');
    const start = a.raw(1), finish = b.raw(0);
    p.metres = distance(start, finish);
    p.raw = f => mix(start, finish, f);
    p.lane = f => f < .5 ? a.lane(1) : b.lane(0);
  }

  const anchors = new Map();
  const boundaries = new Set([pieces[0].from, ...pieces.map(p => p.to)]);
  for (const stop of sequence.stops ?? []) if (stop.lane && boundaries.has(stop.shapeM) && Number.isFinite(stop.standM)) {
    const at = lane(stop.lane);
    anchors.set(stop.shapeM, {xy: at.at(stop.standM), lane: at.road});
  }
  // Keep the published time and metre at stops and at every unbound endpoint. Redistribute
  // only the internal boundaries of each window, proportionally to travelled lane metres.
  // Never accelerate to traverse a long detour that has too little space on the timetable.
  const timing = {windows:0, fallback:0, offMetres:0};
  for(let i=0;i<pieces.length;){
    if(!pieces[i].raw){i++;continue;}
    const start=i, from=pieces[i].from;
    let length=0, unsafe=false;
    do{
      const p=pieces[i++], span=p.to-p.from;
      if(!(p.metres>0) || p.metres>2*span)unsafe=true;
      length+=p.metres;
    }while(i<pieces.length && pieces[i].raw && !anchors.has(pieces[i].from));
    const to=pieces[i-1].to, ratio=length/(to-from);
    timing.windows++;
    if(unsafe || ratio<.8 || ratio>1.25){
      timing.fallback++;
      timing.offMetres+=to-from;
      for(let j=start;j<i;j++)pieces[j]={...pieces[j],kind:'off',raw:null,lane:null,indicator:null};
      continue;
    }
    let at=from;
    for(let j=start;j<i;j++){
      const p=pieces[j];
      p.from=at;
      at=j===i-1?to:at+p.metres/ratio;
      p.to=at;
    }
  }
  const blends = (p, width) => Math.min(width, (p.to - p.from) / 2);
  // Stop anchors at the edge can be sampled by a vehicle's rear axle or by an adjacent trip pattern.
  // Provide the same distance-based handover on the other side of a bound stop.
  if (anchors.has(pieces[0].from))
    pieces.unshift({kind: 'off', from: pieces[0].from - 2 * handoverM, to: pieces[0].from});
  if (anchors.has(pieces.at(-1).to))
    pieces.push({kind: 'off', from: pieces.at(-1).to, to: pieces.at(-1).to + 2 * handoverM});
  let joints = 0;
  for (let i = 0; i <= pieces.length; i++) {
    const a = pieces[i - 1], b = pieces[i];
    const meter = b?.from ?? a.to, stop = anchors.get(meter);
    if (!a?.raw && !b?.raw && !stop) continue;
    if (a?.raw && b?.raw) {
      const x = a.raw(1), y = b.raw(0);
      if (distance(x, y) <= 8 || stop) {
        const xy = stop?.xy ?? mix(x, y, .5);
        a.exit = {xy, width: blends(a, jointM)};
        b.entry = {xy, width: blends(b, jointM)};
        joints++;
        continue;
      }
    }
    // Unverified joints and unbound range ends meet on the timetable. Trip endpoints pinned to a stop remain on
    // its lane. No camera position enters these weights, so moving the camera cannot switch a bus's position.
    if (a?.raw && !stop) a.offOut = true;
    if (b?.raw && !stop) b.offIn = true;
    if (a?.raw && stop) a.exit = {xy: stop.xy, width: blends(a, jointM)};
    if (b?.raw && stop) b.entry = {xy: stop.xy, width: blends(b, jointM)};
    if (a && !a.raw && stop) a.exit = {xy: stop.xy, width: blends(a, handoverM)};
    if (b && !b.raw && stop) b.entry = {xy: stop.xy, width: blends(b, handoverM)};
  }

  // A handover can span several short lane pieces. Stop anchors can shorten a blend so the bus reaches the
  // mapped standing point exactly, without changing its timetable metre.
  let start = null;
  for (const p of pieces) {
    if (p.offIn) start = p.from;
    if (start != null) {
      p.blendStart = start;
      if (anchors.has(p.to) || p.offOut) start = null;
    }
  }
  let finish = null;
  for (let i = pieces.length - 1; i >= 0; i--) {
    const p = pieces[i];
    if (p.offOut) finish = p.to;
    if (finish != null) {
      p.blendFinish = finish;
      if (anchors.has(p.from) || p.offIn) finish = null;
    }
  }
  const stops = [...anchors.keys()].sort((a, b) => a - b);
  for (const p of pieces) {
    if (p.blendStart != null) p.inWidth = Math.min(handoverM, (stops.find(m => m > p.blendStart) ?? Infinity) - p.blendStart);
    if (p.blendFinish != null) p.outWidth = Math.min(handoverM, p.blendFinish - (stops.findLast(m => m < p.blendFinish) ?? -Infinity));
  }

  function locate(meter) {
    if (meter < pieces[0].from || meter > pieces.at(-1).to) return null;
    let lo = 0, hi = pieces.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (pieces[mid].from <= meter) lo = mid; else hi = mid;
    }
    return pieces[lo];
  }
  function weight(p, meter) {
    if (!p?.raw) return 0;
    return Math.min(p.inWidth ? smooth(clamp((meter - p.blendStart) / p.inWidth, 0, 1)) : 1,
      p.outWidth ? smooth(clamp((p.blendFinish - meter) / p.outWidth, 0, 1)) : 1);
  }
  // Outside the mapped lane span a right turn can be a single timetable
  // vertex. Ease away from the kerb, then round the vertex. Never move a
  // platform, a lane handover, a hairpin or a closely spaced pair of bends.
  const turns = new Map(), reach = 24, radius = 6.5;
  if (calls && side > 0) for (let i = 1; i < shape.length - 1; i++) {
    const m = shape[i][2];
    if (turns.has(Math.floor(m-reach))) continue;
    if (m >= pieces[0].from - reach && m <= pieces.at(-1).to + reach) continue;
    if (m - shape[i-1][2] < reach + 3 || shape[i+1][2] - m < reach + 3) continue;
    const a = pointAlong(shape, m - radius, .55), b = pointAlong(shape, m + radius, .55);
    const turn = Math.atan2(Math.sin(b[2]-a[2]), Math.cos(b[2]-a[2]));
    if (turn > -.9 || turn < -1.65 || [...calls].some(stop => Math.abs(stop-m) <= reach)) continue;
    const p = net.project(a), q = net.project(b);
    const u = [p[0] + radius*Math.cos(a[2]), p[1] - radius*Math.sin(a[2])];
    const v = [q[0] - radius*Math.cos(b[2]), q[1] + radius*Math.sin(b[2])];
    const corner = {m, p, q, control: mix(u, v, .5)};
    for (let k = Math.floor(m-reach); k <= m+reach; k++) turns.set(k, corner);
  }
  function baseAt(meter) {
    const corner = turns.get(Math.floor(meter));
    if (!corner || Math.abs(meter - corner.m) >= reach) return pointAlong(shape, meter, side);
    const {m,p,q,control} = corner;
    function at(s) {
      const d = Math.abs(s-m);
      if (d >= radius) {
        const f = smooth(clamp((d-radius)/(reach-radius),0,1));
        return net.project(pointAlong(shape, s, .55 + (side-.55)*f));
      }
      const f = .5 + (s-m)/(2*radius);
      return mix(mix(p, control, f), mix(control, q, f), f);
    }
    const a = at(meter-.1), b = at(meter+.1);
    return [...net.unproject(...at(meter)), Math.atan2(a[1]-b[1],b[0]-a[0])];
  }
  function projected(meter, p) {
    const w = weight(p, meter), base = w < 1 ? net.project(baseAt(meter)) : null;
    const f = p ? clamp((meter - p.from) / (p.to - p.from), 0, 1) : 0;
    let xy = w === 1 ? p.raw(f) : w > 0 ? mix(base, p.raw(f), w) : base;
    for (const [join, d, rawF] of [[p?.entry, meter - p?.from, 0], [p?.exit, p?.to - meter, 1]]) {
      if (!join || d >= join.width) continue;
      const at = p.raw ? p.raw(rawF) : net.project(baseAt(rawF === 0 ? p.from : p.to));
      const k = (p.raw ? w : 1) * (1 - smooth(clamp(d / join.width, 0, 1)));
      xy = [xy[0] + k * (join.xy[0] - at[0]), xy[1] + k * (join.xy[1] - at[1])];
    }
    return xy;
  }
  function pathAt(meter) {
    const p = locate(meter), anchor = anchors.get(meter);
    if (anchor) return {kind: 'lane', lane: anchor.lane};
    const w = weight(p, meter);
    if (w === 0) return {kind: 'timetable'};
    return {kind: w < 1 ? 'blend' : p.kind,
      lane: w === 1 ? p.lane((meter - p.from) / (p.to - p.from)) : undefined,
      indicator: p.indicator};
  }
  function xyAt(meter) {
    const p = locate(meter), anchor = anchors.get(meter);
    if (!p?.raw && !p?.entry && !p?.exit && !anchor) return baseAt(meter);
    const xy = anchor?.xy ?? projected(meter, p);
    const before = projected(meter - .5, locate(meter - .5));
    const after = projected(meter + .5, locate(meter + .5));
    const yaw = distance(before, after) > .01 ? Math.atan2(before[1] - after[1], after[0] - before[0]) : baseAt(meter)[2];
    return [...net.unproject(...xy), yaw];
  }
  return {xyAt, pathAt, pieces: source.length, joints, stops: anchors.size, timing};
}

export function laneSequenceState(paths, data, trip, state, pose) {
  // A block at a stand or on its between-trip connection is already
  // positioned by the terminal planner in a different coordinate system.
  if (!state?.xy) return state;
  if (state.layover && !state.entering) {
    if (!pose?.xy?.every(Number.isFinite) || !Number.isFinite(pose.meter)) return state;
    return {...state, xy: pose.xy.slice(), meter: pose.meter, speed:pose.speed,
      braking:pose.speed<.5, stopped:pose.speed===0};
  }
  const pattern = data.patterns[trip[4]], id = String(pattern.shape);
  // A forecast can cross an unmatched call. Resolve its shape before caching a failure.
  const shape = state.shape ?? data.shapes[id];
  if (!shape?.length || !Number.isFinite(pose?.meter ?? state.meter)) return state;
  const path = paths.pathFor(id, shape);
  if (!path) return state;
  const meter = pose?.meter ?? state.meter, speed = pose?.speed ?? state.speed;
  const xy = path?.xyAt(meter) ?? pointAlong(shape, meter, 1.75);
  const position = path?.pathAt(meter);
  return {...state, shape, xy, meter, speed, offset: 1.75, roadOffset: undefined, xyAt: path?.xyAt,
    alignedLane: position?.lane, boardingLane: null, mergeLanes: null,
    braking: speed < .5 || state.braking, indicator: state.stopped ? null : position?.indicator ?? state.indicator};
}
