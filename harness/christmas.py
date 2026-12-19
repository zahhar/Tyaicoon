# SPDX-License-Identifier: GPL-3.0-or-later
"""The `christmas` profile key: what Christmas mode of the game needs to know about a city (docs/BUILD.md).

Christmas mode itself is generic: snow, ice, a winter light and strings of lights across the streets come from the
loaded tiles. Two things belong to the city and are given here:

    "christmas": {
      "stations": [{"name": "1000 Weihnachten", "url": "https://stream.laut.fm/1000weihnachten", "homepage": "https://laut.fm/1000weihnachten"}],
      "places":   [{"kind": "tree", "lon": 8.6334, "lat": 47.6971, "name": "Fronwagplatz", "height_m": 9},
                   {"kind": "market", "lon": 8.6334, "lat": 47.6955, "radius_m": 14, "count": 10},
                   {"kind": "rink", "lon": 8.6362, "lat": 47.6955, "radius_m": 11, "depth_m": 6.5}]}

`stations`: live internet radio streams in order of preference. The page plays the broadcaster's own stream; no music
file is served by the game, and the profile names no file. Only http(s) URLs are accepted, and https ones are expected
for a page served over https. When a stream fails, the next one is tried.
`places`: where the fictional decorations stand (a tree, a market of stalls around a tree, an ice rink), as longitude and
latitude inside the district. The game moves each place to the nearest free spot (outside buildings and carriageways) and
leaves it out when there is none. Without `places` the mode still lights the streets.
"""

from urllib.parse import urlparse

KINDS = {"tree", "market", "rink"}
LIMITS = dict(stations=8, places=24)


def _text(value, where):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{where} must be a non-empty string")
    return value.strip()


def _url(value, where):
    text = _text(value, where)
    parsed = urlparse(text)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(f"{where} must be an http(s) URL, got {text!r}")
    return text


def compile_christmas(spec, bbox=None):
    """The scene's `christmas` section from the profile value; validated, with unknown keys rejected."""
    if not isinstance(spec, dict):
        raise ValueError("christmas must be an object with stations and places")
    unknown = set(spec) - {"stations", "places"}
    if unknown:
        raise ValueError(f"christmas: unknown keys {sorted(unknown)}")
    stations = []
    for number, station in enumerate(spec.get("stations", [])):
        where = f"christmas.stations[{number}]"
        if not isinstance(station, dict):
            raise ValueError(f"{where} must be an object")
        extra = set(station) - {"name", "url", "homepage"}
        if extra:
            raise ValueError(f"{where}: unknown keys {sorted(extra)}")
        entry = dict(name=_text(station.get("name"), f"{where}.name"), url=_url(station.get("url"), f"{where}.url"))
        if "homepage" in station:
            entry["homepage"] = _url(station["homepage"], f"{where}.homepage")
        stations.append(entry)
    places = []
    for number, place in enumerate(spec.get("places", [])):
        where = f"christmas.places[{number}]"
        if not isinstance(place, dict):
            raise ValueError(f"{where} must be an object")
        if place.get("kind") not in KINDS:
            raise ValueError(f"{where}: kind must be one of {sorted(KINDS)}")
        extra = set(place) - {"kind", "lon", "lat", "name", "height_m", "radius_m", "depth_m", "count"}
        if extra:
            raise ValueError(f"{where}: unknown keys {sorted(extra)}")
        try:
            lon, lat = float(place["lon"]), float(place["lat"])
        except (KeyError, TypeError, ValueError):
            raise ValueError(f"{where}: lon and lat are required numbers") from None
        if bbox is not None and not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
            raise ValueError(f"{where}: ({lon}, {lat}) lies outside the district")
        entry = dict(place, lon=lon, lat=lat)
        for key in ("height_m", "radius_m", "depth_m"):
            if key in entry:
                value = float(entry[key])
                if not 0.5 <= value <= 60:
                    raise ValueError(f"{where}: {key} must be between 0.5 and 60")
                entry[key] = value
        if "count" in entry:
            entry["count"] = int(entry["count"])
            if not 1 <= entry["count"] <= 24:
                raise ValueError(f"{where}: count must be between 1 and 24")
        places.append(entry)
    for key, limit in LIMITS.items():
        if len({"stations": stations, "places": places}[key]) > limit:
            raise ValueError(f"christmas.{key}: at most {limit}")
    return dict(version=1, stations=stations, places=places)
