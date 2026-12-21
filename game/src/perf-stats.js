// Summary of a list of millisecond samples: count, median, 95th percentile and worst (nearest rank, 0.01 ms).
// Shared by the ?perf instruments (perf.js, gpu-timer.js, long-tasks.js, perf-report.js); no browser objects.
export function frameStats(intervals) {
  if (!intervals.length) return {frames: 0, median_ms: null, p95_ms: null, worst_ms: null};
  const sorted = [...intervals].sort((a, b) => a - b);
  const at = q => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
  const round = value => Math.round(value * 100) / 100;
  return {frames: sorted.length, median_ms: round(at(0.5)), p95_ms: round(at(0.95)), worst_ms: round(sorted.at(-1))};
}
