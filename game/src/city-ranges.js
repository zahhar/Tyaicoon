// The base grid and the shoreline walls span the entire map. Both are static
// receivers. Keep their original vertex data, sorting and one draw per mesh.
import {Box3, BufferAttribute, DynamicDrawUsage, Frustum, Matrix4} from 'three';

const clip = new Matrix4(), frustum = new Frustum();
const PAD = 0.25; // Float rounding at a clip plane, in local metres.

function install(mesh, select) {
  const {geometry, material} = mesh, {position} = geometry.attributes;
  const {index, drawRange} = geometry;
  const range = {start: 0, count: 0};
  mesh.onBeforeRender = function (renderer, scene, camera, shape, mat, group) {
    if (this !== mesh || shape !== geometry || mat !== material || group || mat.wireframe ||
        mat.displacementMap || shape.index !== index || shape.attributes.position !== position ||
        shape.drawRange !== drawRange || drawRange.start || drawRange.count !== Infinity) return;
    clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse).multiply(mesh.matrixWorld);
    frustum.setFromProjectionMatrix(clip, camera.coordinateSystem, camera.reversedDepth);
    if (select(frustum, range)) shape.drawRange = range;
  };
  mesh.onAfterRender = function () {
    if (this !== mesh || geometry.drawRange !== range) return;
    geometry.drawRange = drawRange;
    geometry.index = index;
  };
}

// Grid triangles are already in row order. Test whole bands at each end
// in small boxes: a single box across the map reaches into a tilted view
// even when its entire row is outside. No new vertices or index uploads.
export function trimTerrainRows(mesh, columns, rows) {
  const {geometry} = mesh, {min, max} = geometry.boundingBox;
  const cells = columns - 1, lines = rows - 1;
  const step = 16, rowSize = cells * 6;
  if (lines <= step || !rowSize) return;
  const positions = geometry.attributes.position.array;
  const box = new Box3();
  box.min.y = min.y - PAD;
  box.max.y = max.y + PAD;
  function intersects(view, first, last) {
    box.min.z = positions[first * columns * 3 + 2] - PAD;
    box.max.z = positions[last * columns * 3 + 2] + PAD;
    for (let x = 0; x < cells; x += step) {
      box.min.x = positions[x * 3] - PAD;
      box.max.x = positions[Math.min(x + step, cells) * 3] + PAD;
      if (view.intersectsBox(box)) return true;
    }
    return false;
  }
  install(mesh, (view, range) => {
    let first = 0, last = lines;
    while (first < last && !intersects(view, first, Math.min(first + step, last))) first += step;
    while (last > first && !intersects(view, Math.max(first, last - step), last)) last -= step;
    range.start = Math.min(first, lines) * rowSize;
    range.count = Math.max(last - first, 0) * rowSize;
    return true;
  });
}

// A ring can wind through many districts. Record one box per 64 wall
// segments, breaking at every new lake so distant waters never share a box.
export function bankSections() {
  const sections = [];
  let box, start;
  return {
    segment(first, a, b, newRing) {
      if (newRing || first - start >= 64 * 6) {
        start = first;
        box = new Box3();
        sections.push({box, start, end: first, visible: false});
      }
      // Neighbouring edges share x/z, but a river cut can start deeper.
      extend(a);
      extend(b);
      sections[sections.length - 1].end = first + 6;
    },
    install(mesh) {
      const {geometry} = mesh;
      const capacity = Math.min(geometry.attributes.position.count / 2, 65536);
      if (capacity < 4096) return;
      const index = new BufferAttribute(new Uint32Array(capacity), 1).setUsage(DynamicDrawUsage);
      // The bank is normally non-indexed. Expose the temporary element
      // buffer to Three's geometry disposal listener as well as the draw.
      const dispose = geometry.dispose;
      geometry.dispose = function () {
        const previous = this.index;
        this.index = index;
        try { dispose.call(this); } finally { this.index = previous; }
      };
      let dirty = true;
      install(mesh, (view, range) => {
        let count = 0;
        for (const section of sections) {
          const visible = view.intersectsBox(section.box);
          if (visible !== section.visible) {
            section.visible = visible;
            dirty = true;
          }
          if (visible) count += section.end - section.start;
          if (count > capacity) return false; // City overview uses the original full draw.
        }
        if (count && dirty) {
          let n = 0;
          for (const {start, end, visible} of sections) {
            if (visible) for (let i = start; i < end; i++) index.array[n++] = i;
          }
          index.clearUpdateRanges();
          index.addUpdateRange(0, count);
          index.needsUpdate = true;
          dirty = false;
        }
        if (count) geometry.index = index;
        range.count = count;
        return true;
      });
    },
  };
  function extend({x, z, bottom, top}) {
    box.min.x = Math.min(box.min.x, x - PAD);
    box.min.y = Math.min(box.min.y, bottom - PAD);
    box.min.z = Math.min(box.min.z, z - PAD);
    box.max.x = Math.max(box.max.x, x + PAD);
    box.max.y = Math.max(box.max.y, top + PAD);
    box.max.z = Math.max(box.max.z, z + PAD);
  }
}
