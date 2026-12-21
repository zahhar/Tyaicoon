// SPDX-License-Identifier: GPL-3.0-or-later
import test from 'node:test';
import assert from 'node:assert/strict';
import {flightPayload,flightNetwork} from '../src/flight-frame.js';
import {sceneFrame} from '../src/tiles.js';

import {readFileSync} from 'node:fs';

test('packed routes, stops and thresholds use the world frame and vertical datum once',()=>{
  const {block}=JSON.parse(readFileSync(new URL('../../tests/fixtures/airfield-network-vectors.json',import.meta.url)));
  const [lon,lat]=block.origin;
  const frame=sceneFrame({origin:block.origin,bbox:[lon,lat,lon+.02,lat+.01]});
  const field=block.airfields[0];
  field.runways[0].ends[0].elevation_m=197;
  const original=structuredClone(block);
  const local=flightNetwork(block,field.id),world=flightNetwork(block,field.id,frame,192);
  const check=(p,q)=>assert.ok(Math.hypot(p[0]-q[0]+frame.center[0],p[1]-q[1]+frame.center[1])<1e-6);
  check(world.nodes[0],local.nodes[0]);
  check(world.stands[0].stop,local.stands[0].stop);
  check(world.runways[0].ends[0].threshold,local.runways[0].ends[0].threshold);
  assert.equal(world.runways[0].ends[0].elevation_m,5);
  assert.equal(world.runways[0].ends[1].elevation_m,null);
  assert.deepEqual(block,original);
});

test('schedule references stay beside the manifest and fail locally', async()=>{
  const base='https://example.org/generated/harbor/scene.json';
  const file='flight-day-1234567890abcdef.json';
  const result=await flightPayload({version:1,file},base,url=>{
    assert.equal(url.href,base.replace('scene.json',file));
    return {ok:true,json:()=>({schedule:{version:1}})};
  });
  assert.equal(result.schedule.version,1);
  await assert.rejects(flightPayload({version:1,file:'../'+file},base),/reference/);
  await assert.rejects(flightPayload({version:1,file},base,()=>({ok:false,status:404})),/unavailable/);
});
