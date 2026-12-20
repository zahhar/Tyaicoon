// The German catalog: English source text -> Swiss Standard German (no ß, «guillemets», 24-hour time). One file per area,
// merged here, so a group can grow without touching the others. A catalog entry may be a function of the placeholders.
import station from './de-station.js';
import html from './de-html.js';
import hud from './de-hud.js';
import details from './de-details.js';
import main from './de-main.js';
import christmas from './de-christmas.js';
import radio from './de-radio.js';
import events from './de-events.js';

export default {...station, ...html, ...hud, ...details, ...main, ...christmas, ...radio, ...events};
