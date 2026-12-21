// Tile quadtree (HLOD), docs/MUNICIPAL.md. Leaves are the manifest's 500 m tiles (level 0). A parent at
// level L covers 2^L x 2^L leaves and is one merged tile built by the same compute code (geometry.js
// computeTile) with a drop size: elements narrower than dropSize(L) are left out. A parent is shown only
// where such an element projects below one pixel, i.e. at distances of at least dropSize(L) * pixelScale,
// pixelScale = viewport height / (2 tan(fov / 2)) from the live viewport. Building shells and roofs, trees,
// streets and ground are never dropped. Pure data; no THREE.

export const MAX_LEVEL = 6;

// Width in metres below which a level leaves elements out: 0.5 m at level 1 (markings, kerbs, wires, poles,
// sign faces, rail heads), doubling per level (doors and pits at 2, balconies at 3, roof plant at 4 and up).
export function dropSize(level) {
  return level > 0 ? 0.5 * 2 ** (level - 1) : 0;
}

// Pixels per metre at distance 1 m: an element of size s covers s * pixelScale / d pixels at distance d.
export function pixelScale(viewportHeight, fovDegrees) {
  return viewportHeight / (2 * Math.tan(fovDegrees * Math.PI / 360));
}

// Nearest distance at which a node of this level may be shown.
export function levelDistance(level, scale) {
  return dropSize(level) * scale;
}

export const nodeKey = (level, column, row) => level ? `L${level}:${column},${row}` : `${column},${row}`;

// Quadtree over the manifest's leaf tiles: Map key -> {key, level, column, row, leaves, children, parent}.
// Levels go up until at most four roots remain (and no further than MAX_LEVEL).
export function buildQuadtree(tiles) {
  const nodes = new Map();
  let current = tiles.map(entry => {
    const node = {key: nodeKey(0, entry.column ?? 0, entry.row ?? 0), level: 0, column: entry.column ?? 0, row: entry.row ?? 0,
      leaves: [entry], children: [], parent: null};
    nodes.set(node.key, node);
    return node;
  });
  for (let level = 1; level <= MAX_LEVEL && current.length > 4; level++) {
    const next = new Map();
    for (const child of current) {
      const column = Math.floor(child.column / 2), row = Math.floor(child.row / 2);
      const key = nodeKey(level, column, row);
      if (!next.has(key)) next.set(key, {key, level, column, row, leaves: [], children: [], parent: null});
      const node = next.get(key);
      node.children.push(child.key);
      node.leaves.push(...child.leaves);
      child.parent = key;
    }
    for (const node of next.values()) nodes.set(node.key, node);
    current = [...next.values()];
  }
  return nodes;
}

export function roots(nodes) {
  return [...nodes.values()].filter(node => !node.parent);
}

// Nodes to show: from the roots down, a node is taken when it is not in view (`visible(node)` false: skipped
// entirely), or when its level may be shown at its distance (`distance(node)`); otherwise its children are
// visited. Leaves are taken when in view. A node above `maxLevel` that would be taken is left out instead
// (nothing is drawn there but the base layer): phones never build the largest parents.
export function selectNodes(nodes, {visible, distance, scale, maxLevel = Infinity}) {
  const out = [];
  const visit = node => {
    if (!visible(node)) return;
    if (node.level === 0 || distance(node) >= levelDistance(node.level, scale)) {
      if (node.level <= maxLevel) out.push(node);
      return;
    }
    for (const key of node.children) visit(nodes.get(key));
  };
  for (const node of roots(nodes)) visit(node);
  return out;
}

// computeTile info for a parent: the parent's square as one tile of size leaf * 2^level, its drop size, a
// ground grid over existing leaves only, and a parcel raster density
// that still gives one texel per pixel at the level's nearest distance (min(leaf density, 1 / dropSize),
// at most 2048 texels across the parent, 1024 on phones).
export function parentInfo(info, {level, leaves}) {
  const leafSize = info.tile_size_m ?? 500;
  const size = leafSize * 2 ** level;
  const drop = dropSize(level);
  let ground = info.ground;
  if (ground) {
    const width = ground.x1 - ground.x0, depth = ground.z1 - ground.z0;
    const leafScale = ground.raster[0] / width;
    const scale = Math.min(leafScale, 1 / drop, (info.lean ? 1024 : 2048) / size);
    // All levels share the leaf mesh lattice: decimation changes boundary heights where a parent
    // meets a leaf or another parent and opens visible cracks.
    ground = {...ground, stride: 1, renderStride: 2 ** (level - 1), leafSize,
      leaves: new Set(leaves.map(entry => `${entry.column},${entry.row}`)),
      raster: [Math.max(2, Math.ceil(width * scale)), Math.max(2, Math.ceil(depth * scale))]};
  }
  // Far tier (REPORT.md section 21): from L2 up, irregular hips on a grid of four times the drop size and walls
  // without their sub-metre bands (building-fabric.js roofGrid); L1 and the leaves keep the full form.
  // Parents are built without the leaf-only geometry steps (info.roofTolerance, geometry-optimize.js; info.roofDetail,
  // fabric-roofs.js; info.stripTolerance, street-space.js; info.landmarkTiers, landmark-tiers.js), and baked parents are
  // keyed by this info, so it does not carry the settings.
  const {roofTolerance, roofDetail, stripTolerance, landmarkTiers, ...leaf} = info;
  return {...leaf, level, tile_size_m: size, leafSize, dropBelow: drop, ground, roofGrid: level >= 2 ? 4 * drop : 0};
}

// One render tile for a parent from its leaves' render files: owned sections concatenated, context and land
// cover without duplicates (a parcel spans several leaves), terrain as the leaves' windows (mosaicSampler).
// business_signs is a leaf-only section (docs/FIELDWORK.md rule 1) and is deliberately not listed here.
export function mergeTiles(children, {level, column, row}) {
  const out = {
    version: 3, level, column, row, bbox: null,
    buildings: [], geography: [], vegetation: children.some(c => c.vegetation) ? [] : null, land_cover: [],
    street_lighting: [], street_lighting_context: [], architecture: [], context: [], shorelines: [],
    terrain: null, terrainMosaic: [],
  };
  const owned = new Set(), lamps = new Set(), parcels = new Set(), context = new Map(), lampContext = new Map();
  for (const child of children) {
    const [w, s, e, n] = child.bbox;
    out.bbox = out.bbox ? [Math.min(out.bbox[0], w), Math.min(out.bbox[1], s), Math.max(out.bbox[2], e), Math.max(out.bbox[3], n)] : [w, s, e, n];
    out.buildings.push(...(child.buildings ?? []));
    for (const f of child.geography ?? []) {
      owned.add(f.id);
      out.geography.push(f);
    }
    if (child.vegetation) out.vegetation.push(...child.vegetation);
    out.architecture.push(...(child.architecture ?? []));
    for (const f of child.street_lighting ?? []) {
      lamps.add(f.id);
      out.street_lighting.push(f);
    }
    for (const f of child.land_cover ?? []) {
      if (f.id != null && parcels.has(f.id)) continue;
      parcels.add(f.id);
      out.land_cover.push(f);
    }
    for (const f of child.context ?? []) context.set(f.id, f);
    for (const f of child.street_lighting_context ?? []) lampContext.set(f.id, f);
    if (child.shorelines) out.shorelines.push(...child.shorelines);
    if (child.terrain) out.terrainMosaic.push({column: child.column, row: child.row, terrain: child.terrain,
      terrain_detail_height: child.terrain_detail_height});
  }
  for (const [id, f] of context) if (!owned.has(id)) out.context.push(f);
  for (const [id, f] of lampContext) if (!lamps.has(id)) out.street_lighting_context.push(f);
  // Halo parcels can arrive through any child. Preserve the source paint order
  // after deduplication so parents and leaves resolve overlaps consistently.
  out.land_cover.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  if (!out.terrainMosaic.length) out.terrainMosaic = null;
  return out;
}
