// Runtime-only tile preparation. Keep the low-level upload routines usable by
// the tile generator without pulling the viewer's streaming logic into it.
import {geometryUploader} from './gpu-upload.js';

export function tileTextures(group, lighting) {
  const textures = new Set(lighting), seen = new Set();
  function collect(material) {
    if (!material || seen.has(material)) return;
    seen.add(material);
    for (const value of Object.values(material)) if (value?.isTexture) textures.add(value);
  }
  group.traverse(({material}) => {
    if (Array.isArray(material)) material.forEach(collect);
    else collect(material);
  });
  return textures;
}

// Hidden tree levels and cascade copies start with empty, tiny instance
// buffers. On the first cull these are often replaced outright. Upload each
// shape once, keeping all populated, changed or large instance buffers.
export function tileGeometryUploader(renderer, group, maxBytes) {
  return geometryUploader(renderer, {
    traverse(visit) {
      const shapes = new Map();
      group.traverse(mesh => {
        if (!mesh.isMesh || mesh.isBatchedMesh || !mesh.geometry) return;
        if (mesh.isInstancedMesh && !mesh.visible && mesh.count === 0 &&
            mesh.instanceMatrix.count <= 16 && mesh.instanceMatrix.version === 0 && !mesh.instanceColor?.version) {
          if (!shapes.has(mesh.geometry)) shapes.set(mesh.geometry, mesh);
          return;
        }
        shapes.set(mesh.geometry, null);
        visit(mesh);
      });
      for (const mesh of shapes.values()) if (mesh) visit(mesh);
    },
  }, maxBytes);
}

// Object-dependent program variants of the tile's plain and instanced meshes
// (Three.js WebGLPrograms.getParameters). Keep uncommon objects separate.
function meshVariant(object) {
  const geometry = object.geometry, morph = geometry?.morphAttributes;
  if (!object.isMesh || object.isBatchedMesh || object.isSkinnedMesh || object.morphTexture ||
      morph?.position || morph?.normal || morph?.color) return object;
  const a = geometry.attributes;
  return (object.isInstancedMesh ? 1 : 0) | (object.instanceColor ? 2 : 0) |
    (object.receiveShadow ? 4 : 0) | (object.castShadow ? 8 : 0) |
    (a.color ? 16 : 0) | (a.color?.itemSize === 4 ? 32 : 0) | (a.tangent ? 64 : 0) |
    (a.uv ? 128 : 0) | (a.uv1 ? 256 : 0) | (a.uv2 ? 512 : 0) | (a.uv3 ? 1024 : 0);
}

// Three.js collects the entire target scene's lights on every compile.
// Submit the tile's own materials and their fade twins together, retaining
// the distinct material objects so the renderer owns their program lifetimes.
export function compileTile(renderer, group, camera, scene, live, twinsOn, twinsOff) {
  if (!live()) return;
  const seen = new Map(), entries = [], lists = [];
  let lights = false;
  group.traverse(object => {
    if (object.isLight) lights = true;
    if (!(object.isMesh || object.isPoints || object.isLine || object.isSprite) || !object.material) return;
    const key = meshVariant(object);
    const list = Array.isArray(object.material);
    const materials = list ? object.material : [object.material];
    if (list) lists.push([object, materials]);
    for (let i = 0; i < materials.length; i++) {
      const base = materials[i];
      if (!base) continue;
      let variants = seen.get(base);
      if (!variants) seen.set(base, variants = new Set());
      if (variants.has(key)) continue;
      variants.add(key);
      entries.push({object, base, i});
    }
  });
  if (!entries.length) return;
  const views = [];
  try {
    twinsOn();
    for (const {object, base, i} of entries) {
      const twin = Array.isArray(object.material) ? object.material[i] : object.material;
      const view = Object.create(object);
      view.material = twin && twin !== base ? [base, twin] : base;
      views.push(view);
    }
  } finally {
    twinsOff();
    // A material array can contain both a twin and a shader that has no
    // twin. setFading deliberately leaves such mixed lists alone.
    for (const [object, materials] of lists) object.material = materials;
  }
  // Like warmup.js, expose only the objects compile() needs. No live mesh
  // wears its temporary material when compileAsync starts polling.
  const visible = group.visible;
  try {
    if (lights) group.visible = true;
    return renderer.compileAsync({
      traverse: visit => views.forEach(visit),
      traverseVisible: visit => { if (lights) group.traverseVisible(visit); },
    }, camera, scene, live);
  } finally {
    group.visible = visible;
  }
}
