import {t} from '../i18n.js';
// A walk remembers lightweight coordinates and selection keys, never tiles or geometry.
export function createWalk(button, fly, restore) {
  const trail = [];
  let active = null;
  function showOrigin() {
    const origin = trail.at(-1);
    button.hidden = !origin;
    button.textContent = origin ? t('← Back to {place}', {place: origin.label}) : '';
    button.title = button.textContent;
  }
  async function travel(pose, returning) {
    const move = active = {returning};
    const arrived = await fly(pose);
    if (active !== move) return;
    active = null;
    if (!arrived || !returning) return;
    const origin = trail.pop();
    showOrigin();
    await restore(origin);
  }
  button.addEventListener('click', () => {
    if (trail.length && !active?.returning) return travel(trail.at(-1).pose, true);
  });
  return {
    visit(origin, pose) {
      trail.push(origin);
      if (trail.length > 12) trail.shift();
      showOrigin();
      return travel(pose, false);
    },
    get flying() { return Boolean(active); },
  };
}

// A street name must match the full address prefix, not a suffix of a longer name.
export function streetGloss(glosses, address) {
  const street = address?.replace(/^(?:part of|beside) /, '').split(/\s+(?=\d)/, 1)[0];
  return glosses?.[street] || '';
}
