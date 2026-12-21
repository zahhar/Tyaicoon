// The city clock's starting instant and the light it gives, as pure functions (no three.js, no DOM), so the very
// first moments of a start agree with the clock (game/README.md, "Start in time"):
// - the page itself, before any script module or the scene file has loaded (start-page.js, inlined into
//   index.html by vite.config.js);
// - the early base-layer frame drawn while the detailed tiles load (main.js startEarly);
// - the city clock (city-clock.js startClock), which takes over from them.
// All three call startInstant with what they know at that moment, so they agree whenever they know the same.
import {NIGHT, skyLook, skyState, sunDirection, twilightHold} from './sun.js';

const rad = Math.PI / 180;
const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
export const TIME_PARAMETER = /^((?:[01]\d|2[0-3]):[0-5]\d)(?::([0-5]\d))?$/;

export function validDate(day) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000')) return false;
  const value = Date.parse(day);
  return Number.isFinite(value) && new Date(value).toISOString().slice(0, 10) === day;
}

export function civilParts(instant, formatter) {
  const parts = Object.fromEntries(formatter.formatToParts(instant).map((p) => [p.type, p.value]));
  return {date: parts.year.padStart(4, '0') + '-' + parts.month + '-' + parts.day, time: parts.hour + ':' + parts.minute};
}

export function civilInstant(date, time, formatter) {
  const desired = Date.parse(date + 'T' + time + ':00Z');
  let value = desired;
  for (let i = 0; i < 3; i++) {
    const local = civilParts(value, formatter);
    const diff = desired - Date.parse(local.date + 'T' + local.time + ':00Z');
    if (!diff) break;
    value += diff;
  }
  return value;
}

export function clockFormatter(timeZone) {
  return new Intl.DateTimeFormat('en-GB', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
}

// The session storage key of a clock (city-clock.js saves the instant there on navigation).
export const clockStorageKey = (timeZone, date) => 'city-clock-v2:' + timeZone + ':' + date;

// The instant the city clock starts at, and how it got it. The rule is the one of branch ux-explore (b23760f, "Start at
// the city's time now, live", decided 2026-12-10): the game opens at the city's own local time now, with the clock
// live. "Now" is the present instant; the city's time zone (not the viewer's) only turns it into the city's hour.
// - spec: {timeZone, date} of the clock (scene `clock`, or the bundled daylight profile);
// - search: the page's query string; saved: the parsed session storage entry or null;
// - openAt: the scene's opening hour (experience.default_hour, game view only); transit: the scene has a timetable;
// - now: Date.now().
// Order: ?time= (and the fixed instants of ?shots=1, ?bench=1, ?season=summer), ?date=, the saved session, then the
// present. The opening hour on the clock's date is only the fallback for a clock without a time zone, where "now"
// cannot be told in the city's time.
export function startInstant({spec, search = '', saved = null, openAt = null, transit = false, now = Date.now()}) {
  const params = new URLSearchParams(search);
  // Without a time zone the formatter is the viewer's own (Intl's default), as the clock's display was before.
  const formatter = clockFormatter(spec.timeZone);
  const fixedRun = params.get('shots') === '1' || params.get('bench') === '1';
  const scenario = params.get('season') === 'summer';
  // time=HH:MM or HH:MM:SS (checks that need a given second, such as a pedestrian phase).
  const timeMatch = TIME_PARAMETER.exec(params.get('time') ?? '');
  const date = validDate(params.get('date')) ? params.get('date') : null;
  const forced = timeMatch ? timeMatch[1] : fixedRun || scenario ? (transit ? '08:00' : '12:00') : null;
  // A date alone opens at the present city hour and runs from there.
  if (date && !forced) {
    const {time} = civilParts(now, formatter);
    return {instant: civilInstant(date, time, formatter), speed: 1, forced: time, fixedRun, scenario,
      opening: false, live: false, source: 'date parameter', formatter};
  }
  const hasSaved = Number.isFinite(saved?.instant);
  const opening = !forced && !hasSaved && !spec.timeZone && Boolean(openAt && spec.date && HHMM.test(openAt));
  let instant = forced ? civilInstant(date ?? spec.date, forced, formatter) + Number(timeMatch?.[2] ?? 0) * 1000
    : hasSaved ? saved.instant
      : opening ? civilInstant(spec.date, openAt, formatter)
        : now;
  // A check that needs moving traffic at a given hour passes speed= with time= (check-far-traffic.mjs): the clock then
  // runs from that instant at that speed and never goes live, which choosing 1x in the menu would do.
  const forcedSpeed = [0, 1, 60, 600].includes(Number(params.get('speed'))) ? Number(params.get('speed')) : 0;
  const speed = forced ? forcedSpeed : [0, 1, 60, 600].includes(saved?.speed) ? saved.speed : 1;
  if (!forced && hasSaved && Number.isFinite(saved?.savedAt)) instant += Math.max(0, now - saved.savedAt) * speed;
  const source = forced ? (timeMatch ? 'time parameter' : 'fixed run') : hasSaved ? 'saved session' : opening ? 'opening hour' : 'present';
  return {instant, speed, forced, fixedRun, scenario, opening, live: !forced && !hasSaved && !opening, source, formatter};
}

// The light of the sky, the sun and the city at `instant`, as city-clock.js applies it on every paint. `radiation`:
// the satellite row at that instant (daylight.js radiationAt) or null. Colours are 0xRRGGBB sRGB integers.
export function lightAt(instant, latitude, longitude, radiation = null) {
  const sun = sunDirection(instant, latitude, longitude);
  const elevationFactor = Math.max(0, Math.sin(sun.elevation * rad));
  const diffuse = radiation ? Math.min(1.5, radiation[2] / 180) : Math.sqrt(elevationFactor);
  const daylightOf = s => 0.25 + (s.hemisphereIntensity - 0.25) * (0.25 + 0.75 * diffuse);
  // The readable night (sun.js coolNightState) is held on near the horizon while the daylight is weaker than the
  // night's fill: full up to the night level, gone at 1.5 × it, and never with the sun above 6°.
  let hold = 0;
  if (skyLook() === 2 && twilightHold()) {
    const daylight = daylightOf(skyState(sun.elevation));
    const level = NIGHT.hemisphereIntensity;
    hold = (1 - Math.min(1, Math.max(0, (daylight - level) / (0.5 * level)))) * (1 - smooth(3, 6, sun.elevation));
  }
  const state = skyState(sun.elevation, hold);
  return {
    sun, state,
    background: state.fog !== state.sky ? state.fog : state.sky,
    hemisphere: {sky: state.hemisphereSky, ground: state.hemisphereGround, intensity: Math.max(state.nightFill ?? 0, daylightOf(state))},
    sunLight: {color: state.sun,
      intensity: state.sunIntensity * (radiation ? Math.min(1.5, radiation[1] / 800) : 0.35 + 0.65 * Math.sqrt(elevationFactor))},
    exposure: state.exposure,
    // 1 at night, 0 by day: street lamps, lit windows and the ?night=2 tone (building-light.js setBuildingTime).
    night: state.night,
  };
}

// Weekday (0 Sunday) and fractional hour of `instant` on the clock, as setBuildingTime takes them.
export function buildingTime(instant, formatter) {
  const local = civilParts(instant, formatter);
  return {day: new Date(local.date + 'T12:00:00Z').getUTCDay(), hour: Number(local.time.slice(0, 2)) + Number(local.time.slice(3)) / 60};
}

export const hexColor = value => '#' + value.toString(16).padStart(6, '0');

function smooth(lo, hi, x) {
  if (x <= lo) return 0;
  if (x >= hi) return 1;
  const t = (x - lo) / (hi - lo);
  return t * t * (3 - 2 * t);
}
