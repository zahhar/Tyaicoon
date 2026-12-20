import assert from 'node:assert/strict';
import test from 'node:test';
import {EDGE_FADE_M, edgeFadeAt, patchEdgeFade, plotBounds} from '../src/edge-fade.js';

const chunks = () => ({
  fog_fragment: '#ifdef USE_FOG\n\tfloat fogFactor = smoothstep( fogNear, fogFar, vFogDepth );\n\tgl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );\n#endif',
  fog_vertex: '#ifdef USE_FOG\n\tvFogDepth = - mvPosition.z;\n#endif',
  fog_pars_vertex: '#ifdef USE_FOG\n\tvarying float vFogDepth;\n#endif',
  fog_pars_fragment: '#ifdef USE_FOG\n\tuniform vec3 fogColor;\n\tvarying float vFogDepth;\n#endif',
});

test('the factor is 0 well inside the plot, 1 on its edge and beyond, and smooth between', () => {
  const b = [-500, -400, 500, 400];
  assert.equal(edgeFadeAt(0, 0, b), 0);
  assert.equal(edgeFadeAt(500 - EDGE_FADE_M, 0, b), 0);
  assert.equal(edgeFadeAt(500, 0, b), 1);
  assert.equal(edgeFadeAt(0, -430, b), 1, 'beyond the edge nothing shows');
  const half = edgeFadeAt(500 - EDGE_FADE_M / 2, 0, b);
  assert.ok(Math.abs(half - 0.5) < 1e-9);
  assert.ok(edgeFadeAt(450, 0, b) < edgeFadeAt(480, 0, b), 'more haze closer to the edge');
  assert.equal(edgeFadeAt(480, 390, b), edgeFadeAt(480, 390, b));
  assert.ok(edgeFadeAt(480, 390, b) >= Math.max(edgeFadeAt(480, 0, b), edgeFadeAt(0, 390, b)), 'a corner is hazier than either side');
});

test('the plot is centred on the origin of the scene frame', () => {
  assert.deepEqual(plotBounds({width: 1000, depth: 800}), [-500, -400, 500, 400]);
});

test('the fog chunks are patched once, with the bounds written in, and stay fog-only', () => {
  const c = chunks();
  assert.equal(patchEdgeFade(c, [-485.2, -500.5, 485.2, 500.5], 100), true);
  assert.match(c.fog_pars_vertex, /varying vec3 vEdgeWorld;/);
  assert.match(c.fog_pars_fragment, /varying vec3 vEdgeWorld;/);
  assert.match(c.fog_vertex, /vEdgeWorld = transpose\( mat3\( viewMatrix \) \)/);
  assert.match(c.fog_fragment, /vEdgeWorld\.x - -485\.200, 485\.200 - vEdgeWorld\.x/);
  assert.match(c.fog_fragment, /fogFactor = max\( fogFactor, 1\.0 - smoothstep\( 0\.0, 100\.000, edgeInside \) \);\n\tgl_FragColor/);
  const once = JSON.stringify(c);
  assert.equal(patchEdgeFade(c, [0, 0, 1, 1]), false);
  assert.equal(JSON.stringify(c), once, 'a second call changes nothing');
  assert.throws(() => patchEdgeFade({...chunks(), fog_fragment: 'changed'}, [0, 0, 1, 1]), /changed/);
});
