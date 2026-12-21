import assert from 'node:assert/strict';
import test from 'node:test';
import * as THREE from 'three';
import {setNightLook} from '../src/building-light.js';
import {installArchitecturalLight, assembleLandmark, landmarkMaterial, setLandmarkHighlight, LANDMARK_HIGHLIGHT_EMISSIVE} from '../src/architecture.js';

// The shell material builds a canvas texture; Node has no DOM, so provide a minimal canvas.
globalThis.document ??= {
  createElement: () => ({width: 0, height: 0, getContext: () => new Proxy({}, {get: () => () => {}, set: () => true})}),
};
const {shellMaterial, frontageMaterial} = await import('../src/roof-plans.js');

const project = ([x, z]) => [x, z];
const spec = (target, origin) => ({target, origin, parts: [
  {kind: 'box', size: [4, 6, 4], center: [0, 3, 0], color: '#a05040'},
  {kind: 'cylinder', top: 1, bottom: 1.5, height: 3, sides: 8, center: [0, 7.5, 0], color: '#406080'},
]});

test('two landmarks share one material with unchanged parameters', () => {
  const a = assembleLandmark(spec('a', [0, 0]), project, () => 0);
  const b = assembleLandmark(spec('b', [20, 5]), project, () => 2);
  assert.equal(a.material, b.material);
  assert.equal(a.material, landmarkMaterial());
  assert.ok(a.material instanceof THREE.MeshStandardMaterial);
  assert.equal(a.material.vertexColors, true);
  assert.equal(a.material.roughness, 0.78);
  assert.equal(a.material.side, THREE.DoubleSide);
  assert.equal(a.material.emissive.getHex(), 0);
});

test('highlight swaps the selected mesh to a shared clone and restores the original', () => {
  const a = assembleLandmark(spec('a', [0, 0]), project, () => 0);
  const b = assembleLandmark(spec('b', [20, 5]), project, () => 0);
  const base = a.material;
  setLandmarkHighlight(a, true);
  assert.notEqual(a.material, base);
  assert.equal(a.material.emissive.getHex(), LANDMARK_HIGHLIGHT_EMISSIVE);
  assert.equal(LANDMARK_HIGHLIGHT_EMISSIVE, 0x1a2924);
  assert.equal(a.material.roughness, base.roughness);
  assert.equal(a.material.vertexColors, base.vertexColors);
  assert.equal(a.material.side, base.side);
  assert.equal(b.material, base, 'other landmarks keep the shared material');
  assert.equal(base.emissive.getHex(), 0, 'the shared material is never tinted');
  setLandmarkHighlight(a, true);
  assert.equal(a.material.emissive.getHex(), LANDMARK_HIGHLIGHT_EMISSIVE, 'double highlight is idempotent');
  const highlight = a.material;
  setLandmarkHighlight(b, true);
  assert.equal(b.material, highlight, 'one highlight clone per base material');
  setLandmarkHighlight(a, false);
  setLandmarkHighlight(b, false);
  assert.equal(a.material, base);
  assert.equal(b.material, base);
  assert.equal(a.userData.unhighlightedMaterial, undefined);
  setLandmarkHighlight(a, false);
  assert.equal(a.material, base, 'unhighlighting an unselected mesh is a no-op');
});

test('overlay shells share one material per roof finish and keep body colour in vertices', () => {
  assert.equal(shellMaterial('metal'), shellMaterial('metal'));
  assert.notEqual(shellMaterial('metal'), shellMaterial('felt'));
  const shell = body => {
    const g = new THREE.BoxGeometry(4, 4, 4).toNonIndexed();
    return {g, m: frontageMaterial(g, body, null, {roof_shape: 'gabled'}, project)};
  };
  const red = shell('#aa3322'), blue = shell('#2233aa');
  assert.equal(red.m, blue.m, 'different body colours share the shell material');
  assert.equal(red.m, shellMaterial('metal'));
  assert.equal(red.m.roughness, 0.88);
  assert.equal(red.m.vertexColors, true);
  assert.equal(red.m.side, THREE.DoubleSide);
  assert.notDeepEqual([...red.g.attributes.color.array], [...blue.g.attributes.color.array]);
  const shellMesh = new THREE.Mesh(red.g, red.m);
  setLandmarkHighlight(shellMesh, true);
  assert.equal(shellMesh.material.map, red.m.map, 'shell highlight keeps the roof texture');
  assert.equal(shellMesh.material.emissive.getHex(), LANDMARK_HIGHLIGHT_EMISSIVE);
  assert.equal(red.m.emissive.getHex(), 0);
  setLandmarkHighlight(shellMesh, false);
  assert.equal(shellMesh.material, red.m);
});

test('curtain lights stay on specified wall finishes and leave roof, trim and existing light roles intact',()=>{
  const glass='#506070', ribbon='#304050', trim='#909090';
  const model=assembleLandmark({target:'studio',origin:[0,0],parts:
    [glass,ribbon,trim,glass].map((color,i)=>({kind:'box',size:[3,7,3],center:[5*i,3.5,0],color,
      ...(i===3?{illumination:'warm wash'}:{})}))},project,()=>0);
  const city={workplaces:{studio:{glass:[glass],bands:[ribbon],storey_m:3.5}},
    profiles:{office:{weekday:Array(24).fill(.6),lit_by_floor:true}}};
  setNightLook({window_profiles:city});
  try {
    installArchitecturalLight(model,{id:'studio',properties:{buildingLight:{profile:'office'}}});
    const {position,normal,nightSurface}=model.geometry.attributes;
    const seen=new Set();
    for(let i=0;i<position.count;i++){
      const part=Math.round(position.getX(i)/5);
      const role=nightSurface.getX(i);
      if(part===3)assert.equal(role,3);
      else if(Math.abs(normal.getY(i))>.5 || part===2)assert.equal(role,0);
      else {
        assert.equal(role,part===0?8:9);
        assert.equal(nightSurface.getZ(i),position.getY(i)/3.5);
      }
      seen.add(role);
    }
    assert.deepEqual(seen,new Set([0,3,8,9]));
  } finally {setNightLook();}
});

test('a steady observation deck does not light the matching finish at street level',()=>{
  const color='#334455';
  const model=assembleLandmark({target:'spire',origin:[0,0],parts:
    [2,42].map(y=>({kind:'box',size:[3,4,3],center:[0,y,0],color}))},project,()=>0);
  setNightLook({window_profiles:{profiles:{public:{weekday:Array(24).fill(.25)}}, steadyLights:{spire:{[color]:{min_m:38,max_m:46,tint:'#ff7700'}}}}});
  try {
    installArchitecturalLight(model,{id:'spire',properties:{buildingLight:{profile:'public'}}});
    const {position,normal,nightSurface}=model.geometry.attributes;
    for(let i=0;i<position.count;i++){
      const lit=position.getY(i)>20 && normal.getY(i)<.6;
      assert.equal(nightSurface.getX(i),lit?10:0);
      if(lit) assert.equal(nightSurface.getY(i),1);
    }
  } finally {setNightLook();}
});
