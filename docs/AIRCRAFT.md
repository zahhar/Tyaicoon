# Aircraft on a practice apron

[Airport inventory](AIRPORTS.md) · [Dimensions and evidence](AIRFRAME-SOURCES.md) · [Paint files](LIVERIES.md) · [Browser engine](../game/README.md)

Open [the gallery](http://127.0.0.1:8287/aircraft.html) after starting a local build from the repository root.

```sh
npm --prefix game run build:aircraft
python3 -m http.server 8287 --bind 127.0.0.1 --directory game/output/aircraft-site
```

The gallery needs no district, airline service, map or schedule. It is also available at `/aircraft.html` on the Vite development server. The normal city build excludes the gallery. The optional [flight layer](FLIGHT-DAY.md) loads the aircraft and paint on demand for scheduled scenes. Drag to orbit and scroll to zoom. Pick **Full apron** to see a column per airframe and a row per paint scheme, including neutral. This view uses mid detail for every combination, even at night. Select an individual view to compare the three levels. Pairings are illustrative. Tyaicoon has no airline affiliation. Names and marks belong to their owners.

Use `?type=B738&airline=RYR&photo=front&time=22:00&landing=true` to face a 737 with landing lights. Gallery photo presets are `side`, `quarter`, `front`, `above`, `fin` (left), `reverse` (right) and `all`. Light presets are 13:30, 18:30 and 22:00. Add `shots=1` for a fixed phase without controls, or `profile=low` or `profile=minimal` for the phone pixel ratio caps. These named photo presets apply only to the gallery. The map retains its geographic camera format.

## Add a flight to a Three.js scene

```js
import {createAircraftLayer, lookupAircraft} from './aircraft.js';

const fleet = createAircraftLayer({capacity: 40});
scene.add(fleet.group);
const {createAircraft} = fleet;
const plane = createAircraft('BCS3', 'BTI');
if (plane) {
  plane.setPose([20, 1, -30], Math.PI / 2, 0, 0);
  plane.setGear(true);
  plane.setLights({navigation: true, beacon: true, strobe: true, landing: false, logo: true});
  plane.setLevel('mid');
}
fleet.setNight(false);
fleet.setTime(48600.18);
console.log(lookupAircraft('A20N', 'ZZZ').airframe.type); // A320S
// When the flight leaves, call plane?.dispose(). On scene teardown call fleet.dispose().
```

The caller selects the visible flights and their levels. Request the closest flights first. The default pool admits 40 handles, then returns null until a handle is released. Only the full catalogue opts into a larger pool. There is no automatic traffic or per-frame aircraft traversal. A new handle starts at the origin facing west, with gear extended and lights off. Position is an XYZ object or array in metres, at ground level under the middle of the fuselage when parked. East is +X, up +Y and north −Z. Heading is clockwise from north, pitch positive nose up and roll positive right wing down. Angles are radians. Set pose explicitly on placement. Changing levels preserves pose, paint, gear and lights. `setGear` accepts booleans or a fractional extension from 0 to 1. The schedule can submit gear and lamps with the pose to share one upload. Missing coordinates and non-finite or out-of-range values in the position or angles leave the last valid pose unchanged.

Pass absolute seconds to `setTime` once per rendered frame. The GPU repeats a 120 ms red beacon and a pair of 55 ms white strobes starting 160 ms apart each second. Navigation controls the red port, green starboard and white tail lights together. Each `setLights` replaces the whole state. Booleans switch all lights together. Landing lights have two estimated leading-edge housings on fixed-wing models at near detail. The gallery shows their bright cores and halos. It does not project light onto pavement. The `logo` flag lights the painted fin with a soft white wash. The gallery enables it at dusk and night. Toggle **Fin light** or use `logo=false` to compare. The main body shader computes the falloff on both fin faces, so there is no extra light object or draw. This is an Estimated approximation of [stabilizer-mounted lighting](https://www.rtx.com/collinsaerospace/what-we-do/industries/business-aviation/exteriors/lighting/logo-and-branding-lights). The individual fittings and switching rules for each operator are unverified. The timings, intensities and positions are Estimated. The gallery freezes at 80 ms for stills. At night the far body stays visible at reduced brightness even when all lights are off.

The [registry](../game/src/aircraft.js) accepts case-insensitive ICAO codes. It tries an exact type, then explicit aliases and substitutes by size and engine placement. Examples include Q400 → DH8D, A20N → A320S, B752 → A321, E295 → E195 and CRJ7 → CRJ9. A333 represents large widebodies including four-engine types for which the catalogue has no matching engine count. An unrecognised code uses A320. Unknown airlines receive neutral paint. The S variants distinguish sharklets from tip fences without changing the ICAO code in source records. One shared [generator](../game/src/aircraft-geometry.js) lofts the hull and builds tapered surfaces, nacelles, propellers, rotor and gear from the [table](../game/src/airframes.js). Section shapes, wing breaks, cockpit glazing and detailed fittings are Estimated. The apron, camera, sample positions and lighting environment are Synthetic.

## Geometry and draw budget

| Level | Hard maximum triangles per body | Largest measured | Features |
| --- | ---: | ---: | --- |
| Near | 3,400 | 2,524 | Full sections, glazing, doors, windows, gear, engine detail, winglets |
| Mid | 480 | 434 | Simplified hull, wings, engines and tips, lower resolution paint, no gear |
| Far | 56 | 38 | Hull, wings or rotor, tail, broad paint colours |

Geometry and a generated paint atlas are shared by all instances of one type and level. Each active scheme gets one atlas row regardless of the number of aircraft using it. Rows are compacted when a scheme leaves. No bitmap is supplied. Each atlas has a 4 MiB RGBA8 budget including the full mip chain. The maximum row dimensions are 960 × 160 for near, 432 × 72 for mid and 240 × 40 for far. The allocator reduces row size as needed to fit both the byte limit and the 4096 pixel height limit. Trilinear sampling uses bounded gradients to limit colour bleed. The default 40 handles together use less than 32 MiB for active paint textures, even if each gets a separate row at maximum resolution. This estimate excludes canvas backing stores, driver overhead and transient replacements. The 180-handle gallery is a separate authoring view.

Gear is a vertex flag, paint a row index. A single additional point draw carries up to nine lights per aircraft across all batches. A shadow pass is optional and separate. The gallery updates a shadow map only for individual views.

## Repeat the review

With the server running, use Chrome and the locked Playwright dependency.

```sh
node game/scripts/aircraft-check.mjs http://127.0.0.1:8287 output/playwright/aircraft
```

The script rejects scene requests, external services and browser errors. Inspect the 72 individual near views side-on and three-quarter, in daylight and at night. Compare the rounded A320 nose and small fences, the flatter 737-800 intake and dorsal fillet, and the slim E195 body and swept tips. Look for the 737's dipped windshield and the MAX chevrons, the A320's notched last pane and the A220's wider glazing and large fans. Compare the ATR's rounded nose and short gear under the side fairings with the Dash's longer nose and tall gear under the nacelles. Check rear-mounted jets, T-tails and the R44 rotor clearance. The browser check compares gear down, up and restored on seven types. It also checks the parked far body at night and the exact draw count for each profile and level. The script checks that the fin wash brightens the expected region at near and mid levels and captures both sides of each tail, the two full aprons, dusk, landing, overhead, distant lights and the controls. It compares pixels across beacon and double-flash phases and after a one-second seek.

### Measured on 20 December 2026

Headless Chrome on Apple M4 Pro with ANGLE Metal, 390 × 844 CSS pixels at device scale 3. Low rendered 585 × 1266 and minimal 390 × 844. After 25 warm-up frames, the [GPU timer](../game/src/gpu-timer.js) collected 120 valid main-pass samples per case through `EXT_disjoint_timer_query_webgl2`. These are whole apron GPU times. The benchmark uses a fixed overhead camera, daylight and no shadows. Forty A320S in ten paints with lights on add two draws at each level, one body batch and 360 light points.

| Profile | View | Total calls | Total triangles | Paint bytes | GPU median / p95 (ms) |
| --- | --- | ---: | ---: | ---: | ---: |
| low | Empty | 1 | 2 | 0 | 0.25 / 0.25 |
| low | Near | 3 | 87,042 | 4,013,984 | 0.59 / 0.60 |
| low | Mid | 3 | 13,362 | 1,658,740 | 0.37 / 0.38 |
| low | Far | 3 | 1,522 | 511,924 | 0.32 / 0.32 |
| minimal | Empty | 1 | 2 | 0 | 0.13 / 0.15 |
| minimal | Near | 3 | 87,042 | 4,013,984 | 0.45 / 0.50 |
| minimal | Mid | 3 | 13,362 | 1,658,740 | 0.24 / 0.93 |
| minimal | Far | 3 | 1,522 | 511,924 | 0.19 / 1.40 |

On devices without the timer extension the report marks GPU time unavailable. These desktop measurements do not establish physical phone performance or a mixed-airport frame budget. Independent expert recognition and live flight integration remain unverified. Propellers and rotors are parked. The optional service-day driver supplies scheduling and distance policies.
