// The interface's language (docs/BUILD.md, "Interface language"). Every text the player reads goes through t(): the English
// source text is the key, the catalog of the active language gives the translation, and a text without an entry stays
// English and is noted in globalThis.__i18nMissing so an audit can list the gaps (?i18n=warn also logs them).
//
// The language of a city comes from its profile (`ui_language`), travels in the scene manifest (`ui.language`) and is
// fixed at build time as __UI_LANGUAGE__, so the page is German from its first paint. ?lang=en or ?lang=de overrides it
// for a check. Texts take {name} placeholders. A catalog entry may be a function of the parameters for plurals and
// other word forms.
import de from './i18n/de.js';

const CATALOGS = {de};
const LOCALES = {en: 'en-GB', de: 'de-CH'};

function initial() {
  const query = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const asked = query.get('lang');
  if (asked && (asked === 'en' || CATALOGS[asked])) return asked;
  return typeof __UI_LANGUAGE__ === 'string' && (__UI_LANGUAGE__ === 'en' || CATALOGS[__UI_LANGUAGE__]) ? __UI_LANGUAGE__ : 'en';
}

let active = initial();
let translated = null;   // the German texts themselves: a label some module already translated passes t() again unchanged
const warn = typeof location !== 'undefined' && new URLSearchParams(location.search).get('i18n') === 'warn';
const missing = globalThis.__i18nMissing ??= new Set();

export const language = () => active;
export const locale = () => LOCALES[active] ?? LOCALES.en;
// For checks and tools: switch the language of this page.
export function useLanguage(code) { active = code === 'en' || CATALOGS[code] ? code : 'en'; }

export function t(source, params) {
  let text = source;
  if (active !== 'en') {
    const hit = CATALOGS[active]?.[source];
    if (hit === undefined) {
      translated ??= new Set(Object.values(CATALOGS[active]).filter(v => typeof v === 'string'));
      if (!translated.has(source) && !missing.has(source)) { missing.add(source); if (warn) console.warn('[i18n] no ' + active + ' text for:', source); }
    } else text = typeof hit === 'function' ? hit(params ?? {}) : hit;
  }
  return params && typeof text === 'string' ? text.replace(/\{(\w+)\}/g, (whole, key) => (key in params ? String(params[key]) : whole)) : text;
}

// Numbers and dates follow the language's habits: 12'345.6 in Switzerland, 12,345.6 in English.
export const formatNumber = (n, options) => new Intl.NumberFormat(locale(), options).format(n);
// Plural helper for the common case: tn(count, 'one text with {n}', 'other text with {n}').
export const tn = (n, one, other) => t(Number(n) === 1 ? one : other, {n: formatNumber(n)});
