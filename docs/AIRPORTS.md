# Find the airports and say what is known

[Field guide](FIELDWORK.md) · [Municipal tools](MUNICIPAL.md) · [Research](RESEARCH.md) · [Rules](../harness/airports.py) · [Reader and command](../harness/airports_inventory.py)

A city may have no airport, one or several: an international airport, a small airfield, a heliport on a hospital roof, a military field. This guide covers the first step of the airport work (part 1 of [issue #50](https://github.com/shalenchanka/Tyaicoon/issues/50)). It finds every aerodrome in or near the area, writes one record for each and reports what the open map has and what it lacks. It draws nothing. The rules need no network.

## Try it locally

After [setup](../README.md#build-your-first-district) run these commands from the repository root. The bundled examples have no airport, so each writes an empty list and succeeds.

```sh
./city municipal airports harbor --output ../study/airports
./city municipal airports orchard --output ../study/airports
```

For a real city, point the command at a profile and a local extract, and add the [OurAirports](https://ourairports.com/data/) files if you have them.

```sh
./city municipal airports ../study/area.json --map ../study/region.osm.pbf --boundary ../study/city.geojson \
  --ourairports ../data/ourairports --ourairports-date 2026-12-20 --out ../study/airports.json
```

`./city survey PROFILE` writes the same inventory as `airports.json` beside the fuel, fountain and education catalogues. Put an `airports` block in the profile to name the OurAirports folder and change the limits. All keys are optional.

```json
{
  "airports": {
    "ourairports_dir": "../data/ourairports",
    "ourairports_date": "2026-12-20",
    "near_km": 10,
    "ourairports_radius_km": 30,
    "ourairports_types": ["large_airport", "medium_airport", "small_airport", "heliport"]
  }
}
```

Only the survey and this command read the block. A `build --tiles` reports that it did not read `airports`, which is expected.

Network: the rules read two local files and never fetch. A profile with an `inventory` file takes its extract through the build cache, which downloads it the first time unless you pass `--offline` or `--map FILE`. A profile with `osm_file` reads that file. The OurAirports files are never fetched.

The command is `./city municipal airports CITY`. `CITY` is a profile with an `inventory` file (a municipal study), or any profile with an `osm_file`. `--map` replaces the extract, `--boundary` replaces the bounding box with a municipal polygon, `--ourairports DIR` names the folder with `airports.csv` and `runways.csv`, `--out FILE` sets the output and `--output DIR` the parent folder (default `generated/ID/airports.json`). There is no OurAirports download option. Fetch the files yourself, keep them outside Git and record the download date. A folder without `runways.csv` still works, and the command prints a warning (also kept in `inputs.ourairports.warnings`) because no runway can then be filled in or listed for a gateway.

## What it reads

| Source | What it gives | Terms |
| --- | --- | --- |
| [OpenStreetMap](https://www.openstreetmap.org/copyright) `aeroway=*` and a few related tags | Aerodromes and heliports, runways with `ref`, geometry, `width`, `surface`, `lit`, taxiways, aprons, stands, gates, jet bridges, holding positions, navigation aids, towers, windsocks, hangars, terminals, fence, fuel | ODbL 1.0. Credit OpenStreetMap contributors and share derived databases alike. |
| [OurAirports](https://ourairports.com/data/) `airports.csv`, `runways.csv` | ICAO, IATA and local identifiers, names, types, elevations, runway end headings, displaced thresholds, end elevations, lighting flag | Public domain. The files change nightly, so record the download date. |

The reader takes an OSM XML or PBF extract. A PBF is filtered by tag inside osmium before any geometry is built. It reads the area plus `near_km` plus 5 km, measured in metres on each axis (a degree of longitude is shorter at high latitude), and keeps any way whose bounding box meets that box, so a runway or an area that crosses it with no node inside is kept. A whole-country PBF takes about 10 seconds. Limits: osmium needs a node location index while it reads. It is kept in a temporary file, about 470 MB for a 225 MB country extract, and removed afterwards, so plan for that much free disk. The whole command peaked at about 0.67 GB of memory on that extract, against 1.3 GB with the index in memory, in the same time. A regional extract needs far less. An object whose geometry is invalid is repaired, and an object that cannot be repaired is skipped and listed in `report.skipped`. Tags read: `aeroway` (aerodrome, heliport, helipad, runway, taxiway, taxilane, apron, parking_position, gate, jet_bridge, holding_position, navigationaid, windsock, tower, terminal, hangar), `man_made=tower` with `tower:type=aircraft_control`, `building=hangar|terminal|control_tower`, `barrier=fence`, `landuse=military`, `disused:aeroway` and `abandoned:aeroway` of an aerodrome or heliport, `disused=yes` and `abandoned=yes`, `military=airfield`, `aerodrome`, `aerodrome:type`, `icao`, `iata`, `ele`, `ref`, `width`, `surface`, `lit`, `name`, `name:en`, and, as a name for a nameless heliport, named places with `amenity=hospital|clinic|university|college`, `healthcare=hospital`, `building=hospital|hotel` or `tourism=hotel`, and for fuel `amenity=fuel`, `aeroway=fuel`, `fuel:jet_a1`, `fuel:avgas`, `fuel:100ll` and `content` of kerosene or avgas. No displaced-threshold tag is read from OSM. The values come from OurAirports. Closed OurAirports runways and airports of type `closed` or `balloonport` are ignored.

## Which airports are found

- Every `aeroway=aerodrome` or `heliport` object (node, way or relation) whose footprint lies within `near_km` of the area (default 10 km). The footprint is the mapped area or, for a point, a disc of 600 m, plus the runways (100 m round each for an area, 500 m for a point). The ground is narrower: the mapped area and 100 m round each runway.
- A disused or abandoned aerodrome, heliport, runway or pad (`disused:aeroway=aerodrome`, `disused=yes` and the same with `abandoned`) is not an airport. It is listed in `report.closed`.
- Objects with the same ICAO code, or a point mapped inside the area of another, are one airport.
- Runways that no aerodrome object claims (within 3 km) form an airport of their own. A helipad outside every aerodrome and heliport is a heliport. Pads within 150 m belong to one heliport.
- A gateway is an airport outside the near distance that the area still lists, because a flight would reach it. There are two kinds. An OurAirports airport within `ourairports_radius_km` of the area (default 30 km) that OSM does not have is a gateway without geometry (`"geometry": "ourairports_only"`). An airport that OSM maps beyond `near_km` but OurAirports places within the radius keeps its OSM name, objects and runways and is marked `"geometry": "osm_outside_area"`. An OSM airport that is beyond `near_km` and has no OurAirports row within the radius is not listed and counts in `outside_area`. Without an area no gateway is added.
- The OSM airport and the OurAirports row are paired in two passes over all airports at once, so the order of the objects never matters. First by code: the exact `ident`, then `gps_code` or `icao_code`, then the IATA code. Then by position within 2 km, nearest pair first, for the airports and rows left over. A heliport only pairs with a heliport, and a position never pairs two airports that both carry ICAO codes which differ. The pairing method is in the record. A row with no coordinates still pairs by code.
- The key `id` is the ICAO code. With none, it is the OurAirports identifier, else `local-way-123`, taken from the first OSM object of the airport (by type, then by number, so `node/9` comes before `node/10`). A note says which. Adding unrelated features never changes it. The ICAO code is the OSM `icao` tag, else the four-letter `icao_code`, `gps_code` or `ident` of OurAirports.

Kind is one of `international_airport`, `regional_airport`, `airfield`, `heliport` and `military`. The first rule that applies decides:

1. `aeroway=heliport`, or a helipad alone: heliport.
2. `military=airfield`, an `aerodrome` or `aerodrome:type` of `military` (observed), or a position inside `landuse=military` (derived): military.
3. `aerodrome=international` or `regional` (observed), `airstrip`, `private`, `other` or `gliding` (airfield, observed).
4. The OurAirports type: large, medium, small and seaplane base become international, regional and airfield, and heliport stays heliport (derived).
5. A rule (estimated): an IATA code and a runway of 2,500 m or more is international, any IATA code is regional, the rest is an airfield.

## The record

`airports.json` has `"version": 1`, the usual survey header (`crs`, `osm_snapshot`, `sources`, `sha256`), `inputs.ourairports` (name, URL, licence, date and SHA-256 of each file, or null), `airports` and `report`. Keys are sorted and floats rounded, so two runs on the same input give the same bytes.

Every value is `{"value": …, "status": …, "source": …}`.

| Status | Meaning |
| --- | --- |
| `observed` | Stated by a source: an OSM tag, a CSV column, a mapped position. A unit conversion (feet to metres) keeps it. |
| `derived` | Computed from observed values: a heading from the runway geometry, a threshold from the end and its displacement, an area centre. |
| `estimated` | A rule or a default, never a source. The `source` field says which rule. |
| `missing` | Nothing is known. `value` is null. |

`source` is `osm:way/12` (with the tag or `geometry` where it matters), `ourairports:airports:IDENT`, `ourairports:runways:ID` or `rule: …`.

An airport record holds:

| Field | Content |
| --- | --- |
| `id` | The stable key. |
| `icao`, `iata`, `name`, `name_en` | Values with status. OSM wins; OurAirports fills a gap. A heliport with no name takes the name of the named place around it, else the nearest within 150 m (status `derived`, the source names the object). Otherwise the name stays missing. |
| `kind` | One of the five kinds, with the rule that chose it. |
| `reference_point` | `[lon, lat]`: the mapped node, else the centre of the area, else the centre of the runways, else the OurAirports point. |
| `elevation_m` | OSM `ele` (a negative value is read as it is), else OurAirports, else missing. |
| `geometry` | `osm`, `osm_outside_area` or `ourairports_only` (see gateways above). |
| `osm`, `ourairports` | The OSM objects and the OurAirports row (`ident`, `id`, `match`). |
| `runways` | One entry per runway. |
| `helipads` | Mapped pads: OSM id, position, `ref`. |
| `notes` | Plain sentences, such as a missing ICAO code. |

A runway holds `designators` (such as `01/19`), `osm` (way id or null), `geometry` (`osm` or `ourairports`), `length_m`, `width_m`, `surface`, `lit` and two `ends`, the lower runway number first (01 before 19, 18 before 36), whatever way the path was drawn. Length is measured along the mapped way, in metres (derived). A runway drawn as several ways laid end to end (the same `ref` or none, meeting within 30 m and running the same way within 10 degrees) is one runway; it carries the lowest way id and a note. Width, surface and lighting come from the tag, then OurAirports, then a rule (estimated: width from the length, asphalt, lit from 1,200 m). A surface tag that is not already a family name (`paved`, `fine_gravel`, `sand`) is read as one and the value is `derived`, with the tag in the source; a tag that already names a family stays `observed`.

Each end holds:

| Field | Content |
| --- | --- |
| `designator` | From the way's `ref` (`01/19`, `09L/27R`), else from OurAirports, else estimated: the heading in tens of degrees rounded half up (355 is 36, never 00), with L, C and R for two or three parallel runways. A parallel runway closer than one runway width gets no letter, because it is one pavement drawn twice. A published OurAirports designator (the source says so) wins over one estimated from the true heading. A letter that is not L, C or R on a published designator (`15H`) is kept and ignored when pairing. |
| `true_heading_deg` | Computed from the geometry (derived), below 360 (a heading that rounds to 360 is 0.0). Without geometry the OurAirports value, else the designator times ten (estimated). |
| `runway_end` | The end of the mapped path (observed). For a runway mapped as an area it is the middle of a short side of the minimum rectangle, found in metres (derived). |
| `threshold` | The end moved inward along the heading by the displacement (derived). Where the displacement is the estimated zero, the threshold is the runway end and is `estimated`. |
| `displaced_threshold_m` | OurAirports, else 0 (estimated). |
| `elevation_m` | OurAirports, else the airport elevation (estimated). |

Which end is which: the way has no direction that means anything, so the end at the start of the path takes the designator of the `ref` whose number is nearer to the path heading, and the other end takes the other. A `ref` whose numbers do not differ by 18, or whose nearer number is more than 30 degrees from the heading, adds a note to the runway. Headings are true, so a designator can differ from the heading by the magnetic declination.

### Merging with OurAirports

OSM geometry wins for positions. OurAirports fills identifiers, elevations, displaced thresholds and any runway attribute OSM lacks. A runway is paired with an OurAirports runway in three passes, each row used once: by designators (a surface letter ignored), then by both ends within 400 m with the smallest summed distance first, then, for a pair that is mutual and unique among what is left, by designators one apart (mapped or estimated 14/32 against published 13/31): both numbers within one, never the same numbers with another L, C or R, and, where OurAirports has them, the length within 15%, each heading within 10 degrees and the centres within 400 m. The mapped geometry stays. In the third pass the published designator is used and the report records the difference. A runway paired by position with another number keeps the map's `ref`, and the report records it as well. The value OSM gave stays, and the report records the disagreement:

| Field | Reported when |
| --- | --- |
| `heading` | the computed true heading differs from `le_heading_degT` or `he_heading_degT` by more than 3 degrees |
| `length` | the mapped length differs from `length_ft` by more than 5% |
| `elevation` | OSM `ele` differs from OurAirports by more than 10 m |
| `surface` | both give a surface and the families differ |
| `reference_point` | the points are more than 2 km apart |
| `designator` | the designators differ (kept: `ourairports` when found by the third pass, `osm` when found by position) |
| `iata` | the codes differ |
| `runway` | OurAirports lists an open runway that OSM does not have |

## The coverage report

`report.summary` counts airports, mapped airports, gateways, kinds, airports outside the area, disagreements, skipped features and closed aerodromes. `report.skipped` lists objects whose geometry was empty or could not be repaired (OSM id and reason), `report.closed` the disused or abandoned aerodromes, heliports, runways and pads. `report.parameters` lists the limits in use. `report.airports` has one entry per airport: `coverage`, `missing` and `disagreements`.

In the runway detail, `with_ref`, `with_width`, `with_surface` and `with_lit` count values taken from OSM tags (a surface read from a tag counts). A value that OurAirports filled in is observed in the record but does not count there: the report says what the map has.

Each coverage item has `count`, `status` (`observed` or `missing`), `detail` and `fallback`. A missing item names the rule a later part uses, and marks it `estimated`. A fixed-wing airport reports these items; a heliport reports `helipads` and the common ones.

| Item | Counted from | Fallback when missing |
| --- | --- | --- |
| `runways` | mapped runway ways (detail: with `ref`, `width`, `surface`, `lit`) | no pavement; OurAirports ends only |
| `stands` | `aeroway=parking_position`, with and without `ref` | derived along the terminal and on the apron from the catalogue stand sizes (part 5) |
| `gates`, `jet_bridges` | `aeroway=gate`, `aeroway=jet_bridge` | numbered along the terminal; stairs at every stand (part 5) |
| `holding_positions` | `aeroway=holding_position` | bars at the Annex 14 distance where a taxiway meets a runway |
| `taxiways`, `taxiway_names` | taxiway and taxilane ways; those with `ref` | pavement not drawn; no designator painted |
| `navaid_papi`, `als`, `rwe`, `rwc`, `rwt`, `tdz`, `txe`, `txc`, `vasi` | `aeroway=navigationaid` by `navigationaid` value (a `;` list counts each) | PAPI on the left at 3.00 degrees, approach lights by runway length, edge, centre, threshold and touchdown lights from spacing rules (part 3); VASI is replaced by PAPI |
| `tower`, `windsocks` | towers; `aeroway=windsock` | a standard tower beside the apron; one windsock per runway |
| `hangars`, `terminals` | `aeroway` or `building` of that kind | nothing drawn; buildings keep their type |
| `perimeter_fence` | `barrier=fence` that surrounds the airport or runs within 150 m of its ground (detail: mapped length, whether a closed ring surrounds it) | none |
| `fuel` | fuel tags listed above | a synthetic fuel farm (part 5) |
| `helipads` | `aeroway=helipad` | one pad at the reference point |

An object attaches to the nearest airport it belongs to. An object whose tags say it is aviation (an `aeroway` tag, aviation fuel, an aircraft control tower) attaches within 100 m of the footprint, 1.5 km for navigation aids. An ordinary `amenity=fuel`, `building=hangar` or `building=terminal` attaches only inside the ground, so a petrol station or a farm hangar near a point aerodrome is not counted. A fence attaches when a closed fence surrounds the airport or when it runs within 150 m of the ground. A helipad attaches within 100 m of the ground, or within 300 m of a point aerodrome, unless it stands inside a named place such as a hospital; then it is its own heliport. An airfield with no mapped object other than its runway therefore reports nearly everything as missing, and that is the useful answer.

## Check a result

1. Compare the count of airports with a flight map or the operator's list. A missing airport is a gap in the extract or in the area, a surplus one is often a duplicate. Read `notes` for local ids.
2. Read `report.disagreements` before using any runway number. Decide which source is right from the operator or the national AIP and fix OSM or record the choice in the study.
3. Read each `missing` list and treat the fallback as an estimate in every later report.
4. Run it again and compare the bytes. Run it on an area with no airport and check that the list is empty.

## What is not built yet

This is part 1. The remaining parts of the issue are not here:

- Part 2: runway paint, objects such as the tower and windsock, the flatness check.
- Part 3: runway and taxiway lights, approach lights, the PAPI.
- Part 4: aircraft and liveries.
- Part 5: stands, turnarounds and ground equipment.
- Part 6 includes [offline typical weeks and hourly comparisons](FLIGHTS.md). Motion, taxi routes and clearance checks remain separate.
- Part 7: the `airports` block in the scene manifest, the city card and the registry.
- Part 8: live aircraft.

The X-Plane Scenery Gateway is not read, pending permission. The inventory does not enter the scene or the cache of any build stage, so a build with or without it gives the same scene hash.

### Winter operations

The parcel raster reserves class byte 17 for cleared airfield pavement and 10 for markings. Both still select flat ground detail. This is a simulation of routine winter maintenance. Snow remains on surrounding grass and roofs. The minimal profile allows four apron mast pools in the existing lighting pass. Mast locations and vehicle positions remain estimates where no mapped fixture exists.
