import {chooseProfile, PROFILES} from './device-profile.js';

const KEY = 'tyaicoon.graphics.v1';
export const presets = {
  high:     {name: 'High',        profile: 'high',    detail: 'Full distance, trees and traffic'},
  balanced: {name: 'Balanced',    profile: 'high',    short: true, detail: 'High quality nearby, simpler distant buildings'},
  low:      {name: 'Performance', profile: 'low',     detail: 'Lighter traffic and a shorter view'},
  compact:  {name: 'Compact',     profile: 'low',     short: true, detail: 'Nearby detail only, with traffic'},
  minimal:  {name: 'Minimal',     profile: 'minimal', detail: 'Lower resolution, no vehicles'},
};

// Keep only a preset name. The device signals and motion samples stay in memory.
export function readGraphics(env = globalThis) {
  try { return env.localStorage.getItem(KEY); } catch { return null; }
}

export function canApplyGraphics(settings, choice, env = globalThis) {
  if (choice !== settings.choice) return true;
  // Recovery selects Automatic temporarily. Applying it explicitly clears the saved preset.
  return choice === 'auto' && settings.profile.recovered === true && readGraphics(env) !== null;
}

export function graphicsUrl(url, choice, env = globalThis) {
  url.searchParams.delete('profile');
  url.searchParams.delete('detailRadius');
  try {
    if (choice === 'auto') env.localStorage.removeItem(KEY);
    else env.localStorage.setItem(KEY, choice);
  } catch {
    const preset = presets[choice];
    if (preset) {
      url.searchParams.set('profile', preset.profile);
      if (preset.short) url.searchParams.set('detailRadius', 'short');
    }
  }
  return url;
}

export function graphicsSettings({params, survey, signals, guard, saved, massing}) {
  massing = massing && !survey;
  const automatic = chooseProfile({survey, signals, guard});
  const available = Object.keys(presets).filter(key => massing || !presets[key].short);
  const threads = signals.hardwareConcurrency;
  const recommended = automatic.name === 'high' && threads > 0 && threads <= 4 && massing
    ? 'balanced' : automatic.name;
  const forced = params.get('profile');
  const hasOverride = Object.hasOwn(PROFILES, forced);
  const manual = !survey && !automatic.recovered && available.includes(saved);
  let choice = manual ? saved : 'auto';
  let active = manual ? saved : recommended;
  const override = hasOverride || params.has('detailRadius');
  if (override) {
    const name = hasOverride ? forced : automatic.name;
    active = choice = available.find(key => presets[key].profile === name &&
      !!presets[key].short === (params.get('detailRadius') === 'short')) ?? name;
  }
  const preset = presets[active];
  const profile = hasOverride || (manual && !override)
    ? chooseProfile({search: '?profile=' + preset.profile, signals}) : automatic;
  if (manual && !override) profile.reasons = ['Saved graphics setting'];
  // farDetail stands on the massing beyond it; a short radius is already bounded.
  if (!massing) profile.farDetail = null;
  if (preset.short || (massing && params.get('detailRadius') === 'short')) {
    Object.assign(profile, profile.massingDetail, {farDetail: null});
    profile.reasons = [...profile.reasons, 'Short detail radius'];
  }
  return {choice, active, available, recommended, profile};
}

// A scene without the distant layer needs the ordinary radius and parent
// levels. Keep the saved choice intact for the next scene that supports it.
export function withoutMassing(settings) {
  const {profile} = settings;
  settings.available = settings.available.filter(key => !presets[key].short);
  if (settings.recommended === 'balanced') settings.recommended = 'high';
  if (presets[settings.active].short) {
    settings.active = profile.name;
    if (settings.choice !== 'auto') settings.choice = profile.name;
  }
  const base = PROFILES[profile.name];
  profile.loadRadius = base.loadRadius;
  profile.maxParentLevel = base.maxParentLevel;
  profile.farDetail = null;
  profile.reasons = profile.reasons.filter(reason => reason !== 'Short detail radius');
}

// Measure only consecutive frames of camera movement after startup. Do no work
// to update the UI or sort samples in the render loop.
export function motionMeter() {
  const samples = new Float64Array(120);
  let last = null, count = 0, sum = 0;
  return {
    frame(time, moving) {
      const dt = time - last;
      if (moving && last !== null && dt > 0 && dt < 1000) {
        const index = count++ % samples.length;
        sum += dt - samples[index];
        samples[index] = dt;
      }
      last = moving ? time : null;
    },
    fps: () => count < 45 ? null : Math.round(1000 * Math.min(count, samples.length) / sum),
  };
}

// Slow turns are a suggestion only. Never change an active scene mid-flight.
export function suggestedPreset({active, available, recommended}, fps) {
  if (fps == null || fps >= 30) return recommended;
  const next = available.indexOf(active) + (fps < 20 && active === 'high' ? 2 : 1);
  return available[Math.min(available.length - 1, Math.max(next, available.indexOf(recommended)))];
}
