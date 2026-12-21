// Elements of a landmark model and their sizes, for the detail tiers (landmark-tiers.js; docs/GEOMETRY-AUDIT.md).
//
// An element is a part of kind box, cylinder, beam, sphere or fascia-letters, or one connected component of a mesh part: a
// mesh part is often a collection of detached pieces (ribs, window frames), and each piece is judged on its own. The size of
// an element is its second-largest extent in its own oriented frame, so a long rail, rib or cornice strip counts as thin:
//   box, sphere        the second-largest of `size`
//   cylinder, cone     the diameter (2 x the larger radius): of (diameter, diameter, height) the second-largest is the diameter
//   beam               the diameter (2 x radius), whatever its length
//   mesh component     the extents of its vertices along their principal axes (3 x 3 covariance, Jacobi), second-largest;
//                      the axis-aligned box when the covariance is degenerate
//   fascia letters     as a mesh component, over the lettering's vertices
// Compute part (worker-safe); no THREE.

export const secondLargest = (a, b, c) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), c));

// The size of a part of a kind whose size follows from its parameters, or null (mesh and fascia-letters need the vertices).
export function partElementSize(part) {
  switch (part.kind) {
    case 'box':
    case 'sphere':
      return secondLargest(Math.abs(part.size[0]), Math.abs(part.size[1]), Math.abs(part.size[2]));
    case 'cylinder':
      return 2 * Math.max(Math.abs(part.top), Math.abs(part.bottom));
    case 'beam':
      return 2 * Math.abs(part.radius);
    default:
      return null;
  }
}

// Eigenvectors of a symmetric 3 x 3 matrix (row-major, 9 numbers) by cyclic Jacobi rotations; returns the three axes as
// [x, y, z] triples.
function principalAxes(m) {
  const a = [...m];
  const v = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  for (let sweep = 0; sweep < 32; sweep++) {
    const off = Math.abs(a[1]) + Math.abs(a[2]) + Math.abs(a[5]);
    if (off < 1e-18) break;
    for (const [p, q] of [[0, 1], [0, 2], [1, 2]]) {
      const apq = a[p * 3 + q];
      if (Math.abs(apq) < 1e-30) continue;
      const theta = (a[q * 3 + q] - a[p * 3 + p]) / (2 * apq);
      const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < 3; k++) {
        const akp = a[k * 3 + p], akq = a[k * 3 + q];
        a[k * 3 + p] = c * akp - s * akq;
        a[k * 3 + q] = s * akp + c * akq;
      }
      for (let k = 0; k < 3; k++) {
        const apk = a[p * 3 + k], aqk = a[q * 3 + k];
        a[p * 3 + k] = c * apk - s * aqk;
        a[q * 3 + k] = s * apk + c * aqk;
      }
      for (let k = 0; k < 3; k++) {
        const vkp = v[k * 3 + p], vkq = v[k * 3 + q];
        v[k * 3 + p] = c * vkp - s * vkq;
        v[k * 3 + q] = s * vkp + c * vkq;
      }
    }
  }
  return [0, 1, 2].map(i => [v[i], v[3 + i], v[6 + i]]);
}

// Second-largest extent of `count` points (x, y, z consecutive in `xyz`, read through `at(k)` -> point number) in the frame
// of their principal axes; the axis-aligned box if the covariance is degenerate. `at` null: points 0..count-1.
export function orientedSecondExtent(xyz, count, at = null) {
  const point = k => (at ? at[k] : k) * 3;
  let n = 0, mx = 0, my = 0, mz = 0;
  const lo = [Infinity, Infinity, Infinity], hi = [-Infinity, -Infinity, -Infinity];
  for (let k = 0; k < count; k++) {
    const j = point(k);
    mx += xyz[j]; my += xyz[j + 1]; mz += xyz[j + 2];
    for (let c = 0; c < 3; c++) { lo[c] = Math.min(lo[c], xyz[j + c]); hi[c] = Math.max(hi[c], xyz[j + c]); }
    n++;
  }
  if (!n) return 0;
  const aabb = secondLargest(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]);
  if (n < 3) return aabb;
  mx /= n; my /= n; mz /= n;
  let xx = 0, xy = 0, xz = 0, yy = 0, yz = 0, zz = 0;
  for (let k = 0; k < count; k++) {
    const j = point(k), x = xyz[j] - mx, y = xyz[j + 1] - my, z = xyz[j + 2] - mz;
    xx += x * x; xy += x * y; xz += x * z; yy += y * y; yz += y * z; zz += z * z;
  }
  const trace = xx + yy + zz;
  if (!(trace > 1e-12)) return aabb;
  const axes = principalAxes([xx / n, xy / n, xz / n, xy / n, yy / n, yz / n, xz / n, yz / n, zz / n]);
  const extent = [];
  for (const [ax, ay, az] of axes) {
    let min = Infinity, max = -Infinity;
    for (let k = 0; k < count; k++) {
      const j = point(k), d = xyz[j] * ax + xyz[j + 1] * ay + xyz[j + 2] * az;
      if (d < min) min = d;
      if (d > max) max = d;
    }
    extent.push(max - min);
  }
  const size = secondLargest(...extent);
  return Number.isFinite(size) ? size : aabb;
}

// The connected components of a mesh part: triangles that share a vertex position (equal within 1 mm) are one element.
// `vertices` is [[x, y, z], ...], `faces` the flat index list (three per triangle). Returns {count, triangleElement
// (Int32Array, the element of each triangle, -1 for a triangle with a missing vertex), sizes (Float64Array per element)}.
export function meshElements(vertices, faces) {
  const triangles = Math.floor(faces.length / 3);
  const weld = new Int32Array(vertices.length);
  const seen = new Map();
  for (let i = 0; i < vertices.length; i++) {
    const [x, y, z] = vertices[i];
    const key = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
    const first = seen.get(key);
    if (first === undefined) { seen.set(key, i); weld[i] = i; } else weld[i] = first;
  }
  const parent = new Int32Array(vertices.length);
  for (let i = 0; i < parent.length; i++) parent[i] = i;
  const find = i => {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  };
  const valid = new Uint8Array(triangles);
  for (let t = 0; t < triangles; t++) {
    const a = faces[3 * t], b = faces[3 * t + 1], c = faces[3 * t + 2];
    if (!(a >= 0 && a < vertices.length && b >= 0 && b < vertices.length && c >= 0 && c < vertices.length)) continue;
    valid[t] = 1;
    for (const other of [b, c]) {
      const ra = find(weld[a]), ro = find(weld[other]);
      if (ro !== ra) parent[ro] = ra;
    }
  }
  const triangleElement = new Int32Array(triangles).fill(-1);
  const elementOf = new Map(), members = [];
  const used = new Map();
  for (let t = 0; t < triangles; t++) {
    if (!valid[t]) continue;
    const root = find(weld[faces[3 * t]]);
    let element = elementOf.get(root);
    if (element === undefined) { element = members.length; elementOf.set(root, element); members.push([]); }
    triangleElement[t] = element;
    for (let k = 0; k < 3; k++) {
      const vertex = weld[faces[3 * t + k]];
      if (!used.has(vertex)) { used.set(vertex, element); members[element].push(vertex); }
    }
  }
  const sizes = new Float64Array(members.length);
  const xyz = new Float64Array(vertices.length * 3);
  vertices.forEach(([x, y, z], i) => { xyz[3 * i] = x; xyz[3 * i + 1] = y; xyz[3 * i + 2] = z; });
  members.forEach((list, element) => { sizes[element] = orientedSecondExtent(xyz, list.length, list); });
  return {count: members.length, triangleElement, sizes};
}
