// Long tasks and long animation frames while a ?perf flag is on (perf.js installs it at module start).
// 'longtask' (Chromium) reports main-thread tasks over 50 ms; 'long-animation-frame' (Chromium 123+) reports frames
// that took over 50 ms to render, with the scripts that ran in them. Each type is observed only if the browser
// lists it, so Safari and Firefox get an empty log and no error.

const TYPES = ['longtask', 'long-animation-frame'];
const trim = value => String(value ?? '').split('?')[0].split('/').slice(-2).join('/');

// The slowest scripts of a long animation frame (PerformanceScriptTiming), enough to name the culprit.
function scriptsOf(entry, count = 3) {
  const scripts = Array.isArray(entry.scripts) ? entry.scripts : [];
  return [...scripts].sort((a, b) => b.duration - a.duration).slice(0, count).map(script => ({
    invoker: script.invoker || null, type: script.invokerType || null, source: trim(script.sourceURL) || null,
    fn: script.sourceFunctionName || null, duration_ms: Math.round(script.duration)}));
}

// limit: entries kept in `last` (all types together); retainAll: also keep every long task for `all()` (the bench).
export function createLongTaskLog({limit = 20, retainAll = false} = {}) {
  const totals = Object.fromEntries(TYPES.map(type => [type, {count: 0, total_ms: 0, worst_ms: 0}]));
  const observed = [];
  const last = [];
  const all = [];
  const log = {
    add(type, entry) {
      const total = totals[type];
      if (!total) return;
      const duration = Math.round(entry.duration);
      const item = {type, start_ms: Math.round(entry.startTime), duration_ms: duration};
      if (type === 'long-animation-frame') {
        if (Number.isFinite(entry.blockingDuration)) item.blocking_ms = Math.round(entry.blockingDuration);
        const scripts = scriptsOf(entry);
        if (scripts.length) item.scripts = scripts;
      }
      total.count++;
      total.total_ms += duration;
      total.worst_ms = Math.max(total.worst_ms, duration);
      last.push(item);
      if (last.length > limit) last.shift();
      if (retainAll && type === 'longtask') all.push({start_ms: item.start_ms, duration_ms: duration});
    },
    // env: anything with PerformanceObserver. Returns the entry types it could observe.
    observe(env = globalThis) {
      const Observer = env.PerformanceObserver;
      if (typeof Observer !== 'function') return observed;
      const supported = Observer.supportedEntryTypes;
      for (const type of TYPES) {
        if (Array.isArray(supported) && !supported.includes(type)) continue;
        try {
          new Observer(list => { for (const entry of list.getEntries()) log.add(type, entry); }).observe({type, buffered: true});
          observed.push(type);
        } catch { /* not supported in this browser */ }
      }
      return observed;
    },
    all: () => all,
    summary() {
      const part = type => observed.includes(type) || totals[type].count
        ? {count: totals[type].count, total_ms: totals[type].total_ms, worst_ms: totals[type].worst_ms} : 'unsupported';
      return {observing: [...observed], longtask: part('longtask'), long_animation_frames: part('long-animation-frame'), last: last.slice()};
    },
  };
  return log;
}
