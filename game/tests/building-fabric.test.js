import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {fabricRoof} from '../src/fabric-roofs.js';
import {ordinaryBuilding} from '../src/building-fabric.js';

const path = coords => coords.map(([x, y]) => new THREE.Vector2(x, y));
const outline = path([[0, 0], [24, 0], [24, 16], [0, 16]]);
const area = tri => Math.abs(THREE.ShapeUtils.area(tri));

test('roof planes cover the footprint and keep its courtyard open', () => {
  const shape = new THREE.Shape(outline);
  shape.holes.push(new THREE.Path(path([[6, 4], [6, 12], [18, 12], [18, 4]])));
  for (const name of ['gabled','hipped','flat','mansard','gambrel','pyramidal','shed','round','dome','half-hipped','saltbox','double saltbox']) {
    const roof = fabricRoof(shape, name, 12);
    assert.ok(Math.abs(roof.faces.reduce((sum, tri) => sum + area(tri), 0) - 288) < 0.0001, name);
    for(const face of roof.faces) {
      const c = face[0].clone().add(face[1]).add(face[2]).divideScalar(3);
      assert.ok(area(face) < 1e-8 || !(c.x > 6 && c.x < 18 && c.y > 4 && c.y < 12), name);
      for(const p of face) assert.ok(roof.aboveEave(p) >= -1e-8 && roof.aboveEave(p) <= roof.rise + 1e-8, name);
    }
  }
});

test('one pickable footprint carries the wall, roof and trim within its height envelope', () => {
  for(const [family,roof] of [['timber','gabled'],['panel','flat'],['canopy','flat']]) {
    const feature = {id:'test-building', properties:{height_m:10, fabric:{family, roof}}};
    const mesh = ordinaryBuilding(feature, new THREE.Shape(outline), 2, () => 1.5, () => []);
    mesh.geometry.computeBoundingBox();
    const bounds = mesh.geometry.boundingBox;
    assert.equal(mesh.userData.feature, feature);
    assert.equal(mesh.userData.modeledRoof, roof !== 'flat');
    assert.ok(Math.abs(bounds.min.y - 1.35) < 1e-5);
    assert.ok(Math.abs(bounds.max.y - 12) < 1e-5);
    const {position, uv, color} = mesh.geometry.attributes;
    assert.equal(position.count, uv.count);
    assert.equal(color.count, uv.count);
    assert.ok([...position.array,...uv.array].every(Number.isFinite));
  }
});

// Far HLOD parents (REPORT.md section 21): irregular hips on a coarser grid cover the same footprint within the
// same height envelope with far fewer faces, and the far wall form keeps the shell from the ground to the eave.
test('a coarser grid cuts an irregular hip into fewer faces over the same footprint and heights', () => {
  const shape = new THREE.Shape(path([[0, 0], [60, 0], [60, 40], [40, 40], [40, 14], [0, 14]]));
  const fine = fabricRoof(shape, 'hipped', 14), coarse = fabricRoof(shape, 'hipped', 14, {minGrid: 4});
  assert.ok(fine.faceSamples && coarse.faceSamples);
  assert.ok(coarse.faces.length * 4 < fine.faces.length, `${coarse.faces.length} vs ${fine.faces.length}`);
  const cover = roof => roof.faces.reduce((sum, tri) => sum + area(tri), 0);
  assert.ok(Math.abs(cover(coarse) - cover(fine)) < 1e-4);
  assert.equal(coarse.rise, fine.rise);
  const top = roof => Math.max(...roof.faceSamples.map(s => s.height));
  assert.ok(Math.abs(top(coarse) - top(fine)) <= 0.5, `${top(coarse)} vs ${top(fine)}`);
});

test('the far wall form reaches from the ground to the eave without sub-metre bands', async () => {
  const {appendOrdinaryBuilding} = await import('../src/building-fabric.js');
  const shape = new THREE.Shape(outline);
  for (const [family, roof] of [['plaster', 'hipped'], ['panel', 'flat'], ['brick', 'gabled']]) {
    const feature = {id: 'far-' + family, properties: {height_m: 12, fabric: {family, roof}}};
    const full = appendOrdinaryBuilding(feature, shape, 2, () => 1.5, {positions: [], uvs: [], colors: []}, [0, 0], {dropBelow: 1});
    const out = {positions: [], uvs: [], colors: []};
    const far = appendOrdinaryBuilding(feature, shape, 2, () => 1.5, out, [0, 0], {dropBelow: 1, roofGrid: 4});
    assert.ok(far.end < full.end, family);
    const ys = out.positions.filter((_, i) => i % 3 === 1);
    assert.ok(Math.abs(Math.min(...ys) - 1.35) < 1e-5, family);
    assert.ok(Math.abs(Math.max(...ys) - 14) < 1e-5, family);
    assert.equal(out.uvs.length / 2, out.positions.length / 3);
  }
});

// The coplanar merge of irregular-hip cells is lossless: the merged roof covers the same footprint, and at every
// point its interpolated height and normal equal those of the cells (REPORT.md section 26).
test('merging coplanar hip cells keeps the surface and removes most triangles', async () => {
  const {fabricRoof: roofOf} = await import('../src/fabric-roofs.js');
  const shape = new THREE.Shape([[0, 0], [70, 0], [70, 50], [50, 50], [50, 15], [20, 15], [20, 50], [0, 50]]
    .map(([x, y]) => new THREE.Vector2(x, y)));
  const cells = roofOf(shape, 'hipped', 18, {mergeCells: false});
  const merged = roofOf(shape, 'hipped', 18);
  assert.ok(merged.faces.length < 0.5 * cells.faces.length, `${merged.faces.length} of ${cells.faces.length} triangles`);
  const area = roof => roof.faces.reduce((sum, [a, b, c]) => sum + Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) / 2, 0);
  assert.ok(Math.abs(area(merged) - area(cells)) < 1e-6);
  const surface = (roof, x, y) => {
    for (let f = 0; f < roof.faces.length; f++) {
      const [a, b, c] = roof.faces[f];
      const det = (b.y - c.y) * (a.x - c.x) + (c.x - b.x) * (a.y - c.y);
      const u = ((b.y - c.y) * (x - c.x) + (c.x - b.x) * (y - c.y)) / det;
      const v = ((c.y - a.y) * (x - c.x) + (a.x - c.x) * (y - c.y)) / det;
      const w = 1 - u - v;
      if (u < -1e-9 || v < -1e-9 || w < -1e-9) continue;
      const s = roof.faceSamples.slice(3 * f, 3 * f + 3);
      const normal = s[0].normal.clone().multiplyScalar(u).addScaledVector(s[1].normal, v).addScaledVector(s[2].normal, w);
      return {height: u * s[0].height + v * s[1].height + w * s[2].height, normal};
    }
    return null;
  };
  let checked = 0;
  for (let x = 0.37; x < 70; x += 1.13) for (let y = 0.29; y < 50; y += 1.07) {
    const before = surface(cells, x, y);
    if (!before) continue;
    const after = surface(merged, x, y);
    assert.ok(after, `merged roof has a hole at ${x}, ${y}`);
    assert.ok(Math.abs(after.height - before.height) < 1e-6, `height differs at ${x}, ${y}`);
    assert.ok(after.normal.distanceTo(before.normal) < 1e-6, `normal differs at ${x}, ${y}`);
    checked++;
  }
  assert.ok(checked > 1000);
});

// A city says what its ordinary building is in the `defaults` block of its fabric file (harness/ordinary_defaults.py).
// The harness writes the result onto each building's fabric record and the tile's render file carries it, so the
// detailed view reads it from there: a variant's wall colour, the default roof finish, no chimney and the storeys.
test('the detailed building reads the look a city variant and the city defaults chose', async () => {
  const {appendOrdinaryBuilding} = await import('../src/building-fabric.js');
  const shape = new THREE.Shape(outline);
  const build = (fabric, finish) => {
    const out = {positions: [], uvs: [], colors: []};
    const feature = {id: 'defaults-test', properties: {height_m: 10, fabric: {family: 'brick', roof: 'gabled', ...fabric}, ...(finish ? {finish} : {})}};
    return {out, part: appendOrdinaryBuilding(feature, shape, 0, () => 0, out)};
  };
  const wallRows = ({out, part}) => Math.max(...out.uvs.slice(0, part.wallEnd * 2).filter((_, i) => i % 2));
  const plain = build({});
  assert.equal(plain.part.wallColor, undefined);
  assert.equal(build({wall_color: '#c46a4f'}).part.wallColor, '#c46a4f');
  assert.equal(build({wall_color: '#c46a4f'}, {wall_color: '#336699'}).part.wallColor, '#336699', 'a mapped wall colour still wins');
  assert.ok(['tile', 'metal'].includes(plain.part.roofFinish));
  assert.equal(build({roof_finish: 'felt'}).part.roofFinish, 'felt');
  assert.equal(build({roof_finish: 'metal'}, {roof_material: 'roof_tiles'}).part.roofFinish, 'tile', 'a mapped roof material still wins');
  assert.ok(build({chimney: false}).part.end < plain.part.end, 'no chimney stack');
  assert.equal(build({chimney: true}).part.end, plain.part.end);
  assert.equal(wallRows(plain), 2);
  assert.equal(wallRows(build({storey_m: 1.8})), 3);
  const out = {positions: [], uvs: [], colors: []};
  const feature = {id: 'defaults-floors', properties: {height_m: 10, floors: 2, fabric: {family: 'brick', roof: 'gabled', storey_m: 1.8}}};
  assert.equal(wallRows({out, part: appendOrdinaryBuilding(feature, shape, 0, () => 0, out)}), 2, 'mapped storeys still win');
});
