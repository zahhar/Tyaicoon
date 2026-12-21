# Create an opening and credits

[Project home](../README.md) · [Game](../game/README.md) · [Work log](TRACKING.md)

A district can have an opening, credits, both or neither. The opening uses the actual building geometry in the first tiles. The credit reel introduces contributors and connects to the source records for the scene the player opened.

## Try a complete example

After [setup](../README.md#build-your-first-district) run `./city play harbor`. Open [the harbor](http://127.0.0.1:8000/?intro=3&time=13:30&speed=1) and let the view move from the tower to the streets. Click **Who made it?** to see the credits.

To author your own files, start from a copy of the second district. Run from the repository root with a new study directory. Substitute your own approved public name and roles for the example team.

```sh
cp -R examples/orchard ../orchard-study
./city build ../orchard-study/area.json
./city intro orchard --list
./city intro orchard --target building-osm-way-109 \
  --title "Orchard Grove" --bearing 175 \
  --greeting "05:00=Good morning" --greeting "11:00=Welcome" \
  --greeting "18:00=Good evening" --out ../orchard-study/intro.json
./city credits orchard --author "Orchard Studio" --role "City design" \
  --card "Research=Local history group" --card "Playtesting=The walking club" \
  --out ../orchard-study/credits.json
```

Add these two fields to `../orchard-study/area.json`. Paths resolve beside the area file. The generators refuse to overwrite existing files. Edit the profiles directly for later changes.

```json
{
  "intro_file": "intro.json",
  "credits_file": "credits.json"
}
```

```sh
./city play ../orchard-study/area.json
```

For distribution, stop the preview and run `./city package orchard-tiles --engine --out ../orchard-game`. The [release guide](DEPLOY.md) explains how to serve the package. Title and credit fields are public. Keep personal notes and unapproved names out of both profiles.

## Direct the opening

![The opening title appears behind the real tower geometry in the fictional harbor](harbor-opening.jpg)

Start with a built version 1 scene. The list ranks custom models first, then building height, with a stable ID for ties. Omitting `--target` proposes the first building. A ranking cannot tell you whether a neighbouring roof blocks the view. Review the shot before publishing.

The [intro profile](../examples/harbor/intro.json) contains a title, local greetings and one to eight camera shots. A clock with a date and time zone is required. The most recent greeting carries into the next interval, including across midnight. Use the local language when appropriate.

| Field | How to adjust it |
| --- | --- |
| `target` | Pick a building from `--list`. The builder derives its position, ground elevation and model or building height on each rebuild. |
| `bearing` | Move around the building clockwise from north, in degrees. |
| `distance`, `eye`, `aim` | Express the camera distance, eye height and aim height in building heights. For example, `distance: 4` puts the eye four building heights away in plan. |
| `title_y`, `greeting_y`, `offset` | Place the lettering relative to the frame. Vertical positions start at the top. Horizontal offset is measured from the centre. See [the allowed ranges](../harness/opening_board.py). |
| `absence_days` | Default 14. Set to 0 for every eligible visit. Multiple shots rotate between visits. |

Use `?intro=3` to replay or `?intro=0` to bypass it. Tap, scroll or press a key to skip. Survey views, explicit camera links and reduced-motion preferences bypass the sequence. Check a narrow window, morning and evening, and a return visit. The player can enter the map if a selected tile does not arrive. For a full municipality the [opening tools](MUNICIPAL.md#choose-a-command) also support landmark scoring and a composition board.

## Credit people and sources

![Credits over the scene with previous, pause and next controls](harbor-credits.jpg)

The [credits profile](../examples/harbor/credits.json) supplies the opening name, role and ordered pairs of roles and display names. Use short cards. With permission, add an HTTPS profile URL as a third field, for example `["Transport", "A. Example", "https://example.org/profile"]`. The name links to the profile in the reel and in the Contributors section under Data & licences. The generator includes the shared engine credit. Add `authorUrl` only when a public profile was approved. Optional `year`, `cityLicense` and `cityLicenseUrl` describe original city artwork. Set the two licence fields together. No artwork licence is inferred from the engine. Explain changes to the source material in `adaptation`.

For a public city repository, pass `--city-repository URL` to `./city credits` or set `cityRepository` in the profile. Use an HTTPS URL without credentials. The link stays beside **Data & licences** throughout the reel. Omit it for private projects. The Tyaicoon link still points to the shared engine.

Check pause, previous, next, keyboard navigation and **Back to map**. **Data & licences** includes scene sources, facts, software and font notices. Check source coverage independently. When no reel is configured, **Map credits** opens the register directly. Record approvals, unknowns and preview evidence in the [work log](TRACKING.md).

## Repeat the browser check

After [building a harbor release](../game/README.md#check-a-change), run `node game/scripts/smoke.mjs ../harbor-check output/harbor --harbor --traffic --intro` in Chrome with hardware acceleration. This checks all three camera phases, a clickable story, moving traffic, credits and the source register. Software-rendered CI checks the regular game and credits with the opening disabled.
