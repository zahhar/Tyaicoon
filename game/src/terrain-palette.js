import * as THREE from 'three';

// Display estimates for dry summer daylight, in sRGB. Shared by terrain and street meshes.
export const surface = {
  unknown: '#939892', asphalt: '#505459', parking: '#686d70', concrete: '#a4a6a4',
  hardstanding: '#9b9d9a', setts: '#77777a', paving: '#abb0af', plaza: '#c4c3bf',
  plazaBorder: '#8f9191', graniteInlay: '#b3948b', lightSetts: '#a5a4a3',
  kerb: '#a2a4a2', platform: '#a5a8a6', transit: '#5d595a', marking: '#e5e5dd',
  cycle: '#985e53', cyclePavers: '#a57166', water: '#688b8c',
  gravel: '#aca499', earth: '#8a7869', sand: '#c5b9a2', rubber: '#996c62',
  lawn: '#789369', meadow: '#8c996c', woodland: '#566d54', scrub: '#6b805c',
  turf: '#628771', rail: '#807d78', railHead: '#575e61', bridge: '#b7bab8',
  markingYellow: '#d9b443', markingDark: '#2a2c2f',
};

// A 1.5 m tile. The counts distinguish small granite setts from walking slabs.
// A neutral grain modulates albedo; the surface swatch supplies the main colour.
const courses = {stone: [8, 10], lightSetts: [8, 10], pavement: [3, 5], cyclePavers: [3, 5], platform: [3, 5]};

export function surfaceGrain(kind, size = 192) {
  const pattern = courses[kind];
  const pixels = new Uint8Array(size * size * 4);
  let seed = 134803;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const noise = seed / 4294967296;
      let value = 249 + (noise - 0.5) * 11;
      let warmth = 0;
      if (pattern) {
        const [cols, rows] = pattern;
        const cy = y / size * rows, row = Math.floor(cy);
        const cx = x / size * cols + (row % 2) * 0.5, col = Math.floor(cx) % cols;
        const stone = kind === 'stone' || kind === 'lightSetts';
        const n = Math.sin((col + 7) * 83.3 + row * 17.7) * 421.9;
        const variation = n - Math.floor(n);
        const u = cx % 1, v = cy % 1;
        const joint = Math.min(Math.min(u, 1-u) / cols, Math.min(v, 1-v) / rows);
        const edge = Math.max(0, 1 - joint / (stone ? 0.0035 : 0.0025));
        value = 236 + (variation - 0.5) * (stone ? 27 : 10) +
          (noise - 0.5) * (stone ? 13 : 7) - edge * (stone ? 32 : 21);
        if (stone) warmth = (variation - 0.5) * 9;
      }
      const i = (y * size + x) * 4;
      pixels[i] = Math.min(255, value + warmth);
      pixels[i + 1] = Math.min(255, value);
      pixels[i + 2] = Math.min(255, value - warmth);
      pixels[i + 3] = 255;
    }
  }
  return pixels;
}

const surfaceTextures = new Map();
export function streetTexture(kind) {
  if (surfaceTextures.has(kind)) return surfaceTextures.get(kind);
  const size = 192;
  const map = new THREE.DataTexture(surfaceGrain(kind, size), size, size);
  map.generateMipmaps = true;
  map.minFilter = THREE.LinearMipmapLinearFilter;
  map.magFilter = THREE.LinearFilter;
  map.needsUpdate = true;
  map.wrapS = map.wrapT = THREE.RepeatWrapping;
  map.colorSpace = THREE.SRGBColorSpace;
  map.anisotropy = 4;
  surfaceTextures.set(kind, map);
  return map;
}
