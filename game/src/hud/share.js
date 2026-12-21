// The shareable state of a view: where the camera is and what hour it is, as two URL parameters that the game
// reads on load. `cam` is `lon,lat,distance_m,heading_deg,tilt_deg` (the target ground point, the same pose as
// the experience block's home view); `time` is the city's local `HH:MM`, which city-clock.js already reads; `names=1`
// says the names on the map are on (they are off by default).

const rad = Math.PI / 180;
const TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const wrap360 = degrees => ((degrees % 360) + 360) % 360;

export function encodeCamera({lon, lat, distance, azimuth, polar}) {
  const heading = Math.round(wrap360(-azimuth / rad)) % 360;
  const tilt = Math.round(Math.min(89, Math.max(0, polar / rad)));
  return [lon.toFixed(5), lat.toFixed(5), Math.round(distance), heading, tilt].join(',');
}

// Parse `cam`; null for anything that is not five finite numbers inside the WGS84 box.
export function decodeCamera(text) {
  if (typeof text !== 'string') return null;
  const parts = text.split(',').map(Number);
  if (parts.length !== 5 || text.split(',').some(part => part.trim() === '') || !parts.every(Number.isFinite)) return null;
  const [lon, lat, distance, heading, tilt] = parts;
  if (Math.abs(lon) > 180 || Math.abs(lat) > 90 || distance <= 0 || tilt < 0 || tilt > 89.9) return null;
  return {lon, lat, distance, azimuth: -wrap360(heading) * rad, polar: tilt * rad};
}

// `photo` is a camera on a tripod instead: `lon,lat,height_m,heading_deg,tilt_deg,fov_deg,roll_deg`. The point is where
// the photographer stood, the height is above the ground there, the tilt above the horizon (negative looks down) and
// `fov` the vertical angle of view; the roll may be left out.
export function encodePhoto({lon, lat, height, heading, tilt, fov, roll = 0}) {
  const degrees = (value, digits = 2) => String(+(value / rad).toFixed(digits));
  return [lon.toFixed(6), lat.toFixed(6), String(+height.toFixed(1)), String(+wrap360(heading / rad).toFixed(2)), degrees(tilt), String(+fov.toFixed(2)), degrees(roll)].join(',');
}
export function decodePhoto(text) {
  if (typeof text !== 'string') return null;
  const parts = text.split(',');
  if (parts.length < 6 || parts.length > 7 || parts.some(part => part.trim() === '')) return null;
  const [lon, lat, height, heading, tilt, fov, roll = 0] = parts.map(Number);
  if (![lon, lat, height, heading, tilt, fov, roll].every(Number.isFinite)) return null;
  if (Math.abs(lon) > 180 || Math.abs(lat) > 90 || height < 0 || height > 5000 || Math.abs(tilt) > 87 || fov < 2 || fov > 110 || Math.abs(roll) > 45) return null;
  return {lon, lat, height, heading: wrap360(heading) * rad, tilt: tilt * rad, fov, roll: roll * rad};
}

// The `photo` values of a held camera (camera-rig.js held); null in the ordinary map view.
export function photoOf(held, model) {
  if (!held) return null;
  const {position: {x, y, z}, ...look} = held, [lon, lat] = model.unproject(x, z);
  return {lon, lat, height: Math.max(0, y - model.elevation(x, z)), ...look};
}

export const validTime = text => typeof text === 'string' && TIME.test(text);

// The URL for the present view: only `cam` and `time` change; every other parameter stays. `time: null` (the city is
// live) removes the hour, so the link opens live.
// `names: true` adds `names=1` (the names on the map are on); false removes it.
// `photo` carries a camera on a tripod in place of `cam`.
export function shareUrl(href, {camera, photo = null, time, names}) {
  const url = new URL(href);
  if (camera) url.searchParams.set('cam', encodeCamera(camera));
  if (photo) { url.searchParams.set('photo', encodePhoto(photo)); url.searchParams.delete('cam'); }
  else url.searchParams.delete('photo');
  if (time && validTime(time)) url.searchParams.set('time', time);
  else if (time === null) url.searchParams.delete('time');   // live: the link carries no hour
  if (names === true) url.searchParams.set('names', '1');
  else if (names === false) url.searchParams.delete('names');
  return url;
}

// Preserve the native share sheet on touch-first devices. Dismissal is a decision to stop.
export async function shareView({device, touch, title, url, copy}) {
  const data = {title, url};
  if (touch && typeof device.share === 'function') {
    try {
      if (!device.canShare || device.canShare(data)) {
        await device.share(data);
        return 'shared';
      }
    } catch (error) {
      if (error?.name === 'AbortError') return 'cancelled';
    }
  }
  return await copy(url) ? 'copied' : 'manual';
}
