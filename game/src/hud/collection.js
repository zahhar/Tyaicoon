import './collection.css';
import {challenge,discoveries} from './secret-progress.js';
import {t} from '../i18n.js';

const egg='M16 3C10 3 5.5 15 5.5 20A10.5 10 0 0 0 26.5 20C26.5 15 22 3 16 3ZM8 12l5 4 3-5 4 5 4-4';
function icon(path=egg) {
  const ns='http://www.w3.org/2000/svg', svg=document.createElementNS(ns,'svg'), drawing=document.createElementNS(ns,'path');
  svg.setAttribute('viewBox','0 0 32 34');
  svg.setAttribute('aria-hidden','true');
  drawing.setAttribute('d',path);
  svg.append(drawing);
  return svg;
}
function el(tag, name, text) {
  const node=document.createElement(tag);
  node.className=name;
  if (text) node.textContent=text;
  return node;
}
function button(name,label,action) {
  const b=el('button',name,label);
  b.type='button';
  b.addEventListener('click',action);
  return b;
}
const pad=n=>String(n).padStart(2,'0');

export function createCollection(profile,hud) {
  const progress=discoveries(profile);
  const items=profile.items;
  const score=()=>pad(progress.count)+' / '+pad(items.length);
  const counter=button('secret-count','',open);
  const value=el('span','');
  counter.append(icon(),value);
  const notice=el('div','secret-reveal');
  notice.setAttribute('role','status');
  notice.setAttribute('aria-live','polite');
  notice.hidden=true;
  hud.append(counter,notice);
  function refresh() {
    value.textContent=score();
    counter.setAttribute('aria-label',t('Open collection. {count} of {total} secrets found',{count:progress.count,total:items.length}));
  }
  refresh();
  window.addEventListener('storage',e=>{
    if (e.key!==profile.storageKey) return;
    progress.sync();
    refresh();
    if (dialog.open) fill();
  });

  // Let the browser provide focus containment, Escape and inert background controls.
  const dialog=el('dialog','secrets-book');
  dialog.setAttribute('aria-label',profile.heading);
  dialog.addEventListener('keydown',e=>e.stopPropagation());
  dialog.addEventListener('close',()=>{counter.focus({preventScroll:true});});
  const section=el('section','secrets-page');
  const exit=button('secrets-exit','×',()=>dialog.close());
  exit.setAttribute('aria-label',t('Close collection'));
  const headline=el('h2','',profile.heading);
  const caption=el('div','secrets-kicker');
  const grid=el('div','secrets-grid');
  const detail=el('div','secrets-detail');
  detail.setAttribute('aria-live','polite');
  const share=button('secrets-share',t('Share your progress'),async()=>{
    const {shareScore}=await import('./secret-share.js');
    shareScore(section,profile,progress.count,challenge(profile,progress.count,location.href));
  });
  const note=el('small','secrets-local');
  section.append(exit,headline,caption,grid,detail,share,note);
  dialog.append(section);
  function choose(i) {
    const item=items[i];
    for (const cell of grid.children) if (!cell.disabled) cell.setAttribute('aria-pressed',String(cell===grid.children[i]));
    detail.replaceChildren(el('strong','',item.title), el('p','',item.fact));
  }
  function fill() {
    grid.replaceChildren();
    caption.textContent=score()+'   ·   '+t('Discovered');
    items.forEach((item,i)=>{
      const known=progress.has(item.id);
      const cell=button('secrets-cell','',()=>choose(i));
      cell.disabled=!known;
      cell.setAttribute('aria-label',known?item.title:t('Undiscovered'));
      cell.append(icon(known?item.icon:egg));
      grid.append(cell);
    });
    const complete=progress.count===items.length;
    detail.replaceChildren(el('strong','',complete?profile.award:progress.count?t('Choose a discovery'):t('Look a little closer')),
      el('p','',complete?profile.finish:progress.count?t('Every find has a story.'):t('Tap something that seems just a little out of place.')));
    note.textContent=progress.saved?t('Saved in this browser only'):t('Storage unavailable · This visit only');
  }
  function open() {
    if (!dialog.isConnected) document.body.append(dialog);
    fill();
    dialog.showModal();
  }
  let timeout, awardDue=false;
  function found(item) {
    const {first,complete}=progress.visit(item);
    awardDue ||= complete;
    refresh();
    const announce=(title,line,label)=>{
      notice.replaceChildren(el('span','secrets-kicker',label),el('strong','',title),el('span','',line),el('b','',score()));
      notice.hidden=false;
    };
    clearTimeout(timeout);
    announce(item.title,progress.line(item),first?'✦  '+t('Secret found')+'  ✦':'✦  '+t('Rediscovered')+'  ✦');
    const hide=()=>{notice.hidden=true;notice.replaceChildren();};
    timeout=setTimeout(()=>{
      if (!awardDue) return hide();
      awardDue=false;
      announce(profile.award,profile.finish,'✦  '+t('Collection complete')+'  ✦');
      timeout=setTimeout(hide,4800);
    },first?4000:2700);
  }
  return {found};
}
