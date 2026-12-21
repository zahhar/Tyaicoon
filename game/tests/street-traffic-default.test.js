import test from 'node:test';
import assert from 'node:assert/strict';
import {PerspectiveCamera, Scene, Fog} from 'three';
import {streetTraffic} from '../src/road-traffic.js';

// The default path since 13 December starts no lane simulation: street traffic is the estimated flow alone. A tick
// must run (d5761fd: a `false` simulation made every tick throw, so no street traffic was drawn at all).
function element() { return {hidden: true, checked: true, value: 'day', textContent: '', dataset: {}, clientHeight: 800, addEventListener() {}}; }
function world(simulation, options={}) {
  globalThis.document = {getElementById: () => element(), createElement: () => element()};
  const camera = new PerspectiveCamera(50, 1, 1, 20000); camera.position.set(0, 300, 300); camera.lookAt(0, 0, 0);
  const scene = new Scene(); scene.fog = new Fog(0, 350, 2200);
  const model = {project: ([lon, lat]) => [lon * 64000, -lat * 111132], unproject: (x, z) => [x / 64000, -z / 111132],
    elevation: () => 0, roadDecks: new Map(), streetSpace: {children: []}};
  const roads = [{type: 'Feature', id: 'w1', properties: {kind: 'road', highway: 'primary', lanes: 2, motorDirections: [true, true]},
    geometry: {type: 'LineString', coordinates: [[-0.003, 0], [0.003, 0]]}}];
  const streaming = {onChange(fn) { this.notify = fn; }, manager: {loaded: () => [{key: 't', result: {trafficRoads: roads}, box: {min: {x: -500, z: -500}, max: {x: 500, z: 500}}}]}};
  const controls = {target: {x: 0, z: 0}, object: camera, domElement: element()};
  const profile = {version: 2, weekly: Array.from({length: 7}, () => Array(24).fill(.8)), behaviour: {},
    models: [{id: 'car', length: 4.6, width: 1.8, height: 1.5}], mix: {car: 1}, palette: [{weight: 100, tones: ['#ffffff']}]};
  const clock = {seconds: () => 13 * 3600, speed: 1};
  const tick = streetTraffic({profile, date: '2026-12-04', model, streaming, controls, clock, scene, simulation, ...options});
  return {tick, model, camera, streaming, scene, clock};
}

for (const [name, simulation] of [['null', null], ['false', false], ['undefined', undefined]])
  test(`street traffic ticks with no lane simulation (${name})`, () => {
    const {tick} = world(simulation);
    assert.doesNotThrow(() => tick(0));
  });

test('moving the camera reuses road surfaces until a bridge tile arrives or leaves', () => {
  const {tick, model, camera, streaming} = world(null);
  let lookups = 0;
  const decks = new Map();
  model.roadDecks = {get(id) { lookups++; return decks.get(id); }};
  tick(0);
  assert.ok(tick.snapshot().length > 1);
  assert.equal(lookups, 1);
  camera.position.x += 1;
  tick(1);
  assert.equal(lookups, 1);
  const bridge = x => 5 + x / 100;
  decks.set('w1', bridge);
  streaming.notify({type: 'added'});
  tick(2);
  assert.equal(lookups, 2);
  assert.ok(tick.snapshot().length > 1);
  for (const car of tick.snapshot()) assert.equal(car.y, bridge(car.x));
  decks.clear();
  streaming.notify({type: 'removed'});
  tick(3);
  assert.equal(lookups, 3);
  assert.ok(tick.snapshot().length > 1);
  for (const car of tick.snapshot()) assert.equal(car.y, 0);
  tick.dispose();
});

test('a dense traffic view skips distant heights and recovers the full selection on a jump', t => {
  const cars = Array.from({length: 50}, (_,i) => ({
    id: 'car-'+i, x: (i%3)*12, z: i<10 ? -10*i : -700-10*i,
    dx: 0, dz: -1, lane: 'sim', deck: 'bridge', width: 1.8, length: 4.6, speed: 10,
  }));
  const simulation = {
    coverage: [[-1,-1,1,1]], carsAt: () => cars, covered: () => false,
    displayTime: (_,time) => time,
    net: {project: ([lon,lat]) => [lon*64000,-lat*111132], unproject: (x,z) => [x/64000,-z/111132]},
  };
  const {tick, model, camera, clock} = world(simulation, {nearCapacity: 0, farCapacity: 6});
  t.after(() => tick.dispose());
  let samples=0, seconds=100;
  clock.seconds=()=>seconds;
  model.roadDecks.set('bridge', () => { samples++; return 17; });
  camera.position.set(0,120,360);
  camera.lookAt(0,0,0);
  const run=()=>{
    samples=0;
    seconds+=.04;
    tick(seconds*1000);
    return tick.snapshot().map(c=>c.id);
  };
  const near=run(), cutoff=tick.drawDistance();
  assert.equal(near.length,6);
  assert.equal(samples,cars.length);
  assert.deepEqual(run(),near);
  assert.equal(tick.drawDistance(),cutoff);
  assert.equal(samples,10);
  // Exactly six close cars still require a check for other visible cars.
  // The far traffic boundary must keep following the sixth car.
  for(let i=6;i<10;i++)cars[i].x=1100;
  assert.deepEqual(run(),near);
  assert.equal(tick.drawDistance(),cutoff);
  // The old cutoff cannot exclude all the remaining candidates this tick.
  for(let i=0;i<6;i++)cars[i].x=1100;
  const distant=run();
  assert.equal(samples,cars.length);
  assert.equal(distant.length,6);
  assert.ok(distant.every(id=>!near.includes(id)));
  assert.ok(tick.drawDistance()>cutoff+500);
});

test('a streamed road rebuild keeps existing cars until the new lanes are complete', async t => {
  const {tick, streaming} = world(null);
  t.after(() => tick.dispose());
  tick(0);
  const [tile] = streaming.manager.loaded();
  const [road] = tile.result.trafficRoads;
  const added = {...road, id:'w2', geometry:{type:'LineString',coordinates:[[-.003,.0002],[.003,.0002]]}};
  // Repeated roads across tiles are deduplicated. Cross one generator boundary
  // before the new road and force the first time slice to end there.
  const trafficRoads = [...Array(64).fill(road), added];
  streaming.manager.loaded = () => [tile, {...tile,key:'u',result:{trafficRoads}}];
  streaming.notify({type:'added'});
  let time = 0;
  const now = t.mock.method(performance,'now',() => time += 3);
  tick(1);
  now.mock.restore();
  assert.equal(tick.synced(), false);
  assert.ok(tick.snapshot().some(car => car.deck === 'w1'));
  assert.ok(!tick.snapshot().some(car => car.deck === 'w2'));
  for (let i=0; i<20 && !tick.synced(); i++) await new Promise(resolve => setTimeout(resolve,1));
  assert.ok(tick.synced());
  tick(2);
  assert.ok(tick.snapshot().some(car => car.deck === 'w2'));
});

test('road frames move the same car and all its parts without stepping the clock again', t => {
  const {tick, scene, camera, clock} = world(null);
  t.after(() => tick.dispose());
  t.mock.method(document,'createElement',()=>({getContext:()=>({
    createLinearGradient:()=>({addColorStop(){}}),
    createImageData:(w,h)=>({data:new Uint8ClampedArray(w*h*4)}),putImageData(){},
    fillRect(){},beginPath(){},moveTo(){},lineTo(){},fill(){},
  })}));
  camera.position.set(-80,3,0);
  camera.lookAt(0,0,0);
  tick(0);
  const batches = scene.children.filter(g => g.name.startsWith('Road traffic ') && g.visible);
  assert.ok(batches.length);
  const readings = () => batches.flatMap(g => {
    const instances = g.children[0].instanceMatrix;
    for (const mesh of g.children) assert.equal(mesh.instanceMatrix,instances);
    return Array.from({length:g.children[0].count}, (_,i) => instances.array[16*i+12]);
  });
  clock.seconds=()=>13 * 3600+.04;
  tick(40);
  const target=readings();
  const simulation=tick.snapshot().map(c=>c.x);
  tick.present(40);
  const start=readings();
  tick.present(60);
  const mid=readings();
  assert.ok(start.some((x,i) => Math.abs(x-target[i]) > .01));
  assert.ok(mid.every((x,i) => Math.abs(x-(start[i]+target[i])/2) < .00005));
  tick.present(80);
  assert.deepEqual(readings(),target);
  assert.deepEqual(tick.snapshot().map(c=>c.x),simulation);
});
