// The edge of the map in the haze. The city is a plot with nothing drawn beyond it, so without help roads, rails and water end in
// a straight cut against the pale sky. Every fogged material also takes the haze colour as it nears the edge of the plot: the
// factor is 0 FADE_M inside the edge and 1 on it, so trains and cars leave the plot into the same haze that covers the rest of
// the world (the fog colour follows the sky: pale by day, dusk blue at night). Like haze2.js this patches three.js's fog chunks
// once, before any program is built; the plot's bounds are written into the shader.
export const EDGE_FADE_M = 100;

// The same factor as the shader computes, for checks and for the places that need to know where things vanish.
export function edgeFadeAt(x, z, [x0, z0, x1, z1], fade = EDGE_FADE_M) {
  const inside = Math.min(x - x0, x1 - x, z - z0, z1 - z);
  const t = Math.min(1, Math.max(0, inside / fade));
  return 1 - t * t * (3 - 2 * t);
}

// Bounds of a scene frame (tiles.js sceneFrame): the plot is centred on the origin.
export const plotBounds = frame => [-frame.width / 2, -frame.depth / 2, frame.width / 2, frame.depth / 2];

const MIX = 'gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );';
const DEPTH = 'vFogDepth = - mvPosition.z;';
const VARYING_V = 'varying float vFogDepth;';
const VARYING_F = 'uniform vec3 fogColor;';
const num = v => v.toFixed(3);

export function patchEdgeFade(ShaderChunk, bounds, fade = EDGE_FADE_M) {
  if (ShaderChunk.fog_fragment.includes('vEdgeWorld')) return false;
  for (const [chunk, needle] of [['fog_fragment', MIX], ['fog_vertex', DEPTH], ['fog_pars_vertex', VARYING_V], ['fog_pars_fragment', VARYING_F]]) {
    if (!ShaderChunk[chunk].includes(needle)) throw new Error(`three.js chunk ${chunk} changed; the edge fade cannot patch it.`);
  }
  const [x0, z0, x1, z1] = bounds;
  ShaderChunk.fog_pars_vertex = ShaderChunk.fog_pars_vertex.replace(VARYING_V, `${VARYING_V}\n\tvarying vec3 vEdgeWorld;`);
  // The view matrix is a rotation and a shift, so the world position is the transpose applied to the shifted view position.
  ShaderChunk.fog_vertex = ShaderChunk.fog_vertex.replace(DEPTH, `${DEPTH}\n\tvEdgeWorld = transpose( mat3( viewMatrix ) ) * ( mvPosition.xyz - viewMatrix[ 3 ].xyz );`);
  ShaderChunk.fog_pars_fragment = ShaderChunk.fog_pars_fragment.replace(VARYING_F, `${VARYING_F}\n\tvarying vec3 vEdgeWorld;`);
  ShaderChunk.fog_fragment = ShaderChunk.fog_fragment.replace(MIX,
    `float edgeInside = min( min( vEdgeWorld.x - ${num(x0)}, ${num(x1)} - vEdgeWorld.x ), min( vEdgeWorld.z - ${num(z0)}, ${num(z1)} - vEdgeWorld.z ) );\n\tfogFactor = max( fogFactor, 1.0 - smoothstep( 0.0, ${num(fade)}, edgeInside ) );\n\t${MIX}`);
  return true;
}
