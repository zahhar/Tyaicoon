# City-scale tools

[Project home](../README.md) · [Field guide](FIELDWORK.md) · [Engine](../game/README.md) · [Release guide](DEPLOY.md)

Use `./city build` for a local district and `./city municipal --help` for the extended toolset. The latter groups the original 39 command names. They cover separate jobs with different inputs. For example, a GTFS feed cannot supply a street-light inventory or a point cloud.

## Try the city tools offline

Install the [basic dependencies](../README.md#build-your-first-district) first. Use a fresh folder next to the repository. The [study script](../examples/harbor/study.py) prepares local input receipts for the fictional district. Its example.org identifiers are never fetched.

```sh
.venv/bin/python -m pip install -r requirements-city.txt
./city build harbor --tiles --preview
.venv/bin/python examples/harbor/study.py ../alder-study
export CITY_CACHE="$PWD/../alder-study/sources"

./city municipal inventory ../alder-study/city.json --offline --output ../alder-study
./city municipal discover alder Beacon --builds ../alder-study
./city municipal structures ../alder-study/city.json --offline --out ../alder-study/structures.json

./city municipal facts ../alder-study/facts.json --out ../alder-study/facts --no-pointer
./city municipal facts ../alder-study/facts.json --out ../alder-study/facts --no-pointer --check
./city municipal cards ../alder-study/facts.json --facts ../alder-study/facts --out ../alder-study/cards
./city municipal cards ../alder-study/facts.json --facts ../alder-study/facts --out ../alder-study/cards --check
./city package harbor-tiles --facts ../alder-study/cards --engine --out ../alder-release
unset CITY_CACHE
```

This example covers 41 buildings, one shuttle route, 12 facts tiles and a separate set of generated cards. The ordinary `./city play harbor` example uses a hand-authored tower story. Passing `--facts` selects a replacement set for that release.

## Facts and cards

Start small. Set `facts` to `true` in an area for local feature facts, or set `stories_file` to a JSON object keyed by scene ID. The [sample](../examples/harbor/stories.json) pairs each short line with a label. For a real story, give its source a name, public URL, licence and `checked` date. Run `./city build PROFILE --tiles`. Click the building in the [game](../game/README.md). Check the source, the visible neighbours and the next building's story.

For citywide analysis, start from the generated study's `facts.json`. Set `area` to a stable ID, `frame` to the area profile, `scene` to your tiled build directory, `inventory` to a source inventory and `cards` to a local editorial profile. Paths to inventory and cards resolve beside the facts profile. Set the inventory's `bbox` and `service_date` and provide `osm` and `gtfs` entries in `sources`. Each needs a stable cache key, original URL, publisher name and terms. The [source reader](../harness/city_facts.py) checks file hashes against the receipts under `CITY_CACHE/.receipts`. Keep cache keys unique across source versions. Store the original data under its declared key. The build context can create a receipt during the first acquisition.

Use `--no-pointer` for an independent study. By default the municipal facts command writes a pointer into the selected scene. Use `--check` to verify a matching bundle and `--fetch wikidata` only for an intentional network enrichment pass. Inspect the [adapters](../harness/city_facts_sources.py), especially local language and register assumptions. [Cards](../harness/cards.py) support nearby places, walks, short stories, local clues and trips. Inspect the coverage report before adding text. Avoid repeating a single observation throughout a street.

## Choose a command

Run `./city municipal NAME --help` for each command's arguments. These are tools for different stages. A new city's profiles and reviewed inputs supply the local knowledge. This table also maps the original workflow for maintainers.

| Job | Commands | Inputs and output |
| --- | --- | --- |
| Candidate inventory | `inventory`, `discover`, `heritage-gaps` | Search ranked names, aliases and channels. Compare built areas and fact tiles for missed landmarks. [Survey](../harness/survey.py) |
| Flights | `flights`, `check-flights` | [Typical week](FLIGHTS.md) from an airport record and cached history or a dated table |
| Special places | `fuel-stations`, `education`, `fountains`, `monuments`, `airports` | OSM extract, district polygons, local review files and geometry IDs. [Fountain inventory](../harness/fountain_inventory.py), [airport inventory](AIRPORTS.md) |
| Streets and structures | `structures`, `street-coverage`, `street-names`, `night-lighting` | Road families, decks, tunnels, street names, light inventories, boundaries and review reports. [Structures](../harness/structures.py) |
| Compilation | `build`, `stages`, `export-tiles` | District XML or a configured multi-district street atlas, stage inspection, version 3 tiles and optional parent baking. [Atlas](../harness/street_atlas.py) |
| Terrain and close detail | `refresh-land-cover`, `base`, `near-ground` | Existing atlas, land-cover polygons, elevation mosaic and licensed imagery. Refresh coverage and compile surface classes. [Base](../harness/base_layer.py) |
| Distant city | `massing`, `massing-preview`, `massing-dump` | Regional footprints, optional storey register, district geometry and coarse building profiles. [Massing](../harness/city_massing.py) |
| Movement | `traffic-network`, `transit-match`, `transit-lanes`, `setbacks`, `carriageway-gate` | Directed roads, GTFS shapes and reviewed corridors. Check reversals, lane placement, stops and footprints. [Map matching](../harness/transit_match.py) |
| Street advertising | `advertising`, `ad-creatives` | Reviewed displays, placements, rights and source leads. [Placement](../harness/outdoor_advertising.py) |
| Stories | `facts`, `cards` | Attach cited records to scene IDs, generate story tiles and compare revisions. See the worked example above. |
| Arrival | `experience`, `daylight`, `opening-board`, `opening` | Camera defaults, daylight, reviewed viewpoints and candidate opening shots. [Opening selection](../harness/opening.py) |
| Visual checks | `preview`, `bench`, `shots`, `camera-path`, `shots-compare` | Local viewer, Chrome and a built bundle. Compare the same camera, dimensions, device pixel ratio and date. [Browser tools](../harness/bench.py) |
| Complete city build | `bundle` | Orchestrates the [city build plan](../harness/city_bundle.py). Needs a prepared atlas, transit inputs, review data and associated profiles. |

## Add a municipal source profile

Start with the file-based examples. A district profile can supply
`paving_file`, `geographic_overlays_file` and `transport_stops_file`.
A parcel polygon can name a different `parcelHoleCover` for its interior
rings. Check the mapped holes, airfield lights and reviewed building uses
against the source before exporting tiles.

For an inventory with a reviewed queue, follow the [fictional survey](../tests/test_reviewed_inventory.py).
Set `pilot_bbox`, `metric_analysis_crs` (projected metres), the district
`name_field` in `sources.districts`, service date, peak hours and selection
records. Run `./city municipal inventory PROFILE --offline --output DIR`
with the source files in the cache. Omit the pilot for the simpler inventory.
Use `./city municipal transit-junctions --help` for a junction review.

A host that acquires district layers itself can expose a `district_sources()`
factory in its local `city_defaults`. The [municipal build](../harness/municipal.py)
then calls the following functions on the returned object.

| Provider | Result |
| --- | --- |
| `surface(context)` | Surface input or `None` |
| `geography(context, surface)` | Geography, terrain and metrics |
| `buildings(context, surface)` | Buildings and metrics |
| `build_vegetation(context, geography, buildings, land_cover)` | Vegetation, metrics and sources |
| `cover_credit(config)` | Optional source credit |
| `registered_use_by_feature(context, features, mapping)` | Hints by feature before architecture |
| `prepare_facts(context, name)` | Ensure a generated facts file is ready before hashing |
| `compile_activity(context, state)` | Enrich the scene in place |

Use [ArcGIS paging](../harness/arcgis.py), [cadastre](../harness/cadastral_buildings.py),
[geographic layers](../harness/geography_layers.py), [water](../harness/water_registry.py)
and [trees](../harness/tree_inventory.py) with local field mappings.
[Spinta](../harness/spinta.py), [register joins](../harness/register_records.py)
and [use hints](../harness/registered_use.py) share the record operations.
Keep source URLs, dates, projection choices, purpose codes, address order and
enrichment callbacks with the host. A host may extend the municipal parser with
`register_commands(commands)` and return an exit code from `run_command(args)`.
Return `None` for a command handled by the engine. A Unity advertising export
requires a host template and its configured scene name.

## Choose a reusable structure

For a mapped footprint, set the recipe on an architecture record and supply its
target, evidence, sources and any measured anchors or parameters. See the
[synthetic shed and pitch](../tests/test_municipal_components.py) for a working
example. The following recipes are opt-in. Check their dimensions, roof forms and
neighbours from the game camera.

- Markets use `market_pyramids`, `market_glazed_hall`, `market_hall` and `market_kiosks`.
- Stations and sport use `platform_canopy`, `coach_platform`, `community_football_pitch` and `air_dome`.
- Halls, offices and blocks use `factory_hall`, `clock_office`, `diagonal_office`, `panel_hotel`, `perimeter_bays`, `panel_point_block` and `glazed_highrise`.

Build individual landmarks with the shared [openings](../harness/model_openings.py),
[roofs](../harness/model_roofs.py), [towers](../harness/model_towers.py),
[platforms](../harness/model_platforms.py), [bridge frames](../harness/model_bridges.py)
and [monument forms](../harness/monuments.py). Keep site-specific arrangements
and measured palettes in the local catalogue.

## Where the district stages run

The [source-backed pipeline](../harness/municipal_pipeline.py) has 33 named stages. The file-based district builder caches ten groups and runs validation, selected adapters and packaging around them. A stage name in this table identifies an operation. It does not imply that a survey with missing inputs has run.

| Original operations | Public implementation and check |
| --- | --- |
| `cover-fallback`, `surface` | [Regional relation helpers](../harness/refresh_land_cover.py), [classified point clouds](../harness/geography_lidar.py) and the terrain stage. Supply complete XML members. Review the gap report before adopting elevations. |
| `geography`, `buildings` | [Map features](../harness/geography_osm.py) and [footprints](../harness/osm_footprints.py). Check clipped streets and whole intersecting footprints. |
| `trolley-wires`, `transit-sweep`, `signal-supports`, `wire-spans` | [Optional layers](../harness/layers.py). Supply `trolley_wires` and a transit inventory, matched paths, `traffic_controls_file` or a support survey as appropriate. |
| `terrain-crossings`, `sports`, `hydrography`, `water-scene` | [Surface processing](../harness/area_pipeline.py). Check embankments, sports grounds, underground channels and continuous water. The separate [water stage](WATER.md) follows terrain corrections. Site-specific water corrections belong in local data. |
| `land-cover`, `vegetation`, `assemble` | Mapped parcels, trees, clock, sources and metrics. Add other vegetation sources through a local adapter. |
| `airfield-lights` | Runway, taxiway and approach lights and PAPI of an area with an `airfield` block, after `assemble`: [airfield_lights.py](../harness/airfield_lights.py), see [Lights and PAPI](BUILD.md#lights-and-papi). Writes the `airfield_lights` layer and `metrics.airfield_lights`; no other area runs it. |
| `airfield-objects` | Control tower, windsocks, jet bridges, floodlight masts, fence pieces and ground vehicles of an area with an `airfield` block, after `airfield-lights`: [airfield_objects.py](../harness/airfield_objects.py), see [Airfield objects](BUILD.md#airfield-objects). Writes the `airfield_objects` layer and `metrics.airfield_objects`; no other area runs it. |
| `fountains`, `architecture`, `fabric`, `education` | The architecture stage calls [specialised builders](BUILD.md#choose-the-builders-for-your-place) and optional [public art](../harness/monuments.py). Keep one treatment per target. |
| `lighting`, `advertising` | [Lighting inventory](../harness/street_lighting.py), [support reconciliation](../harness/lighting_footprints.py), [advertising](../harness/outdoor_advertising.py) and [business signs](../harness/business_signs.py). Enable reviewed profiles explicitly. |
| `activity`, `views` | Set `activity` to true to inspect [mapped premises](../harness/activity.py). Add reviewed viewpoints and, with the necessary stops, a [fleet display](../harness/vehicle_fleet.py). |
| `validate`, `traffic`, `transit`, `daylight-experience` | [Scene validation](../harness/validation.py), [lanes](../harness/traffic_network.py), [demand](../harness/road_traffic.py), [schedule](../harness/live_transit.py), [camera and time](../harness/experience.py). |

After building the game, capture a reproducible flight from the normal home view to the whole district and down to eye level. Use Chrome and the local [application release](DEPLOY.md).

```sh
./city municipal camera-path harbor-tiles --dist ../harbor-game --out output/cameras --query time=13:30
```

## Where trips start and end

The [distant traffic model](../harness/far_traffic.py) can use floor area to estimate travel demand. After building municipal massing, point the [grid tool](../harness/activity_grid.py) at its directory. It reads `massing.json` and checks the index and M1 building chunks against their hashes. With `requirements-city.txt` installed, run the following from the repository root, replacing the paths with your own.

```sh
.venv/bin/python -m harness.activity_grid ../study/massing ../study/activity.json 500
```

Set `"activityGrid": "activity.json"` in the file selected by `far_traffic_file`. The grid path resolves against the city profile directory. Its origin must match the road network. Run `.venv/bin/python -m harness.far_traffic ../study/atlas ../study/traffic.bin ../study/city.json` after building the street atlas. The [bundle](../harness/city_bundle.py) uses the same step. Keep the grid with your study and rebuild it when the source buildings change.

Each 500 m cell assigns homes and workplaces to nearby road vertices. Floor area uses the outer footprint and an estimated storey count from eave height. Check `totals_m2` for unknown uses and large courtyards. These weights are estimates. Measured counts and the [local vehicle simulation](../game/README.md#traffic-and-public-transport) serve different purposes.

## Street posters

Use the [fictional market](../examples/harbor/posters.json) to try the [poster renderer](../game/scripts/build-ad-creatives.mjs) in Chrome. Run this after staging a [game release](DEPLOY.md) and before uploading it.

```sh
node game/scripts/build-ad-creatives.mjs --config examples/harbor/posters.json --output ../harbor-game/ad-creatives
```

Inspect `pier-market-wide.png`, `pier-market-portrait.png` and `pier-market-banner.png`. To show artwork on a mapped sign or shelter, set `creatives` in your `outdoor_advertising_file` to the catalogue path relative to the area. Rebuild the scene and render the same catalogue into that release. The [assignment step](../harness/outdoor_advertising.py) chooses from the allowed kinds and records synthetic artwork. The [game](../game/src/outdoor-advertising.js) selects a format by aspect ratio. Rendering alone adds no signs to the demo. Check rights and credit any original material before you publish.

## Building beyond a district

1. **Prepare the inventory.** Start with a current regional PBF, WGS84 GeoJSON districts and a dated GTFS ZIP. For the standard boundary adapter give district properties a unique nonzero `id` and `name`. Check the coverage profile's `metric_crs` before measuring distances. Retain the source keys and receipt dates.
2. **Choose the city frame.** Assign stable IDs, a shared geographic origin and tile size. A municipal profile has `kind` set to `municipal_streets` and references `inventory`, `details` and the atlas's network and review configuration. Detailed area IDs resolve to JSON beside the profile. Reconcile duplicate feature ownership at each boundary. Check a neighbouring build before citywide processing.
3. **Choose local adapters.** Some specialist inputs use particular provider schemas. Check [transport stops](../harness/transport_stops.py), [lamp records](../harness/lighting_sources.py), [optional address search](../harness/address_search.py), [building registers](../harness/city_footprints.py) and [arterial traffic profiles](../harness/road_traffic.py) before enabling them. Transform the city's fields or write an adapter when the schemas differ. Preserve external field names in the adapter. Keep raw research separate.
4. **Build from near to far.** Check [district geometry](../harness/area_pipeline.py) and [optional layers](../harness/layers.py). Add base, distant massing, parent tiles, imagery and near-ground only with the corresponding inputs. Inspect two districts and the seam between them. The viewer can load a city with a different detail radius for each device.
5. **Validate the release.** Re-run with a warm cache. Verify geometry and companion hashes, timetable and facts. Check the normal camera at ground level, across a seam and at a wide zoom. Compare memory, visible geometry, request counts and frame times. Review tile reports against the initial phone targets of 600,000 vertices and 30 MB of geometry per leaf. Test on hardware before treating that budget as accepted.
6. **Keep the deployment explicit.** `package` covers the single-district manifest, tile pairs, traffic, transit, setbacks and local facts. A full city with extra binary layers needs those layers staged separately. Inspect the runtime network log and verify all assets before publication. A successful district build alone cannot certify citywide coverage.

The repository deliberately excludes any particular city's source cache, municipal credentials, unique model catalogue, editorial archive and production releases. This means some commands require new city-specific configuration before they can run. The two example districts exercise the common path. Large municipal builds and provider-specific adapters need validation against the intended city.
