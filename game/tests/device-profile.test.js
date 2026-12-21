import test from 'node:test';
import assert from 'node:assert/strict';
import {PROFILES, chooseProfile, classify, crashGuard, onPageDiscard, hazeFor, loadRadiusFor, parentLevelFor} from '../src/device-profile.js';
import {hintText} from '../src/hud/entry-hint.js';

const desktop = {coarsePointer: false, hover: true, screenShortSide: 1117, deviceMemoryGb: 8, maxTextureSize: 16384};
const iphone = {coarsePointer: true, hover: false, screenShortSide: 393, deviceMemoryGb: null, maxTextureSize: 16384};
const ipad = {coarsePointer: true, hover: false, screenShortSide: 820, deviceMemoryGb: null, maxTextureSize: 16384};

test('the desktop profile keeps the values the viewer had before profiles', () => {
  const high = PROFILES.high;
  for (const d of [6, 40, 84.375, 300, 900, 2500, 40000]) {
    // Beyond farDetail.beyondMetres the bounded rule takes over (tested below); without it, as before.
    assert.equal(loadRadiusFor({...high, farDetail: null}, d), Math.max(2700, 32 * d));
    if (d <= 12000) assert.equal(loadRadiusFor(high, d), Math.max(2700, 32 * d));
    assert.deepEqual(hazeFor(high, d), {near: Math.max(350, 6 * d), far: Math.max(2200, 30 * d)});
  }
  assert.equal(high.pixelRatioMax, 2);
  assert.equal(high.tileBudgetMb, 1024);
  assert.equal(high.tileCeilingMb, Infinity);
  assert.equal(high.idleUnloadSeconds, Infinity);
  assert.equal(high.tileGraceSeconds, 3);
  assert.equal(high.unloadRadiusFactor, 1.3);
  assert.equal(high.maxParentLevel, Infinity);
  assert.equal(high.maxParentBuilds, Infinity);
  assert.equal(high.maxHeavyBuilds, Infinity);
  assert.equal(high.tileStartAllowanceMb, 0);
  assert.equal(high.tileMinShowSeconds, 0);
  assert.equal(high.tileCeilingMode, 'mean');
  for (const name of ['low', 'minimal']) {
    const p = PROFILES[name];
    assert.deepEqual([p.tileCeilingMode, p.maxHeavyBuilds, p.tileMinShowSeconds], ['mean', Infinity, 0], `${name} loads as before section 13`);
  }
  assert.equal(high.baseTextureSize, 4096);
  assert.equal(high.tileWorkersMax, 4);
  assert.equal(high.treeDetailMetres, null);
  assert.equal(high.vehicleMinPixels, 0);
  assert.equal(high.leanTiles, false);
  assert.equal(high.traffic && high.transit, true);
});

test('short desktop detail limits distant tiles while keeping the foreground profile', () => {
  const high = PROFILES.high;
  const short = {...high, ...high.massingDetail};
  assert.deepEqual([185, 800, 2000].map(d => loadRadiusFor(short, d)), [1200, 2400, 4000]);
  assert.equal(short.maxParentLevel, 2);
  for (const key of ['pixelRatioMax', 'treeDetailMetres', 'vehicleDrawMetres', 'trafficCars', 'transit']) {
    assert.equal(short[key], high[key]);
  }
  assert.equal(loadRadiusFor(high, 185), 5920);
});

test('device signals choose the profile', () => {
  assert.equal(classify(desktop).name, 'high');
  assert.deepEqual(classify(iphone), {name: 'low', reasons: ['touch-first device', 'small screen (393 px)']});
  assert.equal(classify(ipad).name, 'low');
  assert.equal(classify({...desktop, deviceMemoryGb: 4}).name, 'low');
  assert.equal(classify({...desktop, maxTextureSize: 4096}).name, 'low');
  assert.equal(classify({...desktop, coarsePointer: true, hover: true}).name, 'high');  // touch laptop with a mouse
});

test('?profile= overrides, Survey mode is always high', () => {
  assert.equal(chooseProfile({search: '?profile=low', signals: desktop}).name, 'low');
  assert.equal(chooseProfile({search: '?profile=high', signals: iphone}).name, 'high');
  assert.equal(chooseProfile({search: '?profile=minimal', signals: desktop}).name, 'minimal');
  assert.equal(chooseProfile({search: '?profile=bogus', signals: iphone}).name, 'low');
  assert.equal(chooseProfile({survey: true, signals: iphone}).name, 'high');
});

test('phone profiles load less than the desktop at every distance', () => {
  for (const name of ['low', 'minimal']) {
    const p = PROFILES[name];
    for (const d of [6, 300, 900, 2500, 40000]) {
      assert.ok(loadRadiusFor(p, d) <= loadRadiusFor(PROFILES.high, d));
      assert.ok(loadRadiusFor(p, d) <= p.loadRadius.max);
      const haze = hazeFor(p, d);
      assert.ok(haze.near < haze.far);
    }
    assert.ok(p.tileBudgetMb < p.tileCeilingMb && p.tileCeilingMb < PROFILES.high.tileBudgetMb);
    assert.ok(Number.isFinite(p.idleUnloadSeconds) && p.idleUnloadSeconds > 0);
    assert.ok(p.pixelRatioMax < PROFILES.high.pixelRatioMax && p.baseTextureSize === 2048);
  }
});

test('zoom out keeps the map clear without extending street vehicle visibility', () => {
  for (const p of [PROFILES.low, PROFILES.minimal]) {
    let last = 0;
    for (let d = 1; d <= 24000; d += 1) {
      const radius = loadRadiusFor(p, d);
      const oldFar = Math.min(Math.max(2200, 30 * d), 1.05 * radius);
      const {near, far} = hazeFor(p, d);
      if (d <= 600) {
        assert.equal(near, Math.min(Math.max(350, 6 * d), 0.35 * radius));
        assert.equal(far, oldFar);
      } else {
        assert.ok(oldFar >= p.vehicleDrawMetres * 1.1);
        assert.ok(far >= oldFar);
      }
      assert.ok(near >= last && near < far);
      last = near;
      if (d >= 1500) assert.ok(near >= 5.99 * d && far >= 29.99 * d);
    }
  }
});

function memoryStorage() {
  const map = new Map();
  return {getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)), removeItem: k => map.delete(k)};
}

test('a load that died without leaving makes the next phone load minimal', () => {
  const storage = memoryStorage();
  const env = {addEventListener() {}, document: {addEventListener() {}}};
  const first = crashGuard(storage, env);
  assert.equal(first.previous, null);
  first.arm('low');                       // the tab is killed here: no pagehide, no visibilitychange
  const second = crashGuard(storage, env);
  assert.equal(second.previous.profile, 'low');
  const chosen = chooseProfile({signals: iphone, guard: second});
  assert.equal(chosen.name, 'minimal');
  assert.equal(chosen.recovered, true);
  assert.equal(chooseProfile({signals: desktop, guard: second}).name, 'high');  // the desktop never changes
  second.clear();                          // left normally
  assert.equal(crashGuard(storage, env).previous, null);
  const old = crashGuard(storage, env, () => 0);
  old.arm('low');
  assert.equal(crashGuard(storage, env, () => 16 * 60 * 1000).previous, null);  // stale marker
});

test('touch devices get finger wording in the entry hint', () => {
  assert.match(hintText({touch: true,kind:"zoom"}), /pinch/i);
  assert.match(hintText({touch: true,kind:"select"}), /tap/i);
  assert.doesNotMatch(hintText({touch: true}), /scroll|click|WASD/i);
  assert.match(hintText({touch: false,kind:"zoom"}), /scroll to zoom/i);
});

test('discard releases once after a cached page returns, never on tab backgrounding', () => {
  const page = new EventTarget();
  let calls = 0;
  onPageDiscard(() => calls++, page);
  const hide = persisted => page.dispatchEvent(Object.assign(new Event('pagehide'), {persisted}));
  page.dispatchEvent(new Event('visibilitychange'));
  hide(true);
  page.dispatchEvent(new Event('pageshow'));
  assert.equal(calls, 0);
  hide(false);
  hide(false);
  assert.equal(calls, 1);
});

test('short phone profiles keep less detail than desktop and omit parent tiles', () => {
  const desktop = {...PROFILES.high, ...PROFILES.high.massingDetail};
  for (const name of ['low', 'minimal']) {
    const p = PROFILES[name];
    assert.ok(p.massingDetail, name);
    assert.equal(p.massingDetail.maxParentLevel, 0);
    const short = {...p, ...p.massingDetail};
    assert.ok(loadRadiusFor(short, 900) <= loadRadiusFor(p, 900) / 2);
    assert.ok(loadRadiusFor(short, 900) < loadRadiusFor(desktop, 900));
  }
  assert.ok(desktop.maxParentLevel > 0);
});

test('the desktop profile bounds its detail when the camera is far from its target', () => {
  const high = PROFILES.high;
  // Near views keep the full rule; the far rule is the short desktop radius the massing stands beyond.
  assert.deepEqual([185, 900, 12000].map(d => loadRadiusFor(high, d)), [5920, 28800, 384000]);
  assert.deepEqual([12001, 24000, 46000].map(d => loadRadiusFor(high, d)), [4000, 4000, 4000]);
  assert.deepEqual([900, 12000, 12001, 46000].map(d => parentLevelFor(high, d)), [Infinity, Infinity, 2, 2]);
  // The haze still reaches the horizon the massing draws.
  assert.deepEqual(hazeFor(high, 6000), {near: 36000, far: 180000});
  // Without the rule (no massing to stand beyond it) the profile loads as before.
  const plain = {...high, farDetail: null};
  assert.equal(loadRadiusFor(plain, 24000), 768000);
  assert.equal(parentLevelFor(plain, 24000), Infinity);
  for (const name of ['low', 'minimal']) assert.equal(PROFILES[name].farDetail, undefined, name);
});
