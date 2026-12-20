// The channels of the radio button: the Christmas radio (a list of stations that stand in for each other) and each local station
// of the city profile (`radio.stations`, with optional `alternates`: other URLs of the same station). One button steps through them.
import {t} from '../i18n.js';

const web = list => (list ?? []).filter(s => s && typeof s.url === 'string' && /^https?:\/\//.test(s.url));

// Names the address can use: "Radio Schaffhuuse" is `schaffhuuse` (also `radio-schaffhuuse`), `local-2`, or an alias of the profile's station.
export const slug = name => String(name ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/^radio(?=.)/, '');
const HOLIDAY_KEYS = new Set(['christmas', 'winter', 'weihnachten', 'xmas']);

// The channel the address asks for (?radio=schaffhuuse, ?radio=winter); null when it names none.
export function channelByKey(channels, key) {
  const k = slug(key);
  if (!k) return null;
  if (HOLIDAY_KEYS.has(k)) return channels.find(c => c.christmas) ?? null;
  return channels.find(c => c.id === String(key).toLowerCase() || c.slug === k || c.aliases?.includes(k)) ?? null;
}

export function buildChannels({christmas = {}, radio = {}} = {}) {
  const channels = [];
  const holiday = web(christmas.stations);
  if (holiday.length) channels.push({id: 'christmas', name: t('Christmas radio'), slug: 'christmas', christmas: true, stations: holiday});
  web(radio.stations).forEach((station, i) => {
    const alternates = (station.alternates ?? []).filter(u => typeof u === 'string' && /^https?:\/\//.test(u)).map(url => ({name: station.name, url}));
    channels.push({id: 'local-' + i, name: station.name, slug: slug(station.name), aliases: (station.aliases ?? []).map(slug), christmas: false, homepage: station.homepage,
      stations: [{name: station.name, url: station.url}, ...alternates]});
  });
  return channels;
}

// The channel the button starts with: the remembered one, else the Christmas radio while Christmas mode is on, else the first local station.
export function startChannel(channels, {remembered = null, christmasOn = false} = {}) {
  if (!channels.length) return null;
  if (christmasOn) return channels.find(c => c.christmas) ?? channels[0];
  return channels.find(c => c.id === remembered) ?? channels.find(c => !c.christmas) ?? channels[0];
}

export const following = (channels, id) => channels.length ? channels[(Math.max(0, channels.findIndex(c => c.id === id)) + 1) % channels.length] : null;
