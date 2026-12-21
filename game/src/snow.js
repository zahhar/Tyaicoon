// SPDX-License-Identifier: GPL-3.0-or-later
import {ShaderChunk, ShaderLib} from 'three';
import {weather} from './weather.js';

// Three clones built-in uniforms per material, but keeps a plain struct's value by reference.
const uniform = {value: weather};
const declaration = `
  struct CityWeather { float snow; float ice; float sunward; };
  uniform CityWeather cityWeather;
`;
const ice = 'vec3(0.47, 0.56, 0.63)';

// Hash the four corners together. Integer coordinates keep adjacent tiles and fade twins in sync.
const patches = `
  float snowNoise(vec2 p) {
    uvec2 cell = uvec2(ivec2(floor(p)));
    const uint x = 0x9e3779b9u, y = 0x5bd1e995u, seed = 201u;
    uvec4 h = cell.x * x + cell.y * y + (seed + uvec4(0u, x, y, x + y));
    h = (h ^ (h >> 16u)) * 0x7feb352du;
    h = (h ^ (h >> 15u)) * 0x846ca68bu;
    vec4 v = vec4(h >> 8u) / 16777216.0;
    vec2 f = smoothstep(0.0, 1.0, fract(p));
    return mix(mix(v.x, v.y, f.x), mix(v.z, v.w, f.x), f.y);
  }
  // The cover at which a spot turns white, between 0 (first) and 1 (last). Level ground follows the noise alone.
  // Pitched surfaces follow the sun: the side turned from it whitens first and thaws last, steep ones shed sooner.
  float snowPatches(vec2 p, float up, float sunny) {
    float amount = cityWeather.snow;
    if (amount == 1.0 || up < 0.28) return amount;
    vec2 pixel = fwidth(p);
    float span = max(pixel.x, pixel.y), far = smoothstep(0.1, 0.4, span);
    // Rotate the fine octave. Two cubic steps approximate this noise's cumulative distribution,
    // so the fraction below the threshold tracks the requested cover even for the first dusting.
    float n = 0.5, pitched = 1.0 - smoothstep(0.95, 0.99, up);
    if (far < 1.0) n = mix(snowNoise(p), snowNoise(4.3 * (p + vec2(p.y, -p.x)) + 17.5), 0.27);
    float rank = smoothstep(0.0, 1.0, smoothstep(0.0, 1.0, n));
    float roof = clamp(0.40 + 0.75 * sunny + 0.5 * (1.0 - up) + 0.35 * (mix(n, 0.5, far) - 0.5), 0.0, 1.0);
    rank = mix(rank, roof, pitched);
    // A thawing edge is soft. Widen it with the pixel footprint too, tapering at both ends of the cover range.
    float edge = min(0.15 + 0.55 * min(span, 0.4), min(amount, 1.0 - amount));
    float mask = smoothstep(-edge, edge, amount - rank);
    return mix(mask, amount, far * (1.0 - pitched));
  }
`;

// At this point near ground, fabric and impostors have supplied their final colour and normal.
// The second column of the view matrix is world up in the same space as the fragment normal.
const snow = `
  #ifndef SNOW_CLEARED
  if (cityWeather.snow > 0.0) {
    #ifdef SNOW_WATER
      float cover = cityWeather.ice;
      vec3 tint = ${ice};
    #else
      float up = dot(normal, viewMatrix[1].xyz);
      float slope = 0.94 * smoothstep(0.28, 0.62, up);
      #if defined(SNOW_GROUND) || defined(SNOW_BASE)
        vec2 p = groundMetres / 3.0;
      #else
        // Undo the view rotation without another varying.
        vec2 p = (cameraPosition.xz - (vViewPosition * mat3(viewMatrix)).xz) / 3.0;
      #endif
      float sunny = dot(normal, viewMatrix[2].xyz) * cityWeather.sunward;
      float cover = snowPatches(p, up, sunny) * slope;
      vec3 tint = vec3(0.79, 0.83, 0.89);
      #ifdef SNOW_GROUND
        if (clearedApron) cover = 0.0;
      #endif
      #ifdef SNOW_BASE
        vec2 painted = paintedSurfaces();
        cover = mix(cover, cityWeather.ice, painted.y) * (1.0 - painted.x);
        tint = mix(tint, ${ice}, painted.y);
      #endif
    #endif
    diffuseColor.rgb = mix(diffuseColor.rgb, tint, cover);
    #ifdef STANDARD
      metalnessFactor *= 1.0 - cover;
      roughnessFactor = mix(roughnessFactor, 0.95, cover);
    #endif
  }
  #endif
`;

// Install before the first compile, including a dry opening. Distant massing uses Lambert.
export function installSnow() {
  if (ShaderLib.standard.uniforms.cityWeather) return;
  for (const lib of [ShaderLib.standard, ShaderLib.physical, ShaderLib.lambert]) lib.uniforms.cityWeather = uniform;
  for (const kind of ['physical', 'lambert']) {
    const pars = `lights_${kind}_pars_fragment`, body = `lights_${kind}_fragment`;
    ShaderChunk[pars] = declaration + patches + ShaderChunk[pars];
    ShaderChunk[body] = snow + ShaderChunk[body];
  }
}

// Street lighting and HLOD fade clones chain onBeforeCompile, but drop custom material.defines.
export function clearedStreet(shader) {
  shader.fragmentShader = '#define SNOW_CLEARED\n' + shader.fragmentShader;
}

// Plain geography water is unlit. Only hydrography surfaces go through physical lighting.
export function unlitWater(shader) {
  shader.uniforms.cityWeather = uniform;
  shader.fragmentShader = declaration + shader.fragmentShader.replace('#include <color_fragment>',
    `#include <color_fragment>
     if (cityWeather.ice > 0.0) diffuseColor.rgb = mix(diffuseColor.rgb, ${ice}, cityWeather.ice);`);
}
