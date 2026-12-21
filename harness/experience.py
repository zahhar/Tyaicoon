# SPDX-License-Identifier: GPL-3.0-or-later

"""Experience block of a scene manifest.

The block tells the game where to open and how far the camera may go: home view, camera bounds, zoom range and
opening hour. Every value has a default derived from the scene data, so a newly configured area works before
anyone tunes it; the area or city configuration may override any of them under "experience". Each value records
whether it was derived or configured, and how.

    "experience": {
      "version": 1,
      "home": {"lon", "lat", "distance_m", "heading_deg", "tilt_deg", "source"},
      "bounds": {"bbox": [w, s, e, n], "source"},
      "zoom": {"min_distance_m", "source"},          # optional "max_distance_m", "strategic_distance_m"
      "default_hour": "HH:MM", "default_hour_source": "...",
      "seasons": {"spring": "MM-DD", "summer": "MM-DD", "autumn": "MM-DD", "winter": "MM-DD"},  # optional
      "places": [{"id", "kind": "landmark" | "district", "name", "lon", "lat", "distance_m", "heading_deg",
                  "tilt_deg", "view"}],             # optional: what the game lists and searches, in order
      "origin": {"home": "derived" | "configured", ...}
    }


"""

import json
import math
import re
import unicodedata
from datetime import date as Date
from datetime import datetime, timedelta, timezone
from pathlib import Path

from .context import ROOT, area, write_json

VERSION = 1
HOUR = re.compile(r"^(?:[01]\d|2[0-3]):[0-5]\d$")
OPENING_SHARE = 0.7  # share of the day's maximum sun elevation at the opening hour
METRES_PER_DEGREE = 111_320.0


def extent_m(bbox):
    w, s, e, n = bbox
    lat = math.radians((s + n) / 2)
    return max((e - w) * METRES_PER_DEGREE * math.cos(lat), (n - s) * METRES_PER_DEGREE)


def bearing(start, end):
    """Degrees clockwise from north, local flat approximation."""
    dx = (end[0] - start[0]) * math.cos(math.radians((start[1] + end[1]) / 2))
    dy = end[1] - start[1]
    return math.degrees(math.atan2(dx, dy)) % 360


def inside(point, bbox):
    return bbox[0] <= point[0] <= bbox[2] and bbox[1] <= point[1] <= bbox[3]


def landmark_home(landmark, distance):
    camera = landmark.get("camera") or {}
    look = camera.get("look_at") or [landmark["lon"], landmark["lat"]]
    heading = bearing(camera["eye"], look) if camera.get("eye") else 0.0
    return dict(lon=look[0], lat=look[1], distance_m=distance, heading_deg=round(heading, 1), tilt_deg=55)


def sun_elevation(when, lat, lon):
    """Apparent-enough solar elevation in degrees (NOAA low-precision formulas, about 0.1°)."""
    day = when.timetuple().tm_yday
    hour = when.hour + when.minute / 60 + when.second / 3600
    gamma = 2 * math.pi / 365 * (day - 1 + (hour - 12) / 24)
    eot = 229.18 * (
        0.000075
        + 0.001868 * math.cos(gamma)
        - 0.032077 * math.sin(gamma)
        - 0.014615 * math.cos(2 * gamma)
        - 0.040849 * math.sin(2 * gamma)
    )
    decl = (
        0.006918
        - 0.399912 * math.cos(gamma)
        + 0.070257 * math.sin(gamma)
        - 0.006758 * math.cos(2 * gamma)
        + 0.000907 * math.sin(2 * gamma)
        - 0.002697 * math.cos(3 * gamma)
        + 0.00148 * math.sin(3 * gamma)
    )
    solar_minutes = hour * 60 + eot + 4 * lon
    angle = math.radians(solar_minutes / 4 - 180)
    phi = math.radians(lat)
    cos_zenith = math.sin(phi) * math.sin(decl) + math.cos(phi) * math.cos(decl) * math.cos(angle)
    return 90 - math.degrees(math.acos(max(-1.0, min(1.0, cos_zenith))))


def opening_hour(clock):
    """Local time on the scene date when the afternoon sun has sunk to 70 % of that day's maximum elevation
    (a fixed golden-hour angle left winter facades dark; a share of
    the day's own maximum works at any latitude and season). With the sun never above the horizon, the time
    of its highest point. Returns (HH:MM, note) or (None, note)."""
    try:
        from zoneinfo import ZoneInfo

        zone = ZoneInfo(clock["timeZone"])
        day = Date.fromisoformat(clock["date"])
        lat, lon = float(clock["latitude"]), float(clock["longitude"])
    except (KeyError, TypeError, ValueError, ImportError) as error:
        return None, f"no default hour: the scene clock is incomplete ({error})"
    start = datetime(day.year, day.month, day.day, tzinfo=zone)
    samples = []
    for minute in range(0, 24 * 60, 5):
        local = start + timedelta(minutes=minute)
        samples.append((local, sun_elevation(local.astimezone(timezone.utc), lat, lon)))
    top = max(samples, key=lambda item: item[1])
    place = f"{clock['date']} at {clock['latitude']}, {clock['longitude']} ({clock['timeZone']})"
    if top[1] <= 0:
        return top[0].strftime(
            "%H:%M"
        ), f"derived: the sun stays below the horizon on {place}; time of its highest point"
    goal = OPENING_SHARE * top[1]
    after = [item for item in samples if item[0] > top[0]]
    for (t0, e0), (t1, e1) in zip(after, after[1:]):
        if e0 >= goal > e1:
            # The 5-minute sample at or before the crossing, so the time is stable between builds.
            return t0.strftime("%H:%M"), (
                f"derived: afternoon sun at {OPENING_SHARE:.0%} of the day's maximum "
                f"elevation ({goal:.1f}° of {top[1]:.1f}°) on {place}"
            )
    return top[0].strftime(
        "%H:%M"
    ), f"derived: no afternoon crossing found on {place}; time of the highest sun"


PLACE_LIMIT = 48  # places written to the block (the game lists a handful and searches the rest)
DEFAULT_LANDMARK_PLACES = 8
LANDMARK_VIEW_M = (120.0, 700.0)


def load_districts(directory):
    """District name, label point (lon, lat) and area from the base layer file of a built bundle, or [].

    The base file stores label points in the city metric frame; they are
    converted back with the base file's own origin, so the places of the experience block need no second source."""
    directory = Path(directory)
    try:
        manifest = json.loads((directory / "scene.json").read_text())
        reference = manifest.get("base") or {}
        base = json.loads((directory / reference["file"]).read_text())
        from .scene_tiles import Frame

        frame = Frame(base["origin"])
    except (OSError, KeyError, ValueError, TypeError):
        return []
    found = []
    for item in base.get("districts") or []:
        if not item.get("name") or not isinstance(item.get("x"), (int, float)):
            continue
        lon, lat = frame.unproject(item["x"], item["z"])
        found.append(
            dict(name=item["name"], lon=round(lon, 6), lat=round(lat, 6), area_km2=item.get("area_km2"))
        )
    return found


def ground_distance_m(a, b):
    lat = math.radians((a[1] + b[1]) / 2)
    return math.hypot((a[0] - b[0]) * METRES_PER_DEGREE * math.cos(lat), (a[1] - b[1]) * METRES_PER_DEGREE)


def camera_pose(camera, at):
    """The three-quarter pose of a place from its curated camera: the viewing direction of its eye or offset, from
    a distance in proportion to how far that camera stood."""
    camera = camera or {}
    if camera.get("eye"):
        look = camera.get("look_at") or at
        east = (
            (look[0] - camera["eye"][0])
            * math.cos(math.radians((look[1] + camera["eye"][1]) / 2))
            * METRES_PER_DEGREE
        )
        north = (look[1] - camera["eye"][1]) * METRES_PER_DEGREE
        ground = math.hypot(east, north)
        if ground:
            return dict(
                distance_m=round(min(LANDMARK_VIEW_M[1], max(LANDMARK_VIEW_M[0], ground * 1.6))),
                heading_deg=round(math.degrees(math.atan2(east, north)) % 360, 1),
                tilt_deg=55,
            )
    elif camera.get("offset"):
        east, up, south = camera["offset"]
        ground = math.hypot(east, south)
        if ground:
            tilt = min(62, max(40, math.degrees(math.atan2(ground, up))))
            return dict(
                distance_m=round(
                    min(LANDMARK_VIEW_M[1], max(LANDMARK_VIEW_M[0], math.hypot(east, up, south) * 0.9))
                ),
                heading_deg=round(math.degrees(math.atan2(-east, south)) % 360, 1),
                tilt_deg=round(tilt),
            )
    return dict(distance_m=240, heading_deg=0.0, tilt_deg=55)


def landmark_place(landmark):
    """A place for the game's search and short list: the point its camera looks at and a three-quarter pose
    toward it. `view` names the landmark's curated camera for tools that want it."""
    camera = landmark.get("camera") or {}
    look = camera.get("look_at") or [landmark["lon"], landmark["lat"]]
    return dict(
        id=landmark["id"],
        kind="landmark",
        name=landmark.get("name") or landmark["id"],
        view=landmark["id"],
        lon=round(look[0], 6),
        lat=round(look[1], 6),
        **camera_pose(camera, look),
    )


def district_place(district):
    """A district is framed from a distance that grows with its area: about half its side, 700 m to 3 km."""
    side = math.sqrt(max(district.get("area_km2") or 1.0, 0.25)) * 1000
    plain = unicodedata.normalize("NFKD", district["name"]).encode("ascii", "ignore").decode().lower()
    slug = re.sub(r"[^a-z0-9]+", "-", plain).strip("-") or "district"
    return dict(
        id=f"district-{slug}",
        kind="district",
        name=district["name"],
        lon=district["lon"],
        lat=district["lat"],
        distance_m=round(min(3000.0, max(700.0, side * 0.5))),
        heading_deg=0.0,
        tilt_deg=55,
    )


def derive_places(scene, bbox, home, overrides, districts):
    """Ordered places the game lists and searches: landmarks and districts, as written in the configuration
    (`"places": [{"landmark": id}, {"district": name}, {"districts": "all"}]`), else the landmarks nearest to the
    home view and every district of the base layer, nearest first. Returns (places, source)."""
    landmarks = {
        l["id"]: l
        for l in scene.get("landmarks") or []
        if isinstance(l.get("lon"), (int, float)) and inside((l["lon"], l["lat"]), bbox)
    }
    districts = [
        d for d in districts if inside((d["lon"], d["lat"]), bbox)
    ]  # the camera cannot go to the others
    by_name = {d["name"]: d for d in districts}
    here = (home["lon"], home["lat"])
    nearest = lambda items: sorted(
        items, key=lambda item: ground_distance_m(here, (item["lon"], item["lat"]))
    )
    wanted = overrides.get("places")
    if wanted is None:
        near = nearest(landmarks.values())[:DEFAULT_LANDMARK_PLACES]
        places = [landmark_place(l) for l in near] + [district_place(d) for d in nearest(districts)]
        source = "derived: the landmarks nearest to the home view, then the districts of the base layer inside the bounds, nearest first"
    else:
        places, seen = [], set()
        for entry in wanted:
            if entry.get("districts") == "all":
                places += [district_place(d) for d in nearest(districts) if d["name"] not in seen]
                seen.update(by_name)
                continue
            if "landmark" in entry:
                match = landmarks.get(entry["landmark"])
                if match is None:
                    raise ValueError(
                        f"experience.places: landmark {entry['landmark']!r} is not a landmark inside the scene"
                    )
                places.append(landmark_place(match))
            elif "district" in entry:
                if entry["district"] not in by_name:
                    if districts:
                        raise ValueError(
                            f"experience.places: district {entry['district']!r} is not in the base layer"
                        )
                    continue  # The district may have no base layer.
                seen.add(entry["district"])
                places.append(district_place(by_name[entry["district"]]))
            else:
                raise ValueError("experience.places entries need landmark, district or districts: all")
            if entry.get("name"):
                places[-1]["name"] = entry["name"]
        source = "configured"
    unique = {}
    for place in places:
        unique.setdefault(place["id"], place)
    return list(unique.values())[:PLACE_LIMIT], source


def derive(scene, overrides=None, districts=None):
    """Experience block for a version 1 scene or a version 3 manifest, with configuration overrides.
    `districts` (see load_districts) feeds the places; without them the places are landmarks only."""
    overrides = overrides or {}
    bbox = [float(v) for v in scene["bbox"]]
    origin = {}

    if "bounds" in overrides:
        bounds = dict(bbox=[float(v) for v in overrides["bounds"]], source="configured")
        origin["bounds"] = "configured"
    else:
        bounds = dict(bbox=bbox, source="derived: scene bbox")
        origin["bounds"] = "derived"

    extent = extent_m(bounds["bbox"])
    distance = round(min(1500.0, max(250.0, extent * 0.2)))
    configured = overrides.get("home") or {}
    landmarks = [l for l in scene.get("landmarks") or [] if isinstance(l.get("lon"), (int, float))]
    if configured.get("landmark"):
        match = next((l for l in landmarks if l.get("id") == configured["landmark"]), None)
        if match is None:
            raise ValueError(
                f"experience.home.landmark {configured['landmark']!r} is not a landmark of the scene"
            )
        home = dict(landmark_home(match, distance), source=f"configured: landmark {match['id']}")
    elif "lon" in configured and "lat" in configured:
        home = dict(
            lon=configured["lon"],
            lat=configured["lat"],
            distance_m=distance,
            heading_deg=0,
            tilt_deg=55,
            source="configured: coordinates",
        )
    else:
        first = next((l for l in landmarks if inside((l["lon"], l["lat"]), bbox)), None)
        if first:
            home = dict(landmark_home(first, distance), source=f"derived: first landmark ({first['id']})")
        else:
            home = dict(
                lon=(bbox[0] + bbox[2]) / 2,
                lat=(bbox[1] + bbox[3]) / 2,
                distance_m=distance,
                heading_deg=0,
                tilt_deg=55,
                source="derived: centre of the scene bbox",
            )
    for key in ("distance_m", "heading_deg", "tilt_deg"):
        if key in configured:
            home[key] = configured[key]
    origin["home"] = "configured" if configured else "derived"

    zoom = dict(min_distance_m=6, source="derived: eye level (engine default)")
    if overrides.get("zoom"):
        zoom.update(overrides["zoom"], source="configured")
    origin["zoom"] = "configured" if overrides.get("zoom") else "derived"

    block = dict(version=VERSION, home=home, bounds=bounds, zoom=zoom, origin=origin)
    if "seasons" in overrides:
        block["seasons"] = overrides["seasons"]
        origin["seasons"] = "configured"
    places, places_source = derive_places(scene, bounds["bbox"], home, overrides, districts or [])
    if places:
        block["places"] = places
        block["places_source"] = places_source
        origin["places"] = "configured" if "places" in overrides else "derived"
    if "default_hour" in overrides:
        block["default_hour"] = overrides["default_hour"]
        block["default_hour_source"] = "configured"
        origin["default_hour"] = "configured"
    elif scene.get("clock"):
        hour, note = opening_hour(scene["clock"])
        if hour:
            block["default_hour"] = hour
        block["default_hour_source"] = note
        origin["default_hour"] = "derived"
    return block


def validate_seasons(starts):
    names = ("spring", "summer", "autumn", "winter")
    if not isinstance(starts, dict) or set(starts) != set(names):
        raise ValueError("experience.seasons needs spring, summer, autumn and winter")
    days = [starts[name] for name in names]
    for name, day in zip(names, days):
        try:
            # An annual start must exist in a non-leap year. Exclude ISO week dates.
            if Date.fromisoformat("2001-" + day).isoformat()[5:] != day:
                raise ValueError
        except (TypeError, ValueError):
            raise ValueError(f"experience.seasons.{name} must be an annual date in MM-DD form") from None
    # Exactly one transition crosses New Year. All other starts must increase strictly.
    if sum(a >= b for a, b in zip(days, days[1:] + days[:1])) != 1:
        raise ValueError("experience.seasons must have distinct dates in seasonal order")


def validate(block, scene):
    """Raise ValueError for a broken block; return a list of warnings for doubtful values."""
    warnings = []
    if not isinstance(block, dict) or block.get("version") != VERSION:
        raise ValueError(f"experience: version must be {VERSION}")
    try:
        w, s, e, n = (float(v) for v in block["bounds"]["bbox"])
    except (KeyError, TypeError, ValueError):
        raise ValueError("experience.bounds.bbox must be [west, south, east, north]") from None
    if not (-180 <= w < e <= 180 and -90 <= s < n <= 90):
        raise ValueError("experience.bounds.bbox is not a valid WGS84 box")
    sw, ss, se, sn = scene["bbox"]
    if e < sw or w > se or n < ss or s > sn:
        raise ValueError("experience.bounds do not overlap the scene bbox")
    home = block.get("home") or {}
    for key in ("lon", "lat", "distance_m", "heading_deg", "tilt_deg"):
        if not isinstance(home.get(key), (int, float)) or not math.isfinite(home[key]):
            raise ValueError(f"experience.home.{key} must be a finite number")
    if not inside((home["lon"], home["lat"]), (w, s, e, n)):
        raise ValueError("experience.home lies outside the camera bounds")
    if not 0 <= home["tilt_deg"] < 90:
        raise ValueError("experience.home.tilt_deg must be in [0, 90)")
    if not 0 <= home["heading_deg"] < 360:
        raise ValueError("experience.home.heading_deg must be in [0, 360)")
    zoom = block.get("zoom") or {}
    low = zoom.get("min_distance_m", 6)
    high = zoom.get("max_distance_m", math.inf)
    if not (isinstance(low, (int, float)) and 0 < low < high):
        raise ValueError("experience.zoom: need 0 < min_distance_m < max_distance_m")
    if not low <= home["distance_m"] <= high:
        raise ValueError("experience.home.distance_m is outside the zoom range")
    if "default_hour" in block and not HOUR.match(str(block["default_hour"])):
        raise ValueError("experience.default_hour must be HH:MM")
    if "default_hour" not in block:
        warnings.append("no default hour (the scene has no clock); the game keeps the present time")
    if "seasons" in block:
        validate_seasons(block["seasons"])
    places = block.get("places")
    if places is not None:
        if not isinstance(places, list):
            raise ValueError("experience.places must be a list")
        ids = set()
        for place in places:
            if (
                not isinstance(place, dict)
                or place.get("kind") not in ("landmark", "district")
                or not place.get("name")
            ):
                raise ValueError("experience.places entries need a kind (landmark or district) and a name")
            if place.get("id") in ids:
                raise ValueError(f"experience.places: duplicate place {place.get('id')!r}")
            ids.add(place.get("id"))
            for key in ("lon", "lat", "distance_m", "heading_deg", "tilt_deg"):
                if not isinstance(place.get(key), (int, float)) or not math.isfinite(place[key]):
                    raise ValueError(f"experience.places {place.get('id')!r}: {key} must be a finite number")
            if not inside((place["lon"], place["lat"]), (w, s, e, n)):
                warnings.append(f"place {place['id']!r} lies outside the camera bounds")
    tiles = scene.get("tiles")
    if tiles:
        covered = any(
            t["bbox"][0] - 0.005 <= home["lon"] <= t["bbox"][2] + 0.005
            and t["bbox"][1] - 0.005 <= home["lat"] <= t["bbox"][3] + 0.005
            for t in tiles
            if t.get("bbox")
        )
        if not covered:
            warnings.append("the home view is not over any built tile; the opening frame may be empty")
    if extent_m((w, s, e, n)) > 80_000:
        warnings.append("camera bounds wider than 80 km; check the bbox")
    return warnings


def config_overrides(name, city=None):
    """Overrides for a bundle: the city configuration for a merged city bundle, otherwise the area configuration
    of the same ID (a "-tiles" suffix is ignored). Missing configurations give no overrides."""
    for candidate in ([city] if city else []) + [re.sub(r"-tiles$", "", name)]:
        if candidate and (ROOT / "configs" / f"{candidate}.json").is_file():
            return area(candidate).get("experience") or {}, candidate
    return {}, None


def command(args):
    """./city municipal experience <area> [--check] [--config ID]: derive, validate and write the block into a version 3
    manifest in place (a version 1 scene is only checked: its block is written by ./city municipal build)."""
    path = Path(args.area)
    if path.is_dir():
        path = path / "scene.json"
    if not path.is_file():
        path = Path(args.builds) / args.area / "scene.json"
    if not path.is_file():
        raise ValueError(f"No scene found for {args.area}. Build it first.")
    scene = json.loads(path.read_text())
    if scene.get("version") not in (1, 3):
        raise ValueError(
            f"Scene version {scene.get('version')} ({scene.get('kind')}) has no 3D experience; "
            "use its -tiles bundle."
        )
    overrides, used = config_overrides(path.parent.name, args.config)
    derived = derive(scene, overrides, load_districts(path.parent))
    if args.check:
        block = scene.get("experience")
        if block is None:
            raise ValueError(f"{path} has no experience block (run ./city municipal experience {args.area})")
        warnings = validate(block, scene)
        stale = {
            k for k in ("home", "bounds", "zoom", "default_hour", "seasons", "places")
            if block.get(k) != derived.get(k)
        }
        if stale:
            warnings.append("differs from a fresh derivation in: " + ", ".join(sorted(stale)))
    elif scene.get("version") == 1:
        # A version 1 scene's hash is recorded in its sources.json; `./city municipal build` embeds the block instead.
        warnings = validate(derived, scene) + [
            "version 1 scene left unchanged; ./city build embeds this block"
        ]
        block = derived
    else:
        warnings = validate(derived, scene)
        scene["experience"] = derived
        if scene.get("version") == 3:
            from .scene_tiles import layer_index

            scene["layers"] = layer_index(scene)
        write_json(path, scene)
        block = derived
    print(
        json.dumps(
            dict(scene=str(path), config=used, experience=block, warnings=warnings),
            indent=2,
            ensure_ascii=False,
        ),
        flush=True,
    )
    return block
