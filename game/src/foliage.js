// SPDX-License-Identifier: GPL-3.0-or-later
import * as THREE from 'three';

// Leaf colours (sRGB) that a tree of each form may take.
const LEAVES = {
  autumn: {
    lime: ['#c9a63c', '#d6b64a', '#a99a45', '#b98a35'], broadleaf: ['#b8743a', '#c48a3c', '#a5573a', '#c99f45', '#8f8a48', '#b99a48', '#7f8449'],
    birch: ['#d9b843', '#e0c65a', '#c9a73f'], columnar: ['#cdb045', '#b89a3e', '#9d9447'],
  },
  spring: {
    lime: ['#8fb05a', '#9abb62'], broadleaf: ['#8aa957', '#7d9f53', '#97b566'],
    birch: ['#a3c26c', '#afca78'], columnar: ['#8fae58', '#86a556'],
  },
};
// Fruit trees in blossom: what stands in a garden and is not tall.
const BLOSSOM = ['#e9d8da', '#f0e9e4', '#e3c9cf'], ORCHARD_M = 8, TWIGS = new THREE.Color('#5c5853');

// The grass tint shares a uniform between physical materials, just as snow does.
const grass = {tint: 0};
export let foliage = {season: 'summer', bare: 0};

export function setFoliage({snow, ...next}) {
  if (Object.keys(next).every(key => next[key] === foliage[key])) return;
  foliage = next;
  grass.tint = next.tint ?? -(next.fresh ?? 0) * (1 - next.bare);
}

// Tree ids survive different tile origins, ordering, HLOD parents and worker round trips.
// For old cells without ids keep the original position-based choice.
export function treeRank(id, x, z) {
  if (id == null) return Math.abs(Math.sin(x * 12.9898 + z * 78.233) * 43758.5453) % 1;
  let hash = 2166136261;
  for (const c of String(id)) hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  return ((hash ^ (hash >>> 15)) >>> 0) / 4294967296;
}

export const isBare = (form, rank = 0, stage = foliage) =>
  Object.hasOwn(LEAVES.autumn, form) && rank < stage.bare;

const colour = new THREE.Color(), target = new THREE.Color();
export function paintCrown(array, offset, form, rank, height, stage = foliage) {
  if (isBare(form, rank, stage)) {
    colour.fromArray(array, offset).lerp(TWIGS, 0.75).toArray(array, offset);
    return;
  }
  let tones = LEAVES[stage.season]?.[form];
  if (!tones || rank >= (stage.turned ?? 1)) return;
  let strength = stage.tint ?? stage.fresh;
  // Only short, orchard-like trees blossom. Stagger opening and fading within the window.
  if (stage.blossom && height < ORCHARD_M && (rank * 31) % 1 < 0.45 * stage.blossom) {
    tones = BLOSSOM;
    strength = 1;
  }
  const shade = 0.88 + 0.24 * ((rank * 97) % 1);
  target.set(tones[Math.floor(((rank * 13) % 1) * tones.length)]).multiplyScalar(shade);
  colour.fromArray(array, offset).lerp(target, strength).toArray(array, offset);
}

// Grass seen from above: level, and greener than it is red or blue.
export function dressTheSeason() {
  const {ShaderLib, ShaderChunk} = THREE;
  if (ShaderLib.standard.uniforms.cityGrass) return;
  for (const lib of [ShaderLib.standard, ShaderLib.physical]) lib.uniforms.cityGrass = {value: grass};
  ShaderChunk.lights_physical_pars_fragment = `
    struct CityGrass { float tint; };
    uniform CityGrass cityGrass;
  ` + ShaderChunk.lights_physical_pars_fragment;
  ShaderChunk.lights_physical_fragment = `
    if (cityGrass.tint != 0.0) {
      float seasonUp = dot(normal, viewMatrix[1].xyz);
      float grassy = smoothstep(0.0, 0.05, diffuseColor.g - max(diffuseColor.r, diffuseColor.b)) * smoothstep(0.90, 0.97, seasonUp);
      vec3 tint = cityGrass.tint > 0.0 ? vec3(1.34, 1.02, 0.80) : vec3(0.93, 1.13, 0.80);
      diffuseColor.rgb *= mix(vec3(1.0), tint, grassy * abs(cityGrass.tint));
    }
  ` + ShaderChunk.lights_physical_fragment;
}
