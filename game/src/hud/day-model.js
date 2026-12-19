// The day as the time control shows it: minutes since local midnight, the phase of the day, the sky strip and the
// quick moments (dawn, noon, dusk, night). Pure functions: the clock supplies the sun (city-clock.js), so
// nothing here names a place or a season.
import {t} from '../i18n.js';

export const DAY_MINUTES = 1440;
const clampMinute = minutes => Math.min(DAY_MINUTES - 1, Math.max(0, minutes));
const pad = value => String(value).padStart(2, '0');

export function formatMinutes(minutes) {
  const whole = Math.round(clampMinute(minutes));
  return `${pad(Math.floor(whole / 60))}:${pad(whole % 60)}`;
}

export function parseMinutes(text) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text ?? '');
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

// Highest sun and the minute it happens, from the sun's elevation (degrees) at any minute of the day.
export function dayProfile(elevationAt, {rise = null, set = null} = {}) {
  let noon = 720, maxElevation = -Infinity;
  for (let minute = 0; minute < DAY_MINUTES; minute += 5) {
    const elevation = elevationAt(minute);
    if (elevation > maxElevation) { maxElevation = elevation; noon = minute; }
  }
  return {noon, maxElevation, rise, set};
}

// One word for the light: night below -6°, dawn and dusk to the horizon, then golden hour or early morning
// while the sun is low (under a third of the day's highest), morning or afternoon, and midday near the top.
export function phaseName(elevation, profile, minute) {
  const afternoon = minute > profile.noon;
  if (elevation <= -6) return t('Night');
  if (elevation <= 0) return afternoon ? t('Dusk') : t('Dawn');
  const share = profile.maxElevation > 0 ? elevation / profile.maxElevation : 0;
  if (share < 0.35) return afternoon ? t('Golden hour') : t('Early morning');
  if (share < 0.85) return afternoon ? t('Afternoon') : t('Morning');
  return t('Midday');
}

// Quick moments in minutes: sunrise, the highest sun, sunset, and a dark hour two hours after sunset (late
// evening when the sun sets late). A day without sunrise or sunset falls back to fixed hours.
export function quickMoments(profile) {
  const {rise, set, noon} = profile;
  const dusk = set ?? 18 * 60;
  return {
    dawn: Math.round(rise ?? 6 * 60),
    noon: Math.round(noon),
    dusk: Math.round(dusk),
    night: Math.round(clampMinute(Math.max(dusk + 120, 21 * 60))),
  };
}

// CSS gradient of the sky colour across the day (colourAt(minute) -> 0xRRGGBB), the strip the thumb slides on.
export function skyGradient(colourAt, steps = 48) {
  const stops = [];
  for (let i = 0; i <= steps; i++) {
    const colour = colourAt(Math.min(DAY_MINUTES - 1, (i / steps) * DAY_MINUTES));
    stops.push(`#${colour.toString(16).padStart(6, '0')} ${(i / steps * 100).toFixed(2)}%`);
  }
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

export const minuteToFraction = minutes => clampMinute(minutes) / (DAY_MINUTES - 1);
export const fractionToMinute = fraction => clampMinute(Math.round(Math.min(1, Math.max(0, fraction)) * (DAY_MINUTES - 1)));
