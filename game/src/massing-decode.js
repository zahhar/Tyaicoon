// Massing chunks (docs/MUNICIPAL.md, draft 2, harness `city massing`): decode a `.bin` chunk and build its
// drawable arrays. No three.js here, so the worker and the tests share it.
//
// Output of buildChunk, per chunk and layer, all relative to the chunk centre:
//   positions  Int16 x, y, z in decimetres (x, z from the chunk centre; y above datum_m, the base layer's datum)
//   colors     Uint8 R, G, B in sRGB (the shader decodes them) and A = owner code (ownerCode below)
//   index      Uint16 (or Uint32 above 65 535 vertices) triangles: roofs as given, walls built here
// Roof vertices keep the object's own vertices; each ring vertex adds a wall top and a wall foot (base - 0.5 m),
// so walls and roofs carry their own colours. Normals come from screen derivatives (flat shading).

import {landmarkProfiles, PROFILE_BIT} from './massing-profile.js';

export const MAGIC = 'VTMS';
export const LAYERS = Object.freeze({1: 'm1', 2: 'm2', 3: 'landmarks', 4: 'canopy'});
export const OBJECT_BYTES = 28;
export const NO_OWNER = -32768;
const FOOT_DM = 5;  // wall foot 0.5 m below the base (format: "from base - 0.5 m")

const align4 = n => n + ((4 - n % 4) % 4);

export function decodeChunk(buffer) {
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);
  if (buffer.byteLength < 32 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== MAGIC) throw new Error('Not a massing chunk (magic).');
  const header = {version: view.getUint16(4, true), layer: view.getUint8(6), column: view.getInt32(8, true), row: view.getInt32(12, true),
    objects: view.getUint32(16, true), vertices: view.getUint32(20, true), triangles: view.getUint32(24, true), rings: view.getUint32(28, true)};
  if (header.version !== 1) throw new Error(`Massing chunk version ${header.version} is not supported.`);
  const objectsAt = 32;
  const ringsAt = objectsAt + header.objects * OBJECT_BYTES;
  const verticesAt = align4(ringsAt + 2 * header.rings);
  const trianglesAt = align4(verticesAt + 6 * header.vertices);
  const end = trianglesAt + 6 * header.triangles;
  if (end > buffer.byteLength) throw new Error(`Massing chunk is truncated (${buffer.byteLength} of ${end} bytes).`);
  return {
    header, view, objectsAt,
    rings: new Uint16Array(buffer, ringsAt, header.rings),
    vertices: new Int16Array(buffer, verticesAt, 3 * header.vertices),
    triangles: new Uint16Array(buffer, trianglesAt, 3 * header.triangles),
  };
}

// One object record (the decoder reads fields in place; this is for tests, the dump and props).
export function readObject({view, objectsAt}, i) {
  const o = objectsAt + i * OBJECT_BYTES;
  return {vertexCount: view.getUint16(o, true), triangleCount: view.getUint16(o + 2, true), ringCount: view.getUint8(o + 4),
    roofClass: view.getUint8(o + 5), importance: view.getUint8(o + 6), flags: view.getUint8(o + 7), base: view.getInt16(o + 8, true),
    roof: [view.getUint8(o + 10), view.getUint8(o + 11), view.getUint8(o + 12)], wall: [view.getUint8(o + 13), view.getUint8(o + 14), view.getUint8(o + 15)],
    eave: view.getUint16(o + 16, true), leaf: [view.getInt16(o + 18, true), view.getInt16(o + 20, true)],
    night: view.getUint8(o + 22), use: view.getUint8(o + 23), canopyKind: view.getUint8(o + 24)};
}

// Owner code in the colour's alpha: 0 for no owner leaf, else 1 + the leaf's place in the 6 x 6 window of 500 m
// leaves around the chunk's 4 x 4 (one leaf of margin, since an object may extend past its chunk). The shader
// rebuilds the leaf from the chunk's position. An owner outside the window gets 0 (never hidden) and is counted.
export const LEAVES_PER_CHUNK = 4;
export function ownerCode(column, row, leafColumn, leafRow) {
  if (leafColumn === NO_OWNER && leafRow === NO_OWNER) return 0;
  const i = leafColumn - (column * LEAVES_PER_CHUNK - 1), j = leafRow - (row * LEAVES_PER_CHUNK - 1);
  if (i < 0 || j < 0 || i > 5 || j > 5) return -1;
  return 1 + i + 6 * j;
}

// m2 colour softening (game side; the files are unchanged). An m2 block carries its dominant roof colour, so a far
// district of mostly red blocks reads as one flat red. Each block's colours move SOFT_MIX of the way to the chunk's
// area-weighted mean, lose SOFT_DESATURATE of their saturation and get a lightness of +-SOFT_JITTER from a hash of
// the block, so neighbouring blocks differ slightly as real roofs do.
export const SOFT_MIX = 0.4, SOFT_DESATURATE = 0.15, SOFT_JITTER = 0.08;
export function objectJitter(column, row, i) {
  let h = Math.imul(i + 1, 2654435761) ^ Math.imul(column, 73856093) ^ Math.imul(row, 19349663);
  h = Math.imul(h ^ (h >>> 15), 2246822519); h ^= h >>> 13;
  return 1 + SOFT_JITTER * (2 * ((h >>> 0) / 4294967296) - 1);
}
export function softenColour(rgb, mean, jitter) {
  const mixed = rgb.map((v, k) => v + (mean[k] - v) * SOFT_MIX);
  const luma = 0.2126 * mixed[0] + 0.7152 * mixed[1] + 0.0722 * mixed[2];
  return mixed.map(v => Math.max(0, Math.min(255, Math.round((v + (luma - v) * SOFT_DESATURATE) * jitter))));
}
// Area-weighted mean roof and wall colours of a chunk's objects (roof area from its triangles in (x, z)).
function meanColours(chunk) {
  const {header, view, objectsAt, vertices, triangles} = chunk;
  const roof = [0, 0, 0], wall = [0, 0, 0];
  let total = 0, v0 = 0, t0 = 0;
  for (let i = 0; i < header.objects; i++) {
    const o = objectsAt + i * OBJECT_BYTES;
    const vc = view.getUint16(o, true), tc = view.getUint16(o + 2, true);
    let area = 0;
    for (let t = 0; t < tc; t++) {
      const a = 3 * (v0 + triangles[3 * (t0 + t)]), b = 3 * (v0 + triangles[3 * (t0 + t) + 1]), c = 3 * (v0 + triangles[3 * (t0 + t) + 2]);
      area += Math.abs((vertices[b] - vertices[a]) * (vertices[c + 1] - vertices[a + 1]) - (vertices[c] - vertices[a]) * (vertices[b + 1] - vertices[a + 1])) / 2;
    }
    for (let k = 0; k < 3; k++) { roof[k] += area * view.getUint8(o + 10 + k); wall[k] += area * view.getUint8(o + 13 + k); }
    total += area; v0 += vc; t0 += tc;
  }
  return total > 0 ? {roof: roof.map(v => v / total), wall: wall.map(v => v / total)} : null;
}

// footFlag (the arrival look, massing-arrive.js): wall foot vertices carry bit 7 in the alpha byte beside the owner
// code (at most 36), so a shader can tell a wall's foot from its top and knows each fragment's height within its
// building (0 at the foot, 1 at the roof edge) without another attribute.
export const FOOT_FLAG = 128;
export function buildChunk(chunk, {soften = false, footFlag = false, catalog = null, datum = null} = {}) {
  const profiles = landmarkProfiles(chunk, catalog, OBJECT_BYTES);
  const {header, view, objectsAt, rings, vertices, triangles} = chunk;
  const mean = soften && LAYERS[header.layer] === 'm2' ? meanColours(chunk) : null;
  let ringVertices = 0;
  for (let r = 0; r < header.rings; r++) ringVertices += rings[r];
  let vertexCount = header.vertices + 2 * ringVertices;
  let indexCount = 3 * header.triangles + 6 * ringVertices;
  if (profiles) {
    let ring = 0;
    for (let i = 0; i < header.objects; i++) {
      const count = view.getUint8(objectsAt + i * OBJECT_BYTES + 4);
      const shape = profiles.get(i);
      if (shape) {
        const obj = readObject(chunk, i);
        vertexCount += shape.vertices.length - obj.vertexCount;
        indexCount += shape.faces.length - obj.triangleCount * 3;
        for (let j = 0; j < count; j++) {
          vertexCount -= 2 * rings[ring + j];
          indexCount -= 6 * rings[ring + j];
        }
      }
      ring += count;
    }
  }
  const positions = new Int16Array(3 * vertexCount);
  const colors = new Uint8Array(4 * vertexCount);
  const IndexArray = vertexCount > 65535 ? Uint32Array : Uint16Array;
  const index = new IndexArray(indexCount);
  let v0 = 0, t0 = 0, r0 = 0, out = 0, n = 0, ownerOutside = 0, owned = 0, overflow = 0;
  const put = (x, y, z, r, g, b, a) => {
    if (y > 32767) { y = 32767; overflow++; }
    positions[3 * out] = x; positions[3 * out + 1] = y; positions[3 * out + 2] = z;
    colors[4 * out] = r; colors[4 * out + 1] = g; colors[4 * out + 2] = b; colors[4 * out + 3] = a;
    return out++;
  };
  for (let i = 0; i < header.objects; i++) {
    const o = objectsAt + i * OBJECT_BYTES;
    const vc = view.getUint16(o, true), tc = view.getUint16(o + 2, true), rc = view.getUint8(o + 4);
    const base = view.getInt16(o + 8, true);
    let rr = view.getUint8(o + 10), rg = view.getUint8(o + 11), rb = view.getUint8(o + 12);
    let wr = view.getUint8(o + 13), wg = view.getUint8(o + 14), wb = view.getUint8(o + 15);
    if (mean) {
      const jitter = objectJitter(header.column, header.row, i);
      [rr, rg, rb] = softenColour([rr, rg, rb], mean.roof, jitter);
      [wr, wg, wb] = softenColour([wr, wg, wb], mean.wall, jitter);
    }
    let code = ownerCode(header.column, header.row, view.getInt16(o + 18, true), view.getInt16(o + 20, true));
    if (code < 0) { ownerOutside++; code = 0; } else if (code > 0) owned++;
    // Roof (or canopy top): the object's own vertices and triangles, kept in their stored order. The format stores
    // them counter-clockwise seen from above (clockwise in (x, z) with z south), which is three.js's front face
    // for a camera above. Rings use the other sense (counter-clockwise in (x, z)); the walls below follow that.
    const shape = profiles?.get(i);
    if (shape) {
      const first = out;
      const foot = Number.isFinite(datum) && Number.isFinite(shape.elevation) ? Math.round((shape.elevation-datum)*10) : base;
      // Only profiled vertices reserve the low blue bit for night emission.
      // Alpha still carries all six owner bits, the profile flag and the foot.
      for (const [x,y,z,r,g,b,glow] of shape.vertices) {
        put(shape.x+x,foot+y,shape.z+z,r,g,(b & 254) | Number(glow),code | PROFILE_BIT | (footFlag && y <= 0 ? FOOT_FLAG : 0));
      }
      for (const v of shape.faces) index[n++] = first + v;
      v0 += vc; t0 += tc; r0 += rc;
      continue;
    }
    const roof0 = out;
    for (let k = 0; k < vc; k++) {
      const p = 3 * (v0 + k);
      put(vertices[p], base + vertices[p + 2], vertices[p + 1], rr, rg, rb, code);
    }
    for (let t = 0; t < tc; t++) {
      const p = 3 * (t0 + t);
      index[n++] = roof0 + triangles[p]; index[n++] = roof0 + triangles[p + 1]; index[n++] = roof0 + triangles[p + 2];
    }
    // Walls: one quad per ring edge from the foot up to the roof edge. Outer rings counter-clockwise and holes
    // clockwise, so the same order faces outward on both.
    let start = 0;
    for (let r = 0; r < rc; r++) {
      const count = rings[r0 + r];
      const wall0 = out;
      for (let k = 0; k < count; k++) {
        const p = 3 * (v0 + start + k);
        put(vertices[p], base + vertices[p + 2], vertices[p + 1], wr, wg, wb, code);
        put(vertices[p], base - FOOT_DM, vertices[p + 1], wr, wg, wb, footFlag ? code | FOOT_FLAG : code);
      }
      for (let k = 0; k < count; k++) {
        const aTop = wall0 + 2 * k, aFoot = aTop + 1, bTop = wall0 + 2 * ((k + 1) % count), bFoot = bTop + 1;
        index[n++] = aTop; index[n++] = bFoot; index[n++] = aFoot;
        index[n++] = aTop; index[n++] = bTop; index[n++] = bFoot;
      }
      start += count;
    }
    v0 += vc; t0 += tc; r0 += rc;
  }
  return {positions, colors, index, layer: LAYERS[header.layer] ?? String(header.layer), column: header.column, row: header.row,
    objects: header.objects, vertices: vertexCount, triangles: n / 3, owned, ownerOutside, overflow,
    bytes: positions.byteLength + colors.byteLength + index.byteLength};
}
