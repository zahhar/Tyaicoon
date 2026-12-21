// SPDX-License-Identifier: GPL-3.0-or-later
// Exercise a local game build. Verify the scene bytes before using any visual evidence.
import {createHash} from 'node:crypto';
import {mkdir} from 'node:fs/promises';
import {join} from 'node:path';
import {launch, parseArgs, withParams} from './lib/browser.mjs';
import {sampleGeometry, overlapPairs, overlapParticipant} from './lib/vehicle-geometry.mjs';
import {roofSamples} from './lib/roof-samples.mjs';

const opts = parseArgs(process.argv.slice(2));
const url = new URL(opts.url);
if (!['127.0.0.1','localhost','[::1]'].includes(url.hostname)) throw Error('Use a local preview');
await mkdir(opts.out, {recursive:true});
const {instance} = await launch(opts);
const errors = [], views = [], overlaps = [];
try {
  for (const mobile of [false,true]) {
    const viewport = mobile ? {width:390,height:844} : {width:1280,height:768};
    const page = await instance.newPage({viewport, isMobile:mobile, hasTouch:mobile, deviceScaleFactor:1});
    page.setDefaultTimeout(120000);
    page.on('pageerror', e => errors.push(e.message));
    page.on('requestfailed', r => {
      const failure = r.failure()?.errorText;
      if (failure && !failure.includes('ERR_ABORTED')) errors.push(failure+' '+new URL(r.url()).pathname);
    });
    page.on('response', r => {
      if (r.status()>=400) errors.push(r.status()+' '+new URL(r.url()).pathname);
    });
    const requested = url.searchParams.get('scene');
    const sceneRequest = page.waitForResponse(r => requested
      ? new URL(r.url()).pathname === new URL(requested, url).pathname
      : new URL(r.url()).pathname.endsWith('/scene.json'));
    const [response] = await Promise.all([sceneRequest, page.goto(withParams(opts.url, {
      intro:'0', survey:'0', time:'13:30', speed:'1', perf:'1', hud:'0', profile:mobile?'low':'high',
    }),{waitUntil:'domcontentloaded'})]);
    const sha = createHash('sha256').update(await response.body()).digest('hex');
    if (sha !== opts.sha) throw Error('Preview scene hash differs from the checked file');
    await page.waitForFunction(()=>!!window.__viewer?.camera && !!window.__viewer.debug);
    await page.evaluate(()=>window.__sceneReady);
    await page.addStyleTag({content:'body * {visibility:hidden!important} #viewport canvas {visibility:visible!important}'});
    const label = mobile?'phone':'desktop';
    const shot = time => page.screenshot({path:join(opts.out,label+'-'+time+'.png')});
    const points = await page.evaluate(()=>window.__viewer.camera.roofPoints(20));
    const {share,black} = roofSamples(await shot('day'),points,viewport.width);
    if (points.length>=20 && share>0.05) errors.push(label+': more than 5% of daytime roof samples near black');
    let bodies=0, buses=0, maxVisible=0, overlapCount=0;
    const modes = new Set();
    for (let n=0;n<+opts.samples;n++) {
      const frame = await page.evaluate(sampleGeometry,{});
      if (frame.mode) modes.add(frame.mode);
      const visible = [...frame.vehicles,...frame.buses].filter(v=>v.centerOnScreen);
      bodies+=visible.length;
      maxVisible=Math.max(maxVisible,visible.length);
      buses+=visible.filter(v=>v.type==='transit').length;
      for (const pair of overlapPairs(visible)) {
        // Limit saved examples per profile, never the failure count.
        if (++overlapCount > 20) continue;
        const participants = visible.filter(v => v.id===pair.a || v.id===pair.b)
          .map(overlapParticipant);
        overlaps.push({label,frame:n,time:frame.time,mode:frame.mode,participants,...pair});
      }
      await page.waitForTimeout(125);
    }
    const distance = await page.evaluate(async () => {
      const c = window.__viewer.camera, before = c.pose().distance;
      const after = before > c.experience.minDistance*1.1 ? before*.88 : before*1.2;
      await c.flyTo({distance:after},{instant:true});
      await c.settle();
      const moved = c.pose().distance;
      const input = document.getElementById('city-time');
      if (input?.onchange) {
        input.value='23:30';
        input.dispatchEvent(new Event('change'));
      }
      return {before,moved,clock:input?.onchange ? input.value : null};
    });
    if (!(Math.abs(distance.moved-distance.before)>0.01)) errors.push(label+': camera did not move');
    await page.waitForTimeout(350);
    await shot(distance.clock?'night':'zoom');
    views.push({label,viewport,distance,roofSamples:points.length,nearBlack:black,
      roofCheck:points.length<20?'insufficient samples':share>0.05?'failed':'passed',
      trafficCheck:maxVisible<2?"insufficient samples":overlapCount?"failed":"sampled",
      overlapCount, modes:[...modes], trafficSamples:bodies,transitSamples:buses});
    await page.close();
  }
} finally {
  await instance.close();
}
console.log(JSON.stringify({views,overlaps,errors}));
if (errors.length || overlaps.length) process.exitCode = 1;
