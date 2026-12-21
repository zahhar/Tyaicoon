import assert from 'node:assert/strict';
import test from 'node:test';
import {AIRFIELD_BLEED_M, AIRFIELD_BLEED_PX, bleedWidth, CLEARED_CLASS, PAINT_CLASS, PAINT_STROKE_PX, isAirfieldParcel, isPaintClass, rasterParcels} from '../src/land-cover.js';

// A recording 2D context: fills and strokes with their style, in order (node has no canvas or Path2D).
function recorder(log) {
  globalThis.Path2D ??= class { moveTo() {} lineTo() {} closePath() {} };
  return (width, height) => {
    const context = {
      fillStyle: '', strokeStyle: '', lineWidth: 1,
      fillRect() {}, fill() { log.push(['fill', this.fillStyle]); }, stroke() { log.push(['stroke', this.strokeStyle, this.lineWidth]); },
      getImageData() { return {data: new Uint8ClampedArray(width * height * 4)}; },
    };
    return {width, height, getContext: () => context};
  };
}
const square = (cover, x) => ({properties: {cover}, geometry: {type: 'Polygon', coordinates: [[[x, 0], [x + .1, 0], [x + .1, .1], [x, .1], [x, 0]]]}});

test('paint reads as flat pavement and stays apart from every other class value', () => {
  assert.equal(Math.floor(PAINT_CLASS / 40 + .5), 0);           // the ground shader's surfaceId: detail class 0
  assert.ok(isPaintClass(PAINT_CLASS));
  for (const other of [0, 40, 80, 120, 160, 200, 240, 255]) assert.equal(isPaintClass(other), false, String(other));
});

test('the class pass marks paint last and widened; the colour pass keeps its swatch and width', () => {
  const log = [];
  rasterParcels([square('marking', .2), square('asphalt', 0), square('marking_yellow', .5)], [0, 0, 1, 1], 16, 16, recorder(log));
  const half = log.length / 2;  // colour pass, then class pass
  const colour = log.slice(0, log.length - 4).filter(([kind]) => kind === 'fill').slice(0, 3);
  assert.deepEqual(colour.map(([, style]) => style), ['#e5e5dd', '#505459', '#d9b443']);
  assert.ok(!log.slice(0, 3).some(([kind]) => kind === 'stroke'));
  const tail = log.slice(-4);
  assert.deepEqual(tail.map(([kind]) => kind), ['fill', 'stroke', 'fill', 'stroke']);
  for (const [, style] of tail) assert.equal(style, `rgb(${PAINT_CLASS},0,0)`);
  assert.equal(tail[1][2], PAINT_STROKE_PX);
  assert.ok(half > 0);
});

test('airfield pavement is stroked underneath in both passes so same-cover seams keep no unknown; nothing else is', () => {
  const log = [];
  const pavement = id => ({...square('asphalt', 0), id});
  rasterParcels([pavement('airfield-way-1'), pavement('airfield-way-2'), {...square('lawn', .5), id: 'osm-way-3-cover'},
    {...square('marking', .2), id: 'airfield-way-1-markings'}], [25, 54.7, 25 + 10 / 64700, 54.7 + 10 / 111132], 16, 16, recorder(log));   // about 10 m: 1.6 px/m
  const strokes = log.filter(([kind, , width]) => kind === 'stroke' && width === AIRFIELD_BLEED_PX);
  assert.equal(strokes.length, 4);                                        // two pavement parcels, in each of the two passes
  assert.deepEqual(strokes.map(([, style]) => style), ['#505459', '#505459', 'rgb(17,0,0)', 'rgb(17,0,0)']);
  // The bleed comes before the exact fills of its pass: fill, stroke, fill, stroke, then the three exact fills.
  assert.deepEqual(log.slice(0, 7).map(([kind]) => kind), ['fill', 'stroke', 'fill', 'stroke', 'fill', 'fill', 'fill']);
  assert.equal(isAirfieldParcel({id: 'airfield-fillets', properties: {cover: 'asphalt'}}), true);
  assert.equal(isAirfieldParcel({id: 'airfield-way-1-markings', properties: {cover: 'marking'}}), false);
  assert.equal(isAirfieldParcel({id: 'osm-way-1-cover', properties: {cover: 'asphalt'}}), false);
  assert.equal(isAirfieldParcel({properties: {cover: 'asphalt'}}), false);
});

test('the seam bleed is one texel at a leaf and capped in metres on a coarse parent raster', () => {
  const lat = 54.7, metresLon = 111320 * Math.cos(lat * Math.PI / 180);
  const box = metres => [25, lat - .001, 25 + metres / metresLon, lat + .001];
  assert.equal(bleedWidth(box(500), 800), AIRFIELD_BLEED_PX);                           // 1.6 px/m: one pixel (0.625 m)
  const parent = bleedWidth(box(4000), 1000);                                           // 0.25 px/m: a 4 m texel
  assert.ok(Math.abs(parent * 4 - AIRFIELD_BLEED_M) < 1e-6, String(parent));            // 0.7 m on the ground, not 4 m
  assert.ok(bleedWidth(box(4000), 1000) < bleedWidth(box(2000), 1000));
  const log = [];
  rasterParcels([{...square('asphalt', 0), id: 'airfield-way-1'}], box(4000), 1000, 1000, recorder(log));
  const stroke = log.find(([kind, , width]) => kind === 'stroke' && width < AIRFIELD_BLEED_PX);
  assert.ok(stroke, 'the stroke was drawn narrower than a pixel');
});

test('winter clearing marks operational pavement separately from roads, lawns and runway paint', () => {
  const log = [];
  rasterParcels([{...square('concrete', 0), id:'airfield-apron'}, square('asphalt', .2), square('lawn', .4)],
    [0,0,1,1], 16,16,recorder(log));
  assert.deepEqual(log.slice(-3).map(row=>row[1]), ['rgb(17,0,0)', 'rgb(0,0,0)', 'rgb(80,0,0)']);
  assert.equal(isPaintClass(CLEARED_CLASS), false);
  assert.equal(Math.round(CLEARED_CLASS / 40), 0);
});
