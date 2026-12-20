# Tyaicoon browser engine

[Project home](../README.md) · [Entry point](src/main.js) · [District format](../docs/SCENES.md) · [Deployment](../docs/DEPLOY.md)

The engine is a Three.js application. It runs in the browser, streams geometry around the camera, draws buildings and terrain, simulates vehicles, plays a dated timetable and loads discovery cards on demand. The current playable experience is city exploration. There is no company economy or campaign in this release.

## Launch a district

Run from the **repository root**. Use Python 3.12+, Node 24 and a browser with WebGL 2.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm --prefix game ci
./city play harbor
```

Open [the harbor](http://127.0.0.1:8000/?time=13:30&speed=1). The clock is local to the scene. The yellow shuttle reaches the square around 13:30. Select the tower and read its story. Stop with Ctrl+C. Run `./city play /absolute/path/to/area.json --port 8001` for your own [area profile](../docs/BUILD.md).

[`play`](../harness/engine.py) compiles the profile, exports tiles, stages a site in a temporary directory, builds the browser application with the chosen manifest URL and serves that site on loopback. Keep a permanent copy with `./city package harbor-tiles --engine --out ../harbor-release`. Keep the whole release together. The game expects HTTP and paths rooted at the host.

## Opening and credits

See [authoring a city opening and credits](../docs/PRESENTATION.md). Use `?intro=3` to replay the first-visit sequence or `?intro=0` to go straight to the map. Click **Who made it?** to see a district's credit reel and open **Data & licences** for the source register. A district without a reel provides direct access to map credits.

## Edit the game

```sh
npm --prefix game run dev
```

Vite builds the sample data on startup and prints a local URL. Changes under `game/src` update during development. To use your own tiles, build them first and start Vite with their path.

```sh
./city build orchard --tiles
VITE_DEFAULT_SCENE=/generated/orchard-tiles/scene.json npm --prefix game run dev
```

Restart the dev server after rebuilding a district. It stages a snapshot of the requested package. A plain `npm --prefix game run build` writes application files to `game/dist`. The [package command](../docs/DEPLOY.md) puts both application and district into one release.

## Find the code

| I want to change | Start with | What to check |
| --- | --- | --- |
| Loading, scene composition and render loop | [main.js](src/main.js), [tiles.js](src/tiles.js), [tile worker](src/tile-worker.js) | Initial view, second view, cache and failed requests |
| Mouse, touch, keyboard and camera flights | [camera rig](src/camera-rig.js), [camera math](src/camera-math.js), [view defaults](src/experience.js) | Ground anchor, tilt, clipping and Home |
| Buildings and roofs | [architecture](src/architecture.js), [building fabric](src/building-fabric.js), [roof geometry](src/fabric-roofs.js) | Silhouette, courtyards, nearby ordinary buildings |
| Terrain, rivers and fountains | [land cover](src/land-cover.js), [water](src/hydrography.js), [ferry example](../docs/WATER.md), [basins](src/fountains.js), [jets](src/fountain-water.js) | Dry and operating states, waterline and bridge clearance |
| Day and night | [city clock](src/city-clock.js), [sun](src/sun.js), [street lights](src/street-lighting.js), [buildings](src/building-light.js) | Service date, zone, shadow direction and pavement |
| Road movement | [simulation](src/traffic-sim.js), [worker](src/traffic-worker.js), [drivers](src/traffic-drivers.js), [signals](src/traffic-signals.js), [drawing](src/road-traffic.js) | Lane placement, queues, intersection turns and vehicle counts |
| Bus movement and selection | [timetable](src/transit-service.js), [lane paths](src/transit-lane-path.js), [follow camera](src/transit-follow.js), [fleet geometry](src/vehicle-fleet.js) | Stops, vehicle body, trip direction and continuity |
| Search, selection, sharing and facts | [HUD](src/hud/hud.js), [selection](src/hud/selectable.js), [facts](src/hud/facts.js), [story lines](src/hud/discovery.js), [credits](src/hud/credits.js) | Click two neighbouring buildings and inspect their different sources |

## Share the engine with a city project

Keep one source for reusable code. Pin a Tyaicoon commit in your city project and use the same checkout for development. Keep the city's entry HTML, data, local artwork and profiles in its own repository. A city can use the engine directly through `./city play PROFILE` or link its source files into the application's tree.

For a linked application, keep the same directory layout and supply a local [city-settings.js](src/city-settings.js). It sets the title, opening scene, near-ground default, storage key and source labels. Optionally supply `walk` as a list of camera stops or `start({surveyMode, sceneUrl})` to initialise the host page. Keep browser side effects inside the function. Workers and Node tests may import the settings too.

With file links, set Vite `resolve.preserveSymlinks` and esbuild `preserveSymlinks` to true. Use `node --preserve-symlinks` for direct Node imports. That keeps scene profiles, local addresses, workers and dependencies relative to the application. Test a clean checkout before updating the pin. Contribute reusable changes [in the shared source](../AGENTS.md#when-a-module-is-missing).

## Camera and links

Drag the ground or use WASD and arrow keys. Scroll or pinch to zoom. Alt+drag or the middle mouse button rotates and tilts. Q and E rotate, R and F tilt, N points north and Home returns to the opening view. Double-click to fly to a point.

Use `?cam=longitude,latitude,distance_m,heading_deg,tilt_deg` to share a view. Combine it with `names=1` or `survey=1`. Use `time=13:30` to pause at a fixed instant or `time=13:30&speed=1` to watch vehicles move from that time. Use `traffic=0` for a comparison without traffic and `perf=1` to inspect rendering costs. Enable `ground=2` only when a near-ground index has been built and installed.

## The edge of the plot

Nothing is drawn beyond the district's bounding box, so the game fades everything into the haze colour over the last 100 m inside the edge ([edge-fade.js](src/edge-fade.js)). Roads, rails and water end in the sky's own haze (pale by day, dusk blue at night), and trains and cars leave the plot into it instead of stopping at a straight cut. It patches three.js's fog chunks once at load and affects every fogged material, so it costs one `min` and one `smoothstep` per fragment. `?edgeFade=METRES` changes the width and `?edgeFade=0` restores the straight cut; the Survey view is never faded.

## Traffic and public transport

A district with `traffic: true` supplies the lane network. To run cars, add an area `clock` and `road_traffic_file`. The [harbor profile](../examples/harbor/area.json) connects three inputs.

1. [Demand](../examples/harbor/traffic.json) contains seven Monday-first rows of 24 relative values in [0, 1]. Each entry in `mix` names a vehicle and its relative weight. The [traffic compiler](../harness/road_traffic.py) also supports cached detector records.
2. [Fleet](../examples/harbor/fleet.json) defines vehicle body types, length, width and height in metres, paint and a palette. The traffic profile resolves `fleet` relative to itself. For the scheduled fleet, `live_transit_fleet` resolves from the area. Set `estimatedRoutes` only with a documented reason. The route's display colour is independent of the vehicle paint.
3. [Shuttle generator](../examples/harbor/timetable.py) reproduces the checked-in fictional GTFS ZIP. The `transit` object supplies `file`, `url`, `terms` and `date`. Match the clock date to the service date. A schedule is a planned trip. Record actual positions separately if you build a live adapter.

At city scale, [estimate trip origins and destinations](../docs/MUNICIPAL.md#where-trips-start-and-end) for the distant traffic layer. For another city, follow [fleet research](../docs/FIELDWORK.md#5-research-the-vehicles) before assigning models. If there are no dependable counts, label the traffic scenario as an estimate. Without schedule data leave scheduled service off.

## Check a change

```sh
npm --prefix game test
./city build harbor --tiles --preview
./city package harbor-tiles --engine --out ../harbor-check
node game/scripts/smoke.mjs ../harbor-check output/harbor --harbor --traffic
```

The smoke test needs Chrome and the locked Playwright dependency. It serves only the staged site, loads the clock and timetable, opens a tower card, moves the camera and saves screenshots at desktop and phone widths. A narrow desktop window does not measure phone GPU performance. Use [municipal tools](../docs/MUNICIPAL.md) for a repeatable camera path and tile budgets.

[Third-party notices](THIRD_PARTY.md) · [Contributing](../CONTRIBUTING.md)

## View controls and sharing

The first visit teaches a pan, zoom and object selection in that order. One prompt is active at a time. Progress is local to the browser and origin. A previous tab's completed steps migrate to local storage when available. Storage failure leaves the lesson usable in memory.

Drag the marker or the bottom track horizontally to scrub the day. Taps, clicks and vertical gestures leave the time alone. The upper arc follows a drag and fades on release. Tap the hour for persistent presets and keyboard controls. The clock arrow to the left of the strip returns to current city time. The strip changes the thumb immediately and batches lighting updates by frame.

A touch-first device can open the system share sheet. Cancelling leaves the clipboard unchanged. Desktop and unsupported devices copy a link with confirmation. Hosts can use citySettings.prepareShare(url, night) to choose a static preview page and refreshShare(url, night) to keep an existing shared path in sync with camera changes. Keep the camera and selected time in the query. Use a document base for assets when serving the same game at nested URLs.

## Hidden discoveries

A city can opt into a collectible set in its own game/src/city-settings.js. The hook receives the scene pathname. Return null for other scenes, or return a promise for a module exporting profile. A profile owns the display text and stable IDs. Keep city names, stories, geographic anchors, custom shapes and the challenge URL in the host. A tiny fictional example follows.

```js
// In citySettings
discoveries: path => path === '/generated/harbor-tiles/scene.json' ? import('./harbor-finds.js') : null,

// In harbor-finds.js, use an existing clear spot inside a detailed tile.
export const profile = {
  city:'Harbor', heading:'Harbor Secrets', award:'Honorary Pilot', finish:'Every buoy accounted for.',
  storageKey:'harbor:secrets:v1', home:'/',
  items:[{
    id:'buoy', title:'Dry Dock', line:'That tide is very late.', fact:'The old quay used to be under water.',
    site:[0,0,20,0,1], icon:'M16 4v24M6 22q10 9 20 0',
    load:async()=>p=>p.part(0,1,0,g=>g.ball(0,0,0,1,1,1,'#da7951'),(group,t)=>{
      group.position.y=1+Math.sin(t*Math.PI);
    })
  }]
};
```

Replace the placeholder longitude and latitude with WGS84 coordinates. The other site values are yaw in degrees, height above local ground in metres and uniform scale. Set range in metres if a design needs a different camera distance from the 480 m default, up to 760 m. Draw local Y-up metre geometry facing +Z with box, ball, cyl, ring, rod and optional text from [miniature.js](src/hud/miniature.js). Shape rotations are radians. The part callback receives an absolute local pivot and normalized animation progress, with 0 for idle. Provide an identifiable idle state for reduced motion. Keep the 32 × 34 badge path legible as a small single-colour outline.

Only displayed detail tiles near the game camera get geometry. Static primitives share one vertex-coloured mesh per part. Resources are disposed on departure. The normal pointer classifier rejects drags, long presses and multiple fingers. Only deliberate taps on visible geometry should count. Review obstacles from both directions, the day/night appearance at ordinary zoom, carrier tile unload, touch reach and other clickable neighbours. No changes to the scene format or upstream GIS build are needed.

The counter follows the last onboarding step. A separate local record holds stable discovery IDs and an optional repeated delay. Locked slots reveal no clues in the collection. Unavailable storage falls back to one visit. Offline client code remains inspectable. A challenge shares the score with a clean home URL. Check native dismissal, manual copy and the downloadable card before release. See [progress tests](tests/secret-progress.test.js).

## Workplace windows

The game uses the local civil clock and solar darkness. A building activity table can set `lit_by_floor` for offices, industrial buildings and public services. At low occupancy the floor groups give way to a few individual rooms. A fixed building and room seed keeps the same desks lit as the camera moves. When mapped opening hours apply, the entrance closes on schedule and simulated upper floors taper over five hours. A separate ground-floor schedule takes precedence. The simulation makes no inference about actual attendance.

For an authored block, map its footprint key in `window_profiles.workplaces` to an object such as `{"glass":["#527584"],"bands":["#334759"],"storey_m":3.6}`. Match only the reviewed curtain wall and ribbon window finishes from the model. Vertical glazing receives light in the existing batched wall shader. Roofs, trim, authored roles and dark lifecycle states keep their treatment. The mapping controls simulated light independently of the recorded building purpose. A newer ISO-dated `reviewed` table in the bundled configuration supersedes an older scene table at the same clock site. Rebuild the viewer after changing the table. The coarse city stand-ins have no occupancy metadata and retain their generic glow.
