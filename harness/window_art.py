# SPDX-License-Identifier: GPL-3.0-or-later
"""The `window_art` profile key: a word written in the lit windows of a building after dark (docs/BUILD.md).

    "window_art": [{"text": "SH", "lon": 8.6312189, "lat": 47.6990049, "name": "Bleicheplatz"}]

The building is the one at (`lon`, `lat`) (or the nearest within about 15 m); the word goes on its wall that lies nearest to that point, one
letter of three windows by five storeys at a time, centred on the wall. The wall's other windows are dark. The game needs a wall of at least
`4 * len(text) - 1` bays (about 3.2 m each) and five storeys; `min_wall_m` (default 14), `storeys` and `bay_m` adjust the fit.
"""

from .radio import text as _text

LETTERS = set("ABCDEFGHIJKLMNOPQRSTUVWXYZ")


def compile_window_art(spec, bbox=None):
    """The scene's `windowArt` section from the profile value."""
    if not isinstance(spec, list) or not 1 <= len(spec) <= 8:
        raise ValueError("window_art must list one to eight words")
    entries = []
    for number, item in enumerate(spec):
        where = f"window_art[{number}]"
        if not isinstance(item, dict) or set(item) - {"text", "lon", "lat", "name", "min_wall_m", "storeys", "bay_m"}:
            raise ValueError(f"{where} must be an object with text, lon and lat")
        word = _text(item.get("text"), f"{where}.text").upper()
        if not 1 <= len(word) <= 4 or set(word) - LETTERS:
            raise ValueError(f"{where}.text must be one to four letters A-Z")
        try:
            lon, lat = float(item["lon"]), float(item["lat"])
        except (KeyError, TypeError, ValueError):
            raise ValueError(f"{where}: lon and lat are required numbers") from None
        if bbox is not None and not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
            raise ValueError(f"{where}: ({lon}, {lat}) lies outside the district")
        entry = dict(text=word, lon=lon, lat=lat)
        for key, low, high in (("min_wall_m", 4, 200), ("storeys", 5, 30), ("bay_m", 1.5, 8)):
            if key in item:
                value = float(item[key])
                if not low <= value <= high:
                    raise ValueError(f"{where}.{key} must be between {low} and {high}")
                entry[key] = value
        if "name" in item:
            entry["name"] = _text(item["name"], f"{where}.name")
        entries.append(entry)
    return dict(version=1, entries=entries)
