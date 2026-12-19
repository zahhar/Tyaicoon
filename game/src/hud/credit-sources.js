// Compose the register from the same manifest the viewer actually opened.
// Keep each attribution, even when two records reference the same service.
import {t} from '../i18n.js';

export function webLink(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

// Structured manifests record the newest source date, not the build time.
export function factDateLabel(built) {
  if (typeof built === 'string' && built.trim()) return t('City facts compiled {date}', {date: built.trim()});
  const date = built?.sources_date;
  return typeof date === 'string' && date.trim() ? t('Latest city facts source · {date}', {date: date.trim()}) : null;
}

const licences = {
  'CC BY 4.0':'https://creativecommons.org/licenses/by/4.0/',
  'ODbL 1.0':'https://opendatacommons.org/licenses/odbl/1-0/',
  'CC0 1.0':'https://creativecommons.org/publicdomain/zero/1.0/'
};

export function citySources(data, facts = {}) {
  const groups = new Map(), seen = new Set();
  function add(group, source, fallback) {
    const url = webLink(source.url);
    const name = source.name || source.publisher || fallback || source.key || (url && new URL(url).hostname);
    if (!name) return;
    const terms = source.license || source.licence || source.terms;
    const license = webLink(source.license_url) || licences[terms];
    const date = source.retrieved || source.cached_at_utc?.slice(0,10) || source.date ||
      (Array.isArray(source.period) ? source.period.join(' – ') : source.period) || source.year;
    const credit = source.attribution || source.map_credit;
    if (!groups.has(group)) groups.set(group,[]);
    groups.get(group).push({name, url, credit, terms, license, date});
    if (url) seen.add(url);
    if (license) seen.add(license);
  }
  for (const s of data.sources ?? []) {
    const reference = /\breference|assessment|citation|factual data/i.test([s.name,s.license].join(' '));
    add(reference ? t('Building & design references') : t('Map & survey data'),s);
  }
  if (data.base?.ground_imagery?.source) add(t('Map & survey data'),data.base.ground_imagery.source);
  for (const s of Object.values(facts)) if (s.url) add(t('Addresses, stories & timetables'),s);
  const road = data.roadTraffic ?? {};
  for (const s of [road.source,road.segmentSource,road.speedReference,...Object.values(road.references ?? {})]) {
    if (s) add(t('Traffic & transport'),s);
  }
  // Also retain embedded research links, including individual fountain and vehicle references.
  function collect(value, label) {
    if (typeof value === 'string') {
      for (const raw of value.match(/https?:\/\/[^\s"<>]+/g) ?? []) {
        const url = webLink(raw);
        if (!url || seen.has(url)) continue;
        const path = new URL(url);
        add(label, {url, name:path.hostname.replace(/^www\./,'') + ' · ' + (path.pathname.split('/').filter(Boolean).pop() || t('Source'))});
      }
    } else if (value && typeof value === 'object') {
      for (const item of Object.values(value)) collect(item,label);
    }
  }
  for (const [k, label] of Object.entries({
    fountains:t('Fountains'),vehicleFleet:t('Vehicle references'),liveTransit:t('Traffic & transport'),
    roadTraffic:t('Traffic & transport'),terrain:t('Landscape & water'),hydrography:t('Landscape & water'),
    base:t('Landscape & water'),clock:t('Time & light'),metrics:t('Research references'),sources:t('Additional links')
  })) collect(data[k],label);
  return groups;
}
