import {t} from '../i18n.js';
// Store identifiers only. No account, coordinates, timestamps or server requests.
export function discoveries(profile, store) {
  const keys=new Set(profile.items.map(item=>item.id));
  if (!keys.size || keys.has(undefined) || keys.size!==profile.items.length) throw Error('Expected unique discovery IDs');
  const key=profile.storageKey;
  if (store===undefined) { try { store=globalThis.localStorage; } catch {} }
  let saved=true, years=14;
  const found=new Set();
  function sync() {
    try {
      const raw=JSON.parse(store?.getItem(key) || '{}');
      if (Array.isArray(raw.found)) for (const id of raw.found) if (keys.has(id)) found.add(id);
      if (Number.isSafeInteger(raw.years)) years=Math.max(years,raw.years);
    } catch { /* Corrupt or unavailable storage leaves this visit playable. */ }
  }
  sync();
  function visit(item) {
    if (!keys.has(item.id)) return null;
    sync();
    const first=!found.has(item.id);
    if (!first && item.delay) years++;
    found.add(item.id);
    try { store.setItem(key,JSON.stringify({found:[...found],years})); saved=true; } catch { saved=false; }
    return {first,complete:first && keys.size===found.size};
  }
  return {visit, sync, has:id=>found.has(id), get count(){return found.size;},get saved(){return saved;},
    line:item=>item.delay ? item.line.replace('{years}',String(years)) : item.line};
}

export function challenge(profile, count, href) {
  const total=profile.items.length;
  const url=new URL(profile.home || '/',href);
  url.search='';
  url.hash='';
  return {title:profile.heading,text:t('I found {count}/{total} {city} secrets. Think you know {city} better than me?',{count,total,city:profile.city}),url:url.href};
}
