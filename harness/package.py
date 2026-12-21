# SPDX-License-Identifier: GPL-3.0-or-later
"""Stage a standalone preview and only the runtime files of a verified tile bundle."""

import json
import re
from html import escape
from pathlib import Path
from shutil import copyfile
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from deploy.scene_assets import flight_day_reference, read_flight_day

from .geography_osm import OSM_SOURCE
from .preview import draw
from .scene_tiles import TILE_NAME, reassemble
from .validation import validate_scene, verify


def runtime_files(manifest):
    names = {tile[key] for tile in manifest["tiles"] for key in ("file", "props")}
    if ref := manifest.get("unplaced"):
        names.add(ref["file"])
    if any(not TILE_NAME.fullmatch(name) for name in names):
        raise ValueError("Unexpected tile filename")
    for key in ("trafficNetwork", "liveTransit", "transitJunctions", "transitSetbacks"):
        if ref := manifest.get(key):
            name = ref["file"]
            if not re.fullmatch(r"(traffic-network|transit|transit-lanes|transit-setbacks)-[0-9a-f]{16}\.json", name):
                raise ValueError(f"Unexpected companion filename: {name}")
            names.add(name)
    if ref := flight_day_reference(manifest):
        names.add(ref["file"])
    return names


def credit(source):
    name = escape(source["name"])
    url = source.get("url", "")
    if source.get("url") == OSM_SOURCE["url"]:
        name = "© OpenStreetMap contributors"
    link = urlsplit(url)
    if link.scheme in {"http", "https"} and link.hostname:
        name = f'<a href="{escape(url)}">{name}</a>'
    fields = [name, *(escape(source[k]) for k in ("license", "date", "status") if source.get(k))]
    return "<li>" + " · ".join(fields) + "</li>"


def page(manifest, folder):
    title = escape(manifest["title"])
    credits = "".join(credit(row) for row in manifest["sources"])
    return f"""<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>{title} · Tyaicoon</title>
<style>
  body {{ margin: 3vw auto; max-width: 1200px; padding: 0 4vw; font: 1rem/1.5 system-ui;
          color: #214846; background: #fcfcf8; }}
  img {{ display: block; width: 100%; height: auto; border-radius: 12px; }}
  a {{ color: #146559; text-underline-offset: .2em; }}
  nav {{ display: flex; flex-wrap: wrap; gap: .75rem 1.5rem; margin-block: 1.25rem; }}
  h2 {{ margin: 1.5rem 0 .4rem; font-size: 1.15rem; }}
  ul {{ padding: 0; list-style: none; margin: 0; overflow-wrap: anywhere; }}
</style>
<main>
<h1>{title}</h1>
<img src="preview.svg" width="1200" height="620" alt="Oblique district diagram of {title}">
<nav aria-label="District files">
<a href="preview.svg">Full-size map</a>
<a href="generated/{folder}/scene.json">Scene manifest · {len(manifest["tiles"])} tiles</a>
</nav>
<h2>Sources</h2>
<ul>{credits}</ul>
</main>
</html>
"""


def package(path, out, *, engine=False, facts=None):
    folder = path.parent.name
    if path.name != "scene.json" or path.is_symlink() or not re.fullmatch(r"[a-z0-9][a-z0-9-]*", folder):
        raise ValueError("Use a scene.json in a named district tile directory")
    if out.exists() or out.is_symlink():
        raise ValueError(f"{out} already exists. Choose a new directory.")
    manifest = json.loads(path.read_text(encoding="utf-8"))
    if manifest.get("version") != 3 or manifest.get("kind") != "city-tiles":
        raise ValueError("Use a version 3 bundle built with --tiles")
    if not facts:
        verify(path.parent)
    else:
        from .context import digest

        # A reviewed standalone facts set may replace the pointer, never the geometry.
        index = facts / "manifest.json"
        manifest["facts"] = dict(
            file="facts/manifest.json", sha256=digest(index), built=json.loads(index.read_text()).get("built")
        )
        from .validation import verify_manifest

        verify_manifest(path.parent, manifest, check_facts=False)
    names = runtime_files(manifest)
    read_flight_day(path.parent, manifest)
    out.parent.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory(dir=out.parent) as temp:
        site = Path(temp)
        bundle = site / "generated" / folder
        bundle.mkdir(parents=True)
        for name in names:
            copyfile(path.parent / name, bundle / name)
        if facts:
            from .context import write_json

            write_json(bundle / "scene.json", manifest)
        else:
            copyfile(path, bundle / "scene.json")
        read_flight_day(bundle, manifest)
        if manifest.get("facts"):
            from .district_facts import check_files

            for name in check_files(path.parent, manifest, source_folder=facts):
                (bundle / "facts").mkdir(exist_ok=True)
                copyfile((facts or path.parent / "facts") / name, bundle / "facts" / name)
        verify(bundle)
        # Draw from the staged tiles. A stale SVG or a newer single-file build can't leak in.
        staged, sections, _ = reassemble(bundle)
        scene = dict(version=1, title=staged["title"], bbox=staged["bbox"])
        for section, features in sections.items():
            scene[section] = dict(features=list(features.values()))
        validate_scene(scene)
        (site / "preview.svg").write_text(draw(scene), encoding="utf-8")
        if engine:
            from .engine import compile_engine

            compile_engine(site, folder)
        (site / ("map.html" if engine else "index.html")).write_text(page(staged, folder), encoding="utf-8")
        site.rename(out)
    print(f"Open {out / 'index.html'}")
    print(f"Viewer manifest: /generated/{folder}/scene.json")
    print("Local package only. Check credits and redistribution terms before publishing.")
