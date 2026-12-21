import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import {geometryUploader, sharedUploads} from '../src/gpu-upload.js';
import {scanMap, startScan} from '../src/building-scan.js';
import {createTileManager} from '../src/tiles.js';
import {installFade, setFading} from '../src/hlod-fade.js';

test('pre-upload skips instance sorting, splits oversized batches and restores draw state', async () => {
  const root = new THREE.Group(), target = {};
  const a = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 12);
  const b = new THREE.InstancedMesh(a.geometry, a.material, 100);
  a.geometry.setDrawRange(3, 21);
  root.add(a, b);
  const calls = [];
  const renderer = {
    info: {render: {calls: 17}, autoReset: true},
    target, autoClear: true, sortObjects: true,
    setRenderTarget(value) { this.target = value; }, getRenderTarget() { return this.target; },
    async compileAsync() {},
    render(scene) {
      assert.equal(this.sortObjects, false);
      assert.equal(a.geometry.drawRange.count, 0);
      this.info.render.calls++;
      calls.push(scene.children.map(o => o.count));
    },
  };
  const step = geometryUploader(renderer, root, 3000);
  assert.equal(step(), false);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(step(), false);
  assert.equal(step(), true);
  assert.deepEqual(calls, [[12], [100]]);
  assert.equal(renderer.target, target);
  assert.equal(renderer.info.render.calls, 17);
  assert.equal(renderer.sortObjects, true);
  assert.deepEqual(a.geometry.drawRange, {start: 3, count: 21});
});

test('a late frame admits one upload and a fresh frame catches up', async () => {
  const frames=[], order=[];
  let clock=28;
  const slot=sharedUploads(f=>frames.push(f),()=>clock);
  const jobs=[1,0,2].map(n=>slot(0,()=>true,()=>n).then(()=>order.push(n)));
  frames.shift()(16);
  await Promise.resolve();
  assert.deepEqual(order,[0]);
  clock=33;
  frames.shift()(32);
  await Promise.all(jobs);
  assert.deepEqual(order,[0,1,2]);
});

test('upload slices share a frame limit, prefer the camera and release obsolete jobs', async () => {
  const frames = [], order = [];
  const slot = sharedUploads(f => frames.push(f), () => 16);
  const jobs = [4,2,0,1,3].map(i => slot(0, () => i !== 4, () => i).then(() => order.push(i)));
  assert.equal(frames.length, 1);
  frames.shift()(16);
  await Promise.resolve();
  assert.deepEqual(order,[4,0,1]);
  frames.shift()(32);
  await Promise.all(jobs);
  assert.deepEqual(order,[4,0,1,2,3]);
  assert.equal(frames.length,0);
});

test('slow frames keep foreground uploads moving and share a single late slot', async () => {
  const frames = [], order = [];
  let now = 0;
  const slot = sharedUploads(fn => frames.push(fn), () => now);
  const submit = rank => slot(now, () => true, () => rank).then(() => order.push(rank));
  const jobs = [submit(Infinity), submit(2), submit(0)];
  for (let i=1; i<=11; i++) {
    now += 200;
    frames.shift()(now);
    await Promise.resolve();
    if (i===1) assert.deepEqual(order,[0]);
    if (i===2) assert.deepEqual(order,[0,2]);
  }
  await Promise.all(jobs);
  assert.deepEqual(order,[0,2,Infinity]);
  assert.equal(frames.length,0);
});

test('a flight prepares its destination without showing it early or blocking the current view', async () => {
  const tiles = [0,1,2,3].map(column => ({column,row:0,bytes:1024,file:column+'.json'}));
  const manifest = {version:3,kind:'city-tiles',origin:[0,0],bbox:[-.01,-.01,.01,.01],tile_size_m:500,tiles};
  const cam = new THREE.PerspectiveCamera(42,1,1,200);
  const goal = {target:{x:1250,y:0,z:250},distance:100,polar:0.01,azimuth:0};
  const here = new THREE.Vector3(250,0,250);
  cam.position.set(250,100,251);
  cam.lookAt(here);
  cam.updateMatrixWorld(true);
  for (const options of [{}, {ordered:true}, {ceilingBytes:1e9}, {budgetBytes:1024}]) {
    let time = 0;
    const prepared = [];
    const manager = createTileManager({manifest,...options,unloadFactor:100,now:()=>time,
      fetchJson:async () => ({version:3,buildings:[]}),
      builder:{async build(){return {group:new THREE.Group(),bytes:1024};},
        buildParent(){throw new Error('unexpected parent');}},
      onPrepared:r => prepared.push([r.key,r.prepared,!!r.displayed])});
    manager.update(cam,here,180,goal);
    await manager.ready();
    await new Promise(resolve=>setTimeout(resolve,0));
    const dest = manager.records.get('2,0');
    assert.deepEqual(manager.wanted().map(r=>r.key),['0,0']);
    assert.ok(prepared.some(([key,ready,shown])=>key==='0,0' && ready && shown));
    assert.equal(!!dest.prepared,!options.ordered && !options.ceilingBytes && !options.budgetBytes);
    assert.ok(!dest.displayed && !dest.wanted);
    manager.update(cam,here,180,null);
    assert.equal(manager.uploadPriority(dest), Infinity);
    if (dest.prepared) {
      time = 7100;
      manager.update(cam,here,180);
      assert.equal(dest.state,'built');
      time = 10100;
      manager.update(cam,here,180);
      assert.equal(dest.state,'idle');
    }
    manager.dispose();
  }
});

test('only uncached leaf data can be transferred to a worker while picking retains features', async () => {
  const tiles = [{column:0,row:0,file:'0.json'}];
  const manifest = {version:3,kind:'city-tiles',origin:[0,0],bbox:[-.01,-.01,.01,.01],tile_size_m:500,tiles};
  const cam = new THREE.PerspectiveCamera(42,1,1,200);
  const target = new THREE.Vector3(250,0,250);
  cam.position.set(250,100,251);
  cam.lookAt(target);
  cam.updateMatrixWorld(true);
  for (const rawCacheBytes of [0,4096]) {
    const data = {version:3,buildings:[{id:'house'}]};
    const buffer = new TextEncoder().encode(JSON.stringify(data)).buffer;
    let input;
    const manager = createTileManager({manifest,rawCacheBytes,builder:{
      acceptsLeafBytes:true, adoptPrefetched:async () => buffer,
      async build(render, {bytes}) {
        input = bytes;
        if (bytes) {
          assert.equal(render, null);
          render = JSON.parse(new TextDecoder().decode(structuredClone(bytes,{transfer:[bytes]})));
        } else assert.deepEqual(render, data);
        return {group:new THREE.Group(),bytes:1024,render};
      },
    }});
    manager.update(cam,target,180);
    await manager.ready();
    assert.equal(input,rawCacheBytes ? null : buffer);
    assert.equal(buffer.byteLength > 0, Boolean(rawCacheBytes));
    assert.deepEqual(manager.records.get('0,0').render, data);
    manager.dispose();
  }
});

test('preview and full walls use the same scan, roads keep their fade, eviction clears the mask', () => {
  const group = new THREE.Group();
  const wall = new THREE.Mesh(new THREE.BoxGeometry(),new THREE.MeshStandardMaterial());
  const road = new THREE.Mesh(new THREE.PlaneGeometry(),new THREE.MeshStandardMaterial());
  group.add(wall,road);
  const state = {state:'built', displayed:true, entry:{column:-2,row:1}, square:[-500,0,0,500],
    result:{group, elevation:()=>17, buildingBatches:[wall]}, fade:{value:new THREE.Vector2(.7,0)}};
  state.rise = startScan(state,500);
  state.rise.progress = .25;
  installFade(group,state);
  setFading(group,state,true);
  const shader={uniforms:{},vertexShader:'#include <project_vertex>',fragmentShader:'#include <clipping_planes_fragment>'};
  wall.material.onBeforeCompile(shader);
  wall.onBeforeRender(null,null,null,wall.geometry,wall.material);
  const map=scanMap([-3,1,4,3]);
  assert.equal(map.update([state]),1);
  assert.ok(map.intersects(-1,0,4));
  assert.ok(!map.intersects(1,0,4));
  assert.deepEqual(shader.uniforms.hlodFade.value.toArray(),[.25,-1]);
  assert.equal(shader.uniforms.scanOrigin.value,17);
  assert.deepEqual([...map.texture.image.data.slice(4,6)],[.25,17]);
  road.onBeforeRender(null,null,null,road.geometry,road.material);
  assert.deepEqual(shader.uniforms.hlodFade.value.toArray(),[.7,0]);
  state.state='idle';
  assert.equal(map.update([]),0);
  assert.equal(map.texture.image.data[4],-1);
  const version=map.texture.version;
  map.update([]);
  assert.equal(map.texture.version,version);
  map.texture.dispose();
});

test('a desktop turn retains a recent tile within its allowance and drops it under pressure', async () => {
  // Skip one column so the first tile leaves the target's mandatory ring.
  const tiles = [0,2].map(column => ({column, row:0, file:column+'.json'}));
  const manifest = {version:3, kind:'city-tiles', origin:[0,0], bbox:[-.01,-.01,.01,.01], tile_size_m:500, tiles};
  for (const [budget, kept] of [[1800,true], [1500,false]]) {
    let now = 0;
    const manager = createTileManager({manifest, now:() => now, unloadFactor:100, keepRecentSelections:true,
      budgetBytes:budget, fetchJson:async () => ({version:3, buildings:[]}),
      builder:{async build() { return {group:new THREE.Group(), bytes:1024}; }}});
    const camera = new THREE.PerspectiveCamera(42,1,1,200);
    async function move(x) {
      const target = new THREE.Vector3(x,0,250);
      camera.position.set(x,90,251);
      camera.lookAt(target);
      camera.updateMatrixWorld(true);
      manager.update(camera, target, 180);
      await manager.ready();
    }
    await move(250);
    now = 100;
    await move(1250);
    now = 4500;
    assert.equal(manager.releaseDue(), !kept);
    await move(1250);
    assert.equal(manager.records.get('0,0').state === 'built', kept);
    now = 6500;
    await move(1250);
    assert.equal(manager.records.get('0,0').state, 'idle');
    assert.equal(manager.records.get('2,0').state, 'built');
  }
});

test('no scanner before preparation, on cancelled work, or in deterministic shots', async () => {
  for (const ordered of [false,true]) {
    const tiles = [0,1,2].map(column=>({column,row:0,file:column+'.json'}));
    const manifest={version:3,kind:'city-tiles',origin:[0,0],bbox:[-.01,-.01,.01,.01],tile_size_m:500,tiles};
    let now=0, finish;
    const manager=createTileManager({manifest, ordered, now:()=>now, unloadFactor:100,
      fetchJson:async()=>({version:3,buildings:[]}),
      builder:{async build(){return {group:new THREE.Group(),buildingBatches:[{}],bytes:1024,dispose(){}};},
        buildParent(){throw new Error('unexpected parent');}},
      prepare: r=>r.entry.column===1 ? new Promise(resolve=>{finish=resolve;}) : undefined});
    manager.setPreview({duration:500, covers:()=>true});
    function move(x) {
      const cam=new THREE.PerspectiveCamera(42,1,1,200);
      cam.position.set(x,90,251);cam.userData.viewportHeight=740;
      const target=new THREE.Vector3(x,0,250);
      cam.lookAt(target);cam.updateMatrixWorld(true);
      manager.update(cam,target,180);
    }
    move(250);
    await manager.ready();
    now=100;
    move(750);
    await new Promise(resolve=>setTimeout(resolve,0));
    const r=manager.records.get('1,0');
    assert.ok(!r.rise && !r.displayed);
    assert.ok(finish);
    finish();
    await manager.ready();
    assert.equal(Boolean(r.rise),!ordered);
    if (!ordered) {
      now=300; manager.tickFades(now);
      assert.equal(r.rise.progress,Math.fround(.4));
      const threshold = r.fade.value.clone();
      move(1250);
      assert.ok(r.fade.value.equals(threshold));
      manager.tickFades(now - .25);
      assert.ok(r.fade.value.equals(threshold));
      assert.equal(r.rise.progress,Math.fround(.4));
      now=450; manager.tickFades(now);
      assert.equal(r.rise.progress,Math.fround(.2));
      const returning = r.fade.value.clone();
      move(750);
      assert.ok(r.fade.value.equals(returning));
      assert.equal(r.rise.progress,Math.fround(.2));
      now=960; manager.tickFades(now);
      assert.ok(!r.rise && !r.fadingOn);
    }
    await manager.ready();
    manager.dispose();
  }
});
