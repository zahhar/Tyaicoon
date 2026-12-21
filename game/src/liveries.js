const CODE = /^[A-Z0-9]{3}$/;
const COLOR = /^#[0-9a-f]{6}$/i;
const color = value => typeof value === 'string' && COLOR.test(value);
const SHAPES = new Set(['solid', 'sweep', 'band', 'split']);
const MARKS = new Set(['harp','wing','crane','goose','ribbons','profile','letters']);
const STATUSES = new Set(['Observed', 'Derived', 'Estimated', 'Synthetic']);
const colorFields = ['base', 'belly', 'tail', 'accent', 'engine', 'winglet'];
const bounded = (n, min, max) => Number.isFinite(n) && n >= min && n <= max;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function validatePaint(paint, partial = false) {
  if (!object(paint)) throw new Error('expected a paint object');
  const allowed = new Set([...colorFields, 'tailShape', 'cheatline', 'title', 'aft', 'nose', 'tailMark',
    ...(partial ? [] : ['code', 'name', 'status', 'date', 'reference', 'overrides'])]);
  for (const key of Object.keys(paint)) {
    if (!allowed.has(key)) throw new Error('unknown field: ' + key);
  }
  for (const key of colorFields) {
    if ((!partial || key in paint) && !color(paint[key] ?? '')) throw new Error('invalid ' + key);
  }
  if ((!partial || 'tailShape' in paint) && !SHAPES.has(paint.tailShape)) throw new Error('invalid tailShape');
  if (paint.tailMark != null) {
    const m=paint.tailMark;
    if (!object(m) || !MARKS.has(m.kind) || !color(m.ink) ||
        (m.kind==='letters' && (typeof m.text!=='string' || !/^[a-zA-Z]{1,8}$/.test(m.text))) ||
        Object.keys(m).some(k=>!['kind','ink','text'].includes(k)))
      throw new Error('invalid tailMark');
  }
  if (paint.cheatline != null) {
    const c = paint.cheatline;
    if (!object(c) || !color(c.color) || !bounded(c.y, 0, 1) || !bounded(c.width, 0.001, 1))
      throw new Error('invalid cheatline');
  }
  if (paint.title != null) {
    const t = paint.title;
    if (!object(t) || typeof t.text !== 'string' || !t.text.length || t.text.length > 40 ||
        !color(t.color) || ![400, 500, 600, 700, 800].includes(t.weight) ||
        !bounded(t.x, 0, 1) || !bounded(t.y, 0, 1) || !bounded(t.size, 0.01, 1))
      throw new Error('invalid title');
  }
  if (paint.aft != null) {
    const a = paint.aft;
    if (!object(a) || !color(a.color) || !bounded(a.from, 0, 1) || !bounded(a.slant, -1, 1) ||
        (a.band != null && !bounded(a.band, 0, 1)))
      throw new Error('invalid aft');
  }
  if (paint.nose != null) {
    const n = paint.nose;
    if (!object(n) || !color(n.color) || !bounded(n.to, 0, 1) || !bounded(n.slant, -1, 1))
      throw new Error('invalid nose');
  }
  if (!partial) {
    if (typeof paint.code !== 'string' || !(CODE.test(paint.code) || paint.code === 'DEFAULT') ||
        typeof paint.name !== 'string' || !paint.name.trim() ||
        !STATUSES.has(paint.status) || typeof paint.date !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(paint.date) ||
        !Number.isFinite(Date.parse(paint.date)) ||
        new Date(paint.date).toISOString().slice(0, 10) !== paint.date)
      throw new Error('invalid identity or evidence date');
    if (paint.status === 'Observed' && (typeof paint.reference !== 'string' || !/^https:\/\//.test(paint.reference)))
      throw new Error('Observed requires a public HTTPS reference');
    if ('overrides' in paint) {
      if (!object(paint.overrides)) throw new Error('invalid overrides');
      for (const [type, override] of Object.entries(paint.overrides)) {
        if (!/^[A-Z0-9]{2,5}$/.test(type)) throw new Error('invalid aircraft type: ' + type);
        validatePaint(override, true);
      }
    }
  }
}

// Accept raw strings from Vite or a Node filesystem reader. A bad file never
// prevents the other airlines from loading.
export function parseLiveries(files, warn = console.warn) {
  const result = Object.create(null);
  for (const [path, raw] of Object.entries(files)) {
    try {
      const match = /(?:^|\/)(DEFAULT|[A-Z0-9]{3})\.json$/.exec(path);
      if (!match) throw new Error('invalid filename');
      const paint = JSON.parse(raw);
      validatePaint(paint);
      if (paint.code !== match[1]) throw new Error('code does not match filename');
      if (result[paint.code]) throw new Error('duplicate code');
      result[paint.code] = paint;
    } catch (error) {
      warn('Skipping livery ' + path + ': ' + error.message);
    }
  }
  return result;
}

const NEUTRAL = Object.freeze({
  code: 'DEFAULT', name: 'Neutral', status: 'Synthetic', date: '2026-12-20',
  base: '#e8e9e7', belly: '#b8bec2', tail: '#667786', tailShape: 'solid',
  accent: '#7b8d99', engine: '#cbd0d1', winglet: '#667786'
});

export function resolveLivery(liveries, code, type) {
  const key = typeof code === 'string' ? code.trim().toUpperCase() : '';
  const paint = (Object.hasOwn(liveries ?? {}, key) && liveries[key]) ||
    (Object.hasOwn(liveries ?? {}, 'DEFAULT') && liveries.DEFAULT) || NEUTRAL;
  const override = typeof type === 'string' && Object.hasOwn(paint.overrides ?? {}, type.toUpperCase())
    ? paint.overrides[type.toUpperCase()] : {};
  return { ...paint, ...override };
}
