// Falling snow: one Points object of a few thousand flakes. Flakes sit on a lattice fixed in the world, wrapped around the
// point the camera looks at, so they hold still against the ground when the camera moves and the box of falling snow
// grows with the viewing distance (a flake is a few centimetres from the street, a few decimetres from a rooftop view).
import * as THREE from 'three';

const VERTEX = /* glsl */`
  uniform float uTime;
  uniform vec3 uCenter;
  uniform float uBox;
  uniform float uSpeed;
  uniform float uSize;
  uniform float uScale;
  uniform float uAmount;
  varying float vAlpha;
  void main() {
    vec3 seed = position;
    float sway = sin(uTime * 0.55 + seed.x * 40.0) * 0.8 + sin(uTime * 0.37 + seed.z * 31.0) * 0.5;
    vec3 q = fract(seed - uCenter / uBox + vec3(sway * 0.015, -uTime * uSpeed / uBox * (0.7 + 0.6 * fract(seed.x * 7.0)), sway * 0.012));
    vec3 world = uCenter + (q - 0.5) * uBox;
    vec4 view = modelViewMatrix * vec4(world, 1.0);
    float depth = -view.z;
    float edge = smoothstep(0.0, 0.1, q.y) * (1.0 - smoothstep(0.86, 1.0, q.y));
    float near = smoothstep(1.5, 6.0, depth);
    float far = 1.0 - smoothstep(uBox * 0.9, uBox * 1.8, depth);
    float thin = step(fract(seed.y * 91.0), uAmount);
    vAlpha = edge * near * far * thin;
    gl_PointSize = clamp(uSize * (0.6 + 0.8 * fract(seed.z * 13.0)) * uScale / max(depth, 0.5), 1.4, 12.0);
    gl_Position = projectionMatrix * view;
  }`;

const FRAGMENT = /* glsl */`
  uniform vec3 uColor;
  uniform float uBright;
  varying float vAlpha;
  void main() {
    float d = length(gl_PointCoord - 0.5);
    float a = smoothstep(0.5, 0.12, d) * vAlpha;
    if (a < 0.01) discard;
    gl_FragColor = vec4(uColor * uBright, a * 0.9);
  }`;

export function createSnowfall({count = 9000, seed = 7} = {}) {
  const positions = new Float32Array(count * 3);
  let state = seed >>> 0 || 1;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
  for (let i = 0; i < positions.length; i++) positions[i] = random();
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  const uniforms = {
    uTime: {value: 0}, uCenter: {value: new THREE.Vector3()}, uBox: {value: 60}, uSpeed: {value: 1.3},
    uSize: {value: 0.06}, uScale: {value: 800}, uAmount: {value: 1}, uColor: {value: new THREE.Color('#f4f8ff')}, uBright: {value: 1},
  };
  const material = new THREE.ShaderMaterial({
    uniforms, vertexShader: VERTEX, fragmentShader: FRAGMENT, transparent: true, depthWrite: false, fog: false,
  });
  const points = new THREE.Points(geometry, material);
  points.name = 'Snowfall';
  points.frustumCulled = false;
  points.renderOrder = 20;
  points.visible = false;

  // `view`: {camera, target, pixelsHigh, time (s), night (0..1), amount (0..1)}.
  function update({camera, target, pixelsHigh, time, night = 0, amount = 1}) {
    const distance = camera.position.distanceTo(target);
    const box = THREE.MathUtils.clamp(distance * 0.9, 36, 320);
    uniforms.uBox.value = box;
    uniforms.uTime.value = time;
    uniforms.uCenter.value.set(target.x, target.y + box * 0.18, target.z);
    const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov ?? 50) / 2) / (camera.zoom || 1);
    uniforms.uScale.value = pixelsHigh / (2 * tan);
    // a larger box needs larger flakes to stay visible: 6 cm at 36 m, 30 cm at 320 m
    uniforms.uSize.value = 0.06 * Math.pow(box / 36, 0.9);
    uniforms.uBright.value = 0.55 + 0.45 * (1 - night);
    uniforms.uAmount.value = amount;
    points.visible = amount > 0.001;
  }

  return {points, update, dispose() { geometry.dispose(); material.dispose(); }};
}
