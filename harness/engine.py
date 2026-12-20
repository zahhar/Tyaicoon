# SPDX-License-Identifier: GPL-3.0-or-later
"""Build a scene-bound browser application without exposing the checkout to HTTP."""

import json
import os
import subprocess
import sys
import tempfile
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from shutil import copyfile
from urllib.parse import urlsplit

from .context import ROOT, area

GAME = ROOT / "game"


def compile_engine(site, folder):
    if not (GAME / "node_modules/vite").is_dir():
        raise ValueError("Install the game dependencies with npm --prefix game ci")
    env = dict(
        os.environ,
        VITE_DEFAULT_SCENE=f"/generated/{folder}/scene.json",
        TYAICOON_MANIFEST=str((site / "generated" / folder / "scene.json").resolve()),
    )
    # Build into a fresh directory first. Never pass a caller's output tree to Vite's clean step.
    with tempfile.TemporaryDirectory() as work:
        result = subprocess.run(["npm", "run", "build", "--", "--outDir", work], cwd=GAME, env=env)
        if result.returncode:
            raise ValueError("The engine build failed")
        for path in Path(work).rglob("*"):
            if path.is_file():
                dest = site / path.relative_to(work)
                if dest.exists():
                    raise ValueError(f"Engine asset would replace a scene file: {dest.name}")
                dest.parent.mkdir(parents=True, exist_ok=True)
                copyfile(path, dest)


LIVE_PATH = "/live/rail-delays.json"


def live_handler(directory, poller, forward=None):
    """Static files of the packaged site, the station's delays at LIVE_PATH with a poller (never cached) and, with a `forward`
    (events.Forward), the city's agenda at the profile's `events.proxy` path, as Caddy serves it in production."""
    proxy = forward.section.get("proxy") if forward else None

    class Handler(SimpleHTTPRequestHandler):
        def end_headers(self):
            # A file served without a cache rule is reused by the browser on its own guess, so a rebuilt scene could stay
            # hidden behind an old copy. Ask the browser to check every time; an unchanged file costs a 304.
            self.send_header("Cache-Control", "no-cache")
            super().end_headers()

        def do_GET(self):
            parts = urlsplit(self.path)
            body = None
            if poller is not None and parts.path == LIVE_PATH:
                body = poller.json()
            elif proxy and parts.path == proxy:
                body = forward.get(parts.query)
                if body is None:
                    self.send_error(502, "The agenda could not be read")
                    return
            else:
                return super().do_GET()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return partial(Handler, directory=directory)


def station_poller(bundle, environ=os.environ):
    """A delay poller for the station of a tiled bundle, or None when it has no live setting."""
    from .rail_live import KEY_ENVIRONMENT, Poller, URL, read_key

    manifest = json.loads((bundle / "scene.json").read_text())
    reference = manifest.get("railService")
    if not reference:
        return None
    service = json.loads((bundle / reference["file"]).read_text())
    if not service.get("live"):
        return None
    return Poller(service["calls"], read_key(environ), url=environ.get("OPENTRANSPORTDATA_GTFSRT_URL", URL))


def events_forward(bundle):
    """The stand-in for the production agenda proxy, when the city's `events` key names a `proxy` path."""
    from .events import Forward

    section = json.loads((bundle / "scene.json").read_text()).get("events")
    return Forward(section) if section and section.get("proxy") else None


def play(config, port):
    from .package import package

    identifier = area(config)["id"]
    result = subprocess.run(
        [sys.executable, "-m", "harness.cli", "build", config, "--tiles", "--preview"], cwd=ROOT
    )
    if result.returncode:
        raise ValueError("Fix the district build before launching the game")
    with tempfile.TemporaryDirectory() as work:
        site = Path(work) / "site"
        package(ROOT / "generated" / (identifier + "-tiles") / "scene.json", site, engine=True)
        poller = station_poller(ROOT / "generated" / (identifier + "-tiles"))
        forward = events_forward(ROOT / "generated" / (identifier + "-tiles"))
        handler = live_handler(site, poller, forward)
        if poller:
            from .rail_live import KEY_ENVIRONMENT

            print("Live train delays: " + ("on (opentransportdata.swiss, key found)" if poller.key else
                  f"off. Set {KEY_ENVIRONMENT} or ~/.config/tyaicoon/opentransportdata.key"), flush=True)
        if forward:
            print(f"Events of the day: {forward.section['proxy']} passes the browser's request on to {forward.section['url']}", flush=True)
        with ThreadingHTTPServer(("127.0.0.1", port), handler) as server:
            print(
                f"Explore {identifier} at http://127.0.0.1:{server.server_port}/  (Ctrl+C to stop)",
                flush=True,
            )
            try:
                server.serve_forever()
            except KeyboardInterrupt:
                pass
