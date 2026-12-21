# SPDX-License-Identifier: GPL-3.0-or-later
import datetime
import hashlib
import io
import json
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError

from harness import flight_archive as archive


class Response(io.BytesIO):
    def __init__(self, content, status=200, headers=None):
        super().__init__(content)
        self.status = status
        self.headers = headers or {}


class ArchiveTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.cache = Path(self.temp.name)
        self.day = datetime.date(2023, 5, 18)
        self.repo = "globe_history_2023"
        self.tag = "v2023.05.18-planes-readsb-prod-0"
        self.directory = self.cache / self.day.isoformat()

    def release(self, chunks, split=True):
        assets = []
        for i, chunk in enumerate(chunks):
            suffix = ".a" + chr(97 + i) if split else ""
            name = self.tag + ".tar" + suffix
            assets.append(
                {
                    "name": name,
                    "size": len(chunk),
                    "digest": "sha256:" + hashlib.sha256(chunk).hexdigest(),
                    "browser_download_url": f"{archive.WEB}{self.repo}/releases/download/{self.tag}/{name}",
                }
            )
        return {"tag_name": self.tag, "assets": list(reversed(assets))}

    def plan(self, chunks, split=True):
        with patch.object(archive, "_metadata", return_value=self.release(chunks, split)) as metadata:
            plan = archive.plan(self.day, self.cache)
        metadata.assert_called_once_with(self.repo, self.tag)
        return plan

    def test_optional_token_only_on_direct_metadata_request(self):
        with patch.dict("os.environ", {"GITHUB_TOKEN": "fictional"}), patch("urllib.request.urlopen") as send:
            archive._request(archive.API + "globe_history/releases/tags/fixture")
            request = send.call_args.args[0]
            self.assertEqual(request.get_header("Authorization"), "Bearer fictional")
            self.assertNotIn("Authorization", request.headers)
            archive._request(archive.WEB + "globe_history/releases/download/fixture")
            self.assertFalse(send.call_args.args[0].has_header("Authorization"))

    def test_resume_reuses_metadata_and_forbids_other_checkouts(self):
        plan = self.plan([b"abc"], split=False)
        with patch.object(archive, "_request", side_effect=AssertionError):
            self.assertEqual(archive.plan(self.day, self.cache), plan)
            (self.cache / ".git").mkdir()
            with self.assertRaises(ValueError):
                archive.plan(self.day, self.cache / "sources")

    def test_plan_and_offline_stream_join(self):
        raw = io.BytesIO()
        with tarfile.open(fileobj=raw, mode="w") as tar:
            info = tarfile.TarInfo("traces/fictional.json")
            data = b'{"test":true}'
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        content = raw.getvalue()
        chunks = [content[:777], content[777:]]
        plan = self.plan(chunks)
        self.assertEqual(plan["bytes"], len(content))
        with self.assertRaises(FileNotFoundError):
            archive.manifest(self.day, self.cache)
        responses = iter(Response(c) for c in chunks)
        with patch.object(archive, "_request", side_effect=lambda *a, **k: next(responses)):
            archive.fetch(plan, self.cache)
        with patch.object(archive, "_request", side_effect=AssertionError("offline")):
            self.assertEqual(archive.manifest(self.day, self.cache), plan)
            with archive.open_day(self.day, self.cache) as stream:
                with tarfile.open(fileobj=stream, mode="r|*") as tar:
                    member = next(iter(tar))
                    self.assertEqual(tar.extractfile(member).read(), data)

    def test_resume_and_restart_when_range_ignored(self):
        content = b"fictional archive bytes"
        plan = self.plan([content], split=False)
        part = plan["parts"][0]
        partial = self.directory / (part["name"] + ".part")
        partial.write_bytes(content[:5])
        response = Response(content[5:], 206, {"Content-Range": f"bytes 5-{len(content) - 1}/{len(content)}"})
        with patch.object(archive, "_request", return_value=response) as request:
            archive.fetch(plan, self.cache)
        request.assert_called_once_with(part["url"], {"Range": "bytes=5-"})
        target = self.directory / part["name"]
        self.assertEqual(target.read_bytes(), content)
        target.unlink()
        partial.write_bytes(content[:5])
        with patch.object(archive, "_request", return_value=Response(content)):
            archive.fetch(plan, self.cache)
        self.assertEqual(target.read_bytes(), content)

    def test_invalid_range_digest_and_manifest_are_rejected(self):
        content = b"sample"
        plan = self.plan([content], split=False)
        part = plan["parts"][0]
        partial = self.directory / (part["name"] + ".part")
        partial.write_bytes(b"s")
        with patch.object(
            archive, "_request", return_value=Response(b"ample", 206, {"Content-Range": "bytes 0-4/5"})
        ):
            with self.assertRaises(ValueError):
                archive.fetch(plan, self.cache)
        with patch.object(archive, "_request", return_value=Response(b"broken")):
            with self.assertRaises(ValueError):
                archive.fetch(plan, self.cache)
        self.assertFalse(partial.exists())
        modified = json.loads(json.dumps(plan))
        modified["parts"][0]["name"] = "../../escape"
        with self.assertRaises(ValueError):
            archive.fetch(modified, self.cache)
        with self.assertRaises(ValueError):
            archive.manifest(self.day, archive.REPOSITORY / "cache")

    def test_fallback_and_failed_plan_leave_no_manifest(self):
        release = self.release([b"abc"])
        missing = HTTPError("https://example.invalid", 404, "missing", {}, None)
        with patch.object(archive, "_metadata", side_effect=[missing, release]):
            # The fallback repository must match the URLs returned by metadata.
            with self.assertRaises(ValueError):
                archive.plan(self.day, self.cache)
        self.assertFalse((self.directory / "manifest.json").exists())
        release["assets"][0]["browser_download_url"] = "https://example.invalid/file"
        with patch.object(archive, "_metadata", return_value=release):
            with self.assertRaises(ValueError):
                archive.plan(self.day, self.cache)
        self.assertFalse((self.directory / "manifest.json").exists())

    def test_source_fallback_records_selected_release(self):
        release = self.release([b"abc"], split=False)
        old_tag = self.tag
        new_tag = old_tag.replace("prod-0", "prod-1")
        release["tag_name"] = new_tag
        asset = release["assets"][0]
        asset["name"] = asset["name"].replace(old_tag, new_tag)
        asset["browser_download_url"] = asset["browser_download_url"].replace(old_tag, new_tag)
        missing = HTTPError("https://example.invalid", 404, "missing", {}, None)
        with patch.object(archive, "_metadata", side_effect=[missing, missing, release]) as metadata:
            plan = archive.plan(self.day, self.cache)
        self.assertIn("prod-1", plan["url"])
        self.assertEqual(metadata.call_args.args, (self.repo, new_tag))

    def test_rate_limit_is_reported_without_saving_plan(self):
        denied = HTTPError(
            "https://example.invalid", 403, "rate limited", {"X-RateLimit-Reset": "1234"}, None
        )
        with patch.object(archive, "_metadata", side_effect=denied):
            with self.assertRaisesRegex(ValueError, "1234"):
                archive.plan(self.day, self.cache)
        self.assertFalse((self.directory / "manifest.json").exists())

    def test_symlink_cannot_redirect_cache_writes(self):
        plan = self.plan([b"abc"], split=False)
        target = self.directory / plan["parts"][0]["name"]
        try:
            target.symlink_to(self.cache / "outside")
        except OSError:
            self.skipTest("symlinks unavailable")
        with self.assertRaises(ValueError):
            archive.fetch(plan, self.cache)


if __name__ == "__main__":
    unittest.main()
