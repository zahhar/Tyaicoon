# Research a city from a prompt

[Text to City](../README.md) · [Agent instructions](../.agents/skills/text-to-city/SKILL.md) · [Build guide](BUILD.md) · [Viewer and deployment](DEPLOY.md)

Start with what a person would recognise. For *“Build Porto around Praça da Ribeira”*, that might be the shape of the square, the descending streets and the row of houses facing the Douro. Turn these into checks for the first preview.

## 1. Decide what to build first

Use the user's date, boundary and purpose if supplied. Otherwise start with a small district at the most recent date the evidence supports. Resolve names against a municipal map, using [Wikidata](https://www.wikidata.org/) for alternate spellings and identifiers. Ask if the choice is material, for example which of two cities they mean or whether to reproduce a square before or after redevelopment.

Use a separate study folder. Run from the repository root after [setup](../README.md#build-your-first-district).

```sh
./city research start Porto --country Portugal --district Ribeira \
  --language Portuguese --out ../porto-study
```

`BRIEF.md` contains seventeen starting searches. Add the original request, local names, target date, first extent, reference views and open questions. `sources.json` starts with seventeen unverified leads. Reuse an existing study by editing its files and running `review`. The CLI leaves web searches and decisions to the person or coding agent running it. Use [the complete field checklist](FIELDWORK.md) for all 17 topics, including fleets, local stories, public art and airports.

The same command starts a [local tracker](TRACKING.md). Read `PROGRESS.md` and update it through `./city track ../porto-study`. Keep the log and evidence with the study. A source review reports the fields it checked. The agent records what that review establishes.

## 2. Search where the records are made

Translate queries into the local language. Search the city and district first, then the street, building name, former names and local abbreviations. Use the [European data catalogue](https://data.europa.eu/en) or a national portal to find publishers. Open the issuing organisation's dataset, documentation and reuse terms. Look at a sample feature inside the district before trusting a catalogue's coverage.

| Topic | Where to look | What to bring back |
| --- | --- | --- |
| Map | Municipal GIS, cadastral office, [OpenStreetMap](https://www.openstreetmap.org/export) | Boundary, entrances, footprints, streets, crossings and dated identifiers. Check complete polygons at the edge. |
| Terrain | National mapping agency, elevation and LiDAR portals | Bare-earth grid, units, horizontal CRS and vertical datum. Surface models can include roofs and trees. |
| Buildings | Planning office, heritage register, building surveys, recent aerial views | Eaves, ridges, floors, courtyard holes and distinctive silhouettes. Sample ordinary roofs as well as landmarks. Find the common building types, their construction years and how they sit on a block, so that [fabric rules](BUILD.md#ordinary-buildings) can tell them apart. A building register or survey that gives a construction year, a wall material or a renovated state per building can be supplied as [building facts](BUILD.md#building-facts); record its licence and date. |
| Mobility | Street authority, transit operator, [Mobility Database](https://mobilitydatabase.org/) | Lanes, bridges, stop positions and [GTFS Schedule](https://gtfs.org/documentation/schedule/reference/) for the target service date. Separate schedules from live observations. |
| [Water](WATER.md) | Catchment and navigation authorities, ferry operators | Look for river surfaces and axes, lakes, ponds, canals, culverts, islands, piers and dated seasonal service. |
| Landscape | Parks department and public works | Tree inventory, ground cover and ornamental fountains. Check dry and operating views. |
| Lighting | City lighting operator, bridge drawings, dated street views | Compare supports with bridge outlines and above-ground footprints. Separate poles, attached lights and unresolved positions. |
| Places | Education registers, operator directories, municipal inventories | Kindergartens, schools, campuses, shops, public art and fuel networks. Retain wings and courts. Check storefronts, canopy, pumps and signs from a typical viewing distance. |
| Airports | Airport operator, civil aviation authority, [OurAirports](https://ourairports.com/data/), OSM `aeroway=*` | ICAO and IATA codes, runway designators, thresholds, elevations, stands, navigation aids, tower, windsocks and fence. See the [airport guide](AIRPORTS.md). |
| Imagery | National orthophotos, local archives, [Wikimedia Commons](https://commons.wikimedia.org/wiki/Commons:Reusing_content_outside_Wikimedia) | Viewpoint, capture date, author, licence and permissible use for each image. Record which details the view actually supports. |

For example, search `Porto carta de património urbanístico arquitetónico dados abertos`. The [municipality's heritage map](https://dadosabertos.cm-porto.pt/dataset/carta-de-patrimonio-i-patrimonio-urbanistico-e-arquitetonico-e-patrimonio-natural-pdm-2021) is a lead for historic fabric. Check [the heritage entry for the square](https://imovel.patrimoniocultural.gov.pt/detalhes.php?code=74501) for context. Neither source establishes every roof height.

When dates disagree, compare capture dates and measurement methods for the specific feature. Keep conflicting records and explain which one you used. If a source is unavailable or its terms are unclear, record the gap and try another provider. Ask before using paid access or publishing material beyond the agreed scope.

## 3. Record evidence

Edit the study's `sources.json`. Duplicate a row when a topic has several sources. Set `use` to `lead` while investigating, `reference` for a checked source used for comparison, `input` for data entering the build, or `excluded` with `checked_on` and `notes` explaining why it was left out.

For a reference or input, fill every field. This example records the map from the trial below. Use the actual snapshot date of your file.

```json
{
  "topic": "map",
  "use": "input",
  "publisher": "OpenStreetMap contributors",
  "url": "https://www.openstreetmap.org/copyright",
  "snapshot": "2026-12-15",
  "checked_on": "2026-12-16",
  "terms": "ODbL 1.0",
  "terms_url": "https://www.openstreetmap.org/copyright",
  "coverage": "Selected objects around Praça da Ribeira, excluding river multipolygons",
  "crs": "EPSG:4326",
  "evidence": "Observed",
  "notes": "Overpass snapshot at 22:40:57 UTC. Query saved as map.ql. Heights incomplete."
}
```

Use stable public links. Keep the download URL, query, file hash, units, transforms, omissions and any required attribution in the study. For a photograph, describe its viewpoint and use `not applicable` for the CRS. Distinguish **Observed** records, **Derived** calculations, **Estimated** measurements and **Synthetic** stand-ins. A mapped footprint can have a synthetic height.

Keep originals outside Git. Only carry reviewed attribution into the area profile. The study register and the build receipt named `generated/ID/sources.json` are different files.

## 4. Acquire the first map

Use a supplied XML extract, a small [OpenStreetMap export](https://www.openstreetmap.org/export), or a local extract prepared from a [regional download](https://download.geofabrik.de/). The CLI reads uncompressed OSM XML. Include complete referenced nodes, ways and multipolygon members.

For a small one-off study, generate a selective [Overpass query](https://dev.overpass-api.de/overpass-doc/en/full_data/bbox.html). The CLI takes **west, south, east, north** and writes Overpass coordinates in the required order. It sends nothing.

```sh
./city research query --bbox -8.6146 41.1399 -8.6114 41.1417 > ../porto-study/map.ql
```

Review the query and the [instance usage guidance](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html). With network access, a one-off request for that small area looks like this.

```sh
curl --fail --show-error --max-time 60 --get \
  --data-urlencode data@../porto-study/map.ql \
  https://overpass-api.de/api/interpreter -o ../porto-study/district.osm
```

Read the response and its `osm_base` timestamp. Keep the snapshot for rebuilds. Use regional files for larger work. The starter query selects common nodes, ways and building multipolygons. A river, park or plaza mapped as a larger relation may be missing. Check the boundary on a reference map and obtain complete members for missing features before extending the scene.

## 5. Turn evidence into a build

Install the city tools with `.venv/bin/python -m pip install -r requirements-city.txt`. Create `../porto-study/area.json` from the [profile example](BUILD.md#1-put-the-area-beside-its-source). Use ID `porto-ribeira`, the same bounds, `district.osm` and the real source date. Set `source.url`, `source.date` and `source.license` to the map input's `url`, `snapshot` and `terms`. Put additional input credits in `sources`.

```sh
./city research review ../porto-study --area ../porto-study/area.json
./city survey ../porto-study/area.json --out ../porto-study/survey
./city build ../porto-study/area.json --tiles --preview
./city verify porto-ribeira-tiles --against porto-ribeira
./city package porto-ribeira-tiles --out ../porto-preview
```

Read `review.json` before building. It checks recorded fields and lists unresolved topics. With `--area` it also matches map metadata, checks the XML snapshot date when available, hashes the XML, counts raw tags and lists named buildings needing checks. Review any unmatched source. A valid register alone cannot establish accuracy or permission to redistribute. Run without `--area` to review leads before downloading.

The [build pipeline](../harness/area_pipeline.py) reads OSM XML, optional terrain grids, building overrides, architecture recipes and GTFS archives. Use [the LiDAR adapter](FIELDWORK.md#2-measure-the-ground-and-roofs) with classified LAS or LAZ. Other municipal formats and photographs may need conversion or manual review. Researching a fuel brand or a fountain does not create its 3D model automatically.

## What the Porto trial revealed

On the 15 December 2026 [OpenStreetMap](https://www.openstreetmap.org/copyright) snapshot, the query above returned **214 building records**. Of these, **129** lacked both usable height and storeys and **20** lacked a supported roof shape. The district builder kept **213 buildings** after geometry and extent checks. The eight tiles reconstructed the original feature collections.

The first preview showed streets down to the quay, yet the Douro surface was missing. The water area in the extract was a fountain. One mapped stream segment ran underground. A count of water features alone would have missed the problem.

See the [water workflow](WATER.md) for the optional `--water` query and checks on the finished scene. Before calling the waterfront complete, obtain the full river polygon, check the slope against a terrain model and compare the ordinary roofs with dated images. Show the user the first preview, flag the estimates and explain what the next pass will change. Repeat the build and compare scene hashes before [connecting a viewer](DEPLOY.md).
