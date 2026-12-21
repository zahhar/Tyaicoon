// Far traffic, tier C (docs/MUNICIPAL.md, F3). A bounded window from the baked table,
// drawn in two calls whatever the number of districts:
//  - dashes: one instanced mesh; an instance is a straight piece of a link's centreline (far-traffic-lines file) with
//    a fixed number of dash slots; where each vehicle is follows from link, slot and city time alone (vehicleAt below,
//    mirrored in the vertex shader): nothing is simulated or stored per vehicle;
//  - tint: the same pieces as lines, coloured by density and congestion, which take over where dashes would come
//    closer than about two pixels.
// Per link the CPU refreshes a small texture a few times a second (entered-vehicle phase, flow, its change, spacing,
// queue); the
// shader moves the dashes between refreshes. It never changes road-traffic.js, road-flow.js, transit, haze or tiles.
import * as THREE from 'three';
import {trafficTable} from './traffic-table.js';

const DAY = 86400;
const QUEUE_KMH = 5;          // estimated crawl of a standing queue (the table holds its share, not its speed)
const QUEUE_DENSITY = 120;    // vehicles per lane-km in a queue, the table's congested branch at a signal (estimated)
const MIN_SPACING = 12;       // metres; closer traffic is drawn as a tint (far_traffic_lines.MIN_SPACING_M)
const TEX_WIDTH = 1024;

// --- files ------------------------------------------------------------------------------------------------------

export function decodeTable(buffer) {
  const view = new DataView(buffer), bytes = new Uint8Array(buffer);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'VTFT') throw new Error('Not a far-traffic table');
  const version = view.getUint16(4, true), hours = view.getUint16(6, true);
  if (version !== 1) throw new Error(`Unsupported far-traffic table version ${version}`);
  const L = view.getUint32(8, true), S = view.getUint32(12, true), P = view.getUint32(16, true);
  const headerLength = view.getUint32(20, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(24, 24 + headerLength)));
  let o = 24 + headerLength;
  if (hours !== 24) throw new Error('Expected 24 hourly traffic slots');
  const ways = new Uint32Array(buffer, o, S); o += 4 * S;
  const starts = new Uint32Array(buffer, o, S + 1); o += 4 * (S + 1);
  const xs = new Int16Array(buffer, o, P); o += 2 * P;
  const zs = new Int16Array(buffer, o, P); o += 2 * P;
  const references = new Uint32Array(buffer, o, L); o += 4 * L;
  const kind = bytes.subarray(o, o + L); o += L;
  const lanes = bytes.subarray(o, o + L); o += L;
  const free = bytes.subarray(o, o + L); o += L;
  o += (4 - (3 * L) % 4) % 4;
  const planes = {};
  for (const field of header.fields) { planes[field] = bytes.subarray(o, o + hours * L); o += hours * L; }
  return {header, hours, links: L, kind, lanes, free, planes, ways, starts, xs, zs, references};
}

export function decodeLines(buffer) {
  const view = new DataView(buffer), bytes = new Uint8Array(buffer);
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'VTFL') throw new Error('Not a far-traffic centreline file');
  const version = view.getUint16(4, true), slots = view.getUint16(6, true);
  if (version !== 1) throw new Error(`Unsupported centreline version ${version}`);
  const N = view.getUint32(8, true), P = view.getUint32(12, true), headerLength = view.getUint32(16, true);
  const header = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + headerLength)));
  let o = 20 + headerLength;
  const links = new Uint32Array(buffer, o, N); o += 4 * N;
  const lengths = new Float32Array(buffer, o, N); o += 4 * N;
  const pieces = {x0: new Int16Array(P), z0: new Int16Array(P), x1: new Int16Array(P), z1: new Int16Array(P),
    link: new Uint16Array(P), offset: new Float32Array(P)};
  for (let i = 0; i < P; i++, o += 16) {
    pieces.x0[i] = view.getInt16(o, true); pieces.z0[i] = view.getInt16(o + 2, true);
    pieces.x1[i] = view.getInt16(o + 4, true); pieces.z1[i] = view.getInt16(o + 6, true);
    pieces.link[i] = view.getUint16(o + 8, true); pieces.offset[i] = view.getFloat32(o + 12, true);
  }
  return {header, slots, links, lengths, pieces, count: P};
}

// --- the stateless model ----------------------------------------------------------------------------------------

function hash01(n) {
  let x = Math.imul(n ^ 0x9e3779b9, 0x85ebca6b);
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35);
  return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
}

// Per drawn link and hour slot (packed, 4 floats): moving-part speed (m/s), moving vehicles per metre along the link
// (all lanes on one line), queue share and congestion class. The table's speed ratio is the mean over the queue and
// the moving part; with the queue at QUEUE_KMH the moving speed follows from it. Per link also the queue spacing and
// N, the vehicles of the moving stream that have entered the link by each hour mark since midnight (∫ speed ×
// vehicles per metre dt, integrated exactly: within an hour speed and density are linear in time).
// Vehicle j is at s = (frac(N) + j) / (vehicles per metre): positions move with the stream and stay continuous when
// the density changes.
export function linkModel(table, indices) {
  const N = indices.length, hours = new Float32Array(N * 96), cumulative = new Float64Array(N * 25);
  const queueSpacing = new Float32Array(N), vq = QUEUE_KMH / 3.6, full = 153;  // far_traffic.DENSITY_FULL
  for (let n = 0; n < N; n++) {
    const index = indices[n], lanes = Math.max(1, table.lanes[index]), free = Math.max(5, table.free[index]) / 3.6;
    queueSpacing[n] = Math.max(MIN_SPACING * 0.6, 1000 / (QUEUE_DENSITY * lanes));
    for (let h = 0; h < 24; h++) {
      const k = h * table.links + index;
      const ratio = Math.max(0.04, table.planes.speedRatio[k] / 255), queue = table.planes.queue[k] / 255;
      const density = full * (table.planes.density[k] / 255) ** 2;  // vehicles per lane-km, link mean
      const inverse = 1 / (ratio * free) - queue / vq;
      const moving = queue < 1 && inverse > 0 ? Math.min(free, (1 - queue) / inverse) : ratio * free;
      const movingDensity = queue < 1 ? Math.max(0, (density - queue * QUEUE_DENSITY) / (1 - queue)) : 0;
      hours.set([moving, movingDensity * lanes / 1000, queue, table.planes.congestion[k]], n * 96 + 4 * h);
    }
  }
  const out = {entered: 0, flow: 0, dFlow: 0, speed: 0, spacing: 0, queue: 0, queueSpacing: 0, congestion: 0};
  const sample = (n, t) => {
    const h = Math.floor(t / 3600) % 24, f = t / 3600 - Math.floor(t / 3600), o = n * 96 + 4 * h, o2 = n * 96 + 4 * ((h + 1) % 24);
    out.speed = hours[o] + (hours[o2] - hours[o]) * f;
    out.perMetre = Math.min(1 / MIN_SPACING, Math.max(1e-7, hours[o + 1] + (hours[o2 + 1] - hours[o + 1]) * f));
    out.queue = hours[o + 2] + (hours[o2 + 2] - hours[o + 2]) * f;
    out.congestion = f < 0.5 ? hours[o + 3] : hours[o2 + 3];
    return out.speed * out.perMetre;
  };
  // Vehicles entered between the fractions f0 < f1 of hour h, exactly: within an hour speed and vehicles per metre
  // are linear in time, the latter clamped to [1e-7, 1 / MIN_SPACING] as in sample(), so the flow is a quadratic
  // between at most two kinks. Its derivative is the flow itself: a vehicle never moves faster or slower than its
  // speed, nor backwards, which Simpson's rule over a kinked flow allowed (check-vehicle-continuity.mjs --far).
  const LOW = 1e-7, HIGH = 1 / MIN_SPACING;
  const integral = (n, h, f0, f1) => {
    const o = n * 96 + 4 * h, o2 = n * 96 + 4 * ((h + 1) % 24);
    const s0 = hours[o], ds = hours[o2] - hours[o], p0 = hours[o + 1], dp = hours[o2 + 1] - hours[o + 1];
    const cuts = [f0, f1];
    if (dp) for (const c of [LOW, HIGH]) { const f = (c - p0) / dp; if (f > f0 && f < f1) cuts.push(f); }
    cuts.sort((a, b) => a - b);
    let sum = 0;
    for (let i = 1; i < cuts.length; i++) {
      const a = cuts[i - 1], b = cuts[i], p = p0 + dp * (a + b) / 2;
      const d1 = b - a, d2 = (b * b - a * a) / 2, d3 = (b * b * b - a * a * a) / 3;
      if (p <= LOW || p >= HIGH) { const c = p <= LOW ? LOW : HIGH; sum += c * (s0 * d1 + ds * d2); }
      else sum += s0 * p0 * d1 + (s0 * dp + ds * p0) * d2 + ds * dp * d3;
    }
    return 3600 * sum;
  };
  // Per link a factor that makes the day's count whole: at midnight the count starts again from 0, and a whole
  // number of vehicles shifts every vehicle's index by that number without moving it (the day's total changes by
  // less than half a vehicle).
  const whole = new Float64Array(N);
  for (let n = 0; n < N; n++) {
    for (let h = 0; h < 24; h++)
      cumulative[n * 25 + h + 1] = cumulative[n * 25 + h] + integral(n, h, 0, 1);
    const day = cumulative[n * 25 + 24];
    whole[n] = day > 0 ? Math.max(1, Math.round(day)) / day : 1;
    for (let h = 1; h <= 24; h++) cumulative[n * 25 + h] *= whole[n];
  }
  // The state of link n at a city time (one shared object, overwritten by the next call).
  function state(n, seconds) {
    const t = ((seconds % DAY) + DAY) % DAY, h = Math.floor(t / 3600);
    const k = whole[n];
    const entered = cumulative[n * 25 + h] + k * integral(n, h, 0, t / 3600 - h);
    const ahead = k * sample(n, Math.min(DAY - 1e-3, t + 1));
    const flow = k * sample(n, t);
    out.entered = entered; out.flow = flow; out.dFlow = ahead - flow; out.spacing = 1 / out.perMetre;
    out.queueSpacing = queueSpacing[n];
    return out;
  }
  return {count: N, state, bytes: hours.byteLength + cumulative.byteLength + queueSpacing.byteLength + whole.byteLength};
}

// The vehicle in a slot of a piece at a city time: the stateless function the shader mirrors (and the nearer tiers
// can share). Returns metres along the link, or null when the slot is empty.
export function vehicleAt(state, phase, length, offset, pieceLength, slot, seconds) {
  const movingEnd = length * (1 - state.queue);
  const sp = state.spacing, phi = (((state.entered + phase) % 1) + 1) % 1 * sp;
  const a = Math.max(offset, 0), b = Math.min(offset + pieceLength, movingEnd);
  let count = 0, first = 0;
  if (b > a) { first = Math.ceil((a - phi) / sp); count = Math.max(0, Math.floor((b - phi) / sp) - first + 1); }
  if (slot < count) return {s: phi + (first + slot) * sp, queued: false};
  const qs = state.queueSpacing, qphi = ((QUEUE_KMH / 3.6 * seconds + phase * qs) % qs + qs) % qs;
  const a2 = Math.max(offset, movingEnd), b2 = Math.min(offset + pieceLength, length);
  if (b2 <= a2) return null;
  const k = slot - count, first2 = Math.ceil((a2 - qphi) / qs), s = qphi + (first2 + k) * qs;
  return s <= b2 ? {s, queued: true} : null;
}

// --- drawing ----------------------------------------------------------------------------------------------------

const common = /* glsl */`
  uniform sampler2D linkData;
  uniform float texWidth, texHeight, dt, pixelWorld, night, nearStart, nearEnd, queueSpeed, wall;
  uniform vec3 eye;
  vec4 texel(float i) { return texture2D(linkData, (vec2(mod(i, texWidth), floor(i / texWidth)) + 0.5) / vec2(texWidth, texHeight)); }
  float nearFade(vec3 p) { return smoothstep(nearStart, nearEnd, distance(p, eye)); }
  // World metres per pixel at a point (projection of a one-pixel step at that distance).
  float pixelAt(vec3 p) { return pixelWorld * distance(p, eye); }
  // Toward the eye along the view ray (no shift on screen): keeps the layer above the terrain where the depth
  // buffer cannot resolve a few metres (0.3 % of the distance, 44 km away about 130 m).
  vec3 biased(vec3 p) { return p + normalize(eye - p) * max(3.0, 0.003 * distance(p, eye)); }
`;

function dashMaterial(uniforms) {
  return new THREE.ShaderMaterial({
    // Double-sided: a dash is a flat quad whose winding depends on the direction of travel.
    uniforms, transparent: true, depthWrite: false, fog: true, side: THREE.DoubleSide,
    vertexShader: /* glsl */`
      #include <common>
      #include <fog_pars_vertex>
      ${common}
      attribute vec2 corner; attribute float slot;
      attribute vec3 p0; attribute vec3 p1; attribute vec3 piece; // offset, link length, link index
      varying vec4 vColor;
      void main() {
        vec4 a = texel(piece.z * 2.0), b = texel(piece.z * 2.0 + 1.0);
        float len = piece.y, offset = piece.x, lp = distance(p0.xz, p1.xz);
        // Thinning: where vehicles would come closer than about 4 px, every m-th is drawn (m a power of two up to 64,
        // from the pixel size at the piece's middle). Between two steps the dashes the coarser step drops fade out
        // with the fractional level, so zooming never pops; the dashes kept are the same vehicles.
        float pxMid = pixelAt(0.5 * (p0 + p1));
        float level = clamp(log2(max(4.0 * pxMid / a.w, 1.0)), 0.0, 6.0);
        float m = exp2(floor(level)), drop = fract(level) * step(level, 5.999);
        float flow = a.x + a.y * dt + 0.5 * a.z * dt * dt;  // vehicles entered, modulo 64
        float sp = a.w * m, phi = fract(flow / m) * sp, parity = mod(floor(flow / m), 2.0);
        float queue = b.x, qs = b.y, movingEnd = len * (1.0 - queue);
        float lo = max(offset, 0.0), hi = min(offset + lp, movingEnd), s = -1.0, queued = 0.0, index = 0.0;
        float count = 0.0, first = 0.0, spacingDrawn = sp;
        if (hi > lo) { first = ceil((lo - phi) / sp); count = max(0.0, floor((hi - phi) / sp) - first + 1.0); }
        if (slot < count) { index = first + slot; s = phi + index * sp; }
        else {
          float qlevel = clamp(log2(max(4.0 * pxMid / qs, 1.0)), 0.0, 6.0);
          float qm = exp2(floor(qlevel));
          float qflow = b.z + queueSpeed / qs * dt;
          float qphi = fract(qflow / qm) * qs * qm;
          parity = mod(floor(qflow / qm), 2.0); drop = fract(qlevel) * step(qlevel, 5.999);
          qs *= qm; spacingDrawn = qs;
          float lo2 = max(offset, movingEnd), hi2 = min(offset + lp, len);
          if (hi2 > lo2) {
            float f2 = ceil((lo2 - qphi) / qs); index = f2 + slot - count; s = qphi + index * qs;
            if (s > hi2) s = -1.0; queued = 1.0;
          }
        }
        #ifdef FAR_DEBUG_ALL
        s = offset + (slot + 0.5) * lp / 16.0;
        #endif
        if (s < 0.0) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); vColor = vec4(0.0); return; }
        // A dash the next thinning step drops: odd index relative to the coarser grid.
        float leaving = mod(index - parity + 256.0, 2.0);
        vec3 dir = normalize(vec3(p1.x - p0.x, 0.0, p1.z - p0.z));
        vec3 side = vec3(-dir.z, 0.0, dir.x);
        vec3 centre = mix(p0, p1, clamp((s - offset) / max(lp, 0.001), 0.0, 1.0));
        float px = pixelAt(centre);
        // Load, what the eye reads first: vehicles per pixel of road (1 for a standing queue). It sets the stream's
        // brightness and width; colour (congestion class) is the second cue.
        float load = queued > 0.5 ? 1.0 : smoothstep(0.04, 1.0, px / a.w);
        float widthPx = mix(1.1, 2.4, load) + 0.2 * (1.0 - night), lengthPx = mix(1.6, 2.2, load) + 0.2 * (1.0 - night);
        float lengthM = max(4.5, lengthPx * px), widthM = max(1.9, widthPx * px);
        // A standing queue: by night one ribbon of tail lights as long as the queue; by day packed cars with gaps
        // (no solid line in daylight), blended with the sun like the rest of the layer.
        if (queued > 0.5) lengthM = max(lengthM, spacingDrawn * mix(0.6, 1.05, night));
        float cover = clamp(min(1.0, 1.9 / px) * min(1.0, 4.5 / px) * 4.0, mix(0.75, 0.55, night), 1.0);
        centre += side * max(2.5, 0.8 * px);  // right of travel: two directions stay apart
        vec3 world = centre + dir * corner.x * lengthM * 0.5 + side * corner.y * widthM * 0.5;
        float away = dot(dir.xz, normalize(centre.xz - eye.xz)) > 0.0 ? 1.0 : 0.0;
        float h = fract(sin(piece.z * 12.9898 + index * 78.233) * 43758.5453);
        // Day: light and dark bodies, high contrast against the grey road, and a rare sun glint on a light one.
        vec3 body = h < 0.55 ? vec3(0.98, 0.98, 0.96) : vec3(0.2, 0.21, 0.23);
        float glint = (1.0 - night) * step(h, 0.55) * step(fract(h * 37.0 + wall * 0.35), 0.035);
        body = mix(body, vec3(1.0, 0.97, 0.85) * 1.6, glint);
        // Night: headlights white towards the eye, tail lights red away; drawn additively, so a moving light is
        // brighter than the base map's lamps under it.
        vec3 lights = away > 0.5 ? vec3(1.0, 0.1, 0.05) : vec3(1.0, 0.97, 0.9);
        float congestion = b.w;
        vec3 jam = mix(vec3(1.0, 0.62, 0.12), vec3(0.95, 0.18, 0.1), step(2.5, congestion));
        vec3 colour = mix(body, lights, night);
        // Congestion colour: by night red tail lights; by day at most a faint warm brake tint on the body colours, so a
        // jam reads as dense, slow cars rather than as a coloured line (project, 2026-12-10).
        vec3 brake = vec3(0.78, 0.36, 0.27);
        colour = mix(colour, mix(brake, jam, night), step(1.5, congestion) * mix(0.15, 0.45, night) * mix(0.6, 1.0, max(load, queued)));
        // Dashes fade near a link's ends instead of vanishing at a joint (the next link's dashes are not in step).
        float edge = min(0.4 * spacingDrawn, 0.25 * len);
        float ends = queued > 0.5 ? smoothstep(0.0, edge, s) : smoothstep(0.0, edge, s) * smoothstep(0.0, edge, len - s);
        float alpha = cover * nearFade(centre) * mix(0.9, 1.0, night) * mix(mix(0.3, 1.0, load), mix(0.9, 1.0, load), night) * ends * (1.0 - drop * leaving);
        vColor = vec4(colour, alpha);
        vec4 mvPosition = modelViewMatrix * vec4(biased(world), 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      #include <common>
      #include <fog_pars_fragment>
      varying vec4 vColor;
      void main() {
        if (vColor.a < 0.004) discard;
        gl_FragColor = vColor;
        #include <fog_fragment>
      }`,
  });
}

function tintMaterial(uniforms) {
  return new THREE.ShaderMaterial({
    uniforms, transparent: true, depthWrite: false, fog: true,
    vertexShader: /* glsl */`
      #include <common>
      #include <fog_pars_vertex>
      ${common}
      attribute vec3 piece; attribute float along;
      varying vec4 vColor;
      void main() {
        vec4 a = texel(piece.z * 2.0), b = texel(piece.z * 2.0 + 1.0);
        float s = piece.x + along, inQueue = step(piece.y * (1.0 - b.x), s);
        float px = pixelAt(position);
        float spacing = inQueue > 0.5 ? b.y : a.w;
        float trueSpacing = mix(a.w, b.y, inQueue);
        // Vehicles per pixel of road: the tint shows density where single dashes no longer separate.
        float perPixel = clamp(px / max(trueSpacing, 0.1), 0.0, 1.0);
        float dense = smoothstep(2.4, 1.2, spacing / px);
        float congestion = b.w;
        // By day the tint is neutral (density only); the congestion colours are the night glow's.
        vec3 day = vec3(0.9, 0.9, 0.88);
        vec3 glow = mix(vec3(1.0, 0.78, 0.5), vec3(1.0, 0.25, 0.12), step(1.5, congestion));
        vec3 colour = mix(day, glow, night);
        float alpha = (0.12 + 0.6 * perPixel) * max(dense, step(1.5, congestion) * 0.5 * night) * mix(0.5, 1.0, night)
          * nearFade(position);
        vec3 lifted = position + vec3(0.0, 0.5, 0.0);
        vColor = vec4(colour, alpha);
        vec4 mvPosition = modelViewMatrix * vec4(biased(lifted), 1.0);
        gl_Position = projectionMatrix * mvPosition;
        #include <fog_vertex>
      }`,
    fragmentShader: /* glsl */`
      #include <common>
      #include <fog_pars_fragment>
      varying vec4 vColor;
      void main() {
        if (vColor.a < 0.004) discard;
        gl_FragColor = vColor;
        #include <fog_fragment>
      }`,
  });
}

// manifest: scene.json farTraffic ({table, lines}); project: lon/lat -> world x, z; origin: the scene origin lon/lat
// (the files' metric frame); elevation(x, z): ground height in the world frame; nearMetres(): how far individual
// cars are drawn (the dashes fade in beyond it).
// Build the lookup once per file. A fixed number of grid cells and a fixed number of instances
// bound both the moving camera and the shader upload. Distant links outside the window cost no ticks.
export function pieceWindow(lines, ox, oz, capacity) {
  const size=512, grid=new Map(), order=[];
  const {x0,x1,z0,z1}=lines.pieces;
  for(let i=0;i<lines.count;i++){
    const x=Math.floor((ox+(x0[i]+x1[i])/2)/size), z=Math.floor((oz+(z0[i]+z1[i])/2)/size);
    const key=x+','+z;
    if(!grid.has(key))grid.set(key,[]);
    grid.get(key).push(i);
  }
  for(let x=-14;x<=14;x++)for(let z=-14;z<=14;z++)if(x*x+z*z<=196)order.push([x,z]);
  order.sort(([x,z],[a,b])=>x*x+z*z-a*a-b*b);
  let last='';
  return (x,z)=>{
    const cx=Math.floor(x/size),cz=Math.floor(z/size),key=cx+','+cz;
    if(last===key)return null;
    last=key;
    const ids=[];
    for(const [a,b] of order){
      const cell=grid.get((cx+a)+','+(cz+b));
      if(!cell)continue;
      for(const i of cell){
        ids.push(i);
        if(ids.length===capacity)return ids;
      }
    }
    return ids;
  };
}

export async function createFarTraffic({manifest, baseUrl, scene, project, origin, elevation, nearMetres, lift = 4,
  target, capacity = 4096,
  depthTest = true}) {
  const url = file => new URL(file, new URL(baseUrl, location.href)).href;
  const [tableBuffer, linesBuffer] = await Promise.all([
    trafficTable(manifest.table, new URL(baseUrl, location.href)),
    fetch(url(manifest.lines.file)).then(response => {
      if (!response.ok) throw new Error(`Far traffic: ${manifest.lines.file} (${response.status})`);
      return response.arrayBuffer();
    }),
  ]);
  const table = decodeTable(tableBuffer), lines = decodeLines(linesBuffer);
  const N = lines.links.length, P = Math.min(capacity,lines.count), slots = lines.slots;
  if (!P || slots > 16) throw Error('Unsupported far-traffic capacity');
  // The files' frame is metres from the scene origin; the world frame is the model's.
  const [ox, oz] = project(origin);
  const model = linkModel(table, lines.links), phases = new Float32Array(N);
  for (let n = 0; n < N; n++) phases[n] = hash01(lines.links[n]);
  const select = pieceWindow(lines,ox,oz,P);
  const localLinks = new Map();
  const rows = Math.ceil(2 * P / TEX_WIDTH);
  const data = new Float32Array(TEX_WIDTH * rows * 4);
  const texture = new THREE.DataTexture(data, TEX_WIDTH, rows, THREE.RGBAFormat, THREE.FloatType);
  texture.minFilter = texture.magFilter = THREE.NearestFilter;
  const uniforms = {
    linkData: {value: texture}, texWidth: {value: TEX_WIDTH}, texHeight: {value: rows}, dt: {value: 0}, pixelWorld: {value: 0.001},
    night: {value: 0}, nearStart: {value: 1500}, nearEnd: {value: 2000}, queueSpeed: {value: QUEUE_KMH / 3.6},
    eye: {value: new THREE.Vector3()}, wall: {value: 0},
    ...THREE.UniformsUtils.clone(THREE.UniformsLib.fog),
  };
  // Instances: one per piece; positions in the world frame, raised above the ground.
  const p0 = new Float32Array(3 * P), p1 = new Float32Array(3 * P), piece = new Float32Array(3 * P);
  const groundAt = (x, z) => (elevation(x, z) ?? 0) + lift;
  const quad = new THREE.InstancedBufferGeometry();
  const corners = [], slotIds = [], index = [];
  for (let k = 0; k < slots; k++) {
    corners.push(-1, -1, 1, -1, 1, 1, -1, 1);
    slotIds.push(k, k, k, k);
    index.push(4 * k, 4 * k + 1, 4 * k + 2, 4 * k, 4 * k + 2, 4 * k + 3);
  }
  quad.setIndex(index);
  quad.setAttribute('corner', new THREE.Float32BufferAttribute(corners, 2));
  quad.setAttribute('slot', new THREE.Float32BufferAttribute(slotIds, 1));
  quad.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(3 * 4 * slots), 3));
  quad.setAttribute('p0', new THREE.InstancedBufferAttribute(p0, 3));
  quad.setAttribute('p1', new THREE.InstancedBufferAttribute(p1, 3));
  quad.setAttribute('piece', new THREE.InstancedBufferAttribute(piece, 3));
  quad.instanceCount = 0;
  const dashes = new THREE.Mesh(quad, dashMaterial(uniforms));
  dashes.frustumCulled = false;
  dashes.renderOrder = 20;
  dashes.name = 'Far traffic dashes';
  // The tint: the same pieces as line segments.
  const linePositions = new Float32Array(6 * P), linePiece = new Float32Array(6 * P), along = new Float32Array(2 * P);
  const lineGeometry = new THREE.BufferGeometry();
  lineGeometry.setAttribute('position', new THREE.BufferAttribute(linePositions, 3));
  lineGeometry.setAttribute('piece', new THREE.BufferAttribute(linePiece, 3));
  lineGeometry.setAttribute('along', new THREE.BufferAttribute(along, 1));
  lineGeometry.setDrawRange(0,0);
  const tint = new THREE.LineSegments(lineGeometry, tintMaterial(uniforms));
  tint.frustumCulled = false;
  tint.renderOrder = 19;
  tint.name = 'Far traffic tint';
  const group = new THREE.Group();
  group.name = 'Far traffic';
  dashes.material.depthTest = tint.material.depthTest = depthTest;
  group.add(tint, dashes);
  scene.add(group);

  // Keep the index of every link in the original window. The shader uses it
  // both for texture lookups and to derive the colours of individual dashes.
  const linkSlots = new Map(), endpoints = new Float32Array(6 * P);
  const visible = new Uint32Array(P), anchor = new THREE.Vector3();
  let windowIds = [], lastRadius = 0, refSeconds = null, refWall = 0;
  function bind(ids) {
    windowIds = ids;
    linkSlots.clear();
    for(let i=0;i<ids.length;i++){
      const id=ids[i], n=lines.pieces.link[id];
      if(!linkSlots.has(n))linkSlots.set(n,linkSlots.size);
      const x0=lines.pieces.x0[id]+ox,z0=lines.pieces.z0[id]+oz;
      const x1=lines.pieces.x1[id]+ox,z1=lines.pieces.z1[id]+oz;
      const j=6*i;
      endpoints[j]=x0; endpoints[j+1]=groundAt(x0,z0); endpoints[j+2]=z0;
      endpoints[j+3]=x1; endpoints[j+4]=groundAt(x1,z1); endpoints[j+5]=z1;
    }
    refSeconds=null;
  }
  function distanceSquared(j) {
    return (endpoints[j]-anchor.x)**2 + (endpoints[j+1]-anchor.y)**2 + (endpoints[j+2]-anchor.z)**2;
  }
  const frustum = new THREE.Frustum(), clip = new THREE.Matrix4(), rotation = new THREE.Quaternion();
  const unit = new THREE.Vector3(1,1,1), start = new THREE.Vector3(), end = new THREE.Vector3();
  const margin = 96, turn = .08;
  const lastProjection = new THREE.Matrix4();
  let lastPixelWorld = 0, usedFrustum = false;
  function outside(j, distance, pixelWorld) {
    // At most 96 m of translation and 0.08 radians of rotation between
    // selections. Expand each plane by the corresponding worst-case shift.
    // A queued dash spans at most 1.05 * max(8.34 m, 4 pixels). Also cover
    // its width, the lateral offset, the tint lift and the shader depth bias.
    const pad = margin + 24 + distance * (turn + .004 + 6 * pixelWorld);
    start.fromArray(endpoints,j);
    end.fromArray(endpoints,j+3);
    // Ignore near/far planes. Streaming adjusts both after this frame hook.
    for (let k=0;k<4;k++) {
      const plane=frustum.planes[k];
      if (plane.distanceToPoint(start) < -pad && plane.distanceToPoint(end) < -pad) return true;
    }
    return false;
  }
  function updatePieces(camera, near, pixelWorld, changed) {
    const eye = camera.position;
    // Both endpoints inside this sphere imply the entire segment is inside.
    // nearFade uses the dash centre after a sideways shift of max(2.5 m,
    // 0.8 pixels). Allow another metre for float precision at city scale.
    const radius = Math.max(0, Math.min(near - 2.5, near / (1 + 0.8 * pixelWorld)) - 1);
    // Leave a 96 m ring in the draw. Translation and shrinking the sphere
    // consume the same margin, so ordinary turns need no scan or upload.
    const useFrustum = Boolean(camera.isPerspectiveCamera && !camera.parent);
    const sameView = useFrustum === usedFrustum && (!useFrustum ||
      (pixelWorld <= lastPixelWorld && rotation.angleTo(camera.quaternion) < turn &&
        [0,5,8,9].every(k=>Math.abs(lastProjection.elements[k]-camera.projectionMatrix.elements[k])<1e-8)));
    if (!changed && sameView && anchor.distanceTo(eye) + Math.abs(radius - lastRadius) < margin) return false;
    anchor.copy(eye);
    lastRadius = radius;
    lastPixelWorld = pixelWorld;
    usedFrustum = useFrustum;
    if (useFrustum) {
      rotation.copy(camera.quaternion);
      lastProjection.copy(camera.projectionMatrix);
      clip.compose(eye,rotation,unit).invert().premultiply(lastProjection);
      frustum.setFromProjectionMatrix(clip);
    }
    const cutoff = Math.max(0, radius - margin) ** 2;
    let count = 0;
    for (let i=0; i<windowIds.length; i++) {
      const farthest = Math.max(distanceSquared(6*i),distanceSquared(6*i+3));
      if (farthest < cutoff) continue;
      if (useFrustum && outside(6*i,Math.sqrt(farthest)+margin,pixelWorld)) continue;
      if (visible[count] !== i) changed = true;
      visible[count++] = i;
    }
    if (!changed && count === quad.instanceCount) return false;
    localLinks.clear();
    for (let i=0; i<count; i++) {
      const j=6*visible[i], id=windowIds[visible[i]], n=lines.pieces.link[id], slot=linkSlots.get(n);
      localLinks.set(n,slot);
      for (let k=0; k<3; k++) {
        p0[3*i+k]=linePositions[6*i+k]=endpoints[j+k];
        p1[3*i+k]=linePositions[6*i+3+k]=endpoints[j+3+k];
      }
      piece[3*i]=lines.pieces.offset[id]; piece[3*i+1]=lines.lengths[n]; piece[3*i+2]=slot;
      for (let k=0; k<3; k++) linePiece[6*i+k]=linePiece[6*i+3+k]=piece[3*i+k];
      along[2*i+1]=Math.hypot(lines.pieces.x1[id]-lines.pieces.x0[id],lines.pieces.z1[id]-lines.pieces.z0[id]);
    }
    quad.instanceCount=count;
    lineGeometry.setDrawRange(0,2*count);
    for(const attr of [quad.attributes.p0,quad.attributes.p1,quad.attributes.piece,...Object.values(lineGeometry.attributes)])
      attr.needsUpdate=true;
    return true;
  }
  function refresh(seconds) {
    for (const [n,local] of localLinks) {
      const s = model.state(n, seconds), o = 8 * local;
      // Vehicle counts modulo 64 (the largest thinning step), so the shader can take every m-th vehicle.
      data[o] = (((s.entered + phases[n]) % 64) + 64) % 64;
      data[o + 1] = s.flow; data[o + 2] = s.dFlow; data[o + 3] = s.spacing;
      const qs = s.queueSpacing;
      data[o + 4] = s.queue; data[o + 5] = qs;
      data[o + 6] = (((QUEUE_KMH / 3.6 * seconds / qs + phases[n]) % 64) + 64) % 64;
      data[o + 7] = s.congestion;
    }
    texture.needsUpdate = true;
    refSeconds = seconds;
  }
  return {
    group, table, lines,
    stats: () => ({links: N, pieces: lines.count, slots, capacity:P, activeLinks:localLinks.size, instances:quad.instanceCount,
      dashVertices:quad.instanceCount * slots * 4, lineVertices:2 * quad.instanceCount,
      textureBytes: data.byteLength, tableBytes: tableBuffer.byteLength, linesBytes: linesBuffer.byteLength,
      modelBytes: model.bytes}),
    // Per animation frame: whether a redraw is due (traffic visible and the clock running).
    frame(camera, seconds, sun, viewportHeight, wallMs, clockSpeed = 1) {
      const centre=target?.() ?? camera.position;
      const ids=select(centre.x,centre.z);
      if(ids)bind(ids);
      const near = nearMetres();
      const pixelWorld = 2 * Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) / Math.max(1, viewportHeight);
      const changed = updatePieces(camera, near, pixelWorld, ids !== null);
      // A refresh at least 4 times a wall second, at once after a seek, and at each hour boundary.
      const jumped = refSeconds === null || Math.abs(seconds - refSeconds) > 900 ||
        Math.floor(seconds / 3600) !== Math.floor(refSeconds / 3600);
      if (jumped || wallMs - refWall > 250) { refresh(seconds); refWall = wallMs; }
      else if (changed) refresh(refSeconds); // Newly visible links need the same phase reference.
      let dt = seconds - refSeconds;
      if (dt < -DAY / 2) dt += DAY;
      uniforms.dt.value = dt;
      uniforms.eye.value.copy(camera.position);
      uniforms.pixelWorld.value = pixelWorld;
      const altitude = Math.asin(THREE.MathUtils.clamp(sun?.y ?? 1, -1, 1)) * 180 / Math.PI;
      uniforms.night.value = 1 - THREE.MathUtils.smoothstep(altitude, -4, 4);
      uniforms.wall.value = (wallMs / 1000) % 1000;
      const nightMode = uniforms.night.value > 0.5;
      if ((dashes.material.blending === THREE.AdditiveBlending) !== nightMode)
        dashes.material.blending = nightMode ? THREE.AdditiveBlending : THREE.NormalBlending;
      uniforms.nearStart.value = near; uniforms.nearEnd.value = near * 1.3;
      return changed || clockSpeed > 0;
    },
    dispose() {
      group.removeFromParent(); quad.dispose(); lineGeometry.dispose(); texture.dispose();
      dashes.material.dispose(); tint.material.dispose();
    },
  };
}
