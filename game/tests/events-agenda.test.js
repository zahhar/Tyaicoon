import assert from 'node:assert/strict';
import test from 'node:test';
import {activeAt, agendaUrl, buildingAt, localSeconds, parseAgenda, timeSpan, todayIn} from '../src/events/agenda.js';

const bbox = [8.63, 47.6912, 8.643, 47.7002], timeZone = 'Europe/Zurich';
const event = (over = {}) => ({id: 'a', title: 'Glühweinstand', start_time: '2026-12-20T11:00:00Z', end_time: '2026-12-20T21:00:00Z', lat: 47.6969, lng: 8.6335,
  address: 'Fronwagplatz, 8200', organizer: 'Tourismus', details_url: 'https://example.ch/', ...over});

test('UTC times become seconds of the local day, with the earlier and later days clamped', () => {
  assert.equal(localSeconds('2026-12-20T11:00:00Z', timeZone, '2026-12-20'), 12 * 3600, 'Zurich is UTC+1 in December');
  assert.equal(localSeconds('2026-12-19T23:00:00Z', timeZone, '2026-12-20'), 0);
  assert.equal(localSeconds('2026-12-20T22:59:59Z', timeZone, '2026-12-20'), 86399);
  assert.equal(localSeconds('2026-12-20T23:30:00Z', timeZone, '2026-12-20'), 86400, 'the next local day');
  assert.equal(localSeconds('2026-07-20T11:00:00Z', timeZone, '2026-07-20'), 13 * 3600, 'summer time is UTC+2');
  assert.equal(localSeconds('nonsense', timeZone, '2026-12-20'), null);
});

test('only events with coordinates inside the plot and a title are kept, grouped by place', () => {
  const places = parseAgenda({date: '2026-12-20', events: [
    event(), event({id: 'b', title: 'Zweiter', start_time: '2026-12-20T09:00:00Z'}),
    event({id: 'c', lat: null, lng: null}), event({id: 'd', lat: 47.68, lng: 8.61}), event({id: 'e', title: ' '}),
    event({id: 'a'}), event({id: 'f', lat: 47.695, start_time: 'bad'}), event({id: 'g', lat: 47.69, lng: undefined}),
  ]}, {bbox, timeZone});
  assert.equal(places.length, 1);
  assert.deepEqual(places[0].events.map(e => e.id), ['b', 'a'], 'sorted by start; the repeated id once');
  assert.equal(places[0].address, 'Fronwagplatz, 8200');
  assert.deepEqual(parseAgenda({events: []}, {bbox, timeZone}), [], 'no date, no marks');
  assert.deepEqual(parseAgenda(null, {bbox, timeZone}), []);
});

test('an event is on between its start and its end on the timeline', () => {
  const [place] = parseAgenda({date: '2026-12-20', events: [event(), event({id: 'x', title: 'Brunch', start_time: '2026-12-20T09:00:00Z', end_time: '2026-12-20T13:00:00Z'})]}, {bbox, timeZone});
  const at = h => activeAt(place, h * 3600).map(e => e.title);
  assert.deepEqual(at(9), []);
  assert.deepEqual(at(10), ['Brunch']);
  assert.deepEqual(at(13), ['Brunch', 'Glühweinstand']);
  assert.deepEqual(at(20), ['Glühweinstand']);
  assert.deepEqual(at(22.5), []);
});

test('the time span reads in local time, and a whole-day event has none', () => {
  const [place] = parseAgenda({date: '2026-12-20', events: [event(), event({id: 'w', title: 'Ganztag', start_time: '2026-12-19T23:00:00Z', end_time: '2026-12-20T22:59:59Z'})]}, {bbox, timeZone});
  const byTitle = title => place.events.find(e => e.title === title);
  assert.equal(timeSpan(byTitle('Glühweinstand')), '12:00–22:00');
  assert.equal(timeSpan(byTitle('Ganztag')), null);
});

test('only web addresses are followed from an event', () => {
  const [place] = parseAgenda({date: '2026-12-20', events: [event({details_url: 'javascript:alert(1)'}), event({id: 'n', details_url: null})]}, {bbox, timeZone});
  assert.deepEqual(place.events.map(e => e.url), [null, null]);
});

test('a point is matched to the building around it, else to the nearest outline close by', () => {
  const square = (x, y, s) => [[x, y], [x + s, y], [x + s, y + s], [x, y + s], [x, y]];
  const courtyard = {type: 'Polygon', coordinates: [square(8.634, 47.696, 0.0004), square(8.6341, 47.6961, 0.0001)]};
  const features = [{id: 'near', geometry: {type: 'Polygon', coordinates: [square(8.6335, 47.6969, 0.0002)]}}, {id: 'ring', geometry: courtyard}];
  assert.equal(buildingAt(features, 8.6336, 47.6970).feature.id, 'near');
  assert.equal(buildingAt(features, 8.6336, 47.6970).inside, true);
  const yard = buildingAt(features, 8.63415, 47.69615);
  assert.equal(yard.feature.id, 'ring');
  assert.equal(yard.inside, false, 'a courtyard is not inside the walls, but it belongs to the building');
  assert.equal(buildingAt([...features].reverse(), 8.63415, 47.69615).feature.id, 'ring', 'whatever the order of the buildings');
  const out = buildingAt(features, 8.63352, 47.69685);
  assert.equal(out.feature.id, 'near');
  assert.equal(out.inside, false);
  assert.equal(buildingAt(features, 8.64, 47.7), null);
});

test('the browser asks for today only, from the agenda itself or from the path that passes the request on', () => {
  const config = {url: 'https://agenda.example/api/agenda/', query: {lang: 'de', region: 'town'}, timezone: 'Europe/Zurich'};
  assert.equal(todayIn('Europe/Zurich', new Date('2026-12-20T23:30:00Z')), '2026-12-21', 'already tomorrow in Zurich');
  assert.equal(todayIn('Europe/Zurich', new Date('2026-12-20T10:00:00Z')), '2026-12-20');
  const direct = new URL(agendaUrl(config, '2026-12-20', 'https://game.example/'));
  assert.equal(direct.origin + direct.pathname, 'https://agenda.example/api/agenda/');
  assert.deepEqual([...direct.searchParams], [['lang', 'de'], ['region', 'town'], ['from_date', '2026-12-20'], ['to_date', '2026-12-20']]);
  const proxied = new URL(agendaUrl({...config, proxy: '/api/events/'}, '2026-12-20', 'https://game.example/some/page'));
  assert.equal(proxied.origin + proxied.pathname, 'https://game.example/api/events/', 'a path on the page\'s own host');
  assert.equal(proxied.searchParams.get('to_date'), '2026-12-20');
});
