import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import * as THREE from 'three';
import {appendOrdinaryBuilding, bayWidths, entryColors, ordinaryBuilding} from '../src/building-fabric.js';
import {facadeName, fabricLayers, familyNames, paintFacade, palettes, wallOf} from '../src/fabric-materials.js';

const path = coords => coords.map(([x, y]) => new THREE.Vector2(x, y));
const rect = () => new THREE.Shape(path([[0, 0], [24, 0], [24, 16], [0, 16]]));
const court = () => {
  const shape = rect();
  shape.holes.push(new THREE.Path(path([[6, 4], [6, 12], [18, 12], [18, 4]])));
  return shape;
};
const build = (family, roof, height, floors, shape = rect(), extra = {}, options = {}) => {
  const out = {positions: [], uvs: [], colors: []};
  const feature = {id: 'f-' + family, properties: {height_m: height, floors, fabric: {family, roof, ...extra}}};
  return {out, part: appendOrdinaryBuilding(feature, shape, 2, () => 1.5, out, [0, 0], options)};
};

// Frozen from the renderer before the shopfront family existed: vertex count, wall end and a hash of the positions,
// uvs and colours of a 24 x 16 m footprint, 10 m high, so a change to an existing family shows here. Values are
// rounded to 1e-6 before hashing: Math.sin and Math.cos differ in the last bits between V8 versions (Node 22 and 24).
const before = {
  plaster: {flat: [144, 24, 'a0869edd9cc3'], gabled: [186, 24, 'afdbf7017707'], hipped: [198, 24, '642580b45ed9']},
  brick: {flat: [144, 24, 'a0869edd9cc3'], gabled: [186, 24, '15cccd2aa385'], hipped: [198, 24, '1de518f9c049']},
  timber: {flat: [144, 24, '739ea532a9df'], gabled: [186, 24, '0ff4c46b4ac6'], hipped: [198, 24, '6c6173d4380d']},
  panel: {flat: [390, 24, '66d13c52dd85'], gabled: [228, 24, '03d1c0c5b91b'], hipped: [240, 24, 'debb897aebdb']},
  office: {flat: [198, 24, '4096b2881f5e'], gabled: [132, 24, '0cdd46a5196b'], hipped: [144, 24, '97033e4b33ac']},
  hall: {flat: [198, 24, 'f0d6b9cf17be'], gabled: [132, 24, 'f1ea030d7bc2'], hipped: [144, 24, '232cf23568c3']},
  service: {flat: [126, 24, 'de3ae59f15c0'], gabled: [114, 24, '859a529bcaa5'], hipped: [126, 24, 'f1a9ae64e524']},
  canopy: {flat: [126, 0, '03300e5581cc'], gabled: [162, 0, '0ac655ab538c'], hipped: [174, 0, '72c513c33367']},
  kindergarten: {flat: [174, 24, 'bedbe683f60b'], gabled: [162, 24, 'c50057354121'], hipped: [174, 24, '427a9fce187f']},
  school: {flat: [174, 24, '2221677f293c'], gabled: [162, 24, '9eb377457ab5'], hipped: [174, 24, 'ef16f403dc0b']},
  university: {flat: [174, 24, '71ba32c70946'], gabled: [162, 24, 'aad3d50e3dbe'], hipped: [174, 24, 'e0ba99923322']},
  'academic-court': {flat: [144, 24, 'a1b199d5e54f'], gabled: [132, 24, 'ed820f91fb93'], hipped: [144, 24, 'e47e0c375ae1']},
};

test('existing families write the same geometry as before the shopfront family', () => {
  for (const [family, roofs] of Object.entries(before)) for (const [roof, [count, wallEnd, hash]] of Object.entries(roofs)) {
    const {out, part} = build(family, roof, 10);
    const rounded = values => values.map(value => Math.round(value * 1e6) / 1e6 + 0);
    const digest = createHash('sha1').update(JSON.stringify([rounded(out.positions), rounded(out.uvs), rounded(out.colors), part.start, part.wallEnd, part.end])).digest('hex').slice(0, 12);
    assert.deepEqual([out.positions.length / 3, part.wallEnd, digest], [count, wallEnd, hash], `${family} ${roof}`);
    assert.equal(part.groundEnd, part.wallEnd, `${family} ${roof} has one wall range`);
  }
});

test('a shopfront builds with one or three storeys under a flat, gabled or hipped roof', () => {
  for (const shape of [rect, court]) for (const roof of ['flat', 'gabled', 'hipped']) for (const [height, floors] of [[5, 1], [11, 3], [4.5, undefined], [6.5, undefined], [9, undefined]]) {
    const {out, part} = build('shopfront', roof, height, floors, shape());
    const at = `${shape.name} ${roof} ${height} m`;
    assert.equal(out.uvs.length / 2, out.positions.length / 3, at);
    assert.ok([...out.positions, ...out.uvs, ...out.colors].every(Number.isFinite), at);
    assert.ok(part.start <= part.groundEnd && part.groundEnd <= part.wallEnd && part.wallEnd < part.end, at);
    const v = (from, to) => out.uvs.filter((_, i) => i % 2 === 1).slice(from, to);
    assert.deepEqual([...new Set(v(part.start, part.groundEnd))].sort(), [0, 1], at);
    const upper = [...new Set(v(part.groundEnd, part.wallEnd))].sort();
    if (floors === 1) assert.equal(part.groundEnd, part.wallEnd, at);
    else if (floors === 3) assert.deepEqual(upper, [1, 3], at);
    else assert.ok(upper.length === 0 || upper[0] === 1 && upper[1] >= 2, at);
    const ys = out.positions.filter((_, i) => i % 3 === 1);
    assert.ok(Math.abs(Math.min(...ys) - 1.35) < 1e-5 && Math.max(...ys) <= 2 + height + 1e-5, at);
  }
});

test('a shop floor is taller than the storeys above it, which stay above 2.7 m', () => {
  const {out, part} = build('shopfront', 'flat', 11, 3);
  const ys = out.positions.filter((_, i) => i % 3 === 1);
  const range = (from, to) => [...new Set(ys.slice(from, to).map(y => +y.toFixed(3)))].sort((a, b) => a - b);
  const [low, mid] = range(part.start, part.groundEnd), [, top] = range(part.groundEnd, part.wallEnd);
  assert.ok(mid - low > (top - mid) / 2 && (top - mid) / 2 >= 2.7 - 1e-3, `${mid - low} then ${(top - mid) / 2} each`);
});

test('a far shopfront wall is one quad per wall, without a second texture', () => {
  const {part} = build('shopfront', 'flat', 11, 3, rect(), {}, {dropBelow: 1, roofGrid: 4});
  assert.equal(part.groundEnd, part.wallEnd);
  assert.equal(part.wallEnd - part.start, 24);
});

test('the door is in the middle bay of the three-bay repeat', () => {
  const doorCenters = length => {
    const shape = new THREE.Shape(path([[0, 0], [length, 0], [length, 8], [0, 8]]));
    const {out, part} = build('shopfront', 'flat', 5, 1, shape);
    // The entrance doors are the three vertical quads written right after the plinth and trim of the longest wall.
    const xs = out.positions.filter((_, i) => i % 3 === 0).slice(part.wallEnd);
    return xs;
  };
  for (const length of [8, 12, 16, 24]) {
    const bays = Math.round(length / bayWidths.shopfront), bay = length / bays;
    const door = Math.min(bays - 1, Math.max(0, Math.round(((bays - 1) / 2 - 1) / 3) * 3 + 1));
    assert.ok(door % 3 === 1 || bays === 1, `${length} m puts the door in bay ${door}`);
    assert.ok(doorCenters(length).some(x => Math.abs(x - (door + 0.5) * bay) < 1), `${length} m`);
  }
});

test('a pitched shopfront gets a chimney stack like the plastered and brick families', () => {
  const stack = family => build(family, 'gabled', 8, 2, new THREE.Shape(path([[0, 0], [20, 0], [20, 14], [0, 14]]))).part.end;
  assert.ok(stack('shopfront') > stack('hall') - 12);
  const {out} = build('shopfront', 'flat', 8, 2);
  assert.ok(out.positions.length > 0);
});

test('fabric.wall_color is used without a mapped colour and loses to one', () => {
  const part = (finish, extra) => {
    const feature = {id: 'w', properties: {height_m: 8, finish, fabric: {family: 'shopfront', roof: 'flat', ...extra}}};
    return appendOrdinaryBuilding(feature, rect(), 2, () => 1.5, {positions: [], uvs: [], colors: []}).wallColor;
  };
  assert.equal(part(undefined, {wall_color: '#a1b2c3'}), '#a1b2c3');
  assert.equal(part({wall_color: 'red'}, {wall_color: '#a1b2c3'}), 'red');
  assert.equal(part({wall_color: 'not-a-colour'}, {wall_color: '#a1b2c3'}), '#a1b2c3');
  assert.equal(part({roof_color: 'red'}, {wall_color: 'oops'}), undefined);
  assert.equal(part(undefined, {}), undefined);
  assert.equal(wallOf('shopfront', 3, '#a1b2c3'), '#a1b2c3');
  assert.equal(wallOf('shopfront', 3, undefined), palettes.shopfront[3]);
  const mesh = ordinaryBuilding({id: 'w', properties: {height_m: 8, fabric: {family: 'plaster', roof: 'flat', wall_color: '#a1b2c3'}}}, rect(), 2, () => 1.5, (...args) => args);
  assert.equal(mesh.material[3], '#a1b2c3');
});

test('texture layers: a shopfront wall colour takes two facade layers, other families one', () => {
  const fabric = fabricLayers();
  const colors = ['#101010', '#202020', '#303030'];
  for (const color of colors) fabric.layers('shopfront', 1, 'felt', color, true);
  for (const color of colors) fabric.layers('plaster', 1, 'felt', color);
  fabric.layers('shopfront', 1, 'felt', colors[0], true);
  const {facades, roofs} = fabric.table();
  assert.equal(facades.length, 2 * colors.length + colors.length);
  assert.equal(roofs.length, 1);
  assert.deepEqual(facades.slice(0, 2), [['shopfront', '#101010'], ['shopfront-upper', '#101010']].sort(() => 0).slice(0, 2).map(([f, w]) => [f, w]));
});

test('the selection card names a facade by its variant label, else its archetype', () => {
  assert.equal(facadeName({family: 'shopfront'}), 'Shopfront block');
  assert.equal(facadeName({family: 'shopfront', label: 'Corner shop'}), 'Corner shop');
  assert.equal(facadeName({family: 'hall', label: ''}), 'Clad hall');
  assert.equal(facadeName({family: 'plaster'}), 'Plastered street block');
  assert.equal(facadeName({family: 'unknown-family'}), undefined);
  assert.equal(facadeName(undefined), undefined);
});

test('every named family has a palette and a bay width, and the walls match the harness palette', () => {
  for (const family of Object.keys(familyNames)) {
    assert.ok(palettes[family]?.length, family);
    assert.ok(bayWidths[family] > 0 || family === 'canopy', family);
  }
  const source = readFileSync(new URL('../../harness/city_classify.py', import.meta.url), 'utf8');
  const block = /WALL_PALETTES = \{([\s\S]*?)\n\}/.exec(source)[1];
  const python = Object.fromEntries([...block.matchAll(/"([\w-]+)": \[([^\]]*)\]/g)].map(([, name, list]) => [name, [...list.matchAll(/"(#[0-9a-f]{6})"/g)].map(m => m[1])]));
  assert.deepEqual(python, palettes);
});

// A recording 2D context: the facade painters run without a canvas.
function recorder() {
  const rects = [];
  return {rects, ctx: {
    fillStyle: '', fillRect(x, y, w, h) { rects.push({x, y, w, h, style: this.fillStyle}); },
    createLinearGradient: () => ({addColorStop() {}}),
  }};
}

test('a pitched shopfront follows the tile chance of the plastered and brick families, a flat one is felt', () => {
  // Mirrored in tests/test_building_fabric.py (RoofFinish) with the same ids and results.
  const finish = (family, roof, id, properties = {}) => appendOrdinaryBuilding(
    {id, properties: {height_m: 8, fabric: {family, roof}, ...properties}}, rect(), 2, () => 1.5, {positions: [], uvs: [], colors: []}).roofFinish;
  for (const [id, expected] of [['shop-1', 'metal'], ['shop-2', 'tile'], ['shop-6', 'metal'], ['shop-8', 'tile']]) {
    for (const family of ['shopfront', 'plaster', 'brick']) for (const roof of ['gabled', 'hipped']) assert.equal(finish(family, roof, id), expected, `${family} ${roof} ${id}`);
    assert.equal(finish('shopfront', 'flat', id), 'felt');
    for (const family of ['timber', 'panel', 'office', 'hall', 'service']) assert.equal(finish(family, 'gabled', id), 'metal', family);
  }
  assert.equal(finish('shopfront', 'gabled', 'shop-2', {finish: {roof_material: 'metal'}}), 'metal');
  assert.equal(finish('shopfront', 'gabled', 'shop-1', {finish: {roof_material: 'roof_tiles'}}), 'tile');
});

test('the shopfront walls are smooth: no full-width course lines in the upper tile or above the ground tile fascia', () => {
  const upper = recorder();
  paintFacade('shopfront-upper', '#d3c6ab')(upper.ctx);
  assert.equal(upper.rects.filter(r => r.w === 384 && r.h < 4).length, 0);
  const ground = recorder();
  paintFacade('shopfront', '#d3c6ab')(ground.ctx);
  // The ground tile has one cornice band and its shadow at the top; nothing else spans the tile above the fascia.
  assert.deepEqual(ground.rects.filter(r => r.w === 384 && r.y > 0).map(r => r.y), [5]);
});

test('the shopfront textures paint inside the 384 x 128 tile, and only the glass is in the night mask', () => {
  for (const family of ['shopfront', 'shopfront-upper']) {
    const lit = recorder(), dark = recorder();
    paintFacade(family, '#d3c6ab')(lit.ctx);
    paintFacade(family, '#d3c6ab', true)(dark.ctx);
    for (const {x, y, w, h} of lit.rects) assert.ok(x >= 0 && y >= 0 && x + w <= 384 && y + h <= 128 && w > 0 && h > 0, `${family} ${x} ${y} ${w} ${h}`);
    assert.equal(lit.rects.length, dark.rects.length);
    const glass = dark.rects.filter(r => r.style === '#fff');
    assert.equal(glass.length, lit.rects.filter(r => typeof r.style !== 'string').length);
    assert.ok(glass.length >= 3, family);
    assert.ok(glass.every(r => r.y >= 30), family);
    assert.equal(dark.rects[0].style, '#000');
  }
});

test('entryColors paints every entry of a soup or an indexed batch with its feature colour', () => {
  const [a, b] = [{id: 'a'}, {id: 'b'}];
  const color = feature => feature === a ? {r: 1, g: 0, b: 0} : {r: 0, g: 0, b: 1};
  const mesh = (userData, count) => ({userData, geometry: {getAttribute: () => ({count})}});
  const soup = entryColors(mesh({entries: [{feature: a}, {feature: b}], ends: [1, 2]}, 6), color).array;
  assert.deepEqual([...soup], [1, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
  const indexed = entryColors(mesh({entries: [{feature: a}, {feature: b}], ends: [1, 2], vertexEnds: [2, 5]}, 5), color).array;
  assert.deepEqual([...indexed], [1, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 1]);
});
