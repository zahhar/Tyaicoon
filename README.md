# Tyaicoon · Text to City

**Name a city. Watch your coding agent bring it to life.**

Start with a place you know. Your agent searches local archives and maps, asks when it needs your input, and builds a 3D neighbourhood you can explore in a browser.

**[▶ Explore Vilnius](https://thevilnius.com/)** · **[Vilnius repository](https://github.com/shalenchanka/TheVilnius)** · **[Build your first district](#build-your-first-district)**

<a href="https://thevilnius.com/?cam=25.28747,54.67895,185,206,59&amp;time=22:20&amp;season=summer">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/tyaicoon-social.jpg">
    <img width="100%" src="docs/vilnius-flight.webp" alt="Fly over Vilnius and descend towards Town Hall Square as the streetlights come on">
  </picture>
</a>

**Vilnius Tycoon** grew from one district to a playable city in **under two weeks**, built by one person working with coding agents. You get the same [Python construction harness](harness) and [3D game engine](game). Vilnius keeps its own data, detailed models and stories in a separate project.

| Districts | Buildings | Landmarks | Roads | Paths | Transit routes |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 21 | 113,125 | 241 | 3,855 km | 3,213 km | 115 |

[How we counted](#vilnius-in-numbers) · [Image credits](#image-credits)

**Airports.** [Replay a landing](https://thevilnius.com/?cam=25.29131,54.64214,165,272,58&date=2026-12-21&time=22:30&intro=0) or [build a flight day](docs/FLIGHT-DAY.md). Aircraft follow a connected runway, taxiway and stand network. A city can supply a dated passenger board for the current clock, including estimates, confirmed times and cancellations. Manual replay keeps its bundled schedule. Aircraft trajectories are simulated.

## Is it recognisable?

<table>
  <tr>
    <th width="50%">Town Hall Square · Vilnius</th>
    <th width="50%">The same view in <a href="https://thevilnius.com/?cam=25.28747,54.67895,185,206,59&amp;time=14:30&amp;hud=0&amp;date=2026-06-14&amp;season=summer">Vilnius Tycoon</a></th>
  </tr>
  <tr>
    <td width="50%"><img width="100%" src="docs/vilnius-town-hall.jpg" alt="Aerial photograph looking along the triangular square towards Vilnius Town Hall, with a fountain in the foreground"></td>
    <td width="50%"><a href="https://thevilnius.com/?cam=25.28747,54.67895,185,206,59&amp;time=14:30&amp;hud=0&amp;date=2026-06-14&amp;season=summer"><img width="100%" src="docs/vilnius-town-hall-simulation.jpg" alt="In-game view from above the fountain towards the Town Hall portico, with red roofs on both sides"></a></td>
  </tr>
</table>

[Photo by Augustas Didžgalvis (BigHead)](https://commons.wikimedia.org/wiki/File:Rotuses_aikste_by_Augustas_Didzgalvis.jpg) · [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/) · [Screenshot and map credits](#image-credits)

## What you get

- **Fly from skyline to street.** Follow the roofs down to a square, then inspect an entrance or a courtyard with the [game camera](game/src/camera-rig.js).
- **Watch the city move.** [Simulate road traffic](game/src/traffic-sim.js) and run buses and trolleybuses on a published timetable for a chosen date.
- **Stay until dusk.** Move the clock to see shadows shift, windows glow and streetlights come on.
- **Explore local stories.** Select a building or a stop to see the facts and sources available for it.
- **See where the evidence runs out.** In our [Porto trial](docs/RESEARCH.md#what-the-porto-trial-revealed), 129 of 214 building records had neither a usable height nor a storey count. The agent can look for LiDAR there and flag any remaining estimates.

The finished city runs as a static site. It needs no GIS service or AI key at runtime.

## Start with a place name

Open [Tyaicoon](https://github.com/shalenchanka/Tyaicoon) in Codex, Claude Code or another coding agent with web, file and terminal access. Try this in your own language.

> Build me a district in Porto, Portugal. Start at Praça da Ribeira. I want to recognise the square, the roofs and the walk down to the river. Find the data, show me a first preview and tell me what you couldn't verify.

A city name alone is enough to start. The agent can suggest a first neighbourhood. If it needs a decision, you might hear *“Do you mean Portland in Maine or Oregon?”* You can leave the coordinate systems, file formats and download links to the agent.

In Codex, invoke `$text-to-city`. In Claude Code, use `/text-to-city`. In any agent you can ask it to read [AGENTS.md](AGENTS.md) and the [Text to City skill](.agents/skills/text-to-city/SKILL.md) directly. The [work log](docs/TRACKING.md) shows the next agent what you checked and where to resume.

## If you are a coding agent

1. Read [AGENTS.md](AGENTS.md) and the [skill](.agents/skills/text-to-city/SKILL.md). Follow the [setup](#build-your-first-district) and use `./city play harbor` to check the toolchain.
2. Keep the study outside this repository. [Start a new study](docs/RESEARCH.md#1-decide-what-to-build-first) with `./city research start Porto --country Portugal --out ../porto-study`, substituting your own place and folder. Resume with `./city track ../porto-study`. Update the log after each stage with counts, evidence, open questions and next steps.
3. Research in the local language. Never invent sources. Distinguish observed, derived, estimated and synthetic inputs. [Build missing modules](AGENTS.md#when-a-module-is-missing) into the normal workflow.
4. Open the result in a browser yourself. Compare an ordinary roof, a landmark and the surrounding streets with references. Test the controls and a second area. Give the user a playable link, the checks you ran, your estimates and anything you could not verify. Publish only with permission.

## Build your first district

Try the included **Alder Harbor** demo. On our Mac with Python 3.14 and Node 24 installed, we went from a fresh checkout to a running demo in under five minutes. Setup downloads packages. The fictional districts include all their map data.

Use **Python 3.12+**, **Node.js 22.12+** and a WebGL 2 browser on macOS or Linux.

```sh
git clone https://github.com/shalenchanka/Tyaicoon.git
cd Tyaicoon
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
npm --prefix game ci
./city play harbor
```

Open [Alder Harbor at 13:30](http://127.0.0.1:8000/?time=13:30&speed=1). Click **Beacon**, the tower in the square, then look for the yellow shuttle on Quay Street. Drag to move, scroll to zoom and press Home to return. Try sunset on the time slider. Stop the local server with Ctrl+C.

Alder Harbor has 41 buildings, 72 trees and 16 tiles. [See the demo](docs/harbor-game.jpg) or [open the sample map](docs/harbor.svg). Try `./city play orchard` for a second district and [check how the school height was estimated](docs/BUILD.md#check-a-building-height).

[Try the summer ferry](http://127.0.0.1:8000/?season=summer&intro=0&time=13:30&cam=-0.000075,-0.00096,40,0,68) and check the water beside the quay. [Replay the opening](http://127.0.0.1:8000/?intro=3&time=13:30&speed=1) while the harbor is running. Click **Who made it?** for the credits and **Data & licences** for sources. [Create an opening and credits for your own city](docs/PRESENTATION.md).

## How a real city comes together

| Stage | What your agent does | What you can check |
| --- | --- | --- |
| 1 · [Research](docs/RESEARCH.md) | Confirm the place, date and first walk. Search local portals, mapping agencies, archives and transit operators. | A brief, boundaries, source terms, coverage gaps and a [work log](docs/TRACKING.md). |
| 2 · [Build](docs/BUILD.md) | Combine terrain, [waterways](docs/WATER.md), streets and roofs. Add distinctive buildings, local shops, schools, fountains, vehicles and timetables where the evidence supports them. | A [versioned scene](docs/SCENES.md), a first 3D view and a record of estimates. |
| 3 · [Check](docs/FIELDWORK.md) | Compare the skyline, ordinary buildings and crossings with references. Test day and night, a second area and a cached rebuild. | The [browser game](game/README.md), comparison views and an account of what still looks wrong. |
| 4 · [Share](docs/DEPLOY.md) | Direct the [opening and credits](docs/PRESENTATION.md), check attribution and package the game. Deploy when you approve. | A static site you can host, plus a backlog for the next district. |

## Your city can make Tyaicoon better

Your city might have a kind of streetcar, roof or fountain the engine has never seen. Ask your agent to [build the missing part](AGENTS.md#when-a-module-is-missing), connect it to the regular pipeline and show it working. With your permission it can [send us a pull request](CONTRIBUTING.md#bring-a-fix-back-from-your-project) so other cities can use it too. Keep local data and private research in your own project.

**Status** · You can explore cities today. The business and economy simulation is still ahead.

## Bring your own city

Install the extra survey, point cloud and city-scale tools with `.venv/bin/python -m pip install -r requirements-city.txt`. Run `./city survey harbor` or try the [offline city study](docs/MUNICIPAL.md#try-the-city-tools-offline).

| I want to… | Start here |
| --- | --- |
| Find and check the data for my city | [Research workflow](docs/RESEARCH.md) and [field checklist](docs/FIELDWORK.md) |
| Measure terrain and roofs from LAS or LAZ and check tile seams | [LiDAR workflow](docs/FIELDWORK.md#2-measure-the-ground-and-roofs) |
| Map rivers, lakes, canals and seasonal ferries | [Water research, construction and checks](docs/WATER.md) |
| Choose significant buildings, local shops, schools and fountains | [Discover candidates](docs/FIELDWORK.md#3-decide-what-makes-the-place-recognisable) and [model them](docs/BUILD.md) |
| Let players fly between independently hosted cities | [Publish a city card](docs/CITY-CARD.md) and [join the city registry](https://github.com/shalenchanka/Tyaicoon-cities) |
| Find the airports of my city and see what the map lacks | [Airport inventory](docs/AIRPORTS.md) |
| Recreate local cars, buses, routes and liveries | [Vehicle research](docs/FIELDWORK.md#5-research-the-vehicles) and [traffic configuration](game/README.md#traffic-and-public-transport) |
| Write sourced stories for a house or stop | [Facts and cards](docs/MUNICIPAL.md#facts-and-cards) |
| Change the camera, interface or simulation | [Engine guide](game/README.md) and [JavaScript source](game/src/main.js) |
| Find where the triangles go and what is wasted | [Geometry audit](docs/GEOMETRY-AUDIT.md) |
| Build a city in layers and test it | [Municipal commands and input contracts](docs/MUNICIPAL.md) |
| Create a camera opening or credit reel | [Presentation guide](docs/PRESENTATION.md) |
| Resume a project and review the backlog | [Tracker commands](docs/TRACKING.md) |
| Host my own interactive build | [Package and deploy](docs/DEPLOY.md) |

Inspect [terrain coverage and gaps](docs/BUILD.md#terrain) before judging a skyline. Run [the shared quality checks](docs/QUALITY.md) with `./city qa harbor-tiles --against harbor --transport --expect-surface harbour`. Add the preview URL to check the camera, roofs and moving vehicles on desktop and phone. For a joined city, [update a reviewed building or mural, or decide ordinary buildings again with new fabric rules](docs/REFINE.md#decide-ordinary-buildings-again) without replacing the original atlas.

For a Python-only preview, run `./city build harbor --tiles --preview` and `./city verify harbor-tiles --against harbor`. Open `generated/harbor/preview.svg`. Use `./city stages` to inspect the pipeline and `./city --help` for all commands.

[Report a problem or suggest a feature](https://github.com/shalenchanka/Tyaicoon/issues). A small example and the command you ran make it easier to reproduce a problem.

## Vilnius in numbers

The December 2026 release of the [scene manifest](https://thevilnius.com/generated/vilnius-tiles/scene.json) lists buildings and landmarks. The 4 December 2026 timetable contains 99 bus and 16 trolleybus routes. Road and path lengths count mapped segments across all 21 districts. Divided roads count each carriageway separately. The level of architectural detail varies by neighbourhood.

[![Build and tests](https://github.com/shalenchanka/Tyaicoon/actions/workflows/checks.yml/badge.svg)](https://github.com/shalenchanka/Tyaicoon/actions/workflows/checks.yml)
[![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-326C82)](https://www.python.org/)
[![License GPLv3+](https://img.shields.io/badge/license-GPLv3%2B-376E55)](LICENSE)

## License

Copyright © 2026 Viktoryia Shalenchanka. The construction harness, game engine and fictional examples are available under the [GNU General Public License, version 3 or later](LICENSE).

[Third-party software and fonts](game/THIRD_PARTY.md) retain their own licences. The input data you use has its own terms. For OpenStreetMap, read the [attribution and database licensing guidance](https://www.openstreetmap.org/copyright). Keep the source records with any scene you distribute.

### Image credits

- **Photograph** · [Rotuses aikste by Augustas Didzgalvis.jpg](https://commons.wikimedia.org/wiki/File:Rotuses_aikste_by_Augustas_Didzgalvis.jpg) © Augustas Didžgalvis (BigHead), 14 June 2021. [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Reduced size from Wikimedia Commons.
- **Flight, [social preview](docs/tyaicoon-social.jpg) and screenshot** · [Vilnius Tycoon, Town Hall Square](https://thevilnius.com/?cam=25.28747,54.67895,185,206,59&time=14:30&hud=0&date=2026-06-14&season=summer), recorded in the browser with the interface hidden. The eight-second flight compresses a simulated summer afternoon and evening. The preview adds the project title to a frame from the flight. [Original city artwork](https://thevilnius.com/) © 2026 Viktoryia Shalenchanka, [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/). Map data [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright) and [© NŽT, © VšĮ SSVA](https://data.gov.lt/datasets/2564/?resource_version=1276) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)).
