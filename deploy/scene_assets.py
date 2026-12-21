# SPDX-License-Identifier: GPL-3.0-or-later
"""Scene archives kept outside git, pinned by deploy/scene.lock.json.

The lock names each archive the site serves (the tiled scene today; massing and far-traffic as their own archives
later), with its size, SHA-256 and the folder of game/dist it unpacks into. The deploy fetches every archive, checks
size and hash, and unpacks it; any mismatch or missing archive stops the deploy before anything is published.

  python3 deploy/scene_assets.py lock <archive.zip> --target generated/harbor-tiles [--release scene-2026-12-12]
      record (or replace) the entry for that target; the archive is renamed <stem>-<sha16>.zip beside itself
  python3 deploy/scene_assets.py fetch [--source <base>] [--dest game/dist] [--cache <dir>]
      fetch, verify and unpack every entry. <base> is the lock's source unless given (or SCENE_ASSET_SOURCE):
      gh-release:<owner>/<repo>  `gh release download <release> -p <name>` (the workflow's token, private repos too)
      http(s)://..., file://...  <base>/<name>
      a local directory          <dir>/<name>
  python3 deploy/scene_assets.py verify <archive.zip> [--name <name>]   check one archive against its lock entry
  python3 deploy/scene_assets.py pack-folder <folder> <archive.zip>      a deterministic archive of a folder (massing)
"""

import argparse
import gzip
import re
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path, PurePosixPath
from urllib.request import Request, urlopen
from zipfile import ZipFile

ROOT = Path(__file__).absolute().parents[1]
LOCK = ROOT / "deploy" / "scene.lock.json"


def sha256_of(path):
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def read_lock(path=LOCK):
    lock = json.loads(Path(path).read_text())
    if lock.get("version") != 1 or not isinstance(lock.get("assets"), list):
        raise ValueError(f"Not a version 1 scene lock: {path}")
    targets = [entry["target"] for entry in lock["assets"]]
    if len(targets) != len(set(targets)):
        raise ValueError("Two lock entries unpack into the same folder")
    for entry in lock["assets"]:
        target = PurePosixPath(entry["target"])
        if target.is_absolute() or ".." in target.parts or not str(target).startswith("generated/"):
            raise ValueError(f"Unexpected target folder: {entry['target']}")
        if len(entry["sha256"]) != 64 or entry["name"] != f"{Path(entry['name']).stem.rsplit('-', 1)[0]}-{entry['sha256'][:16]}.zip":
            raise ValueError(f"Archive name does not carry its hash: {entry['name']}")
    return lock


def write_lock(lock, path=LOCK):
    lock["assets"].sort(key=lambda entry: entry["target"])
    Path(path).write_text(json.dumps(lock, indent=2, sort_keys=True) + "\n")


def lock_archive(archive, target, release=None, path=LOCK):
    """Rename the archive to <stem>-<sha16>.zip and record it for `target` in the lock. Returns the entry."""
    archive = Path(archive)
    checksum = sha256_of(archive)
    stem = archive.stem
    if len(stem) > 17 and stem[-17] == "-" and all(c in "0123456789abcdef" for c in stem[-16:]):
        stem = stem[:-17]
    named = archive.with_name(f"{stem}-{checksum[:16]}.zip")
    if named != archive:
        archive.replace(named)
    lock = read_lock(path) if Path(path).exists() else {"version": 1, "release": release, "source": None, "assets": []}
    if release:
        lock["release"] = release
    lock["assets"] = [entry for entry in lock["assets"] if entry["target"] != target]
    entry = {"name": named.name, "target": target, "bytes": named.stat().st_size, "sha256": checksum}
    lock["assets"].append(entry)
    write_lock(lock, path)
    return entry, named


def verify(archive, entry):
    size = Path(archive).stat().st_size
    if size != entry["bytes"]:
        raise ValueError(f"{entry['name']}: {size} bytes, the lock says {entry['bytes']}")
    checksum = sha256_of(archive)
    if checksum != entry["sha256"]:
        raise ValueError(f"{entry['name']}: SHA-256 {checksum[:16]}…, the lock says {entry['sha256'][:16]}…")


def download(source, release, name, into):
    """Put the archive `name` at `into` (a file path) from `source`."""
    if source.startswith("gh-release:"):
        repo = source.split(":", 1)[1]
        if not release:
            raise ValueError("The lock names no release for a gh-release source")
        subprocess.run(["gh", "release", "download", release, "--repo", repo, "--pattern", name,
                        "--dir", str(into.parent), "--clobber"], check=True)
        if not into.exists():
            raise FileNotFoundError(f"{name} is not an asset of release {release}")
        return
    if source.startswith(("http://", "https://", "file://")):
        request = Request(source.rstrip("/") + "/" + name, headers={"User-Agent": "Tyaicoon-SceneFetch/1.0"})
        with urlopen(request, timeout=120) as response, open(into, "wb") as handle:
            shutil.copyfileobj(response, handle)
        return
    path = Path(source) / name
    if not path.is_file():
        raise FileNotFoundError(f"{name} is not in {source}")
    shutil.copyfile(path, into)


def unpack(archive, folder):
    folder.mkdir(parents=True, exist_ok=True)
    root = folder.resolve()
    with ZipFile(archive) as zip_file:
        if len(set(zip_file.namelist())) != len(zip_file.namelist()):
            raise ValueError("Duplicate archive entry")
        for info in zip_file.infolist():
            if ".." in PurePosixPath(info.filename).parts or "\\" in info.filename:
                raise ValueError(f"Archive entry escapes its folder: {info.filename}")
            destination = (folder / info.filename).resolve()
            if not str(destination).startswith(str(root) + os.sep):
                raise ValueError(f"Archive entry escapes its folder: {info.filename}")
        zip_file.extractall(folder)


def fetch(source=None, dest=ROOT / "game" / "dist", cache=None, lock_path=LOCK):
    lock = read_lock(lock_path)
    source = source or os.environ.get("SCENE_ASSET_SOURCE") or lock.get("source")
    if not source:
        raise ValueError("No archive source: set it in the lock, SCENE_ASSET_SOURCE or --source")
    with tempfile.TemporaryDirectory() as temp:
        for entry in lock["assets"]:
            cached = Path(cache) / entry["name"] if cache else None
            archive = Path(temp) / entry["name"]
            if cached and cached.is_file():
                shutil.copyfile(cached, archive)
            else:
                download(source, lock.get("release"), entry["name"], archive)
            verify(archive, entry)
            if cache:
                Path(cache).mkdir(parents=True, exist_ok=True)
                shutil.copyfile(archive, Path(cache) / entry["name"])
            unpack(archive, Path(dest) / entry["target"])
            print(f"{entry['name']}: {entry['bytes']} bytes, SHA-256 verified, unpacked into {entry['target']}")


def pack_folder(folder, archive):
    """A folder (the massing bundle, for one) as a deterministic archive: sorted names, fixed times and modes."""
    from zipfile import ZIP_DEFLATED, ZipInfo
    folder, archive = Path(folder), Path(archive)
    archive.parent.mkdir(parents=True, exist_ok=True)
    with ZipFile(archive, "w") as zip_file:
        for path in sorted(p for p in folder.rglob("*") if p.is_file()):
            info = ZipInfo(path.relative_to(folder).as_posix())
            info.external_attr = 0o100644 << 16
            zip_file.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=6)
    return archive


def flight_day_reference(scene):
    """Return a validated offline schedule reference, or None for an embedded schedule."""
    block = scene.get("flight_day")
    if block is None:
        return None
    if not isinstance(block, dict):
        raise ValueError("Invalid flight-day block")
    if "file" not in block:
        if isinstance(block.get("schedule"), dict) and not any(k in block for k in ("sha256", "bytes")):
            return None
        raise ValueError("Missing flight-day file")
    digest, size = block.get("sha256"), block.get("bytes")
    if (type(block.get("version")) is not int or block["version"] != 1
            or not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest)
            or type(size) is not int or size < 0
            or block["file"] != f"flight-day-{digest[:16]}.json"):
        raise ValueError("Invalid flight-day reference")
    return block


def read_flight_day(folder, scene):
    """Verify the referenced file before a scene is staged or served."""
    ref = flight_day_reference(scene)
    if ref is None:
        return None
    path = Path(folder) / ref["file"]
    if path.is_symlink():
        raise ValueError("Refusing linked flight-day file")
    raw = path.read_bytes()
    if len(raw) != ref["bytes"] or hashlib.sha256(raw).hexdigest() != ref["sha256"]:
        raise ValueError("Flight-day size or hash mismatch")
    try:
        payload = json.loads(raw)
    except (ValueError, UnicodeDecodeError) as error:
        raise ValueError("Invalid flight-day JSON") from error
    if not isinstance(payload, dict) or not isinstance(payload.get("schedule"), dict) or payload["schedule"].get("version") != 1:
        raise ValueError("Invalid flight-day schedule")
    return raw


def startup_assets(folder):
    """Derive a web manifest after archive validation. Leave the source archive and raw table intact."""
    folder = Path(folder)
    path = folder / "scene.json"
    if path.is_symlink():
        raise ValueError("Expected an unpacked scene manifest")
    scene = json.loads(path.read_bytes())
    if scene.get("version") != 3 or scene.get("kind") != "city-tiles":
        raise ValueError("Expected a tiled city")
    read_flight_day(folder, scene)

    # Mirror legendCounts and credit-sources.collect. Keep URL order for duplicate attributions.
    metrics = scene.get("metrics")
    if isinstance(metrics, dict):
        counts, urls = {}, {}
        for record in ([metrics] if "buildings" in metrics else metrics.values()):
            if not isinstance(record, dict):
                continue
            for key, value in (record.get("buildings") or {}).get("height_status_counts", {}).items():
                counts[key] = counts.get(key, 0) + value

        def collect(value):
            if isinstance(value, str):
                for url in re.findall(r'https?://[^\s"<>]+', value):
                    urls[url] = None
            elif isinstance(value, dict):
                for item in value.values():
                    collect(item)
            elif isinstance(value, list):
                for item in value:
                    collect(item)

        collect(metrics)
        scene["metrics"] = {"references": list(urls)}
        if counts:
            scene["metrics"]["buildings"] = {"height_status_counts": counts}

    table = (scene.get("farTraffic") or {}).get("table")
    if table:
        name = table["file"]
        if not re.fullmatch(r"far-traffic-[0-9a-f]{16}\.bin", name) or (folder / name).is_symlink():
            raise ValueError("Invalid traffic table filename")
        raw = (folder / name).read_bytes()
        if len(raw) != table["bytes"] or hashlib.sha256(raw).hexdigest() != table["sha256"]:
            raise ValueError("Traffic table failed verification")
        encoded = gzip.compress(raw, compresslevel=6, mtime=0)
        digest = hashlib.sha256(encoded).hexdigest()
        # Opaque content type avoids transparent decoding by a host or browser.
        target = folder / f"traffic-gzip-{digest[:16]}.bin"
        if target.is_symlink():
            raise ValueError("Refusing linked traffic output")
        target.write_bytes(encoded)
        table["gzip"] = dict(file=target.name, bytes=len(encoded), sha256=digest)
    path.write_text(json.dumps(scene, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n",
                    encoding="utf-8")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)
    startup = commands.add_parser("startup", help="Prepare an unpacked web scene for first load")
    startup.add_argument("folder", type=Path)
    lock = commands.add_parser("lock")
    lock.add_argument("archive", type=Path)
    lock.add_argument("--target", required=True)
    lock.add_argument("--release")
    lock.add_argument("--lock", type=Path, default=LOCK)
    get = commands.add_parser("fetch")
    get.add_argument("--source")
    get.add_argument("--dest", type=Path, default=ROOT / "game" / "dist")
    get.add_argument("--cache", type=Path)
    get.add_argument("--lock", type=Path, default=LOCK)
    folder = commands.add_parser("pack-folder")
    folder.add_argument("folder", type=Path)
    folder.add_argument("archive", type=Path)
    check = commands.add_parser("verify")
    check.add_argument("archive", type=Path)
    check.add_argument("--name")
    check.add_argument("--lock", type=Path, default=LOCK)
    args = parser.parse_args(argv)
    try:
        if args.command == "startup":
            startup_assets(args.folder)
        elif args.command == "lock":
            entry, named = lock_archive(args.archive, args.target, args.release, args.lock)
            print(f"Locked {named.name} ({entry['bytes']} bytes) for {entry['target']}")
        elif args.command == "pack-folder":
            print(f"Packed {pack_folder(args.folder, args.archive)}")
        elif args.command == "fetch":
            fetch(args.source, args.dest, args.cache, args.lock)
        else:
            name = args.name or args.archive.name
            entry = next((e for e in read_lock(args.lock)["assets"] if e["name"] == name), None)
            if not entry:
                raise ValueError(f"{name} is not in the lock")
            verify(args.archive, entry)
            print(f"{name}: matches the lock")
    except (ValueError, FileNotFoundError, subprocess.CalledProcessError, OSError) as error:
        print(f"Scene archive check failed: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
