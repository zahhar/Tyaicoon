// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {chromium} from 'playwright-core';
import {mkdir,writeFile} from 'node:fs/promises';
import {PNG} from 'pngjs';

const args=process.argv.slice(2);
const [base,output='output/flight-check']=args.filter(arg=>arg!=='--load-only');
await mkdir(output,{recursive:true});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL||'chrome',headless:true,
  args:process.platform==='darwin'?['--enable-gpu','--use-angle=metal','--ignore-gpu-blocklist']:['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
const errors=[],report={};
async function loadCheck() {
  const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:3});
  page.on('pageerror',e=>errors.push(e.message));
  page.on('console',m=>{if(m.type()==='error') errors.push(m.text());});
  await page.route('**/*',route=>new URL(route.request().url()).origin===new URL(base).origin?route.continue():route.abort());
  await page.goto(new URL('/flight-day.html?shots=1&profile=minimal&loadCheck=1',base).href);
  await page.waitForFunction(()=>window.__flightLoadCheck,undefined,{timeout:10000});
  const initial=await page.evaluate(()=>window.__flightLoadCheck.inspect());
  assert.equal(initial.profile,'minimal');
  assert.equal(initial.standCount,40);
  assert.equal(initial.movements,80);
  assert.deepEqual(initial.dropped,[]);
  assert.deepEqual(initial.issues,[]);
  assert.equal(initial.visible,40);
  assert.ok(initial.parked>=35);
  assert.equal(initial.drawCalls.aircraft,2);
  const cdp=await page.context().newCDPSession(page);
  await page.evaluate(()=>window.__flightLoadCheck.spin(3000));
  await cdp.send('HeapProfiler.collectGarbage');
  const before=await cdp.send('Runtime.getHeapUsage');
  const timing=await page.evaluate(()=>window.__flightLoadCheck.measure(150));
  await cdp.send('HeapProfiler.startSampling',{samplingInterval:4096,includeObjectsCollectedByMajorGC:true,
    includeObjectsCollectedByMinorGC:true});
  await page.evaluate(()=>window.__flightLoadCheck.spin(1000));
  const {profile:{head}}=await cdp.send('HeapProfiler.stopSampling');
  const allocationSamples=[];
  function collect(node) {
    const {url,functionName}=node.callFrame;
    if(node.selfSize>0 && /\/(flight-(?:layer|batch|path|ground|service|lamps|taxi-motion)|aircraft)\./.test(url))
      allocationSamples.push({file:new URL(url).pathname,functionName,bytes:node.selfSize});
    for(const child of node.children) collect(child);
  }
  collect(head);
  await cdp.send('HeapProfiler.collectGarbage');
  const after=await cdp.send('Runtime.getHeapUsage');
  await page.screenshot({path:output+'/minimal-forty.png'});
  const result={...initial,timing,heap:{before,after,flightModuleAllocationSamples:allocationSamples},
    browser:browser.version(),platform:process.platform,architecture:process.arch};
  console.log('minimal 40 aircraft',JSON.stringify(result));
  await page.close();
  return result;
}
try {
  for(const profile of args.includes('--load-only')?[]:['high','low','minimal']) {
    const phone=profile!=='high';
    const page=await browser.newPage({viewport:phone?{width:390,height:844}:{width:1280,height:720},deviceScaleFactor:phone?3:1});
    page.on('pageerror',e=>{errors.push(e.message);console.error(e.message);});
    page.on('console',m=>{if(m.type()==='error') {errors.push(m.text()); console.error(m.text());}});
    await page.route('**/*',route=>new URL(route.request().url()).origin===new URL(base).origin?route.continue():route.abort());
    await page.goto(new URL('/flight-day.html?shots=1&profile='+profile,base).href);
    await page.waitForFunction(()=>window.__flightDemo,undefined,{timeout:10000});
    report[profile]={};
    for(const name of phone?['above','final']:['final','night','lamps','touchdown','takeoff','above','cockpit']) {
      const result=await page.evaluate(name=>{
        window.__flightDemo.show(name==='night'?'final':name,name==='night');
        return window.__flightDemo.inspect();
      },name);
      report[profile][name]=result;
      console.log(profile,name,result.added,result.stats.visible,result.stats.triangles);
      const capture=await page.screenshot({path:output+'/'+profile+'-'+name+'.png'});
      if(name==='lamps') {
        await page.evaluate(()=>window.__flightDemo.lamps(false));
        const on=PNG.sync.read(capture),off=PNG.sync.read(await page.screenshot());
        const bright=[0,0,0];
        for(let i=0;i<on.data.length;i+=4) {
          const x=(i/4)%on.width,y=(i/4-x)/on.width;
          if(y>on.height*.61 && on.data[i]-off.data[i]>18) bright[2]++;
          else if(y>on.height*.4 && y<on.height*.5 && on.data[i]-off.data[i]>100)
            bright[Number(x>=on.width/2)]++;
        }
        assert.ok(bright[0]>10 && bright[1]>10 && bright[2]>500,'Missing landing beams '+bright);
        result.lampPixels=bright;
        await page.evaluate(()=>window.__flightDemo.lamps(true));
      }
      if(name==='cockpit') {
        const {width,height,data}=PNG.sync.read(capture);
        const aspect=result.papi.map(([x,y])=>{
          let red=0,green=0;
          for(let j=Math.round(y)-3;j<=Math.round(y)+3;j++)
            for(let i=Math.round(x)-3;i<=Math.round(x)+3;i++) {
              assert.ok(i>=0&&i<width&&j>=0&&j<height);
              red=Math.max(red,data[(j*width+i)*4]);
              green=Math.max(green,data[(j*width+i)*4+1]);
            }
          assert.ok(red>180,'PAPI light missing');
          return green>160?'white':'red';
        });
        assert.deepEqual(aspect,['red','red','white','white']);
        result.aspect=aspect;
      }
      if(name==='final') {
        const [x,y]=result.projected[result.stats.aircraft.findIndex(a=>a.number==='QJ116')];
        await page.mouse.click(x,y);
        assert.match(await page.locator('.flight-card').innerText({timeout:2000}),/QJ116/);
        await page.locator('.flight-card button').click();
      }
      assert.equal(result.added,2);
    }
    await page.close();
  }
  report.fortyAircraft=await loadCheck();
  assert.deepEqual(errors,[]);
  await writeFile(output+'/flight-check.json',JSON.stringify(report,null,2));
} finally { await browser.close(); }
