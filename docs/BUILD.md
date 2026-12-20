# Build a district

[Home](../README.md) · [Research a city](RESEARCH.md) · [Scene format](SCENES.md) · [Package and deploy](DEPLOY.md)

Starting with a place name? Follow the [research guide](RESEARCH.md) first to choose a small extent, find a map and record its terms.

## 1. Put the area beside its source

Create a directory outside the checkout for your input. Save a small, uncompressed OpenStreetMap XML extract there as `district.osm`. Include the referenced nodes, ways and multipolygon members, even when they fall beyond the boundary. The district builder reads this XML locally. It does not import a PBF or fetch a missing street.

Save an `area.json` in that directory. The numbers below are an example window. Replace them with your extract's bounds and record its actual snapshot date.

```json
{
  "id": "my-district",
  "title": "My district",
  "bbox": [-2.001, 38.999, -1.999, 39.001],
  "osm_file": "district.osm",
  "source": {
    "name": "OpenStreetMap contributors",
    "url": "https://www.openstreetmap.org/copyright",
    "license": "ODbL 1.0",
    "date": "2026-01-01",
    "status": "Observed"
  },
  "traffic": true,
  "tile_size_m": 125
}
```

- Give each area a unique lowercase ID with letters, digits and hyphens. Builds with the same ID share an output directory.
- Coordinates are WGS84 decimal degrees in **west, south, east, north** order. Keep the window small and on one side of the antimeridian. Distances use a local approximation centred on the area.
- Paths in the profile resolve from the profile's directory. The `city` launcher resolves command-line paths from the repository root. Absolute paths work everywhere.
- `Observed` describes the origin of the map. A tagged height can still be estimated. For invented maps, use `Synthetic` and your own source details as in [Orchard Grove](../examples/orchard/area.json).

## 2. Compile and check

Run these commands from the repository root, substituting your actual path.

```sh
./city build /path/to/area.json --tiles --preview
./city verify my-district
./city verify my-district-tiles --against my-district
```

The first build writes both outputs under `generated/`. To use another directory, pass `--output /path/to/builds`. For subsequent commands, give the path to the specific scene directory. Use a dedicated output folder for each bundle. Re-exporting replaces its manifest and prunes superseded tile files.

### What changes when you edit a file?

The stages track configuration values, code, files and upstream results. Changing the tree positions invalidates the XML-dependent work. Changing a tower cap only affects stages that use the architecture catalogue. Compare the `hits`, `runs` and `stages` entries of `stages.json` after two builds. Timing data and the local cache path can vary. Compare the scene hash in `sources.json` for content identity.

Use `--no-stage-cache` to run all stages, or set `CITY_CACHE` to an external directory you own. The defaults are `~/Library/Application Support/Tyaicoon/sources` on macOS and `$XDG_DATA_HOME/tyaicoon/sources` on Linux, falling back to `~/.local/share/tyaicoon/sources`. Intermediate data lives under `.stages/`. Keep the cache local and separate from any files you publish.

## 3. Add detail when you have evidence

### Terrain

Ground defaults to a flat synthetic surface at zero metres. Set `elevation_m` for another constant height, or supply `terrain_file` with a grid that matches the exact area bounds. The file takes this form.

```json
{
  "bbox": [-2.001, 38.999, -1.999, 39.001],
  "columns": 3,
  "rows": 2,
  "elevations": [8, 8, 9, 7, 7, 8],
  "source": "Illustrative slope",
  "datum": "Local metres"
}
```

Rows run north to south and samples within a row run west to east. All values must be finite. Record credits and terms for a real grid in the area's `sources` array. The SVG draws a flat diagram even when the JSON contains relief.

For local point clouds follow [the LiDAR workflow](FIELDWORK.md#2-measure-the-ground-and-roofs). Use `./city qa ID-tiles --against ID --require terrain` to check the resulting tile boundaries. Add `--max-ground-gap METRES` when you need an explicit limit on interpolated ground. A seam check can pass even if the source datum is unknown or a whole bank was interpolated.

### Trees and reviewed gaps

Start with mapped trees. For inventory records, install `requirements-city.txt` and use [match_inventory](../harness/tree_inventory.py) in a local adapter. Pass the mapped features, pairs of coordinates and attributes, a projection in metres and the local record ID field. Only reciprocal neighbours within 4 m with a 1 m margin on both sides are joined. Review ambiguous IDs and keep local species codes, dates and provider rules with the adapter.

To populate unobserved woodland, set `"woodland_fill": true` and `"woodland_origin": [longitude, latitude]` in the area profile, using the same numeric origin in adjacent districts. Start with resolved land cover that excludes roads and buildings. A stride of 1, 2 or 3 in `woodland_stride` thins the same synthetic 9 m grid. A component containing observations is left alone unless its cover ID appears in `sparse_woodlands`. Sparse fill keeps 9 m from observations and 2.5 m from edges.

Use `tree_clearance` for reviewed conflicts, for example `{"street-id":["tree-id"]}`. Only trunks that still intersect that ground street are withheld. Bridge and tunnel reviews require separate evidence. These optional passes exclude points inside building and water polygons. Inspect `metrics.vegetation` and the game, including both banks and neighbouring tiles. Keep observed locations in the inventory.

### Buildings

The harness retains a whole building polygon when it intersects the window. It uses a supported `height` tag first, then `building:levels` times 3.2 m, then a size-based fallback. To supply a documented local height, put a `building_overrides` object in your area and key it by an ID from the scene. Each height needs `height_m`, `height_status`, `height_method` and a reference `url`. Include the source terms in `sources`.

A height measured to the ridge, for example from LiDAR, can push an ordinary house past the 21 m limit at which the fabric draws a flat block. When the evidence shows the roof form, add `roof_shape` (such as `gabled`, `hipped` or `flat`) and a `roof_method` to the same override. A spread of several metres between low and high roof returns inside the footprint indicates a pitched roof. The ridge still follows the longer side of the footprint.

For a procedural landmark, start with the [harbor tower](../examples/harbor/architecture.json). The target identifies a mapped feature. The recipe receives its footprint in metres, with the origin at its centroid. Dimensions, colours and anchors stay in the catalogue. The available recipes include tiered towers, domes, heritage blocks, measured volumes, construction sites, street hotels, retail stores and ribbon blocks.

A round fort or drum with a raised rim around a lower platform uses `tiered_tower`: the mapped footprint as a flat `body` at platform height, and a `round` tier with `inner_width_m` and a `flat` cap for the rim. A further tower can stand on the rim at an anchor.

For a simple rectangular hall, use [`gabled_hall`](../harness/gabled_hall.py). The ridge follows the long axis. Try this entry in a copy of Orchard Grove by saving the array as `hall.json` and setting `"architecture_file": "hall.json"` in `area.json`. The eave and ridge heights are measured above local ground. Choose a different recipe for a courtyard or an irregular plan.

```json
[
  {
    "target": "building-osm-way-109",
    "recipe": "gabled_hall",
    "params": {"eave_m": 7, "peak_m": 10, "wall": "#ddc59b", "roof": "#93583c"},
    "evidence": "Synthetic study of a school hall",
    "sources": [{"name": "Orchard Grove", "url": "urn:tyaicoon:example:orchard", "license": "GPL-3.0-or-later", "date": "2026-12-16", "status": "Synthetic"}]
  }
]
```

### Choose the builders for your place

The agent can select modules by adding files to the area profile. The filenames below are profile **keys**. Each value points to a local catalogue you prepare from the study. Start with one site, check its ID and evidence, then reuse the treatment where the same design occurs.

| What the user recognises | Builder and profile key | Evidence to collect |
| --- | --- | --- |
| Roofs across an ordinary block | [Building fabric](../harness/building_fabric.py) runs by default, with optional `building_fabric_file` | Compare roof shape, ridge direction and materials for a representative sample. |
| A tower, dome or civic building | [Architecture](../harness/architecture.py) · `architecture_file` | Start with the [example tower](../examples/harbor/architecture.json). Record dimensions, target ID and the view used to check it. |
| A distinctive row of shops | [Streetscape](../harness/streetscape.py) · `streetscapes_file` | Identify the street-facing wall, frontage rhythm, entrances and upper floors. |
| Schools and campuses | [Education](../harness/education.py) · `education_file` | Match representative exteriors to footprints and retain wings and courtyards. |
| A fuel station | [Fuel stations](../harness/fuel_stations.py) · `fuel_stations_file` | Supply a network profile and its inventory with orientation, canopy dimensions and brand cues. |
| A long building of parts: pavilions, an arcaded hall, a later wing | [Sectioned hall](../harness/landmark_sections.py) · `architecture_file`, recipe `sectioned_hall` | Measure each part's eave and ridge height and its length along the building (point cloud or survey). Photograph the facade for the arcade, the window rows and the clock. |
| A Gothic church with aisles, a polygonal choir and a tower | [Gothic church](../harness/landmark_church.py) · `architecture_file`, recipe `gothic_church` | Measure the ridge, the eaves, the aisle roofs and the tower from the lidar surface, and photograph the sides. |
| A tower of a town wall or a gate tower | [Gate tower](../harness/landmark_tower.py) · `architecture_file`, recipe `gate_tower` | Measure the eaves, the roof and the lantern from the lidar surface; photograph each face for the gate arch, the windows, the clock and the quoins. |
| A plastered town house with window rows, a shaped gable, a clock or a belfry | [Town house](../harness/landmark_house.py) · `architecture_file`, recipe `town_house` | Measure the eave, the ridge and the box from the lidar surface; photograph the front for the window rows, the pilasters, the door and the gable. |
| A fortress with its vineyard slope, a town wall or a covered walkway on arches | [Works that follow the ground](../harness/landmark_works.py) · `architecture_file`, recipes `composite`, `vine_rows`, `curtain_wall`, `arcaded_walkway` | Take the ring of the vineyard and the wall lines from the map; measure the wall and eave heights above the ground from the lidar surface and check the arch rhythm in a photo. |
| A fountain | [Fountains](../harness/fountains.py) · `fountains_file` | Supply mapped geometry, dated references and a review view. Inspect the `fountains` layer in the version 1 scene. |

These are advanced inputs. Follow the linked loaders for their structures. Keep one architectural treatment per target. Check the version 1 output, then confirm that the selected viewer and transport format support the detail you added. Tile verification covers the collections listed in [the format guide](SCENES.md).

A building override can carry `"wikipedia": {"title": "Rathaus (Schaffhausen)", "url": "https://de.wikipedia.org/wiki/Rathaus_(Schaffhausen)"}`: the name in the building's details is then underlined and opens that page in a new window (the building keeps its own name) (the URL must be an https `*.wikipedia.org` address).

A `gate_tower` entry builds a rubble tower: a rectangular shaft in rows of stones of random size and shade (fixed by `seed`), corner quoins, slit and arched windows with lintels, a door, an optional gate passage through two faces (a real opening, with its side walls and vault), a clock panel with a bracket frieze, a timber gallery under the eaves, an overhanging hipped roof of one or two stages (the apex can be off the middle), and a lantern with a copper cap and a spire or a weathervane. Its frame is the footprint's centroid, with `u` along the long side or along `bearing_deg`; faces are `u+`, `u-`, `v+`, `v-` by the way they look. See the parameters in the module's docstring and `tests/test_landmark_tower.py`.

A `town_house` entry builds a box on the footprint's centroid (`centre_m`, `width_u_m`, `width_v_m`, `eave_m`, `bearing_deg`; faces are `u+`, `u-`, `v+`, `v-`) with a plinth, corner pilasters or quoins, bands, a projecting cornice, window rows (`axes_m` along the face, frames, glass, bars, hoods, ledges, shutters, round arches), a door, a gable or hip roof in two alternating shades of tile courses, and optionally a shaped `gable` (a `baroque` volute outline or a free `profile`, with trim, windows, a clock face with an inner dial and a finial) and a `belfry` with an onion or spire cap on the ridge. With `"footprint": true` the walls follow every edge of the mapped footprint (named `e0`, `e1`, … in the order of the footprint ring) and the roof is a hipped roof from a distance field (`pitch_deg`, `max_rise_m`), so an irregular building keeps its outline; the window, band, cornice, door, arcade and oriel features then name edges instead of `u+`/`v-`. Further features: `arcade` (round arches on piers along a face), `oriel` (a polygonal projecting bay with several window rows and a pyramid cap), `rustication` (courses of dressed stone blocks at the foot of a wall), window `lights` (mullioned groups), `shutters`, `hood`, `ledge`, `dormers` on the eave slopes of a box house, and a `stepped` gable outline. See the module's docstring and `tests/test_landmark_house.py`. To choose the edges, cut the lidar points round the building and list its edges with their outward bearing and how open the ground beyond them is (the study scripts `lidar_cut.py` and `edges.py` of the Schaffhausen study do this; the front of a house is usually its most open side).

A tier of `tiered_tower` can carry `courses` (`colors`, `seed`, `min_m`, `max_m`): rows of rubble stones of random shade over a round or polygonal shaft.

Every recipe frame carries `ground(x, z)` when the area has terrain: the terrain height at local metres (x east, z south of the model's origin) relative to the height at the origin, from the scene's own terrain grid. `composite` draws several recipes (`{"parts": [{"recipe", "params"}]}`) into one model, which is how a fortress, its vineyard and its town wall are one entry. `vine_rows` lays rows of vines (`ring` anchors, `row_spacing_m`, `height_m`, `step_m`) straight down the slope or along a `bearing_deg`; `curtain_wall` runs a crenellated wall (`line` anchors, `height_m` above the inner, outer or middle ground, `merlon`) over the slope; `arcaded_walkway` draws a covered walkway between two anchors, a wall of round arches on piers with a timber gallery and a tiled roof that follows the slope (`eave_m` stations along the line). `river_vessel` floats a passenger boat at a mapped water level (`level_m`, `heading_deg`, `length_m`, `beam_m`, a gunwale stripe, and `saloon`, `upper` canopy, `wheelhouse`, `mast`); an entry with `"place": {"lon", "lat", "link"?}` (`link`: an https page that the name in the details block opens) instead of a mapped target hangs its model on a point of its own (a vessel on the river) and needs no building. `ignored_ways` (a list of OSM way ids in the profile) leaves mapped ways out of the geography, for example a cycle path mapped as its own bridge on top of the carriageway that already has it. A bridge deck that dips at its ends can be levelled with a `context_bridges` entry (`bridge_centerlines`, `straight_deck_rise_m` per two-node way, `deck_rise_m` per node): the deck stands the given rises above the terrain along the way. A tier of `tiered_tower` can also take `timber` (half-timbering) and `openings` on a round plan with a `count`.

A `gothic_church` entry builds a basilica from numbers: a nave with a gable roof, two aisles under lean-to roofs, a choir with a straight bay and a half-polygon apse (buttresses, tall windows, a hipped roof), a porch with a timber canopy, and a square tower with courses, a belfry, clocks, a corbelled and crenellated parapet, corner turrets, a pyramid roof, a lantern and a spire. The frame is the footprint's centroid: `u` along its long axis towards the east end, `v` to the left (north for a church that points east). The tower may stand outside the mapped footprint, as it often does. To measure, rasterise the classified points of the swissSURFACE3D tile over the footprint to heights above the ground (0.5 m cells) and read cross sections: ridge and eave lines, the aisle roof tops, the tower's width by height. See the parameters in the module's docstring and `tests/test_landmark_church.py`.

A `sectioned_hall` entry splits one long footprint into sections along its axis. Each section has its own walls, roof (`gable`, `hip` or `flat` with an overhang), cornice, plinth and corner blocks, and the street wall and the rail wall carry arch rows, window rows and bands. A band can carry block lettering, and a clock cube can stand on the wall with its dial facing the street or back along it. The recipe takes the street's compass bearing, so the right wall gets the arcade. See the parameters in the module's docstring.

More detail, all optional per section or per hall: `hood` on a window row puts a pediment over each window; `keystone` on an arcade; `cornice.dentils` adds a row of brackets under the cornice; a flat-roofed section takes a `balustrade` (rails and balusters, `edges: "long"` for the long sides only); `start_wall` and `end_wall` give the short walls their own windows, bands and lettering; `porticos` stands a bay out of a long wall with a door arch, pilasters and a pediment that can carry a clock; and a section with `extension: true` continues past the end of the mapped footprint (for a wing the map does not show; it takes the footprint's width and must start at or beyond its end). Record in `evidence` what the extension and every estimated dimension rest on.

### Time and transport

The optional `clock` object takes an ISO `date` and an IANA `timeZone`. The centre of the district provides the default solar coordinates. The `traffic` option builds a directed lane network and turn movements from mapped roads. It does not predict actual congestion.

For scheduled service, add this object to the area. Use a GTFS ZIP with the text files at its root. Set a service day included in the feed and provide its source and terms.

```json
{
  "transit": {
    "file": "timetable.zip",
    "date": "2026-06-22",
    "url": "https://example.org/transit",
    "terms": "Replace with the publisher's terms"
  }
}
```

Use feeds with routes, trips, stops, explicit arrival and departure times, and calendar or calendar exceptions. Shapes are optional. Without a usable shape, the exported call stays unmatched. The schedule covers the supplied feed for the service date. Use a local subset when the feed is large. Extended route types 700 to 716 count as buses.

Some national feeds publish no `shapes.txt`, so no bus appears. Set `"derive_shapes": true` in the `transit` object to [route each stop sequence](../harness/stop_shapes.py) over the public-service roads of `osm_file`. Each stop is snapped to a mapped edge within 40 m, and the shortest turn-aware route connects consecutive calls. The transit file records the routed shapes as `Derived` under `derivedShapes`, with a count of `straightLegs` that no mapped route explains. Keep each trip in your subset to calls inside the extract. A leg that leaves the extract is drawn straight. These shapes approximate the routing. They are not the operator's line.

### Interface language

Set `"ui_language": "de"` in the area profile to give the whole interface that language. The scene carries it as `ui.language`, and the game build fixes it (`__UI_LANGUAGE__`), so the page is in that language from its first paint. `?lang=en` or `?lang=de` overrides it for a check. Without the key the interface is English. `"ui_place_search": false` leaves the place and address search out of the game view (scene `ui.place_search`); the departure board and the season greeting then rise into the top-left corner it occupied.

Every text the player reads goes through `t('English text {name}', {name})` ([i18n.js](../game/src/i18n.js)). The English source text is the key, and the catalog of the language ([German](../game/src/i18n/de.js), one file per area) holds the translation. A text with no entry stays English and is noted in `globalThis.__i18nMissing`, or logged with `?i18n=warn`. `game/index.html` is translated when the page is built, and the build log lists any text without an entry. A catalog entry can be a function of the placeholders for plurals. Numbers and dates use `formatNumber()` and `locale()`, so they follow the language. To add a language, add a catalog next to `de.js`, register it in `i18n.js` and set the key. The texts of your own profile (vehicle names, notes on the evidence) belong in the interface language too, because the player reads them in the details.

### Christmas mode

Every city in the game view has a Christmas switch: the tree icon under the names icon, key `C`, or `?christmas=1` (`?christmas=0` switches it off; a choice is kept for the browser tab). It brings snow on roofs and ground (up-facing surfaces of every lit material turn white, swept streets keep little), falling snow, floes on the river, ice on the still water and the fountain basins, a colder winter light, strings of lights across the streets from house wall to house wall with a star hanging from some, lit trees, a small market of wooden stalls, snowmen and an ice rink. The decorations are fictional. They are built from the loaded tiles ([spans.js](../game/src/christmas/spans.js) finds the streets that have a wall on both sides), so they need no data, and a district without a `christmas` key still gets them.

Add the key to choose the squares and the music ([christmas.py](../harness/christmas.py) validates it):

```json
"christmas": {
  "stations": [{"name": "1000 Weihnachten", "url": "https://stream.laut.fm/1000weihnachten", "homepage": "https://laut.fm/1000weihnachten"}],
  "places": [{"kind": "tree", "lon": 8.6334, "lat": 47.6969, "height_m": 8},
             {"kind": "market", "lon": 8.6334, "lat": 47.6955, "radius_m": 12, "count": 9},
             {"kind": "rink", "lon": 8.6359, "lat": 47.6974, "radius_m": 9, "depth_m": 5.5}]}
```

`places` are longitude and latitude inside the district. The game moves each one to the nearest spot clear of buildings, carriageways and trees, and leaves it out when there is none; a rink also needs level ground. Pick squares from the map, not from a name: a mapped "pedestrian area" can be a road junction.

The music is a live internet radio. The Christmas radio is one channel of the interface's radio, which works in every mode: a button switches the sound on and off, another steps through the channels (the Christmas radio, then the city's local stations from the `radio` key: `{"radio": {"stations": [{"name": "Radio Munot", "url": "https://…", "alternates": ["https://…"]}]}}`, [radio.py](../harness/radio.py)). Pick stations that are really local to the canton or the town and whose stream answers with an audio type; the page plays them straight from the broadcaster. `stations` lists broadcasters' own streams in order of preference, and the page plays the stream straight from the broadcaster in an `<audio>` element: **the game serves no music file and the profile names none.** Use https streams of stations that stream Christmas music all day, check that each answers with `audio/mpeg` (`curl -sIL URL`), and keep a few in the list: when one fails to connect in 12 s or stalls for 15 s the next is tried, and when all fail the decorations stay and the HUD says the radio is not reachable. A browser lets sound start only after a click, so switching the mode on starts the radio, and a mode restored on load waits for the first click or key press. The HUD names the station playing (the credit for the music) and has a mute button. Respect the broadcasters' terms; the game links no ads and keeps no copy.

The address can pick the winter theme and the radio at the start of a scene. `?theme=winter` switches Christmas mode on (same as `?christmas=1`; `?theme=default` switches it off), and `?radio=NAME` selects a channel: the station's name without "Radio" (`?radio=schaffhuuse` for "Radio Schaffhuuse"), one of its profile `aliases`, `local-N`, `winter` for the Christmas radio, or `off` to keep the page silent. A browser lets sound start only after a click or key press, so the chosen channel starts at the first one; the radio button shows it at once. `?theme=winter&radio=schaffhuuse` is the winter scene with Radio Schaffhuuse playing; without `radio`, the winter theme plays the Christmas radio as before. An unknown name changes nothing.

Winter life ([christmas/folk.js](../game/src/christmas/folk.js), `christmas.places` of the profile): besides trees, markets and rinks, a place can be `{"kind": "folk", "activity": "shovel" | "snowman" | "carol"}` (someone shovelling a lane clear between banks of snow; a family building a snowman, one child rolling the next ball; five carol singers with lanterns), `{"kind": "tower_lights", "width_m": 11.4, "depth_m": 10.9, "height_m": 31.4, "roof_m": 41}` (a tower wrapped in strings of lights up its walls and corners, with a star on its roof) and a `rink`, on which children skate in circles (the larger the ice, the more of them). The game moves a place to the nearest free spot; `"exact": true` keeps it where it is, for the middle of a roundabout, a stadium or a square that is free but has a mapped tree in it. Put the people on open ground that is easy to spot (a square, a park, a sports field), not in a narrow street. Snow cover (`snow-cover.js`) leaves the pits and signs of construction sites alone and covers machines only lightly, so they stay readable in winter.

Words in lit windows: `"window_art": [{"text": "SH", "lon": 8.6312189, "lat": 47.6990049, "name": "Bleicheplatz"}]` ([window_art.py](../harness/window_art.py)) writes a word, one letter of three windows by five storeys at a time, in the lit windows of the wall nearest to that point of the building there. The wall's own windows are covered by panels in their places: the letters glow after dark, the other windows stay dark, and by day all look like ordinary windows. The wall needs `4 * letters - 1` bays and five storeys.

Clickable buildings: the game marks the buildings that do something when they are clicked with a small round badge above the roof that breathes slowly (a train for the station, whose departure board opens, a "P" for each car park); a click on the badge does what a click on the building does. The car parks come from `"parking": {"endpoint": "https://skidata.parkhaus-sh.ch/live", "link": "https://parkhaus-sh.ch/", "houses": [{"key": "herrenacker", "title": "Parkhaus Herrenacker", "lon": 8.6340435, "lat": 47.6943928, "address": "Rheinstrasse 20, 8200 Schaffhausen"}, …]}` ([parking.py](../harness/parking.py)). The building at each house's coordinates is the car park. The endpoint (a JSON object with, for each house `key`, `kurzparker.kapazitaet`, `belegt`, `frei`, `belegtProzent`, `freiProzent`; it must allow cross-origin reads) is asked only when a car park is clicked, never on load, and again at every click, so the free places are those of that moment. The card shows the house title (a link to `link`), "245 von 294 Plätzen frei", a bar of the occupancy, the percentage and the address; when the answer cannot be read it says so. ([live-hints.js](../game/src/live/live-hints.js).)

Construction sites: `"construction": {"sources": [{"kind": "tiefbau", "url": "https://baustellen.shpower.ch/rest/data/geojson/Ausfuehrung_Tiefbau"}, {"kind": "hochbau", "url": "https://baustellen.shpower.ch/rest/data/geojson/Ausfuehrung_Hochbau"}], "link": "https://baustellen.shpower.ch/"}` ([construction.py](../harness/construction.py)) decorates the map with the municipal construction sites. Each feed is a GeoJSON FeatureCollection of polygons with `properties.label` and `properties.meta` (`Baubeginn Ca.`, `Bauende Ca.`, `Web`). The game reads both feeds once when it loads, straight from the browser (each feed has to allow cross-origin reads; baustellen.shpower.ch does), cuts the polygons to the plot and never draws them as they are. A `tiefbau` site (civil engineering) gets an excavation under the surface, with pipes in it and an excavator working in the trench, a bulldozer, dump trucks and rollers on the strip around it, spoil heaps, red-and-white barrier boards and cones. A `hochbau` site (building construction) gets a tower crane, mixer truck, telehandler, containers, pallets, a skip, a fence and scaffolding with green netting on the longest walls of the buildings inside it. Both get road signs (warning, 30 km/h, "Baustelle"), flashing amber lamps in alternation and people in helmets and high-visibility vests, who are there only from Monday to Friday between 8:00 and 17:00 (the city clock's weekday and hour, so `?date=2026-12-21&time=10:00` shows them and `?date=2026-12-20` does not). A click on a site opens a card in the interface's own type: its `label` as the title, linked to `Web` (or to `link` when it has none), and under it `Baubeginn Ca.` – `Bauende Ca.` ("ab 2024" when the end is unknown). The pit is cut with the stencil buffer ([pit.js](../game/src/sites/pit.js)); the renderer is created with a stencil. The pit leaves out the roads that carry traffic, so cars never drive over a hole, and stands out of the way of buildings and anything else in front of it.

Events of the day: `"events": {"url": "https://bff.brifli.ch/api/agenda/", "query": {"lang": "de", "region": "schaffhausen"}, "timezone": "Europe/Zurich", "source": {"name": "brifli.ch", "url": "https://brifli.ch"}}` ([events.py](../harness/events.py)) puts the agenda of the day on the map. The agenda is a JSON object `{"events": [...]}` whose events have `title`, `start_time` and `end_time` (UTC), `lat` and `lng`, `address`, `organizer` and `details_url`. Browsers cannot read most agendas directly (no cross-origin permission), so the server that serves the game fetches it and hands it out at `/live/events.json` (`./city play` does; any host needs the same endpoint, for instance a reverse proxy of the agenda URL that adds `from_date` and `to_date`). The server asks for today only, `from_date` and `to_date` both set to today's date in the profile's time zone, keeps the answer ten minutes and offers it with that date; the profile alone decides what is requested. The game ([events/](../game/src/events/)) leaves out events without coordinates or outside the bounding box, converts the times to the city's local day and shows only the events that are on at the time the timeline shows: a column of light from the ground to the roof of the building at the coordinates (the building around the point, else the nearest outline within about 15 m; open ground gets a low column) and a pulsing pin above it, with a count when several events share the place. A click on the pin opens a card in the interface's own type: the title (a link to `details_url` when the event has a web address, which opens in a new tab), the time, the organizer, the address and the source's credit. `body.no-hud` and the Survey view leave the marks out.

With the winter theme on at load (or when it is switched on) the game shows the city's season greeting as a card in the top-left corner, the width of the station board: night-blue ice, a candy-cane edge, snow falling over it and a drift of snow under an italic closing line. It comes from `christmas.greeting` of the profile (`{"lang": "de", "title": "…", "text": ["…"], "footer": {"text": "… jetzt auf {link}.", "link": {"label": "brifli.ch", "url": "https://brifli.ch"}}}`, [christmas.py](../harness/christmas.py)); a city without it has no card. The close button hides it for good until the page is loaded again: the closing is kept in memory, not in the browser's storage. Switching the theme off hides the card, switching it on again brings it back unless it was closed.

### Wildlife

A city with a fenced area of animals can add `wildlife` ([wildlife.py](../harness/wildlife.py) validates it): `{"herds": [{"id": "hirschgraben", "species": "fallow_deer", "count": 11, "stags": 3, "enclosure": [[lon, lat], ...]}]}`. The enclosure is the ring of the area, for example a mapped `tourism=zoo` polygon. The game ([wildlife](../game/src/wildlife/)) puts the animals at random places inside it, clear of the buildings of the loaded tiles, and lets them graze, walk and bound across the ground; one animal that bounds often sets the others off. A herd is drawn and moved only while the camera is within about 400 m. The animals are decoration, not a count.

A mapped vineyard (`landuse=vineyard`) is painted as meadow on the ground; rows of vines come from a `vine_rows` entry.

### Trains at one station

For a station with mapped tracks, add `"station_rail": true` and a `rail_service` object. The [rail service](../harness/rail_service.py) routes each call of a dated GTFS subset to the platform track it uses, and the game draws the trains arriving, standing and leaving.

```json
{
  "rail_service": {
    "file": "rail.zip", "date": "2026-12-16", "station": "Parentch:1:sloid:3424", "name": "Schaffhausen",
    "network_file": "network.osm",
    "url": "https://example.org/gtfs", "terms": "Replace with the publisher's terms",
    "consists": [{"match": {"line": "S1"}, "name": "Regional unit", "length_m": 55, "cars": 3, "body": "#f4f4f4", "accent": "#c60018", "roof": "#9aa0a3", "evidence": "Source of the vehicle"}],
    "title": "Bahnhof Schaffhausen", "buildings": ["building-osm-way-23792130"],
    "live": {"url": "live/rail-delays.json"}
  }
}
```

- `station` is the parent `stop_id` of the platforms. The GTFS `platform_code` of a call names its track (`4`, `4AB` and `4CD` are track 4). OpenStreetMap supplies one `public_transport=stop_position` with `local_ref` for each track, on the `railway=rail` ways. A call with no published platform appears on the boards and is listed under `coverage.unplaced`. It is not drawn, unless `platform_rules` (`[{"match": {"line": "RE3"}, "platform": "6", "evidence": "Source of the assignment"}]`, matched like `consists`) sets one. Such a call is drawn on that track, shown with a `*` on the boards and marked as estimated when clicked. Set a rule only with evidence. The Swiss timetable and its HRDF publish no platform for some foreign operators.
- A train enters and leaves through the edge of the district on the side of its previous and next station. `network_file` (OSM XML of the surrounding main lines, any tags) decides which edge when a station has several. A path never turns sharper than a switch allows. A train that ends here and the train that starts from the same track are linked: the same GTFS block, otherwise the next start on that track within an hour. These times are timetable estimates. Braking and acceleration are estimates, not observed running.
- A railway way mapped `bridge=yes` (with `station_rail`) is drawn as a bridge ([rail-bridge.js](../game/src/rail-bridge.js)): the ways that touch form one deck, a flat concrete slab (the convex hull of the ways, 5.8 m wide each) with a dark girder fascia, parapets along the sides that run with the tracks and an abutment wall wherever the ground beside it lies below the slab. The deck stands at the level of the track beyond the ways' ends, so a cutting under it (a road underpass) does not pull the rails down, and the trains ride the deck. Check the crossing from the road below and from the side.
- A track that passes under a mapped road bridge ([rail-underpass.js](../game/src/rail-underpass.js)) keeps the level it has beside the bridge. The lidar ground under a deck is the deck itself, so a track draped over it would climb onto the road: the track and the trains on it stay inside the ground model there, hidden under the bridge, and come out at the other side. This applies only where the ground inside the bridge footprint stands more than 1.5 m above the track.
- `consists` take the first matching rule (`line`, `category`, `operator`). Record the evidence for each. Unmatched calls use a generic body. A rule sets the length (`length_m`, `cars`) and the livery, so give each line the vehicle that runs on it. The cars are drawn by [train-body.js](../game/src/train-body.js): `style` (`dosto` double-deck, `emu`, `gtw` articulated with a short middle module, `dmu`), `body`, `accent` (a stripe under the windows), `lower` (a band along the skirt), `door`, `roof` and `nose` (the colour of the cab front), `width_m`, `height_m` and `gap_m`. Every train has a cab at the front with a sloping windscreen, a destination sign and white head lights, and red tail lights on the last car, so the direction of travel is clear; cars are joined by bellows.
- `title` is the station's full name (for example `Bahnhof Schaffhausen`) and `buildings` lists the OSM building IDs of the station building. Selecting one opens the station board, a panel in SBB's blue and white with tabs for departures and arrivals, the Gleis of each train and the reported delay or cancellation. Give the same building a `name` in `building_overrides` so its label carries the full name. A click on a train shows the line, number, Gleis, destination and operator.
- `live` makes `./city play` serve `/live/rail-delays.json`. The game polls it about once a minute while the page is visible, and the feed's known changes (a delay now, a cancellation hours ahead) apply at any time of the service day. The board footer states the feed's time. [rail_live.py](../harness/rail_live.py) fetches the [GTFS Realtime](https://opentransportdata.swiss/en/cookbook/gtfs-rt/) feed of the Swiss open transport data platform at most every 35 seconds. The platform allows two requests a minute per key. It reads the key from `OPENTRANSPORTDATA_API_KEY` or `~/.config/tyaicoon/opentransportdata.key` and never sends it to the browser. Without a key the boards show the timetable and say so. Check that the feed's version matches the GTFS you built from. A feed keeps a delay only for the trips it lists. A trip it omits has no report.

The station is a replay of one service date, like the bus timetable: the game loads it only while its clock shows `rail_service.date`. For a board that follows the present, rebuild each day from the newest static GTFS. The live feed follows the newest static version, and trip IDs may differ between versions, so build from the version whose number the feed reports.

A train that ends and one that starts on the same track are linked as one train (the same GTFS block, else the next start on that track within an hour). Calls on other sectors of a long track (`1A-C` beside `1D`) do not block the link, and an end and a start that stay unlinked are given consecutive standing times, so two trains never stand in the same place.

Run `.venv/bin/python -m unittest tests.test_rail_service tests.test_rail_live` and `npm --prefix game test` to check the routing, linking, decoding and boards on fictional inputs.

## Check open water

The `water` stage follows terrain corrections. It uses mapped surfaces and channels. Add [water checks and a seasonal service](WATER.md) for a waterfront. Use `./city water harbor-tiles --expect-surface harbour` to check the packaged geometry. Ornamental fountains have their own builder.

## Check a building height

How tall is the school in the second example? After [setup](../README.md#build-your-first-district), run these commands from the repository root.

```sh
./city build orchard
.venv/bin/python - <<'PY'
import json
from pathlib import Path

scene = json.loads(Path("generated/orchard/scene.json").read_text())
for building in scene["buildings"]["features"]:
    p = building["properties"]
    print(p["name"] or building["id"], f'{p["height_m"]:.1f} m', p["height_method"])
PY
```

Three storeys at 3.2 metres each give **9.6 metres**. [Orchard Grove](../examples/orchard/area.json) is synthetic. With real map data, that calculation is marked as an estimate.

## Optional Python helpers

The commands above use only the packages in `requirements.txt`. The lower-level `municipal_water` and `margin_streets` helpers read prepared PBF extracts and additionally need `osmium`. Install it with `.venv/bin/python -m pip install osmium` if you call these helpers directly.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Stage registry needs a newer Python | Create the virtual environment with Python 3.12 or newer. |
| Missing node or relation | Export the area again with complete references. |
| Empty map | Check coordinate order, the extract extent and the presence of building or highway tags. |
| Unknown recipe or missing target | Build once without the catalogue and check the IDs in the scene. |
| Checksum mismatch | Rebuild from the original inputs into a clean output directory. |
