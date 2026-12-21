// SPDX-License-Identifier: GPL-3.0-or-later
import {chromium} from 'playwright-core';
import assert from 'node:assert/strict';
import {PNG} from 'pngjs';
import {mkdir, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const [base, output = 'output/aircraft-check'] = process.argv.slice(2);
if (!base) throw Error('Pass the server base URL and optional output directory.');
const origin = new URL(base).origin;
await mkdir(output, {recursive:true});
const browser = await chromium.launch({channel:process.env.CHROME_CHANNEL || 'chrome', headless:true,
  args:process.platform === 'darwin'
    ? ['--enable-gpu','--use-angle=metal','--ignore-gpu-blocklist']
    : ['--use-angle=swiftshader','--enable-unsafe-swiftshader']});
const errors = [];
const watch = page => {
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => {
    if (m.type() === 'error' || /shader.*(error|fail)|(?:error|fail).*shader/i.test(m.text()))
      errors.push(m.text());
  });
  page.on('requestfailed', r => errors.push(r.url() + ': ' + r.failure()?.errorText));
  page.on('response', r => {if (r.status() >= 400) errors.push(r.url() + ': ' + r.status());});
  return page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || /(?:scene(?:-[^/]*)?\.json|\/[^/]*-tiles\/|\/tile-[^/]*\.(?:json|bin))/i.test(url.pathname)) {
      errors.push('Unexpected request: ' + url.href);
      return route.abort();
    }
    return route.continue();
  });
};
const representative = {A319:'DLH', A320:'DLH', A321:'WZZ', A319S:'DLH', A320S:'WZZ',
  A321S:'WZZ', B738:'RYR', B38M:'RYR', BCS3:'BTI', E190:'LOT', E195:'LOT',
  AT76:'FIN', DH8D:'SAS', CRJ9:'SAS', A333:'SAS', C25C:'DEFAULT', C172:'DEFAULT', R44:'DEFAULT'};
try {
  const page = await browser.newPage({viewport:{width:960,height:540}, deviceScaleFactor:1});
  await watch(page);
  await page.goto(origin + '/aircraft.html?shots=1&time=13:30');
  await page.waitForFunction(() => !!window.__aircraft);
  const {types, airlines} = await page.evaluate(() => ({
    types:window.__aircraft.types, airlines:window.__aircraft.airlines
  }));
  assert(types.length && airlines.length, 'Empty aircraft or airline list');
  const capture = async (name, settings) => {
    await page.evaluate(async options => {await window.__aircraft.show(options);}, settings);
    return page.screenshot({path:resolve(output, name + '.png')});
  };
  for (const type of types) {
    for (const photo of ['side','quarter']) {
      for (const time of ['13:30','22:00']) {
        await capture(type + '-' + photo + '-' + time.replace(':',''),
          {type, airline:representative[type] || 'DEFAULT', photo, time, lod:'near'});
      }
    }
  }
  for (const time of ['13:30','22:00']) {
    await capture('gallery-' + time.replace(':',''), {photo:'all', time, lod:'near'});
  }
  for (const airline of airlines) {
    await capture('livery-' + airline, {type:'A320S', airline, photo:'quarter', time:'13:30', lod:'near'});
    for (const photo of ['fin','reverse']) {
      await capture(photo+'-'+airline,{type:'B38M',airline,photo,time:photo==='fin'?'13:30':'22:00'});
    }
  }
  for (const [name, settings] of Object.entries({
    dusk:{type:'A320S',airline:'WZZ',photo:'quarter',time:'18:30'},
    landing:{type:'B738',airline:'RYR',photo:'front',time:'22:00',landing:true},
    overhead:{type:'B38M',airline:'RYR',photo:'above',time:'13:30'},
    distant:{type:'A320',photo:'quarter',time:'22:00',lod:'far'}
  })) await capture(name,settings);
  const front={type:'B738',airline:'RYR',photo:'front',time:'22:00'};
  const off=PNG.sync.read(await capture('lamps-off',front));
  const on=PNG.sync.read(await capture('lamps-on',{...front,landing:true}));
  const bright=[0,0];
  for(let i=0;i<on.data.length;i+=4) {
    if(on.data[i]-off.data[i]>60) bright[Number((i/4)%on.width>=on.width/2)]++;
  }
  assert(bright.every(n=>n>20),'Both front landing lights must brighten: '+bright);
  // At a fixed phase a fin wash must leave the apron, cabin and navigation lights untouched.
  for(const lod of ['near','mid']) {
    const view={type:'B38M',airline:'RYR',photo:'quarter',lod,time:'22:00'};
    const off=PNG.sync.read(await capture('unlit-'+lod,{...view,logo:false}));
    const on=PNG.sync.read(await capture('lit-'+lod,view));
    let brighter=0;
    for(let i=0;i<off.data.length;i+=4) {
      const gain=on.data[i+2]-off.data[i+2];
      if(gain<8) continue;
      assert((i/4)%on.width>on.width*.62 && i/4<on.width*on.height*.47, 'Light spilled off the fin');
      brighter++;
    }
    assert(brighter>1000,'Fin did not brighten at '+lod);
  }
  await page.evaluate(()=>window.__aircraft.show({type:'A320',photo:'quarter',time:'22:00',lod:'far'}));
  // The dim far body is static. Only light phases should change these fixed-camera pixels.
  const phase = async seconds => {
    await page.evaluate(t=>window.__aircraft.draw(t),seconds);
    return page.screenshot();
  };
  const quiet=await phase(.5), beacon=await phase(.09), first=await phase(.02), second=await phase(.18);
  assert(!quiet.equals(beacon) && !beacon.equals(first) && !quiet.equals(second),'Missing beacon or strobe');
  assert(quiet.equals(await phase(1.5)) && first.equals(await phase(1.02)),'Clock seek changed light phases');
  const parked=await page.evaluate(()=>window.__aircraft.park());
  assert(parked.triangles>2,'A parked aircraft disappeared from the night apron');
  await page.screenshot({path:resolve(output,'parked-far.png')});
  for(const type of ['AT76','DH8D','A320','B738','B38M','BCS3','E195']) {
    const settings={type,airline:representative[type],time:'13:30'};
    await capture(type+'-front',{...settings,photo:'front'});
    await capture(type+'-above',{...settings,photo:'above'});
    const down=await capture(type+'-down',{...settings,photo:'quarter'});
    await page.evaluate(()=>window.__aircraft.setGear(false));
    const up=await page.screenshot({path:resolve(output,type+'-up.png')});
    assert(!down.equals(up),type+' did not retract gear');
    await page.evaluate(()=>window.__aircraft.setGear(true));
    assert(down.equals(await page.screenshot()),type+' did not restore gear');
  }
  await page.goto(origin+'/aircraft.html');
  await page.locator('[name=type]').selectOption('E195');
  await page.locator('[name=photo]').selectOption('side');
  assert.match(await page.locator('h1').textContent(),/195/);
  await page.screenshot({path:resolve(output,'desktop.png')});
  await page.setViewportSize({width:390,height:844});
  await page.locator('[name=time]').selectOption('22:00');
  await page.locator('[name=photo]').selectOption('quarter');
  await page.locator('[name=landing]').check();
  await page.reload();
  assert.ok(await page.locator('[name=landing]').isChecked());
  assert.equal(await page.locator('[name=type]').inputValue(),'E195');
  await page.screenshot({path:resolve(output,'phone.png')});
  await page.close();
  const results = {};
  for (const profile of ['low','minimal']) {
    const benchmarkPage = await browser.newPage({
      viewport:{width:390,height:844},
      deviceScaleFactor:3
    });
    await watch(benchmarkPage);
    await benchmarkPage.goto(origin + '/aircraft.html?shots=1&profile=' + profile);
    await benchmarkPage.waitForFunction(() => !!window.__aircraft);
    results[profile] = {};
    for (const lod of ['empty','near','mid','far']) {
      results[profile][lod] = await benchmarkPage.evaluate(async level => await window.__aircraft.benchmark(level), lod);
    }
    const empty = results[profile].empty;
    for (const lod of ['near','mid','far']) {
      const row = results[profile][lod];
      assert.equal(row.calls-empty.calls,2,profile+' '+lod+': body and light draws');
      assert.equal(row.points,360);
      assert(row.triangles>empty.triangles);
      assert(row.paintBytes>0 && row.paintBytes<=4*1024*1024);
      assert.equal(row.aircraft, 40, profile + ' ' + lod + ': aircraft count');
    }
    await benchmarkPage.close();
  }
  await writeFile(resolve(output, 'benchmark.json'), JSON.stringify(results, null, 2) + '\n');
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
