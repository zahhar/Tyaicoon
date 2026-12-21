// SPDX-License-Identifier: GPL-3.0-or-later
// Serve two fictional HTTPS origins inside the browser. No city or registry goes online.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {resolve,dirname,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright-core';

const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..');
const site=resolve(process.argv[2]||resolve(root,'game/dist'));
const read=file=>JSON.parse(readFileSync(resolve(root,file),'utf8'));
const scene=read('generated/harbor-tiles/scene.json');
scene.bbox=scene.experience.bounds.bbox=[-.055,-.055,.055,.055];
scene.airfield_network=read('game/tests/fixtures/flight-network.json');
const cities=['east','west'].map((id,i)=>({
  id,version:1,engine:'abc1234',name:id+' harbour',play:'https://'+id+'.example.org/',
  airports:[{icao:'ZZZZ',name:'Practice field',lon:i?-.002:.002,lat:0}],
}));
const registry='https://raw.githubusercontent.com/shalenchanka/Tyaicoon-cities/published/index.json';
const errors=[],visits=[];
let listed=true;
let allowArrival;
const loading=new Promise(resolve=>{allowArrival=resolve;});
const browser=await chromium.launch({channel:process.env.CHROME_CHANNEL||'chrome',
  args:process.platform==='darwin'?['--enable-gpu','--use-angle=metal','--ignore-gpu-blocklist']:
    ['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
try {
  const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:.75,reducedMotion:'reduce'});
  page.setDefaultTimeout(60000);
  page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url());
    if(url.href===registry) return route.fulfill({headers:{'Access-Control-Allow-Origin':'*'},
      json:{version:1,checkedAt:new Date().toISOString(),cities:listed?cities:[]}});
    const city=cities.find(c=>c.play===url.origin+'/');
    if(!city) {errors.push(url.origin); return route.abort();}
    if(req.isNavigationRequest()) visits.push([req.method(),url.href,req.headers().referer]);
    if(url.pathname==='/city.json') return route.fulfill({json:city});
    if(url.pathname==='/generated/harbor-tiles/scene.json') {
      if(city===cities[1]) await loading;
      return route.fulfill({json:scene});
    }
    const dir=url.pathname.startsWith('/generated/harbor-tiles/')?root:site;
    const path=resolve(dir,url.pathname==='/'?'index.html':url.pathname.slice(1));
    if(!path.startsWith(dir+sep)) return route.abort();
    await route.fulfill({path}).catch(()=>route.abort().catch(()=>{}));
  });
  await page.goto(cities[0].play+'?cam=0,0,320,0,50&intro=0&trees=two&profile=low',{waitUntil:'domcontentloaded'});
  const chip=page.locator('.trip-open'),route=page.locator('.trip-options button');
  await chip.waitFor();
  const button=await chip.boundingBox(),clock=await page.locator('.time-label').boundingBox();
  assert.ok(button && clock && button.y+button.height<clock.y,'The airport button must clear the clock');
  await chip.click();
  await route.waitFor();
  assert.match(await route.innerText(),/west\.example\.org/);
  listed=false;
  await route.click();
  await page.getByText(/Route unavailable/).waitFor();
  assert.equal(visits.length,1);
  await page.keyboard.press('Escape');
  listed=true;
  await chip.click();
  await route.click();
  await page.waitForURL(/west\.example\.org/,{waitUntil:'domcontentloaded'});
  await page.locator('#flight-transfer').waitFor();
  assert.equal(await page.locator('#postcard-title').count(),0);
  assert.deepEqual(await page.locator('#flight-transfer b').allTextContents(),['ZZZZ','ZZZZ']);
  allowArrival();
  await page.locator('.trip-welcome').waitFor();
  assert.equal(await page.locator('#flight-transfer').count(),0);
  assert.equal(page.url(),cities[1].play);
  assert.deepEqual(visits[1],['GET',cities[1].play+'?trip=1&fromCity=east&fromAirport=ZZZZ&toAirport=ZZZZ',undefined]);
  await chip.waitFor();
  await page.reload({waitUntil:'domcontentloaded'});
  await chip.waitFor();
  assert.equal(await page.locator('.trip-welcome').count(),0);
  assert.equal(await page.locator('#flight-transfer').count(),0);
  assert.deepEqual(errors,[]);
  console.log('Passed removal, two origins, reduced motion, no referrer and clean reload.');
} finally { await browser.close(); }
