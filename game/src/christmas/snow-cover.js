// Snow cover: every lit material of the scene whitens where its surface faces up (roofs, ground, ledges), by one shared
// amount. The patch hangs off Material.onBeforeCompile for every material, because the viewer builds dozens of
// materials in as many modules, each with its own shader chain, and none of them should have to know about snow.
//
// A material that sets its own onBeforeCompile keeps it: the hook the program compiles is that one followed by the
// snow patch, and the program cache key stays the one the material already had plus a suffix. The patch is
// idempotent, so a material that copies another's hook (which already includes the patch) is patched once.
// `material.userData.snow` (default 1) scales how much of the cover a surface keeps: a plowed street keeps little.
import * as THREE from 'three';
import {wanted} from './state.js';

export const snowCover = {value: wanted() ? 1 : 0};

const ANCHOR = '#include <emissivemap_fragment>';
const MARK = 'uSnowCover';

export function snowBlock(keep) {
  return `
  {
    vec3 snowUp = normalize((viewMatrix * vec4(0.0, 1.0, 0.0, 0.0)).xyz);
    float snowFacing = smoothstep(0.50, 0.80, dot(normalize(normal), snowUp));
    float snowAmount = snowFacing * clamp(${MARK} * ${keep.toFixed(3)}, 0.0, 1.0);
    diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.90, 0.93, 0.97), snowAmount);
    #ifdef STANDARD
      roughnessFactor = mix(roughnessFactor, 0.92, snowAmount);
      metalnessFactor = mix(metalnessFactor, 0.0, snowAmount);
    #endif
  }`;
}

// Returns true when the shader was changed.
export function patchSnow(shader, keep = 1) {
  const source = shader.fragmentShader;
  if (typeof source !== 'string' || source.includes(MARK) || !source.includes(ANCHOR)) return false;
  shader.uniforms[MARK] = snowCover;
  shader.fragmentShader = `uniform float ${MARK};\n` + source.replace(ANCHOR, ANCHOR + snowBlock(keep));
  return true;
}

const keepOf = material => {
  const value = material?.userData?.snow;
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 1;
};

let installed = false;
export function installSnowCover() {
  if (installed) return;
  installed = true;
  const proto = THREE.Material.prototype;
  const base = Object.getOwnPropertyDescriptor(proto, 'onBeforeCompile')?.value ?? (() => {});
  const OWN = Symbol('own onBeforeCompile'), COMPOSED = Symbol('composed onBeforeCompile');
  Object.defineProperty(proto, 'onBeforeCompile', {
    configurable: true,
    get() {
      const own = Object.prototype.hasOwnProperty.call(this, OWN) ? this[OWN] : base;
      const cached = this[COMPOSED];
      if (cached?.own === own) return cached;
      const material = this;
      const composed = function(shader, renderer) {
        own.call(material, shader, renderer);
        patchSnow(shader, keepOf(material));
      };
      composed.own = own;
      composed.toString = () => String(own) + '|snow' + keepOf(material);
      Object.defineProperty(this, COMPOSED, {value: composed, configurable: true, writable: true, enumerable: false});
      return composed;
    },
    set(value) {
      Object.defineProperty(this, OWN, {value: typeof value === 'function' ? value : base, configurable: true, writable: true, enumerable: false});
    },
  });
}

installSnowCover();
