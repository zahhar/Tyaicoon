import test from 'node:test';
import assert from 'node:assert/strict';
import {motionFrames, sharedUploads} from '../src/gpu-upload.js';
import {BAKE_FORMAT} from '../src/hlod-bake.js';
import {assemblyPause, createTileBuilder} from '../src/tile-build.js';

test('moving assembly and uploads share a turn and cannot starve on slow frames', () => {
  const frames = [], log = [];
  let time = 0;
  const pacing = motionFrames(fn => frames.push(fn), () => time);
  const step = (stamp, cost) => {
    time = stamp + cost;
    pacing.cameraMoved(stamp);
    assert.equal(frames.length, 1);
    frames.shift()(stamp);
  };
  pacing.cameraMoved(0);
  pacing.request(() => {
    log.push('assemble');
    pacing.request(() => log.push('next'));
  });
  pacing.request(() => log.push('upload'));
  step(16, 15);
  assert.deepEqual(log, []);
  step(32, 15);
  assert.deepEqual(log, ['assemble']);
  step(48, 15);
  assert.deepEqual(log, ['assemble', 'upload']);
  step(64, 5);
  assert.deepEqual(log, ['assemble', 'upload', 'next']);
  assert.equal(frames.length, 0);
});

test('a stopped camera releases both queues and keeps the normal startup cadence', () => {
  const frames = [], log = [];
  let now = 0;
  const pacing = motionFrames(fn => frames.push(fn), () => now);
  const submit = () => pacing.request(time => log.push(time));
  submit(); submit();
  assert.equal(frames.length, 2);
  for (const fn of frames.splice(0)) fn(0);
  pacing.cameraMoved(16);
  submit(); submit();
  assert.equal(frames.length, 1);
  now = 200;
  frames.shift()(200);
  assert.deepEqual(log, [0, 0, 200, 200]);
  assert.equal(frames.length, 0);
});

test('a skipped upload slot at 55 Hz does not impose another wait for a visible tile', async () => {
  const frames = [];
  let now = 0;
  const pacing = motionFrames(fn => frames.push(fn), () => now);
  const upload = sharedUploads(pacing.request, () => now);
  pacing.cameraMoved(0);
  const done = upload(0, () => true, () => 1);
  now = 33;
  frames.shift()(18);
  now = 51;
  frames.shift()(36);
  assert.equal(frames.length, 0);
  assert.equal(await done, 36);
});

test('moving assembly gives one worker a turn per frame and resumes normal scheduling at rest', async () => {
  const frames = [], order = [];
  let moving = true, idle = 0;
  const pause = assemblyPause(() => moving, fn => frames.push(fn), async () => { idle++; });
  const a = pause().then(async () => { order.push('a'); await pause(); order.push('a2'); });
  const b = pause().then(() => order.push('b'));
  for (const expected of [['a'], ['a', 'b'], ['a', 'b', 'a2']]) {
    assert.equal(frames.length, 1);
    frames.shift()();
    await Promise.resolve();
    assert.deepEqual(order, expected);
  }
  await Promise.all([a, b]);
  assert.equal(idle, 0);
  moving = false;
  await pause();
  assert.equal(idle, 1);
  assert.equal(frames.length, 0);
});

test('a reversal reserves foreground uploads without starving overdue offscreen tiles', async () => {
  const frames = [], order = [];
  let time = 0, late = true;
  const slot = sharedUploads(fn => frames.push(fn), () => time + (late ? 10 : 0));
  const submit = rank => slot(time, () => true, () => rank).then(() => order.push(rank));
  const advance = async () => {
    frames.shift()(time += 16);
    await Promise.resolve();
  };
  const jobs = Array.from({length: 32}, () => submit(Infinity));
  for (let i = 0; i < 24; i++) await advance();
  jobs.push(...[3, 2, 1, 0].map(submit));
  for (let i = 0; i < 4; i++) await advance();
  assert.deepEqual(order.slice(24), [0, 1, 2, Infinity]);
  late = false;
  await advance();
  assert.deepEqual(order.slice(28), [3, Infinity]);
  while (frames.length) await advance();
  await Promise.all(jobs);
});

const parent = {level: 1, column: 0, row: 0, baked: 'parent.bin', inputs: 'key', urls: ['leaf.json']};

function fakePool(t, workers = 1) {
  const previous = globalThis.Worker, posts = [];
  globalThis.Worker = class {
    postMessage(data) {
      posts.push({...data, reply: fields => this.onmessage({data: {id: data.id, ...fields}})});
    }
    terminate() {}
  };
  const manifest = {hlod: {parents: {}, generator: 'test', format: BAKE_FORMAT, encoding: 'gzip'}};
  const builder = createTileBuilder({manifest, generator: 'test', workers, shared: {info: {}}});
  t.after(() => {
    builder.dispose();
    if (previous === undefined) delete globalThis.Worker;
    else globalThis.Worker = previous;
  });
  return {builder, posts};
}

test('camera motion caps active builds and automatically resumes after the last move', async t => {
  let now = 0;
  t.mock.timers.enable({apis: ['setTimeout']});
  t.mock.method(performance, 'now', () => now);
  const advance = ms => { now += ms; t.mock.timers.tick(ms); };
  const {builder, posts} = fakePool(t, 4);
  builder.cameraMoved();
  const jobs = Promise.allSettled(Array.from({length: 4}, () => builder.build({version: 3})));
  assert.equal(posts.length, 2);
  advance(100);
  builder.cameraMoved();
  advance(80);
  assert.equal(posts.length, 2);
  advance(100);
  assert.equal(posts.length, 4);
  builder.dispose();
  for (const result of await jobs) assert.equal(result.reason.name, 'AbortError');
});

test('a tile cancelled after a worker reply skips its pending assembly turn', async t => {
  const {builder, posts} = fakePool(t);
  const controller = new AbortController();
  builder.cameraMoved();
  const tile = builder.buildParent(parent, {signal: controller.signal});
  posts[0].reply({slim: {}, result: {}});
  await Promise.resolve();
  controller.abort();
  await assert.rejects(tile, {name: 'AbortError'});
  assert.equal(builder.pending, 0);
});

test('a cancelled bake holds its worker until acknowledgement and cannot trigger a fallback', async t => {
  const {builder, posts} = fakePool(t);
  const controller = new AbortController();
  const first = builder.buildParent(parent, {signal: controller.signal});
  const next = builder.build({version: 3});
  controller.abort();
  assert.equal(posts.length, 2);
  assert.equal(posts[1].cancel, posts[0].id);
  posts[0].reply({bakedFailed: 'response arrived during cancellation'});
  await assert.rejects(first, {name: 'AbortError'});
  assert.equal(posts.length, 3);
  assert.equal(posts[2].tile.version, 3);
  assert.equal(builder.prefetchStats().entries, 0);
  builder.dispose();
  await assert.rejects(next, {name: 'AbortError'});
});

test('missing bake fetches its leaves and reports runtime mode on the same job', async t => {
  const {builder, posts} = fakePool(t);
  const modes = [];
  t.mock.method(console, 'warn', () => {});
  const job = builder.buildParent(parent, {onPosted: baked => modes.push(baked)});
  assert.deepEqual(posts[0].parent.baked, {url: 'parent.bin', generator: 'test', key: 'key', encoding: 'gzip'});
  posts[0].reply({bakedFailed: 'missing'});
  await Promise.resolve();
  assert.equal(posts[1].url, 'leaf.json');
  const buffer = new ArrayBuffer(16);
  posts[1].reply({buffer});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(modes, [true, false]);
  assert.equal(posts[2].id, posts[0].id);
  assert.equal(posts[2].parent.baked, null);
  assert.equal(posts[2].parent.buffers[0], buffer);
  posts[2].reply({error: 'runtime failure'});
  await assert.rejects(job, /runtime failure/);
  assert.equal(builder.pending, 0);
});

test('cancelling while fallback inputs are in flight releases their claims', async t => {
  const {builder, posts} = fakePool(t);
  t.mock.method(console, 'warn', () => {});
  const controller = new AbortController();
  const job = builder.buildParent(parent, {signal: controller.signal});
  posts[0].reply({bakedFailed: 'missing'});
  await Promise.resolve();
  controller.abort();
  await assert.rejects(job, {name: 'AbortError'});
  assert.equal(posts[2].abort, posts[1].id);
  assert.deepEqual(builder.prefetchStats(), {bytes: 0, loading: 0, entries: 0});
  assert.equal(builder.pending, 0);
});
