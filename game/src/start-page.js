// The page before any module or the scene file has loaded (game/README.md, "Start in time"). vite.config.js
// bundles this file with start-time.js and sun.js into a small classic script inlined as the first element of
// index.html's body, so it runs before the first paint, with no request of its own. It
// - lays the page out as the game view when the game view will open (main.js decides with the same surveyRequested),
//   so the Survey masthead and sidebar do not flash first;
// - paints the page and the map behind the canvas with the sky colour of the city clock's starting instant, so a
//   night start does not open on a pale map.
// The scene file is not read yet, so the clock is the bundled daylight profile of the default city: ?time= on its
// date, else the instant the clock saved in this tab's session, else the city's own time now (the present instant in
// the profile's time zone): the same instant the clock starts at, since the game opens at the city's time now.
import {setSkyLook} from './sun.js';
import {clockStorageKey, hexColor, lightAt, startInstant} from './start-time.js';
import {applyMood} from './christmas/mood.js';

// Survey mode: asked for, or implied by a capture, study or benchmark flag (main.js).
export function surveyRequested(params) {
  const flag = params.get('survey');
  return flag === '1' || (flag !== '0' && (params.get('shots') === '1' || params.get('bench') === '1' ||
    ['view', 'blind', 'stop'].some(key => params.has(key)) || params.get('street') === '1'));
}

// profiles: [{timeZone, date, latitude, longitude}] (the bundled daylight profiles). Returns what the page shows.
export function startPage({search = '', storage = null, now = Date.now(), profiles = []} = {}) {
  const params = new URLSearchParams(search);
  const game = !surveyRequested(params);
  const profile = profiles[0];
  if (!game || !profile) return {game, color: null, source: null};
  let saved = null;
  try { saved = JSON.parse(storage?.getItem(clockStorageKey(profile.timeZone, profile.date)) ?? 'null'); } catch {}
  setSkyLook(params.get('night') === '1' ? 1 : 2);  // the readable night is the default; ?night=1 the earlier one
  const start = startInstant({spec: profile, search, saved, now});
  const light = applyMood(lightAt(start.instant, profile.latitude, profile.longitude));
  setSkyLook(1);
  return {game, color: hexColor(light.background), source: start.source, instant: start.instant};
}

export function applyStartPage(doc, win, profiles) {
  let storage = null;
  try { storage = win.sessionStorage; } catch {}
  const page = startPage({search: win.location.search, storage, now: Date.now(), profiles});
  const root = doc.documentElement;
  // The script is the first element of <body> (index.html): the body exists, the rest of the page does not yet.
  if (page.game) doc.body.classList.add('game-view');
  if (page.color) {
    root.style.setProperty('--start-sky', page.color);
    doc.querySelector('meta[name="theme-color"]')?.setAttribute('content', page.color);
  }
  return page;
}
