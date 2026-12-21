// SPDX-License-Identifier: GPL-3.0-or-later
const format = (stamp,zone) => new Intl.DateTimeFormat('en-GB',{
  timeZone:zone,hourCycle:'h23',hour:'2-digit',minute:'2-digit',
}).format(stamp);

export function eventLabel(info) {
  if(info.kind==='cancelled') return 'Cancelled';
  if(!info.event) return 'Scheduled';
  const d=info.delayMinutes;
  const delta=d===0?'On time':Math.abs(d)+' min '+(d<0?'early':'late');
  const next=info.event.slice(0,10)===info.scheduled.slice(0,10)?'':info.event.slice(5,10)+' ';
  return (info.kind==='actual'?'Actual ':'Est. ')+next+info.event.slice(11)+' · '+delta;
}

export function boardLines(m) {
  const b=m.boardInfo;
  if(!b) return [];
  return ['Scheduled '+b.scheduled.slice(11)+' local'+(b.event?' · '+eventLabel(b):''),
    b.source+' · '+(b.code?'Status':'Schedule')+' updated '+format(b.updatedAt,b.zone)];
}

function add(parent,tag,text) {
  const el=document.createElement(tag);
  el.textContent=text;
  parent.append(el);
  return el;
}

// Keep the small airport control off unrelated views. Build rows only on demand.
export function boardView(field,clock,source,zone) {
  const anchor=field.runways[0]?.ends.map(e=>e.threshold);
  if(!anchor?.[0] || !anchor[1]) return;
  const x=(anchor[0][0]+anchor[1][0])/2, z=(anchor[0][1]+anchor[1][1])/2;
  const panel=document.createElement('details');
  panel.className='flight-board';
  panel.hidden=true;
  const button=add(panel,'summary','Flights');
  const body=add(panel,'section','');
  document.body.append(panel);
  let snapshot;
  function show() {
    body.replaceChildren();
    if(!panel.open || !snapshot) return;
    const {mode,rows,updatedAt,date}=snapshot;
    add(body,'strong',source+' · '+date);
    add(body,'small',(mode==='status'?'Board':'Schedule')+' updated '+format(updatedAt,zone)+' local · Simulated paths');
    const list=add(body,'div','');
    const minute=Math.floor(clock.localSeconds()/60)%1440;
    let focus;
    for(const r of rows) {
      const row=add(list,'div','');
      add(row,'time',r.boardInfo.scheduled.slice(11));
      add(row,'b',r.flight_number||'—');
      add(row,'span',(r.direction==='arrival'?'From ':'To ')+(r.other_iata||'—'));
      const label=add(row,'small',eventLabel(r.boardInfo));
      if(r.boardInfo.kind==='cancelled'||r.boardInfo.delayMinutes>0) label.className='flight-late';
      if(!focus && r.minute>=minute-15) focus=row;
    }
    list.scrollTop=(focus??list.lastElementChild)?.offsetTop??0;
  }
  panel.ontoggle=show;
  panel.onkeydown=e=>{if(e.key==='Escape'){panel.open=false;button.focus();}};
  return {
    update(data) {
      snapshot=data;
      button.textContent=data?.mode==='status'?'Flight board':'Flight schedule';
      if(!data) panel.open=false;
      show();
    },
    frame(camera) {
      const p=camera.position;
      const hidden=!snapshot || !clock.live || (p.x-x)**2+(p.z-z)**2>2600**2 || p.y>2500;
      if(hidden!==panel.hidden) {
        panel.hidden=hidden;
        if(hidden) panel.open=false;
      }
    },
    dispose(){panel.remove();},
  };
}
