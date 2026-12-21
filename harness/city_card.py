# SPDX-License-Identifier: GPL-3.0-or-later
"""Export public city travel metadata alongside an offline game build."""

import json
import math
import re
import subprocess
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from .context import ROOT, write_bytes
from .scene_tiles import resolve_scene

TRAVEL_KEYS = {"id", "name", "play", "airports", "gateways", "preview", "credits"}
COMMON_KEYS = {"id", "name", "play"}
CITY_ID = r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*"
HOST_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
HOST_TLD = r"[a-z]{2,63}"
UNSAFE_TEXT = re.compile(r"[\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ud800-\udfff]")
MAX_INDEX_BYTES = 2_000_000
MAX_CARD_BYTES = 65_536
MIN_RUNWAY_LENGTH_M = 1800
MIN_RUNWAY_WIDTH_M = 30
AIRPORT_REACH_M = 10_000


def _object(value, required, optional, label):
    if not isinstance(value, dict) or not required <= value.keys() or value.keys() - required - optional:
        raise ValueError(f"Invalid {label} fields")
    return value


def _pattern(value, pattern, label):
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        raise ValueError(f"Invalid {label}: {value!r}")


def _text(value, length, label, *, allow_empty=False):
    if (not isinstance(value, str) or len(value) > length or (not allow_empty and not value.strip())
            or UNSAFE_TEXT.search(value)):
        raise ValueError(f"Invalid {label}: expected text up to {length} characters")


def _url(value, label, *, play=False):
    _text(value, 2048, label)
    if not re.fullmatch(r"https://[\x21-\x7e]+", value) or "\\" in value:
        raise ValueError(f"{label} must be a public HTTPS URL")
    url = urlsplit(value)
    host = url.netloc
    if (len(host) > 253 or not re.fullmatch(rf"(?:{HOST_LABEL}\.)+{HOST_TLD}", host)
            or host.endswith((".localhost", ".local", ".internal", ".home.arpa"))
            or any(part.startswith("xn--") for part in host.split("."))):
        raise ValueError(f"{label} must use a lowercase public hostname without a port or user info")
    if play and (not re.fullmatch(r"/(?:[A-Za-z0-9._~-]+/)*", url.path)
                 or {".", ".."}.intersection(url.path.split("/"))
                 or value != f"https://{host}{url.path}"):
        raise ValueError(f"{label} must be a canonical URL ending in / without a query or fragment")


def _airport(value, label):
    _object(value, {"icao", "name", "lon", "lat"}, {"iata"}, label)
    _pattern(value["icao"], r"[A-Z]{4}", f"{label}.icao")
    _text(value["name"], 100, f"{label}.name")
    for key, limit in (("lon", 180), ("lat", 90)):
        coordinate = value[key]
        if type(coordinate) not in (int, float) or not -limit <= coordinate <= limit:
            raise ValueError(f"{label}.{key} must be a number from {-limit} to {limit}")
    if "iata" in value:
        _pattern(value["iata"], r"[A-Z]{3}", f"{label}.iata")


def validate_card(card):
    label = "City card"
    if not isinstance(card, dict) or type(card.get("version")) is not int or card["version"] not in (1, 2):
        raise ValueError(f"{label}.version must be 1 or 2")
    version = card["version"]
    optional = {"preview", "credits"} | ({"airports", "gateways"} if version == 2 else set())
    required = COMMON_KEYS | {"engine", "version"} | ({"airports"} if version == 1 else set())
    _object(card, required, optional, label)
    _text(card["id"], 48, "city ID")
    _pattern(card["id"], CITY_ID, "city ID")
    label = f"City {card['id']}"
    _text(card["name"], 80, f"{label}.name")
    _url(card["play"], f"{label}.play", play=True)
    _pattern(card["engine"], r"[a-f0-9]{7,40}", f"{label}.engine")
    airports = card.get("airports", [])
    gateways = card.get("gateways", [])
    minimum = 1 if version == 1 else 0
    if not isinstance(airports, list) or not minimum <= len(airports) <= 32:
        raise ValueError(f"{label}.airports must contain {minimum} to 32 airports")
    if not isinstance(gateways, list) or len(gateways) > 128:
        raise ValueError(f"{label}.gateways must contain up to 128 gateways")
    if not airports and not gateways:
        raise ValueError(f"{label} needs at least one airport or gateway")
    codes = set()
    for number, airport in enumerate(airports, 1):
        _airport(airport, f"{label} airport {number}")
        code = airport["icao"]
        if code in codes:
            raise ValueError(f"{label} repeats airport {code}")
        codes.add(code)
    codes = set()
    for number, gateway in enumerate(gateways, 1):
        item = f"{label} gateway {number}"
        _object(gateway, {"mode", "code", "name", "lat", "lon"}, set(), item)
        if gateway["mode"] not in ("train", "bus", "ship"):
            raise ValueError(f"Invalid {item}.mode")
        _text(gateway["code"], 24, f"{item}.code")
        _pattern(gateway["code"], r"[A-Z0-9]+(?:-[A-Z0-9]+)*", f"{item}.code")
        _text(gateway["name"], 100, f"{item}.name")
        for key, limit in (("lon", 180), ("lat", 90)):
            coordinate = gateway[key]
            if type(coordinate) not in (int, float) or not -limit <= coordinate <= limit:
                raise ValueError(f"{item}.{key} must be a number from {-limit} to {limit}")
        key = (gateway["mode"], gateway["code"])
        if key in codes:
            raise ValueError(f"{label} repeats gateway {key}")
        codes.add(key)
    if "preview" in card:
        _url(card["preview"], f"{label}.preview")
    if "credits" in card:
        _text(card["credits"], 240, f"{label}.credits", allow_empty=True)


def snapshot(index, card):
    _object(index, {"version", "cities"}, {"checkedAt"}, "Registry index")
    if type(index["version"]) is not int or index["version"] not in (1, 2):
        raise ValueError("Registry index.version must be 1 or 2")
    if not isinstance(index["cities"], list) or len(index["cities"]) > 1000:
        raise ValueError("Registry index.cities must be a list of at most 1,000 cities")
    ids, urls = set(), set()
    for entry in index["cities"]:
        validate_card(entry)
        if index["version"] == 1 and entry["version"] != 1:
            raise ValueError("Registry index v1 requires v1 cards")
        city, play = entry["id"], entry["play"]
        if city in ids:
            raise ValueError(f"Registry index repeats city {city}")
        if play in urls or (play == card["play"] and city != card["id"]):
            raise ValueError(f"Registry index repeats play URL {play}")
        ids.add(city)
        urls.add(play)
    result = {"version": index["version"], "cities": sorted(index["cities"], key=lambda entry: entry["id"])}
    if "checkedAt" in index:
        checked = index["checkedAt"]
        _pattern(checked, r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z",
                 "registry checkedAt")
        datetime.fromisoformat(checked)
        result["checkedAt"] = checked
    return result


def _check_scene(scene, airports):
    if not isinstance(scene, dict) or type(scene.get("version")) is not int or scene["version"] not in (1, 3):
        raise ValueError("Expected a version 1 scene or version 3 scene manifest")
    if not airports:
        return
    network = scene.get("airfield_network") or {}
    fields = network.get("airfields", []) if isinstance(network, dict) else None
    if not isinstance(fields, list):
        raise ValueError("Scene airfield_network.airfields must be a list")
    # Both network representations carry the ID and list of runways directly.
    coordinates = network.get("origin")
    frame = None
    if _pair(coordinates) and -180 <= coordinates[0] <= 180 and -90 <= coordinates[1] <= 90:
        from .geo import LocalFrame

        frame = LocalFrame(coordinates)
    for airport in airports:
        code = airport["icao"]
        ends = [threshold for field in fields if isinstance(field, dict) and field.get("id") == code
                for threshold in _runway_thresholds(field)]
        if not ends:
            raise ValueError(f"Scene has no A320-capable runway end for {code}")
        if frame is not None:
            # Keep card coordinates close to the runway while allowing a terminal or airport centre.
            lon = frame.lon0 + (airport["lon"] - frame.lon0 + 180) % 360 - 180
            position = frame.project(lon, airport["lat"])
            if all(math.dist(position, end) > AIRPORT_REACH_M for end in ends):
                raise ValueError(f"{code} coordinates are more than 10 km from its supported runway ends")


def _number(value):
    # Range checks also reject NaN and infinity without coercing unbounded JSON integers into floats.
    return type(value) in (int, float) and -math.inf < value < math.inf


def _pair(value):
    return isinstance(value, list) and len(value) == 2 and all(_number(part) for part in value)


def _runway_thresholds(field):
    runways = field.get("runways")
    if not isinstance(runways, list):
        return
    for runway in runways:
        if not isinstance(runway, dict):
            continue
        length, width, ends = runway.get("length_m"), runway.get("width_m"), runway.get("ends")
        if not (_number(length) and _number(width) and width >= MIN_RUNWAY_WIDTH_M and isinstance(ends, list)):
            continue
        for end in ends:
            if not isinstance(end, dict):
                continue
            threshold, heading = end.get("threshold"), end.get("heading_deg")
            displaced = end.get("displaced_m", 0)
            if (_pair(threshold) and _number(heading) and _number(displaced) and displaced >= 0
                    and length - displaced >= MIN_RUNWAY_LENGTH_M):
                yield threshold


def _read_index(path):
    with path.open("rb") as stream:
        contents = stream.read(MAX_INDEX_BYTES + 1)
    if len(contents) > MAX_INDEX_BYTES:
        raise ValueError("Registry index exceeds 2,000,000 bytes")
    return json.loads(contents)


def _engine_revision():
    result = subprocess.run(["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True)
    if result.returncode:
        raise ValueError("Engine Git revision unavailable. Supply the deployed revision with --engine.")
    return result.stdout.strip()


def register(commands):
    parser = commands.add_parser("city-card", help="Export opt-in travel metadata for a city site.")
    parser.add_argument("config", type=Path, help="City JSON configuration with a travel block.")
    parser.add_argument("--scene", required=True, help="Deployed scene JSON or its containing folder.")
    parser.add_argument("--out", type=Path, required=True, help="Built site directory next to the play page.")
    parser.add_argument("--index", type=Path, required=True, help="Local copy of the public registry index.json.")
    parser.add_argument("--entry", type=Path, help="Directory for the optional <city-id>.json registry entry.")
    parser.add_argument("--engine", help="Deployed engine Git revision (defaults to this checkout's HEAD).")


def command(args):
    config = json.loads(args.config.read_text())
    if not isinstance(config, dict) or "travel" not in config:
        raise ValueError("City configuration needs a travel block to export a card")
    travel = _object(config["travel"], COMMON_KEYS, TRAVEL_KEYS - COMMON_KEYS, "travel")
    revision = _engine_revision() if args.engine is None else args.engine
    card = {"version": 2 if "gateways" in travel else 1, **travel, "engine": revision}
    validate_card(card)
    scene_path = resolve_scene(args.scene)
    _check_scene(json.loads(scene_path.read_text()), card.get("airports", []))
    cities = snapshot(_read_index(args.index), card)
    extended = card["version"] == 2 or cities["version"] == 2
    legacy = {**cities, "version": 1, "cities": [
        {key: value for key, value in entry.items() if key != "gateways"} | {"version": 1}
        for entry in cities["cities"] if entry.get("airports")
    ]}

    def encode(value):
        return (json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n").encode()

    hosted = encode(card)
    if len(hosted) > MAX_CARD_BYTES:
        raise ValueError("City card exceeds 65,536 bytes")
    payload = encode(legacy)
    modern = encode({**cities, "version": 2})
    if extended and len(modern) > MAX_INDEX_BYTES:
        raise ValueError("Registry snapshot exceeds 2,000,000 bytes")
    if len(payload) > MAX_INDEX_BYTES:
        raise ValueError("Registry snapshot exceeds 2,000,000 bytes")

    files = [(args.out / "city.json", hosted), (args.out / "cities.json", payload)]
    if extended:
        files.append((args.out / "index-v2.json", modern))
    if args.entry is not None:
        files.append((args.entry / f"{card['id']}.json", hosted))
    inputs = {path.resolve() for path in (args.config, scene_path, args.index)}
    targets = {path.resolve() for path, _ in files}
    if len(targets) != len(files) or targets & inputs:
        raise ValueError("Choose separate paths for the source files, site data and registry entry")
    for path, value in files:
        write_bytes(path, value)
        print(f"Wrote {path}")
