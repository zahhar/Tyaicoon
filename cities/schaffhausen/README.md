# Schaffhausen (Altstadt, Bahnhof, Munot, both Rhine banks)

The city profile of the game on https://schaffhausen.live. Everything the engine needs to rebuild it is here except the large downloads.

| File | What it is |
| --- | --- |
| `area.json` | The profile: bounding box, building overrides, links, Christmas places, radio, parking, events, construction feeds, window art |
| `architecture.json` | The authored landmarks (Munot, Münster, towers, ships …) with their evidence |
| `district.osm`, `map.ql` | The OpenStreetMap extract (snapshot 2026-12-16) and the query that made it |
| `rail/network.osm`, `rail-2026-12-19.zip`, `vbsh-2026-12-19.zip` | The station's tracks and the rail and bus timetable cut to the district (GTFS, opentransportdata.swiss) |
| `traffic.json`, `fleet.json` | Road traffic parameters and the vehicle catalogue |
| `sources.json`, `BRIEF.md`, `PROGRESS.md`, `review.json` | Source register, brief and work log |
| `reference/`, `tools/` | The scripts that made the landmark data and the timetable subsets (they use their own folder as the study folder) |

## Rebuild the scene

The terrain comes from four swissSURFACE3D tiles of swisstopo (open data, 765 MB). Download them once into `raw/lidar/`; the names and checksums are in `raw/lidar/SHA256SUMS`:

```sh
cd cities/schaffhausen/raw/lidar
for tile in 2689-1282 2689-1283 2690-1282 2690-1283; do
  curl -fLO "https://data.geo.admin.ch/ch.swisstopo.swisssurface3d/swisssurface3d_2024_${tile}/swisssurface3d_2024_${tile}_2056_5728.copc.laz"
done
shasum -a 256 -c SHA256SUMS      # sha256sum -c on Linux
cd ../../../..
```

Then, from the repository root (with the Python environment of the main README):

```sh
./city lidar cities/schaffhausen/area.json --out cities/schaffhausen/measured
./city build cities/schaffhausen/measured/area.json --tiles
./city verify schaffhausen-altstadt-tiles
```

The scene lands in `generated/schaffhausen-altstadt-tiles/`. `deploy/schaffhausen/build-package.sh` packs it with the game for the server ([docs/DEPLOY-SCHAFFHAUSEN.md](../../docs/DEPLOY-SCHAFFHAUSEN.md)); `./city play cities/schaffhausen/measured/area.json` runs it locally.

The timetable subsets are checked in, so the national GTFS (252 MB) and HRDF files are not needed unless you move the service day: `tools/gtfs_subset.py` and `tools/rail_subset.py` cut a new subset from the national timetable.

## What is not here

The raw downloads (`raw/`), the generated scene (`measured/`, `generated/`), screenshots and the earlier survey and photo work. Photographs used as references are not redistributed.

## Licences and credits

OpenStreetMap contributors (ODbL), swisstopo (OGD, attribution required), opentransportdata.swiss (terms of use), Wikipedia and Wikimedia Commons references as listed in `sources.json` and `architecture.json`. The game shows the source register under **Who made it?**.
