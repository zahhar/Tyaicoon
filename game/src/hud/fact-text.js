// Words and footnotes for facts (game/README.md, section 4; docs/MUNICIPAL.md, section 3). Pure functions over a fact
// `{value, status, source, date, method?, scope?, rank?, record?, reviewed?}` and the bundle's `sources.json`, so they run in node tests.
//
import {t, formatNumber} from '../i18n.js';

// A source line says who, when and how: a recorded value has no extra word ("Address Register, Centre of Registers, 1 Dec 2026"),
// a derived one starts with "counted from" or "counted on this map", an estimated one with "estimated from", a curated one carries
// "reviewed" and the date. Identical source lines share one numeral; beyond four, lines of one publisher and date share one footnote.

// The words are looked up when a date is written, so a language change (a check) is followed; the English month names are the keys.
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export const dateText = iso => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ''));
  return m ? t('{day} {month} {year}', {day: Number(m[3]), month: t(MONTHS[Number(m[2]) - 1]), year: m[1]}) : '';
};
export const number = n => formatNumber(Number(n), {maximumFractionDigits: 0});
// "2nd" in English, "2." in German: one catalog entry per English ending.
export function ordinal(n) {
  const v = n % 100, last = n % 10;
  return t(v >= 11 && v <= 13 ? '{n}th' : last === 1 ? '{n}st' : last === 2 ? '{n}nd' : last === 3 ? '{n}rd' : '{n}th', {n: number(n)});
}
// The nouns are English source texts ('floor', 'floors', 'bus route'), translated here: callers pass the singular and the plural.
export const plural = (n, one, many = `${one}s`) => `${number(n)} ${t(n === 1 ? one : many)}`;
export const km = m => `${m >= 10000 ? formatNumber(Math.round(m / 1000)) : (m / 1000).toFixed(1)} km`;
export const metres = m => m >= 1000 ? km(m) : `${number(Math.round(m / 10) * 10 || m)} m`;
// A round, spoken distance: "about 150 m".
export const about = m => t('about {distance}', {distance: m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${number(Math.max(10, Math.round(m / 10) * 10))} m`});

export const value = fact => fact?.value;
const list = x => Array.isArray(x) ? x : x === undefined || x === null ? [] : [x];

// A short name of a source for the line at the bottom ("Transit timetable (GTFS)" is "the Transit timetable").
function sourceName(id, sources) {
  const entry = sources?.[id];
  const name = entry?.name ?? id;
  return name.replace(/\s*\(.*?\)\s*$/, '').trim();
}
const THE = new Set(['gtfs']);
// "estimated from the Transit timetable for 4 Dec 2026": the phrase around the source, with and without the article ("the" is English
// only; the German phrase is the same for both). Whole phrases, so another language orders them as it needs.
const FROM = {estimated: 'estimated from {source}', counted: 'counted from {source}', derived: 'derived from {source}'};
const FROM_THE = {estimated: 'estimated from the {source}', counted: 'counted from the {source}', derived: 'derived from the {source}'};

// The text of the source line for a fact; `null` when the fact has no source (no source, no line).
export function sourceLine(fact, sources) {
  if (!fact || fact.source === undefined || fact.source === null) return null;
  // The district polygons only place a thing; the value is the other sources' (first the one that dates it).
  const all = list(fact.source).filter(id => id !== 'scene');
  const ids = all.filter(id => id !== 'districts').length ? all.filter(id => id !== 'districts') : all;
  const when = dateText(fact.reviewed ?? fact.date);
  const names = ids.slice(0, 2).map(id => id === 'wikidata' && fact.record ? `Wikidata ${fact.record}` : sourceName(id, sources));
  const who = names.join(' and ');
  const the = ids.length === 1 && THE.has(ids[0]);
  const status = String(fact.status ?? 'Observed');
  if (fact.reviewed) return t('{who}, reviewed {when}', {who: who || t('Curated record'), when});
  if (fact.scope === 'map' || (!ids.length)) return t('counted on this map');
  // The source with its date: "Transit timetable for 4 Dec 2026" (one timetable, named by its day) or "Address Register, 4 Dec 2026".
  const dated = the ? (when ? t('{who} for {when}', {who, when}) : who) : (when ? t('{who}, {when}', {who, when}) : who);
  if (status === 'Estimated') return t((the ? FROM_THE : FROM).estimated, {source: dated});
  if (status === 'Derived') {
    // "counted" for counts, "derived" for everything else worked out (a distance, a place in a polygon, a length).
    const how = /\bcount|number of|trips|departures|points|platforms|vehicles|registered|addresses|buildings/i.test(String(fact.method ?? 'count')) ? 'counted' : 'derived';
    return t((the ? FROM_THE : FROM)[how], {source: dated});
  }
  return the ? t('{who} for {when}', {who, when}) : dated;
}

// Who published a fact and when, without how it was used: lines of one publisher and date may share one footnote.
export function sourceKey(fact) {
  if (!fact || fact.source === undefined || fact.source === null) return null;
  const all = list(fact.source).filter(id => id !== 'scene');
  const ids = all.filter(id => id !== 'districts').length ? all.filter(id => id !== 'districts') : all;
  if (fact.scope === 'map' || !ids.length) return 'map';
  return `${ids.slice(0, 2).map(id => (id === 'wikidata' && fact.record ? `wikidata:${fact.record}` : id)).join('+')}@${fact.reviewed ?? fact.date ?? ''}`;
}

// One footnote for several source lines of the same publisher and date: "the Transit timetable for 4 Dec 2026 (recorded; counted)".
// The phrase before the source is read back from the catalog's own text, so the merge works in every language.
const MARK = '\u0001';
const HOWS = ['counted', 'derived', 'estimated'];
function splitHow(text) {
  for (const how of HOWS) {
    for (const phrase of [FROM_THE[how], FROM[how]]) {
      const prefix = t(phrase, {source: MARK}).split(MARK)[0];
      if (prefix && text.startsWith(prefix)) return {how, rest: text.slice(prefix.length)};
    }
  }
  return {how: 'recorded', rest: text};
}
// The words of the three ways, as they close a merged footnote: "(recorded; counted)".
const HOW_WORDS = {recorded: () => t('recorded'), counted: () => t('counted'), derived: () => t('derived'), estimated: () => t('estimated')};
export function mergedSourceText(texts) {
  const unique = [...new Set(texts)];
  if (unique.length === 1) return unique[0];
  const parts = unique.map(text => { const {how, rest} = splitHow(text); return {how, rest: rest.replace(/^the /, '')}; });
  if (parts.every(p => p.rest === parts[0].rest)) {
    const hows = [...new Set(parts.map(p => p.how))];
    return `${parts[0].rest} (${hows.map(how => HOW_WORDS[how]()).join('; ')})`;
  }
  return unique.join('; ');
}

// Numbers the footnotes of a view. `cites`: in order of appearance, `{text, key}` or null (no source, no mark). Identical texts share a
// numeral; when there are more than `cap` source lines, those of one publisher and date merge into one. Numerals are consecutive in order of
// first appearance. No line is ever dropped to stay under the cap: past it the source list is simply longer (the column scrolls).
export function numberSources(cites, cap = 4) {
  const groups = [], byText = new Map();
  for (const c of cites) if (c?.text && !byText.has(c.text)) { const g = {texts: [c.text], keys: [c.key ?? c.text]}; byText.set(c.text, g); groups.push(g); }
  let merged = groups;
  if (groups.length > cap) {
    const byKey = new Map();
    merged = [];
    for (const g of groups) {
      const key = g.keys[0];
      if (key && byKey.has(key)) { const m = byKey.get(key); m.texts.push(...g.texts); for (const t of g.texts) byText.set(t, m); }
      else { byKey.set(key, g); merged.push(g); }
    }
  }
  merged.forEach((g, i) => { g.n = i + 1; g.uses = 0; });
  const marks = cites.map(c => { const g = c?.text ? byText.get(c.text) : null; if (g) g.uses++; return g ? g.n : 0; });
  return {marks, sources: merged.map(g => ({n: g.n, text: mergedSourceText(g.texts), uses: g.uses}))};
}

// A footnote numeral right after a digit reads as an exponent ("pr. 7⁵"): it gets a narrow space before it, a no-break one (U+202F), so the
// mark never wraps away from its number.
export const THIN_SPACE = '\u202F';
// A house number stays with its street: the space between an abbreviated street name ("Market Road", "Garden Avenue") or any word that
// ends in a full stop and the number after it becomes a no-break space, so a line never breaks as "Market Road" / "7". One character for
// one, so offsets (search highlights) are kept.
export const keepAddress = text => String(text ?? '').replace(/(\p{L}\.) (?=\d)/gu, '$1\u00A0');
export const markGap = before => (/\d$/.test(String(before ?? '')) ? THIN_SPACE : '');

// How a fact's status reads in words (the sign is never the only cue).
export const STATUS_WORDS = {
  get Observed() { return t('Recorded'); }, get Derived() { return t('Derived'); },
  get Estimated() { return t('Estimated'); }, get Synthetic() { return t('Synthetic'); },
};
export const statusOf = fact => ({Observed: 'observed', Derived: 'derived', Estimated: 'estimated'}[fact?.status] ?? 'observed');

// Numbers the footnotes: lines that cite the same source share a numeral, in order of first appearance.
export function footnotes() {
  const byText = new Map();
  return {
    mark(text) {
      if (!text) return 0;
      if (!byText.has(text)) byText.set(text, {n: byText.size + 1, text, uses: 0});
      const entry = byText.get(text);
      entry.uses++;
      return entry.n;
    },
    drop(text) { const e = byText.get(text); if (e) e.uses--; },
    all: () => [...byText.values()],
  };
}

// "like 125 of the 321 multi-apartment buildings in Lazdynai": a count with its yardstick.
export function floorsText(f) {
  const v = f?.value;
  if (!v || !(v.floors >= 1)) return null;
  const n = v.floors, base = plural(n, 'floor');
  if (v.like && v.of && v.of > 1) return `${base}, ${t('like {like} of the {of} {purpose} buildings in {district}', {like: number(v.like), of: number(v.of), purpose: v.purpose ? String(v.purpose).toLowerCase() : t('building'), district: v.district ?? t('the district')})}`;
  return base;
}

// A rank is worth saying only when the thing is sharply placed: in the top or bottom tenth of its set. Otherwise nothing.
export const sharpRank = rank => Boolean(rank?.position && rank?.of > 1 && (rank.position <= Math.max(1, Math.floor(rank.of / 10)) || rank.position > rank.of - Math.floor(rank.of / 10)));
// "2nd of 2,869 streets with addresses", or '' when the rank is not sharp.
// `order` 'longest' says the rank of a length ("2nd longest of 2,869 named streets"); the plain form says "2nd of ...".
export function rankText(rank, noun, order = null) {
  if (!sharpRank(rank)) return '';
  const what = noun ?? rank.set ?? '', args = {n: number(rank.of), noun: what && t(what), rank: ordinal(rank.position), position: number(rank.position)};
  if (order === 'longest') return t(rank.position === 1 ? 'the longest of {n} {noun}' : '{rank} longest of {n} {noun}', args).trim();
  return t(rank.position === 1 ? 'the most of {n} {noun}' : '{rank} of {n} {noun}', args).trim();
}

// Whether a set of vehicles-on-the-road counts (series of 5-minute steps from 00:00) has a value at `seconds` of the service day.
export function seriesAt(series, seconds) {
  const counts = series?.counts, step = (series?.step_min ?? 5) * 60;
  if (!Array.isArray(counts) || !counts.length) return null;
  const i = Math.min(counts.length - 1, Math.max(0, Math.floor(seconds / step)));
  return counts[i];
}
// The largest sum of several series at each step (the city by mode), and the step of its peak.
export const sumSeries = all => {
  const n = Math.max(0, ...all.map(s => s?.counts?.length ?? 0));
  return {step_min: all[0]?.step_min ?? 5, counts: Array.from({length: n}, (_, i) => all.reduce((a, s) => a + (s?.counts?.[i] ?? 0), 0))};
};
