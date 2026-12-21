// SPDX-License-Identifier: GPL-3.0-or-later
// Follow the displayed block across a scheduled trip change. A missing
// vehicle is a failure even if it eventually returns beyond the first stop.
export function handoverCheck(index, start, through) {
  const cases = [];
  for (const {from, to, end} of index.follow.layovers) {
    if (end < start || end > through) continue;
    const first = index.data.patterns[to[4]].matches[0]?.[0];
    if (!Number.isFinite(first)) throw Error('Missing departure position for ' + to[0]);
    cases.push({from:from[0], to:to[0], due:end, first, switched:null, moved:null, missing:0});
  }
  function sample(time, visible) {
    for (const c of cases) {
      if (time < c.due || c.moved !== null) continue;
      if (visible.has(c.to)) {
        c.switched ??= time;
        const pose=visible.get(c.to);
        c.origin ??= pose;
        if (pose.meter > c.first + 10 && Math.hypot(pose.x-c.origin.x,pose.z-c.origin.z)>10) c.moved = time;
      } else if (c.switched !== null || !visible.has(c.from)) {
        c.missing++;
      }
    }
  }
  function report() {
    const delays = cases.filter(c => c.switched !== null).map(c => c.switched - c.due);
    return {through, total:cases.length, switched:delays.length, delayed:delays.filter(d => d > 0).length,
      maxDelay:Math.max(0, ...delays), moved:cases.filter(c => c.moved !== null).length,
      failed:cases.filter(c => c.missing || c.moved === null)};
  }
  return {sample, report};
}
