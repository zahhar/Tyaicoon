// Only change the worker message. The baked file and the inline builder keep
// the original height arrays. Float64 preserves the sampler's JS precision.
export function packTerrainMosaic(windows) {
  if (!windows) return windows;
  return windows.map(window => {
    const terrain = window.terrain;
    const values = terrain?.elevations;
    if (!Array.isArray(values) || !values.length) return window;
    // A null sample means missing ground, not zero metres. Leave grids with
    // missing or non-numeric entries intact, including sparse array holes.
    for (let i = 0; i < values.length; i++) {
      if (typeof values[i] !== 'number') return window;
    }
    return {...window, terrain: {...terrain, elevations: new Float64Array(values)}};
  });
}
