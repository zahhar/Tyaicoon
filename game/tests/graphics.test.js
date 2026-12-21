import assert from 'node:assert/strict';
import test from 'node:test';
import {PROFILES} from '../src/device-profile.js';
import {canApplyGraphics, graphicsSettings, graphicsUrl, motionMeter, readGraphics, suggestedPreset, withoutMassing} from '../src/graphics.js';

const desktop = {hardwareConcurrency: 12, deviceMemoryGb: 8, maxTextureSize: 16384, hover: true};
const fourThreads = {...desktop, hardwareConcurrency: 4};
const touch = {...desktop, coarsePointer: true, hover: false};
const settings = ({search = '', ...options} = {}) => graphicsSettings({
  params: new URLSearchParams(search), signals: desktop, massing: true, ...options,
});

test('automatic quality uses device signals and keeps full foreground detail on four threads', () => {
  for (const [signals, expected] of [[desktop, 'high'], [fourThreads, 'balanced'], [touch, 'low'],
    [{...desktop, hardwareConcurrency: null}, 'high'], [{...fourThreads, deviceMemoryGb: 4}, 'low']]) {
    const {choice, active, recommended} = settings({signals});
    assert.deepEqual([choice, active, recommended], ['auto', expected, expected]);
  }
  const {profile} = settings({signals: fourThreads});
  assert.deepEqual(profile.loadRadius, PROFILES.high.massingDetail.loadRadius);
  for (const key of ['pixelRatioMax', 'treeDetailMetres', 'vehicleDrawMetres', 'trafficCars', 'transit']) {
    assert.equal(profile[key], PROFILES.high[key], key);
  }
});

test('manual presets override the device estimate without changing the recommendation', () => {
  for (const [saved, name, short] of [
    ['high', 'high', false], ['balanced', 'high', true], ['low', 'low', false],
    ['compact', 'low', true], ['minimal', 'minimal', false],
  ]) {
    const {choice, active, profile, recommended} = settings({signals: fourThreads, saved});
    assert.deepEqual([choice, active, recommended, profile.name], [saved, saved, 'balanced', name]);
    const base = PROFILES[name];
    assert.deepEqual(profile.loadRadius, (short ? base.massingDetail : base).loadRadius);
    assert.equal(profile.traffic, saved !== 'minimal');
  }
  assert.equal(settings({saved: 'unknown'}).choice, 'auto');
});

test('without distant buildings only full-radius presets are available', () => {
  const result = settings({signals: fourThreads, massing: false, saved: 'balanced'});
  assert.deepEqual(result.available, ['high', 'low', 'minimal']);
  assert.deepEqual([result.choice, result.active], ['auto', 'high']);
  const {profile} = settings({massing: false, search: '?profile=low&detailRadius=short'});
  assert.deepEqual(profile.loadRadius, PROFILES.low.loadRadius);
});

test('a missing massing layer restores the full profile after a provisional choice', () => {
  for (const saved of [null, 'balanced', 'compact']) {
    const state = settings({signals: fourThreads, saved});
    withoutMassing(state);
    const {profile} = state;
    assert.equal(state.active, saved === 'compact' ? 'low' : 'high');
    assert.equal(state.recommended, 'high');
    assert.equal(profile.loadRadius, PROFILES[profile.name].loadRadius);
    assert.equal(profile.maxParentLevel, PROFILES[profile.name].maxParentLevel);
    assert.deepEqual(state.available, ['high','low','minimal']);
  }
});

test('URL diagnostics override a saved preset and invalid profile names are ignored', () => {
  for (const [search, expected] of [
    ['?profile=low', 'low'], ['?profile=high&detailRadius=short', 'balanced'],
    ['?profile=low&detailRadius=short', 'compact'], ['?detailRadius=short', 'balanced'],
    ['?profile=unknown', 'minimal'], ['?profile=constructor', 'minimal'],
  ]) {
    const {active, choice} = settings({saved: 'minimal', search});
    assert.deepEqual([active, choice], [expected, expected], search);
  }
  const {profile} = settings({signals: fourThreads, search: '?profile=high'});
  assert.deepEqual(profile.loadRadius, PROFILES.high.loadRadius);
});

test('survey ignores personal preferences and the phone reload guard takes priority over saved quality', () => {
  const survey = settings({survey: true, massing: false, signals: touch, saved: 'minimal'});
  assert.deepEqual([survey.choice, survey.active, survey.profile.name], ['auto', 'high', 'high']);
  const guard = {previous: {profile: 'low'}};
  const recovered = settings({signals: touch, saved: 'high', guard});
  assert.equal(recovered.profile.recovered, true);
  assert.deepEqual([recovered.choice, recovered.active, recovered.profile.traffic], ['auto', 'minimal', false]);
  assert.equal(settings({guard, saved: 'balanced'}).active, 'balanced');
});

function graphicsStorage(values = new Map()) {
  return {localStorage: {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
  }};
}

test('applying the preselected Automatic option in recovery clears High for the next load', () => {
  const env = graphicsStorage();
  const url = new URL('https://example.test/');
  graphicsUrl(url, 'high', env);
  const load = guard => settings({signals: touch, saved: readGraphics(env), guard});
  const recovery = load({previous: {profile: 'high'}});
  assert.deepEqual([recovery.choice, recovery.active], ['auto', 'minimal']);
  assert.equal(canApplyGraphics(recovery, 'auto', env), true);
  assert.equal(readGraphics(env), 'high');
  assert.equal(load().active, 'high');

  graphicsUrl(url, recovery.choice, env);
  assert.equal(readGraphics(env), null);
  const next = load();
  assert.deepEqual([next.choice, next.active, next.recommended], ['auto', 'low', 'low']);
  assert.equal(canApplyGraphics(next, 'auto', env), false);
  assert.equal(canApplyGraphics(next, 'high', env), true);
  assert.equal(canApplyGraphics(load({previous: {profile: 'low'}}), 'auto', env), false);
});

test('saving only the preset clears URL overrides and automatic restores device selection', () => {
  const values = new Map();
  const env = graphicsStorage(values);
  const url = new URL('https://example.test/?view=hill&profile=low&detailRadius=short#camera');
  assert.equal(graphicsUrl(url, 'balanced', env).href, 'https://example.test/?view=hill#camera');
  assert.deepEqual([...values.values()], ['balanced']);
  assert.equal(settings({saved: readGraphics(env)}).active, 'balanced');
  graphicsUrl(url, 'auto', env);
  assert.equal(readGraphics(env), null);
  assert.equal(settings({saved: readGraphics(env)}).active, 'high');
});

test('blocked storage falls back to reloadable URLs and preserves unrelated options', () => {
  const env = {get localStorage() { throw new Error('Storage blocked'); }};
  assert.equal(readGraphics(env), null);
  const url = new URL('https://example.test/?view=hill');
  for (const choice of ['balanced', 'compact', 'minimal', 'high', 'low', 'auto']) {
    const {search, searchParams} = graphicsUrl(url, choice, env);
    assert.equal(searchParams.get('view'), 'hill');
    assert.equal(settings({search}).choice, choice);
  }
});

test('motion FPS uses consecutive moving frames and rolls over the most recent 120 intervals', () => {
  const meter = motionMeter();
  for (let i = 0; i <= 44; i++) meter.frame(i * 20, true);
  meter.frame(900, false);
  meter.frame(1200, true);
  meter.frame(1200, true);
  meter.frame(2200, true);
  assert.equal(meter.fps(), null);
  meter.frame(2220, true);
  assert.equal(meter.fps(), 50);
  for (let i = 1; i <= 120; i++) meter.frame(2220 + i * 50, true);
  assert.equal(meter.fps(), 20);
});

test('slow turns suggest a lower preset without changing the current scene', () => {
  const current = settings();
  assert.deepEqual([null, 30, 29, 20, 19].map(fps => suggestedPreset(current, fps)),
    ['high', 'high', 'balanced', 'balanced', 'low']);
  assert.equal(suggestedPreset(settings({signals: touch, saved: 'high'}), 25), 'low');
  assert.equal(suggestedPreset(settings({saved: 'minimal'}), 5), 'minimal');
  assert.equal(suggestedPreset(settings({massing: false}), 25), 'low');
  assert.deepEqual(current, settings());
});

test('the far detail rule applies only to the full desktop preset with distant buildings', () => {
  assert.deepEqual(settings().profile.farDetail, PROFILES.high.farDetail);
  assert.equal(settings({massing: false}).profile.farDetail, null);
  assert.equal(settings({survey: true}).profile.farDetail, null);
  assert.equal(settings({saved: 'balanced'}).profile.farDetail, null);
  const state = settings();
  withoutMassing(state);
  assert.equal(state.profile.farDetail, null);
});
