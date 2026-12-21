// SPDX-License-Identifier: GPL-3.0-or-later
import {civilParts, clockFormatter, TIME_PARAMETER, validDate} from './start-time.js';
import {setFoliage} from './foliage.js';
import {setDefaultWeather} from './weather.js';

const defaults = {spring: '03-15', summer: '06-01', autumn: '09-15', winter: '12-01'};
export const SEASONS = Object.keys(defaults);

// Each start is inclusive. Exactly one interval crosses New Year, whichever season that is.
export function seasonOf(date, starts = defaults) {
  if (!validDate(date)) throw new RangeError('Expected a calendar date in YYYY-MM-DD form');
  const days = SEASONS.map(name => starts?.[name]);
  if (days.some(day => typeof day !== 'string' || !validDate('2001-' + day)) ||
      Object.keys(starts).length !== SEASONS.length ||
      days.filter((day, i) => day <= days.at(i - 1)).length !== 1) {
    throw new RangeError('Expected four distinct annual MM-DD dates in seasonal order');
  }
  const day = date.slice(5);
  return SEASONS.find((name, i) => {
    const start = starts[name], end = days[(i + 1) % days.length];
    return start < end ? day >= start && day < end : day >= start || day < end;
  });
}

// Offsets in days from each inclusive start. Stretch the same sequence to fit the
// profile's interval, including short seasons and seasons that span New Year.
const cycle = {
  spring: {span: 78, preview: 54, bud: 15, leafy: 44, bloom: 39, peak: 51, fade: 62},
  summer: {span: 106, preview: 47},
  autumn: {span: 77, preview: 29, peak: 29, fall: 34, mostlyBare: 51, bare: 74},
  winter: {span: 104, preview: 50, full: 45, thaw: 76},
};
const dayMs = 86400000, base = Date.parse('2001-01-01');
// Put leap day halfway between its neighbours, so annual landmarks keep their dates.
const ordinal = day => day === '02-29' ? ordinal('03-01') - 0.5 : (Date.parse('2001-' + day) - base) / dayMs;
const distance = (from, to) => (ordinal(to) - ordinal(from) + 365) % 365;

function duration(name, starts) {
  const next = SEASONS[(SEASONS.indexOf(name) + 1) % SEASONS.length];
  return distance(starts[name], starts[next]);
}

export function seasonDay(name, date, starts = defaults) {
  const {preview, span} = cycle[name], length = duration(name, starts);
  // Round forward so a shorter or longer autumn still opens at full colour.
  const offset = Math.min(length - 1, Math.ceil(preview * length / span));
  const day = new Date(base + (ordinal(starts[name]) + offset) * dayMs).toISOString();
  return date.slice(0, 4) + day.slice(4, 10);
}

const ramp = (day, first, last) => Math.min(1, Math.max(0, (day - first) / (last - first)));

export function snowCover(day) {
  const {full, thaw, span} = cycle.winter;
  if (day < 0 || day >= span) return 0;
  return (0.04 + 0.96 * ramp(day, 0, full)) * (1 - ramp(day, thaw, span));
}

export function autumnLeaves(day) {
  const {peak, fall, mostlyBare, bare} = cycle.autumn;
  const colour = ramp(day, 0, peak);
  return {
    turned: 0.04 + 0.96 * colour,
    tint: 0.15 + 0.85 * colour,
    bare: 0.65 * ramp(day, fall, mostlyBare) + 0.35 * ramp(day, mostlyBare, bare),
  };
}

export function springLeaves(day) {
  const {bud, leafy, bloom, peak, fade, span} = cycle.spring;
  return {
    bare: 1 - ramp(day, bud, leafy),
    fresh: 1 - ramp(day, peak, span),
    blossom: ramp(day, bloom, peak) * (1 - ramp(day, peak, fade)),
  };
}

export function degreesOn(date, starts = defaults) {
  const name = seasonOf(date, starts);
  const day = distance(starts[name], date.slice(5)) * cycle[name].span / duration(name, starts);
  if (name === 'winter') return {season: name, snow: snowCover(day), bare: 1};
  if (name === 'autumn') return {season: name, snow: 0, ...autumnLeaves(day)};
  if (name === 'spring') return {season: name, snow: 0, ...springLeaves(day)};
  return {season: name, snow: 0, bare: 0};
}

function fixedView(params) {
  return TIME_PARAMETER.test(params.get('time')) || params.get('shots') === '1' ||
    params.get('bench') === '1' || params.get('perf') === 'report';
}

// Feed the opening frame and subsequent changes of city date through the same calendar.
// An explicit season pins a typical day.
export function followSeasons(params, starts = defaults) {
  const chosen = params.get('season'), date = params.get('date');
  const forced = SEASONS.includes(chosen) ? chosen : fixedView(params) && !validDate(date) ? 'summer' : null;
  const input = params.get('snow')?.trim();
  const override = input && Number.isFinite(Number(input)) ? Number(input) : null;
  let previous, lastSeason;
  return cityDate => {
    const day = cityDate ?? (validDate(date) ? date : civilParts(Date.now(), clockFormatter()).date);
    const shown = forced ? seasonDay(forced, day, starts) : day;
    if (shown === previous) return;
    previous = shown;
    const degrees = degreesOn(shown, starts);
    const {season} = degrees;
    setFoliage(degrees);
    // A host's report stays until the season changes. URL cover stays pinned.
    setDefaultWeather({snow: override ?? degrees.snow}, {replaceReport: override !== null || lastSeason !== season});
    lastSeason = season;
  };
}
