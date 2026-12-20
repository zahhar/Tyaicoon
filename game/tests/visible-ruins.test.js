// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {dormantFacadeTint} from '../src/visible-ruins.js';
import {buildDetails} from '../src/hud/details-kinds.js';

test('ordinary buildings keep their finish unless a dormant treatment was reviewed', () => {
  assert.equal(dormantFacadeTint({}),0xffffff);
  assert.notEqual(dormantFacadeTint({vacant_treatment:'dormant'}),0xffffff);
});

test('mural authorship is visible and a secure reference can be followed', () => {
  const mural={artist:'Alder Studio',year:2026,sources:['map','https://example.org/street-art']};
  const get=()=>buildDetails({type:'building',title:'Quay',record:{properties:{wall_art_record:mural}}});
  assert.match(get().stories[0].text,/Alder Studio \(2026\)/);
  assert.equal(get().links[0].url,mural.sources[1]);
  mural.sources[1]='javascript:void(0)';
  assert.equal(get().links.length,0);
});

test('the name of a building the profile links to Wikipedia is the link; only a Wikipedia address is followed there', () => {
  const get = props => buildDetails({type: 'building', title: 'Town hall', record: {properties: props}});
  const page = 'https://de.wikipedia.org/wiki/Rathaus_(Schaffhausen)';
  const model = get({wikipedia: {title: 'Rathaus (Schaffhausen)', url: page}});
  assert.equal(model.titleLink, page);
  assert.equal(model.links.length, 0, 'no second line under the name');
  assert.equal(get({wikipedia: {title: 'x', url: 'https://example.org/wiki/x'}}).titleLink, null);
  assert.equal(get({wikipedia: {title: 'x', url: 'javascript:void(0)'}}).titleLink, null);
  assert.equal(get({}).titleLink, null);
});

test('a point of the profile (a vessel) can link its name to any https page', () => {
  const get = link => buildDetails({type: 'memorial', title: 'Schiff Hotel', record: {properties: {kind: 'memorial', link}}});
  assert.equal(get({url: 'https://www.urh.ch/schiff-hotel', title: 'Schiff Hotel'}).titleLink, 'https://www.urh.ch/schiff-hotel');
  assert.equal(get({url: 'http://www.urh.ch/'}).titleLink, null);
});
