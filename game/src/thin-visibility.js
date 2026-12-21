// Thin street strips by projected width (device profile `thinStreetMinPixels`: 0.75 px on the phone profiles, 0 = off on desktop; docs/GEOMETRY-AUDIT.md).
//
// Kerbs, markings and trolley wires are meshes of their own in every leaf (street-space.js, mesh names `kerb`, `marking`,
// `wire`), and they are a few centimetres to a few decimetres wide. Far from the camera they project to a fraction of a pixel
// and cost triangles and a draw each for no visible line. A leaf's mesh of such a kind is hidden while the width
// of the kind, seen from the nearest point of the leaf's bounds, projects to fewer than `minPixels`, and shown again
// only once it projects to `minPixels` plus a margin (`THIN_HYSTERESIS`), so a camera hovering at the limit does not make it
// flicker. HLOD parents never have these kinds (hlod.js dropBelow), so only leaves are asked.
//
// Pure functions: no THREE, no DOM. tiles.js (createTileModel, updateThinStreet) applies them to the loaded leaves.
import {pixelScale} from './hlod.js';

// Nominal widths in metres, from the strips street-space.js emits. A kerb top is 0.18 m (the 0.14 m faces add no width
// from above), a trolley wire 0.054 m. The `marking` mesh mixes widths: lane dashes 0.13 m (the bulk by triangles), cycle
// lane edge lines 0.14 m, transit lane boundaries 0.22 m, cycle symbols and split path lines 0.09 m, crossing bars
// 0.48 m. The nominal 0.13 m hides the whole mesh, so a crossing's bars go with the lane dashes.
export const THIN_WIDTHS = Object.freeze({kerb: 0.18, marking: 0.13, wire: 0.054});

// A hidden mesh comes back when it projects to this much more than the limit (15 percent).
export const THIN_HYSTERESIS = 0.15;

// Pixels a width of `widthM` covers at `distance` metres (the screen size of an element: hlod.js pixelScale).
export function thinPixels(widthM, distance, viewportHeight, fovDegrees) {
  return widthM * pixelScale(viewportHeight, fovDegrees) / Math.max(1e-6, distance);
}

// The farthest distance at which `widthM` still projects to `minPixels`: beyond it a visible mesh is hidden.
export function thinHideDistance(widthM, minPixels, viewportHeight, fovDegrees) {
  return widthM * pixelScale(viewportHeight, fovDegrees) / minPixels;
}

// The distance inside which a hidden mesh comes back (the margin nearer than the hide distance).
export function thinShowDistance(widthM, minPixels, viewportHeight, fovDegrees, hysteresis = THIN_HYSTERESIS) {
  return thinHideDistance(widthM, minPixels, viewportHeight, fovDegrees) / (1 + hysteresis);
}

// Whether a leaf's mesh of this width is drawn. `distance` is from the camera to the nearest point of the leaf's bounds,
// `visible` is what it is now (a new mesh is drawn). `minPixels` of 0 or less, or a missing view, keep everything.
export function thinVisible({distance, viewportHeight, fovDegrees, widthM, minPixels, visible = true, hysteresis = THIN_HYSTERESIS}) {
  if (!(minPixels > 0) || !(viewportHeight > 0) || !(fovDegrees > 0) || !(widthM > 0)) return true;
  const pixels = thinPixels(widthM, distance, viewportHeight, fovDegrees);
  return visible ? pixels >= minPixels : pixels >= minPixels * (1 + hysteresis);
}

// The thin meshes of a tile's street group and of its deck street groups: every object named after a thin kind.
export function thinMeshesOf(root) {
  const found = [];
  root?.traverse?.(object => { if (object.isMesh && Object.hasOwn(THIN_WIDTHS, object.name)) found.push(object); });
  return found;
}

// Applies the rule to a list of meshes ({name, visible}) at one distance. Returns how many changed.
export function applyThinVisibility(meshes, view) {
  let changed = 0;
  for (const mesh of meshes) {
    const visible = thinVisible({...view, widthM: THIN_WIDTHS[mesh.name], visible: mesh.visible});
    if (visible !== mesh.visible) { mesh.visible = visible; changed++; }
  }
  return changed;
}
