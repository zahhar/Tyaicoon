# SPDX-License-Identifier: GPL-3.0-or-later
"""Validate scene structure, content hashes and the lossless tile split."""

import hashlib
import json
import math
from pathlib import Path

from shapely.geometry import shape

from .scene_tiles import FEATURE_SECTIONS, reassemble


def validate_scene(scene):
    if scene.get("version") != 1:
        raise ValueError("Expected a version 1 scene")
    for section in FEATURE_SECTIONS:
        features = scene.get(section, {}).get("features", [])
        ids = set()
        for f in features:
            if not f.get("id") or f["id"] in ids:
                raise ValueError(f"Missing or duplicate feature ID in {section}: {f.get('id')}")
            ids.add(f["id"])
            geom = shape(f["geometry"])
            if geom.is_empty or not geom.is_valid or any(not math.isfinite(x) for x in geom.bounds):
                raise ValueError(f"Invalid geometry for {f['id']}")
            if section == "buildings":
                p = f["properties"]
                if geom.geom_type not in {"Polygon", "MultiPolygon"} or not 0 < p["height_m"] < math.inf:
                    raise ValueError(f"Invalid building {f['id']}")
                if (
                    p["height_status"] not in {"Observed", "Estimated", "Derived", "Synthetic"}
                    or not p["height_method"]
                ):
                    raise ValueError(f"Missing height evidence for {f['id']}")
    json.dumps(scene, allow_nan=False)


def checked_file(directory, name, sha=None):
    if not name or Path(name).name != name or not name.endswith(".json"):
        raise ValueError(f"Invalid bundle filename: {name}")
    path = Path(directory) / name
    if path.is_symlink():
        raise ValueError(f"Unexpected symlink: {name}")
    raw = path.read_bytes()
    actual = hashlib.sha256(raw).hexdigest()
    if (sha is not None and actual != sha) or (sha is None and not name.endswith(f"-{actual[:16]}.json")):
        raise ValueError(f"Checksum mismatch: {name}")
    return json.loads(raw)


def verify(directory, original=None):
    directory = Path(directory)
    data = json.loads((directory / "scene.json").read_text())
    verify_manifest(directory, data, original)


def verify_manifest(directory, data, original=None, *, check_facts=True):
    for key in ("trafficNetwork", "liveTransit", "railService", "transitJunctions", "transitSetbacks"):
        if ref := data.get(key):
            checked_file(directory, ref["file"], ref.get("sha256"))
    if data["version"] == 1:
        if original is not None:
            raise ValueError("--against requires a tiled bundle")
        validate_scene(data)
        receipt = directory / "sources.json"
        if receipt.exists():
            checked_file(directory, "scene.json", json.loads(receipt.read_text())["scene_sha256"])
        return
    if data.get("version") != 3 or not data.get("tiles"):
        raise ValueError("Expected a non-empty version 3 tile manifest")
    if check_facts and data.get("facts"):
        from .district_facts import check_files

        check_files(directory, data)
    cells = set()
    for tile in data["tiles"]:
        cell = tile["column"], tile["row"]
        if cell in cells:
            raise ValueError(f"Duplicate tile {cell}")
        cells.add(cell)
        for key in ("file", "props"):
            checked_file(directory, tile[key])
    if data.get("unplaced"):
        checked_file(directory, data["unplaced"]["file"])
    if original is not None:
        validate_scene(original)
        _, sections, architecture = reassemble(directory)
        for name in FEATURE_SECTIONS:
            expected = {f["id"]: f for f in original.get(name, {}).get("features", [])}
            if sections[name] != expected:
                raise ValueError(f"Tile round trip changed {name}")
        if architecture != {r["target"]: r for r in original.get("architecture", [])}:
            raise ValueError("Tile round trip changed architecture")
