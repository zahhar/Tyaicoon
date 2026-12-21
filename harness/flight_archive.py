# SPDX-License-Identifier: GPL-3.0-or-later
"""Explicit access to the adsb.lol daily archive. Builds only use open_day offline."""

import contextlib
import datetime
import hashlib
import io
import json
import os
import re
import ssl
import urllib.error
import urllib.request
from pathlib import Path

REPOSITORY = Path(__file__).resolve().parents[1]
API = "https://api.github.com/repos/adsblol/"
WEB = "https://github.com/adsblol/"
CHUNK = 1024 * 1024
SOURCES = ("prod-0", "prod-1", "staging-0")


def _day(day):
    if type(day) is not datetime.date:
        raise ValueError("day must be a datetime.date")
    return day.strftime("%Y.%m.%d")


def _directory(day, cache):
    _day(day)
    root = Path(cache).expanduser().resolve()
    if root.is_relative_to(REPOSITORY) or any((p / ".git").exists() for p in (root, *root.parents)):
        raise ValueError("flight archive cache must be outside the repository")
    directory = root / day.isoformat()
    if directory.is_symlink() or directory.resolve() != directory:
        raise ValueError("unsafe archive cache directory")
    return directory


def _file(directory, name):
    path = directory / name
    if path.is_symlink() or path.resolve().parent != directory:
        raise ValueError("unsafe archive cache file")
    return path


def _tag(day, source="prod-0"):
    return f"v{_day(day)}-planes-readsb-{source}"


def _request(url, headers=None):
    context = ssl.create_default_context()
    if not context.get_ca_certs():
        # Some framework Python installations ship without a system CA bundle.
        import certifi

        context.load_verify_locations(certifi.where())
    request = urllib.request.Request(
        url, headers={"User-Agent": "Tyaicoon-flight-archive/1", **(headers or {})}
    )
    # Never forward a token to release storage, including redirects from the metadata URL.
    token = os.environ.get("GITHUB_TOKEN")
    if url.startswith(API) and token:
        request.add_unredirected_header("Authorization", "Bearer " + token)
    return urllib.request.urlopen(
        request,
        timeout=60,
        context=context,
    )


def _metadata(repo, tag):
    url = f"{API}{repo}/releases/tags/{tag}"
    with _request(url, {"Accept": "application/vnd.github+json"}) as response:
        raw = response.read(8 * CHUNK + 1)
    if len(raw) > 8 * CHUNK:
        raise ValueError("release metadata exceeds size limit")
    return json.loads(raw)


def _validate(data, day):
    repos = ("globe_history", f"globe_history_{day.year}")
    if not isinstance(data, dict) or data.get("date") != day.isoformat():
        raise ValueError("invalid archive manifest date")
    repo = data.get("repo")
    if repo not in repos:
        raise ValueError("invalid archive release URL")
    tags = [_tag(day, source) for source in SOURCES]
    tag = next((t for t in tags if data.get("url") == f"{WEB}{repo}/releases/tag/{t}"), None)
    if tag is None:
        raise ValueError("invalid archive release URL")
    if data.get("license") != "ODbL-1.0":
        raise ValueError("invalid archive licence")
    parts = data.get("parts")
    if not isinstance(parts, list) or not parts or len(parts) > 676:
        raise ValueError("invalid archive parts")
    total = 0
    for i, part in enumerate(parts):
        if not isinstance(part, dict):
            raise ValueError("invalid archive part")
        suffix = "" if len(parts) == 1 else "." + chr(97 + i // 26) + chr(97 + i % 26)
        # A release may contain one split part as well as a single unsplit tar.
        if len(parts) == 1 and part.get("name") == tag + ".tar.aa":
            suffix = ".aa"
        name = tag + ".tar" + suffix
        if part.get("name") != name or part.get("url") != f"{WEB}{repo}/releases/download/{tag}/{name}":
            raise ValueError("invalid archive part name or URL")
        size = part.get("bytes")
        digest = part.get("sha256")
        if (
            type(size) is not int
            or size <= 0
            or (
                digest is not None
                and (not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest))
            )
        ):
            raise ValueError("invalid archive part size or digest")
        total += size
    if type(data.get("bytes")) is not int or data["bytes"] != total:
        raise ValueError("invalid archive total")
    return data


def plan(day, cache):
    """Fetch small release metadata and save a validated plan. Never download data."""
    directory = _directory(day, cache)
    # Reuse the validated plan on resume. A separate size check followed by
    # --fetch should not spend two API requests per day of an eight-week sample.
    if _file(directory, "manifest.json").is_file():
        return _read_manifest(day, directory)
    repos = [f"globe_history_{day.year}", "globe_history"]
    for source, repo in ((source, repo) for source in SOURCES for repo in repos):
        tag = _tag(day, source)
        try:
            release = _metadata(repo, tag)
            break
        except urllib.error.HTTPError as error:
            code, headers = error.code, error.headers
            error.close()
            if code == 404:
                continue
            if code in (403, 429):
                reset = (headers or {}).get("X-RateLimit-Reset", "unknown")
                raise ValueError(f"GitHub API denied metadata request (rate limit reset: {reset})") from error
            raise
    else:
        raise FileNotFoundError(f"No supported release for {day}")
    if not isinstance(release, dict) or release.get("tag_name") != tag:
        raise ValueError("unexpected release tag")
    # GitHub can redirect the unversioned repository to its annual archive.
    for candidate in repos:
        if release.get("html_url") == f"{WEB}{candidate}/releases/tag/{tag}":
            repo = candidate
    assets = release.get("assets", [])
    pattern = re.compile(re.escape(tag) + r"\.tar(?:\.[a-z]{2})?$")
    parts = []
    for asset in assets:
        name = asset.get("name", "")
        if not pattern.fullmatch(name):
            continue
        digest = asset.get("digest")
        if digest is not None:
            if not isinstance(digest, str) or not digest.startswith("sha256:"):
                raise ValueError("unsupported release digest")
            digest = digest[7:].lower()
        parts.append(
            {
                "name": name,
                "url": asset.get("browser_download_url"),
                "bytes": asset.get("size"),
                "sha256": digest,
            }
        )
    parts.sort(key=lambda part: part["name"])
    data = {
        "date": day.isoformat(),
        "repo": repo,
        "license": "ODbL-1.0",
        "url": f"{WEB}{repo}/releases/tag/{tag}",
        "parts": parts,
        "bytes": sum(p["bytes"] for p in parts if type(p["bytes"]) is int),
    }
    _validate(data, day)
    directory.mkdir(parents=True, exist_ok=True)
    target = _file(directory, "manifest.json")
    temporary = _file(directory, "manifest.json.tmp")
    temporary.write_text(json.dumps(data, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    temporary.replace(target)
    return data


def _read_manifest(day, directory):
    path = _file(directory, "manifest.json")
    return _validate(json.loads(path.read_text(encoding="utf-8")), day)


def manifest(day, cache):
    """Read the stored plan and verify all part sizes offline."""
    directory = _directory(day, cache)
    data = _read_manifest(day, directory)
    for part in data["parts"]:
        path = _file(directory, part["name"])
        if not path.is_file() or path.stat().st_size != part["bytes"]:
            raise FileNotFoundError(f"Missing or incomplete archive part {part['name']}")
    return data


def _check_digest(path, digest):
    if digest is None:
        return
    h = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(CHUNK), b""):
            h.update(chunk)
    if h.hexdigest() != digest:
        raise ValueError(f"Archive digest mismatch: {path.name}")


def fetch(manifest_data, cache):
    """Download only the supplied validated plan, resuming each partial part."""
    day = datetime.date.fromisoformat(manifest_data["date"])
    directory = _directory(day, cache)
    data = _validate(manifest_data, day)
    if data != _read_manifest(day, directory):
        raise ValueError("archive plan differs from stored manifest")
    for part in data["parts"]:
        target = _file(directory, part["name"])
        partial = _file(directory, part["name"] + ".part")
        if target.is_file() and target.stat().st_size == part["bytes"]:
            _check_digest(target, part["sha256"])
            continue
        offset = partial.stat().st_size if partial.exists() else 0
        if offset > part["bytes"]:
            raise ValueError(f"Partial archive exceeds expected size: {partial.name}")
        if offset < part["bytes"]:
            headers = {"Range": f"bytes={offset}-"} if offset else {}
            with _request(part["url"], headers) as response:
                status = response.status
                if status == 206:
                    expected = f"bytes {offset}-{part['bytes'] - 1}/{part['bytes']}"
                    if response.headers.get("Content-Range") != expected:
                        raise ValueError("unexpected archive Content-Range")
                elif status == 200:
                    # Servers may ignore Range. Restart rather than append a full file.
                    offset = 0
                else:
                    raise ValueError(f"unexpected archive response {status}")
                length = response.headers.get("Content-Length")
                if length is not None and int(length) != part["bytes"] - offset:
                    raise ValueError("unexpected archive Content-Length")
                with partial.open("ab" if offset else "wb") as dest:
                    while True:
                        chunk = response.read(CHUNK)
                        if not chunk:
                            break
                        offset += len(chunk)
                        if offset > part["bytes"]:
                            raise ValueError("archive exceeds expected size")
                        dest.write(chunk)
        if partial.stat().st_size != part["bytes"]:
            raise IOError(f"Incomplete archive part: {partial.name}")
        try:
            _check_digest(partial, part["sha256"])
        except ValueError:
            partial.unlink()
            raise
        partial.replace(target)
    return manifest(day, cache)


class _Joined(io.RawIOBase):
    def __init__(self, paths):
        super().__init__()
        self.paths = iter(paths)
        self.current = None

    def readable(self):
        return True

    def readinto(self, buffer):
        while True:
            if self.current is None:
                path = next(self.paths, None)
                if path is None:
                    return 0
                self.current = path.open("rb")
            size = self.current.readinto(buffer)
            if size:
                return size
            self.current.close()
            self.current = None

    def close(self):
        if self.current is not None:
            self.current.close()
            self.current = None
        super().close()


@contextlib.contextmanager
def open_day(day, cache):
    """Yield the concatenated cached tar stream for tarfile.open(mode='r|*')."""
    data = manifest(day, cache)
    directory = _directory(day, cache)
    paths = [_file(directory, part["name"]) for part in data["parts"]]
    with io.BufferedReader(_Joined(paths)) as stream:
        yield stream
