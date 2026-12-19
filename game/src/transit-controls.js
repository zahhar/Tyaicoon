import {selectBody} from './transit-service.js';
import {t} from './i18n.js';

export function transitControls(index, reference, clock, openStreet, stateAt=index.state) {
  const get = id => document.getElementById('transit-'+id);
  const menu = get('trip'), follow = get('follow'), open = get('open');
  const params = new URLSearchParams(location.search);
  let selected = params.get('trip') || '', lastList, lastSelected, lastText;
  follow.checked = params.get('follow') === '1';
  get('panel').hidden = false;
  open.hidden = !openStreet;
  function select(id) {
    selected = id;
    menu.value = id;
    const url = new URL(location.href);
    if (id) url.searchParams.set('trip',id);
    else url.searchParams.delete('trip');
    history.replaceState(null,'',url);
  }
  menu.onchange = () => select(menu.value);
  // The roster is a new array at every road tick (20 a second): the list was rebuilt from it every tick, all trips in
  // service in the city sorted and turned into options, about a tenth of the phone page's main thread after a few
  // minutes (REPORT.md section 30). It is rebuilt only when the trips in service change, and while the panel is not
  // on screen only when the list is opened.
  let unfilled = null;  // trips in service not yet in the list (the panel was off screen)
  const sameTrips = (a, b) => {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  };
  function fill(active) {
    const options = [new Option(t('Select a vehicle'),'')];
    const trips = [...active];
    if (selected && !active.includes(index.byId.get(selected)) && index.byId.has(selected)) trips.push(index.byId.get(selected));
    trips.sort((a,b)=>a[1].localeCompare(b[1],'en',{numeric:true}) || a[5][0]-b[5][0]);
    for (const [id,route,mode,dest,,times] of trips) {
      const start = formatTime(times[0]);
      options.push(new Option(route+' · '+dest+' · '+start+' · '+mode,id));
    }
    menu.replaceChildren(...options);
    menu.value = selected;
    unfilled = null;
  }
  for (const type of ['pointerdown', 'focus', 'keydown']) menu.addEventListener(type, () => { if (unfilled) fill(unfilled); });
  const state = () => {
    const trip = index.byId.get(selected);
    return trip && stateAt(trip,clock.seconds());
  };
  open.onclick = () => {
    const current = state();
    if (current?.xy) { clock.saveForNavigation(); openStreet(current); }
  };
  function update(active) {
    if (!sameTrips(active, lastList) || selected !== lastSelected) {
      // The first list, and on screen (the panel laid out): now; otherwise when the list is opened.
      if (lastList === undefined || menu.offsetParent !== null || selected !== lastSelected) fill(active); else unfilled = active;
      const count = t('{n} in service', {n: active.length});
      if (get('count').textContent !== count) get('count').textContent = count;
      lastSelected = selected;
    }
    lastList = active;
    const current = state();
    const trip = index.byId.get(selected);
    let text = index.coupled ? t('Pick a vehicle to see the timetable and simulated arrival.') : t('Positions estimated from the published timetable.');
    if (current) {
      const stop = index.data.stops[current.stop];
      const nextStop = current.stopped ? index.data.stops[current.nextStop]?.[0] : null;
      const model = selectBody(reference.models ?? [],trip,index.data.date);
      const where = current.stopped ? t('At {stop} ({id})', {stop: stop[0], id: current.stop}) : t('Next stop {stop} ({id})', {stop: stop[0], id: current.stop});
      const arrival = index.coupled
        ? (current.serviceHeld ? t('Service held')
          : (nextStop ? t('Simulated arrival at {stop} {time}', {stop: nextStop, time: formatTime(current.eta)}) : t('Simulated arrival {time}', {time: formatTime(current.eta)}))
            +' · '+formatDeviation(current.delay))
          +' · '+t('Scheduled {time}', {time: formatTime(current.scheduledEta)})
          +(current.holding?' · '+t('Holding for timetable'):'')
          +(current.trafficYielding?' · '+t('Waiting for road traffic'):'')
          +(current.trafficMatched?'':' · '+t('Timetable travel estimate'))
        : t('Next arrival {time}', {time: formatTime(current.eta)});
      text = trip[1]+' → '+trip[3]+' · '+where+' · '+arrival
        +(current.xy?'':' · '+t('Position unavailable'))+(model?' · '+t('Estimated vehicle: {name}', {name: model.name}):'');
    } else if (trip) text = trip[1]+' → '+trip[3]+' · '+t('Outside service at this time');
    const info=get('info');
    if(current) {
      info.dataset.trip=current.trip[0];
      info.dataset.eta=current.eta;
      info.dataset.scheduledEta=current.scheduledEta;
      info.dataset.position=current.xy?.slice(0,2).join(',')??'';
    } else {
      delete info.dataset.trip;delete info.dataset.eta;delete info.dataset.scheduledEta;delete info.dataset.position;
    }
    if (text!==lastText) {info.textContent=text;lastText=text;}
    open.disabled = follow.disabled = !current?.xy;
    return current;
  }
  function reportRendered(ids) {
    const info=get('info'), rendered=String(ids.has(selected));
    if(info.dataset.rendered!==rendered)info.dataset.rendered=rendered;
  }
  function pending() {
    const message=t('Calculating transit for this time…');
    if(lastText!==message){get('info').textContent=message;lastText=message;}
    open.disabled=follow.disabled=true;
  }
  return {select,update,follow,reportRendered,pending,get selected(){return selected;}};
}
function formatTime(seconds) {
  return [Math.floor(seconds/3600), Math.floor(seconds/60)%60].map(n=>String(n).padStart(2,'0')).join(':');
}
function formatDeviation(seconds) {
  const rounded=Math.round(Math.abs(seconds));
  if(rounded===0)return t('On time');
  const duration=rounded<60 ? rounded+' s' : Math.floor(rounded/60)+' min '+rounded%60+' s';
  return seconds<0 ? t('{duration} early', {duration}) : t('{duration} late', {duration});
}
