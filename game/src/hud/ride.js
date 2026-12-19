import {Vector3} from 'three';
import {t} from '../i18n.js';

// A bus stays selectable when its detailed meshes give way to a shared
// instanced box. Work only on a click and use the rendered body sections.
export function nearbyTransit(bodies, camera, pointer, width, height, padding) {
  const a = new Vector3(), b = new Vector3();
  let best = null, score = Infinity;
  for (const body of bodies) {
    const {x,y,z,dx,dz,length} = body;
    const u = dx * length * .5, v = dz * length * .5;
    a.set(x-u,y+1.6,z-v).project(camera);
    b.set(x+u,y+1.6,z+v).project(camera);
    if (Math.abs(a.z)>1 || Math.abs(b.z)>1) continue;
    const ax=(a.x-pointer.x)*width/2, ay=(a.y-pointer.y)*height/2;
    const sx=(b.x-a.x)*width/2, sy=(b.y-a.y)*height/2;
    const size=sx*sx+sy*sy;
    if (size<25) continue;
    const t=Math.max(0,Math.min(1,-(sx*ax+sy*ay)/size));
    const dist=Math.hypot(ax+t*sx,ay+t*sy);
    const radius=Math.min(10,Math.sqrt(size)*1.5/length);
    if (dist>padding+radius || dist>=score) continue;
    score=dist;
    best={id:body.id,point:new Vector3(x+(2*t-1)*u,y+1.6,z+(2*t-1)*v)};
  }
  return best;
}

// Lock to the trip, never to the reusable render mesh or the route number.
export function createRide({button, controls, camera, getTransit, reducedMotion, onStart}) {
  let trip = null, route = '', following = false, approaching = false, token = 0, last;
  const point = new Vector3(), shift = new Vector3();
  function anchor() {
    if (!trip) return null;
    const body = getTransit()?.footprints().find(b=>b.id===trip);
    return body ? point.set(body.x,body.y+3.9,body.z) : null;
  }
  function paint() {
    button.hidden = !trip;
    button.setAttribute('aria-pressed',String(following));
    button.textContent = following ? t('Stop following · {route}', {route}) : t('Follow {route}', {route});
  }
  function stop() {
    if (!following) return;
    token++;
    following = false;
    if (approaching) controls.cancelMotion();
    approaching = false;
    paint();
  }
  function select(id) {
    stop();
    const row = getTransit()?.index.byId.get(id);
    trip = row ? id : null;
    route = row?.[1] ?? '';
    paint();
  }
  async function toggle() {
    if (following) return stop();
    const target = anchor();
    if (!target) return select(null);
    const request = ++token;
    onStart();
    following = approaching = true;
    paint();
    const landed = await controls.flyTo({target, distance:Math.min(115,Math.max(58,controls.getDistance())), polar:.80},
      {instant:reducedMotion, duration:.65});
    if (request !== token) return;
    approaching = false;
    if (!landed) return stop();
    last = null;
  }
  function frame(now) {
    if (!following || approaching) return;
    if (controls.busy()) return stop();
    const target = anchor();
    if (!target || target.distanceTo(controls.target)>160) return stop();
    // Translate both ends by the same amount, as in the survey camera.
    // Smooth the 25 Hz vehicle samples without locking the viewing angle.
    const dt = last == null ? 16 : Math.max(0,now-last);
    last = now;
    shift.subVectors(target,controls.target).multiplyScalar(reducedMotion ? 1 : 1-Math.exp(-dt/105));
    if (shift.lengthSq()<1e-6) return;
    controls.target.add(shift);
    camera.position.add(shift);
  }
  button.addEventListener('click',toggle);
  controls.addEventListener('input',stop);
  window.addEventListener('keydown',e=>{ if(e.key==='Escape') stop(); });
  return {select,anchor,frame,stop};
}
