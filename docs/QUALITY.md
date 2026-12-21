# Check a district

Start with the command that runs in both the harness and linked city projects. Install the [game dependencies](../README.md#build-your-first-district) first. Use a fresh evidence folder for each run. One example with a timetable is included.

```sh
./city build harbor --tiles
./city qa harbor-tiles --against harbor --expect-surface harbour \
  --transport --require geometry --require signals --require transit --out output/qa/data
```

Read `report.json` even after a failure. It records the scene SHA-256, measurements, skips and failures. Missing coverage fails the run when you name it with `--require`. A damaged bundle stops the later checks. A host runs the same [Python runner](../harness/quality.py), [browser sampler](../game/scripts/qa-browser.mjs) and [diagnostics](../game/scripts/) with its own city settings. Paths are relative to the project root. Use absolute paths for an external build.

| Check | What the result means |
| --- | --- |
| Integrity | Verify the scene and its referenced files. Supply `--against` to compare a tiled district with its original scene. |
| Water | Count [surfaces and channels](WATER.md). State what should exist with `--expect-surface river` or `--expect-channel stream`. A dry extract without an expectation is skipped. |
| Terrain | Inspect the source, vertical datum and coverage. Sample neighbouring leaf edges and reject seams over 1 cm. Check coverage against the base where provided. A zero seam count with zero adjacent pairs gives no evidence about boundaries. Use `--max-ground-gap 10` when the study requires a classified ground cell within 10 m. This also fails when the measurement is absent. |
| Geometry | Build every leaf with the phone geometry generator. Report peak vertices and MB against the tile limits. These numbers do not measure a device's total memory. |
| Signals | With `--transport`, sample a minute of the lane simulation starting at `--start 48600` (13:30 local). Require entries and reject red approach entries. Inspect internal movements and the remaining conflict counts separately. |
| Transit | Sample scheduled paths, check retracing inside coverage and compare plan ends with the late window. Inspect off-road places and sharp turns. Use `transit-carriageway` with a reviewed baseline to gate regressions. |
| Browser | Compare the preview manifest hash with the local file. Capture desktop and phone, exercise zoom and change the clock when available. Inspect HTTP and page errors. |
| Roofs | At least 20 daytime points per screen, at most 5% near black. Confirm actual roof shapes against references. |
| Vehicles | Check rendered vehicle volumes with a 15 cm tolerance and separate decks. Require at least one pair in view per screen. Counts include repeated observations. Read the sampled modes, overlap pairs and times. |

## Look at the game

Start `./city play harbor` in one terminal. In another use its actual local URL. Keep the scene query string when the preview supplies one.

```sh
./city qa harbor-tiles --against harbor --url 'http://127.0.0.1:8000/?laneTraffic=1' \
  --require roofs --require vehicles --samples 24 --out output/qa/lanes
./city qa harbor-tiles --against harbor --url 'http://127.0.0.1:8000/' \
  --require roofs --require vehicles --samples 24 --out output/qa/default
```

Chrome runs through Playwright. Use `--gpu metal` or `--gpu swiftshader` where appropriate. The ordinary view and the explicit lane simulation can give different results. The harbor's estimated flow can put crossing cars inside one another near Market Street and Foundry Road. Keep that failure, including the frame, depth and both IDs. A clear sample covers only those frames. A phone viewport is an emulation.

Repeat on a second district and a cached rebuild. Review ordinary roofs, one landmark, neighbouring blocks, the riverbank and a bridge where present. Watch a turning vehicle, follow a story link, inspect a seam, force tile eviction and return. Save the original camera pose, time, profile, screenshots, differences and skipped cases under the study's [review task](TRACKING.md). Use a separate output directory per build and mode.

## Run one investigation

```sh
./city qa --list
./city qa --run permitted-left --seconds 60
./city qa --run camera --url 'http://127.0.0.1:8000/' --out output/camera.json
./city qa --run roofs --url 'http://127.0.0.1:8000/' --loads 3 --out output/roofs.json
./city qa --run transit-carriageway --scene generated/harbor-tiles/scene.json
```

`--run` forwards all remaining arguments to `game/scripts/check-NAME.mjs`. Check the named script for its inputs and assertions. Some measure costs or produce comparison data only. The main command runs the checks in the first table. Choose additional investigations below.

| Investigate | Diagnostics | Inputs to prepare |
| --- | --- | --- |
| Navigation and drawing | `start`, `base`, `camera`, `mobile`, `roofs`, `district-ground` | Local viewer, clock, camera and viewport |
| Streaming and scale | `baked`, `impostors`, `parent-costs`, `tile-release`, `worker-scale` | Tiles, appropriate baked assets, test path or network |
| Geometry cost | `triangles` | A built tile bundle for the offline audit; a local preview and viewport for `--url`. See [the geometry audit](GEOMETRY-AUDIT.md) |
| Local objects | `advertising`, `card-walk`, `cards`, `fountains`, `monuments`, `structures` | Area IDs, story fixtures, inventory and reviewed targets |
| Lane behaviour | `junction-conflicts`, `permitted-left`, `signal-greens`, `traffic-density`, `traffic-liveness`, `traffic-onset` | Network, demand and observation window. The left-turn example is synthetic |
| Service | `followed-transit`, `plan-lateness`, `transit-articulation`, `transit-carriageway`, `transit-gaps`, `transit-holds` | Service date, timetable, fleet, lane network and representative trips |
| Visible traffic | `far-traffic`, `far-traffic-motion`, `far-traffic-view`, `street-density`, `traffic-camera`, `traffic-draw-cost`, `vehicle-continuity`, `vehicle-identity`, `view-pops` | Camera path, times, density samples and local preview |
| Compare algorithms | `flow-equivalence`, `flow-merges`, `sim-equivalence` | Reference build or network and reproducible profiles |

Keep defaults in the host's `game/quality.json` or set `CITY_QA_PROFILE` to a JSON file outside the repository. Keys are diagnostic names with argument defaults, for example `{"traffic-liveness":{"scene":"generated/harbor-tiles/scene.json","center":"0,0"}}`. Supply missing profiles and locations explicitly. A host may register additional checks for its providers or release. Share fixes in the original upstream file and add a fictional regression case.

### Signal clearance and vehicle identities

The junction check records the front of a vehicle reaching the approach edge
at half-second intervals. The centre's stop inset includes a 0.6 m standstill
gap before that edge. Keep lane changes on red as a separate measurement so
a car clearing a junction on red after entering on green can be audited. If no
edge observation exists, retain the previous lane-transition check. The edge
check also covers clipped approaches with no outgoing movement.

Browser QA preserves complete trip IDs on the far instanced vehicle mesh.
Count overlaps across every sample, retaining at most 20 examples per device
profile with rounded section geometry for diagnosis. A pair seen in multiple
frames contributes multiple observations. These are geometric measurements,
not distinct crashes.
