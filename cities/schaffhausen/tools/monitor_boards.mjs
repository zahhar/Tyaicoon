// Study-local: compare both boards with an independent expectation at several moments (live feed on).
// node monitor_boards.mjs <samples> <seconds between> -> rail/monitor.json and views/monitor-*.png
import {readFileSync, writeFileSync} from 'node:fs';
import {launch, withParams} from '/Users/Zahhar_Kirillov/Development/Tyaicoon/game/scripts/lib/browser.mjs';
const study = '/Users/Zahhar_Kirillov/Development/schaffhausen-study';
const expected = JSON.parse(readFileSync(study + '/rail/expected-2026-12-17.json', 'utf8'));
const [samples, gap] = [Number(process.argv[2] ?? 6), Number(process.argv[3] ?? 75)];
const delayOf = (e, kind) => e == null ? 0 : (e[kind] ?? e.departure ?? e.arrival ?? 0);
const {instance} = await launch({gpu: 'metal'});
const page = await instance.newPage({viewport: {width: 1280, height: 800}});
const errors = []; page.on('pageerror', e => errors.push(e.message));
await page.goto(withParams('http://127.0.0.1:8000/', {intro: '0', survey: '0', hud: '0', perf: '1', cam: '8.63310,47.69905,34,33,45'}), {waitUntil: 'domcontentloaded'});
await page.waitForFunction(() => !!window.__viewer?.debug); await page.evaluate(() => window.__sceneReady);
const results = [];
for (let i = 0; i < samples; i++) {
  // Away from the minute change, so board and expectation use the same minute.
  for (;;) { const s = await page.evaluate(() => new Date().getSeconds()); if (s >= 8 && s <= 50) break; await page.waitForTimeout(2000); }
  await page.waitForTimeout(3000);
  const snap = await page.evaluate(async () => {
    const live = await (await fetch('/live/rail-delays.json')).json();
    const parts = new Intl.DateTimeFormat('en-GB', {timeZone: 'Europe/Zurich', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'}).formatToParts(new Date());
    const [h, m] = ['hour', 'minute'].map(t => Number(parts.find(p => p.type === t).value));
    return {live, minute: h * 3600 + m * 60, boards: window.__viewer.debug.station().boards};
  });
  const row = {at: new Date().toISOString().slice(11, 19), status: snap.live.status, feedVersion: snap.live.feed_version, reports: Object.keys(snap.live.delays).length, boards: []};
  for (const [index, kind] of [[0, 'departure'], [1, 'arrival']]) {
    const want = expected.filter(c => c[kind] != null && c[kind] + delayOf(snap.live.delays[c.trip], kind) >= snap.minute - 30)
      .sort((a, b) => a[kind] - b[kind] || (a.trip < b.trip ? -1 : 1)).slice(0, 9)
      .map(c => [c[kind], c.line, kind === 'departure' ? c.destination : c.origin, c.platform, delayOf(snap.live.delays[c.trip], kind), Boolean(snap.live.delays[c.trip]?.canceled)]);
    const shown = snap.boards[index].map(r => [...r.slice(0, 4), r[4], Boolean(r[5])]);
    const same = JSON.stringify(want) === JSON.stringify(shown);
    const marked = shown.filter(r => r[5] || r[4] >= 60).map(r => [r[0], r[1], r[2], r[3], r[4], r[5]]);
    row.boards.push({kind, same, rows: shown.length, marked});
    if (marked.length) await page.screenshot({path: `${study}/views/monitor-${i}-${kind}.png`});
    if (!same) row.boards.at(-1).diff = {want, shown};
  }
  results.push(row); console.log(JSON.stringify(row));
  if (i < samples - 1) await page.waitForTimeout(gap * 1000);
}
writeFileSync(study + '/rail/monitor.json', JSON.stringify({results, errors}, null, 1));
console.log('boards equal the independent expectation in', results.flatMap(r => r.boards).filter(b => b.same).length, 'of', results.length * 2, 'checks; page errors:', errors.length);
await instance.close();
