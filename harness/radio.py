# SPDX-License-Identifier: GPL-3.0-or-later
"""The `radio` profile key: the local radio stations of a city, which the game's radio button steps through (docs/BUILD.md).

    "radio": {"stations": [{"name": "Radio Munot", "url": "https://munot.example/live.mp3",
                            "alternates": ["https://backup.example/live.mp3"], "aliases": ["munot-fm"],
                            "homepage": "https://munot.example/"}]}

The page plays each station's own stream; no audio file is served by the game and the profile names none. Only http(s) URLs
are accepted, https ones are expected for a page served over https. `alternates` are other URLs of the same station, tried in
order when the first one fails. `aliases` are further names the address can use: the game starts a station named in `?radio=NAME`
(the name without "Radio", an alias, or `local-N`; `?radio=winter` is the Christmas radio, `?radio=off` keeps the page silent), and
`?theme=winter` switches the winter theme on, so a link can start the scene with both. A city with a `christmas.stations` list also has a Christmas radio channel in the same button.
Choose stations that are really local (a station of the canton or the town, not a national or a neighbouring region's), check
that each stream answers with an audio content type (`curl -sIL URL`) and record where the station's coverage is stated.
"""

from urllib.parse import urlparse

MAX_STATIONS = 8


def text(value, where):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{where} must be a non-empty string")
    return value.strip()


def web_url(value, where):
    value = text(value, where)
    parsed = urlparse(value)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        raise ValueError(f"{where} must be an http(s) URL, got {value!r}")
    return value


def station(item, where, allowed=("name", "url", "homepage")):
    if not isinstance(item, dict):
        raise ValueError(f"{where} must be an object")
    extra = set(item) - set(allowed)
    if extra:
        raise ValueError(f"{where}: unknown keys {sorted(extra)}")
    entry = dict(name=text(item.get("name"), f"{where}.name"), url=web_url(item.get("url"), f"{where}.url"))
    if "homepage" in item:
        entry["homepage"] = web_url(item["homepage"], f"{where}.homepage")
    if "alternates" in item:
        if not isinstance(item["alternates"], list):
            raise ValueError(f"{where}.alternates must be a list of URLs")
        entry["alternates"] = [web_url(u, f"{where}.alternates[{i}]") for i, u in enumerate(item["alternates"])]
    if "aliases" in item:
        aliases = item["aliases"]
        if not isinstance(aliases, list) or not all(isinstance(a, str) and a.strip() for a in aliases):
            raise ValueError(f"{where}.aliases must be a list of names")
        entry["aliases"] = [a.strip() for a in aliases]
    return entry


def compile_radio(spec):
    """The scene's `radio` section from the profile value."""
    if not isinstance(spec, dict):
        raise ValueError("radio must be an object with stations")
    unknown = set(spec) - {"stations"}
    if unknown:
        raise ValueError(f"radio: unknown keys {sorted(unknown)}")
    stations = [station(item, f"radio.stations[{i}]", ("name", "url", "homepage", "alternates", "aliases")) for i, item in enumerate(spec.get("stations", []))]
    if len(stations) > MAX_STATIONS:
        raise ValueError(f"radio.stations: at most {MAX_STATIONS}")
    return dict(version=1, stations=stations)
