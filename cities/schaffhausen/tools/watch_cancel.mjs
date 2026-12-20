// Study-local: wait (up to N samples) for a real cancellation or a >= 3 min delay at the station, then photograph the boards.
import {readFileSync, writeFileSync} from 'node:fs';
import {launch, withParams} from '/Users/Zahhar_Kirillov/Development/Tyaicoon/game/scripts/lib/browser.mjs';
const study = '/Users/Zahhar_Kirillov/Development/schaffhausen-study';
const calls = Object.fromEntries(JSON.parse(readFileSync(study + '/rail/expected-2026-12-17.json', 'utf8')).map(c => [c.trip, c]));
const samples = Number(process.argv[2] ?? 40), gap = Number(process.argv[3] ?? 70);
const {instance} = await launch({gpu: 'metal'});
const page = await instance.newPage({viewport: {width: 1280, height: 800}});
await page.goto(withParams('http://127.0.0.1:8000/', {intro: '0', survey: '0', hud: '0', perf: '1', cam: '8.63310,47.69905,34,33,45'}), {waitUntil: 'domcontentloaded'});
await page.waitForFunction(() => !!window.__viewer?.debug); await page.evaluate(() => window.__sceneReady);
const seen = [];
for (let i = 0; i < samples; i++) {
  await page.waitForTimeout(gap * 1000);
  const state = await page.evaluate(async () => ({live: await (await fetch('/live/rail-delays.json')).json(), boards: window.__viewer.debug.station().boards}));
  const now = new Date().toISOString().slice(11, 19);
  const hits = Object.entries(state.live.delays).filter(([, d]) => d.canceled || Math.max(d.arrival ?? 0, d.departure ?? 0) >= 180)
    .map(([trip, d]) => ({trip, ...d, line: calls[trip]?.line, to: calls[trip]?.destination, from: calls[trip]?.origin, dep: calls[trip]?.departure, arr: calls[trip]?.arrival}));
  const onBoard = state.boards.flat().filter(r => r[5] || r[4] >= 180);
  console.log(`sample ${i + 1}/${samples} ${now} status=${state.live.status} reports=${Object.keys(state.live.delays).length} qualifying=${hits.length} onBoard=${onBoard.length}`);
  if (onBoard.length) {
    await page.screenshot({path: `${study}/views/watch-captured.png`});
    writeFileSync(study + '/rail/watch-captured.json', JSON.stringify({at: now, hits, boards: state.boards}, null, 1));
    console.log('CAPTURED', JSON.stringify(onBoard)); await instance.close(); process.exit(0);
  }
}
console.log('DONE without a qualifying real event'); await instance.close();
