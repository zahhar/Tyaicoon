// The free places of a car park from the operator's live answer (harness/parking.py names the endpoint and the houses). Plain data in and out.

const number = value => Number.isFinite(Number(value)) && value !== null && value !== '' ? Number(value) : null;

// {key: {name, kurzparker: {kapazitaet, belegt, frei, belegtProzent, freiProzent}}} -> the numbers of one house, or null when the answer has none.
export function readHouse(body, key) {
  const short = body?.[key]?.kurzparker;
  if (!short) return null;
  const capacity = number(short.kapazitaet);
  let free = number(short.frei);
  const occupied = number(short.belegt);
  if (capacity === null || capacity <= 0) return null;
  if (free === null && occupied !== null) free = capacity - occupied;
  if (free === null) return null;
  free = Math.max(0, Math.min(capacity, Math.round(free)));
  const freePercent = Math.round(free / capacity * 100);
  return {name: typeof body[key].name === 'string' ? body[key].name : key, capacity: Math.round(capacity), free, occupied: Math.round(capacity) - free, freePercent, occupiedPercent: 100 - freePercent};
}

// How roomy a house is: plenty above 40 % free, getting full below 15 %, full at none.
export function tone({free, freePercent}) {
  if (free <= 0) return 'full';
  if (freePercent < 15) return 'tight';
  return freePercent < 40 ? 'busy' : 'roomy';
}
