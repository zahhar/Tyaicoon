import * as T from 'three';
import {miniature, miniatureTemplate} from './miniature.js';
import {registerWarmup} from '../warmup.js';
import {createCollection} from './collection.js';
import {visibleObject} from '../object-inspection.js';

export function installSecrets({profile, model, scene, camera, canvas, streaming, hud, reducedMotion, render}) {
  registerWarmup('discovery miniatures', miniatureTemplate);
  const collection=createCollection(profile,hud);
  const frame=streaming.sceneFrame;
  const nearby=new Map(), buckets=new Map(), cache=new Map();
  const size=frame.tileSize;
  for (const entry of profile.items) {
    const [lon,lat,yaw=0,height=0,scale=1]=entry.site;
    const [x,z]=model.project([lon,lat]);
    const [a,b]=frame.city.project([lon,lat]);
    const key=Math.floor(a/size)+','+Math.floor(b/size);
    if (!buckets.has(key)) buckets.set(key,[]);
    buckets.get(key).push({entry,x,z,yaw,height,scale,key});
  }
  let playing=null, started=0, lastColumn, lastRow;
  const candidates=[];
  const radius=Math.ceil(760/size);
  function show(site) {
    if (!cache.has(site.entry.id)) {
      cache.set(site.entry.id,null);
      site.entry.load().then(recipe=>{cache.set(site.entry.id,recipe);render();})
        .catch(error=>{console.warn('Could not load a discovery',error);});
    }
    const recipe=cache.get(site.entry.id);
    if (!recipe) return;
    const prop=miniature(recipe);
    prop.root.scale.setScalar(site.scale);
    prop.root.rotation.y=site.yaw*Math.PI/180;
    prop.root.position.set(site.x,model.elevation(site.x,site.z)+site.height,site.z);
    prop.site=site;
    prop.light(document.body.dataset.night==='1');
    prop.root.userData.discovery=true;
    scene.add(prop.root);
    nearby.set(site,prop);
  }
  function update(target,hidden) {
    const distance=camera.position.distanceTo(target);
    const col=Math.floor((target.x+frame.center[0])/size);
    const row=Math.floor((target.z+frame.center[1])/size);
    if (col!==lastColumn || row!==lastRow) {
      candidates.length=0;
      for (let i=col-radius;i<=col+radius;i++) for (let j=row-radius;j<=row+radius;j++) {
        const sites=buckets.get(i+','+j);
        if (sites) candidates.push(...sites);
      }
      lastColumn=col;lastRow=row;
    }
    const eligible=s=> !hidden && distance < (s.entry.range ?? 480) &&
      (s.x-target.x)**2+(s.z-target.z)**2 < 760**2 && streaming.manager.records.get(s.key)?.displayed;
    for (const [site,prop] of nearby) {
      if (eligible(site)) {
        prop.light(document.body.dataset.night==='1');
        continue;
      }
      if (playing===prop) playing=null;
      prop.dispose();
      nearby.delete(site);
    }
    if (hidden || distance>760) return;
    for (const site of candidates) if (!nearby.has(site) && eligible(site)) show(site);
  }

  // Only test rays on a deliberate pick. Check the same ray for intervening city geometry,
  // including when the touch falls just outside the prop.
  const ray=new T.Raycaster(), point=new T.Vector2();
  const offsets=[[0,0],[1,0],[-1,0],[0,1],[0,-1],[.7,.7],[-.7,.7],[.7,-.7],[-.7,-.7]];
  function pick(position,padding,chosen) {
    if (!nearby.size) return false;
    const rect=canvas.getBoundingClientRect();
    for (const [dx,dy] of offsets) {
      if ((dx||dy) && (!padding || (chosen?.type && !chosen.ground))) break;
      point.set(position.x+dx*2*padding/rect.width,position.y+dy*2*padding/rect.height);
      ray.setFromCamera(point,camera);
      let nearest=null, prop=null;
      for (const candidate of nearby.values()) {
        const hit=ray.intersectObject(candidate.root,true).find(h=>visibleObject(h.object));
        if (hit && (!nearest || hit.distance<nearest.distance)) {nearest=hit;prop=candidate;}
      }
      if (!prop) continue;
      if (chosen?.hit && !dx && !dy && chosen.hit.distance+.12<nearest.distance) continue;
      const front=ray.intersectObjects(model.selectables.filter(visibleObject),false)[0];
      if (front && front.distance+.12<nearest.distance) continue;
      const tree=model.pickVegetation?.(ray);
      if (tree && tree.distance+.12<nearest.distance) continue;
      playing?.pose(0);
      if (!reducedMotion) {playing=prop;started=performance.now();}
      collection.found(prop.site.entry);
      render();
      return true;
    }
    return false;
  }
  function animate(now) {
    if (!playing) return false;
    const t=Math.max(0,(now-started)/2400);
    playing.pose(t>=1?0:t);
    if (t>=1) playing=null;
    return true;
  }
  return {update,pick,animate};
}
