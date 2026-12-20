# SPDX-License-Identifier: GPL-3.0-or-later
"""The `wildlife` profile key: herds of animals kept in a mapped enclosure, which the game animates (docs/BUILD.md).

    "wildlife": {"herds": [{"id": "hirschgraben", "species": "fallow_deer", "count": 9, "stags": 2, "name": "Hirschgraben",
                            "enclosure": [[8.6391, 47.6972], [8.6402, 47.6971], [8.6405, 47.6962]]}]}

`enclosure` is the ring of the fenced area as [lon, lat] points (the mapped `tourism=zoo` polygon is a good source). The game
puts `count` animals at random places inside it, outside the buildings, and lets them graze, walk and bound across it.
They are decoration: nothing here is a count of real animals. `species`: fallow_deer (a small deer with a pale rump and, in the
stags, broad antlers).
"""

SPECIES = {"fallow_deer"}
LIMITS = dict(herds=6, count=24, ring=400)


def compile_wildlife(spec, bbox=None):
    """The scene's `wildlife` section from the profile value; validated, with unknown keys rejected."""
    if not isinstance(spec, dict):
        raise ValueError("wildlife must be an object with herds")
    unknown = set(spec) - {"herds"}
    if unknown:
        raise ValueError(f"wildlife: unknown keys {sorted(unknown)}")
    herds = spec.get("herds", [])
    if not isinstance(herds, list) or len(herds) > LIMITS["herds"]:
        raise ValueError(f"wildlife.herds must be a list of at most {LIMITS['herds']} herds")
    out, seen = [], set()
    for number, herd in enumerate(herds):
        where = f"wildlife.herds[{number}]"
        if not isinstance(herd, dict):
            raise ValueError(f"{where} must be an object")
        extra = set(herd) - {"id", "species", "count", "stags", "name", "enclosure"}
        if extra:
            raise ValueError(f"{where}: unknown keys {sorted(extra)}")
        ident = herd.get("id")
        if not isinstance(ident, str) or not ident or ident in seen:
            raise ValueError(f"{where}: id must be a unique non-empty string")
        seen.add(ident)
        if herd.get("species") not in SPECIES:
            raise ValueError(f"{where}: species must be one of {sorted(SPECIES)}")
        count = int(herd.get("count", 0))
        if not 1 <= count <= LIMITS["count"]:
            raise ValueError(f"{where}: count must be between 1 and {LIMITS['count']}")
        stags = int(herd.get("stags", 0))
        if not 0 <= stags <= count:
            raise ValueError(f"{where}: stags must be between 0 and count")
        ring = herd.get("enclosure")
        if not isinstance(ring, list) or not 3 <= len(ring) <= LIMITS["ring"]:
            raise ValueError(f"{where}: enclosure must be a ring of 3 to {LIMITS['ring']} [lon, lat] points")
        points = []
        for point in ring:
            try:
                lon, lat = float(point[0]), float(point[1])
            except (TypeError, ValueError, IndexError):
                raise ValueError(f"{where}: enclosure points are [lon, lat] numbers") from None
            if bbox is not None and not (bbox[0] <= lon <= bbox[2] and bbox[1] <= lat <= bbox[3]):
                raise ValueError(f"{where}: ({lon}, {lat}) lies outside the district")
            points.append([round(lon, 7), round(lat, 7)])
        entry = dict(id=ident, species=herd["species"], count=count, stags=stags, enclosure=points)
        if "name" in herd:
            entry["name"] = str(herd["name"])
        out.append(entry)
    return dict(version=1, herds=out)
