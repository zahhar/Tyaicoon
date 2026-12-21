// Landmark detail tiers (scene setting `geometry.landmark_tiers`, device profile `landmarkDetailMinPixels`; docs/GEOMETRY-AUDIT.md).
//
// A landmark is a model of boxes, cylinders, beams, spheres and meshes, and most of its triangles belong to small elements
// (ribs, mullions, window frames, railings). A tiered leaf writes the index of every landmark batch in size tiers: first all
// triangles of the elements that are 2.5 m or more across (the base, always drawn), then tier 1, tier 2 and so on down to the
// elements under 0.2 m, each tier across all landmarks of the batch. Far from the camera only a prefix of the index is drawn
// (geometry.setDrawRange), which is the same geometry, the same vertex buffers and the same draw call with fewer triangles.
//
// The size of an element is its second-largest extent in its own oriented frame (see landmark-elements.js), so a long thin rail
// counts as thin. A tier covers the sizes [SIZES[k], SIZES[k - 1]); the last tier holds everything under the last size.
//
// Pure functions: no THREE, no DOM. tiles.js (updateLandmarkDetail) applies the decision to the tiered batch meshes.
import {pixelScale} from './hlod.js';

// Lower bounds of tiers 1..6 (metres). Tier 0, the base, holds everything at or above the first.
export const LANDMARK_TIER_SIZES = Object.freeze([2.5, 1.6, 1.0, 0.6, 0.35, 0.2]);

// Elements at least this share of their model's largest element are base whatever their size (architecture.js landmarkGeometry).
export const LANDMARK_BASE_SHARE = 0.3;

// A tier that is not drawn comes back when its upper bound exceeds the needed size by this much (15 percent).
export const LANDMARK_TIER_HYSTERESIS = 0.15;

// The tier (0 is the base) of an element of `size` metres: the number of bounds above it.
export function tierOfSize(size, sizes = LANDMARK_TIER_SIZES) {
  let tier = 0;
  while (tier < sizes.length && sizes[tier] > size) tier++;
  return tier;
}

// The size in metres that projects to `minPixels` at `distance` metres: tiers whose elements are all smaller are not drawn.
export function neededSize(distance, viewportHeight, fovDegrees, minPixels) {
  return minPixels * Math.max(0, distance) / pixelScale(viewportHeight, fovDegrees);
}

// The highest tier drawn for a leaf `distance` metres away (from the camera to the nearest point of the leaf's bounds).
// Tier k >= 1 holds elements below sizes[k - 1], so it is drawn while that upper bound exceeds the needed size (some
// element in it may still be large enough); the base is always drawn. `current` is the tier drawn now: tiers beyond it come
// back only when their bound exceeds the needed size by `hysteresis`, so a camera hovering at a limit does not make a tier
// flicker. `minPixels` of 0 or less, or a missing view, draw every tier.
export function landmarkDetailTier({distance, viewportHeight, fovDegrees, minPixels, sizes = LANDMARK_TIER_SIZES, current = sizes.length,
  hysteresis = LANDMARK_TIER_HYSTERESIS}) {
  if (!(minPixels > 0) || !(viewportHeight > 0) || !(fovDegrees > 0)) return sizes.length;
  const needed = neededSize(distance, viewportHeight, fovDegrees, minPixels);
  let tier = Math.min(Math.max(0, current), sizes.length);
  while (tier > 0 && !(sizes[tier - 1] > needed)) tier--;
  while (tier < sizes.length && sizes[tier] > needed * (1 + hysteresis)) tier++;
  return tier;
}

// A tiered batch writes its index tier by tier, and inside a tier entry by entry (the order of the batch's `entries`).
//   tierEnds[k]                  triangle index at which tier k ends (cumulative, base first; the last is the batch's triangles)
//   entryEnds[k * entryCount + i] triangle index at which entry i's triangles of tier k end
// so entry i's triangles of tier k are [entryEnds[k * E + i - 1] (or the start of tier k for the first entry), entryEnds[k * E + i]).
// `ends` of such a batch stays what it is for an untiered one, the cumulative triangle COUNT per entry, and is not a range.
export function tierStart(tierEnds, tier) {
  return tier ? tierEnds[tier - 1] : 0;
}

// [first, last) triangles of `entry` in `tier`.
export function tieredEntryRange(tierEnds, entryEnds, entryCount, entry, tier) {
  const at = tier * entryCount + entry;
  return [entry ? entryEnds[at - 1] : tierStart(tierEnds, tier), entryEnds[at]];
}

// The entry (index into the batch's `entries`) that owns triangle `faceIndex`; entryCount when it is beyond the batch.
export function tieredEntryIndexAt(tierEnds, entryEnds, entryCount, faceIndex) {
  let tier = 0;
  while (tier < tierEnds.length && tierEnds[tier] <= faceIndex) tier++;
  if (tier >= tierEnds.length) return entryCount;
  const base = tier * entryCount;
  let lo = 0, hi = entryCount;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (entryEnds[base + mid] <= faceIndex) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// One small integer per triangle: the entry that owns it (what a per-triangle table would hold). For tests, the audit and
// scripts; the viewer uses tieredEntryIndexAt.
export function triangleEntries(tierEnds, entryEnds, entryCount) {
  const total = tierEnds.length ? tierEnds[tierEnds.length - 1] : 0;
  const out = new (entryCount > 65535 ? Uint32Array : Uint16Array)(total);
  for (let tier = 0; tier < tierEnds.length; tier++) {
    for (let entry = 0; entry < entryCount; entry++) {
      const [first, last] = tieredEntryRange(tierEnds, entryEnds, entryCount, entry, tier);
      out.fill(entry, first, last);
    }
  }
  return out;
}

// The batch's index in the order an untiered batch has it: entry by entry, each entry's triangles by tier. `ends` are the
// cumulative triangle counts per entry. Returns a new array of the same type.
export function entryOrderIndex(index, tierEnds, entryEnds, ends) {
  const entryCount = ends.length;
  const out = new index.constructor(index.length);
  let at = 0;
  for (let entry = 0; entry < entryCount; entry++) {
    for (let tier = 0; tier < tierEnds.length; tier++) {
      const [first, last] = tieredEntryRange(tierEnds, entryEnds, entryCount, entry, tier);
      for (let k = first * 3; k < last * 3; k++) out[at++] = index[k];
    }
  }
  return out;
}

// The tier fields of a landmark batch item or record as one object, or null for an untiered batch.
export function tiersOf(item) {
  return item?.tierEnds ? {sizes: item.tierSizes, ends: item.tierEnds, entryEnds: item.tierEntryEnds, entryCount: item.ends.length} : null;
}

// An item of a tiered landmark batch with its index back in entry order and the tier fields removed, so that code reading
// `ends` as triangle ranges (the audit, scripts) sees what an untiered batch looks like. Other items are returned as they are.
export function untieredItem(item) {
  const tiers = tiersOf(item);
  if (!tiers || !item.geometry?.index) return item;
  const {tierSizes, tierEnds, tierEntryEnds, ...rest} = item;
  return {...rest, geometry: {...item.geometry, index: entryOrderIndex(item.geometry.index, tiers.ends, tiers.entryEnds, item.ends)}};
}

// Applies the rule to the tiered batch meshes of one leaf at one distance: each mesh draws the index prefix up to the end of its
// highest tier (geometry.drawRange), and the whole index again (count Infinity, the untouched default) when every tier is drawn.
// Meshes are {geometry, userData: {landmarkTiers: {sizes, ends}}}. The tier drawn now is kept on userData.landmarkTier.
// Returns how many changed.
export function applyLandmarkDetail(meshes, view) {
  let changed = 0;
  for (const mesh of meshes) {
    const tiers = mesh.userData.landmarkTiers;
    if (!tiers) continue;
    const last = tiers.sizes.length;
    const current = mesh.userData.landmarkTier ?? last;
    const tier = landmarkDetailTier({...view, sizes: tiers.sizes, current});
    if (tier === current) continue;
    mesh.userData.landmarkTier = tier;
    const range = mesh.geometry.drawRange;
    range.start = 0;
    range.count = tier >= last ? Infinity : tiers.ends[tier] * 3;
    changed++;
  }
  return changed;
}
