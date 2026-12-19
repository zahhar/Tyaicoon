// Live internet radio. The page plays a station's own stream in an <audio> element, straight from
// the broadcaster's server: no music file is served from here. A channel is a list of stations in order of preference;
// when one fails to connect or stalls, the next is tried. Browsers only allow sound after a
// click or tap, so `start()` belongs in the handler that switches the mode on; a mode restored on load waits for the
// first gesture (`armOnGesture`).
//
// state: 'off' | 'connecting' | 'playing' | 'blocked' (the browser wants a click) | 'unavailable' (every station failed)

const CONNECT_MS = 12000, STALL_MS = 15000;

export function createRadio({stations = [], audio = new Audio(), volume = 0.35, clock = {set: (...a) => setTimeout(...a), clear: id => clearTimeout(id)}} = {}) {
  const clean = list => list.filter(s => s && typeof s.url === 'string' && /^https?:\/\//.test(s.url));
  let usable = clean(stations);
  const listeners = new Set();
  let state = 'off', index = 0, timer = null, wanted = false, muted = false, failures = 0;
  audio.preload = 'none';
  audio.volume = volume;

  const notify = () => { for (const f of listeners) f(api.status()); };
  const set = next => { if (state !== next) { state = next; notify(); } };
  const stopTimer = () => { clock.clear(timer); timer = null; };

  function release() {
    stopTimer();
    audio.pause?.();
    audio.removeAttribute?.('src');   // drops the connection to the stream
    audio.load?.();
  }

  function fail() {
    if (!wanted) return;
    failures++;
    release();
    if (failures >= usable.length) { wanted = false; set('unavailable'); return; }
    index = (index + 1) % usable.length;
    connect();
  }

  function connect() {
    if (!wanted || !usable.length) return;
    set('connecting');
    audio.src = usable[index].url;
    audio.muted = muted;
    timer = clock.set(fail, CONNECT_MS);
    const attempt = audio.play?.();
    attempt?.catch?.(error => {
      if (!wanted) return;
      if (error?.name === 'NotAllowedError') { stopTimer(); set('blocked'); } else fail();
    });
  }

  const onPlaying = () => {
    if (!wanted) return;
    stopTimer();
    failures = 0;
    set('playing');
  };
  const onStalled = () => { if (wanted && state === 'playing') { stopTimer(); timer = clock.set(fail, STALL_MS); } };
  audio.addEventListener?.('playing', onPlaying);
  audio.addEventListener?.('error', () => { if (wanted && audio.getAttribute?.('src')) fail(); });
  audio.addEventListener?.('stalled', onStalled);
  audio.addEventListener?.('waiting', onStalled);

  const api = {
    get available() { return usable.length > 0; },
    // Switch to another list of stations and play it at once (from a click); `stop()` ends it.
    play(list) { usable = clean(list); index = 0; if (!usable.length) return; release(); wanted = true; failures = 0; connect(); },
    start() { if (!usable.length) return; wanted = true; failures = 0; connect(); },
    stop() { wanted = false; release(); set('off'); },
    // Switch the sound off or on without leaving the station.
    mute(on = !muted) { muted = Boolean(on); audio.muted = muted; notify(); },
    // After a blocked start: the next click tries again.
    retry() { if (wanted && state === 'blocked') connect(); },
    armOnGesture(target = globalThis) {
      const once = () => {
        target.removeEventListener('pointerdown', once);
        target.removeEventListener('keydown', once);
        if (state === 'off' || state === 'blocked') api.start();
      };
      target.addEventListener('pointerdown', once, {once: true});
      target.addEventListener('keydown', once, {once: true});
    },
    status: () => ({state, station: usable[index] ?? null, muted}),
    onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
  return api;
}
