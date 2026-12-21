# From a local scene to a website

[Text to City](../README.md) · [Research](RESEARCH.md) · [Build guide](BUILD.md) · [Scene format](SCENES.md)

Start with a local preview. The [included browser game](../game/README.md) and other compatible applications can read the same district files. The [Vilnius site](https://thevilnius.com/) uses a separately built viewer and versioned scene assets. This guide follows that pattern with the fictional harbor.

## 1. Stage a local release

For the **interactive game**, use the engine included in this repository. Run from the repository root after installing the [prerequisites](../README.md#build-your-first-district).

```sh
./city build harbor --tiles --preview
./city verify harbor-tiles --against harbor
./city package harbor-tiles --engine --out ../harbor-game
python3 -m http.server 8000 --bind 127.0.0.1 --directory ../harbor-game
```

Open [the game](http://127.0.0.1:8000/?time=13:30&speed=1) and [the map](http://127.0.0.1:8000/map.html). Deploy only `../harbor-game`. For the Cloudflare configuration below change the asset directory to `./harbor-game`. The engine resolves its default manifest under `/generated/`, so serve it at the host root. Use a fresh release folder each time.

If the area uses [an opening or credits](PRESENTATION.md), check `?intro=3`, skip the opening, then review the names and source links in **Who made it?** before publishing. The private [work log](TRACKING.md) stays outside the package.

### City registration

For an opted-in game, set `VITE_CITY_TRAVEL=1` before building and [export the card](CITY-CARD.md) against the staged scene. After the production smoke test, complete the [registration checkpoint](TRACKING.md#registration-after-launch) with the operator’s permission. Repeat whenever the exported card changes.

### Map-only release

After [setup](../README.md#build-your-first-district), run these commands from the repository root. Choose a new output directory for each release.

```sh
./city build harbor --tiles --preview
./city verify harbor-tiles --against harbor
./city package harbor-tiles --out ../harbor-site
python3 -m http.server 8000 --bind 127.0.0.1 --directory ../harbor-site
```

Open [the local site](http://127.0.0.1:8000/). You should see a diagram, a link to a manifest with 16 tiles and the synthetic source credit. Stop the server with Ctrl+C. Packaging runs locally and makes no uploads.

```text
harbor-site/
  index.html
  preview.svg
  generated/harbor-tiles/
    scene.json
    tile-*.json
    props-*.json
    traffic-network-*.json
```

`package` checks the version 3 bundle, copies only its referenced runtime files and verifies the copy. Optional companions include transit and unplaced features. The diagram is regenerated from the staged tiles. The copy excludes raw downloads, stage logs, the study folder and obsolete tiles.

Review what is **inside** the JSON too. Titles, source URLs, feature properties and credits travel with the scene. Keep tokens and private links out of build inputs. Add any required attribution, licence notices and data access links before release. Check the [OpenStreetMap guidance](https://www.openstreetmap.org/copyright) and each provider's terms.

## 2. Connect the right tools

| What you want | Tyaicoon provides | What the application does |
| --- | --- | --- |
| A quick visual check | [SVG preview](../harness/preview.py) | Open the file in any browser. The diagram simplifies roofs and ignores elevation. |
| A 3D district | [Building fabric](../harness/building_fabric.py), [architecture](../harness/architecture.py), terrain and [tiles](../harness/scene_tiles.py) | Draw footprints, roof families, landmark parts and surfaces in the local coordinate frame. |
| Road traffic | [Lane network](../harness/traffic_network.py) when `traffic` is enabled | Read `trafficNetwork` and implement movement and timing. |
| Scheduled transit | [GTFS processing](../harness/live_transit.py) for a service date | Read `liveTransit`, handle unmatched stops and animate scheduled trips if desired. |
| An opening view | [Camera and time settings](../harness/experience.py) | Apply `experience` and the optional `clock`. |

For an alternative viewer, build your viewer into a clean directory, copy the packaged `generated/` tree into that directory and point your scene loader at `/generated/harbor-tiles/scene.json`. Keep its references relative to the manifest. For a subpath deployment use the actual base URL. Put source credits in the viewer as well.

Our Vite viewer accepts `VITE_DEFAULT_SCENE` at build time and `?scene=/generated/harbor-tiles/scene.json` for a local test. These are conventions of that application. Tyaicoon ships the [scene contract](SCENES.md) and [viewer source](../game/src). Your own loader can use different settings.

Try this in the browser console on the map-only preview or on `map.html` to check the first tile before writing a renderer.

```js
const manifestURL = new URL("generated/harbor-tiles/scene.json", document.baseURI)
async function readJSON(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(response.status + " " + url)
  return response.json()
}
const scene = await readJSON(manifestURL)
if (scene.version !== 3 || scene.kind !== "city-tiles") throw new Error("Unsupported scene")
const first = scene.tiles[0]
const [geometry, properties] = await Promise.all(
  [first.file, first.props].map(file => readJSON(new URL(file, manifestURL)))
)
console.log(scene.title, scene.tiles.length, geometry.buildings.length, properties)
```

Check a normal daytime view and a second camera position across a tile boundary. Compare the roofs, terrain and crossings with the study. Check corresponding files in the browser network panel. An application should still work with GIS services unavailable.

## 3. Publish static assets when requested

The staged folder works on a static host. The following example uses [Cloudflare Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/). Keep a deployment project outside the harness with a pinned Wrangler dependency and its lockfile. Place `wrangler.jsonc` alongside `harbor-site/`, outside the served directory. Set your own Worker name.

```json
{
  "name": "my-harbor-preview",
  "compatibility_date": "2026-01-01",
  "assets": {
    "directory": "./harbor-site",
    "not_found_handling": "404-page"
  }
}
```

For the 3D version, set `directory` to the clean viewer build containing `generated/`. Check the [current asset limits](https://developers.cloudflare.com/workers/platform/limits/) for file sizes and total count. Missing tile requests should return a 404. Serving the homepage instead causes JSON errors.

Keep mutable entry points fresh. A [Cloudflare `_headers` file](https://developers.cloudflare.com/workers/static-assets/headers/) inside the served directory can do this.

```text
/
  Cache-Control: no-store
/index.html
  Cache-Control: no-store
/generated/harbor-tiles/scene.json
  Cache-Control: no-cache
```

Use long immutable caching only where filenames change with content. From the deployment project, run `npx wrangler dev` and check the local URL Wrangler prints. Once the owner has requested publication and the account, target and content are clear, [deploy with Wrangler](https://developers.cloudflare.com/workers/static-assets/get-started/) using `npx wrangler deploy`. Keep credentials in the host or CI secret store.

## 4. Repeat releases safely

1. **Build once.** Record the harness commit, input hashes, scene hash, viewer commit and credits. For a large scene, store a versioned archive outside Git and pin its size and SHA-256 in the deployment project.
2. **Prepare the release.** In CI, install locked dependencies, build the viewer, fetch the exact archive, verify it before extraction and run `./city verify /path/to/harbor-site/generated/harbor-tiles`. Stop on a missing file or mismatched hash.
3. **Check the live result.** Open a fresh browser session. Compare the deployed manifest hash with the staged copy. Fetch a geometry file, its properties and any traffic or transit companions. Confirm credits, camera, reload and a missing tile's 404 response.
4. **Roll back together.** Keep the previous viewer and scene archive as a pair. Restore that pair if a client cannot load the new manifest. Recheck the live URL and record which release is serving.

## Package a city archive

A host can use the same [packer](../deploy/pack_scene.py), [asset lock](../deploy/scene_assets.py) and [optional traffic overlay](../deploy/traffic_overlay.py) as the reference city. Build the browser engine separately. Keep the release lock, hosting configuration and private archives in the host. A local rehearsal after building the example is enough to check the data path.

```sh
mkdir -p output/rehearsal
python3 deploy/pack_scene.py generated/harbor-tiles output/rehearsal/district.zip --lock output/rehearsal/scene.lock.json
python3 deploy/scene_assets.py fetch --source output/rehearsal --lock output/rehearsal/scene.lock.json --dest output/restored
./city qa output/restored/generated/harbor-tiles --require terrain --require geometry --out output/restored-review
```

Substitute the real bundle and a fresh destination. The packer selects runtime assets from the manifest, verifies content hashes and keeps the optional transit junction reference. It can include a facts bundle, far traffic, ground images, near-ground maps and baked parents. The lock records the archive name, SHA-256, byte count and target. Review the build for stale references and redistribution rights before uploading. Keep the release source separate from credentials. A traffic-only update must target the exact base scene. The overlay tool validates the input hashes before installation. The rehearsal never publishes the site.

### Prepare a smaller first load

After restoring a verified tiled scene and installing any traffic overlay, run
`python3 deploy/scene_assets.py startup output/restored/generated/harbor-tiles`
on the staged website. Run it before checking or publishing the finished files.
Keep the original archive for research, coverage calculations and rollback.
The web manifest carries the aggregate height legend and the references used in
credits. Per-area build reports stay in the archive. This step also adds an
optional gzip variant of the distant traffic table. Serve that binary unchanged.
The viewer shares one download between the simulator and the distant view, and
can still use the original file if streaming decompression is unavailable.

On a mobile game view with a tiled base, the opening landmark, camera tiles
and nearby houses have priority. Lane and timetable downloads start after
`playable`. The `scene-ready` mark still waits for the full initial view.
Check a new browser session with network throttling. Verify camera movement
while fleet requests are delayed, then verify both traffic layers and the
source register. Record the time to the first interactive map separately
from completion of the opening animation and arrival of the fleet.
