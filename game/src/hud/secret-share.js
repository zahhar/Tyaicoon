import {t} from '../i18n.js';
// Prepare the image before the share gesture. No game canvas, map position or secret identifiers.
function artwork(profile,count,url) {
  const canvas=document.createElement('canvas');
  canvas.width=1200;
  canvas.height=630;
  const c=canvas.getContext('2d');
  const sky=c.createLinearGradient(0,0,0,630);
  sky.addColorStop(0,'#061328'); sky.addColorStop(.64,'#204362'); sky.addColorStop(1,'#e09865');
  c.fillStyle=sky; c.fillRect(0,0,1200,630);
  c.fillStyle='#ffda93';
  for(let i=1;i<96;i++) {
    const x=(i*4831)%1200, y=(i*i*197)%430;
    if (x>145&&x<1055&&y>35) continue;
    const r=i%5?2:4;
    c.fillRect(x,y,r,r);
  }
  c.textAlign='center';
  c.font='600 35px "Barlow Semi Condensed",sans-serif';
  c.fillText('✦   '+profile.heading.toUpperCase()+'   ✦',600,93,1050);
  c.font='800 202px "Big Shoulders Display",sans-serif';
  c.fillStyle='#fff8e9';
  c.fillText(count+' / '+profile.items.length,600,292,960);
  c.font='600 46px "Barlow Semi Condensed",sans-serif';
  c.fillText(count===profile.items.length?profile.award:t('Think you know {city} better than me?',{city:profile.city}),600,382,1100);
  c.fillStyle='#061427';
  if (profile.skyline) c.fill(new Path2D(profile.skyline));
  else c.fillRect(0,535,1200,95);
  c.font='600 31px "Barlow Semi Condensed",sans-serif';
  c.fillStyle='#ffda93';
  c.fillText(new URL(url).hostname,600,589);
  canvas.setAttribute('aria-label',profile.heading+' '+count+' / '+profile.items.length);
  return canvas;
}

export function shareScore(section,profile,count,data) {
  const dialog=section.closest('dialog');
  if (!dialog?.open || section.hidden) return;
  const card=document.createElement('section');
  card.className='secrets-page secrets-card';
  const canvas=artwork(profile,count,data.url);
  const title=document.createElement('h2');
  title.textContent=t('Challenge a friend');
  const status=document.createElement('p');
  status.setAttribute('role','status');
  status.textContent=t('Your finds stay secret.');
  const send=document.createElement('button');
  send.className='secrets-share';
  const touch=matchMedia('(pointer:coarse)').matches && !matchMedia('(hover:hover)').matches;
  send.textContent=touch && navigator.share ? t('Share challenge') : t('Copy challenge');
  const save=document.createElement('a');
  save.className='secrets-save';
  save.textContent=t('Save card');
  save.download='city-secrets.png';
  save.href=canvas.toDataURL('image/png');
  let file;
  if (touch && navigator.canShare) canvas.toBlob(blob=>{
    if (blob) file=new File([blob],save.download,{type:'image/png'});
  });
  const back=document.createElement('button');
  back.className='secrets-back';
  back.textContent=t('Back to collection');
  function close() {
    dialog.removeEventListener('close',close);
    section.hidden=false;
    card.remove();
    if (dialog.open) section.querySelector('.secrets-share').focus();
  }
  back.onclick=close;
  dialog.addEventListener('close',close);
  send.onclick=async()=>{
    if (touch && navigator.share) {
      try {
        const payload={...data};
        if (file && navigator.canShare({...data,files:[file]})) payload.files=[file];
        await navigator.share(payload);
        return;
      } catch (e) { if (e.name==='AbortError') return; }
    }
    const text=data.text+' '+data.url;
    try {
      await navigator.clipboard.writeText(text);
      status.textContent=t('Challenge copied. Paste it anywhere.');
    } catch {
      const field=document.createElement('textarea');
      field.readOnly=true;
      field.value=text;
      status.replaceChildren(t('Copy this challenge'),field);
      field.select();
    }
  };
  card.append(title,canvas,send,save,status,back);
  section.hidden=true;
  dialog.append(card);
  send.focus();
}
