import * as THREE from 'three';

const shaftStyles = new Set(['pendant', 'bowl', 'twin-lantern', 'globe-cluster', 'support']);
const rad = Math.PI / 180;
const palette = {
  steel: '#768181',
  concrete: '#9e9a8d',
  galvanized: '#aeb8b7',
  painted: '#374340',
  housing: '#485150',
  rim: '#666c62',
};

export function kelvinRGB(kelvin) {
  // Approximate black-body chromaticity for display (not a measured luminaire spectrum).
  const t = Math.max(15, Math.min(100, kelvin / 100));
  const clamp = (n) => Math.max(0, Math.min(1, n / 255));
  return [
    clamp(t <= 66 ? 255 : 329.699 * (t - 60) ** -0.1332),
    clamp(t <= 66 ? 99.471 * Math.log(t) - 161.12 : 288.122 * (t - 60) ** -0.0755),
    clamp(t >= 66 ? 255 : t <= 19 ? 0 : 138.518 * Math.log(t - 10) - 305.045),
  ];
}

function inside(x, z, ring) {
  let yes = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [a, b] = ring[i],
      [c, d] = ring[j];
    if (b > z !== d > z && x < ((c - a) * (z - b)) / (d - b) + a) yes = !yes;
  }
  return yes;
}

// Irradiance textures multiply the receiving surface's own diffuse colour, including paint and grain.
// Ground and modeled decks have separate maps. A bridge light cannot brighten the water underneath.
// The texel lattice covers width × depth around the origin at `scale` texels per metre (at most 2048
// texels across). `window` = [i0, j0, i1, j1] keeps only that block of the lattice: tile fields
// (tile-lighting.js) are windows of one scene lattice, so their texels equal the whole-scene field's.
export function fieldLattice(width, depth, scale = Math.min(1.25, 2048 / Math.max(width, depth))) {
  return {width, depth, nx: Math.max(1, Math.ceil(width * scale)), nz: Math.max(1, Math.ceil(depth * scale))};
}
// The edge of a flood pool: full to FLOOD_CORE of the radius, then a smooth fall to nothing at the radius.
const FLOOD_CORE = 0.3;
const FLOOD_SMOOTH = r => { const t = Math.min(1, Math.max(0, (r - FLOOD_CORE) / (1 - FLOOD_CORE))); return t * t * (3 - 2 * t); };
export function lightField(width, depth, lattice = fieldLattice(width, depth), window = null) {
  const {nx, nz} = lattice;
  const [i0, j0, i1, j1] = window ?? [0, 0, nx, nz];
  const wx = i1 - i0,
    wz = j1 - j0;
  const bytes = new Uint8Array(wx * wz * 4);
  const texture = new THREE.DataTexture(bytes, wx, wz);
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  // `flood` (an airfield mast, airfield-objects.js): a flat core and a soft edge, so neighbouring pools overlap into an even light.
  function paint(x, z, angle, long, short, rgb, strength, flood = false) {
    const radius = Math.max(long, short),
      ax = Math.sin(angle),
      az = -Math.cos(angle);
    const ix = (val) => (val / width + 0.5) * nx,
      iz = (val) => (val / depth + 0.5) * nz;
    for (let j = Math.max(j0, Math.floor(iz(z - radius))); j < Math.min(j1, iz(z + radius)); j++) {
      const dz = ((j + 0.5) / nz - 0.5) * depth - z;
      for (let i = Math.max(i0, Math.floor(ix(x - radius))); i < Math.min(i1, ix(x + radius)); i++) {
        const dx = ((i + 0.5) / nx - 0.5) * width - x;
        const r2 = ((dx * ax + dz * az) / long) ** 2 + ((dx * az - dz * ax) / short) ** 2;
        if (r2 >= 1) continue;
        const weight = flood ? strength * (1 - FLOOD_SMOOTH(Math.sqrt(r2))) : (strength * (1 - r2) ** 2) / (1 + 1.5 * r2);
        const k = ((j - j0) * wx + (i - i0)) * 4;
        for (let c = 0; c < 3; c++)
          bytes[k + c] = Math.min(255, bytes[k + c] + Math.round(rgb[c] * weight * 255));
      }
    }
    texture.needsUpdate = true;
  }
  // World rectangle covered by the texture: [x0, z0, sizeX, sizeZ] (texel edges).
  const rect = [(i0 / nx - 0.5) * width, (j0 / nz - 0.5) * depth, (wx / nx) * width, (wz / nz) * depth];
  return {texture, paint, rect};
}

// Decks a lamp can stand on: deck outlines with a modeled profile (height(x, z) in the scene frame).
export function lampDecks(features, project, roadDecks, monumentDecks) {
  const decks = [];
  for (const f of features) {
    if (f.properties.structure !== 'deck-outline' || f.geometry.type !== 'Polygon') continue;
    const profile = roadDecks.get(f.id) ?? monumentDecks.get(f.id);
    if (profile) decks.push({key: f.id, height: profile, ring: f.geometry.coordinates[0].map(project)});
  }
  return decks;
}

export function lampShapes() {
  return {
    pole: new THREE.CylinderGeometry(0.34, 0.55, 1, 8),
    round: new THREE.CylinderGeometry(0.5, 0.5, 1, 10),
    shade: new THREE.CylinderGeometry(0.23, 0.5, 1, 12),
    lens: new THREE.SphereGeometry(0.5, 12, 8),
  };
}

// With a null put callback only the light pools are needed.
// One lamp: calls put(form, tint, isLit, matrix) for every instanced part and paint(key, x, z, angle, long,
// short, rgb, strength) for every head's light pool, in a fixed order. key is the light field: 'ground' or
// the deck outline id. Returns {x, z, key}, or null for an unresolved mount.
const transform = new THREE.Object3D();
const vertical = new THREE.Vector3(0, 1, 0),
  a = new THREE.Vector3(),
  b = new THREE.Vector3();
export function lampParts(f, {project, elevation, decks}, put, paint) {
  if (f.properties.poolOnly) put = null;       // a light with no pole of its own (an airfield mast, airfield-objects.js): the pool only
  const p = f.properties,
    h = p.height,
    [x, z] = project(f.geometry.coordinates);
  if (p.style === 'unresolved-mount') return null;
  const attachedDeck = p.style === 'railing' && decks.find((d) => d.key === 'osm-way-' + p.bridgeOutline + '-bridge-0');
  const deck = attachedDeck || decks.find((d) => inside(x, z, d.ring)),
    key = deck?.key ?? 'ground';
  const y = deck ? deck.height(x, z) + (p.style === 'railing' ? 0 : 0.65) : elevation(x, z) + 0.16;
  const shape = p.style,
    twin = shape === 'twin-lantern',
    path = shape === 'bowl';
  const finish = twin || shape === 'globe-cluster' ? palette.painted : (palette[p.material] ?? palette.steel);
  function emit(form, tint, isLit = false) {
    transform.updateMatrix();
    put(form, tint, isLit, transform.matrix.clone());
  }
  function solid(form, px, py, pz, sx, sy, sz, tint, yaw = 0, lit = false) {
    if (!put) return;
    transform.position.set(px, py, pz);
    transform.rotation.set(0, yaw, 0);
    transform.scale.set(sx, sy, sz);
    emit(form, tint, lit);
  }
  function rod(x0, y0, z0, x1, y1, z1, diameter, tint, form = 'round') {
    if (!put) return;
    a.set(x0, y0, z0);
    b.set(x1, y1, z1).sub(a);
    transform.position.copy(a).addScaledVector(b, 0.5);
    transform.scale.set(diameter, b.length(), diameter);
    transform.quaternion.setFromUnitVectors(vertical, b.normalize());
    emit(form, tint);
  }
  const globe = shape === 'globe-cluster';
  if (shaftStyles.has(shape)) {
    const top = y + h + (globe ? -0.75 : twin ? 0.45 : path ? -0.12 : -0.45);
    rod(x, y, z, x, top, z, p.material === 'concrete' ? 0.34 : twin ? 0.23 : 0.17, finish, 'pole');
    solid('round', x, y + 0.4, z, twin ? 0.42 : 0.24, 0.8, twin ? 0.42 : 0.24, finish);
    if (globe) {
      solid('round', x, y+0.52, z, 0.43, 1.04, 0.43, finish);
      solid('shade', x, top-0.18, z, 0.38, 0.22, 0.38, finish);
    }
    if (twin) {
      solid('shade', x, y + 1, z, 0.46, 0.39, 0.46, finish);
      solid('lens', x, top + 0.08, z, 0.19, 0.32, 0.19, finish);
    }
  }
  for (const head of p.heads) {
    const theta = head.bearing * rad,
      dx = Math.sin(theta),
      dz = -Math.cos(theta);
    const arm = globe ? (head.mountHeight < h ? 0.62 : 0) : twin
      ? 1.12
      : path || shape === 'suspended' || shape === 'railing'
        ? 0
        : shape === 'wall'
          ? 0.9
          : Math.min(2.4, 0.22 * h);
    const hx = x + arm * dx,
      hz = z + arm * dz,
      hy = y + (head.mountHeight ?? h);
    if (globe) {
      rod(x, y+h-0.76, z, hx, hy-0.22, hz, 0.085, finish);
    } else if (twin) {
      rod(x, hy + 0.2, z, x + dx * 0.6, hy + 0.6, z + dz * 0.6, 0.08, finish);
      rod(x + dx * 0.6, hy + 0.6, z + dz * 0.6, hx, hy + 0.42, hz, 0.08, finish);
      rod(hx, hy + 0.42, hz, hx, hy + 0.1, hz, 0.07, finish);
    } else if (arm) {
      rod(x, hy - 0.52, z, hx, hy, hz, 0.1, finish);
    }
    const rgb = kelvinRGB(head.kelvin);
    const tint = put && new THREE.Color().setRGB(...rgb, THREE.SRGBColorSpace);
    if (globe) {
      solid('round', hx, hy-0.22, hz, 0.28, 0.10, 0.28, finish);
      solid('lens', hx, hy, hz, 0.46, 0.49, 0.46, tint, 0, true);
    } else if (shape === 'railing') {
      solid('lens', hx, hy, hz, 0.24, 0.14, 0.24, tint, 0, true);
    } else if (path || twin || shape === 'suspended') {
      solid('shade', hx, hy + 0.03, hz, 0.68, 0.21, 0.68, path ? palette.rim : finish);
      solid('lens', hx, hy - 0.13, hz, 0.43, 0.33, 0.43, tint, 0, true);
    } else {
      solid('lens', hx, hy, hz, 0.43, 0.18, 0.89, palette.housing, -theta);
      solid('lens', hx, hy - 0.065, hz, 0.35, 0.095, 0.72, tint, -theta, true);
    }
    const street = head.role === 'roadway',
      cross = head.role === 'crossing';
    const [cx, cz] = head.target
      ? project(head.target)
      : [hx + dx * h * (street ? 0.55 : 0.15), hz + dz * h * (street ? 0.55 : 0.15)];
    const opticalHeight = hy - y;
    if (p.poolOnly) {
      // An airfield mast aimed at the apron: the pool centres `poolAhead` m ahead of the mast along the aim, radius `poolRadius`.
      paint(key, x + dx * p.poolAhead, z + dz * p.poolAhead, 0, p.poolRadius, p.poolRadius, rgb, p.poolStrength, true);
      continue;
    }
    paint(
      key,
      cx,
      cz,
      (cross ? head.bearing : p.streetBearing) * rad,
      opticalHeight * (cross ? 1.35 : street ? 2.45 : 1.75),
      opticalHeight * (cross ? 0.56 : street ? 1.18 : 1.45),
      rgb,
      cross ? 1 : 0.86,
    );
  }

  return {x, z, key};
}

export function lampMaterials(intensity) {
  const bodies = new THREE.MeshStandardMaterial({roughness: 0.72, metalness: 0.18});
  const luminous = new THREE.MeshStandardMaterial({roughness: 0.38});
  luminous.onBeforeCompile = (shader) => {
    shader.uniforms.streetPower = intensity;
    shader.fragmentShader =
      'uniform float streetPower;\n' +
      shader.fragmentShader
        .replace(
          '#include <color_fragment>',
          '#include <color_fragment>\n vec3 glassTint=diffuseColor.rgb; diffuseColor.rgb=mix(vec3(0.65,0.65,0.58),glassTint,streetPower);',
        )
        .replace(
          '#include <emissivemap_fragment>',
          '#include <emissivemap_fragment>\n totalEmissiveRadiance += glassTint * streetPower * 4.0;',
        );
  };
  return {bodies, luminous};
}

// Instanced meshes for batches of {form, isLit, items: [[matrix, tint, feature]]}; picking via featureAt.
export function lampMeshes(batches, shapes, {bodies, luminous}, color) {
  const meshes = [];
  for (const {form, isLit, items} of batches) {
    const mesh = new THREE.InstancedMesh(shapes[form], isLit ? luminous : bodies, items.length);
    items.forEach(([m, tint], i) => {
      mesh.setMatrixAt(i, m);
      mesh.setColorAt(i, tint.isColor ? tint : color(tint));
    });
    const records = items.map((item) => item[2]);
    mesh.userData.featureAt = (hit) => records[hit.instanceId];
    mesh.name = 'Lighting ' + form;
    mesh.computeBoundingSphere();
    meshes.push(mesh);
  }
  return meshes;
}

// A receiver material lit by a light field window (field.rect, world metres). Tile fields use this; the
// version 1 scene field keeps its own centred form below.
export function irradianceMaterial(original, field, intensity) {
  const mat = original.clone(),
    originalKey = original.customProgramCacheKey();
  const rect = {value: new THREE.Vector4(...field.rect)};
  mat.onBeforeCompile = (shader, renderer) => {
    original.onBeforeCompile(shader, renderer);
    shader.uniforms.streetPower = intensity;
    shader.uniforms.streetIrradiance = {value: field.texture};
    shader.uniforms.streetRect = rect;
    shader.vertexShader =
      'varying vec2 streetXZ;\n' +
      shader.vertexShader.replace(
        '#include <project_vertex>',
        '#include <project_vertex>\n streetXZ=(modelMatrix*vec4(transformed,1.0)).xz;',
      );
    shader.fragmentShader =
      'varying vec2 streetXZ; uniform vec4 streetRect; uniform sampler2D streetIrradiance; uniform float streetPower;\n' +
      shader.fragmentShader.replace(
        '#include <opaque_fragment>',
        'outgoingLight += diffuseColor.rgb * texture2D(streetIrradiance, (streetXZ-streetRect.xy)/streetRect.zw).rgb * streetPower * 1.15;\n#include <opaque_fragment>',
      );
  };
  mat.customProgramCacheKey = () => originalKey + '-street-irradiance-rect-v1';
  return mat;
}

export function buildStreetLighting(data, model, scene) {
  const {project, elevation, width, depth, roadDecks, monumentDecks} = model;
  const lamps = data.street_lighting?.features ?? [];
  const intensity = {value: 0};
  const fields = new Map(),
    batches = new Map();
  function field(key) {
    if (!fields.has(key)) fields.set(key, lightField(width, depth));
    return fields.get(key);
  }
  const decks = lampDecks(data.geography?.features ?? [], project, roadDecks, monumentDecks);
  const shapes = lampShapes();
  const colors = new Map();
  function color(rgb) {
    if (!colors.has(rgb)) colors.set(rgb, new THREE.Color(rgb));
    return colors.get(rgb);
  }
  for (const f of lamps) {
    let tile = null;
    lampParts(f, {project, elevation, decks}, (form, tint, isLit, matrix) => {
      tile ??= Math.floor(project(f.geometry.coordinates)[0] / 500) + ',' + Math.floor(project(f.geometry.coordinates)[1] / 500);
      const id = tile + '/' + form + (isLit ? '/lit' : '');
      if (!batches.has(id)) batches.set(id, {form, isLit, items: []});
      batches.get(id).items.push([matrix, tint, f]);
    }, (key, ...args) => field(key).paint(...args));
  }

  const {bodies, luminous} = lampMaterials(intensity);
  const meshes = lampMeshes(batches.values(), shapes, {bodies, luminous}, color);
  for (const mesh of meshes) scene.add(mesh);
  // Patch each receiver material once. Cloning the shared bridge material isolates other landmarks.
  const patched = new Map();
  function litMaterial(original, key) {
    const map = fields.get(key);
    if (!map || !original?.isMeshStandardMaterial) return original;
    if (!patched.has(key)) patched.set(key, new Map());
    const materials = patched.get(key);
    if (!materials.has(original)) {
      const mat = original.clone(),
        originalKey = original.customProgramCacheKey();
      mat.onBeforeCompile = (shader, renderer) => {
        original.onBeforeCompile(shader, renderer);
        shader.uniforms.streetPower = intensity;
        shader.uniforms.streetIrradiance = {value: map.texture};
        shader.uniforms.streetExtent = {value: new THREE.Vector2(width, depth)};
        shader.vertexShader =
          'varying vec2 streetXZ;\n' +
          shader.vertexShader.replace(
            '#include <project_vertex>',
            '#include <project_vertex>\n streetXZ=(modelMatrix*vec4(transformed,1.0)).xz;',
          );
        shader.fragmentShader =
          'varying vec2 streetXZ; uniform vec2 streetExtent; uniform sampler2D streetIrradiance; uniform float streetPower;\n' +
          shader.fragmentShader.replace(
            '#include <opaque_fragment>',
            'outgoingLight += diffuseColor.rgb * texture2D(streetIrradiance, streetXZ/streetExtent+0.5).rgb * streetPower * 1.15;\n#include <opaque_fragment>',
          );
      };
      mat.customProgramCacheKey = () => originalKey + '-street-irradiance-v1';
      materials.set(original, mat);
    }
    return materials.get(original);
  }
  function receive(mesh, key) {
    if (mesh.material) mesh.material = Array.isArray(mesh.material)
      ? mesh.material.map(m => litMaterial(m, key)) : litMaterial(mesh.material, key);
  }
  for (const mesh of scene.children)
    if (mesh.userData.lightingReceiver) receive(mesh, mesh.userData.lightingReceiver);
  for (const mesh of model.streetSpace.children)
    if (!mesh.isInstancedMesh && mesh.name !== 'wire') receive(mesh, 'ground');
  for (const deck of model.lightingDecks) {
    deck.group.traverse((mesh) => {
      if (!mesh.isInstancedMesh) receive(mesh, deck.id);
    });
  }
  return {
    meshes,
    setIntensity(value) {
      intensity.value = value;
    },
  };
}
