import assert from 'node:assert/strict';
import test from 'node:test';
import {createRadio} from '../src/radio/radio.js';

// A fake <audio>: records the source and lets a test play, fail or block it.
class FakeAudio extends EventTarget {
  constructor() { super(); this.src = ''; this.volume = 1; this.muted = false; this.plays = 0; this.loads = 0; this.behaviour = 'play'; }
  getAttribute(name) { return name === 'src' ? this.src || null : null; }
  removeAttribute(name) { if (name === 'src') this.src = ''; }
  load() { this.loads++; }
  pause() { this.paused = true; }
  play() {
    this.plays++;
    if (this.behaviour === 'blocked') return Promise.reject(Object.assign(new Error('blocked'), {name: 'NotAllowedError'}));
    if (this.behaviour === 'broken') return Promise.reject(Object.assign(new Error('bad'), {name: 'NotSupportedError'}));
    return Promise.resolve();
  }
  emit(type) { this.dispatchEvent(new Event(type)); }
}
const manualClock = () => { const jobs = []; return {jobs, set: (fn, ms) => { jobs.push({fn, ms}); return jobs.length; }, clear: id => { if (jobs[id - 1]) jobs[id - 1].fn = null; }}; };
const stations = [{name: 'A', url: 'https://a.example/stream'}, {name: 'B', url: 'https://b.example/stream'}, {name: 'C', url: 'https://c.example/stream'}];
const tick = () => new Promise(r => setImmediate(r));

test('a station that plays is credited and the connection timer is dropped', async () => {
  const audio = new FakeAudio(), clock = manualClock(), radio = createRadio({stations, audio, clock});
  radio.start();
  assert.equal(audio.src, 'https://a.example/stream');
  assert.equal(radio.status().state, 'connecting');
  audio.emit('playing'); await tick();
  assert.deepEqual([radio.status().state, radio.status().station.name], ['playing', 'A']);
  assert.equal(clock.jobs.at(-1).fn, null, 'the connect timeout was cleared');
});

test('a stream that does not connect in time hands over to the next station', async () => {
  const audio = new FakeAudio(), clock = manualClock(), radio = createRadio({stations, audio, clock});
  radio.start();
  clock.jobs[0].fn();                      // the first station never plays
  assert.equal(audio.src, 'https://b.example/stream');
  audio.emit('error');                     // the second one errors
  assert.equal(audio.src, 'https://c.example/stream');
  audio.emit('playing'); await tick();
  assert.equal(radio.status().state, 'playing');
  assert.equal(radio.status().station.name, 'C');
});

test('when every station fails the radio says so and stops asking', async () => {
  const audio = new FakeAudio(), radio = createRadio({stations, audio, clock: manualClock()});
  const seen = []; radio.onChange(s => seen.push(s.state));
  radio.start();
  for (let i = 0; i < 3; i++) audio.emit('error');
  assert.equal(radio.status().state, 'unavailable');
  assert.equal(audio.src, '', 'the last connection is released');
  assert.ok(seen.includes('connecting') && seen.at(-1) === 'unavailable');
});

test('a browser that wants a click reports blocked, and a click can retry', async () => {
  const audio = new FakeAudio(), radio = createRadio({stations, audio, clock: manualClock()});
  audio.behaviour = 'blocked';
  radio.start(); await tick();
  assert.equal(radio.status().state, 'blocked');
  audio.behaviour = 'play';
  radio.retry(); await tick();
  audio.emit('playing'); await tick();
  assert.equal(radio.status().state, 'playing');
});

test('stopping releases the stream and a stray late event does nothing', async () => {
  const audio = new FakeAudio(), radio = createRadio({stations, audio, clock: manualClock()});
  radio.start(); audio.emit('playing'); await tick();
  radio.stop();
  assert.equal(radio.status().state, 'off');
  assert.equal(audio.src, '');
  assert.ok(audio.loads >= 1);
  audio.emit('error'); audio.emit('playing'); await tick();
  assert.equal(radio.status().state, 'off');
});

test('muting keeps the station; only http(s) stations are used; no stations means no radio', () => {
  const audio = new FakeAudio(), radio = createRadio({stations: [{name: 'X', url: 'file:///etc/passwd'}, {name: 'Y', url: 'https://y.example/s'}], audio, clock: manualClock()});
  radio.start();
  assert.equal(audio.src, 'https://y.example/s');
  radio.mute(true);
  assert.equal(audio.muted, true);
  assert.equal(radio.status().muted, true);
  assert.equal(createRadio({stations: [], audio: new FakeAudio()}).available, false);
});

test('play() switches to another list of stations and plays it at once; stop() ends it', async () => {
  const audio = new FakeAudio(), clock = manualClock(), radio = createRadio({stations, audio, clock});
  radio.start();
  audio.emit('playing'); await tick();
  radio.play([{name: 'Local', url: 'https://local.example/live'}, {name: 'Local 2', url: 'https://local2.example/live'}]);
  assert.equal(audio.src, 'https://local.example/live');
  assert.equal(radio.status().state, 'connecting');
  audio.emit('error');
  assert.equal(audio.src, 'https://local2.example/live', 'the new list fails over on its own');
  radio.play([{name: 'Bad', url: 'ftp://x'}]);
  assert.equal(radio.available, false, 'a list without web streams is not available');
  radio.stop();
  assert.equal(radio.status().state, 'off');
});
