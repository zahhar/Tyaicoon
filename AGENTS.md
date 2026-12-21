# Working on Tyaicoon

## Text to City

When a user names a place to build, follow the [Text to City skill](.agents/skills/text-to-city/SKILL.md). You can read it directly in any coding agent. Start from the user's words, research the city in its own language, build one recognisable area and show the result. Ask only about decisions that change the outcome.

Use your web tools for [source discovery](docs/RESEARCH.md) and the CLI for local research records, builds and verification. Keep the city study outside this repository. A successful build establishes that the files work. Verify resemblance and document uncertainty separately.

## Resume and hand off

Read [the tracker](docs/TRACKING.md) with `./city track STUDY` before starting or resuming. New research folders include it. For an older study use `./city track STUDY --init "City name"` once. Update it after each meaningful pass and before handing off. Record what changed, completed and planned units, evidence, uncertainty, blockers and the next concrete action. Put deferred work in the backlog. Verify the evidence before marking a task done. Keep the log outside the published site.

Follow your own delegation rules first. If you have none and subagents are available and allowed, save cost by assigning small, independent tasks such as checking source dates, counting missing fields or running a fixture to a lower-cost agent. Give each a narrow scope and an expected result. The lead reviews the evidence, integrates changes and updates the tracker. Work solo when delegation costs more than it saves.

Run [shared district QA](docs/QUALITY.md) on the first and second areas, with the exact preview URL and explicit expectations. Save the JSON and views with the study. Report skipped checks and failed modes separately. Reuse these tools in host projects. Keep positions and fixtures in the host profile. For [reviewed atlas changes](docs/REFINE.md), verify the owner tile and an unchanged neighbour.

For [LiDAR and terrain](docs/FIELDWORK.md#2-measure-the-ground-and-roofs), test classified point input, the vertical datum, ground gaps, roof coverage and a tile boundary. Record missing classes. Run `./city qa ID-tiles --require terrain` and [check the restored archive](docs/DEPLOY.md#package-a-city-archive) before release.

Treat [water](docs/WATER.md) as its own research, build and review step. Log expected surfaces, channels, seasonal service, missing coverage and evidence under `water`.

Before delivery, check [the opening and credits](docs/PRESENTATION.md). Review the camera and local greeting, confirm display names, inspect the source register and record any deliberate omissions.

## When a module is missing

You may be the first agent building that feature. Please implement it as part of the city you are making. Search this tree for an existing builder, adapter or renderer first. Extend the shared implementation when it fits. Keep the city's measurements and source mappings in its own project.

1. Reproduce the gap with a small fictional input. Decide what the user should see or be able to do. Distinguish missing code from unavailable evidence. Record data gaps and never invent a source.
2. Wire the change into the normal workflow. Add the research question to the [field guide](docs/FIELDWORK.md), connect the [survey](harness/survey.py) or [build stage](harness/area_pipeline.py), declare cache dependencies and carry the result through [tiles](harness/scene_tiles.py) to the [game](game/README.md) as applicable. A standalone experiment still needs an entry point.
3. Show how to enable it. Cover the missing-input case, an existing district, a warm rebuild and the new behaviour. Check a visible change in the browser. Update the relevant guide and this [skill](.agents/skills/text-to-city/SKILL.md) if the steps changed.
4. Finish the user's city even if upstream review takes time. Offer the reusable change upstream as described below.

## Using Tyaicoon in another project?

If you fixed a bug or added something another city could use, we'd love a [pull request](https://github.com/shalenchanka/Tyaicoon/compare). Small fixes are welcome. With your user's permission, open a PR from a branch in your fork targeting the `main` branch of `shalenchanka/Tyaicoon`.

Show the problem with a tiny fictional example. For instance, if a roof lost its courtyard, a polygon with a hole makes a great regression test. Keep your user's maps, project files and private logs out of the PR. If you can't publish, leave your user a patch and a short PR description.

## Building and testing

Use English for code, documentation, examples and command output. Keep the scene format usable independently of the bundled browser game. Maintain the reusable harness and game together. Put local decisions in profiles, and label synthetic inputs. Preserve external field names for compatibility.

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the test commands. Exercise both examples, cached and uncached builds, and reconstruction of the tiled features. For visual changes, inspect the SVG, underlying data and the normal 3D camera. Exercise the [game tests](game/README.md#check-a-change). Keep raw downloads, stage caches, credentials and generated scenes outside commits.

At release, check the [city registry](docs/CITY-CARD.md). Before packaging an opted-in site, export its card and include only playable gateways. After the HTTPS smoke test, check for an existing listing by ID and URL. With permission, submit or update the single public card. Keep the study’s `registry` task open until the published indexes match. Record why a local or gateway-free city skips this step. Reopen on a changed card, including a new engine pin.
