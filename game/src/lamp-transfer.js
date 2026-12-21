// The widest local X/Z axis emitted by lampParts is the 0.89 m housing.
// Rod length is on the Y axis, so the one-metre part filter drops every mesh.
export const HIDE_ALL_PARTS_M = 1;

// A coarse field is already painted. Only nearby leaves need individual light
// pools. Send the positions separately so reading the worker message doesn't
// reconstruct thousands of unused features, properties and head arrays.
export function packCoarseLamps(lamps, transfers) {
  if (!lamps?.length) return lamps;
  const coordinates = new Float64Array(2 * lamps.length);
  const rows = new Array(lamps.length);
  for (let i = 0; i < lamps.length; i++) {
    const [lon, lat] = lamps[i].geometry.coordinates;
    coordinates[2 * i] = lon;
    coordinates[2 * i + 1] = lat;
    rows[i] = JSON.stringify(lamps[i]);
  }
  transfers.add(coordinates.buffer);
  return {length: rows.length, coordinates, rows};
}

export function lampPosition(lamps, i) {
  if (!lamps.rows) return lamps[i].geometry.coordinates;
  return [lamps.coordinates[2 * i], lamps.coordinates[2 * i + 1]];
}

export function lampAt(lamps, i) {
  if (!lamps.rows) return lamps[i];
  const row = lamps.rows[i];
  if (typeof row === 'string') lamps.rows[i] = JSON.parse(row);
  return lamps.rows[i];
}
