// SPDX-License-Identifier: GPL-3.0-or-later
import {airframes} from './airframes.js';
import {aircraftAliases as aliases} from './aircraft-types.js';

// Representative still-air speeds in m/s, estimated for simulation only.
// [approach, touchdown, rotation, initial climb, climb after acceleration]
const values = {
  A319: [68, 64, 72, 81, 110], A320: [69, 65, 73, 82, 110],
  A321: [72, 68, 76, 85, 110], B738: [70, 66, 74, 83, 110],
  B38M: [70, 66, 74, 83, 110], BCS3: [67, 63, 71, 80, 105],
  E190: [65, 61, 69, 78, 100], E195: [67, 63, 71, 80, 100],
  CRJ9: [66, 62, 70, 79, 100], AT76: [56.6, 51, 56, 65, 85],
  DH8D: [58, 53, 58, 67, 90], A333: [72, 67, 78, 88, 115],
  WIDE: [75, 70, 81, 92, 120], C25C: [53, 49, 55, 63, 88],
  C172: [30, 26, 30, 35, 38]
};
const rotors = new Set(('R22 R44 R66 EC135 H120 H125 H130 H135 H145 H160 H175 H215 H225 EC20 EC25 EC30 EC35 EC45 '+
  'EC55 EC75 EC85 AS32 AS50 AS55 AS65 B06 B407 B412 B429 B505 B212 B206 S61 S76 S92 '+
  'A109 A119 A139 A169 A189 AW09 AW10 AW39 AW69 AW89 MD52 MD60 MD90 MI8 MI2 MI1 '+
  'MI26 KA26 KA32 BK17 B105 NH90 H2T H1P H2P').split(' '));
const profiles = Object.fromEntries(Object.entries(values).map(([key,v])=>[key,Object.freeze({
  approach:v[0], touchdown:v[1], rotation:v[2], initialClimb:v[3], climb:v[4], status:'Estimated'
})]));
export const flightSpeedStatus = 'Estimated';
const code = type => typeof type==='string'?type.trim().toUpperCase():'';
const modelCode = key => Object.hasOwn(aliases,key)?aliases[key]:key;
function rotor(key) {
  return rotors.has(key) || /^H(?:1|2)T$/.test(key);
}
export function flightAirframe(type) {
  const id=modelCode(code(type));
  return Object.hasOwn(airframes,id)?airframes[id]:airframes.A320;
}
export function flightTypeKnown(type) {
  const key=code(type);
  return rotor(key) || Object.hasOwn(airframes,modelCode(key));
}
export function flightSpeeds(type) {
  const key=code(type);
  if(rotor(key)) return null;
  const id=modelCode(key);
  if(id==='A319S' || id==='A320S' || id==='A321S') return profiles[id.slice(0,4)];
  if(Object.hasOwn(profiles,id)) {
    if(id==='A333' && /^(A35|A38|B7[478]|B77)/.test(key)) return profiles.WIDE;
    return profiles[id];
  }
  if(/^(AT[47]|DH8)/.test(key)) return profiles.AT76;
  if(/^(E1|E2|CRJ)/.test(key)) return profiles.E190;
  if(/^(A3[0345]|B7[4678])/.test(key)) return profiles.WIDE;
  if(/^B73/.test(key)) return profiles.B738;
  return profiles.A320;
}

// Gate at 10 km before threshold to touchdown. Flare covers the final 400 m.
export function arrivalFinalSeconds(type, touchS=300) {
  const s=flightSpeeds(type);
  if(!s) return null;
  return (10000+touchS-400)/s.approach + 800/(s.approach+s.touchdown);
}

// Conservative bound allowing the line-up point to lie 20% along the runway.
export function flightMinRunway(type) {
  const s=flightSpeeds(type);
  return s ? takeoffDistance(s.rotation)/.8 : null;
}

const takeoffDistance = rotation => (rotation*rotation-4.5*4.5)/4+2*rotation;

// Keep the same acceleration and model lower rotation and initial climb
// speeds through the square-root speed/weight relationship. Allow for a
// standing start at the line-up point. A 20% weight reduction bounds this
// scenario. These estimates are for animation.
export function flightTakeoffSpeeds(type, runwayLength, rollStart = runwayLength*.2) {
  const speeds=flightSpeeds(type);
  if (!speeds) return null;
  if (!Number.isFinite(runwayLength)) return speeds;
  const available=runwayLength-rollStart;
  const {rotation,initialClimb,climb}=speeds;
  if (rotation*rotation/4+2*rotation<=available) return speeds;
  const maxRotation=Math.sqrt(16+4*available)-4-.01;
  const factor=maxRotation/rotation;
  if (factor<Math.sqrt(.8)) return null;
  return {rotation:maxRotation,initialClimb:initialClimb*factor,climb,
    weightFraction:factor*factor,status:'Estimated'};
}
