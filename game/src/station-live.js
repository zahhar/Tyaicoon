// Delays of the station's trains from the machine that serves the game (harness/rail_live.py). The API key never
// reaches the browser: the server fetches the feed at most twice a minute and offers a small JSON of this station's
// trips. Delays apply only while the game clock shows the present; at another time the board shows the timetable.

export function stationLive({url, clock, source = 'opentransportdata.swiss', interval = 60000, fetcher = (...a) => fetch(...a),
  now = () => Date.now(), timers = {set: (...a) => setTimeout(...a), clear: id => clearTimeout(id)}}) {
  let delays = new Map(), status = 'waiting', message = null, version = 0, fetched = null, timer = null, stopped = false;

  async function poll() {
    if (stopped) return;
    if (clock.live && !(typeof document !== 'undefined' && document.hidden)) {
      try {
        const response = await fetcher(url, {cache: 'no-store'});
        if (!response.ok) throw Error('HTTP ' + response.status);
        const body = await response.json();
        if (body.version !== 1) throw Error('Unsupported live document');
        status = body.status;
        message = body.message ?? null;
        fetched = body.fetched ? body.fetched * 1000 : now();
        delays = new Map(Object.entries(body.delays ?? {}));
      } catch (error) {
        status = 'unavailable';
        message = String(error.message ?? error);
      }
      version++;
    }
    timer = timers.set(poll, interval);
  }

  return {
    source,
    start() { stopped = false; poll(); },
    stop() { stopped = true; timers.clear(timer); },
    // Reported delays, only for a clock showing the present and a feed that answered.
    delays: () => (clock.live && status === 'ok' ? delays : new Map()),
    active: () => clock.live && status === 'ok',
    status: () => ({status, message, fetched, live: clock.live}),
    version: () => version,
  };
}
