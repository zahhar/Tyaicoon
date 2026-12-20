// Study-local: capture named camera views of the running preview, with page errors.
// node ../schaffhausen-study/tools/views.mjs --url http://127.0.0.1:8000/ --out ../schaffhausen-study/views/pass1
import {mkdir, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {launch, parseArgs, withParams} from '../../Tyaicoon/game/scripts/lib/browser.mjs';

const opts = parseArgs(process.argv.slice(2), {gpu: 'metal'});
const VIEWS = {
  fronwag: {cam: '8.6334,47.6966,160,200,55', time: '13:30'},
  munot: {cam: '8.6397,47.6969,320,250,48', time: '14:30'},
  rhine: {cam: '8.6385,47.6938,420,20,62', time: '15:00'},
  bahnhof: {cam: '8.6330,47.6982,220,160,50', time: '08:05', speed: '1'},
  dusk: {cam: '8.6360,47.6960,600,200,58', time: '17:10'},
  ...(opts.views ? JSON.parse(opts.views) : {}),
};
await mkdir(opts.out, {recursive: true});
const {instance} = await launch(opts);
const errors = [];
try {
  const page = await instance.newPage({viewport: {width: 1280, height: 800}});
  page.setDefaultTimeout(120000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('response', r => { if (r.status() >= 400) errors.push(r.status() + ' ' + new URL(r.url()).pathname); });
  for (const [name, view] of Object.entries(VIEWS)) {
    if (opts.only && !opts.only.split(',').includes(name)) continue;
    await page.goto(withParams(opts.url, {intro: '0', survey: '0', hud: opts.hud ?? '0', speed: '0', ...view}), {waitUntil: 'domcontentloaded'});
    await page.waitForFunction(() => !!window.__viewer?.camera);
    await page.evaluate(() => window.__sceneReady);
    await page.waitForTimeout(Number(opts.wait ?? 6000));
    await page.screenshot({path: join(opts.out, name + '.png')});
  }
} finally {
  await instance.close();
}
await writeFile(join(opts.out, 'errors.json'), JSON.stringify(errors, null, 1));
console.log(`views in ${opts.out}; ${errors.length} errors`, errors.slice(0, 8));
