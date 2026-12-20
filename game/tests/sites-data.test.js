import assert from 'node:assert/strict';
import test from 'node:test';
import {parseSites, siteSpan, workingNow} from '../src/sites/sites-data.js';

const bbox = [8.63, 47.6912, 8.643, 47.7002];
const ring = [[8.634, 47.697], [8.635, 47.697], [8.635, 47.698], [8.634, 47.698], [8.634, 47.697]];
const feature = (label, meta = {}, coordinates = [ring]) => ({type: 'Feature', geometry: {type: 'Polygon', coordinates}, properties: {label, meta}});
const fallback = 'https://baustellen.example/';

test('a site keeps its label, its dates and its own page, else the overview page', () => {
  const sites = parseSites({features: [
    feature('Repfergasse', {'Baubeginn Ca.': '2026/Q3', 'Bauende Ca.': '2027/Q4', Web: null}),
    feature('Kammgarn', {'Baubeginn Ca.': '2024', 'Bauende Ca.': '-', Web: 'https://bauprojekte.example/kammgarn/'}),
  ]}, {kind: 'tiefbau', bbox, defaultLink: fallback});
  assert.deepEqual(sites.map(s => [s.label, s.web, s.begin, s.end]), [
    ['Repfergasse', fallback, '2026/Q3', '2027/Q4'], ['Kammgarn', 'https://bauprojekte.example/kammgarn/', '2024', null]]);
  assert.equal(sites[0].ring.length, 4, 'the closing point is dropped');
});

test('only a web address with https is followed, and a polygon outside the plot is left out', () => {
  const sites = parseSites({features: [
    feature('A', {Web: 'javascript:alert(1)'}), feature('B', {Web: 'http://plain.example'}),
    feature('Far', {}, [[[9.0, 47.0], [9.1, 47.0], [9.1, 47.1], [9.0, 47.0]]]), feature('', {}), {type: 'Feature', geometry: null, properties: {label: 'Nowhere'}},
  ]}, {kind: 'hochbau', bbox, defaultLink: fallback});
  assert.deepEqual(sites.map(s => [s.label, s.web]), [['A', fallback], ['B', fallback]]);
});

test('a polygon that runs past the plot is cut at its edge', () => {
  const wide = [[8.64, 47.697], [8.65, 47.697], [8.65, 47.698], [8.64, 47.698], [8.64, 47.697]];
  const [site] = parseSites({features: [feature('Rand', {}, [wide])]}, {kind: 'tiefbau', bbox});
  assert.ok(site.ring.every(([lon]) => lon <= 8.643 + 1e-12));
  assert.equal(site.web, null);
});

test('the line under the title is the start and the end, whichever is known', () => {
  assert.equal(siteSpan({begin: '2026/Q3', end: '2027/Q4'}), '2026/Q3 – 2027/Q4');
  assert.equal(siteSpan({begin: '2024', end: null}), 'ab 2024');
  assert.equal(siteSpan({begin: null, end: '2027'}), 'bis 2027');
  assert.equal(siteSpan({begin: null, end: null}), null);
});

test('people work on site on weekdays from 8:00 to 17:00', () => {
  assert.equal(workingNow(1, 8), true);
  assert.equal(workingNow(5, 16.99), true);
  assert.equal(workingNow(1, 7.99), false);
  assert.equal(workingNow(3, 17), false);
  assert.equal(workingNow(0, 12), false);
  assert.equal(workingNow(6, 12), false);
});
