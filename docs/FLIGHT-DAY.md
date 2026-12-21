# Replay a service day

This optional viewer layer joins a private or fictional schedule to one airfield in a scene. All times are local wall time. Every path is a function of the selected second. The layer needs no map, weather or flight service. Without both `flight_day` and `airfield_network` the viewer skips the import, including all models and liveries.

## Try a fictional day

```sh
npm --prefix game ci
npm --prefix game run build:flights
python3 -m http.server 8294 --bind 127.0.0.1 --directory game/output/flight-site
```

Open [the practice runway](http://127.0.0.1:8294/flight-day.html). Press Play, drag the clock, orbit or click an aircraft. The approach, lights, touchdown, take-off, apron and cockpit cameras seek the same offline plan. Night changes the light while keeping the service time. For reproducible captures run this in another shell.

```sh
node game/scripts/flight-check.mjs http://127.0.0.1:8294 ../study/flight-check
```

The check uses local Chrome. It tests picking, compares landing lights with the same view switched off, checks four PAPI colours from the cockpit pixels and measures the main-pass draw difference with and without the layer. The practice pavement, terminal, stands, taxi routes and reference schedule are fictional. All carrier and type pairings in the scene are illustrative.

## Add a schedule to a built city

Build and package a district as usual. Run the command on the source scene with a separate output in a staging copy of the package. Keep the surrounding files in place. Never overwrite the original input. Use a matching network from the same scene frame. Skip the output flags for a dry check.

```sh
node game/scripts/flight-day.mjs ../study/airport/scene.json ../study/flights.json \
  --options ../study/options.json --out ../study/stage/generated/airport/scene.json \
  --report ../study/day-report.json
```

For a local format check with no real airport, run the following command after building Harbor. It does not change the example.

```sh
node game/scripts/flight-day.mjs generated/harbor-tiles/scene.json game/tests/fixtures/flights.json \
  --network game/tests/fixtures/flight-network.json
```

The command validates every covered date. An impossible interval, a changed hourly count in either direction, a double booking or a broken pairing fails the check. The separate report records assignment indices, original and planned seconds, shifts, runway choice, estimated models, missing stands and assumptions. The scene carries a `flight_day` reference with version, filename, byte count and SHA-256. Keep the adjacent `flight-day-<hash>.json` file with the scene when staging. It contains the schedule and options. The flight module requests it separately after the clock starts. Legacy embedded schedules still work. A failed request disables only this layer. Rebuild from the original district manifest when changing a timetable. Adding an external network marks the reference with `addedNetwork`, keeping the facts fingerprint bound to all original district fields. The viewer reconstructs the plan when an unpinned service date changes. The schedule and the airport clock must use the same local time zone. Full-day tables loop as a scenario. For a weekday table the city date selects the weekday. Use `options.date` to replay an explicit date. For a dated range the selected date must have coverage to show traffic.

## Version 1

Use the [example timetable](../game/tests/fixtures/flights.json) and [example airfield](../game/tests/fixtures/flight-network.json). Both a dated table and the [typical week](https://github.com/shalenchanka/Tyaicoon/pull/69) use this interface.

- `version: 1`, `airport` (ICAO or local airfield ID), `timeZone`, `position` (longitude, latitude in WGS84), optional `season`, and `flights`. A single date uses `date` as YYYY-MM-DD. A range uses `days` and a date on each row. A weekly table uses integer `weekday` on each row, Monday 0 through Sunday 6, with optional `from` and `to` for the source period.
- A movement carries `minute` (0–1439), `direction` (arrival or departure), `airline` (ICAO), `flight_number`, `other_airport` (ICAO or local airfield ID), `other_position` (longitude, latitude), `type`, `status` and optionally `gate`, `stand` or `standPreference` (contact or remote). Unknown values may be null. The weekly adapter also reads `origin` and `destination`. A public board label `airline_name` is separate from the operating code. Neither a flight number nor a carrier name proves the operator.
- Preserve evidence per field with `Observed`, `Derived`, `Estimated`, `Synthetic` or `missing`. A row override takes precedence over `fields[key].status`. Supply `source` or `sources` with HTTPS URL, date, licence (`license`) and attribution. Synthetic input declares `status: "Synthetic"`. Check reuse permission before inclusion in any public package. No collection or publication is authorised by a successful import. Keep real inputs and derived scenes private unless their terms allow distribution. Do not supply registrations, hex codes, private callsigns, API keys or personal information.
- Options may supply `position`, `airports` (ICAO to coordinates), `brands` (board label to a visual carrier code), `fleets` (carrier code to type list), `remoteAirlines` and `runway` (designator). Brand substitutions and fleet choices are estimates. Absent type evidence and a matching fleet, the visual fallback is an A320. Unknown liveries use neutral paint. A missing bearing leaves the airborne leg straight.

## How the planner treats gaps

Choose one direction per day by deterministic weighted draw from `runway_shares_monthly`. Prefer the exact month, then the same month of other years. An explicit designator overrides it. With no evidence select the first ordered end and report the assumption. Wind and observed clearance are unavailable. The timetable minute anchors touchdown or the start of take-off roll in the game. It does not establish an observed runway time. The preferred interval is 90 seconds. Hourly demand can reduce this to a simulation minimum of 60 seconds. The planner also separates runway occupancy by at least one second and sequences arrivals from 35 km through the 10 km final. A physically infeasible hour fails validation. When a service repeats in one direction on a day, only its first occurrence keeps the identity. Later slots preserve the directional hourly count as unassigned demand. Validation is per local day. Cross-midnight approach spacing is unverified.

Only matching known carriers and matching model types can pair. Turnaround bounds vary by size from 25 to 90 minutes. Unpaired movements reserve up to 900 seconds by default. A missing stand uses a remote taxi transfer on the graph or a synthetic parking row in the practice scene. Unknown types use an explicitly estimated A320. Short fields can require a reported reduced-weight roll. The build and viewer both reject lost movements. The first failing day and any rejected indices are written to the requested report.

The [path model](../game/src/flight-path.js) uses estimated metres per second and synthetic curves for fixed-wing traffic. It uses a 3° final from 10 km before the threshold, a flare, a touchdown target normally 300 m down the runway, a slowing roll, a line-up, type-dependent rotation, climb and turn toward the other airport. Airframe aliases are shared with the speed table. Rotorcraft require separate paths and are excluded. Gear extends over the first kilometre of final and retracts three to six seconds after lift-off. Rotation pivots about the main wheels, limited by the actual model geometry. Initial climb speed is held until 900 m above the field. Turns and descent are game animation. They provide no aviation procedure or terrain clearance. The card identifies modelled fields. The light wash estimates two fixed-wing landing beams over a local runway plane and a shorter taxi beam. No photometric or manufacturer-specific lighting data was used.

## Network handoff

The [airfield network contract](SCENES.md#airfield-network) supplies packed city-frame metres. The shared router applies the viewer frame once. Unpacked practice fixtures can use the synthetic fallback. Taxi motion follows route poses, reverses during pushback and slows on corners. Departures wait for runway clearance and follow the lead-on route. Crossings reserve separate runway time. Taxiway conflicts outside the runway, ground vehicles and live traffic are outside this model.

## Cost and limits

A minute index bounds the search before exact pose evaluation. The 40 closest visible aircraft share one mixed body draw, one light draw and a bounded paint atlas. The flight renderer reuses poses, arrays and GPU buffers on stable frames. Before playback, the layer prepares geometry for the active service types and one shared atlas. Visible-set and detail changes update slots and compact indices in the same mesh. Day changes can add new templates and paint rows. The aircraft shaders clamp distant depth without extending the city camera. The distant depth clamp cannot resolve depth between two aircraft beyond the city far plane. The desktop and phone profiles limit detailed bodies separately. Distant lamps remain visible at night. Startup indexing, the separate timetable and the optional report grow with the number of scheduled services. A physical phone and a full real airport still need separate profiling.

## Optional dated passenger board

The immutable week remains the reference for manual time, captures and offline play. A city can set VITE_FLIGHT_BOARD_URL, VITE_FLIGHT_BOARD_AIRPORT and VITE_FLIGHT_BOARD_SOURCE at build time to connect a separately approved HTTPS snapshot service. The airport ID must equal the scheduled airport. Leave them unset to make no requests. Use one operator-side collector independent of viewers. The browser reads only the resulting snapshot while the clock is live and the tab visible.

The [normalizer](../game/src/flight-board.js) accepts a version 1 object with airport, timeZone, seven consecutive ISO days, a UTC retrieved_at and flights. Each row has date, minute, direction, public flight_number, optional other_iata and an approved airline_name. Both directions must be represented each day. The status object has date, retrieved_at, expires_at and a complete replacement day. Each row adds status with code, cancelled, optional estimated and actual local YYYY-MM-DDTHH:mm times and optional UTC source_sync_utc. A previousStatus can supply an unexpired prior-day crossing. The [fictional fixtures](../game/tests/flight-board.test.js) illustrate the contract. Do not send registrations or tracking identifiers.

Use the 20-minute cadence and a 40-minute status cutoff. Completed arrival LAN and departure DEP times supersede estimates. CNL stays visible in the board and removes the simulated movement. Delay is the published wall-minute difference including changes of date. Repeated local hours cannot be resolved without offsets. The weekly scheduled reference is unchanged when a delayed or cancelled event changes an operational hour. The planner still applies simulated spacing. The panel reports board times, not an observed runway time or a tracked position.

The clock's Now mode shows the board near the airport. Expired status reverts to the rolling plan and a plan 36 hours old reverts to the bundled week. Invalid, future or out-of-order snapshots cannot extend a prior expiry. See [collection and checks](FLIGHTS.md) before enabling a source.
