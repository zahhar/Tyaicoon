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
`greeting`: the season's greeting card the game shows in the top-left corner when the winter theme is on (closed for good until
the page is loaded again): `{"title": "…", "text": ["paragraph", …], "footer": {"text": "… jetzt auf {link}.", "link": {"label": "…",
"url": "https://…"}}, "lang": "de"}`. The words are the city's own; `text` may be one string, the footer is shown italic and the
link (https only) opens in a new tab. Without it there is no card.
`places`: where the fictional decorations stand (a tree, a market of stalls around a tree, an ice rink with skating children, a tower
wrapped in lights `{"kind": "tower_lights", "width_m": 11.4, "depth_m": 10.9, "height_m": 31, "roof_m": 40}` at the tower's centre, people at a
winter chore `{"kind": "folk", "activity": "shovel" | "snowman" | "carol"}`), as longitude and
latitude inside the district. The game moves each place to the nearest free spot (outside buildings and carriageways) and
leaves it out when there is none; `"exact": true` keeps a place where it is (a tree or a market in the middle of a roundabout). Without `places` the mode still lights the streets.
"""

from .radio import station, web_url

KINDS = {"tree", "market", "rink", "tower_lights", "folk"}
ACTIVITIES = {"shovel", "snowman", "carol"}
LIMITS = dict(stations=8, places=24)


def compile_christmas(spec, bbox=None):
    """The scene's `christmas` section from the profile value; validated, with unknown keys rejected."""
    if not isinstance(spec, dict):
        raise ValueError("christmas must be an object with stations and places")
    unknown = set(spec) - {"stations", "places", "greeting"}
    if unknown:
        raise ValueError(f"christmas: unknown keys {sorted(unknown)}")
    stations = [station(item, f"christmas.stations[{i}]") for i, item in enumerate(spec.get("stations", []))]
    places = []
    for number, place in enumerate(spec.get("places", [])):
        where = f"christmas.places[{number}]"
        if not isinstance(place, dict):
            raise ValueError(f"{where} must be an object")
        if place.get("kind") not in KINDS:
            raise ValueError(f"{where}: kind must be one of {sorted(KINDS)}")
        extra = set(place) - {"kind", "lon", "lat", "name", "height_m", "radius_m", "depth_m", "count", "width_m", "roof_m", "activity", "exact"}
        if extra:
            raise ValueError(f"{where}: unknown keys {sorted(extra)}")
        try:
            lon, lat = float(place["lon"]), float(place["lat"])
        except (KeyError, TypeError, ValueError):
            raise ValueError(f"{where}: lon and lat are required numbers") from None
        if bbox is not None and not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
            raise ValueError(f"{where}: ({lon}, {lat}) lies outside the district")
        entry = dict(place, lon=lon, lat=lat)
        if "exact" in place and not isinstance(place["exact"], bool):
            raise ValueError(f"{where}: exact must be true or false")
        if place["kind"] == "folk" and place.get("activity") not in ACTIVITIES:
            raise ValueError(f"{where}: a folk place needs an activity, one of {sorted(ACTIVITIES)}")
        for key in ("height_m", "radius_m", "depth_m", "width_m", "roof_m"):
            if key in entry:
                value = float(entry[key])
                if not 0.5 <= value <= 90:
                    raise ValueError(f"{where}: {key} must be between 0.5 and 90")
                entry[key] = value
        if "count" in entry:
            entry["count"] = int(entry["count"])
            if not 1 <= entry["count"] <= 24:
                raise ValueError(f"{where}: count must be between 1 and 24")
        places.append(entry)
    for key, limit in LIMITS.items():
        if len({"stations": stations, "places": places}[key]) > limit:
            raise ValueError(f"christmas.{key}: at most {limit}")
    section = dict(version=1, stations=stations, places=places)
    if "greeting" in spec:
        section["greeting"] = compile_greeting(spec["greeting"])
    return section


def _words(value, where, limit):
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{where} must be a non-empty string")
    if len(value) > limit:
        raise ValueError(f"{where}: at most {limit} characters")
    return value.strip()


def compile_greeting(spec):
    """The greeting card of the winter theme: a title, up to three paragraphs and a closing line with an https link."""
    where = "christmas.greeting"
    if not isinstance(spec, dict):
        raise ValueError(f"{where} must be an object")
    extra = set(spec) - {"title", "text", "footer", "lang"}
    if extra:
        raise ValueError(f"{where}: unknown keys {sorted(extra)}")
    entry = dict(title=_words(spec.get("title"), f"{where}.title", 120))
    text = spec.get("text", [])
    paragraphs = [text] if isinstance(text, str) else text
    if not isinstance(paragraphs, list) or len(paragraphs) > 3:
        raise ValueError(f"{where}.text must be a string or a list of at most 3 paragraphs")
    entry["text"] = [_words(p, f"{where}.text[{i}]", 600) for i, p in enumerate(paragraphs)]
    if "footer" in spec:
        footer = spec["footer"]
        if not isinstance(footer, dict) or set(footer) - {"text", "link"}:
            raise ValueError(f"{where}.footer must be an object with text and link")
        entry["footer"] = dict(text=_words(footer.get("text"), f"{where}.footer.text", 240))
        if "link" in footer:
            link = footer["link"]
            if not isinstance(link, dict) or set(link) - {"label", "url"}:
                raise ValueError(f"{where}.footer.link must be an object with label and url")
            url = web_url(link.get("url"), f"{where}.footer.link.url")
            if not url.startswith("https://"):
                raise ValueError(f"{where}.footer.link.url must be an https URL")
            entry["footer"]["link"] = dict(label=_words(link.get("label"), f"{where}.footer.link.label", 80), url=url)
    if "lang" in spec:
        entry["lang"] = _words(spec["lang"], f"{where}.lang", 8)
    return entry
