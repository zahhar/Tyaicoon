// SPDX-License-Identifier: GPL-3.0-or-later
// This module also runs inline in the receiving page, before the game and its
// styles arrive. All illustration and typography work without a network request.
import {readTicket} from './journey-ticket.js';

const css=`
#flight-transfer {
  position:fixed;inset:0;z-index:2147483646;display:grid;place-items:center;overflow:hidden;
  color:#fff9e9;font:600 14px/1.35 system-ui,sans-serif;text-align:center;
  background:radial-gradient(ellipse at 70% 105%,#e09a67 0%,transparent 42%),
    linear-gradient(172deg,#081b31,#104453 56%,#69968d 82%,#ffcc91);
}
#flight-transfer::before {content:"";position:absolute;inset:0;opacity:.24;
  background:radial-gradient(1px 1px at 20% 30%,white,transparent) 0 0/79px 71px,
    radial-gradient(1.3px 1.3px at 63% 55%,white,transparent) 0 0/137px 117px}
#flight-transfer .travel-clouds {position:absolute;bottom:-1%;left:-6%;width:112%;height:28%;color:#0a2b3a}
#flight-transfer section {position:relative;width:min(78vw,660px);padding-bottom:6vh}
#flight-transfer small {color:#ffd78a;letter-spacing:.28em;font-size:clamp(10px,1.3vw,14px)}
#flight-transfer .travel-route {display:flex;align-items:center;justify-content:space-between;margin:5vh 0 3vh}
#flight-transfer b {font:700 clamp(21px,6.5vw,58px)/1 system-ui;letter-spacing:.035em}
#flight-transfer .travel-track {position:relative;width:38%;margin:0 4%;border-bottom:1px dashed #fff8}
#flight-transfer .travel-plane {position:absolute;left:50%;width:clamp(28px,5vw,52px);transform:translate(-50%,-50%);color:#ffd78a}
#flight-transfer span {font-weight:400;font-size:clamp(14px,2vw,18px);letter-spacing:.04em}
@media(prefers-reduced-motion:no-preference) {
  #flight-transfer .travel-plane {animation:air-cross 7s ease-in-out -2.7s infinite}
  #flight-transfer .travel-clouds {animation:air-drift 20s linear infinite alternate}
  @keyframes air-cross {0%{left:10%;opacity:.5}10%,90%{opacity:1}100%{left:90%;opacity:.5}}
  @keyframes air-drift {to{transform:translateX(-5%)}}
}`;

export function showTransfer(params) {
  const ticket=readTicket(params);
  if(!ticket||params.has('cam')||params.has('photo')||params.get('hud')==='0') return;
  const cover=document.createElement('div');
  cover.id='flight-transfer';
  cover.setAttribute('role','status');
  cover.innerHTML=`<style>${css}</style>
    <svg class="travel-clouds" aria-hidden="true" viewBox="0 0 1200 240" preserveAspectRatio="none" fill="currentColor">
      <path opacity=".3" d="M0 25 Q90 12 130 65 Q220 40 270 105 Q320 80 375 120 Q460 97 520 156 Q660 96 765 152 Q840 88 911 115 Q956 48 1030 76 Q1110 9 1200 42 V240 H0Z"/>
      <path opacity=".56" d="M0 109 Q65 62 128 103 Q198 96 246 154 Q360 126 435 177 Q515 160 610 216 Q689 159 762 176 Q852 128 939 159 Q1010 94 1098 125 Q1162 87 1200 90 V240 H0Z"/>
      <path d="M0 118 Q84 118 140 175 Q213 144 310 200 Q409 177 502 240 H702 Q810 190 871 206 Q960 164 1010 181 Q1090 136 1200 164 V240 H0Z"/>
    </svg>
    <section><small>TYAICOON AIR</small>
      <div class="travel-route"><b></b><div class="travel-track">
        <svg class="travel-plane" viewBox="0 0 48 48" fill="currentColor" aria-hidden="true">
          <path d="M47 24 Q45 21 39 21 H29 L15 3 H11 L18 21 L7 22 L3 16 H1 L3 24 L1 32 H3 L7 26 L18 27 L11 45 H15 L29 27 H39 Q45 27 47 24Z"/>
        </svg></div><b></b></div>
      <span>Preparing the approach…</span></section>`;
  const [from,to]=cover.querySelectorAll('b');
  from.textContent=ticket.fromAirport;
  to.textContent=ticket.toAirport;
  document.body.append(cover);
  // A cancelled navigation or failed module request must not lock the page.
  const timeout=setTimeout(remove,45000);
  function remove() {
    clearTimeout(timeout);
    window.removeEventListener('pagehide',remove);
    cover.remove();
  }
  window.addEventListener('pagehide',remove,{once:true});
  cover.addEventListener('ready',()=>{
    if(matchMedia('(prefers-reduced-motion: reduce)').matches) return remove();
    cover.style.pointerEvents='none';
    cover.animate([{opacity:1},{opacity:0}],{duration:420,fill:'both'}).finished.then(remove,remove);
  },{once:true});
}
