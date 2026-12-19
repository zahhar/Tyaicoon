// The Christmas look of the light: a colder, softer sky by day (overcast winter air, the ground bouncing light back up),
// a deeper blue dusk. city-clock.js passes every lightAt() result through applyMood(), so the sky, the fog and the
// hemisphere light move together and the time control keeps working.
import {wanted} from './state.js';

export const mood = {amount: wanted() ? 1 : 0, night: 0};

const channel = (hex, shift) => (hex >> shift) & 255;
export function mix(from, to, f) {
  const k = Math.max(0, Math.min(1, f));
  const lerp = shift => Math.round(channel(from, shift) + (channel(to, shift) - channel(from, shift)) * k);
  return (lerp(16) << 16) | (lerp(8) << 8) | lerp(0);
}

const SKY_DAY = 0xb9c9db, SKY_DUSK = 0x27385a, HEMI_SKY = 0xb8cadf, HEMI_GROUND = 0xe6edf5;

// Mutates and returns `light` (a fresh object per call).
export function applyMood(light) {
  mood.night = light.night ?? 0;
  const a = mood.amount;
  if (a <= 0) return light;
  const night = Math.max(0, Math.min(1, mood.night));
  const day = 1 - night;
  light.background = mix(mix(light.background, SKY_DAY, 0.42 * a * day), SKY_DUSK, 0.22 * a * night);
  light.hemisphere = {
    sky: mix(light.hemisphere.sky, HEMI_SKY, 0.35 * a),
    ground: mix(light.hemisphere.ground, HEMI_GROUND, 0.6 * a),
    intensity: light.hemisphere.intensity * (1 + 0.12 * a),
  };
  light.sunLight = {...light.sunLight, intensity: light.sunLight.intensity * (1 - 0.28 * a)};
  return light;
}
