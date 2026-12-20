# Research Altstadt, Schaffhausen, Switzerland

Start with one walkable area. Record its local name, aliases, a bounding box in west, south, east, north order and a target date. List the landmarks, ordinary blocks and crossings that should be recognisable.

## Search plan

Search in German and English. Translate the keywords and also try district names, street names and local abbreviations. Open the issuing organisation's dataset and terms pages. Search results alone are leads.

| Topic | First stop | Starting query |
| --- | --- | --- |
| map | Municipal GIS and OpenStreetMap | Altstadt, Schaffhausen, Switzerland open data building footprints streets district boundary |
| terrain | National mapping agency | Altstadt, Schaffhausen, Switzerland bare earth DTM lidar elevation vertical datum |
| water | Water authority, local catchment register, navigation office and ferry operator | Altstadt, Schaffhausen, Switzerland river shoreline stream culvert lake pond reservoir canal flow direction pier seasonal ferry GTFS |
| buildings | Planning office and heritage register | Altstadt, Schaffhausen, Switzerland building heights floors roof plan architecture |
| mobility | Road authority and transit operator | Altstadt, Schaffhausen, Switzerland cycleways bridges traffic counts GTFS timetable |
| landscape | Parks department and public works | Altstadt, Schaffhausen, Switzerland tree inventory land cover parks fountains |
| lighting | Lighting operator and city engineering office | Altstadt, Schaffhausen, Switzerland street lights bridge supports facade lighting |
| places | Education registers and operator directories | Altstadt, Schaffhausen, Switzerland schools universities fuel stations shops public art |
| imagery | National orthophoto service and local archives | Altstadt, Schaffhausen, Switzerland orthophoto aerial imagery year reuse terms |
| lidar | National or municipal survey office | Altstadt, Schaffhausen, Switzerland LAS LAZ classified point cloud flight date vertical datum |
| heritage | Heritage office, architects and local societies | Altstadt, Schaffhausen, Switzerland protected sites architecture guide churches civic landmarks |
| structures | Road authority and bridge operator | Altstadt, Schaffhausen, Switzerland bridge decks tunnels grade separation lighting |
| public_art | City art commission and utilities | Altstadt, Schaffhausen, Switzerland public art monuments ornamental fountains opening season |
| transit_fleet | Transit operator and procurement archives | Altstadt, Schaffhausen, Switzerland vehicle roster fleet deliveries bus tram livery roof dimensions |
| road_fleet | Vehicle register, fleets and traffic surveys | Altstadt, Schaffhausen, Switzerland common cars vans taxi liveries fleet registrations hourly traffic |
| stories | Libraries, archives, museums and street naming commission | Altstadt, Schaffhausen, Switzerland street history neighbourhood stories archive images origins of stop names |

## Handoff

Read PROGRESS.md before resuming. Use ./city track STUDY to check the latest state. Log the work, evidence and next step after each meaningful pass. Keep unresolved tasks in the backlog. See docs/TRACKING.md.

1. Edit sources.json. Duplicate a row for each additional source. Record what you checked, even if a layer is unavailable. Use the field definitions in docs/RESEARCH.md.
2. Keep raw downloads outside Git. Separate permitted build inputs from visual references. Treat unclear terms as unresolved. Keep the original URL, dates, CRS, units, gaps and changes.
3. Prepare the first area profile following docs/BUILD.md. Run the research review with --area and inspect the missing tags and unresolved sources.
4. Run ./city survey. Rank significant buildings, check ordinary roofs and review fountains, schools, fuel stations, artwork and lighting. Use ./city lidar for a classified point cloud when available.
5. Check waterways separately using docs/WATER.md. Confirm open surfaces, flow, shorelines, buried reaches and seasonal services. Test expected water with ./city water and log gaps.
6. Link fleet and timetable evidence separately. Attach sourced place stories. Use docs/FIELDWORK.md and docs/MUNICIPAL.md for the full sequence and fallbacks.
7. Build and verify the district. Open ./city play, compare two camera angles and record conflicts, estimates, unsupported layers and the next checks.

## Decisions (2026-12-16)

- **Request:** "I want to build Schaffhausen (cantonal center in Switzerland), using swisstopo and other open data available."
- **First area:** Altstadt with Bahnhof, Munot and both Rhine banks (Feuerthalen side). bbox `8.6300, 47.6912, 8.6430, 47.7002` (W, S, E, N), about 970 × 1000 m. Profile `area.json`, LiDAR-measured profile `measured/area.json`.
- **Target date:** Wednesday 2026-12-16, Europe/Zurich. Winter: no URh boats (season 3 Apr – 18 Oct 2026). Trolleybuses ended 14 Dec 2025.
- **Recognition checks:** (1) Munot round fortress above the vineyard slope, linked to the Altstadt by its wall; (2) Fronwagplatz and Vordergasse with steep gabled roofs and coloured façades; (3) the Rhine with the Schifflände, Rheinbadi and Feuerthalen bridge.
- **Views:** `views/pass1`, `views/pass2` (camera URLs in `tools/views.mjs`).
- **Open questions:** VBSH livery; Munot and St. Johann tower models; fountain winter operation; swissBUILDINGS3D roof geometry as a later input; second area (Emmersberg or Breite?).
