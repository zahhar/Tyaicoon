// The season's greeting of Christmas mode: a small card in the top-left corner, the size of the station board, with the city's
// own words (`christmas.greeting` of the profile: title, text and a closing line with a link). It comes when the winter theme is on
// and stays away once it is closed, until the page is loaded again (the closing is kept in memory, never in storage).
import {t} from '../i18n.js';

const SNOW = [[8, 14, 5.2], [19, 33, 3.6], [34, 11, 6.4], [47, 48, 4.2], [58, 22, 7], [70, 61, 3.8], [83, 17, 5.6], [91, 44, 4.6], [27, 72, 6], [63, 84, 4.4], [12, 88, 5]];

export const greetingFrom = config => {
  const g = config?.greeting;
  if (!g || typeof g.title !== 'string' || !g.title.trim()) return null;
  return g;
};

// The closing line as pieces: the text before and after the `{link}` mark, and the link (when there is one).
export function footerParts(footer) {
  if (!footer?.text) return null;
  const link = footer.link?.url && /^https:\/\//.test(footer.link.url) ? footer.link : null;
  if (!link) return {before: footer.text, link: null, after: ''};
  const at = footer.text.indexOf('{link}');
  return at < 0 ? {before: footer.text + ' ', link, after: ''} : {before: footer.text.slice(0, at), link, after: footer.text.slice(at + 6)};
}

export function createGreeting({config, doc = document} = {}) {
  const g = greetingFrom(config);
  if (!g) return {show() {}, hide() {}, get shown() { return false; }, get closed() { return false; }, panel: null};
  const el = (tag, className, text) => { const n = doc.createElement(tag); if (className) n.className = className; if (text !== undefined) n.textContent = text; return n; };
  const panel = el('aside', 'greeting');
  panel.hidden = true;
  panel.lang = g.lang ?? 'de';
  panel.setAttribute('aria-label', g.title);
  const flakes = el('div', 'greeting-flakes');
  flakes.setAttribute('aria-hidden', 'true');
  SNOW.forEach(([x, y, size], i) => {
    const f = el('i', 'greeting-flake');
    f.style.cssText = `left:${x}%;top:${y}%;width:${size}px;height:${size}px;animation-delay:${-(i * 1.7) % 9}s;animation-duration:${8 + (i % 4) * 2}s`;
    flakes.append(f);
  });
  const close = el('button', 'greeting-close', '×');
  close.type = 'button';
  close.setAttribute('aria-label', t('Close the greeting'));
  const title = el('h2', 'greeting-title', g.title);
  panel.append(flakes, close, title);
  const paragraphs = Array.isArray(g.text) ? g.text : g.text ? [g.text] : [];
  for (const p of paragraphs) panel.append(el('p', 'greeting-text', p));
  const parts = footerParts(g.footer);
  if (parts) {
    const foot = el('p', 'greeting-foot');
    foot.append(doc.createTextNode(parts.before));
    if (parts.link) {
      const a = el('a', 'greeting-link', parts.link.label ?? parts.link.url);
      a.href = parts.link.url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      foot.append(a);
    }
    if (parts.after) foot.append(doc.createTextNode(parts.after));
    panel.append(foot);
  }
  doc.body.append(panel);

  let closed = false;
  const hide = () => { panel.hidden = true; };
  close.addEventListener('click', () => { closed = true; hide(); });
  return {
    show() { if (!closed) panel.hidden = false; },
    hide,
    get shown() { return !panel.hidden; },
    get closed() { return closed; },
    panel,
  };
}
