import * as THREE from 'three';

// Local metre coordinates keep the water pattern stable as the camera moves. Fountain water
// receives scene lighting, including the sun below the horizon, without per-nozzle lights.
export function fountainWater(clock, spray = false) {
  const material = new THREE.MeshStandardMaterial({
    color: spray ? '#e5f6f5' : '#658789', roughness: spray ? .29 : .32, metalness: .035,
    transparent: true, opacity: spray ? .85 : .89, depthWrite: false, side: THREE.DoubleSide,
  });
  material.userData.snow = 0;
  material.customProgramCacheKey = () => spray ? 'fountain-spray' : 'fountain-pool';
  material.onBeforeCompile = shader => {
    shader.uniforms.fountainSeconds = clock;
    shader.vertexShader = 'varying vec3 fountainPoint;\n' + shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
      fountainPoint = position;
      #ifdef USE_INSTANCING
        fountainPoint = (instanceMatrix * vec4(position, 1.)).xyz;
      #endif`);
    shader.fragmentShader = 'uniform float fountainSeconds; varying vec3 fountainPoint;\n' + shader.fragmentShader.replace(
      '#include <color_fragment>', '#include <color_fragment>\n' + (spray ? `
        vec3 p = fountainPoint;
        float vertical = p.y * 6. - fountainSeconds * 6.;
        float fibre = sin(p.x * 67. + p.z * 53. + .8 * sin(vertical));
        float mist = fibre * sin(p.z * 101. - p.x * 38. + vertical * .55);
        diffuseColor.a *= .72 + .26 * mist;
        diffuseColor.rgb *= 1. + .16 * mist;
      ` : `
        vec2 p = fountainPoint.xz;
        float phase = p.y * 5. + p.x * 1.8 + sin(p.x * 2.8 + fountainSeconds * .8);
        float crest = sin(phase + fountainSeconds * 2.1);
        float glint = pow(max(crest,0.),10.) * (.5 + .5 * sin(p.x * 12. - p.y * 4. + fountainSeconds));
        diffuseColor.rgb += vec3(.065,.092,.090) * glint;
      `));
  };
  return material;
}
