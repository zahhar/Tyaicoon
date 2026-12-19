// The channels of the radio button: the Christmas radio (a list of stations that stand in for each other) and each local station
// of the city profile (`radio.stations`, with optional `alternates`: other URLs of the same station). One button steps through them.
import {t} from '../i18n.js';

const web = list => (list ?? []).filter(s => s && typeof s.url === 'string' && /^https?:\/\//.test(s.url));

export function buildChannels({christmas = {}, radio = {}} = {}) {
  const channels = [];
  const holiday = web(christmas.stations);
  if (holiday.length) channels.push({id: 'christmas', name: t('Christmas radio'), christmas: true, stations: holiday});
  web(radio.stations).forEach((station, i) => {
    const alternates = (station.alternates ?? []).filter(u => typeof u === 'string' && /^https?:\/\//.test(u)).map(url => ({name: station.name, url}));
    channels.push({id: 'local-' + i, name: station.name, christmas: false, homepage: station.homepage, stations: [{name: station.name, url: station.url}, ...alternates]});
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
