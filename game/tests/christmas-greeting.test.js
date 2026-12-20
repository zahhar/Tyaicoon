import assert from 'node:assert/strict';
import test from 'node:test';
import {createGreeting, footerParts, greetingFrom} from '../src/christmas/greeting.js';

class Node_ {
  constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.style = {}; this.className = ''; this.hidden = false; this.attrs = {}; this.textContent = ''; }
  append(...kids) { this.children.push(...kids); }
  setAttribute(k, v) { this.attrs[k] = v; }
  addEventListener(type, fn) { this.listeners[type] = fn; }
  click() { this.listeners.click?.(); }
  find(cls) { for (const c of this.children) { if (c.className?.split(' ').includes(cls)) return c; const d = c.find?.(cls); if (d) return d; } return null; }
  get text() { return this.textContent + this.children.map(c => c.text ?? c.data ?? '').join(''); }
}
const doc = () => ({body: new Node_('body'), createElement: tag => new Node_(tag), createTextNode: data => ({data})});

const config = {greeting: {title: 'Frohes Fest und guten Rutsch!', text: ['Wir danken Ihnen.', 'Ruhige Festtage.'],
  footer: {text: 'Meldungen – jetzt auf {link}.', link: {label: 'brifli.ch', url: 'https://brifli.ch'}}}};

test('no greeting in the profile, no card', () => {
  assert.equal(greetingFrom({}), null);
  const d = doc();
  const g = createGreeting({config: {}, doc: d});
  g.show();
  assert.equal(g.shown, false);
  assert.equal(d.body.children.length, 0);
});

test('the closing line puts the link where {link} stands, https only', () => {
  assert.deepEqual(footerParts(config.greeting.footer), {before: 'Meldungen – jetzt auf ', link: config.greeting.footer.link, after: '.'});
  assert.equal(footerParts({text: 'x', link: {label: 'l', url: 'http://x.example'}}).link, null);
  assert.equal(footerParts({text: 'x', link: {label: 'l', url: 'javascript:alert(1)'}}).link, null);
  assert.equal(footerParts(undefined), null);
});

test('the card shows the words, opens the link in a new tab, and once closed stays closed', () => {
  const d = doc();
  const g = createGreeting({config, doc: d});
  assert.equal(g.shown, false, 'it waits for the winter theme');
  g.show();
  assert.equal(g.shown, true);
  assert.equal(g.panel.find('greeting-title').textContent, 'Frohes Fest und guten Rutsch!');
  assert.equal(g.panel.children.filter(c => c.className === 'greeting-text').length, 2);
  const link = g.panel.find('greeting-link');
  assert.equal(link.href, 'https://brifli.ch');
  assert.equal(link.target, '_blank');
  assert.match(g.panel.find('greeting-foot').text, /Meldungen – jetzt auf brifli\.ch\./);
  g.hide();
  assert.equal(g.shown, false);
  g.show();
  assert.equal(g.shown, true, 'switching the theme off and on again brings it back');
  g.panel.find('greeting-close').click();
  assert.equal(g.shown, false);
  assert.equal(g.closed, true);
  g.show();
  assert.equal(g.shown, false, 'closed: not again until the page is loaded again');
});
