// Select from all nearby simulation candidates only after testing the actual
// gameplay viewport. A small distance bias keeps vehicles near the budget
// boundary from swapping batches as their relative positions shift.
// The same choice over parallel arrays, without an object per car (road-traffic.js, every frame): indices of the
// visible cars, nearest first with the hysteresis bonus for those drawn before, at most `limit`.
export const TRAFFIC_HYSTERESIS_METRES = 25;
export function selectTrafficIndices(ids, distanceSquared, visible, count, previousIds, limit = 64, hysteresisMetres = TRAFFIC_HYSTERESIS_METRES) {
  const order = [];
  for (let i = 0; i < count; i++) if (visible[i]) order.push(i);
  const key = new Float64Array(count);
  for (const i of order) key[i] = Math.sqrt(distanceSquared[i]) - (previousIds.has(ids[i]) ? hysteresisMetres : 0);
  order.sort((a, b) => key[a] - key[b] || String(ids[a]).localeCompare(String(ids[b])));
  if (order.length > limit) order.length = limit;
  return order;
}
export function selectTrafficForRender(candidates, previousIds, limit = 64, hysteresisMetres = TRAFFIC_HYSTERESIS_METRES) {
  const eligible = candidates.filter(car => car.visible);
  eligible.sort((a, b) => {
    // Both producers measure squared planar distance. Convert to metres before
    // applying the hysteresis so the configured margin has physical meaning.
    const ad = Math.sqrt(a.distanceSquared) - (previousIds.has(a.id) ? hysteresisMetres : 0);
    const bd = Math.sqrt(b.distanceSquared) - (previousIds.has(b.id) ? hysteresisMetres : 0);
    return ad - bd || String(a.id).localeCompare(String(b.id));
  });
  return eligible.slice(0, limit).map(car => car.id);
}

export function trafficPointVisible(x, y, width, height, margin = 16) {
  return x >= -margin && x <= width + margin && y >= -margin && y <= height + margin;
}
