// SPDX-License-Identifier: GPL-3.0-or-later
// Groups for the geometry audit (docs/GEOMETRY-AUDIT.md, "Building forms"): which building form and family each entry
// of a tile's building batches belongs to. Read-only: it uses the tile's source features and the roof builder's own
// predicate, and edits nothing in game/src.
//
// computeTile gives every footprint part that wrote fabric triangles one tile-wide entry; `result.entries.refs[entry]` is the
// reference number of its feature, `section << 24 | index` (geometry.js tileOutput), and section 0 is `tile.buildings`.
// The batches (`items[].entries`, `items[].ends`) list those entries in draw order.
import {fabricRoof} from '../../src/fabric-roofs.js';
import {footprintShape} from '../../src/footprint-shape.js';
import {tileFrame} from '../../src/geometry.js';

const SECTION = 2 ** 24;

// Marks the irregular hip (fabricRoof: a hipped roof with a courtyard or a footprint filling under 74 percent of its
// frame), which the builder samples on a grid of about a metre. fabricRoof returns `faceSamples` only in that case. The
// predicate does not depend on the grid, so a coarse one keeps this call cheap, and it never merges cells.
export function isIrregularHip(shape, height = 10) {
  try {
    return fabricRoof(shape, 'hipped', height, {minGrid: 1000, mergeCells: false}).faceSamples !== null;
  } catch {
    return false;
  }
}

function polygonsOf(geometry) {
  if (geometry?.type === 'Polygon') return [geometry.coordinates];
  if (geometry?.type === 'MultiPolygon') return geometry.coordinates;
  return [];
}

// `form` of an entry: the roof form `feature.properties.fabric.roof` ('hipped', 'gabled', 'flat', ...); a hipped roof that is
// an irregular hip is 'hipped:irregular'. `family`: `fabric.family`. Entries of features without fabric (status massing) are
// 'massing'. A multi-part footprint is irregular when any of its polygons is (entries do not name their polygon).
// Returns {form: [key per entry], family: [key per entry]}, indexed by the tile-wide entry.
export function buildingEntryGroups(tile, result, info = {}, {irregular = isIrregularHip} = {}) {
  const refs = result.entries?.refs ?? [];
  const frame = tileFrame(tile, info);
  const form = new Array(refs.length), family = new Array(refs.length);
  const cache = new Map();
  const classify = feature => {
    const fabric = feature?.properties?.fabric;
    if (!fabric) return {form: feature ? 'massing' : 'unknown', family: feature ? 'massing' : 'unknown'};
    let key = String(fabric.roof ?? 'unknown');
    if (key === 'hipped') {
      const height = feature.properties.height_m;
      const hip = polygonsOf(feature.geometry).some(rings => {
        const shape = footprintShape(rings, frame.project);
        return shape && irregular(shape, height);
      });
      if (hip) key = 'hipped:irregular';
    }
    return {form: key, family: String(fabric.family ?? 'unknown')};
  };
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    const feature = ref >= 0 && ref < SECTION ? tile.buildings?.[ref] : undefined;
    if (!cache.has(feature)) cache.set(feature, classify(feature));
    ({form: form[i], family: family[i]} = cache.get(feature));
  }
  return {form, family};
}
