// Construction sites from the municipal feeds (GeoJSON polygons; harness/construction.py names them in the city profile). Plain data in and
// out: what the feed says about a site, cut to the plot, and the words the card prints. The polygon is never drawn as it is; it only says
// where the site decoration stands.
import {clipToBox, openRing} from './plan.js';

const text = value => typeof value === 'string' && value.trim() && value.trim() !== '-' ? value.trim() : null;
const web = url => typeof url === 'string' && /^https:\/\//.test(url.trim()) ? url.trim() : null;

// A FeatureCollection of polygons -> sites {id, kind, label, web, begin, end, ring: [[lon, lat]...]} with the part inside `bbox`.
export function parseSites(collection, {kind, bbox, defaultLink}) {
  const out = [];
  for (const [index, feature] of (collection?.features ?? []).entries()) {
    const geometry = feature?.geometry;
    const polygons = geometry?.type === 'Polygon' ? [geometry.coordinates] : geometry?.type === 'MultiPolygon' ? geometry.coordinates : [];
    const properties = feature?.properties ?? {}, meta = properties.meta ?? {};
    const label = text(properties.label);
    if (!label) continue;
    polygons.forEach((polygon, part) => {
      const ring = clipToBox(openRing((polygon[0] ?? []).filter(p => Number.isFinite(p?.[0]) && Number.isFinite(p?.[1]))), bbox);
      if (ring.length < 3) return;
      out.push({id: `${kind}-${index}-${part}`, kind, label, ring, web: web(meta.Web) ?? defaultLink ?? null,
        begin: text(meta['Baubeginn Ca.']), end: text(meta['Bauende Ca.'])});
    });
  }
  return out;
}

// "2026/Q3 – 2027/Q4"; a site with no end date reads "ab 2024", one with neither has no line.
export function siteSpan({begin, end}) {
  if (begin && end) return `${begin} – ${end}`;
  if (begin) return `ab ${begin}`;
  return end ? `bis ${end}` : null;
}

// People work on site from Monday to Friday between 8:00 and 17:00 (`day`: 0 Sunday … 6 Saturday, `hour`: local hours as a fraction).
export const workingNow = (day, hour) => day >= 1 && day <= 5 && hour >= 8 && hour < 17;
