import './credits.css';
import {citySources,factDateLabel,webLink} from './credit-sources.js';
import three from '../../node_modules/three/LICENSE?raw';
import bvh from '../../node_modules/three-mesh-bvh/LICENSE?raw';
import mesh from '../../node_modules/meshoptimizer/LICENSE.md?raw';
import barlow from './fonts/OFL-Barlow.txt?raw';

function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function link(text, url) {
  const a = el('a',text);
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
function section(root,title) {
  const details = el('details');
  details.append(el('summary',title));
  root.append(details);
  return details;
}

function contributorLink([, name, url]) {
  const href = webLink(url);
  return href?.startsWith('https://') ? link(name, href) : null;
}

async function register(root, profile, data, scene) {
  const intro = el('section');
  root.append(intro);
  if (profile) {
    intro.append(el('h3',profile.city + ' · Original city artwork'),
      el('p',profile.year ? '© '+profile.year+' '+profile.author : profile.author));
    if (profile.cityLicense && webLink(profile.cityLicenseUrl))
      intro.append(link(profile.cityLicense, profile.cityLicenseUrl));
    if (profile.adaptation) intro.append(el('p',profile.adaptation));
    intro.append(el('p','Third-party data, references, trademarks and software retain their own terms.'));
    if (webLink(profile.repository)) intro.append(link(profile.harness+' · GPL-3.0-or-later', profile.repository));
  }
  const contributors = el('section');
  for (const card of profile?.cards ?? []) {
    const person = contributorLink(card);
    if (!person) continue;
    const row = el('p');
    row.append(person, document.createTextNode(' · ' + card[0]));
    contributors.append(row);
  }
  if (contributors.childElementCount) {
    contributors.prepend(el('h3','Contributors'));
    root.append(contributors);
  }
  if (data.sources?.some(s => /openstreetmap/i.test([s.name,s.url].join(' '))) || profile?.usesOSM)
    intro.append(el('h3','Geography'),link('© OpenStreetMap contributors','https://www.openstreetmap.org/copyright'),
    document.createTextNode(' · '),link('ODbL 1.0','https://opendatacommons.org/licenses/odbl/1-0/'));
  const ortho = data.base?.ground_imagery?.source;
  if (ortho?.map_credit) {
    const p = el('p',ortho.map_credit+' · ');
    if (webLink(ortho.license_evidence)) p.append(link(ortho.name,ortho.license_evidence));
    intro.append(p);
  }
  const factsDate = factDateLabel(data.facts?.built);
  if (factsDate) intro.append(el('p',factsDate));
  if (data.liveTransit?.date) intro.append(el('p','Transit service date '+data.liveTransit.date));
  const sources = el('div');
  root.append(sources);
  const notices = section(root,'Type & software');
  for (const [name,text] of [['Barlow Semi Condensed',barlow],['Three.js',three],['three-mesh-bvh',bvh],['meshoptimizer',mesh]]) {
    section(notices,name).append(el('pre',text));
  }
  for (const name of ['big-shoulders-display','syne','unbounded']) {
    notices.append(link(name.replaceAll('-',' ')+' · SIL OFL','/fonts/intro/OFL-'+name+'.txt'),el('br'));
  }
  function draw(facts) {
    sources.replaceChildren();
    for (const [title, rows] of citySources(data,facts)) {
      const group = section(sources,title+' · '+rows.length);
      group.addEventListener('toggle', () => {
        if (!group.open || group.childElementCount > 1) return;
        for (const row of rows) {
          const item = el('article');
          item.append(row.url ? link(row.name,row.url) : el('b',row.name));
          if (row.date) item.append(el('small',row.date));
          if (row.credit) item.append(el('p',row.credit));
          if (row.terms) item.append(row.license ? link(row.terms,row.license) : el('p',row.terms));
          group.append(item);
        }
      });
    }
  }
  if (!data.facts?.file) return draw();
  const url = new URL('sources.json',new URL(data.facts.file,scene));
  const note = el('p','Loading source records…');
  sources.append(note);
  try {
    if (url.origin !== location.origin) throw Error();
    const response = await fetch(url);
    if (!response.ok) throw Error();
    draw(await response.json());
  } catch {
    draw();
    sources.prepend(el('p','Additional register records unavailable.'));
    if (url.origin === location.origin && webLink(url.href)) sources.append(link('Open source file',url.href));
  }
}

export function openCredits({profile,data,scene,reducedMotion}) {
  const dialog = el('dialog',null,'film');
  dialog.setAttribute('aria-label','Who made it?');
  dialog.innerHTML = `
    <header><span class="film-label">Who made it?</span><button class="film-close" aria-label="Back to map" autofocus>×</button></header>
    <div class="film-stage">
      <section class="film-author">
        <p class="film-label"></p><h2></h2>
      </section>
      <div class="film-reel">
        <div class="film-star" aria-hidden="true">✦</div>
        <div class="film-page"></div>
        <div class="film-player">
          <button aria-label="Previous credit">‹</button><button class="film-play"></button>
          <span class="film-count"></span><button aria-label="Next credit">›</button>
        </div>
      </div>
      <section class="film-list" hidden tabindex="0" aria-label="Data and licences"></section>
    </div>
    <footer><button class="film-switch" aria-expanded="false">Data & licences</button></footer>`;
  const find = selector => dialog.querySelector(selector);
  const list = find('.film-list'), reel = find('.film-reel'), toggle = find('.film-switch');
  const cityRepo = webLink(profile?.cityRepository);
  if (cityRepo?.startsWith('https://')) {
    const label = new URL(cityRepo).hostname === 'github.com' ? 'City on GitHub' : 'City repository';
    find('footer').append(link(label+' ↗',cityRepo));
  }
  const pages = profile?.cards ?? [];
  const page = find('.film-page'), [prev,play,next] = dialog.querySelectorAll('.film-player button');
  let i = 0, paused = reducedMotion || matchMedia('(prefers-reduced-motion: reduce)').matches, loaded = false;
  function playback() {
    play.setAttribute('aria-label',paused?'Play credits':'Pause credits');
    play.textContent = paused?'▶':'Ⅱ';
    page.classList.toggle('paused',paused);
  }
  function show(index) {
    i = (index+pages.length)%pages.length;
    const [role,names] = pages[i];
    const panel = el('div'), credit = el('strong');
    const person = contributorLink(pages[i]);
    if (person) person.onfocus = () => { paused = true; playback(); };
    credit.append(person ?? names);
    panel.append(el('p',role,'film-label'),credit);
    page.replaceChildren(panel);
    find('.film-count').textContent = String(i+1).padStart(2,'0')+' / '+String(pages.length).padStart(2,'0');
    playback();
  }
  function step(n) { paused = true; show(i+n); }
  page.addEventListener('animationend',e=>{
    if (e.animationName==='credit-cycle' && !paused && !reel.hidden && dialog.open) show(i+1);
  });
  prev.onclick = () => step(-1);
  next.onclick = () => step(1);
  play.onclick = () => { paused = !paused; playback(); };
  function sources(on) {
    dialog.classList.toggle('reading',on);
    list.hidden = !on;
    reel.hidden = on;
    toggle.textContent = on?'Back to credits':'Data & licences';
    toggle.setAttribute('aria-expanded',String(on));
    if (on && !loaded) {
      loaded = true;
      register(list,profile,data,scene);
    }
    if (on) list.focus({preventScroll:true});
  }
  dialog.onkeydown = event => {
    event.stopPropagation();
    if (reel.hidden) return;
    if (['ArrowLeft','ArrowRight'].includes(event.key)) {
      event.preventDefault();
      step(event.key==='ArrowLeft'?-1:1);
    }
  };
  find('.film-close').onclick = () => dialog.close();
  toggle.onclick = () => sources(list.hidden);
  dialog.addEventListener('close',()=>dialog.remove(),{once:true});
  document.body.append(dialog);
  dialog.showModal();
  if (!profile || !pages.length) {
    find('.film-author').hidden = toggle.hidden = true;
    return sources(true);
  }
  const author = find('.film-author');
  author.querySelector('p').textContent = profile.role;
  author.querySelector('h2').textContent = profile.author.replace(' ','\n');
  if (webLink(profile.linkedin)) author.append(link('LinkedIn ↗',profile.linkedin));
  if (webLink(profile.authorUrl)) author.append(link('Profile ↗',profile.authorUrl));
  if (webLink(profile.repository)) author.append(link(profile.harness+' ↗',profile.repository));
  show(0);
}
