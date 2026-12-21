import * as THREE from 'three';
import {pointInRings as polygonContains} from './hydrography.js';
import {fountainWater} from './fountain-water.js';

const basinMaterials = {
  granite: '#777873', limestone: '#c4bca7', concrete: '#918f88', brick: '#8a6655',
  steel: '#555e60', stone: '#8b897f', 'pink granite': '#a56e6e', default: '#8b897f',
};

function polygonList(geometry) {
  if (geometry?.type === 'Polygon') return [geometry.coordinates];
  if (geometry?.type === 'MultiPolygon') return geometry.coordinates;
  return [];
}

function pointList(geometry) {
  if (geometry?.type === 'Point') return [geometry.coordinates];
  if (geometry?.type === 'MultiPoint') return geometry.coordinates;
  return [];
}

function boundsOf(points) {
  return points.reduce((b, [x, z]) => ({minX: Math.min(b.minX, x), maxX: Math.max(b.maxX, x),
    minZ: Math.min(b.minZ, z), maxZ: Math.max(b.maxZ, z)}),
  {minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity});
}

function quadrilateralGrid(record, rows, columns, margin = .04) {
  const ring = record.rings?.[0]?.[0];
  if (!ring || ring.length !== 5) return null;
  const p = ring.slice(0, 4), length = (a, b) => Math.hypot(b[0] - a[0], b[1] - a[1]);
  const d = p.map((a, i) => length(a, p[(i + 1) % 4]));
  const axis = d[0] + d[2] >= d[1] + d[3] ? 0 : 1;
  const lerp = (a, b, t) => [THREE.MathUtils.lerp(a[0], b[0], t), THREE.MathUtils.lerp(a[1], b[1], t)];
  const points = [];
  for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
    const u = margin + (1 - 2 * margin) * (columns === 1 ? .5 : column / (columns - 1));
    const v = margin + (1 - 2 * margin) * (rows === 1 ? .5 : row / (rows - 1));
    const across = axis === 0 ? [lerp(p[0], p[1], u), lerp(p[3], p[2], u)]
      : [lerp(p[0], p[3], u), lerp(p[1], p[2], u)];
    points.push(lerp(across[0], across[1], v));
  }
  return points;
}

function addMesh(root, geometry, material, feature, pickable, y) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.y = y;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.userData.feature = feature;
  root.add(mesh);
  pickable.push(mesh);
  return mesh;
}

function addFamilyStonework(record, pickable, summer, model, materials) {
  const {feature, root, bounds} = record;
  const {family, render = {}, basin_material: basinMaterial} = feature.properties;
  const width = bounds.maxX - bounds.minX, depth = bounds.maxZ - bounds.minZ;
  if (family === 'tiered_bowl' || family === 'sculptural_fountain') {
    const stone = new THREE.MeshStandardMaterial({color: basinMaterials[basinMaterial] ?? '#95766d', roughness: .63});
    const radius = THREE.MathUtils.clamp(Math.min(width, depth) * .19, .45, 3.8);
    addMesh(root, new THREE.CylinderGeometry(.39, .52, 1.04, 18), stone, feature, pickable, .92);
    const profile = [[.38,1.35],[radius*.62,1.42],[radius*.95,1.55],[radius,1.66],
      [radius*.92,1.68],[radius*.8,1.59],[.04,1.54]].map(p => new THREE.Vector2(...p));
    addMesh(root, new THREE.LatheGeometry(profile, 36), stone, feature, pickable, 0);
    const bowlWater = addMesh(root,new THREE.CylinderGeometry(radius*.89,radius*.89,.035,32),
      materials.pool,feature,pickable,1.635);
    bowlWater.visible = summer;
    if (family === 'sculptural_fountain') {
      addMesh(root, new THREE.SphereGeometry(.38, 10, 7), stone, feature, pickable, 2.15).scale.set(.72, 1.5, .72);
    }
  }
  if (family === 'stepped_cascade' || family === 'artificial_waterfall') {
    const [x,z] = record.center;
    const axis = render.cascade_axis?.map(model.project) ?? [[x-width*.3,z+depth*.20],[x+width*.3,z-depth*.20]];
    if (model.elevation(...axis[0]) < model.elevation(...axis[1])) axis.reverse();
    const [start,end] = axis;
    const length = Math.hypot(end[0]-start[0],end[1]-start[1]);
    if (length < .1) return;
    const ux = (end[0]-start[0])/length, uz = (end[1]-start[1])/length;
    const steps = 4, run = length/steps;
    const widthM = render.channel_width_m ?? Math.min(4, width*.4, depth*.4);
    const stone = new THREE.MeshStandardMaterial({color: basinMaterials[basinMaterial] ?? '#936c64', roughness: .75});
    const local = (d, lateral) => [start[0]+ux*d-uz*lateral, start[1]+uz*d+ux*lateral];
    // Seat all four contiguous treads above the highest sampled point on their banks.
    const deck = Array.from({length:steps}, (_, i) => {
      const corners = [i*run,(i+1)*run].flatMap(d => [-.6,.6].map(k => local(d,k*widthM)));
      return Math.max(...corners.map(p => model.elevation(...p))) - root.position.y + .58;
    });
    for (let i=steps-2;i>=0;i--) deck[i]=Math.max(deck[i],deck[i+1]+.28);
    function block(d, lateral, along, across, low, high, material) {
      const mesh = addMesh(root,new THREE.BoxGeometry(along,high-low,across),material,feature,pickable,(low+high)/2);
      const [px,pz] = local(d,lateral);
      mesh.position.x=px-x; mesh.position.z=pz-z; mesh.rotation.y=-Math.atan2(uz,ux);
      return mesh;
    }
    const foundation = Math.min(...deck)-3;
    for (let i=0;i<steps;i++) {
      const d=(i+.5)*run, top=deck[i], next=deck[i+1] ?? top-.45;
      block(d,0,run,widthM,foundation,top,stone);
      for (const side of [-1,1]) block(d,side*widthM*.5,run,.38,foundation,top+.24,stone);
      block(d,0,run,widthM-.36,top+.008,top+.025,materials.pool).visible=summer;
      block((i+1)*run+.035,0,.085,widthM-.44,next+.015,top+.035,materials.spray).visible=summer;
    }
  }
  if (family === 'arc_jets') {
    const water = materials.spray;
    for (let row = 0; row < 3; row++) {
      const z = (row - 1) * depth * .19;
      let start = -width * .42, end = width * .42;
      if (record.rings?.length) {
        let left = Infinity, right = -Infinity;
        for (let i = 0; i <= 40; i++) {
          const x = THREE.MathUtils.lerp(-width * .49, width * .49, i / 40);
          if (record.rings.some(rings => polygonContains(record.center[0] + x, record.center[1] + z, rings))) {
            left = Math.min(left, x); right = Math.max(right, x);
          }
        }
        if (Number.isFinite(left) && right - left > 1) { start = left; end = right; }
      }
      const y = record.poolLevel, apex = y + 3.8 + row * .55;
      const curve = new THREE.QuadraticBezierCurve3(new THREE.Vector3(start, y, z),
        new THREE.Vector3((start + end) / 2, apex, z), new THREE.Vector3(end, y, z));
      const arc = addMesh(root, new THREE.TubeGeometry(curve, 24, .055, 5, false), water, feature, pickable, 0);
      arc.visible = summer;
    }
  }
}

function addJetInstances(record, items, defaultBaseY, nozzleMaterial, jetMaterial, pickable, jets, summer, showNozzles = true) {
  if (!items.length) return;
  const {feature, root} = record;
  const nozzles = showNozzles ? new THREE.InstancedMesh(new THREE.CylinderGeometry(.065, .065, .022, 8), nozzleMaterial, items.length) : null;
  const plumes = new THREE.InstancedMesh(new THREE.LatheGeometry([[.08,-.5],[.065,-.25],[.072,.19],[.094,.42],[.06,.49],[.01,.5]].map(p => new THREE.Vector2(...p)), 10), jetMaterial, items.length);
  const dummy = new THREE.Object3D();
  const bases = [];
  items.forEach((item, index) => {
    const baseY = item.baseY ?? defaultBaseY;
    dummy.position.set(item.x, baseY, item.z); dummy.scale.set(1, 1, 1); dummy.rotation.set(0, 0, 0); dummy.updateMatrix();
    nozzles?.setMatrixAt(index, dummy.matrix);
    dummy.position.y = baseY + item.height / 2; dummy.scale.set(1, item.height, 1); dummy.updateMatrix();
    plumes.setMatrixAt(index, dummy.matrix);
    bases.push({x: item.x, y: baseY + item.height / 2, z: item.z, baseY, height: item.height, phase: item.phase ?? index * 1.3});
  });
  plumes.visible = summer;
  plumes.userData.feature = feature; plumes.computeBoundingSphere();
  if (nozzles) {
    nozzles.userData.feature = feature; nozzles.computeBoundingSphere();
    root.add(nozzles); pickable.push(nozzles);
  }
  root.add(plumes); pickable.push(plumes);
  jets.push({mesh: plumes, items: bases, dummy, root});
}

function makeBasin(feature, model, parent, pickable, summer, waterElevation, materials) {
  const properties = feature.properties ?? {};
  const ringsByPolygon = polygonList(feature.geometry);
  if (!ringsByPolygon.length) {
    const points = pointList(feature.geometry);
    if (!points.length) return false;
    const [x, z] = model.project(points[0]);
    const render = properties.render ?? {};
    const dimensions = render.footprint_m;
    const radius = THREE.MathUtils.clamp(Number(properties.radius_m) || 2.8, 1.4, 30);
    const root = new THREE.Group();
    root.position.set(x, model.elevation(x, z), z);
    root.userData.feature = feature;
    parent.add(root);
    const width = Number(dimensions?.[0]) || radius * 2, depth = Number(dimensions?.[1]) || radius * 2;
    const record = {feature, root, center: [x, z], bounds: {minX: x - width / 2, maxX: x + width / 2,
      minZ: z - depth / 2, maxZ: z + depth / 2}, rings: [], basins: []};
    if (properties.family === 'water_jet') {
      record.waterJet = true;
      record.waterY = (waterElevation?.(x, z) ?? model.elevation(x, z) + .2) - model.elevation(x, z);
    } else if (properties.family !== 'interactive_jets') {
      const stone = new THREE.MeshStandardMaterial({color: basinMaterials[properties.basin_material] ?? basinMaterials.default, roughness: .82});
      const bowl = new THREE.Mesh(new THREE.CylinderGeometry(radius * .84, radius * .9, .72, 24), stone);
      bowl.position.y = .34; bowl.userData.feature = feature; root.add(bowl); pickable.push(bowl);
      const water = new THREE.Mesh(new THREE.CylinderGeometry(radius * .82, radius * .82, .025, 20),
        materials.pool);
      water.position.y = .72; water.visible = summer; water.userData.feature = feature; root.add(water); pickable.push(water);
      record.basins.push({bowl, water, root});
    }
    return record;
  }
  const projected = ringsByPolygon.map(polygon => polygon.map(ring => ring.map(model.project)));
  const allPoints = projected.flat(2);
  if (!allPoints.length) return false;
  const center = allPoints.reduce((sum, p) => [sum[0] + p[0] / allPoints.length, sum[1] + p[1] / allPoints.length], [0, 0]);
  const bounds = boundsOf(allPoints);
  const root = new THREE.Group();
  root.position.set(center[0], model.elevation(...center), center[1]);
  root.userData.feature = feature;
  parent.add(root);
  const finish = basinMaterials[properties.basin_material] ?? (properties.family === 'tiered_bowl' ? '#9a7872' : basinMaterials.default);
  const rimMaterial = new THREE.MeshStandardMaterial({color: finish, roughness: .82});
  const innerMaterial = new THREE.MeshStandardMaterial({color: '#565d5b', roughness: .62, metalness: .08});
  const waterMaterial = materials.pool;
  const splashPad = ['splash_pad', 'interactive_jets'].includes(properties.family);
  const cascade = properties.family === 'stepped_cascade' || properties.family === 'artificial_waterfall';
  const surveyGround = model.elevation(...center);
  const lipLevel = Math.max(...allPoints.map(p => model.elevation(...p))) - surveyGround + .83;
  const basins = [];
  for (const rings of projected) {
    const shape = new THREE.Shape(rings[0].map(([x, z]) => new THREE.Vector2(x - center[0], -(z - center[1]))));
    shape.holes = rings.slice(1).map(ring => new THREE.Path(ring.map(([x, z]) => new THREE.Vector2(x - center[0], -(z - center[1])))));
    const flat = new THREE.ShapeGeometry(shape, 2);
    const baseY = splashPad || cascade ? .49 : lipLevel - .12;
    const makeLevel = (y, material, visible = true) => {
      const geometry = flat.clone();
      const attr = geometry.attributes.position;
      for (let i = 0; i < attr.count; i++) {
        const x = attr.getX(i) + center[0], shapeY = attr.getY(i), z = -shapeY + center[1];
        attr.setZ(i, -shapeY);
        attr.setY(i, y + ((splashPad || cascade) ? model.elevation(x, z) - root.position.y : 0));
      }
      geometry.computeVertexNormals();
      const mesh = new THREE.Mesh(geometry, material);
      mesh.visible = visible; mesh.receiveShadow = true;
      mesh.userData.feature = feature;
      root.add(mesh); pickable.push(mesh);
      return mesh;
    };
    const deckMaterial = splashPad ? new THREE.MeshStandardMaterial({color: summer ? '#87938f' : '#adaea6', roughness: summer ? .35 : .82}) : innerMaterial;
    const bowl = makeLevel(baseY, deckMaterial);
    const water = splashPad ? null : makeLevel(baseY + .03, waterMaterial, summer);
    // A broad, low parapet makes a mapped pool read as a constructed fountain at normal camera height.
    const rim = [];
    for (const ring of (splashPad ? [] : rings)) {
      for (let i = 1; i < ring.length; i++) {
        const [ax, az] = ring[i - 1], [bx, bz] = ring[i];
        const a = [ax - center[0], az - center[1]], b = [bx - center[0], bz - center[1]];
        const yAt = (x, z, y) => y + model.elevation(x + center[0], z + center[1]) - root.position.y;
        const outerA = [a[0], yAt(...a, -.03), a[1]], outerB = [b[0], yAt(...b, -.03), b[1]];
        const innerA = [a[0] * .985, cascade ? yAt(...a, .60) : lipLevel, a[1] * .985];
        const innerB = [b[0] * .985, cascade ? yAt(...b, .60) : lipLevel, b[1] * .985];
        const outerTopA = [a[0], cascade ? yAt(...a, .60) : lipLevel, a[1]], outerTopB = [b[0], cascade ? yAt(...b, .60) : lipLevel, b[1]];
        const innerBottomA = [a[0] * .985, cascade ? yAt(...a, baseY) : baseY, a[1] * .985];
        const innerBottomB = [b[0] * .985, cascade ? yAt(...b, baseY) : baseY, b[1] * .985];
        rim.push(...outerA, ...outerTopA, ...outerB, ...outerB, ...outerTopA, ...outerTopB,
          ...outerTopA, ...innerA, ...outerTopB, ...outerTopB, ...innerA, ...innerB,
          ...innerA, ...innerBottomA, ...innerB, ...innerB, ...innerBottomA, ...innerBottomB);
      }
    }
    if (!rim.length) { flat.dispose(); continue; }
    const rimGeometry = new THREE.BufferGeometry();
    rimGeometry.setAttribute('position', new THREE.Float32BufferAttribute(rim, 3));
    rimGeometry.computeVertexNormals();
    const rimMesh = new THREE.Mesh(rimGeometry, rimMaterial);
    rimMesh.castShadow = true; rimMesh.receiveShadow = true; rimMesh.userData.feature = feature;
    root.add(rimMesh); pickable.push(rimMesh);
    basins.push({bowl, water, root});
    flat.dispose();
  }
  return {feature, root, center, bounds, rings: projected, basins, poolLevel: lipLevel-.09};
}

// Render the city discovery fountain layer beside streamed tiles. Stone basins stay visible in every season;
// jets and water are enabled only by the explicit summer preview. Each plume is one low-poly tapered mesh.
// A base layer's heights change the ground under the fountains twice: when its elevation callback is installed and
// when its heights arrive (`ready`). A fountain tick in between measures the ground without them, so the sites are
// marked for measuring again at both moments. `fountains` is a getter: the fountains may be installed later.
export function remeasureOnBase(fountains, ready) {
  fountains()?.terrainChanged?.();
  ready?.then(() => fountains()?.terrainChanged?.(), () => {});
}

export function installFountains(layer, model, scene, {summer = false, fixedFrame = false, waterElevation} = {}) {
  if (layer?.type !== 'FeatureCollection' || layer.version !== 1) return null;
  const fountains = layer.features ?? [];
  if (!fountains.length) return null;
  const group = new THREE.Group();
  group.name = 'Fountains';
  scene.add(group);
  const pickable = [], records = [];
  const clock = {value: 0};
  const materials = {pool: fountainWater(clock), spray: fountainWater(clock,true)};
  const jets = [];
  const jetMaterial = materials.spray;
  const nozzleMaterial = new THREE.MeshStandardMaterial({color: '#4d5555', roughness: .56, metalness: .62});
  // Infer a grid inside the mapped basin. Point-only sites use their reviewed render footprint when present.
  function buildSite(feature) {
    const meshes = [], fields = [];
    const record = makeBasin(feature, model, group, meshes, summer, waterElevation, materials);
    if (!record) return null;
    addFamilyStonework(record, meshes, summer, model, materials);
    const family = record.feature.properties?.family;
    const render = record.feature.properties?.render ?? {};
    if (family === 'interactive_jets' || family === 'splash_pad') {
      const [rows, columns] = render.jet_grid ?? (family === 'interactive_jets' ? [4, 10] : [3, 3]);
      const bounds = record.bounds;
      const marginX = Math.min(.5, (bounds.maxX - bounds.minX) * .06), marginZ = Math.min(.5, (bounds.maxZ - bounds.minZ) * .06);
      const quadGrid = family === 'interactive_jets' ? quadrilateralGrid(record, rows, columns, .04) : null;
      const items = [];
      for (let row = 0; row < rows; row++) for (let column = 0; column < columns; column++) {
        const projected = quadGrid?.[row * columns + column];
        const x = projected?.[0] ?? THREE.MathUtils.lerp(bounds.minX + marginX, bounds.maxX - marginX, columns === 1 ? .5 : column / (columns - 1));
        const z = projected?.[1] ?? THREE.MathUtils.lerp(bounds.minZ + marginZ, bounds.maxZ - marginZ, rows === 1 ? .5 : row / (rows - 1));
        if (record.rings?.length && !record.rings.some(rings => polygonContains(x, z, rings))) continue;
        const h = family === 'splash_pad' ? .28 + ((row + column) % 3) * .1
          : Math.min(Number(render.max_jet_height_m) || 3, .7 + ((row * 3 + column * 7) % 7) * .36);
        const baseY = .525 + model.elevation(x, z) - model.elevation(...record.center);
        items.push({x: x - record.center[0], z: z - record.center[1], height: h, baseY, phase: row * 1.2 + column * .67});
      }
      addJetInstances(record, items, .47, nozzleMaterial, jetMaterial, meshes, fields, summer);
    } else if (family === 'musical_fountain' || family === 'tiered_bowl') {
      const count = family === 'tiered_bowl' ? 9 : 8;
      const width = record.bounds.maxX - record.bounds.minX, depth = record.bounds.maxZ - record.bounds.minZ;
      const radius = Math.max(.45, Math.min(width, depth) * .33);
      const items = Array.from({length: count}, (_, i) => {
        const angle = 2 * Math.PI * i / count;
        return {x: Math.cos(angle) * radius, z: Math.sin(angle) * radius,
          height: family === 'tiered_bowl' ? (i ? 1.28 : 1.0) : .65 + (i % 3) * .45, phase: i * 1.1};
      });
      if (family === 'tiered_bowl') {
        items.forEach(item => { item.baseY = record.poolLevel ?? .74; });
        items[0] = {...items[0], x: 0, z: 0, baseY: 1.65};
      }
      else items.forEach(item => { item.baseY = .75; });
      addJetInstances(record, items, .47, nozzleMaterial, jetMaterial, meshes, fields, summer);
    } else if (['mapped_fountain_candidate','sculptural_fountain','nozzle'].includes(family)) {
      addJetInstances(record, [{x:0,z:0,height:1.05,phase:0}], record.poolLevel ?? .74,
        nozzleMaterial,jetMaterial,meshes,fields,summer);
    } else if (record.waterJet && summer) {
      const render = record.feature.properties.render ?? {};
      const height = Number(render.jet_height_m) || .85;
      addJetInstances(record, [{x: 0, z: 0, height, phase: 0, baseY: record.waterY}], record.waterY,
        nozzleMaterial, jetMaterial, meshes, fields, summer, false);
    }
    pickable.push(...meshes);
    jets.push(...fields);
    record.meshes = meshes;
    record.fields = fields;
    record.terrain = terrainSignature(record);
    return record;
  }
  function terrainSignature(record) {
    if (record.waterJet) return waterElevation?.(...record.center) ?? model.elevation(...record.center) + .2;
    if (!record.rings.length) return 0;
    const {minX, minZ, maxX, maxZ} = record.bounds;
    const centerY = model.elevation(...record.center);
    return [[minX,minZ],[maxX,minZ],[minX,maxZ],[maxX,maxZ]].map(p =>
      Math.round((model.elevation(...p) - centerY) * 100)).join(',');
  }
  function replaceSite(record) {
    const ownedMaterials = new Set();
    for (const mesh of record.meshes) {
      pickable.splice(pickable.indexOf(mesh), 1);
      mesh.geometry.dispose();
      if (mesh.isInstancedMesh) mesh.dispose();
      if (![materials.pool, materials.spray, nozzleMaterial].includes(mesh.material)) ownedMaterials.add(mesh.material);
    }
    for (const material of ownedMaterials) material.dispose();
    for (const field of record.fields) jets.splice(jets.indexOf(field), 1);
    group.remove(record.root);
    return buildSite(record.feature);
  }
  for (const feature of fountains) {
    if (feature.properties?.kind !== 'fountain' || feature.properties.structure !== 'fountain-basin' || feature.properties.render?.reuse_existing) continue;
    const record = buildSite(feature);
    if (record) records.push(record);
  }
  let previous = -Infinity, lastTerrainRefresh = -Infinity;
  // The ground under a fountain changes only when tiles or the base layer arrive or leave (terrainChanged). Until then
  // a site is not measured again: five elevation queries per site each second were the costliest function of a
  // still street view with fifty fountains (about 9 ms at once every second).
  for (const record of records) record.stale = true;
  let stale = records.length;
  function terrainChanged() {
    for (const record of records) if (!record.stale) { record.stale = true; stale++; }
  }
  // interval: the smallest time between two animated frames (ms); the viewer raises it while the camera is still.
  function tick(milliseconds, camera, interval = 40) {
    if (!pickable.length || milliseconds - previous < interval) return false;
    const time = milliseconds / 1000;
    previous = milliseconds;
    let updated = false;
    if (stale && milliseconds - lastTerrainRefresh > 1000) {
      for (const [index, record] of records.entries()) {
        if (!record.stale) continue;
        if (camera && Math.hypot(camera.position.x - record.center[0], camera.position.z - record.center[1]) > 800) continue;
        record.stale = false;
        stale--;
        if (record.terrain !== terrainSignature(record) || (record.waterJet && record.root.position.y !== model.elevation(...record.center))) {
          records[index] = replaceSite(record);
          records[index].stale = false;
          updated = true;
          continue;
        }
        const height = model.elevation(...record.center);
        if (Math.abs(height - record.root.position.y) > .001) {
          record.root.position.y = height;
          updated = true;
        }
      }
      lastTerrainRefresh = milliseconds;
    }
    if (!fixedFrame && summer && camera) {
      clock.value = time;
      const cx = camera.position.x, cz = camera.position.z;
      updated ||= records.some(({root}) => root.position.distanceTo(camera.position) < 320);
      for (const field of jets) {
        const {mesh, items, dummy, root} = field;
        if (Math.hypot(root.position.x - cx, root.position.z - cz) > 320) continue;
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const height = item.height * (.82 + .18 * Math.sin(time * 2.2 + item.phase));
          dummy.position.set(item.x, item.baseY + height / 2, item.z);
          dummy.scale.set(1, height, 1);
          dummy.updateMatrix(); mesh.setMatrixAt(i, dummy.matrix);
        }
        mesh.instanceMatrix.needsUpdate = true;
        updated = true;
      }
    }
    return updated;
  }
  return {group, pickable, tick, terrainChanged};
}
