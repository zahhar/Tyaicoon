import assert from 'node:assert/strict';
import test from 'node:test';
import {buildChannels, channelByKey, following, slug, startChannel} from '../src/radio/channels.js';

const christmas = {stations: [{name: 'Xmas A', url: 'https://a.example/x'}, {name: 'Xmas B', url: 'https://b.example/x'}, {name: 'File', url: '/music/song.mp3'}]};
const radio = {stations: [{name: 'Radio Munot', url: 'https://munot.example/live', alternates: ['https://alt.example/live', 'file:///x']},
  {name: 'Radio RaSA', url: 'https://rasa.example/live'}, {name: 'Broken', url: 'ftp://nope'}]};

test('the Christmas radio and each local station are channels; only web streams count', () => {
  const channels = buildChannels({christmas, radio});
  assert.deepEqual(channels.map(c => c.id), ['christmas', 'local-0', 'local-1']);
  assert.equal(channels[0].stations.length, 2, 'a file path is not a station');
  assert.deepEqual(channels[1].stations.map(s => s.url), ['https://munot.example/live', 'https://alt.example/live'], 'alternates of one station fail over');
  assert.ok(channels[0].christmas && !channels[1].christmas);
});

test('a city without a Christmas list or without local stations still has channels', () => {
  assert.deepEqual(buildChannels({radio}).map(c => c.id), ['local-0', 'local-1']);
  assert.deepEqual(buildChannels({christmas}).map(c => c.id), ['christmas']);
  assert.deepEqual(buildChannels({}), []);
});

test('one button steps through the channels and comes round', () => {
  const channels = buildChannels({christmas, radio});
  assert.equal(following(channels, 'christmas').id, 'local-0');
  assert.equal(following(channels, 'local-1').id, 'christmas');
  assert.equal(following(channels, 'unknown').id, 'local-0');
  assert.equal(following([], 'x'), null);
});

test('the radio starts on the Christmas radio in Christmas mode, else on the remembered or first local station', () => {
  const channels = buildChannels({christmas, radio});
  assert.equal(startChannel(channels, {christmasOn: true}).id, 'christmas');
  assert.equal(startChannel(channels, {}).id, 'local-0');
  assert.equal(startChannel(channels, {remembered: 'local-1'}).id, 'local-1');
  assert.equal(startChannel(channels, {remembered: 'christmas'}).id, 'christmas', 'the Christmas radio can be chosen in the normal mode');
  assert.equal(startChannel(buildChannels({christmas}), {}).id, 'christmas');
  assert.equal(startChannel([], {}), null);
});

test('the address names a channel by station name, slug, alias, id or as the winter radio', () => {
  const channels = buildChannels({christmas, radio: {stations: [...radio.stations, {name: 'Radio Schaffhuuse', url: 'https://sh.example/live', aliases: ['Schafuuse', 'radio-sh']}]}});
  assert.equal(slug('Radio Schaffhuuse'), 'schaffhuuse');
  assert.equal(slug('Radio RaSA'), 'rasa');
  for (const key of ['schaffhuuse', 'Radio-Schaffhuuse', 'schafuuse', 'RADIO-SH', 'local-2']) assert.equal(channelByKey(channels, key)?.name, 'Radio Schaffhuuse', key);
  assert.equal(channelByKey(channels, 'munot').id, 'local-0');
  for (const key of ['winter', 'christmas', 'Weihnachten']) assert.equal(channelByKey(channels, key).id, 'christmas');
  assert.equal(channelByKey(channels, 'nope'), null);
  assert.equal(channelByKey(channels, ''), null);
  assert.equal(channelByKey(buildChannels({radio}), 'winter'), null, 'no Christmas list, no winter radio');
});
