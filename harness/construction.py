# SPDX-License-Identifier: GPL-3.0-or-later
"""The `construction` profile key: the municipal feeds of construction sites, shown in the game as decorated sites (docs/BUILD.md).

    "construction": {"sources": [{"kind": "tiefbau", "url": "https://baustellen.example.ch/rest/data/geojson/Ausfuehrung_Tiefbau"},
                                 {"kind": "hochbau", "url": "https://baustellen.example.ch/rest/data/geojson/Ausfuehrung_Hochbau"}],
                     "link": "https://baustellen.example.ch/"}

Each feed is a GeoJSON FeatureCollection of polygons with `properties.label` and `properties.meta` (`Baubeginn Ca.`, `Bauende Ca.`, `Web`).
The game reads the feeds once when it loads, straight from the browser, so each feed has to allow cross-origin reads. The polygons are
never drawn: a `tiefbau` site (civil engineering) gets an excavation under the surface, an excavator and other earthmoving machines, a `hochbau`
site (building construction) a tower crane, containers, a fence and scaffolding, and both get road signs, flashing lamps and, on weekdays from
8:00 to 17:00, people working. `link` is the page a site links to when its own entry has no web address.
"""

KINDS = {"tiefbau", "hochbau"}


def _https(value, where):
    if not isinstance(value, str) or not value.startswith("https://") or len(value) < 12:
        raise ValueError(f"{where} must be an https URL")
    return value


def compile_construction(spec):
    """The scene's `construction` section from the profile value."""
    if not isinstance(spec, dict):
        raise ValueError("construction must be an object with sources")
    extra = set(spec) - {"sources", "link", "source"}
    if extra:
        raise ValueError(f"construction: unknown keys {sorted(extra)}")
    sources = spec.get("sources")
    if not isinstance(sources, list) or not 1 <= len(sources) <= 4:
        raise ValueError("construction.sources must list one to four feeds")
    entries = []
    for number, item in enumerate(sources):
        where = f"construction.sources[{number}]"
        if not isinstance(item, dict) or set(item) - {"kind", "url"}:
            raise ValueError(f"{where} must be an object with kind and url")
        if item.get("kind") not in KINDS:
            raise ValueError(f"{where}: kind must be one of {sorted(KINDS)}")
        entries.append(dict(kind=item["kind"], url=_https(item.get("url"), f"{where}.url")))
    section = dict(version=1, sources=entries)
    if "link" in spec:
        section["link"] = _https(spec["link"], "construction.link")
    return section
