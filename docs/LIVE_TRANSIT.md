# Live transit

A scene with a GTFS timetable can also show where the buses and trams really are. The browser polls a small JSON feed of vehicle positions. Each reported vehicle is matched to a scheduled trip. The trip is then drawn from its own plan, delayed by the difference between the report and the timetable. The vehicle keeps its lane, its stops, its body and the yield rules. Raw coordinates are never drawn.

## Enable it

1. Find the city's GTFS-Realtime VehiclePositions feed. Record its licence and attribution like any other source. The trip IDs should come from the same GTFS as `transit.file`. A feed with route numbers only also works, with weaker matching.
2. Serve the feed as JSON from the same site. [`deploy/live-vehicles.js`](../deploy/live-vehicles.js) reads the protobuf on the edge and keeps the vehicles inside a box. It answers with `{version: 1, time, attribution, vehicles: [{id, label, trip, start, route, lat, lon, bearing, speed, time}]}` and caches the answer for `CACHE` seconds, so one upstream request serves every viewer. It has no dependencies.
   - The proxy answers configuration and feed errors (a missing or malformed `BBOX`, a bad `ROUTE_PATTERN`, an unreachable feed) with a 502, the reason and the CORS headers. It accepts `?bbox=west,south,east,north`, cut to its own box.
   - As a Cloudflare Worker: `wrangler deploy deploy/live-vehicles.js --name CITY-live --var FEED:URL --var BBOX:W,S,E,N --var ATTRIBUTION:TEXT`, optionally with `ORIGINS:https://your.site`, `CACHE:15` and `ROUTE_PATTERN`. `ROUTE_PATTERN` is a regular expression whose first group reads the route from the trip id, for feeds without `route_id`, for example `^[^:]+:([^:]+):` for `2026-12-20:166:NdS:4:1007`. Route matching then still works on a day whose trip ids differ from the scene's timetable.
   - As a Pages Function: put `functions/api/vehicles.js` next to the published folder. It imports the module and passes the settings as `env`, as in the example below. `wrangler pages deploy` publishes it with the site.

     ```js
     import feed from '../../tyaicoon/deploy/live-vehicles.js';
     const settings={FEED:'https://example.org/vehicles.pb',BBOX:'20.99,52.20,21.04,52.26',CACHE:'15',ATTRIBUTION:'…'};
     export const onRequestGet=context=>feed.fetch(context.request,{...settings,...context.env},context);
     ```

   Any other service that returns the same JSON also works. A city adapter for a feed that is not GTFS-Realtime writes the same JSON. Two fields help where the operator has them:
   - `start`: the start of the trip under way, in seconds of the service day (GTFS-RT `start_time`). It picks the right trip of a GTFS block when the feed names the vehicle's next trip.
   - `delay`: the operator's own delay in seconds, late positive. The viewer uses it where the position agrees within 3 minutes and keeps the delay derived from the position otherwise. The inspection says which one it shows.
3. Add the address to the area's `transit` object. Rebuild.

   ```json
   "transit": {"file": "…", "date": "…", "url": "…", "terms": "…",
     "realtime": {"url": "/api/vehicles", "interval": 15, "attribution": "Positions: …", "source": "https://…",
     "onByDefault": false, "hideUnreported": false}}
   ```

   `url` may be relative to the site. `interval` is in seconds and defaults to 15. The viewer uses the feed only with `?live=1`, unless `onByDefault` is true; see the limits below before turning it on. `hideUnreported` is described below. The scene keeps `url`, `interval`, `attribution`, `onByDefault` and `hideUnreported` under `liveTransit.realtime`. The timetable carries `routes` (GTFS route_id → [name, mode]) for route matching. `source` and `attribution` are added to the scene's source register. The build fetches nothing from this address.

## What the viewer does

- The feed is used only while the clock is live, which is the default on opening, and only with `?live=1` or `onByDefault`. It is skipped with `?live=0` and in screenshot runs (`?shots=1`). A clock moved to another hour shows the timetable.
- Matching works in this order:
  1. The trip ID, with or without a leading `YYYY-MM-DD:` service date. This lets the feed of another day of the same timetable match.
  2. The route: the feed's `route_id`, looked up in the timetable's `routes`, so a bus line and a trolleybus line with the same number stay apart. A feed that sends route names is matched by name only where that name belongs to one mode. The viewer takes the trip whose schedule puts it nearest in time at the reported point, within 20 minutes.

  A reported heading (bearing, when the vehicle moves) rules out a shape more than 75 degrees off it, which keeps a vehicle off the other direction of a two-way street. A vehicle keeps the trip it had at the previous report while that trip still fits. A report counts only within 60 m of the trip's shape and inside the calls the trip has in the scene, or up to 300 m before the first one: a vehicle waiting at its terminal counts as on time until its departure. Every pass of the shape near the report is tried, so a loop that passes a place twice is matched on the pass nearest its schedule. Where the timetable has GTFS blocks, the other trips of the named trip's block are candidates too: a feed may already name a vehicle's next trip while it finishes the current one. A network slice may cut a GTFS trip into pieces `id#n`. Each trip takes at most one vehicle. Reports older than two minutes are ignored. Trips continued from the previous service day (`previous-day:`) match too, so night vehicles keep their reports after midnight.
- Public transport is never dropped. An unmatched trip stays on the timetable, so a vehicle with a gap in its reports keeps running. With `hideUnreported`, for a city whose feed is known to be complete, trips of a mode the feed reports are drawn only when matched; other modes, such as the metro, keep the timetable. A stale or unreachable feed falls back to the timetable for everything.
- The viewer asks only for the box around the camera target within the vehicle draw distance (`?bbox=`, rounded outward to 0.01°). Phones (the low and minimal profiles) poll at most every 30 s (`liveTransitMinInterval`).
- A new report does not move a vehicle at once. The drawn delay eases toward the new one at half a second per second, and a change of more than two minutes is applied at once.
- Inspecting a vehicle shows the reported vehicle, the source and its delay ("2 min late", "matched by route", "delay reported by the operator" or "estimated from the position").
- A selected vehicle shows `(live)` beside its next arrival while a report informs that time. The stop board marks each prediction separately, for example `00:12 (live, sched. 00:10)`, or `00:10 (live)` for a reported trip on time. A bus whose scheduled time has passed stays on the board while its predicted time is to come. Departures without a report are scheduled times, as before.

An offline example is `game/tests/fixtures/live-night-line.json`: a fictional night line whose 23:50 trip runs past midnight, reported at 00:05 with the operator's delay and the trip's start.

## City adapters

The viewer reads one small JSON format. Whatever a city has is turned into it on the edge by an adapter. `deploy/live-vehicles.js` holds the shared half, `serve(read)`, which handles CORS, the shared cache, the requested box and the errors. An adapter supplies only `read`:

```js
import {serve, inBox} from '../live-vehicles.js';
export default serve(async ({env, box, config}) => ({time, source, vehicles, trips}));
```

`read` gets the Worker or Pages Function settings (`env`), the box asked for (`box`, already cut to `BBOX`) and `config` (`{bbox, seconds, routePattern}`). It returns the fields below. A thrown error becomes a 502 with its message, and an error with `configuration: true` becomes a configuration error. `version`, `attribution` and `bbox` are added.

| Field | Required | Meaning |
|---|---|---|
| `version` | yes | `1` |
| `time` | | Unix seconds of the feed |
| `vehicles[]` | yes | one per reported vehicle inside `box` |
| `vehicles[].lat`, `.lon` | yes | WGS 84 degrees |
| `vehicles[].time` | | Unix seconds of the measurement; reports older than 2 minutes are ignored |
| `vehicles[].trip` | | GTFS `trip_id` of the same timetable as the scene, with or without a `YYYY-MM-DD:` prefix |
| `vehicles[].start` | | start of the trip under way, seconds of the service day |
| `vehicles[].route` | | GTFS `route_id`, or a route name where it is unique to one mode |
| `vehicles[].delay` | | the operator's delay in seconds, late positive |
| `vehicles[].bearing`, `.speed` | | degrees clockwise from north, m/s |
| `vehicles[].id`, `.label` | | the vehicle's id and the name shown on inspection |
| `trips[]` | | trip updates: predictions without a position |
| `trips[].trip` | yes | GTFS `trip_id`, as above |
| `trips[].date` | | the trip's service day, `YYYY-MM-DD` (GTFS-RT `start_date`) |
| `trips[].start` | | start of the trip, seconds of the service day |
| `trips[].delay` | | predicted delay at the next stop, seconds |
| `trips[].cancelled` | | `true`: the operator cancelled the trip |
| `trips[].skipped` | | GTFS `stop_id`s the trip will not call at |
| `trips[].skippedSequences` | | skipped stops named only by `stop_sequence`; kept apart and not used (see below) |
| `tripsTime` | | Unix seconds of the trip updates, when they come from another source than the positions |

`liveFeedProblems(json)` in `game/src/transit-live.js` checks this contract. The viewer rejects a feed with problems and keeps the timetable. Run it in an adapter's own tests.

Two adapters come with the engine:
- **GTFS-Realtime**, the default export of `deploy/live-vehicles.js`. It reads `FEED` (VehiclePositions) and, optionally, `TRIP_UPDATES`. Trip updates are not cut to the box, since they carry no position. Only trips with a stop time within an hour before and two hours after now are kept: the delay at the next stop with a prediction, cancellations (`CANCELED`, `DELETED`), skipped stops and the service date. Updates older than `TRIP_UPDATES_MAX_AGE` seconds (default 300) are dropped. If the trip updates fail or are too old, the vehicles are still served, with `tripsError`.
- **An operator's own CSV**, `deploy/live-adapters/operator-csv.js`. Its format is fictional, shaped like the files some operators publish: coordinates ×10⁶, times in seconds since local midnight, the operator's delay and the trip's start. Settings: `FEED`, `TIME_ZONE` and `ROUTE_IDS` (mode → GTFS `route_id` prefix). Its test (`game/tests/live-adapter-csv.test.js`) matches the CSV against the fictional night line. A city with such a file copies this adapter and changes the column names.

What the viewer does with trip updates:
- **Service day.** An update with a `date` applies only to the run of that day, by the clock's local date: a timetable trip on today's run, a previous-day copy (an overnight run) on yesterday's. The timetable may be a representative day, so its own date is not compared. A cancellation for tomorrow never applies today.
- **Age.** Updates older than two minutes by `tripsTime` are not used, whatever the age of the positions.
- **Skipped stops** are compared by stop id only. A skip named only by `stop_sequence` cancels no platform: the timetable keeps no sequence numbers.
- **A vehicle report wins** over a prediction for the same trip.
- **A predicted trip without a vehicle** runs at its delay, and its inspection says "Predicted by the operator (no vehicle position)".
- **A cancelled trip is not drawn.** On the stop board it reads `00:30 cancelled`, as a departure at a skipped stop does.

## The late bus and the cars around it

With the car bubble (`carBubble` + `transitFollow`, the default where the scene ships lane sequences), the street sends the delays of the reported trips to the lane simulation (`traffic.setLiveDelays`, whole seconds, only when they change). The bubble's transit runs each such trip at its live time (`liveShiftedIndex` in `transit-follow.js`), so:

- the drawn bus, the follow camera and the stop board agree: the vehicle is read from the simulation at its shown time, and the board and the camera use the same delay;
- cars queue behind the bus where it is drawn, and move off when it leaves;
- a scheduled layover does not hold a trip running late: it drives to the end of its shape;
- a first report for a trip already drawn on its timetable eases in at half a second per second, however large the delay, so a bus on screen slows down instead of going back through the cars behind it; a trip that first appears with its report takes the delay at once;
- the follow panel gives the arrival on the clock (the plan's next stop plus the live delay) beside the scheduled one;
- when the feed expires the delays are cleared: the bus catches up with its timetable at the follower's step, and the cars of the street are kept (no re-seed).

Without the bubble (the older lane simulation), a delayed live vehicle is still drawn from its plan, and cars yield to its scheduled position.

## Limits

- Without the car bubble, see above. The feed is off unless asked for (`?live=1`) or turned on per area (`onByDefault`).
- The next trip of a late bus's block keeps its timetable: for a minute or two the block can show the late vehicle and its next departure at the same time.
- Between reports a vehicle moves on its plan. It may dwell or move a little differently from the real one until the next report.
- A trip outside the scene's service day cannot be drawn: a trip added on the day, or a timetable from another day type with only route matching. The viewer draws the vehicles it can match and says nothing about the rest.

Checks: `node --test game/tests/transit-live.test.js game/tests/live-vehicles-feed.test.js game/tests/live-late-bus.test.js` (fictional line and feed).

## Dated service and the first lane frame

A host can supply a timetable with the actual preceding service day included. Set
`previousServiceDate`, `serviceTimeZone` (IANA), `serviceDayStart` and `serviceDayEnd`
on both the scene reference and the timetable. The last two values are Unix seconds
for consecutive GTFS origins, each local noon minus twelve elapsed hours. This keeps
stop predictions on the civil clock during daylight saving transitions.

Include overnight trips and any preceding layover needed for a waiting block. Prefix
their trip and block IDs with `previous-day:`, remap patterns and subtract the difference
between service origins from each previous call. The viewer skips its synthetic previous
day when this metadata is present. Legacy replay tables retain their repeating service.

A city may install `citySettings.clockReady({clock, sceneUrl, surveyMode})` to refresh
an explicitly selected current scene at civil midnight. Disable it for captures and
historical scenes. Dated live matches stop applying once the local date changes.
Individual observation times bound the lifetime of matches even in a mixed-age feed.
In lane bubbles the first request has a two-second budget so offsets can reach the
simulation before the first seek. Requests then run at the configured interval.
An unavailable feed leaves the scheduled fleet playable.

Hosts can optionally provide `citySettings.openScene(url, readManifest)` to check a dated
manifest and read a fallback in the same asset directory. Use `citySettings.transitFetch(feed)`
to supply a fetch-compatible local reader for a push feed. Return undefined for normal
HTTP. The reader receives the regular scoped URL and an AbortSignal and returns a Response.
Its optional stop() method releases the transport. Keep the existing observation timestamps
when serving a cached packet. The usual live opt-in and repeatable capture rules still apply.

When a shifted trip occupies a block, omit the unreported scheduled duplicate in
both the street roster and the lane index. Keep separate reported runs and
previous-day blocks distinct. This does not invent a departure prediction for
the following trip. The vehicle card can show the observation time in the
service zone. An expired report discards any eased delay before the next handover.

## Platform identity and clearance checks

An optional timetable field `platformStops` maps a geography point feature ID to a stop ID in the same service. The host builds the map from its sources. In an indexed service, a missing entry leaves the departure board unavailable. The route card selects only a loaded feature bound to the exact stop. Hosts without the map retain the earlier name and distance search. A missing link in the detailed lane network is a separate issue. The builder reports explicit links, conservative name and distance estimates, missing coverage and rejected lane positions in `platform_evidence`. Estimated anchors retain the normal lane, direction, standing position and stop order checks.

The lane follower checks simultaneous sweeps of the bus sections, including terminal connections. A long layover leaves room for other departures at the same stop. The viewer uses axle positions at each detail level. A whole lane is assigned to the simulation covering its midpoint, so a long road can cross the camera boundary without receiving a second estimated stream. A late worker snapshot can displace an estimated slot. The estimated queue records corrections on the same road. Review jumps, braking and queue discharge at these handovers.

Run `node game/scripts/check-transit-clearance.mjs SCENE_DIRECTORY START_SECONDS DURATION_SECONDS` on a local scheduled scene with v2 lane sequences. The command samples at 4 Hz in service time and returns a failing status on an empty sample, a duplicated block or more than 0.1 m of planar penetration. It counts a pair of articulated vehicles once per sample. Inspect the event times and pair IDs. This high-sensitivity screen ignores elevation, private cars and live updates. Compare results with actual browser geometry and the same camera, hardware profile and clock window. Pay particular attention to interpolation across changes of trip or layover state. A clear integer tick does not establish a clear transition.

### Terminal transfers

With v2 lane paths, keep both the inbound position and the assigned stand clear during the last tick of an arrival. Earlier departures have priority when choosing a stand. If all legal positions share a departure corridor, prefer a physically free stand to overlapping a parked vehicle. A delayed arrival must finish the street approach before entering a surveyed loop. At a block change, vehicles at the same first stop yield to the one closest to the exit. A new trip starts at or just beyond its first stop and may wait up to the configured following budget.

The clearance check samples each vehicle on its own curved path at the same instant, including the rear of a turning articulated vehicle. A full terminal or a long transfer can still exceed the hold budget and cause a discontinuity when the block changes trip. Compare displacement, movements, dwell and block counts with the baseline. Inspect fractional samples before and after the planned departure and through the end of the hold budget. A shorter diagnostic can miss a conflict deferred to a later tick.

For a direct change with no intervening stand, check the departure lane and
the first 12 metres of a same-direction merge before switching trips. While
the exit is blocked, retain the arriving vehicle on its last lane and keep
its final state available beyond the timetable cutoff. The ordinary hold
budget still applies. A delayed live trip retains its own timing. Check both
the number of visible vehicles and forward progress after a handover.
Counting overlaps alone can miss a hidden vehicle or a stationary queue.

### Checking progress across a change of trip

Pass a fourth argument to the clearance script to track block changes due
between the start and that service second, inclusive. For example,
`node game/scripts/check-transit-clearance.mjs SCENE_DIRECTORY 48600 240 48780`
checks four minutes of geometry and allows the last scheduled change at
least a minute to clear. The vehicle can remain visible on its previous
trip while waiting. The check fails for a missing sample before release,
a return to the previous trip or an empty cohort. Require both a timetable
position over 10 m beyond the first call and over 10 m of displacement
from the first displayed departure position. Allow enough time for dwell.
With or without a cohort the check also rejects a change of trip within
one block that moves farther between consecutive samples than the full
one-second movement cap (16 m by default). This is a discontinuity alarm.
It does not prove continuity or legal speed over the full route.

Until the change, reserve the actual incoming vehicle sections. A new
assignment to a short model must not release an articulated rear section
early. For a transfer on the link between stops, reserve one second
of terminal travel ahead of the nose (6 m at the default speed). This is
an estimated planning buffer for the turn. It does not change model
dimensions, the collision threshold or the diagnostic. Estimated cars seeded downstream at a short path boundary retain
their accepted positions while the nominal slots catch up. Clear history
on seeks and invalidate reservations displaced by a lane vehicle.


### Late transfers and private queues

On a v2 lane scene an overdue change with a distant successor keeps the
incoming trip and model visible while it finishes the approach or transfer
path and catches the successor. Compare the rendered sections at matching
fractions of the tick. A simultaneous transfer keeps its old footprint until
its sweep is known. A forward reservation can already touch a standing bus,
so check the original sections separately. When the wait budget expires,
admit one departure at a time into a shared occupied boarding position.
Keep a bus that has passed its assigned stand on its approach instead of
reversing through the queue.

The link between disconnected endpoints and passing offsets up to 6 m are
estimates. The local search checks transit bodies, including articulated
sections, but cannot certify pavement, turn legality, stops served or
clearance from every private car. Check the actual departure time as well
as the scheduled time. Repeat after a seek and inspect the slowest transfers.
Replay can produce a different queue when the warm-up starts inside a hold.

For private traffic, review the actual half-second movement separately from
the braking forecast. Short merges need receiving space, and an approach
with two queues must keep its own lateral position until the merge. At a join
between estimated paths give the occupied continuation priority and retain
leader order on each path. A late snapshot can force a new seed back farther
than the normal 40 m search. Test a full queue with the lead obstruction present
and after it clears. Compare moving samples, longest stop, population and
contact counts at fractional times on the same demand and camera. Include a
slow worker start and both device profiles in the browser review.
