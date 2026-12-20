# SPDX-License-Identifier: GPL-3.0-or-later
"""The play server tells the browser to check every file, and serves the station's live delays (fictional site)."""

import json
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path

from harness.engine import LIVE_PATH, live_handler


class FakePoller:
    def json(self):
        return json.dumps({"version": 1, "status": "ok", "delays": {}}).encode()


class PlayServer(unittest.TestCase):
    def fetch(self, poller, path, agenda=None):
        with tempfile.TemporaryDirectory() as folder:
            Path(folder, "scene.json").write_text("{}")
            with ThreadingHTTPServer(("127.0.0.1", 0), live_handler(folder, poller, agenda)) as server:
                threading.Thread(target=server.serve_forever, daemon=True).start()
                try:
                    with urllib.request.urlopen(f"http://127.0.0.1:{server.server_port}{path}", timeout=10) as r:
                        return r.status, r.headers, r.read()
                finally:
                    server.shutdown()

    def test_files_are_revalidated_so_a_rebuilt_scene_is_never_hidden_by_an_old_copy(self):
        status, headers, body = self.fetch(None, "/scene.json")
        self.assertEqual((status, body), (200, b"{}"))
        self.assertEqual(headers["Cache-Control"], "no-cache")
        self.assertIsNotNone(headers["Last-Modified"], "an unchanged file can still answer 304")

    def test_live_delays_are_served_fresh_when_a_station_has_them(self):
        status, headers, body = self.fetch(FakePoller(), LIVE_PATH)
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(headers["Cache-Control"], "no-cache")
        self.assertEqual(json.loads(body)["status"], "ok")

    def test_the_agenda_is_served_at_its_own_path_only_when_the_city_has_one(self):
        from harness.events import LIVE_PATH as EVENTS

        class Agenda:
            def json(self):
                return json.dumps({"date": "2026-12-20", "events": []}).encode()

        status, headers, body = self.fetch(None, EVENTS, Agenda())
        self.assertEqual((status, json.loads(body)["date"], headers["Cache-Control"]), (200, "2026-12-20", "no-cache"))
        with self.assertRaises(urllib.error.HTTPError) as missing:
            self.fetch(None, EVENTS)
        self.assertEqual(missing.exception.code, 404)


if __name__ == "__main__":
    unittest.main()
