// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {build} from 'vite';

test('normal city entry keeps flight modules lazy and omits the aircraft gallery', async () => {
  const root=fileURLToPath(new URL('../',import.meta.url));
  const modules=new Set();
  const result=await build({root,logLevel:'silent',build:{write:false},
    plugins:[{name:'inspect-city-entry',generateBundle() {
      const visit=id=>{
        if(modules.has(id)) return;
        modules.add(id);
        for(const dependency of this.getModuleInfo(id)?.importedIds??[]) visit(dependency);
      };
      for(const id of this.getModuleIds()) if(this.getModuleInfo(id).isEntry) visit(id);
    }}]});
  assert.ok([...modules].some(id=>id.endsWith('/src/main.js')));
  assert.deepEqual([...modules].filter(id=>/\/(?:aircraft(?:-[^/]+)?|airframes|liveries|airfield-network|flight-layer|flight-plan|flight-path)\.(?:js|css|html)(?:\?|$)/.test(id)),[]);
  const outputs=(Array.isArray(result)?result:[result]).flatMap(r=>r.output);
  assert.ok(outputs.some(o=>o.fileName==='index.html'));
  assert.ok(outputs.some(o=>o.isDynamicEntry && o.facadeModuleId.endsWith('/flight-entry.js')));
  assert.ok(!outputs.some(o=>Object.keys(o.modules??{}).some(m=>m.endsWith('/aircraft-gallery.js'))));
  assert.ok(!outputs.some(o=>o.fileName==='aircraft.html'));
  const html=outputs.find(o=>o.fileName==='index.html').source;
  assert.ok(!String(html).includes('aircraft.html'));
  assert.doesNotMatch(html,/modulepreload[^>]+(?:flight-entry|BufferGeometryUtils)-/);
});
