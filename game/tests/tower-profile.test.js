import test from 'node:test';
import assert from 'node:assert/strict';
import {towerMesh} from '../src/massing-profile.js';
import {buildChunk, decodeChunk} from '../src/massing-decode.js';

test('a beacon keeps its marked lantern in both distance layers without a clock face', () => {
  const profile = {centre:[0,0], eaves:[39,41], diameter:10,
    bands:[[8,'aabbdd',[-1,5],[34,2]], [8,'ffeeaa',[34,4],[40,4],[40,0]]], litBands:[1]};
  const mesh = towerMesh(profile);
  assert.equal(mesh.faces.length, 8*6*3);
  assert.equal(mesh.vertices.length, 40);
  for (const layer of [1,3]) {
    const raw = new ArrayBuffer(32+28+4+24+12);
    const v = new DataView(raw);
    new Uint8Array(raw).set([86,84,77,83,1,0,layer]);
    [1,4,2,1].forEach((n,i)=>v.setUint32(16+4*i,n,true));
    new Uint8Array(raw,32).set([4,0,2,0,1,0,255,0]);
    v.setUint16(48,400,true);
    v.setUint16(60,4,true);
    new Int16Array(raw,64,12).set([-10050,-10050,400,-9950,-10050,400,-9950,-9950,400,-10050,-9950,400]);
    const chunk=decodeChunk(raw);
    assert.equal(buildChunk(chunk).vertices,12);
    const {colors,index,vertices}=buildChunk(chunk,{catalog:{origin:[0,0],chunkSize:2000,profiles:[profile]},footFlag:true});
    assert.equal(vertices,40);
    assert.equal(index.length,mesh.faces.length);
    for(let i=0;i<vertices;i++){
      assert.equal(colors[4*i+2]&1,Number(i>=16));
      assert.equal(colors[4*i+3],64|8|(i<8?128:0));
    }
  }
});
