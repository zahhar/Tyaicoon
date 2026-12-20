# SPDX-License-Identifier: GPL-3.0-or-later
"""The `parking` profile key: car parks whose free places the game shows when their building is clicked (docs/BUILD.md).

    "parking": {"endpoint": "https://parking.example.ch/live", "link": "https://parking.example.ch/",
                "houses": [{"key": "herrenacker", "title": "Parkhaus Herrenacker", "lon": 8.6340435, "lat": 47.6943928,
                            "address": "Rheinstrasse 20, 8200 Schaffhausen"}]}

The endpoint answers with a JSON object that has, for each house key, `{"name", "kurzparker": {"kapazitaet", "belegt", "frei",
"belegtProzent", "freiProzent"}}`. The game asks for it only when a visitor clicks one of the houses (never on load), so the answer is as
fresh as the click, and must allow cross-origin reads. `link` is the page every house title links to. Each house stands in the building
at (`lon`, `lat`); that building gets a quiet mark that tells it can be clicked.
"""

from .radio import text, web_url


def compile_parking(spec, bbox=None):
    """The scene's `parking` section from the profile value."""
    if not isinstance(spec, dict):
        raise ValueError("parking must be an object with endpoint and houses")
    extra = set(spec) - {"endpoint", "link", "houses"}
    if extra:
        raise ValueError(f"parking: unknown keys {sorted(extra)}")
    endpoint = web_url(spec.get("endpoint"), "parking.endpoint")
    link = web_url(spec.get("link"), "parking.link")
    for name, url in (("endpoint", endpoint), ("link", link)):
        if not url.startswith("https://"):
            raise ValueError(f"parking.{name} must be an https URL")
    houses = spec.get("houses")
    if not isinstance(houses, list) or not 1 <= len(houses) <= 12:
        raise ValueError("parking.houses must list one to twelve car parks")
    entries, keys = [], set()
    for number, house in enumerate(houses):
        where = f"parking.houses[{number}]"
        if not isinstance(house, dict) or set(house) - {"key", "title", "lon", "lat", "address"}:
            raise ValueError(f"{where} must be an object with key, title, lon, lat and address")
        key = text(house.get("key"), f"{where}.key")
        if key in keys:
            raise ValueError(f"{where}: key {key!r} is used twice")
        keys.add(key)
        try:
            lon, lat = float(house["lon"]), float(house["lat"])
        except (KeyError, TypeError, ValueError):
            raise ValueError(f"{where}: lon and lat are required numbers") from None
        if bbox is not None and not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
            raise ValueError(f"{where}: ({lon}, {lat}) lies outside the district")
        entry = dict(key=key, title=text(house.get("title"), f"{where}.title"), lon=lon, lat=lat)
        if "address" in house:
            entry["address"] = text(house["address"], f"{where}.address")
        entries.append(entry)
    return dict(version=1, endpoint=endpoint, link=link, houses=entries)
