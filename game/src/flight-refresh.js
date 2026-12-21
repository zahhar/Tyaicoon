// SPDX-License-Identifier: GPL-3.0-or-later
const interval = 20 * 60_000;
const retryDelay = 60_000;
const requestTimeout = 8_000;
const maxBytes = 600_000;
const utcTimestamp = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/;

function utcTime(value) {
  const time = typeof value === 'string' && utcTimestamp.test(value) ? Date.parse(value) : NaN;
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19) ? time : NaN;
}

async function readFeed(response) {
  if (!response.ok || Number(response.headers.get('content-length')) > maxBytes || !response.body) {
    throw Error('Flight feed unavailable');
  }
  const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', {fatal:true});
  let length = 0, json = '';
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) return JSON.parse(json + decoder.decode());
      length += value.byteLength;
      if (length > maxBytes) throw Error('Flight feed exceeds byte limit');
      json += decoder.decode(value, {stream:true});
    }
  } finally {
    reader.releaseLock();
  }
}

// onChange applies the selected board synchronously. An active selection reports
// {mode: 'status' | 'schedule', expiresAt: epochMilliseconds}. Offline returns null.
export function createFlightRefresh({url, clock, onChange, document = globalThis.document,
  fetch = globalThis.fetch, now = Date.now, setTimeout = globalThis.setTimeout,
  clearTimeout = globalThis.clearTimeout}) {
  if (!url || !clock) return {sync() {}, dispose() {}};
  let liveDate, visible = false, disposed = false, cached, selection, request;
  let nextRequestAt = -Infinity, wakeAt = Infinity, wakeTimer;

  function stopRequest() {
    if (!request) return;
    const {controller, timeout} = request;
    request = undefined;
    clearTimeout(timeout);
    controller.abort();
  }

  function apply(feed, date, time) {
    const result = onChange(feed, date, time);
    return Number.isFinite(result?.expiresAt) && result.expiresAt > time ? result : null;
  }

  async function fetchBoard(current) {
    try {
      const response = await fetch(url, {signal:current.controller.signal, credentials:'omit',
        redirect:'error', cache:'no-store'});
      if (request !== current) return;
      const feed = await readFeed(response);
      if (request !== current || !clock.live || clock.serviceDate() !== current.date || document?.hidden) return;
      const time = now(), published = utcTime(feed?.retrieved_at), status = feed?.status;
      const retrieved = utcTime(status?.retrieved_at), expires = utcTime(status?.expires_at);
      if (feed?.version !== 1 || !Array.isArray(status?.flights) || typeof status.date !== 'string'
          || !Number.isFinite(utcTime(status.date + 'T00:00:00Z')) || status.date > current.date
          || !(published <= time && retrieved <= time && expires > retrieved)) return;
      if (cached && (published < cached.published || retrieved < cached.retrieved)) return;
      if (!cached || published > cached.published || retrieved > cached.retrieved) {
        const nextSelection = apply(feed, current.date, time);
        cached = {feed, published, retrieved};
        selection = nextSelection;
      }
      nextRequestAt = time + Math.max(retryDelay, Math.min(interval, retrieved + interval - time));
    } catch {
      // A transport error or a rejected board leaves the last accepted selection in place.
    } finally {
      if (request === current) {
        stopRequest();
        reconcile();
      }
    }
  }

  function startRequest(date, time) {
    const controller = new AbortController();
    const current = {controller, date, timeout:setTimeout(() => {
      stopRequest();
      reconcile();
    }, requestTimeout)};
    request = current;
    nextRequestAt = time + retryDelay;
    void fetchBoard(current);
  }

  function reconcile() {
    const time = now(), date = clock.live ? clock.serviceDate() : undefined;
    visible = !document?.hidden;
    clearTimeout(wakeTimer);
    wakeAt = Infinity;
    if (date !== liveDate) {
      stopRequest();
      const hadSelection = Boolean(selection);
      selection = null;
      liveDate = date;
      if (date && cached) {
        try { selection = apply(cached.feed, date, time); }
        catch { if (hadSelection) onChange(null, date, time); }
      } else if (hadSelection) {
        onChange(null, clock.serviceDate(), time);
      }
    }
    if (!visible) stopRequest();
    if (date) {
      if (selection && time >= selection.expiresAt) {
        const mode = selection.mode;
        selection = null;
        if (mode === 'status') {
          try { selection = apply(cached.feed, date, time); }
          catch { onChange(null, date, time); }
        } else {
          onChange(null, date, time);
        }
      }
      if (visible && !request && time >= nextRequestAt) startRequest(date, time);
      wakeAt = Math.min(selection?.expiresAt ?? Infinity, visible && !request ? nextRequestAt : Infinity);
    }
    if (Number.isFinite(wakeAt)) {
      wakeAt = Math.min(wakeAt, time + 2_147_483_647);
      wakeTimer = setTimeout(sync, Math.max(0, wakeAt - time));
    }
  }

  function sync() {
    if (disposed) return;
    const date = clock.live ? clock.serviceDate() : undefined;
    const isVisible = !document?.hidden;
    if (date !== liveDate || isVisible !== visible || now() >= wakeAt) reconcile();
  }

  function dispose() {
    disposed = true;
    clearTimeout(wakeTimer);
    stopRequest();
    document?.removeEventListener('visibilitychange', sync);
    document?.removeEventListener('city-time-change', sync);
  }

  document?.addEventListener('visibilitychange', sync);
  document?.addEventListener('city-time-change', sync);
  sync();
  return {sync, dispose};
}
