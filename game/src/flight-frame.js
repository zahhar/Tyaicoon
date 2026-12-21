// SPDX-License-Identifier: GPL-3.0-or-later
import {createAirfieldNetwork} from './airfield-network.js';

// Only the practice field predates the packed graph. Its positions are already
// world metres. Do not silently downgrade an invalid mapped network.
export function flightNetwork(block,airfield,frame,datum=0) {
  if(block?.version!==1) throw Error('Expected airfield_network version 1');
  const field=block.airfields.find(row=>row.id===airfield);
  if(!field) throw Error('Schedule airport missing from airfield network');
  if(!field.enc) return field;
  const network=createAirfieldNetwork(block,{airfield,frame});
  // Aerodrome elevation is absolute. Model heights are relative to the
  // terrain datum, even above the distance where relief blending ends.
  for(const runway of network.runways) for(const end of runway.ends)
    if(Number.isFinite(end.elevation_m)) end.elevation_m-=datum;
  return network;
}

export async function flightPayload(block, baseUrl, request=fetch) {
  if(block.schedule) return block;
  if(block.version!==1 || !/^flight-day-[a-f0-9]{16}\.json$/.test(block.file))
    throw Error('Invalid offline flight reference');
  const response=await request(new URL(block.file,baseUrl));
  if(!response.ok) throw Error('Schedule unavailable ('+response.status+')');
  const payload=await response.json();
  if(payload?.schedule?.version!==1) throw Error('Invalid flight schedule');
  return payload;
}
