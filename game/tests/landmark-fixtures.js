// Fictional landmark data shared by landmark-tiers.test.js. Not a test (the runner takes *.test.js). It imports nothing from
// src/, so a script can load it beside another copy of the source (the hash constants of landmark-tiers.test.js were taken
// from the code before landmark tiers existed).
import crypto from 'node:crypto';

export const ORIGIN = [25.255, 54.7];
const metresLon = 111320 * Math.cos(ORIGIN[1] * Math.PI / 180), metresLat = 111132;
export const lonLat = (x, z) => [ORIGIN[0] + x / metresLon, ORIGIN[1] - z / metresLat];
export const square = (x0, z0, x1, z1) => [[lonLat(x0, z0), lonLat(x1, z0), lonLat(x1, z1), lonLat(x0, z1), lonLat(x0, z0)]];

export const manifest = {version: 3, origin: ORIGIN, tile_size_m: 500, bbox: [...lonLat(0, 2000), ...lonLat(2000, 0)],
  terrain: {datum_m: 100}, totals: {land_cover: 0}};

// A model with one part of every kind and a size in each of several tiers. Sizes are the second-largest extent of an element.
export const PARTS = {
  slab: {kind: 'box', size: [12, 0.4, 12], center: [0, 0.2, 0], color: '#b0a090'},                 // 12 m: base
  hall: {kind: 'box', size: [8, 6, 8], center: [0, 3.4, 0], color: '#a05040'},                     // 8 m: base
  rail: {kind: 'box', size: [20, 0.1, 0.1], center: [0, 6.5, 0], color: '#303030'},                // long but 0.1 m: tier 6
  mast: {kind: 'cylinder', top: 0.6, bottom: 0.6, height: 9, sides: 8, center: [7, 4.5, 0], color: '#406080'},  // 1.2 m: tier 2
  wire: {kind: 'beam', start: [0, 10, 0], end: [0, 10, 15], radius: 0.05, sides: 6, color: '#202020'},          // 0.1 m: tier 6
  ball: {kind: 'sphere', size: [0.5, 0.5, 0.5], sides: 8, center: [-6, 2, -6], color: '#c0c0a0'},               // 0.5 m: tier 4
  // Two detached pieces in one mesh part: a 5 m panel (base) and a 0.3 m plate (tier 5).
  panels: {kind: 'mesh', color: '#708090',
    vertices: [[-2.5, 7, -2.5], [2.5, 7, -2.5], [2.5, 7, 2.5], [-2.5, 7, 2.5], [10, 3, 0], [10.3, 3, 0], [10.3, 3.3, 0], [10, 3.3, 0]],
    faces: [[0, 1, 2], [0, 2, 3], [4, 5, 6], [4, 6, 7]]},
};
// The tier of each part above (landmark-tiers.js LANDMARK_TIER_SIZES).
export const PART_TIERS = {slab: 0, hall: 0, rail: 6, mast: 2, wire: 6, ball: 4};

export const modelSpec = (target, origin = ORIGIN, names = Object.keys(PARTS)) => ({target, origin, parts: names.map(name => PARTS[name])});
// A model with a street finish: everything in it stays base.
export const texturedSpec = (target, origin = ORIGIN) => ({target, origin, parts: [
  {kind: 'box', size: [10, 0.2, 10], center: [0, 0.1, 0], color: '#808080', street_finish: 'paving'},
  {kind: 'box', size: [10, 0.1, 0.1], center: [0, 1, 0], color: '#303030'},
]});

// A leaf with two buildings that have models (one textured), a memorial point with a model, an ordinary building and a street.
export function fictionalLeaf() {
  const fabric = (id, polygon, height, family, roof) => ({type: 'Feature', id, geometry: {type: 'Polygon', coordinates: polygon},
    properties: {height_m: height, height_status: 'Observed', fabric: {family, roof}}});
  const building = (id, polygon, height) => ({type: 'Feature', id, geometry: {type: 'Polygon', coordinates: polygon},
    properties: {height_m: height, height_status: 'Observed'}});
  return {
    version: 3, column: 2, row: 1, bbox: [...lonLat(1000, 1000), ...lonLat(1500, 500)],
    buildings: [
      building('hall', square(1100, 700, 1124, 716), 14),
      building('shed', square(1140, 700, 1160, 712), 6),
      fabric('plain', square(1180, 700, 1210, 722), 22, 'panel', 'flat'),
    ],
    geography: [
      {type: 'Feature', id: 'street', geometry: {type: 'LineString', coordinates: [lonLat(1050, 650), lonLat(1480, 660)]},
        properties: {kind: 'road', surface: 'asphalt', width: 8, lanes: 2, sidewalk: {left: 'yes', right: 'yes'}}},
      {type: 'Feature', id: 'stone', geometry: {type: 'Point', coordinates: lonLat(1300, 800)}, properties: {kind: 'memorial'}},
    ],
    context: [], vegetation: [], land_cover: null,
    architecture: [
      modelSpec('hall', lonLat(1112, 708)),
      texturedSpec('shed', lonLat(1150, 706)),
      modelSpec('stone', lonLat(1300, 800), ['mast', 'rail', 'ball', 'panels']),
    ],
    terrain: {bbox: [lonLat(900, 1100)[0], lonLat(1600, 400)[1], lonLat(1600, 400)[0], lonLat(900, 1100)[1]], rows: 8, columns: 8,
      elevations: Array.from({length: 64}, (_, i) => 120 + (i % 8) * 0.5 + Math.floor(i / 8) * 0.25)},
  };
}

// A digest of any packed value: typed arrays by their bytes, plain objects by sorted keys.
export function digest(value) {
  const hash = crypto.createHash('sha256');
  const walk = v => {
    if (ArrayBuffer.isView(v)) hash.update(`<${v.constructor.name}:${v.length}>`), hash.update(Buffer.from(v.buffer, v.byteOffset, v.byteLength));
    else if (Array.isArray(v)) { hash.update('['); for (const item of v) walk(item); hash.update(']'); }
    else if (v && typeof v === 'object') { hash.update('{'); for (const key of Object.keys(v).sort()) { hash.update(key + ':'); walk(v[key]); } hash.update('}'); }
    else hash.update(JSON.stringify(v) ?? 'undefined');
  };
  walk(value);
  return hash.digest('hex');
}

// What a landmarkGeometry result holds, as plain packed data.
export function geometryData({geometry, finishes}) {
  const attributes = {};
  for (const [name, attribute] of Object.entries(geometry.attributes)) attributes[name] = attribute.array;
  return {attributes, index: geometry.index?.array ?? null, groups: geometry.groups, finishes};
}
