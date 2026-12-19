import {lightState,nightLook,windowSpec} from './building-light.js';
import {t} from './i18n.js';

// Read when used (getters), so the names follow the interface's language.
export const outdoorAdNames = {
  get billboard() { return t('Billboard'); }, get panel() { return t('Advertising panel'); },
  get banner() { return t('Advertising banner'); }, get 'poster-column'() { return t('Poster column'); },
};

// A word of the data in the interface's language ("Statue", "Residential"); a value the catalog does not know stays as the data has it.
export function readable(value) {
  return t(String(value ?? '').replaceAll('_',' ').replace(/^./, c => c.toUpperCase()));
}
// The title of an unnamed building from its use: one text per use, so a language can name each as one word.
const USE_TITLES = {residential: 'Residential building', office: 'Office building', retail: 'Retail building', industrial: 'Industrial building',
  hotel: 'Hotel building', public: 'Public building', mixed: 'Mixed building', service: 'Service building'};
export function buildingTitle(properties, architecture) {
  const activity = properties.activity;
  const name = activity?.mappedName || properties.name?.trim() || (!architecture?.overlay && architecture?.name);
  if (name) return name;
  if (activity?.addresses?.length) return activity.addresses[0].label;
  const use = activity?.use;
  if (use && use !== 'unknown') return USE_TITLES[use] ? t(USE_TITLES[use]) : t('{use} building', {use: readable(use)});
  return t('Building');
}

export function buildingSummary(properties, row, source, architecture) {
  const a = properties.activity;
  if (!a) { row(t('Building type'),readable(properties.building_type)); return; }
  const addresses = [...new Set(a.addresses.map(r => r.label))];
  row(t('Address'),addresses.join(' · '));
  row(t('Use'),readable(a.use));
  const purposes = a.registeredPurposes ?? [];
  row(t('Registered purpose'),[...new Set(purposes.map(r=>r.label || t('Code {code}',{code:r.code})))].join(' · '));
  row(t('Condition'),readable(a.condition));
  row(t('Building hours'),a.hours);
  const state = document.createElement('span');
  const hasWindows = architecture
    ? Boolean(nightLook.profiles?.workplaces?.[architecture.target] || architecture.parts?.some(part => part.illumination === 'window'))
    : Boolean(properties.fabric);
  state.dataset.buildingLighting = hasWindows ? 'windows' : 'shell';
  state.textContent = lightDescription(properties.buildingLight,hasWindows,architecture?.target);
  row(t('Light now'),state);
  if (a.facade) row(t('Facade installation'),a.facade.description);
  for (const unit of a.premises) {
    row(t('Premises'), [unit.name,readable(unit.category),unit.level != null && t('Level {level}',{level:unit.level}),unit.opening_hours].filter(Boolean).join(' · '));
  }
  return () => {
    row(t('Mapped type'),a.mappedType);
    row(t('Use evidence'),a.useEvidence);
    row(t('Condition evidence'),a.conditionEvidence);
    if (a.source) row(t('Building record'),source(a.source));
    row(t('Record date'),a.date);
    if (properties.name && a.mappedName && properties.name !== a.mappedName) row(t('Catalog name'),properties.name);
    for (const r of purposes) row(t('Building register'),source({name:[r.label || r.code,r.record,r.date].join(' · '),url:r.source}));
    for (const r of a.addresses) row(t('Address evidence'),source({name:[r.label,r.evidence,r.date,r.record].filter(Boolean).join(' · '),url:r.source}));
    for (const u of a.premises) row(t('Premises record'),source({name:[u.name || readable(u.category),u.date,u.membership].filter(Boolean).join(' · '),url:u.source}));
    if (a.facade) row(t('Facade source'),source({name:t('Installation · reviewed {date}',{date:a.facade.reviewed}),url:a.facade.source}));
  };
}

export function lightDescription(spec,hasWindows=true,id) {
  spec = windowSpec(spec,id);
  const s = lightState(spec);
  // Short phrases in a list, joined by " · ".
  const windows = !spec ? t('Window schedule unavailable') : spec.profile === 'dark' ? t('Interior lights off') :
    s.night <= .01 ? t('Daylight') : !hasWindows ? t('Interior glazing unmodeled') : t('Window lighting target {percent}%',{percent:Math.round(s.fraction*100)});
  const floor = hasWindows && spec?.groundHours && s.night > .01 ? ' · '+t('ground floor {percent}%',{percent:Math.round(s.ground*100)}) : '';
  return windows + floor + (spec?.facade ? ' · '+(s.facade ? t('facade lit') : t('facade off')) : '') +
    (spec ? ' · '+(s.hoursApplied ? t('simulation using mapped hours') : t('simulation')) : '');
}

export function visibleObject(object) {
  for (let node=object; node; node=node.parent) if (!node.visible) return false;
  return true;
}

// Models may consist of several shared meshes. The hit always belongs to the logical object at the root.
export function movingFeature(hit) {
  for (let node=hit.object; node; node=node.parent) {
    if (node.userData.inspectMoving) return node.userData.inspectMoving(hit);
  }
  return null;
}
