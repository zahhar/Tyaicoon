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

test('a building the profile links to Wikipedia carries that link, and only a Wikipedia address is followed', () => {
  const get = wikipedia => buildDetails({type: 'building', title: 'Town hall', record: {properties: {wikipedia}}});
  const model = get({title: 'Rathaus (Schaffhausen)', url: 'https://de.wikipedia.org/wiki/Rathaus_(Schaffhausen)'});
  assert.deepEqual(model.links.map(l => [l.label, l.url]), [['Wikipedia · Rathaus (Schaffhausen)', 'https://de.wikipedia.org/wiki/Rathaus_(Schaffhausen)']]);
  assert.equal(get({title: 'x', url: 'https://example.org/wiki/x'}).links.length, 0);
  assert.equal(get({title: 'x', url: 'javascript:void(0)'}).links.length, 0);
});
