import {
  BoxGeometry, BufferGeometry, Color, CylinderGeometry, DynamicDrawUsage, Float32BufferAttribute,
  InstancedBufferAttribute, InstancedMesh, Matrix4, MeshStandardMaterial,
} from 'three';
import {mergeGeometries} from 'three/addons/utils/BufferGeometryUtils.js';
import {registerWarmup} from './warmup.js';
import {coachworkProfile} from './fleet-body.js';
import {uploadInstances} from './traffic-motion.js';

const panels = Object.freeze({paint: 0, glass: 1, tyre: 2, head: 3, tail: 4, left: 5, right: 6, roof: 7, trim: 8});
const cabins = {
  hatchback: [-.43, -.31, .12, .29, .45, .90],
  sedan: [-.35, -.22, .09, .31, .42, .83],
  liftback: [-.47, -.16, .08, .30, .45, .84],
  estate: [-.48, -.40, .12, .30, .44, .87],
  crossover: [-.46, -.34, .15, .31, .48, .89],
  van: [-.48, -.46, .21, .37, .49, .96],
  truck: [.05, .07, .39, .48, .43, .97],
};

// Far families: the car bodies of the full models, trucks, and buses and trolleybuses (transit-street.js).
export function trafficLodFamily(spec) {
  if (spec.body === 'transit' || spec.body === 'bus') return spec.trolley ? 'trolleybus' : 'bus';
  return Object.hasOwn(cabins, spec.body) ? spec.body : 'hatchback';
}

function roof(sections, glassEnds) {
  const opaque = [], glazing = [];
  const quad = (target, a, b, c, d) => target.push(...a, ...b, ...c, ...a, ...c, ...d);
  const corners = ([x, bottom, top, base, peak]) => [
    [x, bottom, -base], [x, bottom, base], [x, top, peak], [x, top, -peak],
  ];
  for (let i = 1; i < sections.length; i++) {
    const [a, b, c, d] = corners(sections[i - 1]);
    const [e, f, g, h] = corners(sections[i]);
    quad(opaque, a, e, f, b);
    quad(glassEnds ? glazing : opaque, a, d, h, e);
    quad(glassEnds ? glazing : opaque, b, f, g, c);
    quad(glassEnds && (i === 1 || i === sections.length - 1) ? glazing : opaque, d, c, g, h);
  }
  const cap = corners(sections[0]), end = corners(sections.at(-1)).reverse();
  quad(opaque, ...cap);
  quad(opaque, ...end);
  return [opaque, glazing].filter(p => p.length).map(p => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(p, 3));
    geometry.computeVertexNormals();
    return geometry;
  });
}

// A car body in unit dimensions (length, height and width 1, ground at y 0) from the full model's own profile
// (fleet-body.js coachworkProfile): sill, belt, roof edge, the side windows and the windscreen and rear window where
// the model has them, the bonnet, roof and pillars painted. Before (REPORT.md section 30) the far box had a cabin of
// its own whose glass covered the whole side up to the roof and three quarters of the length: seen from the gameplay
// camera a white or grey car turned into a dark-blue one at 12 px and back into a white one at 32 px.
function coachworkSurfaces(profile) {
  const {rows, rearPane, frontRoof, windEnd, roofStart, van} = profile;
  const sill = .16;
  const section = ([x, top, belt, bw, rw]) => {
    const waist = Math.max(belt, sill + .03);
    // Per side: sill, belt, roof edge. The roof spans the two roof edges.
    return [-1, 1].map(s => [[x, sill, s * (bw * .5 - .03)], [x, waist, s * bw * .5], [x, top, s * rw * .5]]);
  };
  const paint = [], glass = [];
  const quad = (target, a, b, c, d, flip) => target.push(...(flip ? [a, c, b, a, d, c] : [a, b, c, a, c, d]).flat());
  for (let i = 1; i < rows.length; i++) {
    const a = section(rows[i - 1]), b = section(rows[i]), x = (rows[i - 1][0] + rows[i][0]) / 2;
    const sideGlass = x > rearPane + .028 && x < windEnd - .024 && !(van && x < .14);
    const roofGlass = (x >= rearPane && x < roofStart) || (x > frontRoof && x < windEnd);
    for (let s = 0; s < 2; s++) {
      quad(paint, a[s][0], a[s][1], b[s][1], b[s][0], s === 1);
      quad(sideGlass ? glass : paint, a[s][1], a[s][2], b[s][2], b[s][1], s === 1);
    }
    quad(roofGlass ? glass : paint, a[0][2], b[0][2], b[1][2], a[1][2], true);
  }
  for (const [row, front] of [[rows[0], false], [rows.at(-1), true]]) {
    const [l, r] = section(row);
    for (let j = 0; j < 2; j++) quad(paint, l[j], r[j], r[j + 1], l[j + 1], front);
  }
  return {paint, glass, tail: rows[0], head: rows.at(-1)};
}
const coachworkFamilies = {
  hatchback: {body: 'hatchback'}, sedan: {body: 'sedan'}, liftback: {body: 'liftback', shape: 'hybrid-wedge'},
  estate: {body: 'estate'}, crossover: {body: 'crossover'}, van: {body: 'van'},
};

export function trafficLodGeometry(family) {
  const [rear, rise, roofEnd, front, belt, roofWidth] = cabins[family] ?? cabins.hatchback;
  const geometries = [];
  function panel(geometry, code) {
    geometry.deleteAttribute('uv');
    geometry.setAttribute('trafficPanel', new Float32BufferAttribute(
      new Float32Array(geometry.getAttribute('position').count).fill(code), 1));
    geometries.push(geometry);
  }
  function box(x, y, z, l, h, w, code) {
    const indexed = new BoxGeometry(l, h, w);
    const geometry = indexed.toNonIndexed();
    indexed.dispose();
    panel(geometry.translate(x, y, z), code);
  }
  function lens(x, y, z, height, width, code) {
    const points = [
      [x, y - height / 2, z - width / 2],
      [x, y + height / 2, z - width / 2],
      [x, y + height / 2, z + width / 2],
      [x, y - height / 2, z + width / 2],
    ];
    if (x < 0) points.reverse();
    const [a, b, c, d] = points;
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute([...a, ...b, ...c, ...a, ...c, ...d], 3));
    geometry.computeVertexNormals();
    panel(geometry, code);
  }
  if (family === 'speck') {
    // A vehicle a few pixels long: a block without a floor whose front face is the head lamps and rear face the
    // tail lamps, 10 triangles (REPORT.md section 16).
    const indexed = new BoxGeometry(1, .8, .9);
    const block = indexed.toNonIndexed().translate(0, .5, 0);
    indexed.dispose();
    const position = block.getAttribute('position'), keep = [], codes = [];
    // BoxGeometry faces, 6 vertices each: +x (front), -x (rear), +y (roof), -y (floor), +z, -z.
    const faceCode = [panels.head, panels.tail, panels.paint, null, panels.paint, panels.paint];
    for (let face = 0; face < 6; face++) {
      if (faceCode[face] === null) continue;
      for (let v = face * 6; v < face * 6 + 6; v++) { keep.push(position.getX(v), position.getY(v), position.getZ(v)); codes.push(faceCode[face]); }
    }
    block.dispose();
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(keep, 3));
    geometry.computeVertexNormals();
    geometry.setAttribute('trafficPanel', new Float32BufferAttribute(codes, 1));
    geometry.computeBoundingBox();
    geometry.computeBoundingSphere();
    return geometry;
  }
  const position = points => {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new Float32BufferAttribute(points, 3));
    geometry.computeVertexNormals();
    return geometry;
  };
  const wheels = (xs, radius, inset) => {
    for (const z of [-1, 1]) {
      const wheel = new CylinderGeometry(radius, radius, .15, 6);
      for (const x of xs) {
        const t = wheel.toNonIndexed().rotateX(Math.PI / 2).scale(.52, 1, 1);
        panel(t.translate(x, radius, z * inset), panels.tyre);
      }
      wheel.dispose();
    }
  };
  if (family === 'bus' || family === 'trolleybus') {
    // A bus or trolleybus in the full model's colour zones (vehicle-fleet.js): skirt and crown in the livery's trim,
    // body painted, the window band, a grey roof and the roof pod, which on a trolleybus covers two thirds of the
    // roof in the crown colour (it is what the gameplay camera sees most of). Before (REPORT.md section 30) both were
    // drawn as a truck with a cab.
    const paint = [], glass = [], roofs = [];
    const quad = (target, a, b, c, d) => target.push(...a, ...b, ...c, ...a, ...c, ...d);
    // trim: the livery's crown and skirt (the instance's second colour, `finish.crown`; the paint where none).
    const trim = [];
    const bands = [[.08, .18, trim], [.18, .47, paint], [.47, .87, glass], [.87, .975, trim]];
    for (const [lo, hi, target] of bands) {
      quad(target, [-.5, lo, -.5], [-.5, hi, -.5], [.5, hi, -.5], [.5, lo, -.5]);
      quad(target, [-.5, lo, .5], [.5, lo, .5], [.5, hi, .5], [-.5, hi, .5]);
    }
    quad(roofs, [-.5, .975, -.5], [-.5, 1, -.46], [.5, 1, -.46], [.5, .975, -.5]);
    quad(roofs, [-.5, .975, .5], [.5, .975, .5], [.5, 1, .46], [-.5, 1, .46]);
    const pod = family === 'trolleybus' ? .325 : .155;
    for (const [x0, x1, target] of [[-.5, -pod, roofs], [-pod, pod, family === 'trolleybus' ? trim : roofs], [pod, .5, roofs]])
      quad(target, [x0, 1, -.46], [x0, 1, .46], [x1, 1, .46], [x1, 1, -.46]);
    // Front: windscreen above a painted apron; rear painted.
    for (const [lo, hi, target] of [[.08, .3, paint], [.3, .92, glass], [.92, 1, paint]])
      quad(target, [.5, lo, -.5], [.5, hi, -.5], [.5, hi, .5], [.5, lo, .5]);
    quad(paint, [-.5, .08, -.5], [-.5, .08, .5], [-.5, 1, .5], [-.5, 1, -.5]);
    panel(position(paint), panels.paint);
    panel(position(glass), panels.glass);
    panel(position(roofs), panels.roof);
    panel(position(trim), panels.trim);
    wheels([-.31, .28], .145, .42);
    for (const z of [-1, 1]) {
      lens(.503, .19, z * .36, .06, .1, panels.head);
      lens(-.503, .22, z * .36, .07, .08, panels.tail);
      const turn = z > 0 ? panels.right : panels.left;
      lens(.503, .19, z * .46, .06, .05, turn);
      lens(-.503, .22, z * .46, .07, .05, turn);
    }
  } else if (Object.hasOwn(coachworkFamilies, family)) {
    const {paint, glass, tail, head} = coachworkSurfaces(coachworkProfile(coachworkFamilies[family]));
    panel(position(paint), panels.paint);
    panel(position(glass), panels.glass);
    wheels([-.31, .31], .145, .42);
    // Lamps on the end faces, just under the belt, inside the end's own width.
    for (const z of [-1, 1]) {
      const lampHeight = family === 'van' ? .11 : .075, turn = z > 0 ? panels.right : panels.left;
      const headHalf = head[3] * .5, tailHalf = tail[3] * .5;
      lens(.503, Math.max(head[2] - .06, .26), z * (headHalf - .12), lampHeight, .14, panels.head);
      lens(.503, Math.max(head[2] - .06, .26), z * (headHalf - .035), lampHeight, .06, turn);
      lens(-.503, tail[2] - .05, z * (tailHalf - .12), lampHeight, .13, panels.tail);
      lens(-.503, tail[2] - .05, z * (tailHalf - .035), lampHeight, .06, turn);
    }
  } else {
  const vanilla = family === 'van', truck = family === 'truck';
  const base = [
    [-.50, .14, belt - .045, .43, .41], [-.44, .13, belt, .49, .47],
    [.34, .12, belt, .50, .48], [.49, .14, belt - .08, .43, .41],
  ];
  panel(roof(base, false)[0], panels.paint);
  const [upper, glass] = roof([
    [rear, belt, belt + .02, roofWidth * .5, roofWidth * .48],
    [rise, belt, 1, roofWidth * .5, roofWidth * .41],
    [roofEnd, belt, 1, roofWidth * .5, roofWidth * .40],
    [front, belt, belt + .02, roofWidth * .5, roofWidth * .48],
  ], true);
  panel(upper, panels.paint);
  panel(glass, panels.glass);
  if (truck) box(-.22, .64, 0, .51, .72, .96, panels.paint);
  for (const z of [-1, 1]) {
    const wheel = new CylinderGeometry(.145, .145, .15, 7);
    for (const x of [-.30, .29]) {
      const t = wheel.toNonIndexed().rotateX(Math.PI / 2).scale(.52, 1, 1);
      panel(t.translate(x, .145, z * .42), panels.tyre);
    }
    wheel.dispose();
    const lampHeight = vanilla || truck ? .11 : .075;
    lens(.497, belt - .13, z * .34, lampHeight, .16, panels.head);
    lens(-.507, belt - .10, z * .34, lampHeight, .15, panels.tail);
    const turn = z > 0 ? panels.right : panels.left;
    lens(.499, belt - .13, z * .45, lampHeight, .075, turn);
    lens(-.507, belt - .10, z * .45, lampHeight, .075, turn);
  }
  }
  const merged = mergeGeometries(geometries);
  for (const g of geometries) g.dispose();
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

function trafficMaterial() {
  const material = new MeshStandardMaterial({roughness: .68});
  material.onBeforeCompile = shader => {
    shader.vertexShader = shader.vertexShader.replace('#include <common>', `#include <common>
      attribute float trafficPanel;
      attribute vec4 trafficLights;
      attribute vec3 trafficTrim;
      varying float lodPanel;
      varying vec4 lodLights;
      varying vec3 lodTrim;`);
    shader.vertexShader = shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
      lodPanel = trafficPanel;
      lodLights = trafficLights;
      lodTrim = trafficTrim;`);
    shader.fragmentShader = shader.fragmentShader.replace('#include <common>', `#include <common>
      varying float lodPanel;
      varying vec4 lodLights;
      varying vec3 lodTrim;
      vec3 lodGlow = vec3(0.0);`);
    shader.fragmentShader = shader.fragmentShader.replace('#include <color_fragment>', `#include <color_fragment>
      if (lodPanel > 7.5) diffuseColor.rgb = lodTrim;
      else if (lodPanel > 6.5) diffuseColor.rgb = vec3(.29, .31, .31);
      else if (lodPanel > 0.5 && lodPanel < 1.5) diffuseColor.rgb = vec3(.066, .14, .19);
      else if (lodPanel > 1.5 && lodPanel < 2.5) diffuseColor.rgb = vec3(.018, .020, .021);
      else if (lodPanel > 2.5 && lodPanel < 3.5) {
        diffuseColor.rgb = mix(vec3(.32, .31, .22), vec3(.95, .88, .61), lodLights.x);
        lodGlow = vec3(1., .84, .52) * lodLights.x * 2.6;
      } else if (lodPanel > 3.5 && lodPanel < 4.5) {
        diffuseColor.rgb = mix(vec3(.33, .021, .016), vec3(.62, .035, .024), lodLights.x);
        lodGlow = vec3(1., .044, .014) * max(lodLights.x * .85, lodLights.y * 1.65);
      } else if (lodPanel > 4.5 && lodPanel < 6.5) {
        diffuseColor.rgb = vec3(.38, .11, .016);
        lodGlow = vec3(1., .40, .027) * (lodPanel > 5.5 ? lodLights.w : lodLights.z) * 2.1;
      }`);
    shader.fragmentShader = shader.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
      totalEmissiveRadiance += lodGlow;`);
  };
  material.customProgramCacheKey = () => 'traffic-lod-panels-v3';
  return material;
}

export function projectedTrafficLength(camera, worldPosition, lengthM, viewportHeight) {
  const m = camera.matrixWorldInverse.elements;
  const {x, y, z} = worldPosition;
  const depth = -(m[2] * x + m[6] * y + m[10] * z + m[14]);
  if (camera.isPerspectiveCamera && depth <= 0) return 0;
  const scale = viewportHeight * camera.projectionMatrix.elements[5] / 2;
  return camera.isPerspectiveCamera ? lengthM * scale / depth : lengthM * scale;
}

export function createTrafficLod({scene, capacity = 64, inspect}) {
  const batches = new Map(), material = trafficMaterial();
  const combined = new Matrix4(), scale = new Matrix4(), color = new Color(), trimColor = new Color();
  // Shader warm-up (warmup.js): every family shares this material, so one template covers them all.
  registerWarmup('far road traffic', () => {
    const mesh = new InstancedMesh(trafficLodGeometry('hatchback'), material, 1);
    mesh.setColorAt(0, new Color('#fff'));
    return mesh;
  });
  function batch(family) {
    if (batches.has(family)) return batches.get(family);
    const geometry = trafficLodGeometry(family);
    const lights = new InstancedBufferAttribute(new Float32Array(capacity * 4), 4).setUsage(DynamicDrawUsage);
    geometry.setAttribute('trafficLights', lights);
    const trim = new InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(DynamicDrawUsage);
    geometry.setAttribute('trafficTrim', trim);
    const mesh = new InstancedMesh(geometry, material, capacity);
    mesh.name = 'Far road traffic ' + family;
    mesh.frustumCulled = false;
    mesh.instanceMatrix.setUsage(DynamicDrawUsage);
    mesh.count = 0;
    mesh.setColorAt(0, color.set('#fff'));
    mesh.instanceColor.setUsage(DynamicDrawUsage);
    const ids = [];
    mesh.userData.inspectMoving = hit => {
      const id = ids[hit.instanceId];
      return id == null ? null : {read: () => inspect?.(id) ?? null};
    };
    scene.add(mesh);
    const value = {mesh, lights, trim, ids, count: 0};
    batches.set(family, value);
    return value;
  }
  function begin() {
    for (const group of batches.values()) group.count = 0;
  }
  // speck: the vehicle is only a few pixels long; one cheap shape for every body type.
  function place({id, spec, matrix, paint, night, braking, indicator, seconds, speck = false}) {
    const group = batch(speck ? 'speck' : trafficLodFamily(spec));
    const i = group.count;
    if (i >= capacity) return false;
    scale.makeScale(spec.length, spec.height, spec.width).setPosition(0, -.43, 0);
    group.mesh.setMatrixAt(i, combined.multiplyMatrices(matrix, scale));
    group.mesh.setColorAt(i, color.set(spec.paint ?? paint));
    trimColor.set(spec.finish?.crown ?? spec.paint ?? paint);
    group.trim.setXYZ(i, trimColor.r, trimColor.g, trimColor.b);
    const blink = Math.floor(seconds * 2.8) % 2 === 0;
    group.lights.setXYZW(i, Number(night), Number(braking), Number(blink && indicator === 'left'),
      Number(blink && indicator === 'right'));
    group.ids[i] = id;
    group.count++;
    return true;
  }
  function end() {
    for (const {mesh, lights, trim, ids, count} of batches.values()) {
      ids.length = count;
      mesh.count = count;
      mesh.visible = count > 0;
      uploadInstances(mesh.instanceMatrix, count);
      uploadInstances(mesh.instanceColor, count);
      uploadInstances(lights, count);
      uploadInstances(trim, count);
      // InstancedMesh raycasts against an aggregate sphere. Leave it fresh
      // when the group moved since the previous pick.
      mesh.boundingSphere = null;
    }
  }
  function dispose() {
    for (const {mesh} of batches.values()) {
      scene.remove(mesh);
      mesh.geometry.dispose();
      mesh.dispose();
    }
    batches.clear();
    material.dispose();
  }
  return {begin, place, end, dispose};
}
