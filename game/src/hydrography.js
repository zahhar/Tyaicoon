import * as THREE from 'three';
import {subdivideTriangle} from './roofs.js';
import {t} from './i18n.js';
import {snowCover} from './christmas/snow-cover.js';

export function pointInRings(x, y, rings) {
  let inside = false;
  for (const ring of rings) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const a = ring[i], b = ring[j], ax = a[0], ay = a[1], bx = b[0], by = b[1];
      if ((ay > y) !== (by > y) && x < (bx-ax)*(y-ay)/(by-ay)+ax) inside = !inside;
    }
  }
  return inside;
}

function segments(points) {
  return points.slice(1).map((b, i) => {
    const a = points[i], dx = b[0]-a[0], dz = b[1]-a[1];
    return {a, b, dx, dz, length: Math.hypot(dx, dz)};
  }).filter(s => s.length > .001);
}

function fractionAlong(x, z, edge) {
  return THREE.MathUtils.clamp(((x-edge.a[0])*edge.dx+(z-edge.a[1])*edge.dz)/edge.length**2, 0, 1);
}

function nearest(x, z, edges) {
  let min = Infinity, hit;
  for (const e of edges) {
    const fraction = fractionAlong(x, z, e);
    const d = (x-e.a[0]-fraction*e.dx)**2 + (z-e.a[1]-fraction*e.dz)**2;
    if (d < min) { min = d; hit = e; }
  }
  return hit;
}

function waterMaterial(style, clock) {
  const material = new THREE.MeshStandardMaterial({color: style?.base ?? '#48574a', side: THREE.DoubleSide,
    roughness: .47, metalness: .06});
  material.userData.snow = 0;  // open water takes no Christmas snow (christmas/snow-cover.js)
  material.onBeforeCompile = shader => {
    shader.uniforms.waterTime = clock;
    shader.uniforms.skyTint = {value: new THREE.Color(style?.sky ?? '#82969a')};
    shader.uniforms.glint = {value: style?.glint ?? .12};
    shader.uniforms.uSnowCover = snowCover;
    shader.vertexShader = 'attribute vec2 current; varying vec2 waterPoint; varying vec2 drift;\n' +
      shader.vertexShader.replace('#include <begin_vertex>', '#include <begin_vertex>\nwaterPoint=position.xz; drift=current;');
    shader.fragmentShader = `uniform float waterTime, glint, uSnowCover;
      uniform vec3 skyTint;
      varying vec2 waterPoint, drift;
      float hashPoint(vec2 v) { return fract(sin(dot(mod(v,193.),vec2(57.17,113.51)))*4375.13); }
      float noiseAt(vec2 p) {
        vec2 i=floor(p),u=fract(p); u=u*u*(3.-2.*u);
        return mix(mix(hashPoint(i),hashPoint(i+vec2(1,0)),u.x),
                   mix(hashPoint(i+vec2(0,1)),hashPoint(i+vec2(1)),u.x),u.y);
      }
      float waves(vec2 p, float t) {
        p+=2.8*vec2(noiseAt(p*.28),noiseAt(p*.22+18.));
        return .72*sin(p.x*2.9+p.y*4.2+t+3.*noiseAt(p*.63))+
               .28*sin(p.x*5.7-p.y*4.1+t*.74+2.*noiseAt(p*.92));      }\n` + shader.fragmentShader.replace('#include <color_fragment>', `#include <color_fragment>
        float t=waterTime, cycle=mod(t,16.), blend=abs(cycle-8.)/8.;
        float stillness=1.-clamp(length(drift),0.,1.);
        float w=mix(waves(waterPoint-drift*cycle*.80,t*.44*stillness),
                    waves(waterPoint-drift*mod(cycle+8.,16.)*.80,t*.44*stillness),blend);
        float detail=1.-smoothstep(.2,2.,max(fwidth(waterPoint.x),fwidth(waterPoint.y)));
        float fresnel=pow(1.-abs(dot(normalize(vViewPosition),mat3(viewMatrix)*vec3(0.,1.,0.))),2.);
        float reflection=.12+fresnel*(.20+.32*noiseAt(waterPoint*.073));
        diffuseColor.rgb=mix(diffuseColor.rgb,skyTint,reflection);
        // Christmas mode: loose floes of ice drift on the water (christmas/snow-cover.js shares the amount)
        float floe=smoothstep(.62,.70,.7*noiseAt(waterPoint*.045+7.)+.3*noiseAt(waterPoint*.19))*uSnowCover;
        diffuseColor.rgb*=1.+w*(.045+.095*(1.-stillness))*detail*(1.-floe);
        diffuseColor.rgb=mix(diffuseColor.rgb,vec3(.80,.87,.92),floe*.88);
      `).replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        float strength=(1.-.72*stillness)*detail*(1.-floe);
        vec3 waveNormal=normalize(mat3(viewMatrix)*vec3(-.065*w*strength,1.,.05*sin(w*2.7)*strength));
        normal=waveNormal;
      `).replace('#include <opaque_fragment>', `outgoingLight+=glint*strength*pow(max(w,0.),5.)*reflectedLight.directDiffuse;
        #include <opaque_fragment>`);
  };
  return material;
}

function catamaran() {
  const boat = new THREE.Group();
  function box(w,h,l,x,y,z,color) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w,h,l), new THREE.MeshStandardMaterial({color, roughness:.48}));
    mesh.position.set(x,y,z); boat.add(mesh);
  }
  for (const x of [-1.55,1.55]) {
    const hull = new THREE.Mesh(new THREE.SphereGeometry(1,20,10), new THREE.MeshStandardMaterial({color:'#344948'}));
    hull.scale.set(.6,.65,6.6); hull.position.set(x,.22,0); boat.add(hull);
  }
  box(4.4,.28,11.8,0,.76,0,'#e1ded1');
  box(3.8,1.48,8.8,0,1.61,-.3,'#334e56');
  for (const z of [-4.6,-2.5,0,2.4,4.0]) for (const x of [-1.92,1.92]) box(.09,1.5,.1,x,1.61,z,'#d9dfd9');
  box(4.45,.19,10.8,0,2.45,-.2,'#d8dfdf');
  for (const z of [-3.6,-1.2,1.2,3.6]) box(3.65,.06,2.15,0,2.57,z,'#273b50');
  return boat;
}

// The water of a hydrography layer, built step by step: yields between pieces of work, returns the installed water.
// `ground(x, z)`: terrain heights the banks and surfaces are built on (the viewer's model at the time of the call).
function* waterSteps(layer, model, scene, datum, summer, fixedFrame, ground, provisional) {
  if (layer?.version !== 1) return null;
  // Surface heights read `ground` while the water is built and the live model afterwards (boats, heightAt).
  let building = true;
  const terrain = (x, z) => building ? ground(x, z) : model.elevation(x, z);
  const records = layer.features.filter(f => !f.properties.underground);
  const surfaces = [], pickable = [], time = {value:0}, materials = new Map(), boats = [];
  const banks = [];
  const channels = records.filter(f => f.properties.role === 'channel').map(f => ({
    f, edges: segments(f.geometry.coordinates.map(model.project)),
  }));
  function makeSurface(f, coords, currents) {
    if (!coords.length) return;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(coords,3));
    geometry.setAttribute('current',new THREE.Float32BufferAttribute(currents,2));
    geometry.computeVertexNormals();
    const key = layer.appearance?.[f.properties.name] ? f.properties.name : '';
    if (!materials.has(key)) materials.set(key, waterMaterial(layer.appearance?.[key],time));
    const mesh = new THREE.Mesh(geometry,materials.get(key));
    mesh.receiveShadow = true;
    mesh.userData.feature = f; scene.add(mesh); pickable.push(mesh);
  }
  for (const f of records.filter(f => f.properties.role === 'surface')) {
    const rings = f.geometry.coordinates.map(r => r.map(model.project));
    const level = f.properties.level;
    // A winding reach can follow its downstream grade while keeping each cross-section level.
    // Profile points carry absolute elevations in the same datum as a water plane.
    const profile = segments((level?.profile ?? []).map(([lon, lat, elevation]) =>
      [...model.project([lon, lat]), elevation - datum]));
    const planeOrigin = level?.origin ? model.project(level.origin) : null;
    const height = (x, z) => {
      if (profile.length) {
        const edge = nearest(x, z, profile);
        return THREE.MathUtils.lerp(edge.a[2], edge.b[2], fractionAlong(x, z, edge));
      }
      if (!planeOrigin) return terrain(x, z) + .22;
      const [ox, oz] = planeOrigin;
      return level.elevation - datum + (x-ox)*level.east - (z-oz)*level.north;
    };
    surfaces.push({rings, height, bankApron: profile.length > 0});
    // Close the vertical face between the locally horizontal water and the shoreline cut in the terrain.
    for (const ring of rings) for (const edge of segments(ring)) {
      // A clipped river may meet lower terrain beyond the detailed surface.
      // Continue the existing vertical face beneath long, axis-aligned cuts
      // so a low camera cannot see the background under the water.
      const cut = f.properties.waterType === 'river' && edge.length > 18 &&
        (Math.abs(edge.dx) < .001 || Math.abs(edge.dz) < .001);
      const depth = cut ? 10 : .75;
      const steps=Math.ceil(edge.length/3);
      yield;
      for (let i=0;i<steps;i++) {
        const a=[edge.a[0]+edge.dx*i/steps,edge.a[1]+edge.dz*i/steps];
        const b=[edge.a[0]+edge.dx*(i+1)/steps,edge.a[1]+edge.dz*(i+1)/steps];
        const bottom=p=>[p[0],Math.min(height(...p),ground(...p))-depth,p[1]];
        // Tile skirts close high shores. While the base loads, a remote height can belong
        // to an unrelated hill. Keep the temporary lip just above the water surface.
        const top=p=>[p[0],(provisional ? height(...p) : Math.max(height(...p),ground(...p)))+.10,p[1]];
        banks.push(...bottom(a),...top(a),...bottom(b),...bottom(b),...top(a),...top(b));
      }
    }
    const axes = channels.filter(({f:c}) => f.properties.channelIds?.includes(c.properties.hydroId));
    const shape = new THREE.Shape(rings[0].map(([x,z]) => new THREE.Vector2(x,-z)));
    shape.holes = rings.slice(1).map(r => new THREE.Path(r.map(([x,z])=>new THREE.Vector2(x,-z))));
    const flat = new THREE.ShapeGeometry(shape), pos = flat.attributes.position;
    const coords = [], currents = [], edges = axes.flatMap(({f:c,edges}) => edges.map(e => ({...e, flow:c.properties.flow})));
    for (let i=0;i<flat.index.count;i+=3) {
      yield;
      const tri = [0,1,2].map(j=>new THREE.Vector2().fromBufferAttribute(pos,flat.index.getX(i+j)));
      // A plane survives coarse triangulation. A profiled reach needs samples around bends.
      subdivideTriangle(...tri, profile.length ? 12 : edges.length ? 55 : Infinity, (...points)=>{
        for (const {x,y} of points) {
          const e = nearest(x,-y,edges), sign = e?.flow === 'downstream' ? 1 : e?.flow === 'reverse' ? -1 : 0;
          coords.push(x,height(x,-y),-y); currents.push(sign ? sign*e.dx/e.length : 0,sign ? sign*e.dz/e.length : 0);
        }
      });
    }
    flat.dispose(); makeSurface(f,coords,currents);
  }
  if (banks.length) {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position',new THREE.Float32BufferAttribute(banks,3));
    geometry.computeVertexNormals();
    const bank = new THREE.Mesh(geometry,new THREE.MeshStandardMaterial({color:'#726c54',side:THREE.DoubleSide}));
    bank.receiveShadow=true; scene.add(bank);
  }
  function wetAt(x,z) { return surfaces.find(s => pointInRings(x,z,s.rings)); }
  for (const {f,edges} of channels) {
    const coords = [], currents = [];
    const radius = (f.properties.width_m ?? ({river:6,canal:4,stream:1.6}[f.properties.waterType] ?? 1))*.5;
    const sides = [edges[0], ...edges].filter(Boolean).map((edge,i)=>{
      const next = edges[Math.min(i,edges.length-1)];
      const a=new THREE.Vector2(-edge.dz,edge.dx).normalize(), b=new THREE.Vector2(-next.dz,next.dx).normalize();
      const miter = a.clone().add(b).normalize();
      return miter.multiplyScalar(radius/Math.max(.5,miter.dot(a)));
    });
    for (const [j,e] of edges.entries()) {
      yield;
      const count = Math.ceil(e.length/3);
      const sign = f.properties.flow === 'downstream' ? 1 : f.properties.flow === 'reverse' ? -1 : 0;
      for (let i=0;i<count;i++) {
        const at = u=>{
          const x=e.a[0]+e.dx*u, z=e.a[1]+e.dz*u, offset=sides[j].clone().lerp(sides[j+1],u);
          return [[x+offset.x,z+offset.y],[x-offset.x,z-offset.y]];
        };
        if (wetAt(e.a[0]+e.dx*(i+.5)/count,e.a[1]+e.dz*(i+.5)/count)) continue;
        const [al,ar]=at(i/count), [bl,br]=at((i+1)/count);
        for (const [x,z] of [al,bl,ar,ar,bl,br]) {
          coords.push(x,ground(x,z)+.2,z); currents.push(sign*e.dx/e.length,sign*e.dz/e.length);
        }
      }
    }
    makeSurface(f,coords,currents);
  }
  const routes = records.filter(f=>f.properties.role==='route').map(f=>({f,edges:segments(f.geometry.coordinates.map(model.project))}));
  const routeEdges = routes.flatMap(r=>r.edges);
  const piers = records.filter(f=>f.properties.role==='pier');
  for (const f of piers) {
    const [x,z] = model.project(f.geometry.coordinates), e = nearest(x,z,routeEdges);
    const dock = new THREE.Mesh(new THREE.BoxGeometry(2.4,.55,10), new THREE.MeshStandardMaterial({color:'#857e6a'}));
    dock.position.set(x,(wetAt(x,z)?.height(x,z) ?? ground(x,z))+.3,z);
    if (e) dock.rotation.y = Math.atan2(e.dx,e.dz);
    dock.userData.feature = f; scene.add(dock); pickable.push(dock);
  }
  const boundsMeshes = [...pickable];
  for (const route of routes.filter(r=>summer && r.edges.length)) {
    const boat = catamaran(), edges = route.edges;
    let length=0;
    for (const e of edges) { e.start=length; length+=e.length; }
    scene.add(boat);
    boat.userData.inspectMoving = () => ({read:() => boat.visible ? {
      id:'ferry-'+route.f.id,properties:{kind:'ferry',name:route.f.properties.name || t('Passenger ferry'),
        // "Route" keeps its English key: the details read the route from it (main.js). The other labels are the interface's language.
        inspectionRows:{Route:route.f.properties.name,[t('Scenario date')]:layer.scenarioDate,[t('Evidence')]:t('Modeled seasonal service')}}} : null});
    boat.traverse(o=>{if(o.isMesh) { o.userData.feature=route.f; boundsMeshes.push(o); }});
    boats.push({boat,edges,length,service:route.f.properties});
  }
  let previous=-Infinity, elapsed=0;
  const bounds = new THREE.Box3();
  for (const mesh of boundsMeshes) bounds.expandByObject(mesh);
  const frustum = new THREE.Frustum(), matrix = new THREE.Matrix4();
  building = false;
  return {pickable, surfaces, heightAt: (x, z) => wetAt(x, z)?.height(x, z), tick(ms,camera) {
    if (!pickable.length || ms-previous<40) return false;
    const dt = Number.isFinite(previous) ? Math.min((ms-previous)/1000,.25) : 0;
    previous=ms;
    frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse));
    if (!frustum.intersectsBox(bounds)) return false;
    if (!fixedFrame) elapsed+=dt;
    time.value=elapsed;
    for (const {boat,edges,length,service} of boats) {
      const total=service.routeLengthM ?? length;
      const distance=((service.startM ?? length*.46)+elapsed*2.7)%(total*2), outbound=distance<=total;
      const chainage=outbound ? distance : 2*total-distance;
      const fraction=(chainage-(service.fromM ?? 0))/((service.toM ?? length)-(service.fromM ?? 0));
      boat.visible=fraction>=0 && fraction<=1;
      if (!boat.visible) continue;
      const along=fraction*length;
      const e=edges.find(e=>e.start+e.length>=along) ?? edges.at(-1), u=(along-e.start)/e.length;
      const x=e.a[0]+u*e.dx,z=e.a[1]+u*e.dz;
      boat.position.set(x,wetAt(x,z)?.height(x,z) ?? model.elevation(x,z),z);
      boat.rotation.y=Math.atan2(e.dx,e.dz)+(outbound ? 0 : Math.PI);
    }
    return !fixedFrame;
  }};
}

// Installs the water at once (the generator run to the end).
export function installWater(layer, model, scene, datum, summer, fixedFrame = false, {provisional = false} = {}) {
  const steps = waterSteps(layer, model, scene, datum, summer, fixedFrame, (x, z) => model.elevation(x, z), provisional);
  for (;;) { const step = steps.next(); if (step.done) return step.value; }
}

// The same water built in slices of about `sliceMs` of main-thread time, awaiting `pause()` between slices, so
// building it costs no long task (docs/MUNICIPAL.md R8). `ground` should not change while it runs (the viewer
// passes a snapshot of the terrain loaded when it starts), so the result is the one installWater would build.
export async function installWaterSliced(layer, model, scene, datum, summer, fixedFrame = false,
  {ground = (x, z) => model.elevation(x, z), provisional = false, pause = () => new Promise(resolve => setTimeout(resolve, 0)), sliceMs = 8} = {}) {
  const steps = waterSteps(layer, model, scene, datum, summer, fixedFrame, ground, provisional);
  let slice = performance.now();
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() - slice > sliceMs) {
      await pause();
      slice = performance.now();
    }
  }
}

// A tile's own bank (REPORT.md section 35): the water and its bank walls follow the terrain loaded when the water was
// built, while a detailed tile's ground (municipal LiDAR) can stand several metres above that water inside and along
// the river (7–9 m on the example river). The tile's ground over the water is cut away (land-cover.js, submerged),
// so the camera looked through the cut, under the far bank's lip, at the sky: a white band along the bank. Where
// the tile's ground stands above the water at a shoreline, a wet-bank wall from just under the water up to the
// tile's ground closes it. Built from the tile's own heights and kept in the tile's group, so it goes with the tile.
export const WET_BANK_COLOR = '#5b5646';
const SKIRT_STEP_M = 3, SKIRT_MIN_RISE_M = 0.05;
const BANK_APRON_M = 1;
const bankOffsets = new WeakMap();

// The raster shore cut can extend by a texel beyond the vector shoreline. Join the wall
// to the sampled ground across that strip. Miter the offset at shoreline corners.
function apronOffsets(ring, hole) {
  if (bankOffsets.has(ring)) return bankOffsets.get(ring);
  const edges = segments(ring);
  if (edges.length !== ring.length - 1) return null;
  const [ox, oz] = ring[0];
  const area = edges.reduce((sum, {a, b}) =>
    sum + (a[0] - ox)*(b[1] - oz) - (b[0] - ox)*(a[1] - oz), 0);
  const shore = Math.sign(area) * (hole ? -1 : 1);
  const normals = edges.map(({dx, dz, length}) => new THREE.Vector2(dz, -dx).multiplyScalar(shore / length));
  const offsets = normals.map((normal, index) => {
    const miter = normal.clone().add(normals[(index + normals.length - 1) % normals.length]).normalize();
    return miter.multiplyScalar(BANK_APRON_M / Math.max(.5, miter.dot(normal)));
  });
  offsets.push(offsets[0]);
  bankOffsets.set(ring, offsets);
  return offsets;
}

let skirtMaterial = null;
export function tileBankSkirt(surfaces, square, elevation, origin = [0, 0]) {
  if (!surfaces?.length || !elevation) return null;
  const [x0, z0, x1, z1] = square;
  const inside = (x, z) => x >= x0 && x < x1 && z >= z0 && z < z1;
  const positions = [];
  for (const {rings, height, bankApron} of surfaces) {
    for (const [ringIndex, ring] of rings.entries()) {
      const offsets = bankApron && ring.length >= 4 ? apronOffsets(ring, ringIndex > 0) : null;
      for (let i = 1; i < ring.length; i++) {
        const a = ring[i - 1], b = ring[i];
        if (Math.max(a[0], b[0]) < x0 || Math.min(a[0], b[0]) > x1 || Math.max(a[1], b[1]) < z0 || Math.min(a[1], b[1]) > z1) continue;
        const dx = b[0] - a[0], dz = b[1] - a[1], steps = Math.max(1, Math.ceil(Math.hypot(dx, dz) / SKIRT_STEP_M));
        for (let k = 0; k < steps; k++) {
          const p = [a[0] + dx * k / steps, a[1] + dz * k / steps], q = [a[0] + dx * (k + 1) / steps, a[1] + dz * (k + 1) / steps];
          if (!inside((p[0] + q[0]) / 2, (p[1] + q[1]) / 2)) continue;
          const gp = elevation(...p), gq = elevation(...q), wp = height(...p), wq = height(...q);
          if (!(Number.isFinite(gp) && Number.isFinite(gq) && Number.isFinite(wp) && Number.isFinite(wq))) continue;
          if (!offsets && Math.max(gp - wp, gq - wq) < SKIRT_MIN_RISE_M) continue;
          const bottom = (x, z, w) => [x - origin[0], w - 0.75, z - origin[1]];
          const top = (x, z, g, w) => [x - origin[0], Math.max(g, w) + 0.05, z - origin[1]];
          const ap = bottom(p[0], p[1], wp), bq = bottom(q[0], q[1], wq), tp = top(p[0], p[1], gp, wp), tq = top(q[0], q[1], gq, wq);
          positions.push(...ap, ...tp, ...bq, ...bq, ...tp, ...tq);
          if (offsets) {
            const offset = (point, fraction) => {
              const {x, y} = offsets[i - 1].clone().lerp(offsets[i], fraction);
              return [point[0] + x, point[1] + y];
            };
            const outerP = offset(p, k / steps), outerQ = offset(q, (k + 1) / steps);
            const gOuterP = elevation(...outerP), gOuterQ = elevation(...outerQ);
            if (!(Number.isFinite(gOuterP) && Number.isFinite(gOuterQ))) continue;
            // Some terrain samples sit on the bed. Extend below ground past
            // the mask edge here too, or the sky shows through at low banks.
            const land = (point, groundHeight) => [point[0] - origin[0], groundHeight + .05, point[1] - origin[1]];
            positions.push(...tp, ...land(outerP, gOuterP), ...tq, ...land(outerP, gOuterP), ...land(outerQ, gOuterQ), ...tq);
          }
        }
      }
    }
  }
  if (!positions.length) return null;
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  skirtMaterial ??= new THREE.MeshStandardMaterial({color: WET_BANK_COLOR, roughness: 0.92, side: THREE.DoubleSide});
  const mesh = new THREE.Mesh(geometry, skirtMaterial);
  mesh.name = 'Tile bank';
  mesh.receiveShadow = true;
  return mesh;
}
