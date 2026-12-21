import {canApplyGraphics, graphicsUrl, presets, suggestedPreset} from '../graphics.js';
import './graphics.css';

export function installGraphics(hud, settings, motion, currentUrl) {
  const button = document.createElement('button');
  button.type = 'button';
  button.id = 'graphics-button';
  button.className = 'hud-icon hud-graphics';
  button.title = 'Graphics settings';
  button.setAttribute('aria-label', button.title);
  button.setAttribute('aria-haspopup', 'dialog');
  button.innerHTML = `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M3 6h3m5 0h10M3 12h10m5 0h3M3 18h5m5 0h8"/>
    <circle cx="8.5" cy="6" r="2.3"/><circle cx="15.5" cy="12" r="2.3"/><circle cx="10.5" cy="18" r="2.3"/>
  </svg>`;
  hud.append(button);

  const dialog = document.createElement('dialog');
  dialog.className = 'graphics-dialog';
  dialog.setAttribute('aria-labelledby', 'graphics-title');
  dialog.innerHTML = `<form>
    <header><h2 id="graphics-title">Graphics</h2>
      <button type="button" aria-label="Close graphics settings">×</button></header>
    <p class="graphics-stats"></p>
    <fieldset aria-label="Quality preset"></fieldset>
    <footer><span>Reloads this view</span><button type="submit">Apply &amp; reload</button></footer>
  </form>`;
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const list = form.querySelector('fieldset');
  const apply = form.querySelector('button[type=submit]');
  const rows = new Map();
  for (const key of ['auto', ...settings.available]) {
    const option = key === 'auto' ? {name: 'Automatic', detail: ''} : presets[key];
    const row = document.createElement('label');
    row.innerHTML = `<input type="radio" name="quality" value="${key}">
      <span><strong>${option.name}</strong><small>${option.detail}</small></span><em>Recommended</em>`;
    rows.set(key, row);
    list.append(row);
  }
  const refresh = () => { apply.disabled = !canApplyGraphics(settings, form.elements.quality.value); };
  button.addEventListener('click', () => {
    const fps = motion.fps();
    const suggestion = suggestedPreset(settings, fps);
    for (const [key, row] of rows) {
      row.hidden = key !== 'auto' && !settings.available.includes(key);
      row.querySelector('input').checked = key === settings.choice;
      row.querySelector('em').hidden = key !== suggestion;
    }
    rows.get('auto').querySelector('small').textContent = 'Device estimate · ' + presets[settings.recommended].name;
    const status = settings.profile.recovered ? 'Recovery mode' : 'Current quality';
    const reading = fps == null ? 'Move the camera to measure FPS' : `Camera · ${fps} FPS`;
    form.querySelector('.graphics-stats').textContent = `${status} · ${presets[settings.active].name} / ${reading}`;
    refresh();
    dialog.showModal();
    form.querySelector(':checked').focus({preventScroll: true});
  });
  form.addEventListener('change', refresh);
  form.querySelector('header button').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('keydown', event => event.stopPropagation());
  form.addEventListener('submit', event => {
    event.preventDefault();
    if (apply.disabled) return;
    const url = graphicsUrl(currentUrl(), form.elements.quality.value);
    if (url.href === location.href) location.reload();
    else location.replace(url);
  });
}
