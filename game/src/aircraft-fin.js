// Estimated planforms in metres, measured forward from the tail. Stretching a cabin must not stretch its fin.
// [fillet start, shoulder, root trailing edge, tip leading edge, tip trailing edge, shoulder height fraction]
const airbus = [8.8, 7.45, 1.15, 3.05, 1.22, .21];
const boeing = [10.8, 6.7, 1.85, 1.72, .12, .29];
const embraer = [8.3, 7.1, 1.1, 3.02, 1.38, .2];
const profiles = {
  A319:airbus, A320:airbus, A321:airbus, B738:boeing, B38M:boeing,
  BCS3:[8.6,7.2,1.35,3.2,1.45,.23], E190:embraer, E195:embraer,
  A333:[13.9,11.3,2.1,4.6,1.9,.19], CRJ9:[7.15,6.35,1.48,3.38,1.44,.22],
  AT76:[6,5.25,1.04,3.18,1.1,.22], DH8D:[6.85,5.85,1.06,3.22,1.12,.22],
  C25C:[3.65,3.18,.52,1.48,.57,.23], C172:[1.98,1.68,.22,.84,.21,.23],
  R44:[1.32,1.1,.17,.64,.14,.23]
};

export function finProfile(a, y) {
  const [width,shoulder,root,lead,trail,rise] = profiles[a.type.replace(/S$/,'')];
  const rotor=a.mount==='rotor';
  const piston=a.mount==='nose';
  const base=y+(rotor ? .28 : piston ? .035 : .23)*a.diameter;
  const top=rotor ? y+1.1*a.diameter : a.height;
  const height=top-base;
  // Fan from the trailing root so the concave dorsal fillet does not overlap the main face.
  const outline=[[root,0],[trail,1],[lead,1],[shoulder,rise],[width,rotor || piston ? 0 : .105]];
  // Measure clearance perpendicular to each swept edge. Half the horizontal chord would clip
  // a round emblem at the leading edge, especially on the steeply raked 737.
  const v=.51;
  const left=lead+(shoulder-lead)*v/(1-rise), right=trail+(root-trail)*v;
  const forward=Math.hypot(1,(shoulder-lead)/(height*(1-rise)));
  const aft=Math.hypot(1,(root-trail)/height);
  const clearance=(left-right)/(forward+aft);
  const centre=1-(right+clearance*aft)/width;
  const radius=Math.min(.21*height,.87*clearance);
  return {outline,width,base,height,centre,v,radius,root,trail};
}
