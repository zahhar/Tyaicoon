// A small builder of low-poly models: boxes, cylinders and wedges moved by a stack of placements and merged into one geometry with
// a colour per vertex, so a machine or a scaffold is one draw call. Units are metres, y up; a model faces +x.
import * as THREE from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';

export class Parts {
  constructor() { this.list = []; this.m = new THREE.Matrix4(); this.stack = []; }
  push(x = 0, y = 0, z = 0, yaw = 0, pitch = 0, roll = 0) {
    this.stack.push(this.m.clone());
    const local = new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(roll, yaw, pitch, 'YZX')), new THREE.Vector3(1, 1, 1));
    this.m.multiply(local);
    return this;
  }
  pop() { this.m = this.stack.pop(); return this; }
  add(geometry, color) {
    const g = geometry.index ? geometry.toNonIndexed() : geometry;
    g.deleteAttribute('uv');
    g.applyMatrix4(this.m);
    const c = new THREE.Color(color), n = g.getAttribute('position').count, colors = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) colors.set([c.r, c.g, c.b], i * 3);
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.list.push(g);
    return this;
  }
  box(x, y, z, w, h, d, color) { return this.add(new THREE.BoxGeometry(w, h, d).translate(x, y, z), color); }
  // A cylinder along y, or along x / z with `axis`; rTop 0 makes a cone.
  cyl(x, y, z, rTop, rBottom, h, color, {axis = 'y', segments = 10} = {}) {
    const g = new THREE.CylinderGeometry(rTop, rBottom, h, segments);
    if (axis === 'x') g.rotateZ(Math.PI / 2); else if (axis === 'z') g.rotateX(Math.PI / 2);
    return this.add(g.translate(x, y, z), color);
  }
  sphere(x, y, z, r, color, segments = 8) { return this.add(new THREE.SphereGeometry(r, segments, Math.max(4, segments - 2)).translate(x, y, z), color); }
  // A triangular prism: a roof ridge or a ramp. Base w (x) by d (z), height h, ridge along z.
  wedge(x, y, z, w, h, d, color) {
    const s = new THREE.Shape([new THREE.Vector2(-w / 2, 0), new THREE.Vector2(w / 2, 0), new THREE.Vector2(0, h)]);
    const g = new THREE.ExtrudeGeometry(s, {depth: d, bevelEnabled: false}).translate(0, 0, -d / 2);
    return this.add(g.translate(x, y, z), color);
  }
  build() {
    if (!this.list.length) return new THREE.BufferGeometry();
    const merged = mergeGeometries(this.list, false);
    for (const g of this.list) g.dispose();
    this.list = [];
    merged.computeBoundingSphere();
    return merged;
  }
}

// Transparent only to be drawn in order with the pits (pit.js): nothing about it is see-through.
export const MATERIAL = new THREE.MeshStandardMaterial({vertexColors: true, roughness: 0.82, metalness: 0.08, transparent: true});
MATERIAL.userData.snow = 0.3;   // machines and fences keep a little snow in Christmas mode, not a white blanket
