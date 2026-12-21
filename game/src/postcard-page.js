import {readTicket} from './journey-ticket.js';
import {greetingFor} from './opening-greeting.js';
import {buildingTime,clockFormatter} from './start-time.js';

// First paint only. No imports from the 3D viewer in this inline module.
export function selectPostcard(settings, params, {survey, reduced, last, index, now, travel}) {
  if (!settings || survey || reduced || (travel && readTicket(params)) || params.has('cam') || params.has('bench') || params.get('perf') === 'report' ||
      params.has('shots') || params.has('walk') || params.has('view') ||
      (params.has('scene') && params.get('scene') !== settings.scene) ||
      (params.has('intro') && params.get('intro') !== '3')) return -1;
  if (last > 0 && now-last < (settings.absence_days ?? 14)*86400000 && params.get('intro') !== '3') return -1;
  return last > 0 && Number.isInteger(index) && index >= 0 ? (index+1)%settings.shots.length : 0;
}

export function openingCopy(settings,hour) {
  const night=hour>=21 || hour<5;
  return {title:settings.title.toUpperCase(),ink:night?'#dceaff':'#ffffff',
    greeting:greetingFor(settings.greetings,hour).toUpperCase(),accent:'#ffe683'};
}

// One set of glyphs, first on the page and then on the two depth-tested meshes.
// The padded texture bounds are the same in CSS and the opening camera.
function line(text,font,fill,y,width,height,front) {
  const canvas=document.createElement('canvas');
  canvas.width=1300;
  canvas.height=450;
  const g=canvas.getContext('2d');
  if (!g || !text) return null;
  let plane;
  function paint() {
    g.resetTransform();
    g.clearRect(0,0,canvas.width,canvas.height);
    g.font=font;
    g.letterSpacing=front?'39px':'5.4px';
    const m=g.measureText(text);
    const tw=m.actualBoundingBoxLeft+m.actualBoundingBoxRight;
    const th=m.actualBoundingBoxAscent+m.actualBoundingBoxDescent;
    const fit=front?Math.max(.85,Math.min(1,tw/(th*8.6))):1;
    g.setTransform(1225/tw,0,0,370/th,37.5,40);
    g.shadowColor='rgba(12,21,32,.72)';
    g.shadowBlur=14;
    g.fillStyle=fill;
    if (front) {
      g.strokeStyle=fill;
      g.lineWidth=1.2;
      g.strokeText(text,m.actualBoundingBoxLeft,m.actualBoundingBoxAscent);
    }
    g.fillText(text,m.actualBoundingBoxLeft,m.actualBoundingBoxAscent);
    plane.width=width*fit*1300/1225;
    canvas.style.width=plane.width*100+'%';
    canvas.style.left=(.5-plane.width/2)*100+'%';
  }
  plane={canvas,paint,y,width,height:height*450/370};
  canvas.style.cssText='position:absolute;top:'+(y-plane.height/2)*100+'%;height:'+plane.height*100+'%';
  paint();
  return plane;
}

export function paintPostcard(settings, page, profiles, travel=false) {
  if (!settings) return;
  const params = new URLSearchParams(location.search);
  const key = 'opening.'+settings.scene;
  let previous;
  try { previous = JSON.parse(localStorage.getItem(key)); } catch {}
  const index = selectPostcard(settings,params,{travel,survey:!page.game, reduced:matchMedia('(prefers-reduced-motion: reduce)').matches,
    last:previous?.last,index:previous?.index,now:Date.now()});
  if (index < 0) return;
  // Fetch the same manifest the viewer will consume while its modules load.
  const link=document.createElement('link');
  link.rel='preload'; link.as='fetch'; link.crossOrigin='anonymous';
  link.href=settings.scene;
  document.head.append(link);
  const {hour}=buildingTime(page.instant,clockFormatter(profiles[0]?.timeZone));
  const {title,greeting,ink,accent}=openingCopy(settings,hour);
  const {study,landmark}=settings.shots[index];
  const phone=innerWidth<innerHeight;
  const flat=landmark.visible_height_m<landmark.height_m*1.35;
  const face="500 300px 'Big Shoulders Display'";
  const name=line(title,'bold 300px Futura, "Arial Black", sans-serif',ink,
    study.title_y+(flat?(phone ? .025:-.06):0),.914,.295*(phone ? .63:1),false);
  const hello=line(greeting,face,accent,study.greeting_y,.58*(phone?1.54:1),.104*(phone ? .58:1),true);
  if (!name || !hello) return;
  const cover=document.createElement('div');
  cover.id='postcard-title';
  cover.style.cssText='position:fixed;inset:0;z-index:2147483646;pointer-events:none;overflow:hidden;background:'+(page.color||'#293952');
  if(hour>=5 && hour<21) cover.style.backgroundImage='linear-gradient(#46668b99,#6686a74d 48%,#354e68a6)';
  cover.setAttribute('aria-label',title+' · '+greeting);
  hello.canvas.id='postcard-greeting';
  // Keep the text and its occasional highlight in the same moving frame.
  const heading=document.createElement('div');
  heading.style.cssText=name.canvas.style.cssText;
  name.canvas.style.cssText='display:block;width:100%;height:100%';
  heading.append(name.canvas);
  cover.append(heading,hello.canvas);
  document.body.append(cover);
  const ease='cubic-bezier(.33,0,.18,1)';
  const enter=heading.animate([{transform:'translateY('+((.5-name.y)/name.height*100)+'%)'},
    {transform:'translateY(0)'}],{duration:1250,easing:ease,fill:'both'});
  const welcome=hello.canvas.animate([{opacity:0,transform:'translateY(22%)'},
    {opacity:1,transform:'translateY(0)'}],{delay:240,duration:660,easing:ease,fill:'both'});
  // The closer greeting recedes faster. These tracks run on the compositor
  // even when the main thread is parsing the map or compiling shaders.
  const motion=[heading,hello.canvas].map((el,i)=>el.animate([
    {scale:i?'1.065':'1.045'}, {scale:i?'.85':'.92',offset:.27}, {scale:i?'.69':'.83'}
  ],{duration:15000,fill:'both'}));
  // Only a slow start needs a scan highlight. Mask it to the actual letters.
  function addGlint() {
    const mask=document.createElement('div'),light=document.createElement('div');
    mask.style.cssText='position:absolute;inset:0;overflow:hidden';
    mask.id='postcard-glint';
    const stencil='url("'+name.canvas.toDataURL()+'")';
    mask.style.webkitMaskImage=stencil;
    mask.style.maskImage=stencil;
    mask.style.webkitMaskSize=mask.style.maskSize='100% 100%';
    if (!mask.style.maskImage && !mask.style.webkitMaskImage) return;
    light.style.cssText='position:absolute;inset:0;background:linear-gradient(108deg,transparent 29%,#4fc9ffca 46%,#fff 51%,#ffe683b0 56%,transparent 68%)';
    mask.append(light);
    heading.append(mask);
    light.animate([{transform:'translateX(-90%)'},{transform:'translateX(90%)',offset:.57},
      {transform:'translateX(90%)'}],{delay:1000,duration:2750,iterations:Infinity,fill:'backwards'});
  }
  addGlint();
  document.body.classList.add('postcard-active');
  const stop = new AbortController();
  let timer = setTimeout(()=>end(false),15000);
  const state = window.__postcard = {
    settings,index,cover,stop,end,lines:[name,hello],
    fontReady:document.fonts.load(face,greeting).then(()=>{ if(!stop.signal.aborted)hello.paint(); }).catch(()=>{}),
    begin() {
      cover.addEventListener('transitionend',e=>{
        if(e.target===cover && e.propertyName==='opacity') cover.remove();
      },{signal:stop.signal});
      enter.finish(); welcome.finish();
      const scales=motion.map(track=>{
        track.pause();
        return parseFloat(getComputedStyle(track.effect.target).scale)||1;
      });
      clearTimeout(timer); timer=setTimeout(()=>end(false),9500);
      return scales;
    }
  };
  function end(remember=true) {
    if (stop.signal.aborted) return;
    clearTimeout(timer);
    stop.abort();
    cover.remove();
    document.body.classList.remove('postcard-active');
    if(remember) try { localStorage.setItem(key,JSON.stringify({last:Date.now(),index})); } catch {}
    window.__postcard=null;
    state.release?.();
  }
  for(const name of ['pointerdown','keydown','wheel','touchstart']) window.addEventListener(name,e=>{
    if(e.type==='keydown' && ['Shift','Control','Alt','Meta'].includes(e.key)) return;
    e.stopImmediatePropagation();
    if(e.cancelable) e.preventDefault();
    end();
  },{capture:true,passive:false,signal:stop.signal});
  window.addEventListener('pagehide',()=>end(false),{once:true,signal:stop.signal});
}
