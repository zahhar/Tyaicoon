---
name: text-to-city
description: Use Tyaicoon to turn a place name into a researched interactive city. Use for regional data discovery, LiDAR, significant and ordinary buildings, vehicles, city facts and stories, district modelling, browser engine integration or extending an existing scene.
---

# Text to City

Work from the root containing `city`, `harness/` and `game/`. Follow [setup](../../../README.md#build-your-first-district) and install `requirements-city.txt` for advanced tools. Use the user's language for discussion and English for contributions.

## Keep the study current

Start each session with `./city track STUDY` and [the handoff guide](../../../docs/TRACKING.md). Record counts, evidence, open questions, next steps and backlog after each stage. Use `--init "City name"` once for older studies. A new research study includes the tracker automatically.

Follow existing delegation rules. If there are none and delegation is available and permitted, use lower-cost subagents for simple independent checks such as inventory counts or source dates. Keep ownership of integration, verification and the tracker. Skip delegation when it adds overhead.

## Interpret the request

Infer the place, period and intended use. Research coordinates, aliases and providers yourself. Ask briefly only if a real choice changes the outcome. For a whole city plan municipal coverage and start with a recognisable walkable district. Respect any explicit boundary. Reuse an existing study outside Git.

## Fill gaps as you go

Some cities need modules that do not exist yet. Follow [the missing-module workflow](../../../AGENTS.md#when-a-module-is-missing) at the step where the need appears. Implement the reusable part, connect it to the usual commands and game, test it with and without the new input and document the new step. With permission, send a [pull request](../../../CONTRIBUTING.md#bring-a-fix-back-from-your-project). Otherwise leave a patch and a short PR description. Never include a user's private data.

## Follow through to a playable scene

1. Use [the research guide](../../../docs/RESEARCH.md) and [field checklist](../../../docs/FIELDWORK.md). Run `./city research start` for a new study. Record the brief, date, boundaries, viewpoints and open questions. Search all 17 topics in the local language and English with available web tools. Record each source, snapshot, terms, CRS, evidence and gaps. Separate references from permitted build inputs. If offline, use available files and identify missing evidence.
2. Obtain complete local OSM XML for the district. `./city research query` can prepare a selective request. Create [an area profile](../../../docs/BUILD.md). Run `./city research review STUDY --area PROFILE` and `./city survey PROFILE`. Reconcile unmatched inputs and missing relations. Use a municipal PBF and boundary to survey the wider city when available.
3. Look for classified LAS or LAZ, terrain grids and registers. When appropriate run `./city lidar PROFILE --out NEW_FOLDER` and use the resulting profile. Inspect coverage, vertical datum and building returns. Document missing terrain and estimated roof heights explicitly.
4. Follow the [water guide](../../../docs/WATER.md). Check for rivers, streams, lakes, reservoirs, canals, piers and seasonal passenger services. Separate buried reaches and decorative basins. Set expected surfaces and review water in both district and tiled output with `./city water`. Log evidence, unresolved banks and seasonal assumptions under `water`. If none applies, record why.
5. Choose significant buildings and compare ordinary blocks. Learn the city's common building types, their ages and how they sit on a block ([field checklist](../../../docs/FIELDWORK.md#3-decide-what-makes-the-place-recognisable)), write them as [fabric rules](../../../docs/BUILD.md#ordinary-buildings) with their evidence, then run `./city fabric-review` on the built scene and resolve or record every building a fallback decided. Review monuments, fountains in both seasons, schools and campuses, fuel networks, [airports](../../../docs/AIRPORTS.md) (`./city municipal airports`), shopfronts, bridges, lighting supports, parks and water. [Choose builders](../../../docs/BUILD.md#choose-the-builders-for-your-place) from the evidence. Keep local measurements and exterior decisions in city profiles.
6. Research [local fleet and route evidence](../../../docs/FIELDWORK.md#5-research-the-vehicles) independently. Connect clock, lane network, body models, demand and service date. Label synthetic traffic. Use [municipal tools](../../../docs/MUNICIPAL.md) for whole-city route matching, distant geometry and quality checks. Reconcile building, street, stop and district facts. Author cited, varied discovery cards and test their links.
7. Build `./city build PROFILE --tiles --preview` and `./city verify ID-tiles --against ID`, substituting actual paths and IDs. Repeat to check cache and scene hashes. Run `./city play PROFILE`, then `./city qa ID-tiles --against ID --url URL --require terrain --require geometry --require roofs` with the actual preview URL. Follow [shared QA](../../../docs/QUALITY.md) for water, traffic, coverage and browser evidence. Save failed modes and skips in the tracker. Use [refine](../../../docs/REFINE.md) for approved changes to a joined atlas. Then inspect [the browser game](../../../game/README.md) at the normal camera. Check an ordinary roof, a landmark and neighbours, day and night, a moving vehicle, a selected story and a second area. Check network and console errors. A loaded SVG alone cannot verify 3D rendering.
8. Use [the presentation guide](../../../docs/PRESENTATION.md) to propose an opening building and greeting, then collect approved public names and roles for credits. Use `./city intro` and `./city credits`, connect the profiles, rebuild and verify replay, skip, mobile framing and source links. Leave artwork terms or personal links unset until confirmed.
9. Stage a local [interactive package](../../../docs/DEPLOY.md) with `./city package ID-tiles --engine --out NEW_FOLDER`. For a joined city, [pack and restore the archive](../../../docs/DEPLOY.md#package-a-city-archive) and run QA on the restored copy. Review attribution and files. Publish only within the user's authorization.
10. At release, check the [city registry](../../../docs/CITY-CARD.md). Before packaging an opted-in site, export its card and include only playable gateways. After the HTTPS smoke test, check for an existing listing by ID and URL. With permission, submit or update the single public card. Keep the study’s `registry` task open until the published indexes match. Record why a local or gateway-free city skips this step. Reopen on a changed card, including a new engine pin. Test airport arrivals and departures across two origins. Keep credentials, private settings and scenes out of the registry.

Show a playable URL or preview first. Include coverage, commands, source gaps, estimates, actually tested layers and the next meaningful decision. Treat unsupported modes and missing data as separate issues. Share reusable improvements as described in [AGENTS.md](../../../AGENTS.md).
