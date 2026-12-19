// Whether Christmas mode is on at load: ?christmas=1 or 0 wins, else the choice remembered for this session.
const KEY = 'tyaicoon.christmas';

export function wanted(search = globalThis.location?.search ?? '', storage = globalThis.sessionStorage) {
  const asked = new URLSearchParams(search).get('christmas');
  if (asked === '1' || asked === 'true') return true;
  if (asked === '0' || asked === 'false') return false;
  try { return storage?.getItem(KEY) === '1'; } catch { return false; }
}

export function remember(on, storage = globalThis.sessionStorage) {
  try { storage?.setItem(KEY, on ? '1' : '0'); } catch { /* storage may be off */ }
}
