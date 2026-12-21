// SPDX-License-Identifier: GPL-3.0-or-later
import {flightPayload,flightNetwork} from './flight-frame.js';
import './flight-card.css';
import {createFlightLayer as createLayer} from './flight-layer.js';

export function createFlightLayer(args) {
  const network=args.network??flightNetwork(args.airfields,args.block.schedule.airport,args.frame,args.datum);
  return createLayer({...args,network});
}

export async function loadFlightLayer(args) {
  const block=await flightPayload(args.block,new URL(args.baseUrl,location.href));
  return createFlightLayer({...args,block});
}
